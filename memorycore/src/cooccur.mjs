// memorycore/src/cooccur.mjs —— 近邻共现：词与词凑在一起才算那个场景
//
// 动机（2026-11-28 主人定）：
//   「**我觉得不能只依赖某一个词进行查询，需要根据词与词之间的联系来增强精确度，
//     有些词联系到一起的时候使用场景相对固定，查询时会更精准**」
//
// 现在 BM25 的问题正是主人点的这一条：**逐词独立加分，不管词挨不挨着**。
//   问「订阅受限以后用 workbuddy 还是 buddy」时，
//   记忆 A「2000 音色是 modelscope 上另一个项目」命中 `2000` —— 拿分；
//   记忆 B「每月 2000 轮，$70 够用」也命中 `2000` —— 拿分。
//   两条都不含 workbuddy，却因为共享一个常见数字排到前面。
//   BM25 无法表达「`workbuddy` 和 `2000` 要一起出现才算在说额度」。
//
// 这一层补的就是它：**同一个候选里，查询词彼此靠得越近，证据越强**。
//
// 具体形状：
//   1. 把候选正文（text + tags）切成"可比较的片段序列"，ASCII 词与 CJK 字各自成片段
//   2. 对查询里命中的词，找出它在正文里的**所有出现位置**
//   3. 计算任意两个命中词的最近距离（片段数），距离越近分越高
//   4. 汇总成一个 [0,1] 的共现分，乘一个系数加到总分上
//
// 为什么不用"窗口内共现"这种硬判据（如 5 个词内同时出现才算）：
//   硬窗口在中文短句上会误杀 ——「用 workbuddy 吧，它每月有 2000 免费」里
//   workbuddy 与 2000 隔了 6 个片段，但语义是一件事。所以这里用**连续衰减**：
//   距离 d 给 2^(-d/halfLife)，随距离平滑下降，不设死活界限。
//   跟 salience.mjs 一样是"只压不抬"的连续函数 —— 同一个库里调参不用重划边界。
//
// 为什么不复用 BM25 的 tf：BM25 的 tf 是「这个词出现几次」，不是「这些词挨多近」。
//   一个是频次，一个是几何关系，必须分开算。

/** 默认半衰距离：两个命中词相隔这么多片段时，共现证据减半。 */
export const DEFAULT_PROXIMITY_HALF_LIFE = 6;

/** 共现分的最大加成系数（占总分的比例，不是绝对值）。 */
export const DEFAULT_COOCCUR_BOOST = 0.18;

/**
 * 把文本切成可比较的片段序列。
 *
 * 口径：
 *   · ASCII 词（含数字、含点号）→ 一个片段，转小写
 *   · 每个 CJK 字 → 一个片段（**不切 2-gram**）
 *
 * 为什么不切 CJK 2-gram：这一层算的是「距离」，片段数必须与人的语感接近。
 *   切 2-gram 会让一个四字词变成 3 个片段，距离被人为拉长，
 *   「用workbuddy」与「2000」之间明明是相邻，算出来却隔了十几。
 *   单字片段下，中文一句话的长度 ≈ 字数，距离才有意义。
 *
 * 保留顺序与重复：同一片段可能有多次出现，位置列表都要留着（找最近距离用）。
 *
 * @returns {{tokens:string[], positions:Map<string,number[]>}}
 */
export function toSequence(text) {
  const tokens = [];
  const positions = new Map();
  const src = String(text ?? '');
  if (!src) return { tokens, positions };

  // 逐字符扫，遇到 ASCII 连续段收成一个片段，CJK 每字一个片段，其他（标点/空白）当分隔
  let ascii = '';
  const flushAscii = () => {
    if (!ascii) return;
    push(ascii.toLowerCase());
    ascii = '';
  };
  const push = (t) => {
    const i = tokens.length;
    tokens.push(t);
    const arr = positions.get(t);
    if (arr) arr.push(i); else positions.set(t, [i]);
  };

  for (const ch of src) {
    const code = ch.codePointAt(0);
    const isAsciiWord = /[A-Za-z0-9_.\-]/.test(ch);
    const isCjk = (code >= 0x3040 && code <= 0x30ff)
      || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x4e00 && code <= 0x9fff)
      || (code >= 0xac00 && code <= 0xd7af)
      || (code >= 0xf900 && code <= 0xfaff);
    if (isAsciiWord) { ascii += ch; continue; }
    flushAscii();
    if (isCjk) push(ch);
  }
  flushAscii();

  return { tokens, positions };
}

