// @ts-check
// memory-core / src/organ-http.mjs —— 跨语言器官 HTTP 协议适配层（/api/v1/organ/*）
//
// 职责：将冻结的 `memory-core/organ` v1.0 系统调用原语 1:1 暴露为版本化本地 HTTP API，
// 让 Python / Rust / Go 等任意语言编写的上层器官都能直接接入基础核心，零接触内部文件。

import {
  FIDELITY_LEVELS,
  ORDER_MODES,
  ORGAN_API_VERSION,
  ORGAN_EVENTS,
  SALIENCE_LEVELS,
  openMemoryOrgan,
} from './organ.mjs';
import {
  DEFAULT_PERSONA_ID,
  ensureIsolatedMemoryRoot,
  normalizePersonaId,
  readPersona,
} from './personas.mjs';

/** @type {Map<string, ReturnType<typeof openMemoryOrgan>>} */
const ORGAN_CACHE = new Map();

/**
 * 清空隔离角色记忆后驱逐旧 organ 实例缓存。
 * @param {string} targetRoot
 */
export function evictOrganCache(targetRoot) {
  if (targetRoot) ORGAN_CACHE.delete(targetRoot);
}

/**
 * 按 memoryRoot 复用同一个 organ 实例（便于同一进程内事件总线与类型注册表共享）。
 * @param {string} root
 */
function organFor(root) {
  let inst = ORGAN_CACHE.get(root);
  if (!inst) {
    inst = openMemoryOrgan(root);
    ORGAN_CACHE.set(root, inst);
  }
  return inst;
}

/**
 * 当请求显式声明 `isolated: true` 或目标角色卡标记了 `isolated: true` 时，
 * 自动路由至物理独立目录 `<root>/isolated/<personaId>/`，实现 100% 物理零串库。
 * @param {string} mainRoot
 * @param {Record<string, any>} body
 */
function resolveTargetOrgan(mainRoot, body) {
  const pid = normalizePersonaId(body?.personaId);
  if (!pid || pid === DEFAULT_PERSONA_ID) return organFor(mainRoot);
  const explicitIso = body?.isolated === true;
  const card = explicitIso ? null : readPersona(mainRoot, pid);
  if (explicitIso || card?.isolated === true) {
    const isoRoot = ensureIsolatedMemoryRoot(mainRoot, pid);
    if (isoRoot) return organFor(isoRoot);
  }
  return organFor(mainRoot);
}

/**
 * 处理 `/api/v1/organ/*` 版本化跨语言 HTTP 请求。
 * 返回 `true` 表示已处理响应；返回 `false` 表示非本路由前缀。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{
 *   root: string,
 *   method: string,
 *   pathname: string,
 *   url: URL,
 *   readJsonBody: (req: import('node:http').IncomingMessage) => Promise<Record<string, any>>,
 *   sendJson: (res: import('node:http').ServerResponse, status: number, body: Record<string, any>) => void,
 * }} ctx
 * @returns {Promise<boolean>}
 */
/**
 * 仅对本机环回来源（如 SillyTavern http://127.0.0.1:8000）附加安全 CORS 头。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 */
function applyLoopbackCors(req, res) {
  const origin = String(req.headers.origin || '').trim();
  if (/^https?:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(origin)) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('vary', 'Origin');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('access-control-allow-headers', 'Content-Type');
  }
}

