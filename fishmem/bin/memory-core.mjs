#!/usr/bin/env node
// memory-core / bin/memory-core.mjs —— 公众一键启动统一入口（零配置拉起 Studio 3737 + 透明反代 3739）
//
// 用法：
//   npx github:Hatsuki009/memory-core           # 一键拉起 Studio (3737) + 透明反代 (3739)
//   memory-core                                 # 同上（数据默认存于 ~/.memory-core/memory，不随 npx 缓存丢失）
//   memory-core proxy --upstream <URL>          # 仅启动透明 OpenAI 反代
//   memory-core mcp [--persona <id>]            # 启动 10 工具 MCP Server
//   memory-core connect claude --write          # 一键接入 Claude / Cursor / Windsurf 等 MCP 客户端
//   memory-core <search|write|sleep|doctor|...> # 转发全部 CLI 子命令

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAntiHallucinationDemo } from '../src/demo.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const first = argv[0] || '';

function printHelp() {
  process.stdout.write(
    [
      'MemoryCore (formerly memorycore-memorycore) — 可审计的本地机械生命记忆核',
      '',
      '30 秒一键启动（默认拉起 Studio 3737 + 透明反代 3739）：',
      '  npx memory-core',
      '  memory-core [--port 3737] [--dir <记忆目录>] [--proxy-upstream <上游URL>]',
      '',
      '子命令：',
      '  memory-core demo [--en]        3 秒零 Key「防幻觉实锤」终端演示（隔离临时目录）',
      '  memory-core ui [参数]          启动 Bento Studio + 伴随反代（默认行为）',
      '  memory-core proxy [参数]       仅启动透明 OpenAI 反代（3739）',
      '  memory-core mcp [参数]         启动 10 工具 MCP Server',
      '  memory-core connect <客户端>   一键写入 Claude/Cursor/Windsurf/Cline MCP 配置',
      '  memory-core sleep [参数]       运行 P15 睡眠整理反刍',
      '  memory-core search <查询>      词法检索记忆库',
      '  memory-core --help             显示本帮助',
      '',
      '默认数据目录：~/.memory-core/memory（可通过 --dir 或 MEMORYCORE_DIR 指定）',
      '接入任意客户端：将 Base URL 设为 http://127.0.0.1:3739/v1 即可。',
      '',
    ].join('\n'),
  );
}

if (first === '--help' || first === '-h' || first === 'help') {
  printHelp();
  process.exit(0);
}

function forwardTo(scriptName, extraArgs) {
  const scriptPath = join(HERE, scriptName);
  const child = spawn(process.execPath, [scriptPath, ...extraArgs], {
    stdio: 'inherit',
    env: process.env,
  });
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    process.exit(code ?? 0);
  });
}

function ensureDefaultDirArgs(args) {
  const hasDir = args.some((a) => a === '--dir' || a === '-d' || a.startsWith('--dir='));
  if (hasDir || String(process.env.MEMORYCORE_DIR || '').trim()) return args;
  // 若在仓库本地且存在 ./memory 则优先复用，否则落盘 ~/.memory-core/memory（防止 npx 缓存回收丢数据）
  const localMem = resolve(HERE, '..', 'memory');
  const targetDir = existsSync(localMem) ? localMem : join(homedir(), '.memory-core', 'memory');
  mkdirSync(targetDir, { recursive: true });
  return ['--dir', targetDir, ...args];
}

if (first === 'demo') {
  const isEn = argv.includes('--en') || argv.includes('--english');
  runAntiHallucinationDemo({ lang: isEn ? 'en' : 'zh', write: (s) => process.stdout.write(s) });
  process.exit(0);
}

if (!first || first.startsWith('-')) {
  forwardTo('mem-ui.mjs', ensureDefaultDirArgs(argv));
} else if (first === 'ui' || first === 'studio' || first === 'start') {
  forwardTo('mem-ui.mjs', ensureDefaultDirArgs(argv.slice(1)));
} else if (first === 'proxy') {
  forwardTo('mem-proxy.mjs', ensureDefaultDirArgs(argv.slice(1)));
} else if (first === 'mcp') {
  forwardTo('mem-mcp.mjs', ensureDefaultDirArgs(argv.slice(1)));
} else {
  forwardTo('mem.mjs', argv);
}
