// memorycore/src/enhancer.mjs —— 标准化外部模型增强接口（A 路扩词/精排 + B 路 Embedding）
//
// 兼容主流本地推理服务（GTX 1060 6G 首推 llama.cpp 的 llama-server，原生支持 --lora / --embedding / --reranking）：
//   1. Query Expand ：POST <endpoint>/chat/completions（或直连自定义 /expand）
//   2. Embeddings   ：POST <endpoint>/embeddings（标准 OpenAI / llama-server / Ollama 协议）
//   3. Rerank       ：POST <endpoint>/rerank（标准 llama-server / vLLM / Jina / Cohere 协议）
//
// 铁律：
//   - **旁路绝不抛**：超时、断连、显存忙、坏 JSON 一律返回 `{ ok: false, reason, ms }`，调用方秒级退回原生 BM25；
//   - **Key 零落盘**：仅从 `apiKeyEnv` 指定的环境变量临时读取，绝不进配置文件或日志。

import { normalizeVector } from './vectors.mjs';

function trimSlash(u) {
  return String(u ?? '').trim().replace(/\/+$/, '');
}

function authHeaderOf(apiKeyEnv) {
  const envName = String(apiKeyEnv || '').trim();
  if (!envName) return {};
  const val = String(process.env[envName] || '').trim();
  return val ? { authorization: `Bearer ${val}` } : {};
}

function resolveEndpointUrl(base, suffix) {
  const clean = trimSlash(base);
  if (!clean) return '';
  if (clean.endsWith(suffix)) return clean;
  if (/\/v1$/i.test(clean)) return `${clean}${suffix}`;
  return `${clean}/v1${suffix}`;
}

function timeoutSignal(ms) {
  return typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(ms) : undefined;
}

/** 解析扩词响应：支持 JSON 数组、{"terms":[...]}、或逗号/空格分隔的短词串。 */
function parseExpandedTerms(raw, maxTerms) {
  const text = String(raw ?? '').trim();
  if (!text) return [];
  const cleanList = (arr) =>
    [...new Set(arr.map((x) => String(x ?? '').trim()).filter((x) => x.length >= 2 && x.length <= 24))].slice(
      0,
      maxTerms,
    );

  // 尝试 JSON 对象或数组
  const mObj = text.match(/\{[\s\S]*\}/);
  if (mObj) {
    try {
      const o = JSON.parse(mObj[0]);
      if (Array.isArray(o?.terms)) return cleanList(o.terms);
      if (Array.isArray(o?.keywords)) return cleanList(o.keywords);
    } catch {
      /* fallback */
    }
  }
  const mArr = text.match(/\[[\s\S]*\]/);
  if (mArr) {
    try {
      const a = JSON.parse(mArr[0]);
      if (Array.isArray(a)) return cleanList(a);
    } catch {
      /* fallback */
    }
  }
  return cleanList(text.split(/[,，、;；\n]+/));
}

/**
 * A1：Query Expand（可挂载 LoRA 扩词模型）。
 * 把口语查询扩出若干别名/同义词/领域硬词，打穿 BM25 词不重合死穴。
 */
