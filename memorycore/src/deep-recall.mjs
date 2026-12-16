// memorycore/src/deep-recall.mjs —— 双速记忆引擎（P11：日常一级快直觉 × 工作/计划机械生命二级精确回忆）
//
// 设计哲学：
//   人类日常聊天靠直觉快回忆，不需要每句话都深挖；而机械生命在工作、制定计划、复盘核对时，
//   可以多花几百毫秒到一两秒换取「跨多跳 + 原文佐证 + 二次迭代追问」的精确回忆。
//
// 双速分流：
//   · Tier 1 (fast，chat 态默认)：轻量单跳检索，关闭桥接、不翻 raw/、不调追问模型 → 毫秒级、零噪音。
//   · Tier 2 (deep，work/计划态自动触发或显式 deep=true)：
//       Stage 2A（档 A 必带）：开启 1-hop 实体共现桥接（entity-bridge.mjs），顺着低频枢纽实体捞第 2 跳
//       Stage 2B（档 A 必带）：raw/ 原文层交叉补证（searchRaw），补回提炼层略掉的参数/原话（隔离角色自动跳过防串）
//       Stage 2C（档 B 满血，配了模型自动升档）：LLM 二次迭代追问——读完第 1 跳种子自动判断还缺哪条线索，
//               生成 1~2 个精确补缺子查询再检索第二轮；未配模型或超时自动无感退回档 A，永不抛错。

import { DEFAULT_DEEP_RECALL } from './config.mjs';
import { extractEntities } from './entities.mjs';
import { searchRaw } from './raw.mjs';
import { retrieve } from './retrieve.mjs';
import { retrieveEnhanced } from './retrieve-enhanced.mjs';
import { clamp01 } from './score.mjs';
import { seqOf } from './store.mjs';

export { DEFAULT_DEEP_RECALL };

