import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { probePort } from './ecosystem.mjs';

const installation = fileURLToPath(new URL('../../../../OneBot/SnowLuma-2.4.2-win-x64/', import.meta.url));
const legacy = [3000, 3001, 5099, 5100, 3100];
const ports = [...legacy, 5101, 3010, 3011, 3743];

function checkInstallation(dir) {
  const read = file => JSON.parse(readFileSync(join(dir, file), 'utf8').replace(/^\uFEFF/, ''));
  try {
    const pkg = read('package.json');
    if (pkg.name !== '@snowluma/runtime' || pkg.version !== '2.4.2' ||
        !existsSync(join(dir, 'node.exe')) || !existsSync(join(dir, 'index.mjs'))) {
      return '请检查 SnowLuma 2.4.2 完整版安装目录';
    }
    const runtime = read('config/runtime.json');
    const networks = read('config/onebot.json').networks;
    const valid = (servers, port) => servers?.length === 1 &&
      servers[0].host === '127.0.0.1' && servers[0].port === port && !!servers[0].accessToken;
    if (runtime.webuiHost !== '127.0.0.1' || runtime.webuiPort !== 5101 ||
        !valid(networks.httpServers, 3010) || !valid(networks.wsServers, 3011) ||
        networks.httpServers[0].accessToken !== networks.wsServers[0].accessToken) {
      return '请检查本地 5101 / 3010 / 3011 配置及 OneBot 令牌一致性';
    }
    return '';
  } catch {
    return '未找到 SnowLuma 2.4.2 或配置不可读';
  }
}

async function launch(dir, guarded) {
  const tmp = join(dir, 'tmp');
  mkdirSync(tmp, { recursive: true });
  const node = join(dir, 'node.exe');
  const options = { cwd: dir, windowsHide: true, env: { ...process.env, TEMP: tmp, TMP: tmp } };
  await promisify(execFile)(node, ['check-node-version.cjs'], { ...options, timeout: 5000 });
  if (guarded) {
    await promisify(execFile)(node, ['guard.mjs', '--once'], options);
    return;
  }
  const child = spawn(node, ['index.mjs'], { ...options, detached: process.platform !== 'win32', stdio: 'ignore' });
  await once(child, 'spawn');
  child.unref();
  return child;
}

export function createSnowLumaControl(serviceControl, options = {}) {
  const { dir = installation, probe = probePort, request = fetch, run = launch } = options;
  let pending;
  let child;

  async function local(port, path) {
    return request('http://127.0.0.1:' + port + path, {
      redirect: 'error', signal: AbortSignal.timeout(1200),
    });
  }

  async function status() {
    const listening = (await Promise.all(ports.map(async port => await probe(port) ? port : null))).filter(Boolean);
    const conflicts = legacy.filter(port => listening.includes(port));
    const web = listening.includes(5101) && await local(5101, '/')
      .then(async r => r.ok && /<title>SnowLuma\b/i.test(await r.text())).catch(() => false);
    const health = listening.includes(3743) && await local(3743, '/health')
      .then(r => r.ok && r.json()).catch(() => null);
    const gateway = health?.service === 'im-gateway' && Array.isArray(health.adapters);
    const adapter = gateway && health.adapters.find(item => item?.adapter === 'qq-onebot');
    const matched = adapter && /^http:\/\/127\.0\.0\.1:3010\/?$/.test(adapter.httpUrl) &&
      /^ws:\/\/127\.0\.0\.1:3011\/?$/.test(adapter.wsUrl);
    const bridge = !gateway ? '网关未就绪' : !matched ? '请在 Bot 通道配置普通 QQ 的 3010 / 3011 和令牌'
      : adapter.status === 'online' ? '网关 WS 在线' : '网关等待连接';
    let blocked = checkInstallation(dir);
    if (conflicts.length) blocked = '请先退出旧 QQ 桥或处理端口占用 ' + conflicts.join(' / ');
    else if (listening.includes(3743) && !gateway) blocked = '3743 未识别为通道中心';
    else if (!web && listening.some(port => [5101, 3010, 3011].includes(port))) {
      blocked = '新版端口已占用，尚未确认 SnowLuma 控制台，请刷新';
    }
    const guarded = existsSync(join(dir, 'guard.mjs'));
    const online = web && listening.includes(3010) && listening.includes(3011) &&
      Boolean(matched && adapter.status === 'online');
    return { ok: true, listening, web, gateway, bridge, blocked, guarded, online };
  }

  async function startOnce() {
    let state = await status();
    if (state.blocked) return state;
    if (!state.gateway) {
      const result = await serviceControl.start('channel-organ', { protectedPid: process.pid });
      state = await status();
      if (!result.ok || !state.gateway) return { ...state, blocked: '通道中心启动未就绪，请刷新' };
      if (state.blocked) return state;
    }
    if (state.online) return state;
    if (state.guarded) {
      await run(dir, true);
      return status();
    }
    if (state.web) return state;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      child = await run(dir, false);
    }
    for (let i = 0; i < 40; i++) {
      if (child.exitCode !== null || child.signalCode !== null) break;
      await sleep(250);
      if (await probe(5101)) break;
    }
    state = await status();
    if (!state.web && !state.blocked) state.blocked = '控制台尚未就绪，请刷新或检查 SnowLuma 本地日志';
    return state;
  }

  return {
    status,
    start() {
      pending ??= startOnce().finally(() => { pending = null; });
      return pending;
    },
  };
}
