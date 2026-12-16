// memorycore/src/companion-proxy.mjs —— 记忆核伴随反代启动器（失败自动降级 + 切回提示）
//
// 设计目标：
//   启动记忆核（mem-ui）时默认伴随拉起透明反代（127.0.0.1:3739 -> 上游网关），
//   避免客户端把 Base URL 指向 3739 后因忘起反代而报 Connection error。
//   三条铁律：
//     1. 3739 已有健康 memorycore-proxy 在跑 → 识别为 reused 优雅复用，不冲突、不报错；
//     2. 端口被无关程序占用或任何启动失败 → 绝不拖死 mem-ui，自动降级为仅 Studio 模式，
//        并给出清晰中文原因与「请切回直连上游 <upstream>」的明确提示；
//     3. 随宿主优雅退出（stop 幂等）。

import { createMemoryProxy } from './proxy.mjs';
import { inferUpstreamPreset, readProxyUpstreamConfig } from './proxy-upstream.mjs';

const DEFAULT_PROXY_HOST = '127.0.0.1';
const DEFAULT_PROXY_PORT = 3739;
const DEFAULT_UPSTREAM = 'http://127.0.0.1:3738/v1';

async function probeExistingMemoryCoreProxy(host, port, fetchFn) {
  try {
    const res = await fetchFn(`http://${host}:${port}/health`, {
      signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(1000) : undefined,
    });
    if (!res || !res.ok) return null;
    const json = await res.json();
    if (json && json.service === 'memorycore-proxy') return json;
  } catch {
    /* 不是 memorycore-proxy 或没通 */
  }
  return null;
}

/**
 * 伴随启动透明反代，失败时永不抛异常，自动降级并返回可展示给用户的切回提示。
 */
export async function startCompanionProxy(opts = {}) {
  const host = String(opts.host || DEFAULT_PROXY_HOST);
  const port = Number.isInteger(opts.port) ? opts.port : DEFAULT_PROXY_PORT;
  const persisted = opts.root ? readProxyUpstreamConfig(opts.root) : null;
  const explicitUpstream = opts.upstreamExplicit === true && String(opts.upstream || '').trim();
  const upstream = String(
    explicitUpstream
      ? opts.upstream
      : (persisted?.upstream || opts.upstream || DEFAULT_UPSTREAM),
  ).trim() || DEFAULT_UPSTREAM;
  const initialModelMap = explicitUpstream ? (opts.modelMap || {}) : (persisted?.modelMap || opts.modelMap || {});
  const personaId = String(opts.personaId || 'default').trim() || 'default';
  const autoExtract = opts.autoExtract === true;
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  if (opts.enabled === false) {
    const st = {
      ok: true,
      status: 'disabled',
      degraded: false,
      reused: false,
      host,
      port,
      url: `http://${host}:${port}/v1`,
      upstream,
      preset: inferUpstreamPreset(upstream),
      modelMap: initialModelMap,
      personaId,
      reason: 'disabled-by-flag',
      fallbackHint: '',
    };
    return { ...st, stop: async () => {}, setUpstream: () => false, getStatus: () => ({ ...st }) };
  }

  let proxy;
  try {
    proxy = createMemoryProxy({
      root: opts.root,
      upstream,
      modelMap: initialModelMap,
      respectPersistedUpstream: !explicitUpstream,
      host,
      port,
      defaultPersonaId: personaId,
      autoExtract,
      fetchFn: opts.proxyFetchFn,
    });
    const info = await proxy.start();
    const buildStatus = () => {
      const cur = proxy.getUpstream();
      return {
        ok: true,
        status: 'running',
        degraded: false,
        reused: false,
        host: info.host,
        port: info.port,
        url: `${info.url}/v1`,
        upstream: cur.upstream,
        preset: cur.preset,
        modelMap: cur.modelMap,
        personaId,
        autoExtract,
        reason: 'ok',
        fallbackHint: '',
      };
    };
    const st = buildStatus();
    return {
      ...st,
      proxy,
      stop: () => proxy.stop(),
      setUpstream: (nextUrl, extra = {}) => proxy.setUpstream(nextUrl, extra),
      getStatus: buildStatus,
    };
  } catch (e) {
    const code = e?.code || '';
    // 端口被占：先探测是不是已经有另一个 memorycore-proxy 在跑
    if (code === 'EADDRINUSE' && port > 0) {
      const existing = await probeExistingMemoryCoreProxy(host, port, fetchFn);
      if (existing) {
        const st = {
          ok: true,
          status: 'reused',
          degraded: false,
          reused: true,
          host,
          port,
          url: `http://${host}:${port}/v1`,
          upstream: existing.upstream || upstream,
          personaId: existing.defaultPersonaId || personaId,
          autoExtract: Boolean(existing.autoExtract),
          reason: 'reused-existing-proxy',
          fallbackHint: '',
        };
        return { ...st, stop: async () => {}, getStatus: () => ({ ...st }) };
      }
    }

    const reason = code === 'EADDRINUSE'
      ? `端口 ${port} 已被其他程序占用`
      : code === 'EACCES'
        ? `无权监听 ${host}:${port}`
        : String(e?.message ?? e);

    const fallbackHint =
      `伴随反代（http://${host}:${port}/v1）启动失败（${reason}），已自动降级为仅运行 Studio；`
      + `请将客户端（如 DSH）Base URL 暂时切回直连上游：${upstream}`;

    const st = {
      ok: false,
      status: 'degraded',
      degraded: true,
      reused: false,
      host,
      port,
      url: `http://${host}:${port}/v1`,
      upstream,
      personaId,
      reason,
      fallbackHint,
    };
    return { ...st, stop: async () => {}, getStatus: () => ({ ...st }) };
  }
}
