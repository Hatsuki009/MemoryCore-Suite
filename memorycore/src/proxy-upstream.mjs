// src/proxy-upstream.mjs —— 透明反代上游网关配置（Magpie / ModelHub / 自定义直连热切换，零循环依赖）

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';

export const PROXY_UPSTREAM_PRESETS = Object.freeze({
  magpie: 'http://127.0.0.1:3425/v1',
  modelhub: 'http://127.0.0.1:3738/v1',
});

function trimSlash(u) {
  return String(u ?? '').trim().replace(/\/+$/, '');
}

export function inferUpstreamPreset(url) {
  const u = trimSlash(url).toLowerCase();
  if (/^https?:\/\/(127\.0\.0\.1|localhost):3425(\/v1)?$/.test(u)) return 'magpie';
  if (/^https?:\/\/(127\.0\.0\.1|localhost):3738(\/v1)?$/.test(u)) return 'modelhub';
  return 'custom';
}

export function normalizeModelMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const kk = String(k ?? '').trim();
    const vv = String(v ?? '').trim();
    if (kk && vv && kk !== vv) out[kk] = vv;
  }
  return out;
}

export function proxyUpstreamFilePath(root) {
  return join(resolvePath(String(root || '')), 'proxy-upstream.json');
}

export function readProxyUpstreamConfig(root) {
  try {
    const fp = proxyUpstreamFilePath(root);
    if (!existsSync(fp)) return null;
    const raw = JSON.parse(readFileSync(fp, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const upstream = trimSlash(raw.upstream);
    if (!upstream || !/^https?:\/\/.+/i.test(upstream)) return null;
    return {
      upstream,
      preset: ['magpie', 'modelhub', 'custom'].includes(raw.preset) ? raw.preset : inferUpstreamPreset(upstream),
      modelMap: normalizeModelMap(raw.modelMap),
      updatedAt: String(raw.updatedAt ?? ''),
    };
  } catch {
    return null;
  }
}

export function writeProxyUpstreamConfig(root, patch = {}) {
  const presetIn = String(patch.preset ?? '').trim().toLowerCase();
  let upstream = trimSlash(patch.upstream);
  if (!upstream && presetIn && PROXY_UPSTREAM_PRESETS[presetIn]) {
    upstream = PROXY_UPSTREAM_PRESETS[presetIn];
  }
  if (!upstream || !/^https?:\/\/.+/i.test(upstream)) {
    throw new Error('上游地址必须以 http:// 或 https:// 开头');
  }
  const preset = ['magpie', 'modelhub', 'custom'].includes(presetIn)
    ? presetIn
    : inferUpstreamPreset(upstream);
  const modelMap = patch.modelMap !== undefined
    ? normalizeModelMap(patch.modelMap)
    : (preset === 'magpie' ? { dsh: 'group/dsh' } : {});
  const doc = {
    upstream,
    preset,
    modelMap,
    updatedAt: new Date().toISOString(),
  };
  const fp = proxyUpstreamFilePath(root);
  mkdirSync(dirname(fp), { recursive: true });
  const tmp = `${fp}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  renameSync(tmp, fp);
  return doc;
}
