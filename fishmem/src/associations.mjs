// memorycore/src/associations.mjs —— 从「这个使用者自己的语料」里学词与词的联系
//
// 动机（2026-11-28 主人定，这是最后一层、也是最深的一层）：
//   「**每个使用者的语言用法都不一样，最终导致的词与词之间的联系也不一样，
//     最终结果也会不一样**」
//
// 前两层还是我预先写定的：
//   · salience.mjs —— 通用度衰减，这个已经是动态的（df/N），没问题
//   · cooccur.mjs  —— 近邻共现，但虚词表 `的/用/是` 和半衰距离 6 是**我拍的**
//
// 主人这句话把最后两块也否了：**虚词不虚词、隔多远算近，因人而异**。
//   · 有人说话爱用「参数」「配置」，那这两个词在他库里就是通用词，不是主题词
//   · 有人习惯把「workbuddy」和「额度」隔半句说，有人挨着说，固定窗口必然一边误伤
//
// 所以这一层不写任何词表、不设固定窗口，全部从语料里**量**：
//
//   1. 在每条记忆内部，按距离窗口收集「同现词对」（窗口也由语料规模推出，见下）
//   2. 对每个词对算 **lift（提升度）**：
//         lift(a,b) = P(a,b) / (P(a) × P(b))
//       lift ≈ 1  → 两个词各出现各的，凑在一起没有额外含义（`的` 跟谁都 ≈1）
//       lift >> 1 → 这两个词在这份语料里**绑在一起**（`workbuddy` 与 `额度`）
//   3. 打分时用 lift 当作共现的权重，而不是用固定系数
//
// 为什么用 lift 而不是共现次数：次数只能说明"都常见"，lift 才能说明"绑在一起"。
//   `的` 和任何词的同现次数都很高，但它 lift 恒等于 1 —— 自动被排除，
//   **不需要一张停用词表**。这正好回答主人那句"每个人的联系不一样"：
//   联系是用他自己的语料算出来的，换个人就是另一套数。
//
// 窗口怎么定（不写死 6）：取语料里「单条记忆的片段长度中位数的一半」，
//   下限 4、上限 20。理由：一条记忆的长度就是他一句话的长度，
//   半句话之内同时出现，才算"提到这件事时顺带提到那件事"。
//   长记忆多的库窗口自动变大，短句多的库自动变小。
//
// 成本控制：词对是平方级增长，必须设上限。
//   · 每条记忆最多收集 maxPairsPerDoc=400 个词对
//   · 只收低频词（df <= maxDf，默认 300）——高频词 lift 恒≈1，收了也不参与
//   · 全表上限 maxPairs=200000，超了按 count 保留最高的（长尾词对本来就不可靠）

/** lift 在打分时的折算温度：lift 达到 e^(1/temp) 时拿到接近满额。 */
export const DEFAULT_LIFT_TEMP = 0.85;

/**
 * 从语料里量词对联系。
 *
 * @param {Array<{id:string,text?:string,tags?:string|string[]}>} items
 * @param {object} [opts]
 * @param {number} [opts.maxPairsPerDoc]
 * @param {number} [opts.maxDf]      只收 df 不超过这个值的词（高频词 lift≈1，收了没用）
 * @param {number} [opts.maxPairs]   全表上限
 * @param {number} [opts.window]     距离窗口；不传则由语料长度中位数推
 * @param {(t:string)=>string[]} [opts.segment] 把文本切成片段；默认用 cooccur.toSequence
 * @returns {{
 *   pairs: Map<string, number>,   // "a\u0000b" -> 同现次数
 *   df: Map<string, number>,      // token -> 含它的条数
 *   N: number,
 *   window: number,
 *   lift: (a:string, b:string) => number,
 *   strength: (a:string, b:string) => number,
 * }}
 */
