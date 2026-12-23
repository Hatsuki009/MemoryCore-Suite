import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';

const COOKIE_NAME = 'mc_remote';
const PAIR_TTL_MS = 2 * 60 * 1000;
const SESSION_MAX_AGE_SEC = 30 * 24 * 60 * 60;
const MAX_DEVICES = 32;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function normalizeIp(raw) {
  let value = String(raw || '').trim().toLowerCase();
  if (value.startsWith('[') && value.includes(']')) value = value.slice(1, value.indexOf(']'));
  const zone = value.indexOf('%');
  if (zone >= 0) value = value.slice(0, zone);
  if (value.startsWith('::ffff:')) value = value.slice(7);
  return value;
}

function parseIpv4(value) {
  const parts = normalizeIp(value).split('.');
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) return null;
  const bytes = parts.map(Number);
  return bytes.every((part) => part >= 0 && part <= 255) ? bytes : null;
}

function ipv4Number(value) {
  const bytes = parseIpv4(value);
  if (!bytes) return null;
  return (((bytes[0] << 24) >>> 0) + (bytes[1] << 16) + (bytes[2] << 8) + bytes[3]) >>> 0;
}

function matchesAddress(ip, entry) {
  const cleanIp = normalizeIp(ip);
  const [rawBase, rawBits] = String(entry || '').trim().split('/');
  const base = normalizeIp(rawBase);
  if (!rawBits) return cleanIp === base;
  const baseNumber = ipv4Number(base);
  const actualNumber = ipv4Number(cleanIp);
  const bits = Number(rawBits);
  if (baseNumber === null || actualNumber === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (baseNumber & mask) === (actualNumber & mask);
}

export function isLoopbackAddress(raw) {
  const ip = normalizeIp(raw);
  return ip === '127.0.0.1' || ip === '::1' || ip.startsWith('127.');
}

function isPrivateAddress(raw) {
  const ip = normalizeIp(raw);
  if (isLoopbackAddress(ip)) return true;
  const number = ipv4Number(ip);
  if (number !== null) {
    return ((number & 0xff000000) >>> 0) === 0x0a000000
      || ((number & 0xfff00000) >>> 0) === 0xac100000
      || ((number & 0xffff0000) >>> 0) === 0xc0a80000
      || ((number & 0xffff0000) >>> 0) === 0xa9fe0000;
  }
  return ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80:');
}

function firstHeader(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  return String(raw || '').split(',')[0].trim();
}

function hasForwardingHeaders(req) {
  return Boolean(
    req.headers['x-forwarded-for']
    || req.headers['x-forwarded-proto']
    || req.headers['forwarded'],
  );
}

function normalizeOrigin(raw) {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return url.origin;
  } catch {
    return '';
  }
}

function originFromRequest(req, protocol = 'http') {
  const host = String(req.headers.host || '').trim();
  if (!host) return '';
  return normalizeOrigin(`${protocol}://${host}`);
}

function lanDevOrigin(req) {
  const host = String(req.headers.host || '');
  const portMatch = /:(\d+)$/.exec(host);
  const port = portMatch ? `:${portMatch[1]}` : '';
  const candidates = [];
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses || []) {
      if (address.family !== 'IPv4' || address.internal) continue;
      if (isPrivateAddress(address.address)) candidates.push(address.address);
    }
  }
  const preferred = candidates.find((address) => address.startsWith('192.168.'))
    || candidates.find((address) => address.startsWith('10.'))
    || candidates[0];
  return preferred ? `http://${preferred}${port}` : '';
}

function readState(file) {
  if (!existsSync(file)) return { devices: [] };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return {
      devices: Array.isArray(parsed?.devices)
        ? parsed.devices.filter((item) => item && typeof item.id === 'string' && typeof item.tokenHash === 'string')
        : [],
    };
  } catch {
    return { devices: [] };
  }
}

function writeState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch {
    writeFileSync(file, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  }
}

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
  };
}

/**
 * @param {{ stateFile: string, env?: Record<string, string | undefined>, now?: () => number }} opts
 */
