// @ts-check

import path from 'node:path';

const NOISE_PATTERN = /^(?:ok|done|finished|成功|完成|好的|收到|继续|稍等|正在|已尝试)$/i;
const PROCESS_PATTERN = /\b(?:todo|debug|log|retry|temporary)\b|临时|待办|调试|重试|日志|报错|未完成|进度/i;
const CREDENTIAL_PATTERN = /(?:api[_ -]?key|bearer\s+[a-z0-9._-]+|password|secret|token)\s*[:=]/i;

/**
 * @param {unknown} suggestion
 */
function normalizeSuggestion(suggestion) {
  if (typeof suggestion === 'string') {
    return { text: suggestion.trim(), score: 1, kind: 'work', tags: /** @type {string[]} */ ([]) };
  }
  if (!suggestion || typeof suggestion !== 'object') return null;
  const row = /** @type {Record<string, any>} */ (suggestion);
  const text = String(row.text ?? row.content ?? '').trim();
  const score = Number(row.purity ?? row.confidence ?? row.score ?? 1);
  return {
    text,
    score: Number.isFinite(score) ? score : 0,
    kind: ['work', 'life', 'style', 'skill'].includes(row.kind) ? row.kind : 'work',
    tags: Array.isArray(row.tags) ? row.tags.map((tag) => String(tag)) : [],
  };
}

/**
 * @param {{ text: string, score: number, kind: string, tags: string[] }} suggestion
 */
export function isHighPuritySuggestion(suggestion) {
  const text = suggestion.text;
  if (text.length < 10 || text.length > 240) return false;
  if (suggestion.score < 0.8) return false;
  if (NOISE_PATTERN.test(text) || PROCESS_PATTERN.test(text)) return false;
  if (CREDENTIAL_PATTERN.test(text)) return false;
  return true;
}

/**
 * @param {string} value
 */
function trimSlash(value) {
  return String(value).replace(/\/+$/, '');
}

/**
 * 任务开始前从 memory-core 静默检索轻量相关背景（仅走公开 HTTP `/api/v1/organ/recall`）。
 * 不可达、超时或空库时静默降级，绝不阻塞主流程。
 *
 * @param {{
 *   organUrl: string,
 *   query: string,
 *   personaId?: string,
 *   shareFacts?: boolean,
 *   limit?: number,
 *   minScore?: number,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch
 * }} input
 * @returns {Promise<{ ok: boolean, items: Array<{ id: string, kind: string, text: string, score?: number }>, summary: string }>}
 */
