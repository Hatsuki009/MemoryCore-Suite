// @ts-check
// 运行时结构化 Trace 与回放（v1.6 工程治理：生产可观测性最小闭环）
//
// 本模块同时作为仓库的「参考实现锚点（Reference Implementation）」：
// - 完整 JSDoc 类型契约，可通过 `npm run typecheck` (`tsc --noEmit --checkJs`)
// - 零外部运行时依赖，纯 Node ESM
// - 旁路审计写盘绝不阻断主流程，遵循 `logs/trace-YYYYMM.jsonl` 按月只追加约定

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { localIso } from './time.mjs';

export const TRACE_SCHEMA_VERSION = 1;

/**
 * @typedef {'write' | 'recall' | 'drill' | 'sleep' | 'heal' | 'flags' | 'persona'} TraceOp
 * @typedef {'ok' | 'reject' | 'empty' | 'degraded' | 'error'} TraceStatus
 * @typedef {'essence' | 'evidence' | 'hybrid' | 'sleep'} TracePlane
 *
 * @typedef {object} TraceStep
 * @property {string} name
 * @property {number} ms
 * @property {boolean} ok
 * @property {Record<string, unknown>} [detail]
 *
 * @typedef {object} TraceErrorInfo
 * @property {string} [code]
 * @property {string} message
 *
 * @typedef {object} TraceRecord
 * @property {number} v
 * @property {string} traceId
 * @property {TraceOp} op
 * @property {string} ts
 * @property {number} durationMs
 * @property {boolean} ok
 * @property {TraceStatus} status
 * @property {string} personaId
 * @property {string | null} sessionId
 * @property {string} inputSummary
 * @property {TracePlane} plane
 * @property {TraceStep[]} steps
 * @property {Record<string, unknown>} resultSummary
 * @property {TraceErrorInfo | null} error
 *
 * @typedef {object} CreateTraceOptions
 * @property {TraceOp} op
 * @property {string} [personaId]
 * @property {string | null} [sessionId]
 * @property {string} [inputSummary]
 * @property {TracePlane} [plane]
 * @property {Date} [now]
 *
 * @typedef {object} FinishTraceOptions
 * @property {boolean} [ok]
 * @property {TraceStatus} [status]
 * @property {TracePlane} [plane]
 * @property {Record<string, unknown>} [resultSummary]
 * @property {Error | TraceErrorInfo | string | null} [error]
 * @property {Date} [now]
 *
 * @typedef {object} ListTracesOptions
 * @property {number} [limit]
 * @property {TraceOp | ''} [op]
 * @property {string} [personaId]
 * @property {boolean} [onlyErrors]
 * @property {TraceStatus | ''} [status]
 */

/**
 * 截断文本摘要，避免把超长 prompt/正文原样写进 trace。
 * @param {unknown} text
 * @param {number} [maxChars=120]
 * @returns {string}
 */
export function clipTraceText(text, maxChars = 120) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  const chars = [...s];
  return chars.length <= maxChars ? s : `${chars.slice(0, maxChars).join('')}…`;
}

/**
 * 计算两位数字字符串。
 * @param {number} n
 * @returns {string}
 */
function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * 返回 YYYYMM 分片名。
 * @param {Date} now
 * @returns {string}
 */
function monthKey(now) {
  return `${now.getFullYear()}${pad2(now.getMonth() + 1)}`;
}

/**
 * 生成按时间有序、低碰撞的 traceId：`tr-YYYYMMDD-HHMMSS-<6hex>`。
 * @param {Date} [now]
 * @returns {string}
 */