/**
 * 查询词的「可比较形态」：把查询切成同样口径的片段，去重。
 *
 * ⚠ 2026-11-28 改：**不再剔虚词**。
 *   原来这里有一张 CJK_FILLER 表（`的`/`用`/`是`…），是我拍的。
 *   主人的判据是「每个使用者的语言用法都不一样，词与词之间的联系也不一样」——
 *   哪些字算虚词，本来就该从语料里量，不该写死。
 *   现在改由 associations.mjs 的 lift（提升度）自动排除：
 *   虚词跟任何词的 lift 都 ≈1，折算成联系强度就是 0，等于自动无效。
 *
 * 仍然保留两条**语言无关**的过滤：
 *   ① 长度 ≥ 2 的 ASCII 词 —— 单字符（`a`、`1`）几乎在每条记忆里都有，是纯噪声
 *   ② 去重 —— 同一个词出现多次不增加证据（距离是几何量，不是频次）
 */
export function queryPieces(query) {
  const { tokens } = toSequence(query);
  const out = new Set();
  for (const t of tokens) {
    const isCjk = [...t].length === 1 && /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/.test(t);
    if (isCjk) { out.add(t); continue; }
    if (t.length >= 2) out.add(t);
  }
  return [...out];
}

/**
 * 带词性权重的查询片段（多级权重，2026-11-28 主人定）。
 *
 * 与 queryPieces 的区别：每个片段带一个 weight，来自 pos.mjs 的分级表
 * （虚词 0.1 / 动词 0.55 / 形容词 0.8 / 数词 1.0 / 名词 1.6）。
 *
 * 词性怎么落到 2-gram 片段上：
 *   分词给的是**词**（`额度`），片段是**单字**（`额` `度`）——
 *   两者口径不同（索引按 2-gram 建，匹配必须走 2-gram）。
 *   所以按"词覆盖的字符"把权重分给它的每个字：`额度`(4级) → `额` 和 `度` 都是 1.6。
 *
 * @param {string} query
 * @param {Array<{w:string, level:number}>} tagged pos.tagLevels 的产物；不传则全部按 1.0
 * @returns {Array<{piece:string, weight:number, level:number}>}
 */
export function weightedPieces(query, tagged) {
  const levels = new Map(); // 匹配片段 -> 该片段所属词的最高级
  if (Array.isArray(tagged)) {
    for (const t of tagged) {
      const w = t.w ?? '';
      if (!w) continue;
      // 两套键都要登记，否则多字符词永远查不到级（2026-11-28 踩过：
      // `workbuddy` 整词进 levels，但片段是 `workbuddy` 整段 —— 键必须完全一致）。
      //
      // ① 整词：ASCII 词（workbuddy / denoise / 2000）在 toSequence 里是**整段**，
      //    空格与标点才断段。所以片段名就是整词本身。
      const prevW = levels.get(w);
      if (prevW === undefined || t.level > prevW) levels.set(w, t.level);
      // ② 单字：CJK 在 toSequence 里逐字成段，所以一个词覆盖的每个字都要带上它的级。
      for (const ch of w) {
        const prev = levels.get(ch);
        if (prev === undefined || t.level > prev) levels.set(ch, t.level);
      }
    }
  }
  const weightTable = [0.10, 0.45, 0.85, 1.05, 1.60]; // 与 pos.LEVEL_WEIGHT 同步（实词>虚词，名词最高）
  const out = [];
  for (const p of queryPieces(query)) {
    const lv = levels.get(p);
    out.push({
      piece: p,
      level: lv ?? 2,
      weight: lv === undefined ? 1.0 : (weightTable[lv] ?? 1.0),
    });
  }
  return out;
}