export async function handleOrganHttp(req, res, ctx) {
  const { root, method, pathname, url, readJsonBody, sendJson } = ctx;
  if (!pathname.startsWith('/api/v1/organ/')) return false;

  applyLoopbackCors(req, res);
  if (method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return true;
  }

  const organ = organFor(root);
  const sub = pathname.slice('/api/v1/organ/'.length);

  try {
    if (method === 'GET' && sub === 'meta') {
      sendJson(res, 200, {
        ok: true,
        apiVersion: ORGAN_API_VERSION,
        fidelityLevels: FIDELITY_LEVELS,
        orderModes: ORDER_MODES,
        events: ORGAN_EVENTS,
        salienceLevels: SALIENCE_LEVELS,
      });
      return true;
    }

    if (method === 'GET' && sub === 'personas') {
      sendJson(res, 200, organ.listPersonas());
      return true;
    }

    if (method === 'POST' && sub === 'remember') {
      const body = (await readJsonBody(req)) || {};
      if (!body.text || typeof body.text !== 'string') {
        sendJson(res, 400, { apiVersion: ORGAN_API_VERSION, ok: false, error: '缺少必填字符串字段 text' });
        return true;
      }
      const targetOrgan = resolveTargetOrgan(root, body);
      const out = /** @type {Record<string, any>} */ (targetOrgan.remember(body, {
        personaId: body.personaId,
        shareFacts: body.isolated ? false : body.shareFacts,
        noPromote: body.noPromote,
        sessionTag: body.sessionTag,
        organ: body.organ,
        force: Boolean(body.force),
        forceMerge: Boolean(body.forceMerge),
      }));
      sendJson(res, out.ok ? 200 : 409, out);
      return true;
    }

    if (method === 'POST' && sub === 'recall') {
      const body = (await readJsonBody(req)) || {};
      const targetOrgan = resolveTargetOrgan(root, body);
      const out = targetOrgan.recall(String(body.query ?? ''), {
        personaId: body.personaId,
        shareFactsOverride: body.isolated ? false : body.shareFactsOverride,
        sessionTag: body.sessionTag,
        kind: body.kind,
        scope: body.scope,
        since: body.since,
        until: body.until,
        minScore: body.minScore,
        orderBy: body.orderBy,
        limit: body.limit ?? body.k,
        fidelity: body.fidelity,
      });
      sendJson(res, 200, out);
      return true;
    }

    if (method === 'POST' && sub === 'assemble') {
      const body = (await readJsonBody(req)) || {};
      const q = body.query ?? body.queries;
      const hasQuery = Array.isArray(q) ? q.some((x) => String(x ?? '').trim()) : String(q ?? '').trim();
      if (!hasQuery) {
        sendJson(res, 400, { apiVersion: ORGAN_API_VERSION, ok: false, error: '缺少必填字段 query（字符串或字符串数组）' });
        return true;
      }
      const targetOrgan = resolveTargetOrgan(root, body);
      const out = targetOrgan.assemble(body, {
        query: q,
        personaId: body.personaId,
        shareFactsOverride: body.isolated ? false : body.shareFactsOverride,
        sessionTag: body.sessionTag,
        organ: body.organ,
        kind: body.kind,
        scope: body.scope,
        since: body.since,
        until: body.until,
        minScore: body.minScore,
        orderBy: body.orderBy,
        limit: body.limit ?? body.k,
        fidelity: body.fidelity,
        budgetUnits: body.budgetUnits ?? body.budget,
        withEvidence: body.withEvidence,
        render: body.render,
        header: body.header,
      });
      sendJson(res, out.ok ? 200 : 400, out);
      return true;
    }

    if (method === 'POST' && sub === 'assemble_request') {
      const body = (await readJsonBody(req)) || {};
      const sessionId = String(body.session_id ?? '').trim();
      const turn =
        typeof body.turn === 'string'
          ? body.turn.trim()
          : (typeof body.turn === 'number' && Number.isFinite(body.turn) ? String(body.turn) : '');
      if (!sessionId || !turn) {
        sendJson(res, 400, { apiVersion: ORGAN_API_VERSION, ok: false, error: '缺少必填字段 session_id 与 turn' });
        return true;
      }
      if (!FIDELITY_LEVELS.includes(body.fidelity_budget)) {
        sendJson(res, 400, {
          apiVersion: ORGAN_API_VERSION,
          ok: false,
          error: 'fidelity_budget 必须是 essence / balanced / verbatim 之一',
        });
        return true;
      }
      const out = organ.assembleRequest(body);
      sendJson(res, out.ok ? 200 : 400, out);
      return true;
    }

    if (method === 'POST' && sub === 'evidence') {
      const body = (await readJsonBody(req)) || {};
      if (!body.ref || typeof body.ref !== 'object') {
        sendJson(res, 400, { apiVersion: ORGAN_API_VERSION, ok: false, error: '缺少必填锚点对象 ref' });
        return true;
      }
      const out = organ.readEvidence(body.ref, {
        window: body.window,
        maxChars: body.maxChars,
      });
      sendJson(res, 200, out);
      return true;
    }

    if (method === 'POST' && sub === 'annotate') {
      const body = (await readJsonBody(req)) || {};
      if (!body.id || typeof body.id !== 'string') {
        sendJson(res, 400, { apiVersion: ORGAN_API_VERSION, ok: false, error: '缺少必填条目 id' });
        return true;
      }
      const patch = body.patch && typeof body.patch === 'object' ? body.patch : body;
      const out = organ.annotate(body.id, patch);
      sendJson(res, 200, out);
      return true;
    }

    if (method === 'POST' && sub === 'salience') {
      const body = (await readJsonBody(req)) || {};
      if (!body.id || body.salience === undefined) {
        sendJson(res, 400, { apiVersion: ORGAN_API_VERSION, ok: false, error: '缺少必填字段 id 与 salience' });
        return true;
      }
      const out = organ.setSalience(String(body.id), body.salience, {
        note: body.note ? String(body.note) : undefined,
        organ: body.organ ? String(body.organ) : undefined,
      });
      sendJson(res, 200, out);
      return true;
    }

    if (method === 'POST' && sub === 'tombstone') {
      const body = (await readJsonBody(req)) || {};
      if (!body.id || typeof body.id !== 'string') {
        sendJson(res, 400, { apiVersion: ORGAN_API_VERSION, ok: false, error: '缺少必填条目 id' });
        return true;
      }
      const out = organ.tombstone(body.id, { by: body.by ?? null });
      sendJson(res, 200, out);
      return true;
    }

    if (method === 'GET' && sub === 'audit/traces') {
      const limit = Number(url.searchParams.get('limit') || 30);
      const op = /** @type {any} */ (url.searchParams.get('op') || '');
      const personaId = url.searchParams.get('personaId') || '';
      const onlyErrors = ['1', 'true', 'yes'].includes(String(url.searchParams.get('onlyErrors') || '').toLowerCase());
      sendJson(res, 200, organ.audit.traces({ limit, op, personaId, onlyErrors }));
      return true;
    }

    if (method === 'GET' && sub.startsWith('audit/traces/')) {
      const traceId = decodeURIComponent(sub.slice('audit/traces/'.length)).trim();
      const out = organ.audit.traceById(traceId);
      sendJson(res, out.trace ? 200 : 404, out.trace ? out : { apiVersion: ORGAN_API_VERSION, ok: false, error: `未找到 traceId：${traceId}` });
      return true;
    }

    if (method === 'GET' && sub === 'audit/health') {
      sendJson(res, 200, organ.audit.health());
      return true;
    }

    sendJson(res, 404, { apiVersion: ORGAN_API_VERSION, ok: false, error: `未知的 organ v1 端点：${method} ${pathname}` });
    return true;
  } catch (e) {
    const err = /** @type {Error & { code?: string }} */ (e);
    const status = err?.code === 'NOT_FOUND' ? 404 : (err?.code === 'BAD_ID' || err?.code === 'BAD_SALIENCE' ? 400 : 500);
    sendJson(res, status, {
      apiVersion: ORGAN_API_VERSION,
      ok: false,
      code: err?.code || 'ORGAN_HTTP_ERROR',
      error: err?.message || String(e),
    });
    return true;
  }
}
