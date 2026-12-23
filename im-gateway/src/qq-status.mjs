import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';

const bridgeRoot = new URL('../../../qq-bridge/', import.meta.url);
async function loadConfig() {
  const config = JSON.parse(await readFile(new URL('config.json', bridgeRoot), 'utf8'));
  const configured = String(config.consoleToken || '').trim();
  const token = /^[\w-]{16,128}$/.test(configured) ? configured
    : await readFile(new URL('state/console-token', bridgeRoot), 'utf8').then(s => s.trim()).catch(() => '');
  return { ...config, consoleToken: token };
}

function checkSocket(port) {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port, timeout: 1000 });
    function finish(open) {
      socket.destroy();
      resolve(open);
    }
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

// Only return status fields. The bridge response also contains private chat activity.
export async function readQqStatus({ request = fetch, probe = checkSocket, config = loadConfig } = {}) {
  const settings = await config().catch(() => ({}));
  const snow = settings.snowluma || {};
  const local = (port, path, headers = {}) => request('http://127.0.0.1:' + port + path, {
    headers, redirect: 'error', signal: AbortSignal.timeout(1800),
  });
  async function json(port, path, headers) {
    try {
      const response = await local(port, path, headers);
      if (response.ok) return await response.json();
      await response.body?.cancel();
    } catch {}
    return null;
  }
  async function web(port) {
    try {
      const response = await local(port, '/');
      return response.ok && /<title>SnowLuma\b/i.test(await response.text());
    } catch { return false; }
  }
  const onebot = async path => {
    if (!/^http:\/\/(127\.0\.0\.1|localhost):3000\/?$/.test(snow.httpUrl)) return null;
    const result = await json(3000, path, snow.accessToken ? { authorization: 'Bearer ' + snow.accessToken } : {});
    return result?.retcode === 0 ? result.data : null;
  };
  const [web5099, web5100, http, ws, consoleOpen, login, status, bridge] = await Promise.all([
    web(5099), web(5100), probe(3000), probe(3001), probe(3100),
    onebot('/get_login_info'), onebot('/get_status'),
    settings.consoleToken && Number(settings.consolePort) === 3100
      ? json(3100, '/api/status', { 'x-console-token': settings.consoleToken }) : null,
  ]);
  const health = bridge?.snowluma;
  const age = health?.lastPacketAgoMs;
  const recent = Number.isFinite(age) && age >= 0 && age < 90000;
  const loggedIn = Number(login?.user_id) > 0 && status?.online === true && status?.good === true;
  const connected = /^ws:\/\/(127\.0\.0\.1|localhost):3001\/?$/.test(snow.wsUrl) &&
    health?.connected === true && health.accountOnline === true && health.good === true &&
    !health.silent && !health.degraded && recent;
  return {
    ok: true, webPort: web5099 ? 5099 : web5100 ? 5100 : null, http, ws, consoleOpen,
    loggedIn, connected, dshReady: bridge?.dshReady === true, checkedAt: Date.now(),
    ready: Boolean(http && ws && consoleOpen && loggedIn && connected && bridge?.dshReady === true),
  };
}
