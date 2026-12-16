// @ts-check
// corpus-organ / src/organ-adapter.mjs —— Organ 外设适配入口
//
// 设计原则：默认休眠。未命中激活作用域且没有显式 `/ref` 触发时，
// buildContext() 返回空文本与空结果；任何路径/配置/检索异常都静默降级为空结果。

import { createCorpus, DEFAULT_MAX_CHARS, DEFAULT_TOP_K, FULL_MAX_CHARS } from './corpus.mjs';

const REF_RE = /\/ref\s+([^\r\n]+)/i;
const EMPTY_TEXT = '';

/**
 * @typedef {{
 *   ok: boolean,
 *   activated: boolean,
 *   scope: string | null,
 *   query: string,
 *   items: Array<Record<string, any>>,
 *   text: string,
 *   chars: number,
 *   budget: number,
 *   reason?: string,
 * }} BuildContextResult
 */

/**
 * @returns {BuildContextResult}
 */
function emptyContext(/** @type {string} */ reason, /** @type {number} */ budget = 0) {
  return {
    ok: true,
    activated: false,
    scope: null,
    query: '',
    items: [],
    text: EMPTY_TEXT,
    chars: 0,
    budget,
    reason,
  };
}

/**
 * 创建兼容外部器官宿主的 corpus-organ 适配器。
 *
 * @param {{
 *   corpusDir?: string,
 *   dir?: string,
 *   scopes?: string[],
 *   activeScopes?: string[],
 *   activateAllScopes?: boolean,
 *   isScopeActive?: (scope: string) => boolean,
 *   maxChars?: number,
 *   fullMaxChars?: number,
 *   topK?: number,
 *   options?: Record<string, any>,
 * }} [options]
 */
