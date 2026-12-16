// @ts-check
/**
 * 极简零依赖初始化向导：建库、验环境、生成 MCP 客户端配置片段。
 */

import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { buildMcpEntry } from './connect.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const TEMPLATE = join(PKG_ROOT, 'memory.example');
const MIN_NODE_MAJOR = 18;
const VERIFY_TIMEOUT_SECONDS = 3;

const TEMPLATE_RENAME = {
  'work/current-task.md': 'work/current-task.example.md',
  '00-永久.md': '00-永久.example.md',
};

const CLIENT_ORDER = ['claude', 'cursor', 'codex', 'opencode', 'antigravity'];

/** @type {Record<string, {label:string, location:string}>} */
const CLIENT_META = {
  claude: {
    label: 'Claude Code',
    location: '项目根目录 .mcp.json（或 Claude Code 的 MCP 配置界面）',
  },
  cursor: {
    label: 'Cursor',
    location: '设置 → MCP → mcp.json（通常位于 ~/.cursor/mcp.json）',
  },
  codex: {
    label: 'Codex',
    location: 'Codex 的 MCP 配置界面（导入 mcpServers JSON）',
  },
  opencode: {
    label: 'OpenCode',
    location: 'OpenCode 的 MCP 配置界面（导入 mcpServers JSON）',
  },
  antigravity: {
    label: 'Antigravity',
    location: '~/.gemini/config/mcp_config.json',
  },
};

const USAGE =
  '用法：memory-core init [--dir <path>] [--client claude|cursor|codex|opencode|antigravity|all] [--json]\n'
  + '      不给 --client 时默认输出全部客户端片段。\n'
  + '      3 秒验活：npx memory-core demo\n';

function nodeCheck() {
  const version = String(process.versions.node || '');
  const major = Number.parseInt(version.split('.')[0] || '0', 10);
  return {
    ok: Number.isFinite(major) && major >= MIN_NODE_MAJOR,
    version,
    major,
    required: `>=${MIN_NODE_MAJOR}`,
  };
}

function ensureWritable(dir) {
  let probe = '';
  let writable = false;
  let error = '';
  try {
    if (existsSync(dir) && !statSync(dir).isDirectory()) {
      throw new Error(`目标路径不是目录：${dir}`);
    }
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK);
    probe = join(dir, `.memory-core-init-probe-${process.pid}-${Date.now()}`);
    writeFileSync(probe, 'ok', 'utf8');
    writable = true;
  } catch (e) {
    error = String(e?.message ?? e);
  } finally {
    if (probe) {
      try {
        unlinkSync(probe);
      } catch {
        /* 探针删除失败不改变已经验证到的可写结论 */
      }
    }
  }
  return { writable, error };
}

function copySkeleton(root, force) {
  if (!existsSync(TEMPLATE)) {
    throw new Error(`缺少记忆库模板：${TEMPLATE}`);
  }

  const made = [];
  const preserved = [];
  const overwritten = [];

  /** @param {string} rel */
  const walk = (rel = '') => {
    const fromDir = join(TEMPLATE, rel);
    for (const ent of readdirSync(fromDir, { withFileTypes: true })) {
      const sourceRel = rel ? `${rel}/${ent.name}` : ent.name;
      const targetRel = TEMPLATE_RENAME[sourceRel] ?? sourceRel;
      const from = join(TEMPLATE, sourceRel);
      const to = join(root, targetRel);

      if (ent.isDirectory()) {
        if (!existsSync(to)) {
          mkdirSync(to, { recursive: true });
          made.push(`${targetRel}/`);
        }
        walk(sourceRel);
        continue;
      }

      if (existsSync(to) && !force) {
        preserved.push(targetRel);
        continue;
      }
      if (!existsSync(to)) {
        mkdirSync(dirname(to), { recursive: true });
        made.push(targetRel);
      } else {
        overwritten.push(targetRel);
      }
      copyFileSync(from, to);
    }
  };

  walk();
  const logsDir = join(root, 'logs');
  if (!existsSync(logsDir)) {
    mkdirSync(logsDir, { recursive: true });
    made.push('logs/');
  }
  return { made, preserved, overwritten };
}

export function normalizeInitClients(raw) {
  const value = String(raw || 'all').trim().toLowerCase();
  const normalized = value === 'claude-code' ? 'claude' : value;
  if (normalized === 'all') return [...CLIENT_ORDER];
  if (Object.hasOwn(CLIENT_META, normalized)) return [normalized];
  throw new Error(
    `未知客户端：${value || '(空)'}。可用：${CLIENT_ORDER.join(', ')}, all`,
  );
}

export function renderClientSnippets(dir, clients = CLIENT_ORDER) {
  const entry = buildMcpEntry({ dir });
  /** @type {Record<string, any>} */
  const out = {};
  for (const id of clients) {
    const meta = CLIENT_META[id];
    if (!meta) continue;
    out[id] = {
      label: meta.label,
      location: meta.location,
      config: {
        mcpServers: {
          memorycore: {
            command: entry.command,
            args: [...entry.args],
          },
        },
      },
    };
  }
  return out;
}

