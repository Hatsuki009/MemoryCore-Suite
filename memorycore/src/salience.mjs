// memorycore/src/salience.mjs —— 通用度衰减：越常被提起的 token，加成越少
//
// 动机（2026-11-28 主人定，比数字那一版更彻底）：
//   一开始只想处理纯数字（`2000` 不该像 `BV1k7nm` 那样拿满加成）。
//   但主人的要求往前推了一步：**「除了数字，其他越是通用的，也应该遵循这个规律」** ——
//   即「的」「这个」「参数」「问题」这类高频词，跟「2000」是同一个毛病：
//   长相各有不同，**共同点是"它在库里区分不了什么"**。
//
// 所以判据不再是「长得像不像标识符」，而是「它有多通用」——
//   通用度 g = df / N
//   折扣   f = 2^(-g / halfLife)
//   加成   b = hardTokenBoost × f
//
// 为什么形状是 2^(-g/h) 而不是线性：
//   · 主人的原话是「参考艾宾浩斯遗忘曲线」——那条曲线的核心就是**指数衰减**：
//     每过固定一段时间，留存减半。这里把"时间"换成"通用度"，形状照搬。
//   · 线性会在 df 大的时候出现负值（要 clamp），指数永远为正、永远只压不抬。
//   · 半衰期语义清楚：「df/N 每涨 halfLife，加成减半」，调参时知道自己在调什么。
//
// 为什么不直接用 IDF：IDF 已经在 BM25 里（权重 0.75），但它**只管 bm25 项**。
//   硬标识那 0.30 是**加在总分上的独立项**，完全不受 IDF 影响 ——
//   这就是 `2000` 能靠 df=8 拿到 +0.30 的原因。这一层补的是那个缺口。
//
// 为什么不列停用词表：停用词表是人工的、静态的（text.mjs 里已经有一份，管切词），
//   而"通用"是**随库变化的**：`denoise` 在出图库是主题词，在记账库里就是噪声。
//   静态表写不准，动态衰减自己适配。

/** 默认半衰点：df/N 每涨 2%，加成减半。 */
export const DEFAULT_HALF_LIFE = 0.02;

/**
 * 小库保护：df 小于等于这个值时，一律视为「罕见」，给满额加成。
 *
 * 为什么必须有（2026-11-28 加，被 R3 测试逼出来的）：
 *   比例 df/N 在小库上没有意义。测试库只有 2 条记忆，`BV1xx411c7mD` 的 df=1 ⇒ df/N=50%
 *   ⇒ 按半衰期 2% 算，折扣是 2^(-25) ≈ 0，硬标识加成完全消失，R3 直接红。
 *   但那个 BV 号在那个库里**就是唯一的标识符**，压掉它是错的。
 *
 * 判据从「比例」补一条「绝对数」：出现次数在 3 条以内，无论库多小都算罕见。
 * 3 这个数不是拍的：真标识符（BV 号、UUID、哈希）在正常库里 df 就是 1~2；
 * 到了 3 以上才开始有"被反复提起"的迹象，交给比例去算。
 */
export const RARE_DF_MAX = 3;

/**
 * 通用度折扣。
 * @param {number} df 含该 token 的活条数
 * @param {number} N  索引里的活条总数
 * @param {object} [opts]
 * @param {number} [opts.halfLife] 半衰点（df/N），默认 0.02
 * @param {number} [opts.rareMax]  绝对罕见阈值，默认 3
 * @returns {number} [0,1]
 */
export function generalityFactor(df, N, opts = {}) {
  if (!Number.isFinite(N) || N <= 0) return 0;
  // df<=0 有两种含义，别混：
  //   ① 这个词在**分词索引**里不存在 —— 硬标识常走这条路（`BV1xx411c7mD` 带大小写，
  //      整词匹配在原文上跑，不进 posting）。它稀有到无法更稀有，该给满额。
  //   ② 真的不该给加成 —— 那种情况调用方压根不会把它放进 hits（见 retrieve 的 missingHardTokens）。
  // 所以这里给 1，不是 0。2026-11-28 改：原来返回 0，把 R3 的 BV 号加成整条抹平了。
  if (!Number.isFinite(df) || df <= 0) return 1;
  const rareMax = opts.rareMax ?? RARE_DF_MAX;
  if (df <= rareMax) return 1; // 小库保护：绝对罕见，不按比例打折
  const halfLife = opts.halfLife > 0 ? opts.halfLife : DEFAULT_HALF_LIFE;
  return Math.pow(2, -(df / N) / halfLife);
}

/**
 * 这组命中的 token 整体该打几折 —— 取最好的那个。
 *
 * 取最大而不是平均：一条记忆同时命中 `BV1k7nm`（罕见）和 `2000`（常见）时，
 * 凭罕见那个就该认它。取平均会被常见词拖下来，取最小更糟。
 * 「只要有一个词能区分它，这条记忆就值这个加成」。
 *
 * @param {string[]} tokens 命中的 token
 * @param {(t:string)=>number} dfOf
 * @param {number} N
 * @param {object} [opts]
 * @returns {number} [0,1]
 */
export function bestFactor(tokens, dfOf, N, opts = {}) {
  if (!Array.isArray(tokens) || !tokens.length) return 0;
  let best = 0;
  for (const t of tokens) {
    const f = generalityFactor(dfOf(t), N, opts);
    if (f > best) best = f;
  }
  return best;
}

/**
 * 诊断用：摊开一个 token 的判定。
 */
export function explain(tok, df, N, opts = {}) {
  const factor = generalityFactor(df, N, opts);
  const g = N > 0 ? df / N : 0;
  return {
    token: tok,
    df,
    N,
    generality: g,
    factor,
    note: df <= 0
      ? '库里没有 → 无法区分，不给加成'
      : `df/N=${(g * 100).toFixed(2)}% → 加成打 ${(factor * 100).toFixed(0)} 折`,
  };
}
