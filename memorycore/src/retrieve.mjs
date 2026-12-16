// memorycore/src/retrieve.mjs —— 检索主流程 + 三个纯函数零件
// 规格：记忆核设计 v3.3 §4.3.3（索引）、§4.4（recency）、§4.5（阈值与置信度）
//
// 这一层把「索引 — 打分 — 阈值 — 置信度」串起来。它仍然不读文件：
// 调用方把 loadLibrary(root).items 传进来，把合并后的 cfg 传进来。
//
// 一个容易搞错的地方（规格 §4.5 写死过一遍，这里再钉一次）：
//   **confidenceOf 收到的是「本轮参与打分的全部条目」的分数，不是过阈值之后的。**
//   传错了不会报错：尾均值被抬到 minScore 附近，gap 恒小于 noiseMargin，
//   于是几乎所有查询都掉 low，三档退化成「永远返回空」。
//   绝对下限只决定「哪些能进注入」，不决定「基线怎么算」。

import { buildIndex, matchedTokenCount, scoreFromIndex } from './index.mjs';
import { SCOPES, scopeOf, seqOf } from './store.mjs';
import { extractHardTokens, hardHits, hasHardHit, tokenSet } from './text.mjs';
import { bestFactor } from './salience.mjs';
import { DEFAULT_COOCCUR_BOOST, cooccurrence, queryPieces, weightedPieces } from './cooccur.mjs';
import { buildEntityIndex, expandByEntityBridge } from './entity-bridge.mjs';
import { DEFAULT_SCOPE_BOOST, clamp01, confidenceOf, detectTemporalIntent, minScoreFor, scoreItem } from './score.mjs';
import { parseIso } from './time.mjs';
import { bm25Options } from './config.mjs';
import { idf } from './bm25.mjs';

/**
 * 查询的「主题词」：查询里 df>0 且 IDF 最高的那个 token。
 *
 * 为什么需要它（M1c 拿 789 条真实记忆跑出来的）：BM25 对「通用词命中」和「主题词命中」
 * 一视同仁。问「今天天气怎么样」，库里根本没有天气，但 `样` 这类词能凑出 0.803 分，
 * 加上「第一名够高、第二名差得远」就判成 `high` —— 于是返回 5 条与天气无关的记忆。
 * **BM25 不知道"主题词一个都没命中"**，这是它的固有盲点，只能在外面补一条。
 *
 * df=0 的 token 不算：2-gram 会自己造垃圾（`始刷`），拿它当主题词会误杀正常查询。
 */
export function themeTokenOf(index, qTokens) {
  let best = null;
  let bestIdf = -1;
  for (const t of qTokens) {
    // 单字是「CJK 段只剩一个字」的退化产物（我/你/样/用），它不可能是主题词 ——
    // 让它当主题词的话，「今天天气怎么样」会靠一个 `样` 通过闸门（实测踩过）。
    if (t.length < 2) continue;
    // 纯数字/带小数点的数字不当主题词：`denoise 0.8 那次出了什么问题` 里 `0.8` 的 df 很小
    // ⇒ IDF 很高，一当主题词就把真正讲 denoise 的条目全筛掉，只留下所有提到 0.8 的价格记录。
    // 数字是修饰，不是主题。
    if (/^[\d.]+$/.test(t)) continue;
    const df = index.df?.get(t) ?? 0;
    if (df === 0) continue;
    const w = idf(index.N, df);
    if (w > bestIdf) {
      bestIdf = w;
      best = t;
    }
  }
  return best;
}

/**
 * 主题候选**集**（不止一个）。取 IDF 最高的前 `k` 个，命中任一即可。
 *
 * 为什么不能只取一个：「尾巴是怎么去掉的」里 `掉的`（df=4）的 IDF 比 `尾巴`（df=11）还高，
 * 单选就把唯一正确答案（含「尾巴」）筛掉了。2-gram 横跨词边界会造出 `掉的` 这种
 * 「稀有但没主题」的词，IDF 高不等于主题 —— 多取几个来抵消这个偏差。
 */
