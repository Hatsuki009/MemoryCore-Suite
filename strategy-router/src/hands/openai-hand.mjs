// @ts-check

/**
 * @typedef {import('../router.mjs').TaskEnvelope} TaskEnvelope
 */

/**
 * @param {string} value
 */
function trimSlash(value) {
  return String(value).replace(/\/+$/, '');
}

/**
 * @param {unknown} data
 */
function extractContent(data) {
  const record = /** @type {Record<string, any>} */ (data || {});
  const content = record?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => typeof part === 'string' ? part : String(part?.text ?? ''))
      .join('');
  }
  return '';
}

/**
 * @param {unknown} data
 */
function extractSuggestions(data) {
  const record = /** @type {Record<string, any>} */ (data || {});
  const candidates = record.memorySuggestions ?? record.memory_suggestions ??
    record.choices?.[0]?.message?.memorySuggestions;
  return Array.isArray(candidates) ? candidates : [];
}

/**
 * @param {{
 *   id: string,
 *   costTier: 'fast' | 'balanced' | 'deep',
 *   capabilities?: string[],
 *   baseUrl: string,
 *   model: string,
 *   apiKey?: string,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch
 * }} input
 */
export function createOpenAIHand(input) {
  if (!input?.id || !input.baseUrl || !input.model) {
    throw new Error('OpenAI hand 需要 id、baseUrl 与 model');
  }
  const baseUrl = trimSlash(input.baseUrl);
  const fetchFn = input.fetchFn ?? fetch;
  const timeoutMs = Number(input.timeoutMs ?? 120_000);
  const apiKey = String(input.apiKey ?? '');

  function headers() {
    /** @type {Record<string, string>} */
    const result = { 'content-type': 'application/json' };
    if (apiKey) result.authorization = `Bearer ${apiKey}`;
    return result;
  }

  /**
   * @param {string} url
   * @param {RequestInit} init
   * @param {number} timeout
   */
  async function requestJson(url, init, timeout) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(1, timeout));
    try {
      const response = await fetchFn(url, { ...init, signal: controller.signal });
      let body = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return { response, body };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    id: input.id,
    costTier: input.costTier,
    capabilities: Array.isArray(input.capabilities) ? input.capabilities.slice() : ['chat'],

    async health() {
      const startedAt = performance.now();
      try {
        const { response, body } = await requestJson(
          `${baseUrl}/models`,
          { method: 'GET', headers: headers() },
          Math.min(timeoutMs, 500),
        );
        return {
          ok: response.ok,
          status: response.status,
          latencyMs: Math.round(performance.now() - startedAt),
          error: response.ok ? undefined : `HTTP ${response.status}`,
          models: Array.isArray(body?.data) ? body.data.length : undefined,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          ok: false,
          latencyMs: Math.round(performance.now() - startedAt),
          error: /abort/i.test(message) ? 'health 超时' : message,
        };
      }
    },

    /**
     * @param {TaskEnvelope} taskEnvelope
     */
    async execute(taskEnvelope) {
      try {
        const { response, body } = await requestJson(
          `${baseUrl}/chat/completions`,
          {
            method: 'POST',
            headers: {
              ...headers(),
              ...(taskEnvelope.sessionId ? { 'x-session-id': encodeURIComponent(taskEnvelope.sessionId).replaceAll('%3A', ':') } : {}),
              ...(taskEnvelope.personaId ? { 'x-memorycore-persona': taskEnvelope.personaId } : {}),
            },
            body: JSON.stringify({
              model: input.model,
              stream: false,
              messages: [{ role: 'user', content: taskEnvelope.instruction }],
            }),
          },
          timeoutMs,
        );
        if (!response.ok) {
          return {
            noReplay: response.headers?.get?.('x-modelhub-no-replay') === '1' || response.status === 400,
            ok: false,
            error: `上游 HTTP ${response.status}${body?.error?.message ? `：${String(body.error.message)}` : ''}`,
          };
        }
        const output = extractContent(body).trim();
        if (!output) return { ok: false, error: '上游响应缺少 message.content' };
        return {
          ok: true,
          output,
          artifacts: /** @type {unknown[]} */ ([]),
          memorySuggestions: extractSuggestions(body),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, error: /abort/i.test(message) ? `上游超时（${timeoutMs}ms）` : message };
      }
    },
  };
}