export async function expandQuery(query, expandCfg, opts = {}) {
  const t0 = performance.now();
  const q = String(query ?? '').trim();
  const endpoint = trimSlash(expandCfg?.endpoint);
  if (!q || !expandCfg?.enabled || !endpoint) {
    return { ok: false, skipped: true, reason: 'disabled', terms: [], ms: 0 };
  }

  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const timeoutMs = Number(expandCfg.timeoutMs) || 300;
  const maxTerms = Number(expandCfg.maxTerms) || 6;
  const isCustomExpand = /\/expand$/i.test(endpoint);
  const url = isCustomExpand ? endpoint : resolveEndpointUrl(endpoint, '/chat/completions');

  const body = isCustomExpand
    ? { query: q, max_terms: maxTerms, model: expandCfg.model || undefined }
    : {
        model: expandCfg.model || 'default',
        temperature: 0.1,
        max_tokens: 96,
        stream: false,
        messages: [
          {
            role: 'system',
            content:
              `你是记忆检索查询扩展器。针对用户问题输出最多 ${maxTerms} 个最可能出现在历史笔记里的同义词、技术别名或实体关键词。只输出 JSON：{"terms":["词1","词2"]}`,
          },
          { role: 'user', content: q },
        ],
      };

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaderOf(expandCfg.apiKeyEnv) },
      body: JSON.stringify(body),
      signal: timeoutSignal(timeoutMs),
    });
    const ms = Math.round(performance.now() - t0);
    if (!res || !res.ok) return { ok: false, reason: `http-${res?.status ?? 0}`, terms: [], ms };
    const json = await res.json();
    const raw = isCustomExpand
      ? (Array.isArray(json?.terms) ? JSON.stringify(json.terms) : JSON.stringify(json))
      : String(json?.choices?.[0]?.message?.content ?? '');
    const terms = parseExpandedTerms(raw, maxTerms);
    return { ok: true, terms, ms };
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const reason = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network-error';
    return { ok: false, reason, terms: [], ms };
  }
}

/**
 * B 路：标准化 Embeddings 客户端（兼容 OpenAI / llama-server --embedding / Ollama /v1/embeddings）。
 */
export async function embedTexts(texts, embCfg, opts = {}) {
  const t0 = performance.now();
  const list = Array.isArray(texts) ? texts.map((t) => String(t ?? '')) : [];
  const endpoint = trimSlash(embCfg?.endpoint);
  if (!list.length || !endpoint) {
    return { ok: false, skipped: true, reason: 'disabled', vectors: [], dim: 0, ms: 0 };
  }

  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const timeoutMs = Number(embCfg.timeoutMs) || 2500;
  const url = resolveEndpointUrl(endpoint, '/embeddings');

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaderOf(embCfg.apiKeyEnv) },
      body: JSON.stringify({
        model: embCfg.model || 'default',
        input: list,
      }),
      signal: timeoutSignal(timeoutMs),
    });
    const ms = Math.round(performance.now() - t0);
    if (!res || !res.ok) return { ok: false, reason: `http-${res?.status ?? 0}`, vectors: [], dim: 0, ms };
    const json = await res.json();
    const rows = Array.isArray(json?.data) ? json.data : null;
    if (!rows || rows.length !== list.length) {
      return { ok: false, reason: 'bad-embed-response', vectors: [], dim: 0, ms };
    }
    // 按 index 排序防乱序
    const sorted = rows.slice().sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const vectors = sorted.map((r) => normalizeVector(r.embedding));
    const dim = vectors[0]?.length || 0;
    if (!dim) return { ok: false, reason: 'empty-vector', vectors: [], dim: 0, ms };
    return { ok: true, vectors, dim, ms };
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const reason = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network-error';
    return { ok: false, reason, vectors: [], dim: 0, ms };
  }
}

/**
 * A2：标准化 Rerank 精排客户端（兼容 llama-server --reranking / vLLM / Jina / Cohere /v1/rerank）。
 * 返回与输入 `docs` 对齐的 [0, 1] 分数数组。
 */
