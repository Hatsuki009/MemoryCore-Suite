import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const SUITE_ROOT = resolve(__dirname, '..', '..');
const WORK_ROOT = resolve(SUITE_ROOT, '..');
const execFileAsync = promisify(execFile);
const HOST = '127.0.0.1';
const studioPort = Number(process.env.MEMORYCORE_PORT || 3737);

function nodeService(script, cwd, extraArgs = []) {
  return {
    cwd,
    command: process.execPath,
    args: [script, ...extraArgs],
    entry: script,
  };
}

export const DEFAULT_SERVICES = [
  {
    id: 'memorycore',
    name: '记忆工作台 (MemoryCore)',
    port: studioPort,
    ...nodeService(join(SUITE_ROOT, 'suite.mjs'), SUITE_ROOT),
  },
  {
    id: 'modelhub',
    name: 'ModelHub',
    port: 3738,
    ...nodeService(
      join(WORK_ROOT, 'modelhub', 'bin', 'modelhub.mjs'),
      join(WORK_ROOT, 'modelhub'),
      ['--host', '127.0.0.1', '--port', '3738', '--no-open'],
    ),
  },
  {
    id: 'context-governor',
    name: 'Context Governor',
    port: 3740,
    ...nodeService(
      join(WORK_ROOT, 'context-governor', 'bin', 'context-governor.mjs'),
      join(WORK_ROOT, 'context-governor'),
      [
        '--port',
        '3740',
        '--upstream',
        'http://127.0.0.1:3738/v1',
        '--no-organ',
        '--keep-turns',
        '10',
        '--max-total-tokens',
        '32000',
      ],
    ),
  },
  {
    id: 'strategy-router',
    name: '策略路由 (Strategy Router)',
    port: 3742,
    ...nodeService(
      join(WORK_ROOT, 'strategy-router', 'bin', 'strategy-router.mjs'),
      join(WORK_ROOT, 'strategy-router'),
      [
        '--port',
        '3742',
        '--fast-url',
        'http://127.0.0.1:3740/v1',
        '--deep-url',
        'http://127.0.0.1:3740/v1',
        '--organ-url',
        'http://127.0.0.1:' + studioPort,
      ],
    ),
  },
  {
    id: 'channel-organ',
    name: '通道中心 (Channel Organ)',
    port: 3743,
    ...nodeService(
      join(SUITE_ROOT, 'im-gateway', 'bin', 'im-gateway.mjs'),
      join(SUITE_ROOT, 'im-gateway'),
      ['--config', join(SUITE_ROOT, 'im-gateway', 'config.json')],
    ),
  },
];

export function matchesServiceIdentity(service, commandLine) {
  if (!commandLine || !service?.entry) return false;
  // Only recognize the direct executable + script layout used by nodeService.
  const fields = /^\s*(?:"([^"]+)"|([^\s"]+))\s+(?:"([^"]+)"|([^\s"]+))(?=\s|$)/.exec(commandLine);
  if (!fields) return false;
  function samePath(actual, expected) {
    const path = normalize(actual);
    const target = normalize(expected);
    return process.platform === 'win32'
      ? path.toLowerCase() === target.toLowerCase()
      : path === target;
  }
  return samePath(fields[1] || fields[2], service.command || process.execPath)
    && samePath(fields[3] || fields[4], service.entry);
}

function normalizeService(raw) {
  const id = String(raw?.id || '').trim();
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error(`无效的服务 ID: ${id || '(空)'}`);
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`服务 ${id} 的端口无效`);
  }
  const cwd = resolve(String(raw.cwd || process.cwd()));
  const args = Array.isArray(raw.args) ? raw.args.map(String) : [];
  const command = String(raw.command || process.execPath);
  let entry = raw.entry ? resolve(cwd, String(raw.entry)) : '';
  if (!entry && args[0] && /\.[cm]?js$/i.test(args[0])) entry = resolve(cwd, args[0]);
  if (!entry) throw new Error(`服务 ${id} 缺少入口脚本`);
  return {
    id,
    name: String(raw.name || id),
    port,
    cwd,
    command,
    args,
    entry,
  };
}

function defaultSleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function probeTcp(port, timeoutMs = 300) {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = net.createConnection({ host: HOST, port });
    const done = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(open);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

export function createSuiteServiceController(options = {}) {
  const platform = options.platform || process.platform;
  const sleep = options.sleep || defaultSleep;
  const spawnProcess = options.spawn || spawn;
  const killProcess = options.kill || ((pid) => process.kill(pid));
  const timeoutMs = Number.isFinite(options.timeoutMs) ? Number(options.timeoutMs) : 6000;
  const pollMs = Number.isFinite(options.pollMs) ? Number(options.pollMs) : 150;
  const runCommand = options.runCommand || (async (file, args, extraOptions = {}) => {
    const { stdout } = await execFileAsync(file, args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 6000,
      ...extraOptions,
    });
    return stdout;
  });
  // A dynamically allocated Studio has no fixed port for external service control.
  const services = (options.services ?? (studioPort === 0 ? [] : DEFAULT_SERVICES)).map(normalizeService);
  const byId = new Map(services.map((service) => [service.id, service]));

  async function readListeningMap() {
    const map = new Map();
    if (platform === 'win32') {
      const out = await runCommand('netstat', ['-ano', '-p', 'TCP'], { timeout: 4000 });
      for (const line of String(out).split(/\r?\n/)) {
        const match = line.match(/^\s*TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i);
        if (!match) continue;
        const port = Number(match[1]);
        const pid = Number(match[2]);
        if (!map.has(port) && pid > 0) map.set(port, pid);
      }
      return map;
    }
    try {
      const out = await runCommand('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-FpPn']);
      let currentPid = null;
      for (const line of String(out).split(/\r?\n/)) {
        if (line.startsWith('p')) currentPid = Number(line.slice(1));
        if (!line.startsWith('n') || !currentPid) continue;
        const match = line.match(/:(\d+)$/);
        if (!match) continue;
        const port = Number(match[1]);
        if (!map.has(port)) map.set(port, currentPid);
      }
    } catch {
      return map;
    }
    return map;
  }

  async function readProcessCommandLine(pid) {
    if (platform === 'win32') {
      try {
        const out = await runCommand('wmic', [
          'process',
          'where',
          `ProcessId=${pid}`,
          'get',
          'CommandLine',
          '/value',
        ]);
        const match = String(out).match(/^CommandLine=(.*)$/m);
        if (match && match[1].trim()) return match[1].trim();
      } catch {
        // Fall through to CIM.
      }
      try {
        const script = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; if ($p -and $p.CommandLine) { [Console]::Out.Write($p.CommandLine) }`;
        const out = await runCommand(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { timeout: 8000 },
        );
        return String(out || '').trim() || null;
      } catch {
        return null;
      }
    }
    try {
      const out = await runCommand('ps', ['-p', String(pid), '-o', 'command=']);
      return String(out || '').trim() || null;
    } catch {
      return null;
    }
  }

  async function waitForPortState(port, expectedOpen, waitMs = timeoutMs) {
    const deadline = Date.now() + waitMs;
    do {
      if ((await probeTcp(port)) === expectedOpen) return true;
      await sleep(pollMs);
    } while (Date.now() < deadline);
    return false;
  }

  async function listenerPid(port, waitMs = 1500) {
    const deadline = Date.now() + waitMs;
    do {
      const pid = (await readListeningMap()).get(port) || null;
      if (pid) return pid;
      await sleep(pollMs);
    } while (Date.now() < deadline);
    return null;
  }

  async function startOne(service, action = 'start', opts = {}) {
    const existingPid = (await readListeningMap()).get(service.port) || null;
    if (existingPid) {
      if (opts.protectedPid && Number(opts.protectedPid) === existingPid) {
        return {
          ok: true,
          action,
          serviceId: service.id,
          port: service.port,
          running: true,
          pid: existingPid,
          state: 'already_running',
          self: true,
        };
      }
      const commandLine = await readProcessCommandLine(existingPid);
      if (matchesServiceIdentity(service, commandLine)) {
        return {
          ok: true,
          action,
          serviceId: service.id,
          port: service.port,
          running: true,
          pid: existingPid,
          state: 'already_running',
        };
      }
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: true,
        pid: existingPid,
        state: commandLine ? 'port_in_use_by_other' : 'identity_unavailable',
        message: commandLine
          ? `端口 ${service.port} 被其他进程占用（PID ${existingPid}），已拒绝启动`
          : `无法核对端口 ${service.port} 的进程身份，已拒绝启动`,
      };
    }
    if (!existsSync(service.entry)) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: false,
        pid: null,
        state: 'missing_entry',
        message: `入口脚本不存在：${service.entry}`,
      };
    }

    let child = null;
    let spawnError = null;
    try {
      child = spawnProcess(service.command, service.args, {
        cwd: service.cwd,
        detached: service.id !== 'channel-organ' || process.platform !== 'win32',
        stdio: 'ignore',
        windowsHide: true,
      });
      child.once('error', (error) => { spawnError = error; });
      child.unref();
    } catch (error) {
      spawnError = error;
    }

    const deadline = Date.now() + timeoutMs;
    let opened = false;
    while (!opened && !spawnError && Date.now() < deadline) {
      opened = await probeTcp(service.port);
      if (!opened) await sleep(pollMs);
    }
    if (spawnError) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: false,
        pid: null,
        state: 'spawn_failed',
        message: spawnError?.message || String(spawnError),
      };
    }
    if (!opened) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: false,
        pid: null,
        state: 'start_timeout',
        message: `服务 ${service.id} 未在 ${timeoutMs}ms 内监听端口 ${service.port}`,
      };
    }

    const pid = await listenerPid(service.port);
    if (!pid) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: true,
        pid: null,
        state: 'listener_unknown',
        message: `端口 ${service.port} 已打开，但无法确认监听进程`,
      };
    }
    const commandLine = await readProcessCommandLine(pid);
    if (!matchesServiceIdentity(service, commandLine)) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: true,
        pid,
        state: commandLine ? 'port_in_use_by_other' : 'identity_unavailable',
        message: commandLine
          ? `端口 ${service.port} 的监听进程不是声明的服务，未执行停止`
          : `无法核对端口 ${service.port} 的进程身份`,
      };
    }
    return {
      ok: true,
      action,
      serviceId: service.id,
      port: service.port,
      running: true,
      pid,
      state: 'started',
    };
  }

  async function stopOne(service, action = 'stop', opts = {}) {
    const pid = (await readListeningMap()).get(service.port) || null;
    if (!pid) {
      return {
        ok: true,
        action,
        serviceId: service.id,
        port: service.port,
        running: false,
        pid: null,
        state: 'already_stopped',
      };
    }
    if (opts.protectedPid && Number(opts.protectedPid) === pid) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: true,
        pid,
        state: 'self_protected',
        message: '拒绝停止当前 Studio 进程；请从外部终端使用一次性命令',
      };
    }
    const commandLine = await readProcessCommandLine(pid);
    if (!commandLine) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: true,
        pid,
        state: 'identity_unavailable',
        message: `无法核对 PID ${pid} 的命令行，已拒绝停止`,
      };
    }
    if (!matchesServiceIdentity(service, commandLine)) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: true,
        pid,
        state: 'foreign_process',
        message: `端口 ${service.port} 由其他程序占用（PID ${pid}），已拒绝停止`,
      };
    }

    const currentPid = (await readListeningMap()).get(service.port);
    if (currentPid !== pid || await readProcessCommandLine(pid) !== commandLine) {
      return {
        ok: false, action, serviceId: service.id, port: service.port,
        running: Boolean(currentPid), pid: currentPid || null,
        state: 'listener_changed', message: '监听进程已变化，已取消停止操作',
      };
    }
    let killError = null;
    try {
      killProcess(pid);
    } catch (error) {
      killError = error;
    }
    const closed = await waitForPortState(service.port, false);
    if (!closed) {
      return {
        ok: false,
        action,
        serviceId: service.id,
        port: service.port,
        running: true,
        pid,
        state: 'stop_timeout',
        message: killError?.message || `PID ${pid} 未在 ${timeoutMs}ms 内释放端口 ${service.port}`,
      };
    }
    return {
      ok: true,
      action,
      serviceId: service.id,
      port: service.port,
      running: false,
      pid: null,
      previousPid: pid,
      state: 'stopped',
    };
  }

  async function restartOne(service, opts = {}) {
    const stopped = await stopOne(service, 'restart', opts);
    if (!stopped.ok) return stopped;
    const started = await startOne(service, 'restart');
    return { ...started, previousPid: stopped.previousPid || null };
  }

  async function listStatus(opts = {}) {
    const map = await readListeningMap();
    const protectedPid = opts.protectedPid ? Number(opts.protectedPid) : null;
    return {
      ok: true,
      services: services.map((service) => {
        const pid = map.get(service.port) || null;
        return {
          id: service.id,
          name: service.name,
          port: service.port,
          running: Boolean(pid),
          pid,
          self: Boolean(pid && protectedPid && pid === protectedPid),
        };
      }),
    };
  }

  async function bulk(actionBase, opts = {}) {
    const ordered = actionBase === 'stop' ? [...services].reverse() : services;
    const results = [];
    for (const service of ordered) {
      if (actionBase === 'start') results.push(await startOne(service, 'start', opts));
      else if (actionBase === 'stop') results.push(await stopOne(service, 'stop', opts));
      else results.push(await restartOne(service, opts));
    }
    return {
      ok: results.every((result) => result.ok || result.state === 'self_protected'),
      action: `${actionBase}-all`,
      results,
    };
  }

  function unknownService(action, id) {
    return {
      ok: false,
      action,
      serviceId: id || null,
      state: 'unknown_service',
      message: `未知服务：${id || '(空)'}`,
    };
  }

  async function start(id, opts = {}) {
    const service = byId.get(id);
    if (!service) return unknownService('start', id);
    return startOne(service, 'start', opts);
  }

  async function stop(id, opts = {}) {
    const service = byId.get(id);
    if (!service) return unknownService('stop', id);
    return stopOne(service, 'stop', opts);
  }

  async function restart(id, opts = {}) {
    const service = byId.get(id);
    if (!service) return unknownService('restart', id);
    return restartOne(service, opts);
  }

  async function startAll(opts = {}) {
    return bulk('start', opts);
  }

  async function stopAll(opts = {}) {
    return bulk('stop', opts);
  }

  async function restartAll(opts = {}) {
    return bulk('restart', opts);
  }

  async function run(action, id, opts = {}) {
    if (action === 'status') return listStatus(opts);
    if (action === 'start-all') return startAll(opts);
    if (action === 'stop-all') return stopAll(opts);
    if (action === 'restart-all') return restartAll(opts);
    if (action === 'start') return start(id, opts);
    if (action === 'stop') return stop(id, opts);
    if (action === 'restart') return restart(id, opts);
    return {
      ok: false,
      action,
      serviceId: id || null,
      state: 'unknown_action',
      message: `Unknown action: ${action}`,
    };
  }

  return {
    services,
    listStatus,
    start,
    stop,
    restart,
    startAll,
    stopAll,
    restartAll,
    run,
  };
}