export function themeTokensOf(index, qTokens, k = 3) {
  const scored = [];
  for (const t of qTokens) {
    if (t.length < 2) continue;
    if (/^[\d.]+$/.test(t)) continue;
    // 含虚词的 2-gram 不当主题词。跨词边界拼出来的东西几乎都带一个虚字，
    // 而它们恰好因为 df 极低而 IDF 极高 —— 「哪天给你加的表情包」的主题词
    // 一度被选成 `给你`/`的表`/`加的`，真正的 `表情`/`情包`（df 25/5）反而被挤掉，
    // 于是候选全落在别的条目上。虚字参与的 2-gram 基本不可能是主题。
    if (/[的了是在给把被就都也还又很这那个们吗呢吧啊]/.test(t)) continue;
    const df = index.df?.get(t) ?? 0;
    if (df === 0) continue;
    scored.push({ t, w: idf(index.N, df) });
  }
  scored.sort((a, b) => b.w - a.w);
  return scored.slice(0, k).map((x) => x.t);
}

/** 主题证据的份量下限。**当前设 0 = 这条规则不启用**，原因是一份实测数据：
 *
 *    · 负例「我的身份证号是多少」的主题词是 `身份`，**df=1**
 *    · 正例「画图用哪个？」  的主题词是 `画图`，**df=1**
 *
 *  同一个 df 值，一个该空一个该给 —— 罕见 ≠ 不相关，df 在这条线上没有区分度。
 *  （试过设 2：负例 9/9 全对，但正例从 12 掉到 8，`画图用哪个？`「悬着没做」全被误杀。）
 *
 *  保留这个常量是为了把「哪天样本多了再试」这件事留个接口，而不是留一段死代码：
 *  真要重新标，先去 `WorkArea/df-probe.mjs` 看正负例的 df 分布，别凭感觉挑一个数。 */
export const THEME_DF_FLOOR = 0;

/** 某个 token 的活条目 seq 集合（posting 是扁平对，必须按步长 2 走） */
function aliveSeqsOf(index, token) {
  const arr = index.postings?.get(token);
  const out = new Set();
  if (!arr) return out;
  for (let i = 0; i < arr.length; i += 2) if (!index.dead?.has(arr[i])) out.add(arr[i]);
  return out;
}

/**
 * 查询里的硬标识，哪些是**库里真没有**的。
 *
 * 这里必须查索引，不能看整词命中：整词匹配是大小写敏感的（技术词大小写有意义），
 * 于是查询写 `DENOISE`／`BM25`／`Python3`、库里存的是小写，整词一个都不中。
 * 拿那个结论去判「这个标识库里没有」就会把正常查询整死（实测误杀 4 条合成用例）。
 * 真正要问的是「这个**词**在库里有吗」，那就小写化去查 df；路径这类会被拆碎的，
 * 拆开之后任一段在库里就算有。
 */
export function missingHardTokens(index, hardTokens, items = []) {
  const out = [];
  for (const t of hardTokens) {
    const low = t.toLowerCase();
    if ((index.df?.get(low) ?? 0) > 0) continue;

    // 索引里查不到，不代表库里没有：BV 号、URL 这类在文档里是整词，但分词之后
    // 可能和整条 URL 粘成一个 token（`https://b23.tv/bv1xx411c7md`），于是
    // `bv1xx411c7md` 的 df=0 —— 只看 df 会把「库里明明有」判成「没有」（R3 就是这么红的）。
    // 这里补一次大小写不敏感的整词检查，只扫文本，不走分词。
    if (items.some((it) => String(it?.text ?? '').toLowerCase().includes(low))) continue;

    // 拆段再看的两种情况：
    //   · 路径/带分隔符的（/tmp/a.py）
    //   · **字母开头、后面跟数字**的粘连写法（denoise0.6、qwen3.5、SDXL2）——
    //     库里存的是 `denoise 0.6`，而分词早就把分量 `denoise` 单独索引了，所以它算"有"。
    // 不拆：数字开头的（4SAPI）。它是"版本号+名字"，拆出来的 `sapi` 在别处出现过（df=3），
    // 一拆就把「库里根本没有 4SAPI」判成「有」—— 实测踩过。
    const splittable = /[\\/:]/.test(t) || /^[A-Za-z][A-Za-z0-9_]*[\d.]/.test(t);
    if (splittable) {
      const parts = [...tokenSet(t)];
      if (parts.some((p) => (index.df?.get(p) ?? 0) > 0)) continue;
    }
    out.push(t);
  }
  return out;
}

const HAS_CJK_RE = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

