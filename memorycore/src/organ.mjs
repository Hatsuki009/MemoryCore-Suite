// @ts-check
// memory-core/organ —— 基础核心公开系统调用契约（Organ Syscall API v1.0）
//
// 定位：memory-core 是机械生命的「基础核心」（操作系统内核类比），而非中心或全脑。
// 外部器官（感知、情感、决策、关系等）应只依赖本模块导出的冻结契约，
// 严禁直接遍历 nodes.jsonl 或导入内部 src/*.mjs 私有实现。

import { EventEmitter } from 'node:events';

import { readCfg } from './context.mjs';
import {
  DEFAULT_PERSONA_ID,
  filterByPersonaScope,
  listPersonas as listPersonaProfiles,
  normalizePersonaId,
  personaTagOf,
  readPersona,
} from './personas.mjs';
import { detectEvidenceDrillIntent, readEvidenceAnchor } from './raw.mjs';
import { retrieve } from './retrieve.mjs';
import { buildImmuneReport } from './sleep-consolidate.mjs';
import { annotate as storeAnnotate, loadLibrary, markDead, readWriteLog, writeNode } from './store.mjs';
import { parseIso } from './time.mjs';
import { appendTrace, createTrace, getTraceById, listTraces } from './trace.mjs';

export const ORGAN_API_VERSION = '1.0';
export const FIDELITY_LEVELS = Object.freeze(['essence', 'balanced', 'verbatim']);
export const ORDER_MODES = Object.freeze(['relevance', 'time_desc', 'time_asc']);
export const ORGAN_EVENTS = Object.freeze(['write', 'tombstone', 'annotate', 'sleep']);
export const SALIENCE_LEVELS = Object.freeze({ error: -2, irrelevant: -1, normal: 0, important: 1, core: 2 });

/**
 * 解析相对或绝对时间边界（支持 Date / 时间戳 ms / ISO 字符串 / '7d' / '24h'）。
 * @param {Date | number | string | null | undefined} value
 * @param {number} nowMs
 * @returns {number | null}
 */
function resolveTimeBound(value, nowMs) {
  if (value == null || value === '') return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const rel = /^(\d+(?:\.\d+)?)\s*([dhm])$/i.exec(trimmed);
    if (rel) {
      const amount = Number(rel[1]);
      const unit = rel[2].toLowerCase();
      const mult = unit === 'd' ? 86400000 : unit === 'h' ? 3600000 : 60000;
      return nowMs - amount * mult;
    }
    const parsed = parseIso(trimmed);
    return parsed ? parsed.getTime() : null;
  }
  return null;
}

/**
 * 归一化保真度档位。
 * @param {unknown} raw
 * @returns {'essence' | 'balanced' | 'verbatim'}
 */
function normalizeFidelity(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'essence' || s === 'balanced' || s === 'verbatim') return s;
  return 'balanced';
}

/**
 * 归一化排序模式。
 * @param {unknown} raw
 * @returns {'relevance' | 'time_desc' | 'time_asc'}
 */
function normalizeOrderBy(raw) {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'relevance' || s === 'time_desc' || s === 'time_asc') return s;
  return 'relevance';
}

/**
 * 为命中节点展开 EVIDENCE 平面原话片段。
 * @param {string} root
 * @param {Array<Record<string, any>>} items
 * @param {{ maxBlocks?: number, window?: number, maxCharsPerBlock?: number }} [opts]
 */