export function makeTraceId(now = new Date()) {
  const d = now instanceof Date ? now : new Date();
  const datePart = `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`;
  const timePart = `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString('hex');
  return `tr-${datePart}-${timePart}-${rand}`;
}

/**
 * 归一化错误对象，避免循环引用或敏感堆栈泄露。
 * @param {unknown} err
 * @returns {TraceErrorInfo | null}
 */
export function normalizeTraceError(err) {
  if (!err) return null;
  if (typeof err === 'string') return { message: clipTraceText(err, 240) };
  if (err instanceof Error) {
    /** @type {Error & { code?: unknown }} */
    const typed = err;
    const code = typed.code != null ? String(typed.code) : undefined;
    return {
      ...(code ? { code } : {}),
      message: clipTraceText(err.message || err.name || 'Error', 240),
    };
  }
  if (typeof err === 'object') {
    const obj = /** @type {Record<string, unknown>} */ (err);
    const code = obj.code != null ? String(obj.code) : undefined;
    const msg = obj.message != null ? String(obj.message) : JSON.stringify(obj);
    return {
      ...(code ? { code } : {}),
      message: clipTraceText(msg, 240),
    };
  }
  return { message: clipTraceText(err, 240) };
}

/**
 * 将浮点数耗时保留 2 位小数。
 * @param {number} ms
 * @returns {number}
 */
function roundMs(ms) {
  return Math.round(Math.max(0, ms) * 100) / 100;
}

/**
 * 创建一个轻量级运行时 Trace 收集器。
 * @param {CreateTraceOptions} opts
 */
export function createTrace(opts) {
  const startedAt = opts.now instanceof Date ? opts.now : new Date();
  const startPerf = performance.now();
  let lastPerf = startPerf;
  const traceId = makeTraceId(startedAt);
  /** @type {TraceStep[]} */
  const steps = [];

  return {
    traceId,
    /**
     * 记录一个执行阶段。
     * @param {string} name
     * @param {Record<string, unknown>} [detail]
     * @param {boolean} [ok=true]
     */
    step(name, detail = undefined, ok = true) {
      const nowPerf = performance.now();
      const ms = roundMs(nowPerf - lastPerf);
      lastPerf = nowPerf;
      /** @type {TraceStep} */
      const entry = {
        name: String(name || 'step'),
        ms,
        ok: Boolean(ok),
      };
      if (detail && typeof detail === 'object' && Object.keys(detail).length > 0) {
        entry.detail = detail;
      }
      steps.push(entry);
      return entry;
    },

    /**
     * 结束追踪并生成不可变 TraceRecord。
     * @param {FinishTraceOptions} [finishOpts]
     * @returns {TraceRecord}
     */
    finish(finishOpts = {}) {
      const endDate = finishOpts.now instanceof Date ? finishOpts.now : startedAt;
      const errInfo = normalizeTraceError(finishOpts.error);
      const ok = finishOpts.ok !== undefined ? Boolean(finishOpts.ok) : !errInfo;
      /** @type {TraceStatus} */
      const status = finishOpts.status || (errInfo ? 'error' : (ok ? 'ok' : 'reject'));
      return {
        v: TRACE_SCHEMA_VERSION,
        traceId,
        op: opts.op,
        ts: localIso(endDate),
        durationMs: roundMs(performance.now() - startPerf),
        ok,
        status,
        personaId: String(opts.personaId || 'default'),
        sessionId: opts.sessionId ? String(opts.sessionId) : null,
        inputSummary: clipTraceText(opts.inputSummary, 140),
        plane: finishOpts.plane || opts.plane || 'essence',
        steps: [...steps],
        resultSummary:
          finishOpts.resultSummary && typeof finishOpts.resultSummary === 'object'
            ? finishOpts.resultSummary
            : {},
        error: errInfo,
      };
    },
  };
}

/**
 * 将单条 TraceRecord 追加写入 `logs/trace-YYYYMM.jsonl`。
 * 作为旁路可观测性能力，任何 IO 失败都不会抛出异常阻断主流程。
 * @param {string} root
 * @param {TraceRecord} record
 * @param {Date} [now]
 * @returns {{ ok: boolean, relPath: string, error?: string }}
 */
export function appendTrace(root, record, now = new Date()) {
  const relPath = `logs/trace-${monthKey(now instanceof Date ? now : new Date())}.jsonl`;
  if (!root || typeof root !== 'string') {
    return { ok: false, relPath, error: 'missing root' };
  }
  try {
    const absPath = path.join(root, relPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    fs.appendFileSync(absPath, `${JSON.stringify(record)}\n`, 'utf8');
    return { ok: true, relPath };
  } catch (e) {
    return { ok: false, relPath, error: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 列出 `logs/` 下所有 trace 分片文件（按月倒序，最新在前）。
 * @param {string} root
 * @returns {string[]}
 */
function listTraceFiles(root) {
  const dir = path.join(root, 'logs');
  if (!fs.existsSync(dir)) return [];
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^trace-\d{6}\.jsonl$/.test(f))
      .sort()
      .reverse()
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

/**
 * 倒序查询最近的运行时 Trace 记录。
 * @param {string} root
 * @param {ListTracesOptions} [opts]
 * @returns {TraceRecord[]}
 */
export function listTraces(root, opts = {}) {
  if (!root || typeof root !== 'string') return [];
  const limit = Math.max(1, Math.min(500, Number(opts.limit) || 30));
  const wantOp = opts.op ? String(opts.op).trim() : '';
  const wantPersona = opts.personaId ? String(opts.personaId).trim() : '';
  const wantStatus = opts.status ? String(opts.status).trim() : '';
  const onlyErrors = Boolean(opts.onlyErrors);

  /** @type {TraceRecord[]} */
  const out = [];
  for (const filePath of listTraceFiles(root)) {
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let rec;
      try {
        rec = /** @type {TraceRecord} */ (JSON.parse(line));
      } catch {
        continue;
      }
      if (!rec || typeof rec !== 'object' || !rec.traceId) continue;
      if (wantOp && rec.op !== wantOp) continue;
      if (wantPersona && rec.personaId !== wantPersona) continue;
      if (wantStatus && rec.status !== wantStatus) continue;
      if (onlyErrors && rec.ok !== false && !rec.error && rec.status !== 'error' && rec.status !== 'degraded') {
        continue;
      }
      out.push(rec);
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * 按精确 traceId 或前缀查找单条 TraceRecord（最新优先）。
 * @param {string} root
 * @param {string} traceId
 * @returns {TraceRecord | null}
 */
export function getTraceById(root, traceId) {
  const needle = String(traceId ?? '').trim();
  if (!root || !needle) return null;
  for (const filePath of listTraceFiles(root)) {
    let raw = '';
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim();
      if (!line || !line.includes(needle)) continue;
      try {
        const rec = /** @type {TraceRecord} */ (JSON.parse(line));
        if (rec?.traceId === needle || rec?.traceId?.startsWith(needle)) {
          return rec;
        }
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * 格式化单条 TraceRecord 为人类可读的 CLI 时间线回放文本。
 * @param {TraceRecord} rec
 * @returns {string}
 */
export function formatTraceReplay(rec) {
  const lines = [
    `[Trace ${rec.traceId}] op=${rec.op} status=${rec.status} ok=${rec.ok} plane=${rec.plane} total=${rec.durationMs}ms`,
    `  ts: ${rec.ts} | persona: ${rec.personaId}${rec.sessionId ? ` | session: ${rec.sessionId}` : ''}`,
  ];
  if (rec.inputSummary) lines.push(`  input: ${rec.inputSummary}`);
  if (rec.steps?.length) {
    lines.push('  steps:');
    for (let i = 0; i < rec.steps.length; i += 1) {
      const s = rec.steps[i];
      const mark = s.ok ? 'OK' : 'FAIL';
      const detailStr = s.detail ? ` ${JSON.stringify(s.detail)}` : '';
      lines.push(`    ${i + 1}. [${mark}] ${s.name} (${s.ms}ms)${detailStr}`);
    }
  }
  if (rec.resultSummary && Object.keys(rec.resultSummary).length > 0) {
    lines.push(`  result: ${JSON.stringify(rec.resultSummary)}`);
  }
  if (rec.error) {
    lines.push(`  error: ${rec.error.code ? `[${rec.error.code}] ` : ''}${rec.error.message}`);
  }
  return lines.join('\n');
}