/**
 * 乙闸门（单源真源，retrieve 与 explain 共用）：检查查询中库里不存在的英文实词。
 *
 * · 中文 / 中英混排查询（含 CJK）：保持严格单词即拦（「bytecat 的接口地址」里 bytecat 缺席 ⇒ 必是陌生专词）。
 * · 纯英文自然句（不含 CJK）：自然英语常有词形变化或同义词（paint vs painted），单缺一个词就判死会误杀大量正常问句；
 *   改为未知实词占比保护——只有当全部英文实词都缺席、或未知实词占比 > 0.6 时才拦截。
 *
 * @param {object} index
 * @param {string} query
 * @returns {string[]} 触发拦截的缺失词列表；空数组表示放行
 */
export function missingEnglishTerms(index, query) {
  const q = typeof query === 'string' ? query : '';
  const hasCjk = HAS_CJK_RE.test(q);
  const substantive = [];
  const missing = [];
  for (const t of tokenSet(q)) {
    if (!/^[a-z][a-z0-9_.:-]*$/.test(t) || t.length < 4) continue;
    substantive.push(t);
    if ((index.df?.get(t) ?? 0) > 0) continue;
    const parts = [...tokenSet(t)];
    if (parts.some((p) => p !== t && (index.df?.get(p) ?? 0) > 0)) continue;
    missing.push(t);
    if (hasCjk) return missing;
  }
  if (!missing.length || !substantive.length) return [];
  return (missing.length / substantive.length) > 0.6 ? missing : [];
}

/** dead 条目永不出现在结果（失效不等于删除，原文仍在 raw/） */
export function filterAlive(items) {
  return items.filter((it) => !it.dead);
}

// ──────────────────────── 作用域（scope）────────────────────────

/**
 * 把 --scope 的原始输入解析成过滤器：`null` = 不过滤（all），否则是三个合法值之一。
 *
 * 为什么非法值**默认抛**而不是当 all：`--scope users` 拼错了，静默当 all 的话，
 * 用户会以为过滤生效了，然后在"明明只该有 user 的结果"里看到 workspace 的条目 ——
 * 与 config.mjs 开头那条纪律（拼错就报错）同一个道理。
 * （`strict:false` 留给内部调用：CLI 已经校验过一次，不再重复炸。）
 */
export function parseScopeFilter(raw, { strict = true } = {}) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim().toLowerCase();
  if (s === 'all') return null;
  if (SCOPES.includes(s)) return s;
  if (!strict) return null;
  throw new Error(`scope 只能是 ${SCOPES.join(' / ')} / all，收到：${raw}`);
}

/**
 * 一条记忆的 scope 权重。**只用于排序，不进分数** ——
 * 理由见 score.mjs 的 DEFAULT_SCOPE_BOOST 注释（加进分数就不是"同分裁决"了）。
 */
export function scopeBoostOf(item, boosts = DEFAULT_SCOPE_BOOST) {
  const v = boosts?.[scopeOf(item)];
  return Number.isFinite(v) ? v : 0;
}

/** 只留下分数达到下限的候选 */
export function aboveThreshold(items, minScore) {
  return items.filter((it) => it.score >= minScore);
}

/**
 * 按分数降序（稳定排序；同分保持输入顺序，便于测试断言）。
 *
 * `boostOf` 是 2026-11-29 加的**可选**第二排序键（scope 权重）：排序按
 * `score + boost`，但 `score` 本身一个字节都不改。
 * 为什么不禁直接把 boost 加进 score：
 *   · 加进去之后 aboveThreshold 会连它一起算，等于"user 记忆的门槛更低"；
 *   · 更糟的是 explain 的分项算术从此对不上（各项之和 ≠ 总分），
 *     而那是 E1 那条测试在守的东西 —— 一个算错的分解比没有分解更糟。
 */
export function rankDesc(items, boostOf = null) {
  return items
    .map((it, i) => ({ it, i, k: it.score + (boostOf ? boostOf(it) : 0) }))
    .sort((a, b) => (b.k - a.k) || (a.i - b.i))
    .map(({ it }) => it);
}

/** 硬标识命中要看的文本：正文 + tags（tags 里的路径/BV 号同样算证据） */
function haystackOf(it) {
  const tags = Array.isArray(it?.tags) ? it.tags.join(' ') : typeof it?.tags === 'string' ? it.tags : '';
  return `${it?.text ?? ''} ${tags}`.trim();
}