export function createRemoteAuth(opts) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now;
  const state = readState(opts.stateFile);
  const trustedProxies = String(env.MEMORYCORE_TRUSTED_PROXIES || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const allowLanHttpDev = env.ALLOW_LAN_HTTP_DEV === '1';
  const configuredOrigin = normalizeOrigin(env.MEMORYCORE_REMOTE_ORIGIN);
  const pairing = { code: '', expiresAt: 0, attempts: 0 };
  const attemptsByIp = new Map();

  function persist() {
    writeState(opts.stateFile, state);
  }

  function policyFor(req) {
    const peer = normalizeIp(req.socket?.remoteAddress);
    const forwarded = hasForwardingHeaders(req);
    const trustedProxy = forwarded && trustedProxies.some((entry) => matchesAddress(peer, entry));

    if (forwarded && !trustedProxy) {
      return { allowed: false, reason: 'untrusted_forwarded_headers', peer, directLoopback: false };
    }
    if (trustedProxy) {
      const proto = firstHeader(req.headers['x-forwarded-proto']).toLowerCase();
      if (proto !== 'https') {
        return { allowed: false, reason: 'https_required', peer, directLoopback: false };
      }
      if (!configuredOrigin || !configuredOrigin.startsWith('https://')) {
        return { allowed: false, reason: 'remote_origin_required', peer, directLoopback: false };
      }
      return {
        allowed: true,
        peer,
        clientAddress: firstHeader(req.headers['x-forwarded-for']) || peer,
        https: true,
        viaTrustedProxy: true,
        directLoopback: false,
        devHttp: false,
      };
    }
    if (isLoopbackAddress(peer)) {
      return {
        allowed: true,
        peer,
        clientAddress: peer,
        https: false,
        viaTrustedProxy: false,
        directLoopback: true,
        devHttp: false,
      };
    }
    if (allowLanHttpDev && isPrivateAddress(peer)) {
      return {
        allowed: true,
        peer,
        clientAddress: peer,
        https: false,
        viaTrustedProxy: false,
        directLoopback: false,
        devHttp: true,
      };
    }
    return { allowed: false, reason: 'not_trusted', peer, directLoopback: false };
  }

  function expectedOrigin(req, policy) {
    if (policy.viaTrustedProxy) return configuredOrigin;
    if (policy.devHttp) return originFromRequest(req, 'http');
    if (policy.directLoopback) {
      const host = String(req.headers.host || '');
      const hostname = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
      if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') {
        return originFromRequest(req, 'http');
      }
    }
    return configuredOrigin;
  }

  function originAllowed(req, policy) {
    const origin = String(req.headers.origin || '').trim();
    if (!origin) return true;
    const expected = expectedOrigin(req, policy);
    return Boolean(expected) && normalizeOrigin(origin) === expected;
  }

  function effectiveHttps(req, policy) {
    return Boolean(policy.https || req.socket?.encrypted);
  }

  function issuePairing(req) {
    const policy = policyFor(req);
    if (!policy.allowed) return { ok: false, status: 403, error: policy.reason };
    if (!policy.directLoopback) return { ok: false, status: 403, error: 'pairing_requires_loopback' };
    if (!originAllowed(req, policy)) return { ok: false, status: 403, error: 'origin_mismatch' };
    if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) {
      return { ok: false, status: 415, error: 'application_json_required' };
    }
    let code = '';
    do {
      const bytes = randomBytes(8);
      code = Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
    } while (code === pairing.code);
    const expiresAt = now() + PAIR_TTL_MS;
    pairing.code = code;
    pairing.expiresAt = expiresAt;
    pairing.attempts = 0;
    const requestOrigin = expectedOrigin(req, policy);
    const origin = configuredOrigin
      || (policy.directLoopback && allowLanHttpDev ? lanDevOrigin(req) : '')
      || requestOrigin;
    return {
      ok: true,
      code,
      expiresAt,
      origin,
      pairUrl: origin ? `${origin}/m/#pair=${code}` : '',
    };
  }

  function rateAllowed(address) {
    const current = now();
    const key = normalizeIp(address);
    let entry = attemptsByIp.get(key);
    if (!entry || entry.resetAt <= current) {
      entry = { count: 0, resetAt: current + 60_000 };
      attemptsByIp.set(key, entry);
    }
    entry.count += 1;
    if (attemptsByIp.size > 512) {
      for (const [ip, value] of attemptsByIp) {
        if (value.resetAt <= current) attemptsByIp.delete(ip);
      }
    }
    return entry.count <= 12;
  }

  function exchange(req, input) {
    const policy = policyFor(req);
    if (!policy.allowed) return { ok: false, status: 403, error: policy.reason };
    if (!originAllowed(req, policy)) return { ok: false, status: 403, error: 'origin_mismatch' };
    if (!/^application\/json(?:;|$)/i.test(String(req.headers['content-type'] || ''))) {
      return { ok: false, status: 415, error: 'application_json_required' };
    }
    if (!rateAllowed(policy.clientAddress || policy.peer)) {
      return { ok: false, status: 429, error: 'rate_limited' };
    }
    const code = String(input?.code || '').trim().toUpperCase();
    const current = now();
    if (!pairing.code || pairing.expiresAt <= current) {
      return { ok: false, status: 401, error: 'invalid_or_expired_code' };
    }
    pairing.attempts += 1;
    if (pairing.attempts > 20) {
      pairing.code = '';
      pairing.expiresAt = 0;
      return { ok: false, status: 429, error: 'too_many_attempts' };
    }
    if (code !== pairing.code) return { ok: false, status: 401, error: 'invalid_or_expired_code' };
    pairing.code = '';
    pairing.expiresAt = 0;
    if (state.devices.length >= MAX_DEVICES) {
      return { ok: false, status: 409, error: 'device_limit_reached' };
    }
    const token = randomBytes(32).toString('base64url');
    const createdAt = new Date(current).toISOString();
    const device = {
      id: `dev_${randomUUID()}`,
      name: String(input?.deviceName || '移动设备').trim().slice(0, 60) || '移动设备',
      tokenHash: hashToken(token),
      createdAt,
      lastSeenAt: createdAt,
    };
    state.devices.push(device);
    persist();
    return { ok: true, device: publicDevice(device), token, https: effectiveHttps(req, policy) };
  }

  function authenticate(req) {
    const policy = policyFor(req);
    if (!policy.allowed) return { ok: false, status: 403, error: policy.reason, policy };
    const token = parseCookies(req.headers.cookie)[COOKIE_NAME] || '';
    const dot = token.indexOf('.');
    if (dot <= 0) return { ok: false, status: 401, error: 'authentication_required', policy };
    const deviceId = token.slice(0, dot);
    const secret = token.slice(dot + 1);
    const device = state.devices.find((item) => item.id === deviceId);
    if (!device || !secret) return { ok: false, status: 401, error: 'authentication_required', policy };
    const actual = Buffer.from(hashToken(secret), 'hex');
    const expected = Buffer.from(device.tokenHash, 'hex');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return { ok: false, status: 401, error: 'authentication_required', policy };
    }
    const current = now();
    const lastSeen = Date.parse(device.lastSeenAt || '') || 0;
    if (current - lastSeen > 5 * 60_000) {
      device.lastSeenAt = new Date(current).toISOString();
      persist();
    }
    return { ok: true, device: publicDevice(device), policy };
  }

  function revoke(deviceId) {
    const index = state.devices.findIndex((item) => item.id === deviceId);
    if (index < 0) return false;
    state.devices.splice(index, 1);
    persist();
    return true;
  }

  function cookieFor(token, https) {
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; Max-Age=${SESSION_MAX_AGE_SEC}; HttpOnly; SameSite=Strict; Path=/api/remote/v1${https ? '; Secure' : ''}`;
  }

  function clearCookie(https) {
    return `${COOKIE_NAME}=; Max-Age=0; HttpOnly; SameSite=Strict; Path=/api/remote/v1${https ? '; Secure' : ''}`;
  }

  return {
    cookieName: COOKIE_NAME,
    policyFor,
    expectedOrigin,
    originAllowed,
    issuePairing,
    exchange,
    authenticate,
    revoke,
    cookieFor,
    clearCookie,
    effectiveHttps,
    configuredOrigin,
    allowLanHttpDev,
  };
}
