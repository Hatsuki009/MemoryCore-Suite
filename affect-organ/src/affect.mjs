// @ts-check
// affect-organ / src/affect.mjs —— 机械生命第二个独立器官：情感与关系状态器官
//
// 严格遵守基础核心宪法：
//   1. 拥有独立的只追加状态日志 `<stateDir>/<personaId>/affect-log.jsonl`；
//   2. 100% 通过公开冻结契约 `memory-core/organ` (v1.0) 交互，绝不触碰 nodes.jsonl；
//   3. 每次情绪/关系波动记录均携带 `sourceMemoryId` 与 `evidenceRefs[]`，可一键溯源原话。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateAffectSignal } from './scorer.mjs';

export const AFFECT_SCHEMA_VERSION = 1;
const BASELINE = Object.freeze({ valence: 0, arousal: 0.25, trust: 0.5, intimacy: 0.4 });
const TRACE_ERROR_MAX_CHARS = 200;

/**
 * 脱敏并截断错误摘要，保证旁路日志绝不落下未脱敏凭据。
 * @param {unknown} err
 * @returns {string}
 */
function sanitizeError(err) {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  return raw
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
    .slice(0, TRACE_ERROR_MAX_CHARS);
}

/**
 * 截断数值至 [min, max]。
 * @param {number} n
 * @param {number} min
 * @param {number} max
 */
function clamp(n, min, max) {
  return Number(Math.max(min, Math.min(max, n)).toFixed(3));
}

/**
 * 安全的角色目录名。
 * @param {string} personaId
 */
function safePersona(personaId) {
  const s = String(personaId || 'default').trim().replace(/[^a-zA-Z0-9_-]/g, '_');
  return s || 'default';
}

/**
 * 按时间半衰期把瞬时心境（valence/arousal）温和拉回基线；
 * 长期关系（trust/intimacy）衰减极慢，体现“情绪会平复，但关系沉淀会留下”。
 * @param {{ valence: number, arousal: number, trust: number, intimacy: number }} state
 * @param {number} elapsedHours
 */
function decayTowardsBaseline(state, elapsedHours) {
  if (!Number.isFinite(elapsedHours) || elapsedHours <= 0) return { ...state };
  const moodDecay = Math.pow(0.5, elapsedHours / 24); // 心境 24 小时半衰
  const relDecay = Math.pow(0.5, elapsedHours / (24 * 60)); // 关系 60 天极缓回归
  return {
    valence: clamp(BASELINE.valence + (state.valence - BASELINE.valence) * moodDecay, -1, 1),
    arousal: clamp(BASELINE.arousal + (state.arousal - BASELINE.arousal) * moodDecay, 0, 1),
    trust: clamp(BASELINE.trust + (state.trust - BASELINE.trust) * relDecay, 0, 1),
    intimacy: clamp(BASELINE.intimacy + (state.intimacy - BASELINE.intimacy) * relDecay, 0, 1),
  };
}

/**
 * 创建一个独立挂载在 `memory-core/organ` (v1.0) 之上的情感与关系状态器官。
 *
 * @param {{
 *   organ: Record<string, any>,
 *   stateDir: string,
 *   autoWriteSalience?: boolean,
 *   evaluate?: typeof evaluateAffectSignal,
 *   traceDir?: string,
 *   enableTrace?: boolean,
 * }} opts
 */