export function createCorpusOrgan(options = {}) {
  const nested = options.options && typeof options.options === 'object' ? options.options : {};
  const corpusDir = String(
    options.corpusDir ?? nested.corpusDir ?? options.dir ?? nested.dir ?? '',
  ).trim();
  const topK = Math.max(1, Number(options.topK ?? nested.topK) || DEFAULT_TOP_K);
  const configuredMaxChars = Number(options.maxChars ?? nested.maxChars);
  const maxChars = configuredMaxChars > 0 ? Math.max(1, configuredMaxChars) : DEFAULT_MAX_CHARS;
  const fullMaxChars = Math.max(1, Number(options.fullMaxChars ?? nested.fullMaxChars) || FULL_MAX_CHARS);
  const configuredScopes = new Set(
    [...(Array.isArray(options.scopes) ? options.scopes : []),
      ...(Array.isArray(options.activeScopes) ? options.activeScopes : []),
      ...(Array.isArray(nested.scopes) ? nested.scopes : [])]
      .map((s) => String(s).trim())
      .filter(Boolean),
  );
  const activateAllScopes = options.activateAllScopes === true || nested.activateAllScopes === true;
  const customCheck = typeof options.isScopeActive === 'function'
    ? options.isScopeActive
    : typeof nested.isScopeActive === 'function'
      ? nested.isScopeActive
      : null;

  let engine = null;
  let engineError = '';
  if (corpusDir) {
    try {
      engine = createCorpus({ corpusDir, maxChars, topK });
    } catch (err) {
      engineError = err instanceof Error ? err.message : String(err);
    }
  }

  /**
   * 判定作用域是否激活。
   * @param {string} scope
   */
  function isScopeActive(scope) {
    const value = String(scope || '').trim();
    if (!value) return false;
    try {
      if (customCheck && customCheck(value) === true) return true;
    } catch {
      // 自定义判定异常时继续走静态规则，不阻断主流程。
    }
    if (configuredScopes.size === 0) return activateAllScopes;
    return configuredScopes.has(value);
  }

  /**
   * @param {string} message
   */
  function extractRef(message) {
    const match = REF_RE.exec(String(message || ''));
    if (!match) return '';
    return match[1].trim().replace(/^["'“”]+|["'“”]+$/g, '').slice(0, 200);
  }

  /**
   * 检索并按预算装配上下文块。默认不激活时返回 0 字符。
   * @param {{
   *   scope?: string,
   *   sessionId?: string,
   *   message?: string,
   *   text?: string,
   *   query?: string,
   *   topK?: number,
   *   maxChars?: number,
   *   full?: boolean,
   * }} [request]
   * @returns {BuildContextResult}
   */
  function buildContext(request = {}) {
    const scope = typeof request.scope === 'string' && request.scope.trim() ? request.scope.trim() : '';
    const explicitBudget = Number(request.maxChars);
    // 不显式给预算时交给引擎按 full 资料自动选择 1200 / 2800。
    const requestedBudget = explicitBudget > 0
      ? explicitBudget
      : (request.full === true ? fullMaxChars : 0);
    const budgetHint = Math.max(1, requestedBudget || maxChars);
    try {
      const message = String(request.message ?? request.text ?? '');
      const refQuery = extractRef(message);
      const scopeActive = isScopeActive(scope);
      let query = String(request.query || refQuery).trim();
      // 作用域已激活但宿主只给了自然语言消息时，退化为以消息本身作检索词。
      if (!query && scopeActive) query = message.replace(REF_RE, ' ').trim().slice(0, 300);

      if (!scopeActive && !refQuery) return { ...emptyContext('inactive', budgetHint), scope: scope || null };
      if (!engine) return { ...emptyContext(engineError ? 'engine_error' : 'not_configured', budgetHint), scope: scope || null };
      if (!query) return { ...emptyContext('no_query', budgetHint), scope: scope || null };

      const result = engine.search(query, {
        scope: scope || undefined,
        topK: Number(request.topK) || topK,
        maxChars: requestedBudget || undefined,
      });
      if (!result.ok || !result.items.length) {
        return { ...emptyContext('no_match', budgetHint), scope: scope || null, query };
      }
      const budget = Math.max(1, Number(result.maxChars) || budgetHint);

      const header = `【关联资料参考（scope: ${scope || 'all'}）】`;
      const lines = result.items.map((item) => {
        const label = item.mode === 'full' ? '原文依据' : '核心论点';
        const body = String(item.text || '').replace(/\s*\r?\n\s*/g, ' ').trim();
        return `- ${item.citation} ${label}：${body}`;
      });
      let text = `${header}\n${lines.join('\n')}`;
      if (text.length > budget) text = `${text.slice(0, Math.max(0, budget - 1))}…`;
      return {
        ok: true,
        activated: true,
        scope: scope || null,
        query,
        items: result.items,
        text,
        chars: text.length,
        budget,
      };
    } catch (err) {
      return {
        ...emptyContext('error', budgetHint),
        scope: scope || null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 静默检索：永远不抛异常。
   * @param {string} query
   * @param {{ scope?: string, topK?: number, maxChars?: number }} [searchOptions]
   */
  function search(query, searchOptions = {}) {
    try {
      if (!engine) {
        return { ok: true, items: [], totalChars: 0, degraded: true, reason: engineError || 'not_configured' };
      }
      return engine.search(query, searchOptions);
    } catch (err) {
      return {
        ok: true,
        items: [],
        totalChars: 0,
        degraded: true,
        reason: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * @param {string} inputPath
   * @param {{ scope?: string, mode?: string, sourceRoot?: string }} [ingestOptions]
   */
  function ingest(inputPath, ingestOptions = {}) {
    try {
      if (!engine) return { ok: false, error: 'NOT_CONFIGURED', docs: [] };
      return engine.ingest(inputPath, ingestOptions);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), docs: [] };
    }
  }

  /**
   * @param {string} docId
   * @param {'exclude' | 'summary' | 'full'} mode
   */
  function setMode(docId, mode) {
    try {
      if (!engine) return { ok: false, error: 'NOT_CONFIGURED' };
      return engine.setMode(docId, mode);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function listDocs() {
    try {
      if (!engine) return { ok: false, error: 'NOT_CONFIGURED', docs: [] };
      return engine.listDocs();
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), docs: [] };
    }
  }

  function attach() {
    return { ok: true, alreadyAttached: false };
  }

  function detach() {
    return { ok: true };
  }

  function getStatus() {
    return {
      ok: true,
      id: 'corpus-organ',
      apiVersion: '1.0',
      configured: Boolean(engine),
      corpusDir,
      scopes: [...configuredScopes],
      activateAllScopes,
      error: engineError,
    };
  }

  return Object.freeze({
    id: 'corpus-organ',
    name: 'corpus-organ',
    apiVersion: '1.0',
    attach,
    detach,
    buildContext,
    isScopeActive,
    ingest,
    setMode,
    search,
    listDocs,
    getStatus,
  });
}

export const createOrganAdapter = createCorpusOrgan;
