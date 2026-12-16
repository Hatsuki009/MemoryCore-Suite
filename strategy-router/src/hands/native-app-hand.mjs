// @ts-check

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {import('../router.mjs').CostTier} CostTier
 * @typedef {import('../router.mjs').TaskEnvelope} TaskEnvelope
 * @typedef {import('../router.mjs').HandResult} HandResult
 */

const IS_WINDOWS = process.platform === 'win32';
const WINDOWS_FALLBACK_EXTENSIONS = ['.exe', '.cmd', '.bat', '.com'];

/**
 * @param {string} command
 */
function resolveExecutable(command) {
  const text = String(command ?? '').trim();
  if (!text) return '';
  if (text.includes('/') || text.includes('\\')) {
    const candidate = path.resolve(text);
    return existsSync(candidate) ? candidate : '';
  }
  const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    if (IS_WINDOWS) {
      for (const ext of WINDOWS_FALLBACK_EXTENSIONS) {
        const candidate = path.join(dir, `${text}${ext}`);
        if (existsSync(candidate)) return candidate;
      }
    }
    const candidate = path.join(dir, text);
    if (existsSync(candidate)) return candidate;
  }
  return '';
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd?: string, windowTitle?: string }} [options]
 */
function defaultLauncher(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd || undefined,
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
}

/**
 * Windows 下使用 clip.exe 安全写入剪贴板（不经过 shell 拼接）。
 *
 * @param {string} text
 * @returns {Promise<boolean>}
 */