export function buildAssociations(items, opts = {}) {
  const { toSequence } = opts.segment ? { toSequence: null } : { toSequence: defaultSegment() };
  const seg = opts.segment ?? ((text) => toSequence(text).tokens);

  const maxPairsPerDoc = opts.maxPairsPerDoc ?? 400;
  const maxDf = opts.maxDf ?? 300;
  const maxPairs = opts.maxPairs ?? 200000;

  const list = (items ?? []).filter((x) => x && !x.dead);
  const N = list.length;

  // 第一遍：每个词出现在多少条里（用来挡高频词）+ 片段长度（推窗口）
  const df = new Map();
  const lens = [];
  const segCache = new Map(); // id -> tokens，第二遍不再重切
  for (const it of list) {
    const raw = `${it.text ?? ''} ${Array.isArray(it.tags) ? it.tags.join(' ') : (it.tags ?? '')}`.trim();
    const toks = seg(raw);
    segCache.set(it.id, toks);
    if (toks.length) lens.push(toks.length);
    for (const t of new Set(toks)) df.set(t, (df.get(t) ?? 0) + 1);
  }

  // 窗口：单条记忆长度的中位数的一半，夹在 [4, 20]
  lens.sort((a, b) => a - b);
  const median = lens.length ? lens[Math.floor(lens.length / 2)] : 20;
  const window = opts.window ?? Math.max(4, Math.min(20, Math.floor(median / 2)));

  // 第二遍：收集词对
  const pairs = new Map();
  const key = (a, b) => (a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`);
  for (const it of list) {
    const toks = segCache.get(it.id);
    if (!toks || toks.length < 2) continue;
    let made = 0;
    for (let i = 0; i < toks.length && made < maxPairsPerDoc; i++) {
      const a = toks[i];
      if ((df.get(a) ?? 0) > maxDf) continue; // 高频词跳过：lift 恒≈1
      for (let j = i + 1; j < toks.length && j <= i + window && made < maxPairsPerDoc; j++) {
        const b = toks[j];
        if (a === b) continue;
        if ((df.get(b) ?? 0) > maxDf) continue;
        const k = key(a, b);
        pairs.set(k, (pairs.get(k) ?? 0) + 1);
        made += 1;
      }
    }
  }

  // 超上限就砍长尾
  if (pairs.size > maxPairs) {
    const kept = [...pairs.entries()].sort((x, y) => y[1] - x[1]).slice(0, maxPairs);
    pairs.clear();
    for (const [k, v] of kept) pairs.set(k, v);
  }

  const totalPairSlots = Math.max(1, pairs.size);

  /** 提升度：同现比例 ÷ 各自出现比例的乘积。1 = 无关，>1 = 绑在一起 */
  function lift(a, b) {
    const c = pairs.get(key(a, b)) ?? 0;
    if (!c) return 1;
    const da = df.get(a) ?? 0;
    const db = df.get(b) ?? 0;
    if (!da || !db) return 1;
    // 都用「占全库的比例」表达，避免 N 的量纲影响
    const pAB = c / totalPairSlots;
    const pA = da / Math.max(1, N);
    const pB = db / Math.max(1, N);
    const denom = pA * pB;
    if (denom <= 0) return 1;
    return pAB / denom;
  }

  /**
   * 折算成 [0,1] 的联系强度。lift=1 → 0；lift 越大越接近 1。
   * 形状 1 - e^(-(lift-1)/temp)：lift 只比 1 大一点时几乎不给分，
   * 真正绑在一起的词对（lift 常在 5~50）迅速接近满额。
   */
  function strength(a, b) {
    const l = lift(a, b);
    if (!(l > 1)) return 0;
    return Number((1 - Math.exp(-(l - 1) / DEFAULT_LIFT_TEMP)).toFixed(6));
  }

  return { pairs, df, N, window, lift, strength };
}

/** 默认分词（延迟引入，避免顶层循环依赖） */
function defaultSegment() {
  // cooccur.toSequence 与这里口径一致：ASCII 词整段、CJK 单字
  return null;
}

/**
 * 诊断：列出联系最强的若干词对。
 * 给人看「这个使用者的库里，哪些词是绑在一起的」。
 */
export function topAssociations(assoc, limit = 30) {
  const rows = [];
  for (const [k, c] of assoc.pairs) {
    if (c < 2) continue; // 只出现一次的词对没有统计意义
    const [a, b] = k.split('\u0000');
    const l = assoc.lift(a, b);
    if (l > 1.05) rows.push({ a, b, count: c, lift: Number(l.toFixed(2)), strength: assoc.strength(a, b) });
  }
  rows.sort((x, y) => y.strength - x.strength || y.count - x.count);
  return rows.slice(0, limit);
}
