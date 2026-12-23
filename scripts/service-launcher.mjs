// @ts-check
// MemoryCore-Suite/scripts/service-launcher.mjs
// 无黑窗静默后台启动与日志落盘管理器（彻底消灭桌面 node/cmd 黑窗）

import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function isLocalPortOpen(port, timeoutMs = 400) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    const done = (ok) => {
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SUITE_DIR = path.resolve(THIS_DIR, '..');
export const WORKAREA_DIR = path.resolve(SUITE_DIR, '..');
export const LOGS_DIR = path.join(SUITE_DIR, 'logs');
const NODE_BIN = existsSync('Z:\\DeepseekFatFish\\nodejs\\node.exe')
  ? 'Z:\\DeepseekFatFish\\nodejs\\node.exe'
  : process.execPath;

export const SERVICE_DEFS = Object.freeze({
  '3737': {
    id: '3737',
    name: 'MemoryCore Studio',
    port: 3737,
    healthUrl: 'http://127.0.0.1:3737/api/ping',
    logFile: path.join(LOGS_DIR, '3737-memorycore.log'),
    cwd: SUITE_DIR,
    args: [path.join(SUITE_DIR, 'suite.mjs')],
    env: {},
  },
  '3738': {
    id: '3738',
    name: 'ModelHub 网关',
    port: 3738,
    healthUrl: 'http://127.0.0.1:3738/api/governor/stats',
    logFile: path.join(LOGS_DIR, '3738-modelhub.log'),
    cwd: path.join(SUITE_DIR, 'modelhub'),
    args: [
      path.join(SUITE_DIR, 'modelhub', 'bin', 'modelhub.mjs'),
      '--host', '127.0.0.1',
      '--port', '3738',
      '--no-open',
      '--data-dir', path.join(WORKAREA_DIR, 'modelhub', 'data'),
    ],
    env: { MODELHUB_GOVERNOR_ENABLED: '1' },
  },
  '3742': {
    id: '3742',
    name: 'Strategy-Router 工作台',
    port: 3742,
    healthUrl: 'http://127.0.0.1:3742/health',
    logFile: path.join(LOGS_DIR, '3742-router.log'),
    cwd: path.join(SUITE_DIR, 'strategy-router'),
    args: [
      path.join(SUITE_DIR, 'strategy-router', 'bin', 'strategy-router.mjs'),
      '--port', '3742',
      '--fast-url', 'http://127.0.0.1:3738/v1',
      '--deep-url', 'http://127.0.0.1:3738/v1',
      '--organ-url', 'http://127.0.0.1:3737',
    ],
    env: {},
  },
  '3743': {
    id: '3743',
    name: 'IM-Gateway 通道中心',
    port: 3743,
    healthUrl: 'http://127.0.0.1:3743/api/v1/im/inflight',
    logFile: path.join(LOGS_DIR, '3743-im-gateway.log'),
    cwd: path.join(SUITE_DIR, 'im-gateway'),
    args: [path.join(SUITE_DIR, 'im-gateway', 'bin', 'im-gateway.mjs')],
    env: {},
  },
});

function trimLogIfHuge(logFile, maxBytes = 2 * 1024 * 1024) {
  try {
    if (existsSync(logFile) && statSync(logFile).size > maxBytes) {
      truncateSync(logFile, 0);
    }
  } catch { /* ignore */ }
}

function quoteCmdArg(s) {
  const str = String(s || '');
  return /[\s"&|<>^]/.test(str) ? `"${str.replace(/"/g, '\\"')}"` : str;
}

/**
 * 静默无黑窗永久拉起单个服务（Windows 下走 Win32_Process.Create + ShowWindow=0 脱离 Job Object 真正永久常驻，零黑窗）。
 * @param {'3737' | '3738' | '3742' | '3743'} id
 */
export function launchHiddenService(id) {
  const def = SERVICE_DEFS[id];
  if (!def) throw new Error(`未知服务 ID: ${id}`);
  mkdirSync(LOGS_DIR, { recursive: true });
  trimLogIfHuge(def.logFile);
  const stamp = `\n[${new Date().toLocaleString('zh-CN', { hour12: false })}] ===== 静默启动 ${def.name} (:${def.port}) =====\n`;
  writeFileSync(def.logFile, stamp, { flag: 'a', encoding: 'utf8' });

  if (process.platform === 'win32') {
    const envPrefix = Object.entries(def.env || {})
      .map(([k, v]) => `set ${k}=${v}&& `)
      .join('');
    const nodeCmd = `${quoteCmdArg(NODE_BIN)} ${def.args.map(quoteCmdArg).join(' ')}`;
    const fullCmd = `cmd.exe /c "${envPrefix}${nodeCmd} >> ${quoteCmdArg(def.logFile)} 2>&1"`;
    const psSingle = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const psScript = [
      '$si = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly;',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psSingle(fullCmd)}; CurrentDirectory = ${psSingle(def.cwd)}; ProcessStartupInformation = $si };`,
      'Write-Output $r.ProcessId;',
    ].join('\n');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 8000,
    });
    const pid = Number(String(out || '').trim()) || 0;
    return { id: def.id, name: def.name, port: def.port, pid, logFile: def.logFile };
  }

  const fd = openSync(def.logFile, 'a');
  const child = spawn(NODE_BIN, def.args, {
    cwd: def.cwd,
    env: { ...process.env, ...def.env },
    detached: true,
    windowsHide: true,
    stdio: ['ignore', fd, fd],
  });
  child.unref();
  try { closeSync(fd); } catch { /* ignore */ }
  return { id: def.id, name: def.name, port: def.port, pid: child.pid, logFile: def.logFile };
}

// CLI 直接调用：node service-launcher.mjs start [all|3737|3738|3742|3743]
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2] || 'start';
  const target = process.argv[3] || 'all';
  if (cmd === 'start') {
    const ids = target === 'all' ? /** @type {const} */ (['3738', '3742', '3737', '3743']) : [/** @type {any} */ (target)];
    const launched = [];
    for (const id of ids) {
      const def = SERVICE_DEFS[id];
      const alreadyUp = def ? await isLocalPortOpen(def.port) : false;
      if (alreadyUp) {
        launched.push({ id: def.id, name: def.name, port: def.port, skipped: true, reason: 'already_running' });
      } else {
        launched.push(launchHiddenService(id));
      }
    }
    console.log(JSON.stringify({ ok: true, launched }, null, 2));
  }
}
