import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import qrcode from 'qrcode-generator';

import { createRemoteAuth } from './remote-auth.mjs';

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui', 'm');
const GATEWAY_TIMEOUT_MS = 15_000;

const ASSETS = new Map([
  ['/m', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/m/', { file: 'index.html', type: 'text/html; charset=utf-8', cache: 'no-store' }],
  ['/m/app.js', { file: 'app.js', type: 'text/javascript; charset=utf-8', cache: 'no-cache' }],
  ['/m/style.css', { file: 'style.css', type: 'text/css; charset=utf-8', cache: 'no-cache' }],
  ['/m/manifest.webmanifest', { file: 'manifest.webmanifest', type: 'application/manifest+json; charset=utf-8', cache: 'no-cache' }],
  ['/m/sw.js', { file: 'sw.js', type: 'text/javascript; charset=utf-8', cache: 'no-store' }],
  ['/m/icon.svg', { file: 'icon.svg', type: 'image/svg+xml; charset=utf-8', cache: 'public, max-age=86400' }],
]);

function trimSlash(value) {
  return String(value || '').replace(/\/+$/, '');
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > limit) {
        reject(new Error('request_too_large'));
        req.destroy();
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolveBody(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

function sendAsset(req, res, asset) {
  const filePath = path.join(UI_DIR, asset.file);
  if (!existsSync(filePath)) {
    sendJson(res, 404, { ok: false, error: 'asset_not_found' });
    return;
  }
  const headers = {
    'content-type': asset.type,
    'cache-control': asset.cache,
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'x-frame-options': 'DENY',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
  };
  if (asset.file === 'index.html') {
    headers['content-security-policy'] = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(readFileSync(filePath));
}

function qrSvg(text) {
  if (!text) return '';
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    return qr.createSvgTag({ cellSize: 7, margin: 4, scalable: true });
  } catch {
    return '';
  }
}

/**
 * @param {{
 *   root: string,
 *   env?: Record<string, string | undefined>,
 *   gatewayUrl?: string,
 *   fetchFn?: typeof fetch,
 *   now?: () => number,
 *   stateFile?: string,
 * }} opts
 */
export function createRemoteConsole(opts) {
  const gatewayUrl = trimSlash(opts.gatewayUrl || opts.env?.IM_GATEWAY_URL || 'http://127.0.0.1:3743');
  const fetchFn = opts.fetchFn || fetch;
  const auth = createRemoteAuth({
    stateFile: opts.stateFile || path.join(opts.root, 'studio', 'remote-access.json'),
    env: opts.env,
    now: opts.now,
  });

  function denied(res, policy) {
    sendJson(res, 403, { ok: false, error: policy.reason || 'access_denied' });
  }

  function requireAuth(req, res) {
    const result = auth.authenticate(req);
    if (!result.ok) {
      sendJson(res, result.status, { ok: false, error: result.error });
      return null;
    }
    return result;
  }

  function mutationAllowed(req, result) {
    if (req.method === 'GET' || req.method === 'HEAD') return true;
    if (!auth.originAllowed(req, result.policy)) return false;
    if (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] === 'cross-site') return false;
    const contentType = String(req.headers['content-type'] || '');
    return req.method === 'DELETE' || /^application\/json(?:;|$)/i.test(contentType);
  }

  async function gatewayFetch(pathname, init = {}) {
    return fetchFn(`${gatewayUrl}${pathname}`, {
      ...init,
      signal: init.signal || AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
  }

  async function relayJson(req, res, upstreamPath, init = {}) {
    try {
      const upstream = await gatewayFetch(upstreamPath, init);
      const text = await upstream.text();
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      });
      res.end(text);
    } catch {
      sendJson(res, 503, { ok: false, error: 'im_gateway_unavailable' });
    }
  }

  async function relayStream(req, res, upstreamPath) {
    const abort = new AbortController();
    let closed = false;
    res.on('close', () => {
      closed = true;
      abort.abort();
    });
    try {
      const headers = { accept: 'text/event-stream' };
      const lastEventId = String(req.headers['last-event-id'] || '').trim();
      if (lastEventId) headers['last-event-id'] = lastEventId;
      const upstream = await gatewayFetch(upstreamPath, { headers, signal: abort.signal });
      if (!upstream.ok || !upstream.body) {
        sendJson(res, upstream.status || 503, { ok: false, error: 'stream_unavailable' });
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-store, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
        'x-content-type-options': 'nosniff',
      });
      res.flushHeaders?.();
      const reader = upstream.body.getReader();
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value?.byteLength) res.write(Buffer.from(value));
      }
      if (!closed) res.end();
    } catch {
      if (!closed && !res.headersSent) sendJson(res, 503, { ok: false, error: 'im_gateway_unavailable' });
      else if (!closed) res.end();
    }
  }

  async function handle(req, res, url) {
    const pathname = url.pathname;
    const isPwa = pathname === '/m' || pathname.startsWith('/m/');
    const isApi = pathname.startsWith('/api/remote/v1');
    const method = String(req.method || 'GET').toUpperCase();
    const policy = auth.policyFor(req);
    if (!isPwa && !isApi) {
      if (policy.allowed && policy.directLoopback) return false;
      denied(res, policy);
      return true;
    }
    if (!policy.allowed) {
      denied(res, policy);
      return true;
    }

    if (isPwa) {
      const asset = ASSETS.get(pathname);
      if (!asset) {
        sendJson(res, 404, { ok: false, error: 'not_found' });
        return true;
      }
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      sendAsset(req, res, asset);
      return true;
    }

    if (method === 'POST' && pathname === '/api/remote/v1/pairing/start') {
      const issued = auth.issuePairing(req);
      if (!issued.ok) {
        sendJson(res, issued.status, { ok: false, error: issued.error });
        return true;
      }
      sendJson(res, 200, { ...issued, qrSvg: qrSvg(issued.pairUrl) });
      return true;
    }

    if (method === 'POST' && pathname === '/api/remote/v1/pair') {
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid_json' });
        return true;
      }
      const paired = auth.exchange(req, body);
      if (!paired.ok) {
        sendJson(res, paired.status, { ok: false, error: paired.error });
        return true;
      }
      const cookie = auth.cookieFor(`${paired.device.id}.${paired.token}`, paired.https);
      sendJson(res, 200, { ok: true, device: paired.device }, { 'set-cookie': cookie });
      return true;
    }

    const identity = requireAuth(req, res);
    if (!identity) return true;
    if (!mutationAllowed(req, identity)) {
      sendJson(res, 403, { ok: false, error: 'origin_or_content_type_rejected' });
      return true;
    }

    if (method === 'GET' && pathname === '/api/remote/v1/me') {
      sendJson(res, 200, {
        ok: true,
        device: identity.device,
        https: auth.effectiveHttps(req, identity.policy),
        configuredOrigin: auth.configuredOrigin,
        devHttp: identity.policy.devHttp,
      });
      return true;
    }

    if (method === 'DELETE' && pathname === '/api/remote/v1/device') {
      auth.revoke(identity.device.id);
      sendJson(res, 200, { ok: true }, {
        'set-cookie': auth.clearCookie(auth.effectiveHttps(req, identity.policy)),
      });
      return true;
    }

    if (method === 'GET' && pathname === '/api/remote/v1/sessions') {
      await relayJson(req, res, '/api/v1/im/control/sessions');
      return true;
    }

    if (method === 'GET' && pathname === '/api/remote/v1/approvals') {
      await relayJson(req, res, '/api/v1/im/control/approvals');
      return true;
    }

    if (method === 'GET' && pathname === '/api/remote/v1/stream') {
      await relayStream(req, res, '/api/v1/im/control/stream');
      return true;
    }

    const sessionAction = /^\/api\/remote\/v1\/sessions\/([^/]+)\/(command|abort|memory-mode)$/.exec(pathname);
    if (sessionAction) {
      const sessionId = decodeURIComponent(sessionAction[1]);
      const action = sessionAction[2];
      const expectedMethod = action === 'memory-mode' ? 'PUT' : 'POST';
      if (method !== expectedMethod) {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      let body = {};
      if (method !== 'DELETE') {
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid_json' });
          return true;
        }
      }
      const headers = { 'content-type': 'application/json' };
      const idempotencyKey = String(req.headers['idempotency-key'] || body.requestId || '').trim().slice(0, 120);
      if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
      body.deviceId = identity.device.id;
      await relayJson(
        req,
        res,
        `/api/v1/im/control/sessions/${encodeURIComponent(sessionId)}/${action}`,
        { method, headers, body: JSON.stringify(body) },
      );
      return true;
    }

    const approvalAction = /^\/api\/remote\/v1\/approvals\/([^/]+)$/.exec(pathname);
    if (approvalAction) {
      if (method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
        return true;
      }
      let body;
      try {
        body = await readJson(req);
      } catch (error) {
        sendJson(res, 400, { ok: false, error: error instanceof Error ? error.message : 'invalid_json' });
        return true;
      }
      const approvalId = decodeURIComponent(approvalAction[1]);
      body.deviceId = identity.device.id;
      await relayJson(
        req,
        res,
        `/api/v1/im/control/approvals/${encodeURIComponent(approvalId)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
      );
      return true;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
    return true;
  }

  return { handle, auth };
}