const EN_MONTH_MAP = Object.freeze({
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
});

/**
 * 从查询中提取显式年月锚点（如 "January 2023"、"2023-01"、"2023年1月" 或单独 "2023"）。
 * 无显式年份时返回 null，确保对常规查询 100% 零影响。
 * @param {string} query
 * @returns {{ year: number, month: number | null } | null}
 */
export function extractExplicitYearMonth(query) {
  const q = String(query ?? '');
  if (!q) return null;
  // 1) "January 2023" / "Jan 2023" / "2023 January"
  const en1 = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s*,?\s*((?:19|20)\d{2})\b/i.exec(q);
  if (en1) return { year: Number(en1[2]), month: EN_MONTH_MAP[en1[1].toLowerCase()] ?? null };
  // 2) "2023-01" / "2023/1" / "2023年1月"
  const zhOrIso = /\b((?:19|20)\d{2})\s*(?:[-/年])\s*(1[0-2]|0?[1-9])(?:\s*月)?\b/.exec(q);
  if (zhOrIso) return { year: Number(zhOrIso[1]), month: Number(zhOrIso[2]) };
  // 3) 仅显式 4 位年份（如 "in 2023"、"2020年"）
  const yr = /(?<!\d)((?:19|20)\d{2})(?!\d)/.exec(q);
  if (yr) return { year: Number(yr[1]), month: null };
  return null;
}

/**
 * 当查询包含显式年月且候选条目创建日期（或文本中的日期锚点）精确命中时，给予温和可解释加权。
 * @param {{ year: number, month: number | null } | null} anchor
 * @param {Record<string, any>} item
 * @returns {number}
 */
function explicitDateAnchorBoost(anchor, item) {
  if (!anchor) return 0;
  const created = parseIso(item?.created);
  if (created) {
    const cy = created.getFullYear();
    const cm = created.getMonth() + 1;
    if (cy === anchor.year) {
      if (anchor.month != null && cm === anchor.month) return 0.16;
      if (anchor.month == null) return 0.07;
      return 0.04;
    }
  }
  const text = String(item?.text ?? '');
  if (text.includes(String(anchor.year))) return 0.06;
  return 0;
}

/**
 * 检索。
 * @param {Array<object>} items  loadLibrary(root).items（**含 dead**，索引需要它们算 posting）
 * @param {string} query
 * @param {object} cfg  合并后的配置（retrieve 段）
 * @param {{now?:number,k?:number,mode?:'full'|'lexical',hardTokens?:Set<string>}} [opts]
 * @returns {{mode:string, confidence:'high'|'medium'|'low', items:object[], candidateCount:number, scores:number[]}}
 */