function defaultClipboardWriter(text) {
  return new Promise((resolve) => {
    if (!IS_WINDOWS) {
      resolve(false);
      return;
    }
    try {
      const child = spawn('clip.exe', [], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
      child.once('error', () => resolve(false));
      child.once('close', (code) => resolve(code === 0));
      child.stdin.end(String(text ?? ''), 'utf8');
    } catch {
      resolve(false);
    }
  });
}

/**
 * @param {number} ms
 */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 构建透传给桌面原生客户端的任务上下文（原汁原味保留用户意图与工作目录锚点）。
 *
 * @param {{
 *   appName: string,
 *   task: TaskEnvelope,
 *   cwd?: string,
 *   mailboxTaskFile?: string
 * }} input
 */
export function buildNativeAppPrompt(input) {
  const lines = [
    `[任务 ID] ${input.task.taskId}`,
    `[目标客户端] ${input.appName}`,
  ];
  if (input.cwd) lines.push(`[工作目录] ${input.cwd}`);
  if (input.mailboxTaskFile) lines.push(`[任务信箱] ${input.mailboxTaskFile}`);
  lines.push('', input.task.instruction);
  return lines.join('\n');
}

/**
 * 桌面原生客户端驱动（支持 WorkBuddy / 反重力等桌面客户端）：
 * - 配置了 `injectHook` 时自动唤起窗口并注入任务上下文；
 * - 未配置全自动注入钩子（或注入失败）时，优雅降级为：
 *   「自动拉起窗口 + 写入任务信箱与剪贴板提示 + 等待回执确认」，绝不阻塞整体流水线。
 *
 * @param {{
 *   id: string,
 *   appName: string,
 *   costTier?: CostTier,
 *   capabilities?: string[],
 *   launchCommand?: string,
 *   launchArgs?: string[],
 *   windowTitle?: string,
 *   waitForAckMs?: number,
 *   handoffStore?: ReturnType<typeof import('../handoff.mjs').createHandoffStore>,
 *   injectHook?: (task: TaskEnvelope, ctx: Record<string, any>) => Promise<HandResult>,
 *   launcher?: (command: string, args: string[], options?: { cwd?: string, windowTitle?: string }) => void,
 *   clipboardWriter?: (text: string) => Promise<boolean>
 * }} input
 */
export function createNativeAppHand(input) {
  if (!input?.id || !input.appName) {
    throw new Error('native-app hand 需要 id 与 appName');
  }
  const costTier = input.costTier ?? 'deep';
  const capabilities = Array.isArray(input.capabilities)
    ? input.capabilities.slice()
    : ['desktop-app', 'native-client', 'ui'];
  const launchCommand = String(input.launchCommand ?? '').trim();
  const launchArgs = Array.isArray(input.launchArgs) ? input.launchArgs.map((arg) => String(arg)) : [];
  const windowTitle = String(input.windowTitle ?? input.appName);
  const waitForAckMs = Math.max(0, Number(input.waitForAckMs ?? 0));
  const launcher = input.launcher ?? defaultLauncher;
  const clipboardWriter = input.clipboardWriter ?? defaultClipboardWriter;

  async function health() {
    if (typeof input.injectHook === 'function') {
      return { ok: true, mode: 'inject-hook', appName: input.appName };
    }
    if (!launchCommand) {
      return { ok: false, error: `未配置 ${input.appName} 启动命令` };
    }
    if (input.launcher) {
      return { ok: true, mode: 'handoff-fallback', executable: launchCommand, appName: input.appName };
    }
    const resolved = resolveExecutable(launchCommand);
    if (!resolved) {
      return { ok: false, error: `未找到桌面客户端可执行文件：${launchCommand}` };
    }
    return { ok: true, mode: 'handoff-fallback', executable: resolved, appName: input.appName };
  }

  /**
   * @param {TaskEnvelope & { cwd?: string }} task
   * @param {Record<string, any>} [ctx]
   * @returns {Promise<HandResult & { awaitingAck?: boolean, degraded?: boolean }>}
   */
  async function execute(task, ctx = {}) {
    const cwd = String(task.cwd ?? ctx.cwd ?? '').trim();
    const handoff = ctx.handoffStore ?? input.handoffStore ?? null;

    let mailboxTaskFile = '';
    if (handoff) {
      try {
        const existing = handoff.getTask(task.taskId);
        if (!existing) {
          const created = handoff.createTask({
            taskId: task.taskId,
            sessionId: task.sessionId,
            instruction: task.instruction,
            cwd,
            preferredHand: input.id,
            budgetTier: task.budgetTier,
            scope: task.scope,
          });
          mailboxTaskFile = created.files.taskFile;
        } else {
          mailboxTaskFile = handoff.filesFor(task.taskId).taskFile;
        }
        handoff.appendEvent(task.taskId, {
          state: 'running',
          type: 'native-app-launch',
          handId: input.id,
          message: `正在唤起桌面客户端 ${input.appName}`,
        });
      } catch {
        // 信箱异常不阻塞原生客户端唤起
      }
    }

    let launched = false;
    let launchError = '';
    if (launchCommand) {
      try {
        const commandToRun = input.launcher ? launchCommand : (resolveExecutable(launchCommand) || launchCommand);
        launcher(commandToRun, launchArgs.slice(), { cwd, windowTitle });
        launched = true;
      } catch (error) {
        launchError = error instanceof Error ? error.message : String(error);
      }
    }

    if (typeof input.injectHook === 'function') {
      try {
        const hooked = await input.injectHook(task, { ...ctx, cwd, mailboxTaskFile, launched });
        if (hooked && hooked.ok === true) return hooked;
      } catch {
        // 注入钩子失败时优雅降级为信箱 + 剪贴板交接模式
      }
    }

    if (!launched && !mailboxTaskFile && !launchCommand) {
      return {
        ok: false,
        error: launchError || `无法唤起桌面客户端 ${input.appName}`,
      };
    }

    const promptText = buildNativeAppPrompt({
      appName: input.appName,
      task,
      cwd,
      mailboxTaskFile,
    });

    let clipboardOk = false;
    try {
      clipboardOk = await clipboardWriter(promptText);
    } catch {
      clipboardOk = false;
    }

    if (handoff) {
      try {
        handoff.appendEvent(task.taskId, {
          state: 'waiting_ack',
          type: 'waiting_ack',
          handId: input.id,
          message: `已拉起 ${input.appName}${clipboardOk ? '并写入剪贴板' : ''}，等待回执确认`,
          detail: { clipboardOk, launched, mailboxTaskFile },
        });
      } catch {
        // 忽略信箱状态更新失败
      }
    }

    if (handoff && waitForAckMs > 0) {
      const deadline = Date.now() + waitForAckMs;
      while (Date.now() < deadline) {
        const snapshot = handoff.getTask(task.taskId);
        if (snapshot?.result && snapshot.result.awaitingAck !== true) {
          return {
            ok: snapshot.result.ok,
            output: snapshot.result.output,
            artifacts: snapshot.result.artifacts,
            memorySuggestions: [],
            ...(snapshot.result.error ? { error: snapshot.result.error } : {}),
          };
        }
        await delay(Math.min(50, Math.max(10, deadline - Date.now())));
      }
    }

    const summaryLines = [
      `已切换至桌面原生客户端「${input.appName}」交接模式（未阻断主流水线）：`,
      `- 窗口唤起：${launched ? '已触发' : (launchError ? `未触发（${launchError}）` : '未配置启动命令')}`,
      `- 剪贴板写入：${clipboardOk ? '已复制原始任务上下文，可直接粘贴执行' : '未写入剪贴板，请直接查看任务信箱'}`,
      ...(mailboxTaskFile ? [`- 任务信箱：${mailboxTaskFile}`] : []),
      `- 后续回执：执行完成后可通过 POST /api/v1/tasks/${task.taskId}/ack 确认结果。`,
    ];

    return {
      ok: true,
      degraded: true,
      awaitingAck: true,
      output: summaryLines.join('\n'),
      artifacts: mailboxTaskFile ? [mailboxTaskFile] : [],
      memorySuggestions: [],
    };
  }

  return {
    id: input.id,
    appName: input.appName,
    costTier,
    capabilities,
    health,
    execute,
  };
}

/**
 * 从环境变量按需构造桌面原生客户端手（WorkBuddy / 反重力）。
 * 未配置启动命令时不报错，由启动探测自动跳过。
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{ handoffStore?: ReturnType<typeof import('../handoff.mjs').createHandoffStore> }} [options]
 */
export function createConfiguredNativeAppHands(env = process.env, options = {}) {
  const specs = [
    {
      id: 'workbuddy-app',
      appName: 'WorkBuddy',
      binEnv: 'STRATEGY_ROUTER_WORKBUDDY_BIN',
      argsEnv: 'STRATEGY_ROUTER_WORKBUDDY_ARGS',
    },
    {
      id: 'antigravity-app',
      appName: 'Antigravity',
      binEnv: 'STRATEGY_ROUTER_ANTIGRAVITY_BIN',
      argsEnv: 'STRATEGY_ROUTER_ANTIGRAVITY_ARGS',
    },
  ];

  const hands = [];
  for (const spec of specs) {
    const launchCommand = String(env[spec.binEnv] ?? '').trim();
    if (!launchCommand) continue;
    const rawArgs = String(env[spec.argsEnv] ?? '').trim();
    const launchArgs = rawArgs ? rawArgs.split(/\s+/).filter(Boolean) : [];
    hands.push(
      createNativeAppHand({
        id: spec.id,
        appName: spec.appName,
        costTier: 'deep',
        capabilities: ['desktop-app', 'native-client', 'ui'],
        launchCommand,
        launchArgs,
        handoffStore: options.handoffStore,
      }),
    );
  }
  return hands;
}
