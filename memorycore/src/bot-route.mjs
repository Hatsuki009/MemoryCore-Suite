// memorycore/src/bot-route.mjs —— Bot / 多客户端接入模式切换开关（默认反代 + 自动降级）
//
// 两种硬隔离方案一键切换，全部零软约束、错在明处：
//   - proxy（默认）：走透明反代路径前缀 `http://127.0.0.1:3739/p/<personaId>/v1`（防中间层剥头串号）；
//                    探活反代失败时自动降级到 fallbackMode（默认 mcp，或 direct 直连上游）并输出明确提示。
//   - mcp         ：直连上游模型 + 挂载硬绑定 `--persona <id> --lock-persona` 的 MCP Server，模型无需记 personaId。
//   - direct      ：纯直连上游，不经反代、不挂 MCP（故障应急用）。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { DEFAULT_PERSONA_ID, normalizePersonaId, readPersona } from './personas.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MCP_BIN = resolve(HERE, '..', 'bin', 'mem-mcp.mjs');

const VALID_MODES = new Set(['proxy', 'mcp', 'direct']);
const VALID_FALLBACKS = new Set(['mcp', 'direct']);

const DEFAULT_BOT_ROUTE = Object.freeze({
  mode: 'proxy',
  fallbackMode: 'mcp',
  proxyUrl: 'http://127.0.0.1:3739',
  upstreamUrl: 'http://127.0.0.1:3738/v1',
  lockPersona: true,
});

function trimSlash(u) {
  return String(u ?? '').trim().replace(/\/+$/, '');
}

function routeFileOf(root) {
  return join(String(root ?? ''), 'bot-route.json');
}

function writeAtomic(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(dirname(filePath), { recursive: true });
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/** 读取当前路由开关配置（缺失/损坏回落默认：proxy + fallback mcp）。 */
export function readBotRouteConfig(root) {
  try {
    const p = routeFileOf(root);
    if (!existsSync(p)) return { ...DEFAULT_BOT_ROUTE };
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_BOT_ROUTE };
    return {
      mode: VALID_MODES.has(raw.mode) ? raw.mode : DEFAULT_BOT_ROUTE.mode,
      fallbackMode: VALID_FALLBACKS.has(raw.fallbackMode) ? raw.fallbackMode : DEFAULT_BOT_ROUTE.fallbackMode,
      proxyUrl: trimSlash(raw.proxyUrl) || DEFAULT_BOT_ROUTE.proxyUrl,
      upstreamUrl: trimSlash(raw.upstreamUrl) || DEFAULT_BOT_ROUTE.upstreamUrl,
      lockPersona: typeof raw.lockPersona === 'boolean' ? raw.lockPersona : DEFAULT_BOT_ROUTE.lockPersona,
    };
  } catch {
    return { ...DEFAULT_BOT_ROUTE };
  }
}