function clipChars(str, max) {
  const arr = [...String(str ?? '')];
  return arr.length <= max ? arr.join('') : `${arr.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/**
 * 健壮解析 LLM 返回的补缺子查询列表（兼容 JSON 数组 / 代码块 / 逐行输出，永不抛）。
 */
function parseFollowupQueries(text, max = 2) {
  const raw = String(text ?? '').trim();
  if (!raw) return [];
  const cap = Math.max(1, Math.min(4, Number(max) || 2));

  const tryParseArr = (s) => {
    try {
      const v = JSON.parse(s);
      if (Array.isArray(v)) return v;
      if (v && Array.isArray(v.queries)) return v.queries;
    } catch {
      /* ignore */
    }
    return null;
  };

  let arr = null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  if (fenced) arr = tryParseArr(fenced[1].trim());
  if (!arr) {
    const start = raw.indexOf('[');
    const end = raw.lastIndexOf(']');
    if (start >= 0 && end > start) arr = tryParseArr(raw.slice(start, end + 1));
  }
  if (!arr) {
    arr = raw
      .split(/\r?\n/)
      .map((l) => l.replace(/^[-*\d.)、\s]+/, '').replace(/^["'「]|["'」]$/g, '').trim())
      .filter((l) => l && !/^(?:NONE|空|无需|不需要|\[\])$/i.test(l));
  }

  const out = [];
  const seen = new Set();
  for (const x of arr || []) {
    const s = String(x ?? '').trim();
    if (!s || s.length < 2 || s.length > 100) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * 档 B 核心：读完第一跳命中的种子证据后，让轻量/主力模型生成 1~2 个精确补缺追问子查询。
 * 若现有证据已够答，要求输出 []；网络/超时/解析失败一律静默回退 []，绝不阻塞主流程。
 */
async function generateFollowupQueries(query, seedItems, llmCfg = {}, opts = {}) {
  const endpoint = String(llmCfg?.endpoint || '').trim();
  const model = String(llmCfg?.model || '').trim();
  if (!endpoint || !model) return { ok: false, reason: 'unconfigured', queries: [], ms: 0 };

  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  if (typeof fetchFn !== 'function') return { ok: false, reason: 'no-fetch', queries: [], ms: 0 };

  const base = endpoint.replace(/\/+$/, '');
  const chatUrl = /\/v1$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
  const timeoutMs = Math.max(400, Number(llmCfg.timeoutMs) || 3500);
  const maxFollowups = Math.max(1, Math.min(3, Number(llmCfg.maxFollowups) || 2));
  const apiKey =
    (typeof llmCfg.apiKey === 'string' && llmCfg.apiKey.trim()) ||
    (llmCfg.apiKeyEnv ? String(process.env[llmCfg.apiKeyEnv] || '').trim() : '');

  const seedBrief = (seedItems || [])
    .slice(0, 4)
    .map((it, i) => `${i + 1}. ${clipChars(it?.text || '', 150)}`)
    .join('\n');

  const prompt =
    `你在做二级精确记忆检索（补齐多跳缺失线索）。\n` +
    `用户问题：${clipChars(query, 180)}\n` +
    `第一轮已召回记忆：\n${seedBrief || '（暂无直接命中）'}\n\n` +
    `任务：判断现有记忆是否缺少回答问题所需的关键第2跳事实（例如提到了某个地名/项目名/人名/事件，但没说明其属性、位置、时间或结论）。\n` +
    `- 若需要继续查：只输出一个 JSON 字符串数组，含 1~${maxFollowups} 个最精准的短检索词（必须与用户问题和记忆正文使用相同语言，每条 2~4 个核心实词/实体名，不要写长问句）。\n` +
    `- 若现有记忆已经足够回答：只输出 []。\n` +
    `不要输出任何解释文字，只输出 JSON 数组：`;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const t0 = Date.now();
  try {
    const headers = { 'content-type': 'application/json' };
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    const res = await fetchFn(chatUrl, {
      method: 'POST',
      headers,
      signal: ctrl.signal,
      body: JSON.stringify({
        model,
        temperature: 0,
        max_tokens: Number(llmCfg.maxTokens) || 256,
        stream: false,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    const ms = Date.now() - t0;
    if (!res?.ok) return { ok: false, reason: `http-${res?.status || 0}`, queries: [], ms };
    const data = await res.json().catch(() => null);
    const content = data?.choices?.[0]?.message?.content || '';
    const queries = parseFollowupQueries(content, maxFollowups);
    return { ok: true, queries, ms };
  } catch (e) {
    return {
      ok: false,
      reason: e?.name === 'AbortError' ? 'timeout' : 'network-error',
      queries: [],
      ms: Date.now() - t0,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 将二级检索捞出的 raw/ 原文佐证渲染为简洁注入块。 */
export function renderRawEvidenceBlock(rawEvidence, maxChars = 360) {
  const list = Array.isArray(rawEvidence) ? rawEvidence : [];
  if (!list.length) return '';
  const lines = ['【深层原文佐证】'];
  let used = [...lines[0]].length;
  for (const h of list) {
    const head = h.ts ? `${String(h.ts).slice(0, 10)} ` : '';
    const role = h.role ? `${h.role}: ` : '';
    const body = clipChars(String(h.text || '').replace(/\s+/g, ' ').trim(), 130);
    const line = `- [${head}${role.trim()}] ${body}`;
    const len = [...line].length + 1;
    if (used + len > maxChars && lines.length > 1) break;
    lines.push(line);
    used += len;
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

function shouldUseEnhancedBackend(cfg) {
  const enh = cfg?.enhancer || {};
  const emb = cfg?.embedding || {};
  const useExpand = Boolean(enh.enabled && enh.expand?.enabled && enh.expand?.endpoint);
  const useEmbed = Boolean(cfg?.retrieve?.mode !== 'lexical' && emb.mode !== 'lexical' && emb.endpoint);
  const useRerank = Boolean(enh.enabled && enh.rerank?.enabled && enh.rerank?.endpoint);
  return useExpand || useEmbed || useRerank;
}

/**
 * 双速记忆检索主入口：
 *   - chat 态默认走 `tier: 'fast'`（一级快直觉，毫秒级、零多跳噪音）
 *   - work / 计划态或 `opts.deep === true` 自动走 `tier: 'deep'`（二级机械生命精确回忆：
 *     1-hop 实体桥接 + raw/ 原文交叉补证 + 可选 LLM 二次迭代补缺追问）
 */
export async function deepRecall(root, items, query, cfg, opts = {}) {
  const t0 = Date.now();
  const q = String(query ?? '').trim();
  const turnMode = opts.turnMode === 'work' ? 'work' : 'chat';
  const deepCfg = {
    ...DEFAULT_DEEP_RECALL,
    ...(cfg?.retrieve?.deepRecall || {}),
    llmFollowup: {
      ...DEFAULT_DEEP_RECALL.llmFollowup,
      ...(cfg?.retrieve?.deepRecall?.llmFollowup || {}),
      ...(opts.llmFollowup || {}),
    },
  };

  const wantDeep =
    opts.deep === false
      ? false
      : opts.deep === true || (deepCfg.enabled !== false && deepCfg.autoOnWork !== false && turnMode === 'work');

  const topK = opts.topK ?? opts.k ?? cfg?.retrieve?.topK ?? 8;
  const useEnh = shouldUseEnhancedBackend(cfg);

  const runSinglePass = async (passQuery, passOpts = {}) => {
    if (useEnh) {
      return retrieveEnhanced(root, items, passQuery, cfg, {
        ...opts,
        ...passOpts,
        topK: passOpts.topK ?? topK,
      });
    }
    return retrieve(items, passQuery, cfg, {
      ...opts,
      ...passOpts,
      k: passOpts.topK ?? topK,
    });
  };

  // ── Tier 1：一级快直觉（chat 日常态）──
  if (!q || !wantDeep) {
    const r = await runSinglePass(q, { entityBridge: false });
    return {
      ...r,
      tier: 'fast',
      rawEvidence: [],
      rawEvidenceBlock: '',
      deepTrace: {
        tier: 'fast',
        turnMode,
        totalMs: Date.now() - t0,
        entityBridge: { status: 'skipped-fast' },
        rawBackfill: { status: 'skipped-fast', hits: 0 },
        llmFollowup: { status: 'skipped-fast', queries: [], added: 0 },
      },
    };
  }

  // ── Tier 2：机械生命二级精确回忆（work / 计划 / deep=true）──
  const t1 = Date.now();
  const stage1 = await runSinglePass(q, {
    entityBridge: deepCfg.entityBridge !== false,
    topK: Math.max(topK, 6),
  });
  const stage1Ms = Date.now() - t1;
  const mergedMap = new Map();
  const baseItems = Array.isArray(stage1.items) ? stage1.items : [];
  for (const it of baseItems) {
    const s = seqOf(it?.id) || it?.seq;
    if (s) mergedMap.set(s, { ...it });
  }

  // ── Stage 2C（档 B 满血）：可选 LLM 二次迭代补缺追问 ──
  const followupTrace = { status: 'skipped', queries: [], added: 0, ms: 0 };
  if (deepCfg.llmFollowup?.enabled && deepCfg.llmFollowup?.endpoint && deepCfg.llmFollowup?.model) {
    const fq = await generateFollowupQueries(q, baseItems, deepCfg.llmFollowup, { fetchFn: opts.fetchFn });
    followupTrace.ms = fq.ms;
    if (fq.ok) {
      followupTrace.status = fq.queries.length ? 'ok' : 'sufficient';
      followupTrace.queries = fq.queries;
      // 保护首轮 Top-2，让补缺第 2 跳能以不低于第 3 名的水位公平竞争进入 Top-K（避免被高分 RRF 永久压在榜外）
      const baseTopScore = baseItems[0]?.score ?? 0.6;
      const slot3Score = baseItems[Math.min(2, baseItems.length - 1)]?.score ?? baseTopScore * 0.82;
      for (const subQ of fq.queries) {
        const subRes = await runSinglePass(subQ, { entityBridge: false, topK: 4, autoSyncVectors: false });
        for (const cand of subRes.items || []) {
          const s = seqOf(cand?.id) || cand?.seq;
          if (!s) continue;
          const boosted = clamp01(Math.min(baseTopScore * 0.96, Math.max(cand.score || 0.35, slot3Score + 0.01)));
          const prev = mergedMap.get(s);
          if (!prev) {
            mergedMap.set(s, { ...cand, score: boosted, followupVia: subQ });
            followupTrace.added += 1;
          } else if (boosted > (prev.score ?? 0) && !baseItems.slice(0, 2).some((x) => (seqOf(x.id) || x.seq) === s)) {
            mergedMap.set(s, { ...prev, score: boosted, followupVia: subQ });
          }
        }
      }
    } else {
      followupTrace.status = fq.reason || 'fallback';
    }
  }

  // 合并排序（严格保护首轮 Top-2 直接命中，第 3..K 位按分融合桥接与二次追问证据）
  const locked = baseItems.slice(0, Math.min(2, baseItems.length));
  const lockedSeqs = new Set(locked.map((x) => seqOf(x.id) || x.seq));
  const rest = [...mergedMap.values()]
    .filter((x) => !lockedSeqs.has(seqOf(x.id) || x.seq))
    .sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const finalItems = [...locked, ...rest].slice(0, topK);

  // ── Stage 2B（档 A 必带）：raw/ 原文层交叉补证（支持单角色 personas/<id>/raw/ 隔离通道）──
  const rawTrace = { status: 'skipped', hits: 0, query: '' };
  let rawEvidence = [];
  if (deepCfg.rawBackfill !== false && opts.allowRaw !== false && root) {
    try {
      // 结合原查询 + 第一跳新发现的关键实体（最多补 2 个）反查 raw/ 原文
      const qEnts = new Set(extractEntities(q, []));
      const extraEnts = [];
      for (const it of finalItems.slice(0, 3)) {
        for (const e of extractEntities(it.text, it.tags)) {
          if (!qEnts.has(e) && !extraEnts.includes(e) && e.length >= 2) {
            extraEnts.push(e);
            if (extraEnts.length >= 2) break;
          }
        }
        if (extraEnts.length >= 2) break;
      }
      const rawQuery = extraEnts.length ? `${q} ${extraEnts.join(' ')}` : q;
      rawTrace.query = rawQuery;
      const rawRes = searchRaw(root, rawQuery, {
        limit: Math.max(1, Number(deepCfg.maxRawHits) || 2),
        ...(opts.personaId ? { personaId: opts.personaId } : {}),
        ...(opts.includeSharedRaw === true ? { includeShared: true } : {}),
      });
      const hits = Array.isArray(rawRes?.hits) ? rawRes.hits : [];
      // 剔除与已命中事实正文完全包含重合的重复片段
      const existingJoined = finalItems.map((it) => String(it.text || '')).join('\n');
      rawEvidence = hits
        .filter((h) => {
          const t = String(h?.text || '').trim();
          return t.length >= 6 && !existingJoined.includes(t.slice(0, Math.min(24, t.length)));
        })
        .slice(0, Math.max(1, Number(deepCfg.maxRawHits) || 2));
      rawTrace.status = rawEvidence.length ? 'ok' : 'empty';
      rawTrace.hits = rawEvidence.length;
    } catch {
      rawTrace.status = 'error';
    }
  }

  const rawEvidenceBlock = renderRawEvidenceBlock(rawEvidence, deepCfg.maxRawChars);
  const bridgedCount = finalItems.filter((x) => x.bridged).length;
  const confidence =
    stage1.confidence === 'low' && (finalItems.length > 0 || rawEvidence.length > 0)
      ? 'medium'
      : stage1.confidence;

  return {
    ...stage1,
    tier: 'deep',
    items: finalItems,
    confidence,
    rawEvidence,
    rawEvidenceBlock,
    deepTrace: {
      tier: 'deep',
      turnMode,
      stage1Ms,
      totalMs: Date.now() - t0,
      entityBridge: { status: deepCfg.entityBridge !== false ? 'ok' : 'off', bridged: bridgedCount },
      rawBackfill: rawTrace,
      llmFollowup: followupTrace,
    },
  };
}
