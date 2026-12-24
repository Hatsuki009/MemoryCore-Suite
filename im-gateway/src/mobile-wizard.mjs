// @ts-check
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITE_ROOT = resolve(HERE, '..', '..');
const STUDIO_BASE = 'http://127.0.0.1:3737';

function listLanIps() {
  const nets = networkInterfaces();
  /** @type {Array<{ name: string, address: string }>} */
  const out = [];
  for (const [name, list] of Object.entries(nets)) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      if (item.address.startsWith('169.254.')) continue;
      out.push({ name, address: item.address });
    }
  }
  out.sort((a, b) => {
    const score = (ip) => (ip.startsWith('192.168.') ? 3 : (ip.startsWith('10.') ? 2 : 1));
    return score(b.address) - score(a.address);
  });
  return out;
}

function detectCloudflared() {
  const cmd = process.platform === 'win32' ? 'where' : 'which';
  try {
    const res = spawnSync(cmd, ['cloudflared'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (res.status === 0 && res.stdout.trim()) {
      return { installed: true, path: res.stdout.trim().split(/\r?\n/)[0] };
    }
  } catch {}
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    const userProfile = process.env.USERPROFILE || '';
    const candidates = [
      'C:\\Program Files (x86)\\cloudflared\\cloudflared.exe',
      'C:\\Program Files\\cloudflared\\cloudflared.exe',
      localAppData ? resolve(localAppData, 'Microsoft', 'WinGet', 'Links', 'cloudflared.exe') : '',
      userProfile ? resolve(userProfile, 'scoop', 'shims', 'cloudflared.exe') : '',
    ].filter(Boolean);
    for (const p of candidates) {
      if (existsSync(p)) return { installed: true, path: p };
    }
    // 刷新注册表 Machine + User PATH（解决进程启动后新安装的 winget/msi 工具找不到的问题）
    try {
      const ps = spawnSync('powershell', [
        '-NoProfile',
        '-Command',
        "$env:Path = [Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'); (Get-Command cloudflared -ErrorAction SilentlyContinue).Source",
      ], { encoding: 'utf8', timeout: 4000, windowsHide: true });
      const found = String(ps.stdout || '').trim().split(/\r?\n/)[0];
      if (found && existsSync(found)) {
        return { installed: true, path: found };
      }
    } catch {}
  }
  return { installed: false, path: '' };
}

async function checkStudioAlive() {
  try {
    const res = await fetch(`${STUDIO_BASE}/m/`, { signal: AbortSignal.timeout(2500) });
    return res.ok;
  } catch {
    return false;
  }
}

export function createMobileWizard() {
  /** @type {import('node:child_process').ChildProcess | null} */
  let tunnelProc = null;
  let tunnelUrl = '';
  let tunnelError = '';
  let tunnelStartedAt = 0;

  async function getStatus() {
    const cf = detectCloudflared();
    const studioReady = await checkStudioAlive();
    return {
      ok: true,
      lanIps: listLanIps(),
      cloudflared: cf,
      tunnel: {
        running: Boolean(tunnelProc && tunnelProc.exitCode === null),
        url: tunnelUrl,
        error: tunnelError,
        startedAt: tunnelStartedAt,
      },
      studio: {
        url: STUDIO_BASE,
        ready: studioReady,
      },
    };
  }

  async function startTunnel() {
    if (tunnelProc && tunnelProc.exitCode === null && tunnelUrl) {
      return { ok: true, status: 200, url: tunnelUrl, running: true };
    }
    const cf = detectCloudflared();
    if (!cf.installed) {
      return {
        ok: false,
        status: 400,
        error: 'cloudflared_not_installed',
        installCommand: 'winget install --id Cloudflare.cloudflared -e',
      };
    }
    stopTunnel();
    tunnelError = '';
    tunnelUrl = '';
    tunnelStartedAt = Date.now();

    return new Promise((resolvePromise) => {
      let settled = false;
      const done = (payload) => {
        if (settled) return;
        settled = true;
        resolvePromise(payload);
      };
      const proc = spawn(cf.path || 'cloudflared', ['tunnel', '--url', STUDIO_BASE], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      tunnelProc = proc;

      const onChunk = (buf) => {
        const text = String(buf || '');
        const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
        if (match) {
          tunnelUrl = match[0];
          done({ ok: true, status: 200, url: tunnelUrl, running: true });
        }
      };
      proc.stdout?.on('data', onChunk);
      proc.stderr?.on('data', onChunk);
      proc.on('error', (err) => {
        tunnelError = err instanceof Error ? err.message : String(err);
        tunnelProc = null;
        done({ ok: false, status: 500, error: tunnelError });
      });
      proc.on('exit', (code) => {
        if (tunnelProc === proc) {
          tunnelProc = null;
          if (!tunnelUrl) {
            tunnelError = `cloudflared exited (${code})`;
            done({ ok: false, status: 500, error: tunnelError });
          }
        }
      });

      setTimeout(() => {
        if (!settled) {
          done({
            ok: false,
            status: 504,
            error: 'tunnel_timeout',
            detail: '等待 Cloudflare 分配域名超时，请检查网络连接后重试。',
          });
        }
      }, 18_000).unref?.();
    });
  }

  function stopTunnel() {
    if (tunnelProc && tunnelProc.exitCode === null) {
      try { tunnelProc.kill(); } catch {}
    }
    tunnelProc = null;
    tunnelUrl = '';
    tunnelStartedAt = 0;
    return { ok: true, status: 200, running: false };
  }

  async function applyStudioConfig(body = {}) {
    const mode = String(body.mode || 'lan').trim().toLowerCase();
    const env = { ...process.env };
    delete env.ALLOW_LAN_HTTP_DEV;
    delete env.MEMORYCORE_TRUSTED_PROXIES;
    delete env.MEMORYCORE_REMOTE_ORIGIN;

    if (mode === 'lan') {
      env.ALLOW_LAN_HTTP_DEV = '1';
    } else if (mode === 'cloudflare' || mode === 'https') {
      const origin = String(body.origin || tunnelUrl || '').trim().replace(/\/+$/, '');
      if (!/^https:\/\/[^/\s]+$/i.test(origin)) {
        return { ok: false, status: 400, error: 'valid_https_origin_required' };
      }
      const trustedProxies = String(body.trustedProxies || '127.0.0.1').trim() || '127.0.0.1';
      env.MEMORYCORE_TRUSTED_PROXIES = trustedProxies;
      env.MEMORYCORE_REMOTE_ORIGIN = origin;
    } else {
      return { ok: false, status: 400, error: 'invalid_mode' };
    }

    // 停掉当前 3737 监听进程
    if (process.platform === 'win32') {
      spawnSync('powershell', [
        '-NoProfile',
        '-Command',
        "Get-NetTCPConnection -LocalPort 3737 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue }",
      ], { windowsHide: true, timeout: 5000 });
    }

    const child = spawn(process.execPath, [resolve(SUITE_ROOT, 'suite.mjs')], {
      cwd: SUITE_ROOT,
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();

    // 轮询等待 3737 就绪
    for (let i = 0; i < 16; i += 1) {
      await new Promise((r) => setTimeout(r, 400));
      if (await checkStudioAlive()) {
        return {
          ok: true,
          status: 200,
          mode,
          origin: env.MEMORYCORE_REMOTE_ORIGIN || '',
          allowLanHttpDev: env.ALLOW_LAN_HTTP_DEV === '1',
        };
      }
    }
    return { ok: false, status: 504, error: 'studio_restart_timeout' };
  }

  async function createPairing(body = {}) {
    const baseUrl = String(body.baseUrl || tunnelUrl || STUDIO_BASE).trim().replace(/\/+$/, '');
    try {
      const res = await fetch(`${STUDIO_BASE}/api/remote/v1/pairing/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ origin: baseUrl }),
        signal: AbortSignal.timeout(5000),
      });
      const data = await res.json();
      if (!res.ok || data?.ok === false) {
        return { ok: false, status: res.status || 502, error: data?.error || 'pairing_start_failed' };
      }
      const code = String(data.code || '');
      const mobileUrl = `${baseUrl}/m/#pair=${encodeURIComponent(code)}`;
      return {
        ok: true,
        status: 200,
        code,
        expiresAt: data.expiresAt || null,
        qrSvg: data.qrSvg || '',
        mobileUrl,
        baseUrl,
      };
    } catch (err) {
      return { ok: false, status: 502, error: err instanceof Error ? err.message : 'studio_unreachable' };
    }
  }

  return {
    getStatus,
    startTunnel,
    stopTunnel,
    applyStudioConfig,
    createPairing,
    dispose: stopTunnel,
  };
}