export function createAffectOrgan(opts) {
  if (!opts?.organ || opts.organ.apiVersion !== '1.0') {
    throw new TypeError('createAffectOrgan({ organ, stateDir }): 需要兼容 memory-core/organ apiVersion "1.0" 的句柄');
  }
  if (!opts.stateDir || typeof opts.stateDir !== 'string') {
    throw new TypeError('createAffectOrgan({ organ, stateDir }): stateDir 必须是非空字符串路径');
  }

  const { organ, stateDir } = opts;
  const autoWriteSalience = opts.autoWriteSalience !== false;
  const evaluate = typeof opts.evaluate === 'function' ? opts.evaluate : evaluateAffectSignal;
  // 旁路可观测日志：独立目录与文件名，绝不污染业务轨迹 affect-log.jsonl
  const enableTrace = opts.enableTrace !== false;
  const traceDir = typeof opts.traceDir === 'string' && opts.traceDir.trim()
    ? opts.traceDir.trim()
    : path.join(stateDir, 'trace');
  /** @type {(() => void) | null} */
  let unsub = null;

  /**
   * 追加一条旁路观测条目；目录不可写或写入异常一律静默降级，绝不阻断主流程。
   * @param {Record<string, any>} entry
   */
  function appendTrace(entry) {
    if (!enableTrace) return;
    try {
      fs.mkdirSync(traceDir, { recursive: true });
      const ts = String(entry.ts || '');
      const ym = /^\d{4}-\d{2}/.test(ts) ? ts.slice(0, 7).replace('-', '') : new Date().toISOString().slice(0, 7).replace('-', '');
      fs.appendFileSync(path.join(traceDir, `affect-trace-${ym}.jsonl`), `${JSON.stringify(entry)}\n`, 'utf8');
    } catch {
      /* 旁路观测失败静默吞错，绝不影响情感评估与 salience 写回 */
    }
  }

  /**
   * @param {string} personaId
   */
  function logPathOf(personaId) {
    return path.join(stateDir, safePersona(personaId), 'affect-log.jsonl');
  }

  /**
   * 读取某角色的全部只追加情感演化日志。
   * @param {string} [personaId='default']
   * @returns {Array<Record<string, any>>}
   */
  function readLog(personaId = 'default') {
    const p = logPathOf(personaId);
    if (!fs.existsSync(p)) return [];
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
    const out = [];
    for (const line of lines) {
      const s = line.trim();
      if (!s) continue;
      try {
        const obj = JSON.parse(s);
        if (obj && typeof obj === 'object') out.push(obj);
      } catch {
        /* 跳过损坏行 */
      }
    }
    return out;
  }

  /**
   * 计算某角色在 `now` 时刻的当前心境与关系状态。
   * @param {string} [personaId='default']
   * @param {{ now?: Date }} [opts2]
   */
  function getState(personaId = 'default', opts2 = {}) {
    const rows = readLog(personaId);
    const nowMs = (opts2.now instanceof Date ? opts2.now : new Date()).getTime();
    if (!rows.length) {
      return {
        personaId: safePersona(personaId),
        ...BASELINE,
        events: 0,
        lastShiftAt: null,
        lastReason: null,
      };
    }
    const last = rows[rows.length - 1];
    const lastMs = Date.parse(last.ts || '');
    const elapsedHours = Number.isFinite(lastMs) ? Math.max(0, (nowMs - lastMs) / 3600_000) : 0;
    const decayed = decayTowardsBaseline(last.stateAfter || BASELINE, elapsedHours);
    return {
      personaId: safePersona(personaId),
      ...decayed,
      events: rows.length,
      lastShiftAt: last.ts || null,
      lastReason: last.reason || null,
    };
  }

  /**
   * 处理一条记忆写入事件：更新心境/关系日志，并按策略写回 `salience`。
   * @param {Record<string, any>} evt
   * @param {{ now?: Date }} [opts2]
   */
  function processMemoryEvent(evt, opts2 = {}) {
    const startedAt = Date.now();
    const personaId = safePersona(evt.personaId || 'default');
    const nowDate = opts2.now instanceof Date ? opts2.now : new Date();
    const signal = evaluate(String(evt.text || ''));
    const hasShift =
      signal.valenceDelta !== 0 ||
      signal.arousalDelta !== 0 ||
      signal.trustDelta !== 0 ||
      signal.intimacyDelta !== 0 ||
      signal.suggestedSalience !== null;

    if (!hasShift) {
      appendTrace({
        ts: nowDate.toISOString(),
        personaId,
        sourceMemoryId: evt.id || null,
        entryId: null,
        recorded: false,
        latencyMs: Date.now() - startedAt,
        salienceWriteOk: false,
        error: '',
      });
      return { recorded: false, signal };
    }

    const cur = getState(personaId, { now: nowDate });
    const nextState = {
      valence: clamp(cur.valence + signal.valenceDelta, -1, 1),
      arousal: clamp(cur.arousal + signal.arousalDelta, 0, 1),
      trust: clamp(cur.trust + signal.trustDelta, 0, 1),
      intimacy: clamp(cur.intimacy + signal.intimacyDelta, 0, 1),
    };

    const entry = {
      v: AFFECT_SCHEMA_VERSION,
      entryId: `af-${crypto.randomBytes(4).toString('hex')}`,
      ts: nowDate.toISOString(),
      personaId,
      sourceMemoryId: evt.id || null,
      evidenceRefs: Array.isArray(evt.evidenceRefs) ? evt.evidenceRefs : [],
      delta: {
        valence: signal.valenceDelta,
        arousal: signal.arousalDelta,
        trust: signal.trustDelta,
        intimacy: signal.intimacyDelta,
      },
      stateAfter: nextState,
      appliedSalience: null,
      reason: signal.reason,
    };

    let salienceWriteOk = false;
    let error = '';
    if (autoWriteSalience && signal.suggestedSalience && evt.id) {
      try {
        organ.setSalience(evt.id, signal.suggestedSalience, {
          organ: 'affect-organ',
          note: signal.reason,
          now: nowDate,
        });
        entry.appliedSalience = signal.suggestedSalience;
        salienceWriteOk = true;
      } catch (err) {
        error = sanitizeError(err);
        /* 写回失败不阻断状态日志 */
      }
    }

    const logPath = logPathOf(personaId);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    fs.appendFileSync(logPath, `${JSON.stringify(entry)}\n`, 'utf8');

    appendTrace({
      ts: entry.ts,
      personaId,
      sourceMemoryId: entry.sourceMemoryId,
      entryId: entry.entryId,
      recorded: true,
      latencyMs: Date.now() - startedAt,
      salienceWriteOk,
      error,
    });
    return { recorded: true, entry, signal };
  }

  /**
   * 挂载到 `memory-core/organ`：注册类型并订阅 `write` 事件。
   */
  function attach() {
    if (unsub) return { ok: true, alreadyAttached: true };
    organ.registerType({
      name: 'affect:state',
      organ: 'affect-organ',
      kind: 'life',
      description: '独立情感与关系状态器官（订阅写入事件，写回 salience，维护可溯源心境轨迹）',
    });
    unsub = organ.subscribe('write', (evt) => {
      processMemoryEvent(evt);
    });
    return { ok: true, alreadyAttached: false };
  }

  function detach() {
    if (unsub) {
      unsub();
      unsub = null;
    }
  }

  /**
   * 按倒序获取某角色的情感演化历史。
   * @param {string} [personaId='default']
   * @param {{ limit?: number }} [opts2]
   */
  function getHistory(personaId = 'default', opts2 = {}) {
    const limit = Math.max(1, Math.min(200, Number(opts2.limit) || 20));
    return readLog(personaId).reverse().slice(0, limit);
  }

  /**
   * 沿 `evidenceRefs` 调用基础核心 `organ.readEvidence()` 拿出导致某次情绪/关系变化的原话实锤。
   * @param {string} personaId
   * @param {string} entryId
   */
  function explainShift(personaId, entryId) {
    const entry = readLog(personaId).find((r) => r.entryId === entryId);
    if (!entry) return { ok: false, error: `未找到情感变动记录：${entryId}` };
    const proofs = [];
    for (const ref of entry.evidenceRefs || []) {
      const ev = organ.readEvidence(ref, { window: 1, maxChars: 240 });
      if (ev.ok) proofs.push(ev);
    }
    return { ok: true, entry, proofs };
  }

  /**
   * 生成可直接拼进对话上下文的极简心境与关系状态块（≤120 字）。
   * @param {string} [personaId='default']
   * @param {{ now?: Date }} [opts2]
   */
  function buildAffectPrompt(personaId = 'default', opts2 = {}) {
    const st = getState(personaId, opts2);
    const moodLabel =
      st.valence >= 0.25 ? '温暖愉悦' : st.valence <= -0.25 ? '低落戒备' : '平稳自然';
    const relLabel =
      st.trust >= 0.7 ? '高度信任' : st.trust <= 0.35 ? '关系紧张' : '逐步磨合';
    return `【当前心境与关系】心境：${moodLabel}（效价 ${st.valence} / 唤醒 ${st.arousal}）；关系：${relLabel}（信任 ${st.trust} / 亲密 ${st.intimacy}）${st.lastReason ? `；近期触发：${st.lastReason}` : ''}。`;
  }

  return Object.freeze({
    attach,
    detach,
    processMemoryEvent,
    getState,
    getHistory,
    explainShift,
    buildAffectPrompt,
  });
}