export async function rerankDocs(query, docs, rerankCfg, opts = {}) {
  const t0 = performance.now();
  const q = String(query ?? '').trim();
  const list = Array.isArray(docs) ? docs.map((d) => String(d ?? '')) : [];
  const endpoint = trimSlash(rerankCfg?.endpoint);
  if (!q || !list.length || !rerankCfg?.enabled || !endpoint) {
    return { ok: false, skipped: true, reason: 'disabled', scores: [], ms: 0 };
  }

  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const timeoutMs = Number(rerankCfg.timeoutMs) || 400;
  const url = resolveEndpointUrl(endpoint, '/rerank');

  try {
    const res = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaderOf(rerankCfg.apiKeyEnv) },
      body: JSON.stringify({
        model: rerankCfg.model || 'default',
        query: q,
        documents: list,
        top_n: list.length,
      }),
      signal: timeoutSignal(timeoutMs),
    });
    const ms = Math.round(performance.now() - t0);
    if (!res || !res.ok) return { ok: false, reason: `http-${res?.status ?? 0}`, scores: [], ms };
    const json = await res.json();
    const results = Array.isArray(json?.results) ? json.results : Array.isArray(json?.data) ? json.data : null;
    if (!results) return { ok: false, reason: 'bad-rerank-response', scores: [], ms };

    const rawScores = new Array(list.length).fill(0);
    let maxVal = -Infinity;
    let minVal = Infinity;
    for (const r of results) {
      const idx = Number(r?.index);
      const sc = Number(r?.relevance_score ?? r?.score);
      if (Number.isInteger(idx) && idx >= 0 && idx < list.length && Number.isFinite(sc)) {
        rawScores[idx] = sc;
        if (sc > maxVal) maxVal = sc;
        if (sc < minVal) minVal = sc;
      }
    }
    // 兼容 logit 输出（如 llama-server 可能返回 [-10, +10]）：越出 [0,1] 时走 sigmoid 压进 (0,1)
    const scores = rawScores.map((s) => {
      if (minVal >= 0 && maxVal <= 1) return s;
      return 1 / (1 + Math.exp(-s));
    });
    return { ok: true, scores, ms };
  } catch (e) {
    const ms = Math.round(performance.now() - t0);
    const reason = e?.name === 'TimeoutError' || e?.name === 'AbortError' ? 'timeout' : 'network-error';
    return { ok: false, reason, scores: [], ms };
  }
}

/**
 * 体检三路标准化接口的连通性、延迟与响应格式（供 `mem enhancer check` 调用）。
 */
export async function checkEnhancer(cfg, opts = {}) {
  const embCfg = cfg?.embedding || {};
  const enhCfg = cfg?.enhancer || {};

  const [expandRes, embedRes, rerankRes] = await Promise.all([
    enhCfg.expand?.endpoint
      ? expandQuery('画图太糊了怎么调参数', { ...enhCfg.expand, enabled: true }, opts)
      : Promise.resolve({ ok: false, skipped: true, reason: 'unconfigured', terms: [], ms: 0 }),
    embCfg.endpoint
      ? embedTexts(['memorycore 健康检查探针'], embCfg, opts)
      : Promise.resolve({ ok: false, skipped: true, reason: 'unconfigured', vectors: [], dim: 0, ms: 0 }),
    enhCfg.rerank?.endpoint
      ? rerankDocs('画图参数怎么调', ['ComfyUI denoise 调到 0.6', '今天中午吃了番茄炒蛋'], { ...enhCfg.rerank, enabled: true }, opts)
      : Promise.resolve({ ok: false, skipped: true, reason: 'unconfigured', scores: [], ms: 0 }),
  ]);

  return {
    enabled: Boolean(enhCfg.enabled),
    expand: {
      configured: Boolean(trimSlash(enhCfg.expand?.endpoint)),
      enabled: Boolean(enhCfg.enabled && enhCfg.expand?.enabled),
      ok: expandRes.ok,
      ms: expandRes.ms,
      terms: expandRes.terms,
      reason: expandRes.ok ? 'ok' : expandRes.reason,
    },
    embedding: {
      configured: Boolean(trimSlash(embCfg.endpoint)),
      enabled: Boolean(embCfg.mode !== 'lexical' && trimSlash(embCfg.endpoint)),
      ok: embedRes.ok,
      ms: embedRes.ms,
      dim: embedRes.dim,
      reason: embedRes.ok ? 'ok' : embedRes.reason,
    },
    rerank: {
      configured: Boolean(trimSlash(enhCfg.rerank?.endpoint)),
      enabled: Boolean(enhCfg.enabled && enhCfg.rerank?.enabled),
      ok: rerankRes.ok,
      ms: rerankRes.ms,
      scores: rerankRes.scores,
      reason: rerankRes.ok ? 'ok' : rerankRes.reason,
    },
  };
}