function verification(dir) {
  return {
    timeoutSeconds: VERIFY_TIMEOUT_SECONDS,
    command: 'npx memory-core demo',
    libraryStatus: `mem stat --dir "${dir}"`,
    hint: '3 秒验活：npx memory-core demo',
  };
}

/**
 * @param {{dir?:string, client?:string, force?:boolean}} [options]
 * @returns {Record<string, any>}
 */
export function initMemory(options = {}) {
  const dir = resolve(options.dir || join(process.cwd(), 'memory'));
  const node = nodeCheck();
  if (!node.ok) {
    return {
      ok: false,
      dir,
      checks: { node, writable: false },
      error: `Node ${node.required} 才能运行 memory-core，当前为 ${node.version || '未知'}`,
      made: [],
      preserved: [],
      overwritten: [],
      clients: {},
      verify: verification(dir),
    };
  }

  const writeCheck = ensureWritable(dir);
  if (!writeCheck.writable) {
    return {
      ok: false,
      dir,
      checks: { node, writable: false },
      error: `目标目录不可写：${writeCheck.error}`,
      made: [],
      preserved: [],
      overwritten: [],
      clients: {},
      verify: verification(dir),
    };
  }

  try {
    const copied = copySkeleton(dir, Boolean(options.force));
    const clients = normalizeInitClients(options.client || 'all');
    return {
      ok: true,
      dir,
      checks: { node, writable: true },
      ...copied,
      clients: renderClientSnippets(dir, clients),
      verify: verification(dir),
    };
  } catch (e) {
    return {
      ok: false,
      dir,
      checks: { node, writable: true },
      error: String(e?.message ?? e),
      made: [],
      preserved: [],
      overwritten: [],
      clients: {},
      verify: verification(dir),
    };
  }
}

function parseArgs(argv) {
  const out = {
    dir: '',
    client: 'all',
    json: false,
    force: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dir' || arg === '-d') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error(`${arg} 缺少路径`);
      out.dir = value;
    } else if (arg.startsWith('--dir=')) {
      out.dir = arg.slice('--dir='.length);
    } else if (arg === '--client') {
      const value = argv[++i];
      if (!value || value.startsWith('-')) throw new Error('--client 缺少值');
      out.client = value;
    } else if (arg.startsWith('--client=')) {
      out.client = arg.slice('--client='.length);
    } else if (arg === '--json') {
      out.json = true;
    } else if (arg === '--force') {
      out.force = true;
    } else if (arg === '--help' || arg === '-h') {
      out.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

function formatText(result) {
  const lines = [];
  if (!result.ok) {
    lines.push(`初始化失败：${result.error}`);
    lines.push(`Node：${result.checks?.node?.version || '未知'}（要求 ${result.checks?.node?.required || '>=18'}）`);
    lines.push(`可写：${result.checks?.writable ? '是' : '否'}`);
    return `${lines.join('\n')}\n`;
  }

  lines.push(`库已就绪：${result.dir}`);
  if (result.made?.length) lines.push(`新建目录：${result.made.join(', ')}`);
  if (result.preserved?.length) lines.push(`保留已有：${result.preserved.join(', ')}`);
  if (result.overwritten?.length) lines.push(`显式覆盖：${result.overwritten.join(', ')}`);
  lines.push(`Node：${result.checks.node.version}（${result.checks.node.required}）`);
  lines.push('可写：是');
  lines.push('', 'MCP mcpServers 配置片段：');

  for (const [id, item] of Object.entries(result.clients || {})) {
    lines.push(`--- ${id} · ${item.label} ---`);
    lines.push(`位置：${item.location}`);
    lines.push(JSON.stringify(item.config, null, 2));
    lines.push('');
  }
  lines.push(result.verify.hint);
  lines.push(`库状态：${result.verify.libraryStatus}`);
  return `${lines.join('\n')}\n`;
}

/**
 * @param {string[]} argv
 * @param {{stdout?:(text:string)=>void, stderr?:(text:string)=>void}} [io]
 */
export function runInitCli(argv, io = {}) {
  const stdout = io.stdout || ((text) => process.stdout.write(text));
  const stderr = io.stderr || ((text) => process.stderr.write(text));
  let args;
  try {
    args = parseArgs(argv);
    if (args.help) {
      stdout(`${USAGE}\n`);
      return 0;
    }
    normalizeInitClients(args.client);
  } catch (e) {
    const message = String(e?.message ?? e);
    if (argv.includes('--json')) stdout(`${JSON.stringify({ ok: false, error: message }, null, 2)}\n`);
    else stderr(`${message}\n\n${USAGE}\n`);
    return 1;
  }

  const result = initMemory({ dir: args.dir, client: args.client, force: args.force });
  if (args.json) {
    stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    stdout(formatText(result));
  } else {
    stderr(formatText(result));
  }

  if (result.ok) return 0;
  return result.error?.startsWith('Node ') ? 3 : 1;
}
