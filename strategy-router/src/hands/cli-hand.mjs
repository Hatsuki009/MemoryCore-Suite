// @ts-check

import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {import('../router.mjs').TaskEnvelope} TaskEnvelope
 */

const OUTPUT_LIMIT = 1_000_000;
const IS_WINDOWS = process.platform === 'win32';
const CMD_META_CHARS = /([()\][%!^"`<>&|;, *?])/g;
const WINDOWS_FALLBACK_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'];

/**
 * 按 PATH 解析真实可执行文件，Windows 下优先匹配 PATHEXT 里的原生启动器，
 * 避免误选 npm 生成的同名无扩展名 shell 脚本。
 *
 * @param {string} command
 */
function resolveCommandPath(command) {
  const text = String(command ?? '').trim();
  if (!text) return '';
  if (text.includes('/') || text.includes('\\')) {
    const candidate = path.resolve(text);
    return existsSync(candidate) ? candidate : '';
  }
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  if (!IS_WINDOWS) {
    for (const dir of dirs) {
      const candidate = path.join(dir, text);
      if (existsSync(candidate)) return candidate;
    }
    return '';
  }
  for (const dir of dirs) {
    for (const extension of WINDOWS_FALLBACK_EXTENSIONS) {
      const candidate = path.join(dir, `${text}${extension}`);
      if (existsSync(candidate)) return candidate;
    }
  }
  for (const dir of dirs) {
    const candidate = path.join(dir, text);
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

/**
 * @param {string} command
 */
function escapeCmdCommand(command) {
  return String(command).replace(CMD_META_CHARS, '^$1');
}

/**
 * 依据 https://qntm.org/cmd 的命令行转义算法（与 cross-spawn 同源）：
 * 先补齐反斜杠与引号，再整体加引号，最后对 cmd 元字符做双层转义，
 * 保证 .cmd 垫片二次解析后参数仍原样到达子进程，且无法注入额外命令。
 *
 * @param {string} value
 */
function escapeCmdArgument(value) {
  let arg = String(value);
  arg = arg.replace(/(?=(\\+?)?)\1"/g, '$1$1\\"');
  arg = arg.replace(/(?=(\\+?)?)\1$/, '$1$1');
  arg = `"${arg}"`;
  arg = arg.replace(CMD_META_CHARS, '^$1');
  arg = arg.replace(CMD_META_CHARS, '^$1');
  return arg;
}

/**
 * @param {string} command
 * @param {string[]} args
 * @returns {{ command: string, args: string[], options: Record<string, any> } | { error: string }}
 */
function buildSpawnPlan(command, args) {
  const resolved = resolveCommandPath(command);
  if (!resolved) return { error: `未找到命令：${command}` };
  if (!IS_WINDOWS || !/\.(?:cmd|bat)$/i.test(resolved)) {
    return { command: resolved, args: args.slice(), options: {} };
  }
  const line = [escapeCmdCommand(resolved), ...args.map(escapeCmdArgument)].join(' ');
  return {
    command: process.env.ComSpec || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${line}"`],
    options: { windowsVerbatimArguments: true },
  };
}

/**
 * @param {unknown} value
 * @returns {{ cwd: string } | { error: string }}
 */
function resolveWorkingDirectory(value) {
  if (value === undefined || value === null || String(value).trim() === '') return { cwd: '' };
  const resolved = path.resolve(String(value).trim());
  try {
    if (!statSync(resolved).isDirectory()) return { error: `cwd 不是目录：${resolved}` };
  } catch {
    return { error: `cwd 不存在：${resolved}` };
  }
  return { cwd: resolved };
}

/**
 * @param {import('node:child_process').ChildProcess | undefined} child
 * @param {boolean} force
 */
function terminateTree(child, force) {
  if (!child || child.pid === undefined) return;
  if (!IS_WINDOWS) {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
    return;
  }
  // Windows 下 cmd.exe 垫片不会把信号转给真正的子进程，必须按 PID 整树终止
  try {
    spawn('taskkill', ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' });
  } catch {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
  }
}

/**
 * @param {{
 *   id: string,
 *   costTier: 'fast' | 'balanced' | 'deep',
 *   capabilities?: string[],
 *   command: string,
 *   args?: string[],
 *   argsBuilder?: (task: TaskEnvelope & { cwd?: string }, ctx?: Record<string, any>) => string[],
 *   onChunk?: (text: string) => void,
 *   timeoutMs?: number
 * }} input
 */
export function createCliHand(input) {
  if (!input?.id || !input.command) throw new Error('CLI hand 需要 id 与 command');
  const baseArgs = input.args ?? [];
  if (!Array.isArray(baseArgs) || baseArgs.some((arg) => typeof arg !== 'string')) {
    throw new Error('CLI hand 的 args 必须是字符串数组');
  }
  if (input.argsBuilder !== undefined && typeof input.argsBuilder !== 'function') {
    throw new Error('CLI hand 的 argsBuilder 必须是函数');
  }
  if (input.onChunk !== undefined && typeof input.onChunk !== 'function') {
    throw new Error('CLI hand 的 onChunk 必须是函数');
  }
  const command = input.command;
  const timeoutMs = Number(input.timeoutMs ?? 120_000);

  async function health() {
    const resolved = resolveCommandPath(command);
    if (!resolved) return { ok: false, error: `未找到命令：${command}` };
    return { ok: true, executable: resolved };
  }

  /**
   * @param {TaskEnvelope & { cwd?: string }} taskEnvelope
   * @param {Record<string, any>} [ctx]
   */
  function buildArgs(taskEnvelope, ctx = {}) {
    return typeof input.argsBuilder === 'function'
      ? input.argsBuilder(taskEnvelope, ctx)
      : [...baseArgs, taskEnvelope.instruction];
  }

  /**
   * @param {TaskEnvelope & { cwd?: string }} taskEnvelope
   * @param {Record<string, any>} [ctx]
   */
  async function execute(taskEnvelope, ctx = {}) {
    const working = resolveWorkingDirectory(taskEnvelope.cwd ?? ctx.cwd);
    if ('error' in working) return { ok: false, error: working.error };
    let args;
    try {
      args = buildArgs(taskEnvelope, { ...ctx, cwd: working.cwd });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      return { ok: false, error: 'CLI 参数必须是字符串数组' };
    }
    const plan = buildSpawnPlan(command, args);
    if ('error' in plan) return { ok: false, error: plan.error };

    const chunkListener = typeof ctx.onChunk === 'function' ? ctx.onChunk : input.onChunk;
    const emitChunk = (/** @type {string} */ text) => {
      if (!text || typeof chunkListener !== 'function') return;
      try {
        chunkListener(text);
      } catch {
        // 订阅方异常不得影响 CLI 执行
      }
    };

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let settled = false;
      /** @type {NodeJS.Timeout | undefined} */
      let forceKillTimer;
      /** @type {NodeJS.Timeout | undefined} */
      let timer;
      const finish = (/** @type {import('../router.mjs').HandResult} */ result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (forceKillTimer) clearTimeout(forceKillTimer);
        resolve(result);
      };

      let child;
      try {
        child = spawn(plan.command, plan.args, {
          ...plan.options,
          cwd: working.cwd || undefined,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
        return;
      }

      timer = setTimeout(() => {
        timedOut = true;
        terminateTree(child, false);
        forceKillTimer = setTimeout(() => {
          terminateTree(child, true);
          finish({ ok: false, error: `CLI 超时（${timeoutMs}ms）` });
        }, 250);
      }, Math.max(1, timeoutMs));

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        const text = String(chunk);
        if (stdout.length < OUTPUT_LIMIT) stdout += text;
        emitChunk(text);
      });
      child.stderr.on('data', (chunk) => {
        const text = String(chunk);
        if (stderr.length < OUTPUT_LIMIT) stderr += text;
        emitChunk(text);
      });
      child.once('error', (error) => {
        finish({ ok: false, error: error.message });
      });
      child.once('close', (code) => {
        if (timedOut) {
          finish({ ok: false, error: `CLI 超时（${timeoutMs}ms）` });
          return;
        }
        const output = stdout.trim();
        if (code !== 0) {
          finish({ ok: false, error: stderr.trim() || `CLI 退出码 ${code}` });
          return;
        }
        if (!output) {
          finish({ ok: false, error: 'CLI 没有产生标准输出' });
          return;
        }
        finish({ ok: true, output, artifacts: [], memorySuggestions: [] });
      });
    });
  }

  return {
    id: input.id,
    costTier: input.costTier,
    capabilities: Array.isArray(input.capabilities) ? input.capabilities.slice() : ['cli'],
    health,
    buildArgs,
    execute,
  };
}