/**
 * 一个候选与查询的共现分（支持多级权重）。
 *
 * 算法：
 *   1. 取查询片段（可带词性权重）与候选片段序列
 *   2. 只算**在候选里出现过**的查询片段
 *   3. 两两求最近位置距离，按 2^(-d/halfLife) 折成一档
 *   4. 每对距离分再乘三样：
 *      · **词性权重**（名词 1.6 / 实词 1.0 / 动词 0.55 / 虚词 0.1）—— 主人的"名词权重高"
 *      · **lift 联系强度**（从语料学，见 associations.mjs）
 *      · 软化下限（floor）—— 保证新说法不会被"没见过"一票否决
 *   5. 汇总后乘「覆盖度」
 *
 * 为什么权重取两端的**乘积再开方**（sqrt(w1*w2)）而不是算术平均：
 *   一句「workbuddy 额度」里 `workbuddy`(1.6) 和 `的`(0.1) 若按平均 = 0.85，
 *   等于让虚词凭"挨着名词"蹭到大半权重。几何平均更能表达"这一对里有一端很弱，
 *   整对的可信度就该打折"。
 *
 * @param {string} text 候选正文
 * @param {Array<string|{piece:string,weight?:number}>} pieces 查询片段（纯字符串也接受）
 * @param {object} [opts]
 * @param {object} [opts.assoc] buildAssociations 的产物；不给就只用距离
 * @param {number} [opts.strengthFloor] lift 强度的保底下限，默认 0.15
 * @param {boolean} [opts.usePosWeight] 是否启用词性权重，默认 true
 * @returns {{score:number, matched:number, total:number, closest:number|null}}
 */
export function cooccurrence(text, pieces, opts = {}) {
  const halfLife = opts.halfLife > 0 ? opts.halfLife : DEFAULT_PROXIMITY_HALF_LIFE;
  const assoc = opts.assoc ?? null;
  const usePosWeight = opts.usePosWeight !== false;
  const floor = Number.isFinite(opts.strengthFloor) ? opts.strengthFloor : 0.15;

  // 归一化输入：字符串 → {piece, weight:1}
  const qp = (pieces ?? []).map((p) => (typeof p === 'string'
    ? { piece: p, weight: 1 }
    : { piece: p.piece ?? p.w ?? '', weight: Number.isFinite(p.weight) ? p.weight : 1 }))
    .filter((p) => p.piece);

  const { positions } = toSequence(text);
  const total = qp.length;
  if (total < 2) return { score: 0, matched: 0, total, closest: null };

  // 每个查询片段在正文里的出现位置
  const hits = [];
  for (const p of qp) {
    const arr = positions.get(p.piece);
    if (arr && arr.length) hits.push({ ...p, at: arr });
  }
  const matched = hits.length;
  if (matched < 2) return { score: 0, matched, total, closest: null };

  let sum = 0;
  let weightSum = 0;
  let closest = Infinity;
  for (let i = 0; i < hits.length; i++) {
    for (let j = i + 1; j < hits.length; j++) {
      let best = Infinity;
      for (const a of hits[i].at) {
        for (const b of hits[j].at) {
          const d = Math.abs(a - b);
          if (d < best) best = d;
        }
      }
      if (!Number.isFinite(best)) continue;
      const proximity = Math.pow(2, -best / halfLife);

      // 词性权重：几何平均（见上方注释）
      const posW = usePosWeight ? Math.sqrt(hits[i].weight * hits[j].weight) : 1;
      // lift 联系强度，软化到 [floor, 1]
      const s = assoc ? assoc.strength(hits[i].piece, hits[j].piece) : 1;
      const liftW = assoc ? floor + (1 - floor) * s : 1;

      const w = posW * liftW;
      sum += proximity * w;
      weightSum += w;
      if (best < closest) closest = best;
    }
  }
  if (!(weightSum > 0)) {
    return { score: 0, matched, total, closest: Number.isFinite(closest) ? closest : null };
  }

  const avg = sum / weightSum;
  const coverage = matched / total;
  return {
    score: Number((avg * coverage).toFixed(6)),
    matched,
    total,
    closest: Number.isFinite(closest) ? closest : null,
  };
}

/**
 * 供诊断：摊开一个候选的共现计算。
 */
export function explainCooccurrence(text, query, opts = {}) {
  const pieces = queryPieces(query);
  const r = cooccurrence(text, pieces, opts);
  return {
    query,
    pieces,
    ...r,
    note: r.matched < 2
      ? `只命中 ${r.matched}/${r.total} 个查询词，不构成共现`
      : `命中 ${r.matched}/${r.total}，最近相距 ${r.closest} 个片段，共现分 ${r.score.toFixed(3)}`,
  };
}