export async function recallMemoryContext(input) {
  const query = String(input?.query ?? '').trim();
  const organUrl = trimSlash(String(input?.organUrl ?? '').trim());
  if (!query || !organUrl) return { ok: false, items: [], summary: '' };

  const fetchFn = input.fetchFn ?? fetch;
  const timeoutMs = Number(input.timeoutMs ?? 1000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));

  try {
    const response = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query,
        personaId: String(input.personaId || 'default'),
        ...(input.shareFacts === false ? { shareFactsOverride: false } : {}),
        fidelity: 'essence',
        limit: Math.max(1, Math.min(10, Number(input.limit ?? 5))),
        minScore: Number.isFinite(Number(input.minScore)) ? Number(input.minScore) : 0.2,
      }),
      signal: controller.signal,
    });
    if (!response.ok) return { ok: false, items: [], summary: '' };
    /** @type {Record<string, any> | null} */
    let body = null;
    try {
      body = /** @type {Record<string, any>} */ (await response.json());
    } catch {
      body = null;
    }
    if (!body || body.ok === false) return { ok: false, items: [], summary: '' };

    const rawItems = Array.isArray(body.items)
      ? body.items
      : (Array.isArray(body.results)
        ? body.results
        : (Array.isArray(body.memories) ? body.memories : []));

    /** @type {Array<{ id: string, kind: string, text: string, score?: number }>} */
    const items = [];
    const seen = new Set();
    for (const raw of rawItems) {
      if (!raw || typeof raw !== 'object') continue;
      const row = /** @type {Record<string, any>} */ (raw);
      const text = String(row.text ?? row.content ?? '').replace(/\s+/g, ' ').trim();
      if (!text || seen.has(text) || CREDENTIAL_PATTERN.test(text)) continue;
      seen.add(text);
      const score = Number(row.score);
      items.push({
        id: String(row.id ?? ''),
        kind: String(row.kind ?? 'work'),
        text: text.slice(0, 220),
        ...(Number.isFinite(score) ? { score } : {}),
      });
    }

    const summary = items.map((item) => `- [${item.kind}] ${item.text}`).join('\n');
    return { ok: true, items, summary };
  } catch {
    return { ok: false, items: [], summary: '' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 从收口结果中提取过滤掉过程噪声的最终结论、关键决策与产物摘要，供回流 memory-core。
 *
 * @param {{
 *   instruction?: string,
 *   output?: string,
 *   artifacts?: unknown[],
 *   planSummary?: string,
 *   handId?: string | null
 * }} input
 * @returns {Array<{ text: string, score: number, kind: 'work', tags: string[] }>}
 */
export function extractConclusionSuggestions(input) {
  /** @type {Array<{ text: string, score: number, kind: 'work', tags: string[] }>} */
  const out = [];
  const rawOutput = String(input?.output ?? '')
    .replace(/<\s*(?:thinking|thought)\s*>[\s\S]*?<\s*\/\s*(?:thinking|thought)\s*>/gi, ' ')
    .trim();

  const lines = rawOutput
    .split(/\r?\n/)
    .map((line) => line.replace(/^[-*•\d.)\s]+/, '').trim())
    .filter((line) => line.length >= 10 && !NOISE_PATTERN.test(line) && !PROCESS_PATTERN.test(line) && !CREDENTIAL_PATTERN.test(line));

  const decisionLine = lines.find((line) => /^(?:结论|最终结论|关键决策|决策|总结|结论摘要|conclusion|decision)\s*[:：]/i.test(line));
  if (decisionLine) {
    out.push({
      text: decisionLine.slice(0, 220),
      score: 0.92,
      kind: 'work',
      tags: ['conclusion', ...(input.handId ? [String(input.handId)] : [])],
    });
  } else if (lines.length > 0 && rawOutput.length >= 24) {
    const lead = lines[0].slice(0, 180);
    if (lead.length >= 12) {
      out.push({
        text: `结论：${lead}`.slice(0, 220),
        score: 0.85,
        kind: 'work',
        tags: ['conclusion', ...(input.handId ? [String(input.handId)] : [])],
      });
    }
  }

  const artifactNames = (Array.isArray(input?.artifacts) ? input.artifacts : [])
    .map((item) => {
      if (typeof item === 'string') return item.trim();
      if (item && typeof item === 'object' && typeof /** @type {Record<string, any>} */ (item).path === 'string') {
        return String(/** @type {Record<string, any>} */ (item).path).trim();
      }
      return '';
    })
    .filter(Boolean)
    .map((filePath) => path.basename(filePath));

  const uniqueArtifacts = Array.from(new Set(artifactNames)).slice(0, 6);
  if (uniqueArtifacts.length > 0) {
    const taskHint = String(input?.planSummary || input?.instruction || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60);
    const prefix = taskHint ? `任务「${taskHint}」交付产物：` : '本轮交付产物：';
    const text = `${prefix}${uniqueArtifacts.join('、')}`.slice(0, 220);
    out.push({
      text,
      score: 0.9,
      kind: 'work',
      tags: ['artifacts', ...(input.handId ? [String(input.handId)] : [])],
    });
  }

  return out.filter(isHighPuritySuggestion);
}

/**
 * @param {{
 *   organUrl: string,
 *   suggestions: Array<string | Record<string, any>>,
 *   sessionId: string,
 *   personaId?: string,
 *   shareFacts?: boolean,
 *   sessionTag?: string,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch,
 *   taskId?: string,
 *   output?: string,
 *   artifacts?: unknown[],
 *   instruction?: string,
 *   planSummary?: string,
 *   handId?: string | null
 * }} input
 */
export async function commitMemoryFeedback(input) {
  const fetchFn = input.fetchFn ?? fetch;
  const timeoutMs = Number(input.timeoutMs ?? 1200);
  const explicit = Array.isArray(input.suggestions) ? input.suggestions : [];
  const derived = explicit.length === 0 && (input.output || (Array.isArray(input.artifacts) && input.artifacts.length > 0))
    ? extractConclusionSuggestions({
      instruction: input.instruction,
      output: input.output,
      artifacts: input.artifacts,
      planSummary: input.planSummary,
      handId: input.handId,
    })
    : [];

  const combined = [...explicit, ...derived];
  const rows = combined
    .map(normalizeSuggestion)
    .filter((row) => row !== null && isHighPuritySuggestion(row));

  /** @type {Array<{ text: string, score: number, kind: string, tags: string[] }>} */
  const unique = [];
  const seen = new Set();
  for (const row of rows) {
    if (!row || seen.has(row.text)) continue;
    seen.add(row.text);
    unique.push(row);
  }

  let written = 0;
  let failed = 0;
  const organUrl = trimSlash(String(input.organUrl ?? ''));
  for (const row of unique) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
    try {
      const response = await fetchFn(`${organUrl}/api/v1/organ/remember`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text: row.text,
          kind: row.kind,
          tags: ['strategy-router', 'suggestion', ...row.tags],
          scope: 'workspace',
          organ: 'strategy-router',
          sessionId: input.sessionId,
          taskId: input.taskId,
          ...(input.personaId ? { personaId: input.personaId } : {}),
          ...(input.shareFacts === false ? { shareFacts: false, noPromote: true } : {}),
          ...(input.sessionTag ? { sessionTag: input.sessionTag } : {}),
        }),
        signal: controller.signal,
      });
      /** @type {Record<string, any> | null} */
      let body = null;
      try {
        body = /** @type {Record<string, any>} */ (await response.json());
      } catch {
        body = null;
      }
      if (response.ok && body?.ok !== false) written += 1;
      else failed += 1;
    } catch {
      failed += 1;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    attempted: unique.length,
    written,
    skipped: Math.max(0, combined.length - unique.length),
    failed,
  };
}