export function retrieve(items, query, cfg = {}, opts = {}) {
  const now = opts.now ?? Date.now();
  const mode = opts.mode ?? 'lexical'; // M1b 没有向量通道，full 模式等 M3
  const rcfg = cfg.retrieve ?? cfg ?? {};
  const minScore = minScoreFor(mode, rcfg);
  const topK = opts.k ?? rcfg.topK ?? 8;

  // 索引可以由调用方给（读路径：快照 + 尾部重放，见 lexicon.loadIndex）；
  // 不给就现建 —— 纯函数测试不该被迫先落一份盘。
  const index = opts.index ?? buildIndex(items, bm25Options(cfg));
  const raw = scoreFromIndex(index, query);

  const bySeq = new Map();
  // scope 过滤在**进候选之前**做：过滤掉的不该参与置信度计算（否则
  // 「--scope user 只在两条里挑」会被另外八十条 global 的分数压成 low）。
  const scopeWant = opts.scope === undefined ? null : parseScopeFilter(opts.scope, { strict: opts.scopeStrict ?? true });
  for (const it of items ?? []) {
    const s = seqOf(it?.id);
    if (!s || it.dead) continue;
    if (scopeWant && scopeOf(it) !== scopeWant) continue;
    bySeq.set(s, it);
  }

  const hardTokens = opts.hardTokens ?? extractHardTokens(query);
  // 查询片段：近邻共现用（见 cooccur.mjs）。
  // 2026-11-28：改成**带词性权重**的片段（多级权重，主人定：实词>虚词、名词最高）。
  // 分词器未预热时 weightedPieces 会拿到空 tagged，全部按 1.0 —— 退化但不报错，
  // 这样 CLI 直接调用 retrieve 也不会因为没 warmUp 就崩。
  const pieces = queryPieces(query); // 2026-11-28: 词性权重随共现一起下线（共现 cooccurBoost=0），退回纯片段
  const seqs = new Set(raw.keys());

  // 硬标识命中但分词后没匹配上的（路径、BV 号常被切碎），也算候选 ——
  // 否则「整词命中 +0.30」这条规则在没人命中 BM25 时等于不存在。
  if (hardTokens.size > 0) {
    for (const [s, it] of bySeq) {
      if (seqs.has(s)) continue;
      if (hasHardHit(haystackOf(it), hardTokens)) seqs.add(s);
    }
  }

  const cands = [];
  const temporalIntent = detectTemporalIntent(query);
  const explicitDateAnchor = extractExplicitYearMonth(query);
  for (const s of seqs) {
    const it = bySeq.get(s);
    if (!it) continue;
    const bm25 = raw.get(s) ?? 0;
    // 硬标识命中不再是一个布尔 —— 改成「命中了哪些」，再按通用度折算加成。
    // 为什么要这一步：`2000`（每月免费额度）和 `BV1k7nm6ze12`（视频号）在 isHardToken 眼里
    // 都是硬标识，但前者在库里 df=8、区分不了任何事。加成一刀切 +0.30，
    // 就会出现「问 workbuddy 额度，召回一堆讲 2000 音色的无关记忆」。
    // 通用度折扣见 salience.mjs（主人的判据：越通用越压，形状参考艾宾浩斯指数衰减）。
    const hits = hardTokens.size > 0 ? hardHits(haystackOf(it), hardTokens) : [];
    const hardHit = hits.length > 0;
    const salienceFactor = hardHit
      ? bestFactor(hits, (t) => index.df.get(t) ?? 0, index.N, {
        halfLife: rcfg.hardTokenHalfLife,
      })
      : 0;
    // ---- 近邻共现（2026-11-28 主人定）----
    // 「不能只依赖某一个词，要根据词与词之间的联系增强精确度；有些词联系到一起时
    //   使用场景相对固定」。BM25 逐词独立加分、不管词挨不挨着，这一层补的就是距离。
    // 实测：「workbuddy 每月 2000 免费」这条 0.485，而「2000 音色」0.000、「4475 字瘦到 2000」0.118。
    const co = cooccurrence(haystackOf(it), pieces, { halfLife: rcfg.cooccurHalfLife });
    const coBoost = co.score * (rcfg.cooccurBoost ?? DEFAULT_COOCCUR_BOOST);
    // v1.8 显式显著性微调（机制在内核，策略归外部器官/人工标注）：
    // salience ∈ [-2, +2]，每档 ±0.06（上限 ±0.12），未标或为 0 时零影响。
    const salienceVal = typeof it.salience === 'number' && Number.isFinite(it.salience)
      ? Math.max(-2, Math.min(2, it.salience))
      : 0;
    const salienceBoost = salienceVal * 0.06;
    const dateAnchorBoost = explicitDateAnchorBoost(explicitDateAnchor, it);
    const score = clamp01(scoreItem(
      { cosine: 0, bm25, createdAt: parseIso(it.created) ?? now, weight: it.weight, kind: it.kind, stability: it.stability },
      mode,
      now,
      hardHit,
      {
        saturation: rcfg.bm25Saturation,
        hardTokenBoost: rcfg.hardTokenBoost,
        hardTokenScale: salienceFactor, // 见 score.mjs：加成的实际大小
        defaultWeight: rcfg.defaultWeight,
        halfLifeDays: rcfg.halfLifeDays,
        temporalIntent,
      },
    ) + coBoost + salienceBoost + dateAnchorBoost);
    cands.push({ ...it, seq: s, bm25, hardHit, hits, salienceFactor, cooccur: co.score, coBoost, salienceBoost, dateAnchorBoost, score });
  }

  // ---- 主题证据闸门 ----
  // 两件事，一起做：
  //   甲、查询里有精确标识（4SAPI / qwen3.5 / /tmp/x.py）而一条候选都没命中它 ⇒ low。
  //      问「4SAPI 为什么调不通」，库里 4SAPI 一条没有，却因为「调不通」能凑分而返回
  //      5 条别的「不通」还判 high —— 用户会以为系统在回答他的问题。
  //   乙、候选必须命中「主题词」，否则出局。**只判 low 不够**：BM25 天然奖励稀有词，
  //      所以「denoise 0.8」里那个稀有的 `0.8` 会把一堆价格记录抬到 1.000，把真正讲
  //      denoise 的压到第 5。主题词是 denoise，光"至少一条命中"拦不住——得把没命中的筛掉。
  //      严格筛完不足 2 条就退回宽松（「那个一直崩的」这类模糊查询本来就没有精确命中）。
  let cands2 = cands;
  let blocked = false; // 被闸门判死的，最后一律 low
  if (cands.length) {
    // 甲、查询里有精确标识、而库里根本没有这个词 ⇒ 这次检索不可能是对的。
    // 问「4SAPI 为什么调不通」，库里 4SAPI 一条没有，却因为「调不通」能凑分而返回
    // 5 条别的「不通」还判 high —— 用户会以为系统在回答他的问题。
    // 判定用 missingHardTokens（查索引），不用整词命中（大小写敏感，会误杀）。
    //
    // 2026-11-29（scope）：传的是**过滤后的候选**（`bySeq` 的值）而不是全库 items。
    // 理由：这个查询是「库里到底有没有这个词」，而加了 --scope 之后"库"已经缩小成
    // "作用域内那些条目" —— 拿全库判会说"有"（别的 scope 里有），
    // 然后放行一组作用域内一条都不含这个词的结果。
    // ⚠ 只修好了一半，得说清楚：missingHardTokens 里**第一道判据看的是 index.df**，
    //   而 df 是全库统计（索引不按 scope 分片）。所以「这个词只在别的 scope 出现过」时，
    //   第一道判据仍然会放过它，只有后面两道（整词扫文本 / 折段查 df）用上了过滤。
    //   要做到彻底，得为每个 scope 现算一份 df —— 那是给一次过滤查询加一次全库扫描，
    //   换来的差别只在「罕见硬标识恰好只存在于别的 scope」这一种情况。留下不做，
    //   但把它写在这里，免得下一个人以为已经彻底了。
    // ⚠ 没有 scope 过滤时**仍然传原来的 items**（含 dead）：dead 条目的正文也算"库里出现过"，
    //   这条宽松是有意的（dead ≠ 删除），换成过滤后的活条目会让这类查询变严 —— 那不是这次要改的东西。
    const scopeItems = scopeWant ? [...bySeq.values()] : items;
    if (hardTokens.size > 0) {
      let missing = missingHardTokens(index, hardTokens, scopeItems);
      // 若查询中的 4 位年份硬标识已命中候选条目的 created 元数据年份，则视为已命中而非缺失硬标识
      if (missing.length && explicitDateAnchor) {
        const yearStr = String(explicitDateAnchor.year);
        if (missing.includes(yearStr) && cands.some((c) => parseIso(c.created)?.getFullYear() === explicitDateAnchor.year)) {
          missing = missing.filter((t) => t !== yearStr);
        }
      }
      if (missing.length) blocked = true;
    }

    // 乙、**长的英文词库里有没**（单源规则见 missingEnglishTerms：中英混排严格单词拦，纯英文按未知实词占比保护）。
    if (!blocked && missingEnglishTerms(index, query).length) {
      blocked = true;
    }

    const themes = blocked ? [] : themeTokensOf(index, tokenSet(query));
    if (!blocked) {
      const hardOk = cands.some((c) => c.hardHit);
      if (!themes.length) {
        if (!hardOk) blocked = true;
      } else {
        // 甲、**主题证据的份量**（默认关闭，THEME_DF_FLOOR=0；为什么关见常量注释）。
        const maxDf = Math.max(...themes.map((t) => index.df?.get(t) ?? 0));
        if (THEME_DF_FLOOR > 0 && maxDf <= THEME_DF_FLOOR) blocked = true;

        const hit = new Set();
        for (const t of themes) for (const s of aliveSeqsOf(index, t)) hit.add(s);
        const strict = cands.filter((c) => c.hardHit || hit.has(c.seq));
        if (!strict.length) {
          if (!hardOk) blocked = true;
        } else if (strict.length >= 2) {
          cands2 = strict;
        }
      }
    }
  }

  // 置信度拿的是「参与打分的全部候选」的分数（见文件头）
  const scores = cands2.map((c) => c.score);
  // 覆盖面口径（2026-12-11）：**分数最高的那条**命中了几个不同的原查询词。
  // 只给首名算 —— 置信度说的是「我要不要信排第一的那条」，不是全体的平均。
  // 硬标识命中（路径/BV 号被分词切碎）也算一个词：它确实是查询里的一个词，
  // 只是 BM25 数不到，否则「准 BV 号」这种查询永远够不到 highCoverageMin。
  let top1 = cands2[0];
  for (const c of cands2) if (c.score > top1.score) top1 = c;
  const coverage = top1
    ? Math.max(matchedTokenCount(index, query, top1.seq), top1.hardHit ? 1 : 0)
    : 0;
  let confidence2 = confidenceOf(scores, {
    minScore,
    coverage,
    highCoverageMin: rcfg.highCoverageMin,
    noiseMargin: rcfg.noiseMargin,
    strongScore: rcfg.strongScore,
    minCandidatesForNoise: rcfg.minCandidatesForNoise,
  });
  if (blocked) confidence2 = 'low';

  const rankedBase =
    confidence2 === 'low' ? [] : rankDesc(aboveThreshold(cands2, minScore), scopeRanker(rcfg));

  // ---- P10：1-hop 实体共现桥接（专治多跳，克制补位不挤掉首轮强命中）----
  const bridgeCfg =
    typeof opts.entityBridge === 'object' && opts.entityBridge
      ? { ...(rcfg.entityBridge ?? {}), ...opts.entityBridge }
      : { ...(rcfg.entityBridge ?? {}), ...(typeof opts.entityBridge === 'boolean' ? { enabled: opts.entityBridge } : {}) };

  let picked = rankedBase.slice(0, topK);
  if (bridgeCfg.enabled && confidence2 !== 'low' && rankedBase.length > 0 && topK >= 3) {
    const entityIndex = opts.entityIndex ?? buildEntityIndex([...bySeq.values()], bridgeCfg);
    const bridged = expandByEntityBridge(rankedBase, bySeq, entityIndex, query, bridgeCfg);
    if (bridged.length > 0) {
      const keepTop = Math.min(3, rankedBase.length);
      const locked = rankedBase.slice(0, keepTop);
      const lockedSeqs = new Set(locked.map((c) => c.seq));
      const poolMap = new Map();
      for (const c of rankedBase.slice(keepTop, topK + 4)) {
        if (!lockedSeqs.has(c.seq)) poolMap.set(c.seq, c);
      }
      for (const b of bridged) {
        if (lockedSeqs.has(b.seq)) continue;
        const prev = poolMap.get(b.seq);
        if (!prev || b.score > prev.score) {
          poolMap.set(b.seq, prev ? { ...prev, score: b.score, bridged: true, bridgeVia: b.bridgeVia, bridgeFrom: b.bridgeFrom } : b);
        }
      }
      const tail = rankDesc([...poolMap.values()], scopeRanker(rcfg)).slice(0, Math.max(0, topK - keepTop));
      picked = [...locked, ...tail];
    }
  }

  return {
    mode,
    confidence: confidence2,
    items: picked,
    candidateCount: cands.length,
    scores,
    ...(scopeWant ? { scope: scopeWant } : {}),
  };
}

/**
 * 排序器工厂：`rankDesc` 的第二参数。
 * 全部权重为 0（或压根没配 scopeBoost）时返回 null，走原来那条**逐字节相同**的路径 ——
 * 这样"没配 scope 的库"和"配了但全 0"用同一份代码也不会引入新的排序抖动。
 *
 * 导出给 explain.mjs：那边要重放同一条流水线，排序器不一致就会 consistent=false
 * （那道自检正是为了逼着两边一起改）。
 */
export function scopeRanker(rcfg) {
  const boosts = rcfg?.scopeBoost;
  if (!boosts || typeof boosts !== 'object') return null;
  const any = SCOPES.some((s) => Number.isFinite(boosts[s]) && boosts[s] !== 0);
  if (!any) return null;
  return (it) => scopeBoostOf(it, boosts);
}