/** 更新路由模式开关（原子写盘）。 */
export function writeBotRouteConfig(root, patch = {}) {
  const cur = readBotRouteConfig(root);
  const next = { ...cur };
  if (patch.mode !== undefined) {
    if (!VALID_MODES.has(patch.mode)) {
      return { ok: false, error: `非法 mode：${patch.mode}（只允许 proxy / mcp / direct）` };
    }
    next.mode = patch.mode;
  }
  if (patch.fallbackMode !== undefined) {
    if (!VALID_FALLBACKS.has(patch.fallbackMode)) {
      return { ok: false, error: `非法 fallbackMode：${patch.fallbackMode}（只允许 mcp / direct）` };
    }
    next.fallbackMode = patch.fallbackMode;
  }
  if (typeof patch.proxyUrl === 'string' && patch.proxyUrl.trim()) {
    next.proxyUrl = trimSlash(patch.proxyUrl).replace(/\/v1$/i, '');
  }
  if (typeof patch.upstreamUrl === 'string' && patch.upstreamUrl.trim()) {
    next.upstreamUrl = trimSlash(patch.upstreamUrl);
  }
  if (typeof patch.lockPersona === 'boolean') {
    next.lockPersona = patch.lockPersona;
  }
  try {
    writeAtomic(routeFileOf(root), `${JSON.stringify(next, null, 2)}\n`);
    return { ok: true, config: next };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

async function probeProxyHealth(proxyUrl, fetchFn) {
  try {
    const res = await fetchFn(`${trimSlash(proxyUrl)}/health`, {
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(800) : undefined,
    });
    if (!res || !res.ok) return { ok: false, reason: `http-${res?.status ?? 0}` };
    const json = await res.json();
    if (json?.service !== 'memorycore-proxy') return { ok: false, reason: 'not-memorycore-proxy' };
    return { ok: true, info: json };
  } catch (e) {
    const reason = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'unreachable';
    return { ok: false, reason };
  }
}

function buildMcpBinding(root, personaId, lockPersona) {
  const args = [MCP_BIN, '--dir', resolve(String(root)), '--persona', personaId];
  if (lockPersona) args.push('--lock-persona');
  return {
    command: 'node',
    args,
  };
}

/**
 * 为某个 bot / 客户端解析此刻应生效的接入路线：
 *   - 默认走 proxy 路径前缀隔离（/p/<personaId>/v1，绝不靠易被剥离的自定义头）；
 *   - 探活反代失败 → 自动降级到 fallbackMode（默认 mcp：直连上游 + 硬绑定 --persona --lock-persona）。
 */
export async function resolveBotRoute(root, opts = {}) {
  const cfg = readBotRouteConfig(root);
  const wantMode = VALID_MODES.has(opts.mode) ? opts.mode : cfg.mode;
  const rawPid = String(opts.personaId || DEFAULT_PERSONA_ID).trim();
  const pid = normalizePersonaId(rawPid);
  const exists = pid && (pid === DEFAULT_PERSONA_ID || Boolean(readPersona(root, pid)));
  if (!pid || !exists) {
    return {
      ok: false,
      error: `角色 "${rawPid}" 不存在（拒绝静默回落 default 防串人格）`,
    };
  }

  const sid = typeof opts.sessionId === 'string' ? opts.sessionId.trim() : '';
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  if (wantMode === 'proxy') {
    const probe = await probeProxyHealth(cfg.proxyUrl, fetchFn);
    if (probe.ok) {
      const prefix = sid ? `/p/${encodeURIComponent(pid)}/s/${encodeURIComponent(sid)}/v1` : `/p/${encodeURIComponent(pid)}/v1`;
      return {
        ok: true,
        configuredMode: wantMode,
        activeMode: 'proxy',
        degraded: false,
        personaId: pid,
        baseURL: `${cfg.proxyUrl}${prefix}`,
        upstreamUrl: cfg.upstreamUrl,
        mcp: null,
        notice: `走透明反代路径隔离（${cfg.proxyUrl}${prefix}）`,
      };
    }

    // 反代不可用 → 自动降级为 mcp 或 direct
    const fb = cfg.fallbackMode;
    return {
      ok: true,
      configuredMode: wantMode,
      activeMode: fb,
      degraded: true,
      degradeReason: `反代 ${cfg.proxyUrl} 探活失败（${probe.reason}）`,
      personaId: pid,
      baseURL: cfg.upstreamUrl,
      upstreamUrl: cfg.upstreamUrl,
      mcp: fb === 'mcp' ? buildMcpBinding(root, pid, cfg.lockPersona) : null,
      notice:
        fb === 'mcp'
          ? `反代不可用（${probe.reason}），已自动降级为 MCP 硬绑定模式：模型直连 ${cfg.upstreamUrl}，MCP 锁定 --persona ${pid}`
          : `反代不可用（${probe.reason}），已自动降级为纯直连模式：${cfg.upstreamUrl}`,
    };
  }

  if (wantMode === 'mcp') {
    return {
      ok: true,
      configuredMode: wantMode,
      activeMode: 'mcp',
      degraded: false,
      personaId: pid,
      baseURL: cfg.upstreamUrl,
      upstreamUrl: cfg.upstreamUrl,
      mcp: buildMcpBinding(root, pid, cfg.lockPersona),
      notice: `走 MCP 工具侧硬绑定模式（--persona ${pid}${cfg.lockPersona ? ' --lock-persona' : ''}），模型直连 ${cfg.upstreamUrl}`,
    };
  }

  return {
    ok: true,
    configuredMode: wantMode,
    activeMode: 'direct',
    degraded: false,
    personaId: pid,
    baseURL: cfg.upstreamUrl,
    upstreamUrl: cfg.upstreamUrl,
    mcp: null,
    notice: `直连模式：${cfg.upstreamUrl}`,
  };
}
