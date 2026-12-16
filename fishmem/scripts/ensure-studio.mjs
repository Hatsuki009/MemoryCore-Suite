#!/usr/bin/env node
// memorycore/scripts/ensure-studio.mjs —— 跨平台防重复静默后台确保运行器（无黑框、不占任务栏窗口）
//
// 职责：
//   1. 先探活 http://127.0.0.1:3737/api/health（兼容回退 /api/state），已运行则直接退出 (code 0)
//   2. 未运行则以 detached + windowsHide 方式无窗口后台拉起 bin/mem-ui.mjs，日志静默落盘至 memory/studio.log

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..');
const BIN_ENTRY = resolve(REPO_ROOT, 'bin', 'mem-ui.mjs');
const SILENT_VBS = resolve(HERE, 'launch-studio-silent.vbs');

const host = process.env.MEMORYCORE_HOST || '127.0.0.1';
const port = Number(process.env.MEMORYCORE_PORT || 3737);
const memDir = process.env.MEMORYCORE_DIR ? resolve(process.env.MEMORYCORE_DIR) : resolve(REPO_ROOT, 'memory');
const baseUrl = `http://${host}:${port}`;
const quiet = process.argv.includes('--quiet') || process.argv.includes('-q');

async function isReady(timeoutMs = 1200) {
  for (const path of ['/api/ping', '/api/state']) {
    try {
      const res = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) return true;
    } catch {
      // ignore
    }
  }
  return false;
}

async function main() {
  if (await isReady(1000)) {
    if (!quiet) console.log(`[memorycore] Studio 已在后台静默运行: ${baseUrl}`);
    return;
  }

  const childArgs = [BIN_ENTRY, '--host', host, '--port', String(port)];
  if (process.env.MEMORYCORE_DIR) {
    childArgs.push('--dir', memDir);
  }

  // Windows 下通过 wscript + SW_HIDE VBS 直启，彻底规避 libuv detached+CREATE_NEW_CONSOLE 弹出黑框窗口
  if (process.platform === 'win32' && existsSync(SILENT_VBS)) {
    const child = spawn('wscript.exe', ['//nologo', SILENT_VBS], {
      cwd: REPO_ROOT,
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
      env: {
        ...process.env,
        MEMORYCORE_HOST: host,
        MEMORYCORE_PORT: String(port),
        MEMORYCORE_DIR: memDir,
        MEMORYCORE_NODE_PATH: process.execPath,
      },
    });
    child.unref();
  } else {
    let stdio = 'ignore';
    try {
      mkdirSync(memDir, { recursive: true });
      const logFd = openSync(join(memDir, 'studio.log'), 'a');
      stdio = ['ignore', logFd, logFd];
    } catch {
      stdio = 'ignore';
    }

    const child = spawn(process.execPath, childArgs, {
      cwd: REPO_ROOT,
      detached: true,
      windowsHide: true,
      stdio,
      env: process.env,
    });
    child.unref();
  }

  for (let i = 0; i < 24; i += 1) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isReady(1000)) {
      if (!quiet) console.log(`[memorycore] Studio 后台静默启动成功: ${baseUrl}`);
      return;
    }
  }

  if (!quiet) {
    console.error(`[memorycore] Studio 后台拉起超时，请检查端口 ${port} 是否被占用`);
  }
  process.exitCode = 1;
}

main();