function expandEvidenceBlocks(root, items, opts = {}) {
  const maxBlocks = Math.max(1, Math.min(12, Number(opts.maxBlocks) || 4));
  const win = Math.max(0, Math.min(3, Number(opts.window ?? 1)));
  const maxChars = Math.max(80, Math.min(1200, Number(opts.maxCharsPerBlock) || 320));
  const blocks = [];
  const seen = new Set();
  let missing = 0;

  for (const node of items) {
    if (blocks.length >= maxBlocks) break;
    const refs =
      Array.isArray(node.evidenceRefs) && node.evidenceRefs.length
        ? node.evidenceRefs
        : node.rawRef && typeof node.rawRef === 'object'
          ? [node.rawRef]
          : [];
    for (const ref of refs) {
      if (blocks.length >= maxBlocks) break;
      const key = `${ref.rawFile || ref.sessionId || ''}:${ref.line || ref.ts || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const res = readEvidenceAnchor(root, ref, { window: win, maxChars });
      if (!res.ok) {
        if (res.missing) missing += 1;
        continue;
      }
      blocks.push({
        nodeId: node.id,
        rawFile: res.rawFile,
        anchorLine: res.anchorLine,
        turns: res.turns,
      });
    }
  }
  return { blocks, missing };
}

/**
 * 打开一个受 `ORGAN_API_VERSION = '1.0'` 保护的记忆器官基础核心句柄。
 *
 * @param {string} root 记忆库根目录（唯一正本 `memoryRoot`）
 * @param {{ defaultPersonaId?: string, defaultFidelity?: 'essence' | 'balanced' | 'verbatim' }} [defaults]
 */
export function openMemoryOrgan(root, defaults = {}) {
  if (!root || typeof root !== 'string') {
    throw new TypeError('openMemoryOrgan(root): root 必须是非空字符串路径');
  }
  const memoryRoot = root;
  const defaultPersonaId = normalizePersonaId(defaults.defaultPersonaId) || DEFAULT_PERSONA_ID;
  const defaultFidelity = normalizeFidelity(defaults.defaultFidelity || 'balanced');

  const bus = new EventEmitter();
  bus.setMaxListeners(50);
  /** @type {Map<string, { name: string, organ: string, kind: string, description: string, registeredAt: string }>} */
  const registeredTypes = new Map();

  /**
   * 安全派发器官间事件：任一订阅者异常绝不阻断主写路径或其他订阅者。
   * @param {'write' | 'tombstone' | 'annotate' | 'sleep'} type
   * @param {Record<string, unknown>} payload
   */
  function emitSafe(type, payload) {
    const evt = {
      apiVersion: ORGAN_API_VERSION,
      type,
      ts: new Date().toISOString(),
      ...payload,
    };
    for (const listener of [...bus.listeners(type), ...bus.listeners('*')]) {
      try {
        listener(evt);
      } catch {
        /* 订阅者异常隔离 */
      }
    }
  }

  /**
   * 仅允许收紧隔离策略：当请求侧显式传入 `shareFactsOverride === false` 时强制隔离全局事实；
   * 严禁请求侧反向放宽原本 `shareFacts === false` 的隔离角色。
   * @param {Record<string, any> | null | undefined} persona
   * @param {unknown} shareFactsOverride
   */
  function resolveEffectivePersona(persona, shareFactsOverride) {
    if (shareFactsOverride === false) {
      return { ...(persona || {}), shareFacts: false };
    }
    return persona || undefined;
  }

  /**
   * 写入原语：经唯一正本 `writeNode`（校验 + 三道闸 + 锁 + 审计 + Trace）落盘。
   * @param {Record<string, any>} input
   * @param {Record<string, any>} [opts]
   */
  function remember(input, opts = {}) {
    const pid = normalizePersonaId(opts.personaId ?? input?.personaId) || defaultPersonaId;
    const tags = Array.isArray(input?.tags) ? [...input.tags] : [];
    const isolateWrite =
      opts.shareFacts === false ||
      input?.shareFacts === false ||
      opts.noPromote === true ||
      input?.noPromote === true;
    if (pid !== DEFAULT_PERSONA_ID || isolateWrite) {
      const pTag = personaTagOf(pid);
      if (pTag && !tags.includes(pTag)) tags.push(pTag);
    }
    if (isolateWrite) {
      if (!tags.includes('no-promote')) tags.push('no-promote');
      const sessionTag = String(opts.sessionTag ?? input?.sessionTag ?? '').trim();
      if (sessionTag && !tags.includes(sessionTag)) tags.push(sessionTag);
    }
    const payload = {
      ...input,
      tags,
      source: input?.source || (opts.organ ? `organ:${opts.organ}` : 'organ:api'),
    };
    const res = /** @type {Record<string, any>} */ (writeNode(memoryRoot, payload, opts));
    if (res.ok) {
      const saved = /** @type {Record<string, any>} */ (res.item || {});
      emitSafe('write', {
        id: res.id,
        personaId: pid,
        kind: saved.kind,
        text: saved.text || '',
        traceId: res.traceId || null,
        evidenceRefs: saved.evidenceRefs || [],
      });
    }
    return {
      apiVersion: ORGAN_API_VERSION,
      ...res,
    };
  }

  /**
   * 召回与保真度下钻原语：支持时间窗、置信度门槛、排序模式与三档保真度，
   * 让外部器官无需接触 `nodes.jsonl` 即可完成精准取证。
   *
   * @param {string} query
   * @param {{
   *   personaId?: string,
   *   shareFactsOverride?: boolean,
   *   sessionTag?: string,
   *   kind?: string | string[],
   *   scope?: string,
   *   since?: Date | number | string,
   *   until?: Date | number | string,
   *   minScore?: number,
   *   orderBy?: 'relevance' | 'time_desc' | 'time_asc',
   *   k?: number,
   *   limit?: number,
   *   fidelity?: 'essence' | 'balanced' | 'verbatim',
   *   now?: Date,
   *   trace?: boolean,
   * }} [opts]
   */
  function recall(query, opts = {}) {
    const q = String(query ?? '').trim();
    const nowDate = opts.now instanceof Date ? opts.now : new Date();
    const nowMs = nowDate.getTime();
    const personaId = normalizePersonaId(opts.personaId) || defaultPersonaId;
    const persona = readPersona(memoryRoot, personaId) || readPersona(memoryRoot, DEFAULT_PERSONA_ID);
    const effectivePersona = resolveEffectivePersona(persona, opts.shareFactsOverride);
    const fidelity = normalizeFidelity(opts.fidelity || defaultFidelity);
    const orderBy = normalizeOrderBy(opts.orderBy || 'relevance');
    const limit = Math.max(1, Math.min(100, Number(opts.limit ?? opts.k) || 8));
    const sinceMs = resolveTimeBound(opts.since, nowMs);
    const untilMs = resolveTimeBound(opts.until, nowMs);
    const minScore = opts.minScore != null && Number.isFinite(Number(opts.minScore)) ? Number(opts.minScore) : null;
    const allowedKinds = Array.isArray(opts.kind)
      ? new Set(opts.kind.map((x) => String(x).trim()).filter(Boolean))
      : typeof opts.kind === 'string' && opts.kind.trim()
        ? new Set([opts.kind.trim()])
        : null;

    const tr =
      opts.trace !== false
        ? createTrace({
            op: 'recall',
            personaId,
            inputSummary: q,
            plane: fidelity === 'verbatim' ? 'hybrid' : 'essence',
            now: nowDate,
          })
        : null;

    const cfg = readCfg(memoryRoot);
    const lib = loadLibrary(memoryRoot);
    const visible = filterByPersonaScope(lib.items, personaId, effectivePersona);
    const sessionTag = String(opts.sessionTag ?? '').trim();
    const pool = sessionTag ? visible.filter(item => {
      const tags = Array.isArray(item.tags) ? item.tags : [];
      const scopes = tags.filter(tag => String(tag).startsWith('session:'));
      return scopes.length ? scopes.every(tag => tag === sessionTag) : !tags.includes('no-promote');
    }) : visible;

    // 扩大内部候选集再应用时间窗 / kind / minScore / orderBy，避免先截断 topK 漏掉时间窗内条目
    const internalK = Math.max(limit * 4, 40);
    const r = retrieve(pool, q, cfg, {
      now: nowMs,
      k: internalK,
      ...(opts.scope ? { scope: opts.scope } : {}),
    });
    tr?.step('retrieve', { pool: pool.length, rawHits: r.items.length, confidence: r.confidence });

    /** @type {Array<Record<string, any>>} */
    let filtered = /** @type {any} */ (filterByPersonaScope(r.items, personaId, effectivePersona));
    if (allowedKinds && allowedKinds.size > 0) {
      filtered = filtered.filter((it) => allowedKinds.has(it.kind));
    }
    if (minScore != null) {
      filtered = filtered.filter((it) => Number(it.score ?? 0) >= minScore);
    }
    if (sinceMs != null || untilMs != null) {
      filtered = filtered.filter((it) => {
        const t = parseIso(it.created)?.getTime();
        if (!Number.isFinite(t)) return false;
        if (sinceMs != null && t < sinceMs) return false;
        if (untilMs != null && t > untilMs) return false;
        return true;
      });
    }
    tr?.step('filter', {
      afterFilter: filtered.length,
      sinceMs,
      untilMs,
      minScore,
      orderBy,
    });

    const sorted = [...filtered];
    if (orderBy === 'time_desc') {
      sorted.sort((a, b) => {
        const ta = parseIso(a.created)?.getTime() ?? 0;
        const tb = parseIso(b.created)?.getTime() ?? 0;
        return tb - ta || Number(b.score ?? 0) - Number(a.score ?? 0);
      });
    } else if (orderBy === 'time_asc') {
      sorted.sort((a, b) => {
        const ta = parseIso(a.created)?.getTime() ?? 0;
        const tb = parseIso(b.created)?.getTime() ?? 0;
        return ta - tb || Number(b.score ?? 0) - Number(a.score ?? 0);
      });
    }

    const picked = sorted.slice(0, limit);
    const shouldDrill =
      fidelity === 'verbatim' || (fidelity === 'balanced' && detectEvidenceDrillIntent(q));
    let evidenceBlocks = [];
    let drillMissing = 0;
    if (shouldDrill && picked.length) {
      const exp = expandEvidenceBlocks(memoryRoot, picked, {
        maxBlocks: fidelity === 'verbatim' ? Math.min(limit, 8) : 3,
      });
      evidenceBlocks = exp.blocks;
      drillMissing = exp.missing;
    }
    tr?.step('fidelity', {
      fidelity,
      drilled: shouldDrill,
      evidenceBlocks: evidenceBlocks.length,
      missing: drillMissing,
    });

    if (tr) {
      const degraded = shouldDrill && evidenceBlocks.length === 0 && drillMissing > 0;
      appendTrace(
        memoryRoot,
        tr.finish({
          ok: true,
          status: degraded ? 'degraded' : picked.length ? 'ok' : 'empty',
          plane: evidenceBlocks.length > 0 || shouldDrill ? 'hybrid' : 'essence',
          resultSummary: {
            picked: picked.length,
            totalMatched: filtered.length,
            fidelity,
            orderBy,
            evidenceBlocks: evidenceBlocks.length,
          },
          now: nowDate,
        }),
        nowDate,
      );
    }

    return {
      apiVersion: ORGAN_API_VERSION,
      ok: true,
      personaId,
      fidelity,
      orderBy,
      confidence: r.confidence,
      totalMatched: filtered.length,
      items: picked.map((it) => ({
        id: it.id,
        kind: it.kind,
        text: it.text,
        score: Number(it.score ?? 0),
        created: it.created,
        tags: Array.isArray(it.tags) ? it.tags : [],
        scope: it.scope || null,
        stability: it.stability || null,
        salience: typeof it.salience === 'number' ? it.salience : 0,
        evidence: it.evidence || null,
        evidenceRefs: Array.isArray(it.evidenceRefs) ? it.evidenceRefs : [],
        rawRef: it.rawRef || null,
      })),
      evidenceBlocks,
      ...(tr ? { traceId: tr.traceId } : {}),
    };
  }

  /**
   * 按单条 `evidenceRef` 锚点直接读取 EVIDENCE 原文窗口。
   * @param {Record<string, any>} ref
   * @param {{ window?: number, maxChars?: number }} [opts]
   */
  function readEvidence(ref, opts = {}) {
    const out = readEvidenceAnchor(memoryRoot, ref, opts);
    return {
      apiVersion: ORGAN_API_VERSION,
      ...out,
    };
  }

  /**
   * 附注原语（只追加）：供情感/决策等上层器官标记显著性、过期或备注。
   * @param {string} id
   * @param {Record<string, any>} patch
   * @param {{ now?: Date }} [opts]
   */
  function annotate(id, patch, opts = {}) {
    const res = storeAnnotate(memoryRoot, id, patch, opts);
    emitSafe('annotate', { id, patch });
    return { apiVersion: ORGAN_API_VERSION, ...res };
  }

  /**
   * 显式显著性快捷原语（机制在内核，策略归外部器官或人工标注）。
   * @param {string} id
   * @param {number | 'error' | 'irrelevant' | 'normal' | 'important' | 'core'} salience
   * @param {{ note?: string, organ?: string, now?: Date }} [opts]
   */
  function setSalience(id, salience, opts = {}) {
    /** @type {Record<string, any>} */
    const patch = { salience };
    if (opts.note) patch.note = opts.note;
    if (opts.organ) patch.source = `organ:${opts.organ}`;
    return annotate(id, patch, { now: opts.now });
  }

  /**
   * 墓碑归档原语（只追加不物理删除）。
   * @param {string} id
   * @param {{ by?: string | null, now?: Date }} [opts]
   */
  function tombstone(id, opts = {}) {
    const res = markDead(memoryRoot, id, opts);
    if (res.ok) emitSafe('tombstone', { id, by: opts.by ?? null });
    return { apiVersion: ORGAN_API_VERSION, ...res };
  }

  /**
   * 订阅记忆器官变更事件（`'write' | 'tombstone' | 'annotate' | 'sleep' | '*'`）。
   * @param {'write' | 'tombstone' | 'annotate' | 'sleep' | '*'} eventType
   * @param {(event: Record<string, any>) => void} handler
   * @returns {() => void} 取消订阅函数
   */
  function subscribe(eventType, handler) {
    if (eventType !== '*' && !ORGAN_EVENTS.includes(eventType)) {
      throw new TypeError(`不支持的器官事件类型：${eventType}（允许：${ORGAN_EVENTS.join(', ')}, *）`);
    }
    if (typeof handler !== 'function') {
      throw new TypeError('subscribe(eventType, handler): handler 必须是函数');
    }
    bus.on(eventType, handler);
    return () => {
      bus.off(eventType, handler);
    };
  }

  /**
   * 最小器官记忆类型注册表：允许外部器官声明其写入的命名空间与语义说明。
   * @param {{ name: string, organ: string, kind?: string, description?: string }} spec
   */
  function registerType(spec) {
    const name = String(spec?.name ?? '').trim();
    const organ = String(spec?.organ ?? '').trim();
    if (!name || !organ) {
      throw new TypeError('registerType({ name, organ }): name 与 organ 不能为空');
    }
    const entry = {
      name,
      organ,
      kind: String(spec.kind || 'work'),
      description: String(spec.description || ''),
      registeredAt: new Date().toISOString(),
    };
    registeredTypes.set(name, entry);
    return { apiVersion: ORGAN_API_VERSION, ok: true, entry };
  }

  function listRegisteredTypes() {
    return {
      apiVersion: ORGAN_API_VERSION,
      ok: true,
      items: [...registeredTypes.values()],
    };
  }

  /** 估算一段文本的「字数」（CJK 按字、其余按 token 近似 4 字符 1 个） */
  function estimateUnits(text) {
    const s = String(text ?? '');
    if (!s) return 0;
    const cjk = (s.match(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    const rest = s.replace(/[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/g, '');
    return cjk + Math.ceil(rest.length / 4);
  }

  /**
   * 组装请求包：把一次 recall 的结果按调用方的预算裁剪成可直接塞进提示词的记忆上下文。
   * 与 recall 的区别：recall 返回「检索结果」，assemble 返回「这次要用的那一份」——
   * 带预算裁剪记录（哪些被丢、为什么）、字数统计、可选渲染成文本块。
   *
   * @param {Record<string, any>} input
   * @param {{
   *   query?: string | string[],
   *   personaId?: string,
   *   shareFactsOverride?: boolean,
   *   organ?: string,
   *   kind?: string,
   *   scope?: string,
   *   since?: string,
   *   until?: string,
   *   minScore?: number,
   *   orderBy?: string,
   *   limit?: number,
   *   fidelity?: string,
   *   budgetUnits?: number,
   *   withEvidence?: boolean,
   *   render?: boolean,
   *   header?: string,
   * }} [opts]
   */
  function assemble(input = {}, opts = {}) {
    const rawQuery = opts.query ?? input?.query ?? input?.queries ?? '';
    const queries = (Array.isArray(rawQuery) ? rawQuery : [rawQuery])
      .map((q) => String(q ?? '').trim())
      .filter(Boolean);
    const budgetUnits = Math.max(200, Number(opts.budgetUnits ?? input?.budgetUnits ?? input?.budget ?? 1200));
    const fidelity = normalizeFidelity(opts.fidelity ?? input?.fidelity ?? 'balanced');
    const withEvidence = Boolean(opts.withEvidence ?? input?.withEvidence ?? (fidelity === 'verbatim'));
    const render = Boolean(opts.render ?? input?.render);
    const perQueryLimit = Math.max(1, Number(opts.limit ?? input?.limit ?? 12));

    if (!queries.length) {
      return {
        apiVersion: ORGAN_API_VERSION,
        ok: false,
        error: 'assemble 需要至少一个非空 query',
        query: '',
        items: [],
        evidenceBlocks: [],
        budget: { units: budgetUnits, used: 0, dropped: 0 },
      };
    }

    // 多 query 合并：同一个 id 只留分数最高的那次命中
    const seen = new Map();
    let totalMatched = 0;
    let traceId;
    let personaId;
    for (const q of queries) {
      const r = /** @type {any} */ (recall(q, {
        personaId: opts.personaId ?? input?.personaId,
        shareFactsOverride: opts.shareFactsOverride ?? input?.shareFactsOverride,
        kind: opts.kind ?? input?.kind,
        scope: opts.scope ?? input?.scope,
        since: opts.since ?? input?.since,
        until: opts.until ?? input?.until,
        minScore: opts.minScore ?? input?.minScore,
        orderBy: opts.orderBy ?? input?.orderBy,
        limit: perQueryLimit,
        fidelity,
      }));
      personaId = personaId ?? r.personaId;
      traceId = traceId ?? r.traceId;
      totalMatched += Number(r.totalMatched ?? 0);
      for (const it of r.items || []) {
        const prev = seen.get(it.id);
        if (!prev || Number(it.score) > Number(prev.score)) {
          seen.set(it.id, { ...it, matchedBy: q });
        }
      }
    }

    const candidates = [...seen.values()].sort((a, b) => Number(b.score) - Number(a.score));
    /** @type {any[]} */
    const kept = [];
    /** @type {any[]} */
    const dropped = [];
    let used = 0;
    const headerText = String(opts.header ?? input?.header ?? '');
    let usedUnits = headerText ? estimateUnits(headerText) : 0;
    for (const it of candidates) {
      const cost = estimateUnits(it.text);
      if (usedUnits + cost > budgetUnits) {
        dropped.push({ id: it.id, units: cost, reason: 'over-budget' });
        continue;
      }
      usedUnits += cost;
      kept.push(it);
      used = kept.length;
    }

    /** @type {Record<string, any>} */
    const out = {
      apiVersion: ORGAN_API_VERSION,
      ok: true,
      query: queries.join(' | '),
      queries,
      personaId: personaId ?? null,
      fidelity,
      totalMatched,
      items: kept,
      evidenceBlocks: [],
      budget: {
        units: budgetUnits,
        used: usedUnits,
        kept: used,
        dropped: dropped.length,
        droppedItems: dropped,
      },
      ...(traceId ? { traceId } : {}),
    };

    if (withEvidence && kept.length) {
      const blocks = kept
        .map((it) => it.evidenceRef || (it.evidenceRefs || [])[0])
        .filter(Boolean);
      /** @type {any[]} */
      const collected = [];
      for (const ref of blocks) {
        if (usedUnits >= budgetUnits) break;
        try {
          const ev = /** @type {any} */ (readEvidenceAnchor(memoryRoot, ref, { maxChars: 600 }));
          const cost = estimateUnits(ev.text);
          if (usedUnits + cost > budgetUnits) continue;
          usedUnits += cost;
          collected.push({ ref, ...ev });
        } catch {
          /* 单条原文读不到就跳过，不拖垮整个包 */
        }
      }
      out.evidenceBlocks = collected;
      out.budget.used = usedUnits;
    }

    if (render) {
      const lines = [];
      const head = String(opts.header ?? input?.header ?? '').trim();
      if (head) lines.push(head);
      for (const it of out.items) lines.push(`- [${it.kind}] ${it.text}`);
      for (const ev of out.evidenceBlocks) {
        lines.push(`  ↳ ${String(ev.text ?? '').slice(0, 600)}`);
      }
      out.text = lines.join('\n');
    }

    return out;
  }

  /**
   * 归一化 `turn`：兼容有限数字、字符串与常见对象外壳。
   * @param {unknown} raw
   * @returns {string}
   */
  function normalizeTurn(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
    if (typeof raw === 'string') return raw.trim();
    if (raw && typeof raw === 'object') {
      const obj = /** @type {Record<string, any>} */ (raw);
      return String(obj.query ?? obj.text ?? obj.content ?? '').trim();
    }
    return '';
  }

  /**
   * 组装带稳定前缀切点的请求包。稳定条目只取自 ESSENCE 召回结果，
   * 不读取宿主内部对象或 raw/ 原文。
   *
   * @param {Record<string, any>} input
   * @param {{
   *   session_id?: string,
   *   turn?: number | string | Record<string, any>,
   *   fidelity_budget?: 'essence' | 'balanced' | 'verbatim',
   *   personaId?: string,
   *   shareFactsOverride?: boolean,
   * }} [opts]
   */
  function assembleRequest(input = {}, opts = {}) {
    const sessionId = String(opts.session_id ?? input?.session_id ?? input?.sessionId ?? '').trim();
    const rawTurn = opts.turn ?? input?.turn ?? input?.query;
    const numericTurn = typeof rawTurn === 'number' && Number.isFinite(rawTurn);
    const turn = normalizeTurn(rawTurn);
    const rawFidelityBudget = opts.fidelity_budget ?? input?.fidelity_budget ?? input?.fidelityBudget;
    const fidelityBudget = typeof rawFidelityBudget === 'string' ? rawFidelityBudget.trim().toLowerCase() : '';
    const personaId = normalizePersonaId(opts.personaId ?? input?.personaId) || defaultPersonaId;
    const shareFactsOverride = opts.shareFactsOverride ?? input?.shareFactsOverride;
    if (!sessionId) {
      return { apiVersion: ORGAN_API_VERSION, ok: false, error: 'assemble_request 需要非空 session_id' };
    }
    if (!turn) {
      return { apiVersion: ORGAN_API_VERSION, ok: false, error: 'assemble_request 需要非空 turn' };
    }
    if (!FIDELITY_LEVELS.includes(fidelityBudget)) {
      return {
        apiVersion: ORGAN_API_VERSION,
        ok: false,
        error: 'assemble_request 的 fidelity_budget 必须是 essence / balanced / verbatim 之一',
      };
    }

    const tr = createTrace({
      op: 'recall',
      personaId,
      sessionId,
      inputSummary: turn,
      plane: 'essence',
    });
    const recalled = /** @type {Record<string, any>} */ (recall(turn, {
      personaId,
      shareFactsOverride,
      orderBy: 'relevance',
      limit: 20,
      fidelity: 'essence',
      trace: false,
    }));
    const recalledItems = Array.isArray(recalled.items) ? recalled.items : [];
    /** @type {Record<string, any>[]} */
    let stableItems = recalledItems.filter((/** @type {Record<string, any>} */ it) => it?.stability === 'stable');
    if (numericTurn && stableItems.length === 0) {
      const lib = loadLibrary(memoryRoot);
      const persona = readPersona(memoryRoot, personaId) || readPersona(memoryRoot, DEFAULT_PERSONA_ID);
      const effectivePersona = resolveEffectivePersona(persona, shareFactsOverride);
      /** @type {Record<string, any>[]} */
      const stablePool = filterByPersonaScope(lib.items, personaId, effectivePersona);
      stableItems = stablePool
        .filter((/** @type {Record<string, any>} */ it) => it?.stability === 'stable')
        .slice(0, 20)
        .map((/** @type {Record<string, any>} */ it) => ({
          id: it.id,
          kind: it.kind,
          text: it.text,
          score: 0,
          created: it.created,
          tags: Array.isArray(it.tags) ? it.tags : [],
          scope: it.scope || null,
          stability: it.stability || null,
          salience: typeof it.salience === 'number' ? it.salience : 0,
          evidence: it.evidence || null,
          evidenceRefs: Array.isArray(it.evidenceRefs) ? it.evidenceRefs : [],
          rawRef: it.rawRef || null,
        }));
      tr.step('stable-fallback', { numericTurn, stableItems: stableItems.length });
    }
    const mutableItems = recalledItems.filter((it) => it?.stability !== 'stable');
    const renderItems = (items) => items.map((it) => `- [${it.kind}] ${it.text}`).join('\n');
    const stableContent = renderItems(stableItems);
    const mutableContent = renderItems(mutableItems);

    /** @type {Array<Record<string, any>>} */
    const evidenceRefs = [];
    if (fidelityBudget !== 'essence') {
      const seenRefs = new Set();
      for (const item of mutableItems) {
        const refs = Array.isArray(item.evidenceRefs) ? item.evidenceRefs : [];
        const limit = fidelityBudget === 'verbatim' ? refs.length : Math.min(1, refs.length);
        for (const ref of refs.slice(0, limit)) {
          const key = JSON.stringify(ref);
          if (seenRefs.has(key)) continue;
          seenRefs.add(key);
          evidenceRefs.push(ref);
        }
      }
    }

    const decisions = [];
    for (const item of stableItems) {
      decisions.push({
        id: item.id,
        decision: 'include',
        bucket: 'stable_prefix',
        reason: 'stable-essence',
      });
      decisions.push({
        id: item.id,
        decision: 'exclude',
        bucket: 'mutable_suffix',
        reason: 'already-in-stable-prefix',
      });
    }
    for (const item of mutableItems) {
      decisions.push({
        id: item.id,
        decision: 'include',
        bucket: 'mutable_suffix',
        reason: 'mutable-recall',
      });
    }

    const savedTokens = -(estimateUnits(stableContent) + estimateUnits(mutableContent));
    tr.step('assemble', {
      stableItems: stableItems.length,
      mutableItems: mutableItems.length,
      savedTokens,
    });
    const traceRecord = /** @type {Record<string, any>} */ (tr.finish({
      ok: true,
      status: 'ok',
      plane: 'essence',
      resultSummary: {
        stableItems: stableItems.length,
        mutableItems: mutableItems.length,
        savedTokens,
      },
    }));
    traceRecord.savedTokens = savedTokens;
    traceRecord.saved_tokens = savedTokens;
    appendTrace(memoryRoot, /** @type {any} */ (traceRecord));

    return {
      apiVersion: ORGAN_API_VERSION,
      ok: true,
      session_id: sessionId,
      fidelity_budget: fidelityBudget,
      trace_id: tr.traceId,
      cache_breakpoint_at: stableItems.length,
      stable_prefix: {
        items: stableItems,
        text: stableContent,
        content: stableContent,
        cache_breakpoint_at: stableItems.length,
      },
      mutable_suffix: {
        items: mutableItems,
        text: mutableContent,
        content: mutableContent,
        evidence_refs: evidenceRefs,
      },
      decisions,
    };
  }

  function listPersonas() {
    const raw = listPersonaProfiles(memoryRoot);
    const items = (Array.isArray(raw) ? raw : []).map((/** @type {Record<string, any>} */ p) => ({
      id: String(p.id || DEFAULT_PERSONA_ID),
      name: String(p.name || p.id || DEFAULT_PERSONA_ID),
      shareFacts: p.shareFacts !== false,
      voicePreset: String(p.voicePreset || 'chat-short'),
    }));
    return {
      apiVersion: ORGAN_API_VERSION,
      ok: true,
      items,
    };
  }

  const audit = Object.freeze({
    traces: (opts = {}) => ({ apiVersion: ORGAN_API_VERSION, ok: true, items: listTraces(memoryRoot, opts) }),
    traceById: (traceId) => ({ apiVersion: ORGAN_API_VERSION, ok: true, trace: getTraceById(memoryRoot, traceId) }),
    writeLog: (opts = {}) => ({ apiVersion: ORGAN_API_VERSION, ok: true, items: readWriteLog(memoryRoot, opts) }),
    health: (opts = {}) => ({ apiVersion: ORGAN_API_VERSION, ...buildImmuneReport(memoryRoot, opts) }),
  });

  return Object.freeze({
    apiVersion: ORGAN_API_VERSION,
    root: memoryRoot,
    remember,
    recall,
    assemble,
    assembleRequest,
    readEvidence,
    annotate,
    setSalience,
    tombstone,
    subscribe,
    registerType,
    listRegisteredTypes,
    listPersonas,
    audit,
  });
}
