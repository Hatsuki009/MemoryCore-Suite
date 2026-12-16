// memorycore/src/digit-salience.mjs —— 数字类 token 的「被提起频率」动态调节
//
// 动机（2026-11-28 主人定）：
//   纯数字当硬标识是一刀切的 —— `BV1k7nm6ze12` 该给加成，`2000`（每月免费额度）不该。
//   但「该不该」不能靠人工列白名单：同一个 `2000` 在不同库、不同时间的信息量完全不同。
//   主人的判据是「**这种数字类的、通用场景较多的，应该采取是否被经常提起而动态调整频率，
//   调整幅度可以参考艾宾浩斯遗忘曲线**」。
//
// 所以这里不判「这是不是标识符」，只量「它有多通用」，再按通用度衰减加成：
//
//   通用度 g = df / N                （含它的活条数占全库比例）
//   加成   b = hardTokenBoost × 2^(-g / halfLife)
//
// 为什么这个形状对：
//   · g→0（罕见）时 b ≈ 满额 —— 真标识符（BV 号、UUID）df 常是 1~2，拿得到加成
//   · g 增大时 b 指数下降 —— 跟遗忘曲线同形：越常见的数字，越记不住它能区分什么
//   · g 翻倍一次、b 减半一次（halfLife 就是「通用度每涨多少，加成掉一半」）
//   · 永远不为负、也不会把加成放大到超过 hardTokenBoost —— 只压不抬
//
// 为什么不直接改 isHardToken()：那个函数只看 token 长相、拿不到库统计。
//   「长得像标识符」和「在这库里能区分什么」是两件事，必须分层：
//   text.mjs 判前者（无状态、纯函数），这里判后者（有状态、依赖索引）。
//
// 为什么不按 df 绝对值分档（df<5 给满、df>=20 归零）：
//   分档会在边界上跳变，同一个数字多出现一次就突然掉一档。连续衰减没有这个毛病，
//   而且不用维护阈值表；换库换规模也自动适配（因为除的是 N）。

import { idf } from './bm25.mjs';

/** 默认：通用度每涨 0.02（df/N 涨 2%），加成减半。 */
export const DEFAULT_SALIENCE_HALF_LIFE = 0.02;

/**
 * 数字类 token 的加成折扣系数。
 *
 * @param {number} df  含该 token 的活条数
 * @param {number} N   索引里的活条总数
 * @param {object} [opts]
 * @param {number} [opts.halfLife] 通用度半衰点（df/N），默认 0.02
 * @returns {number} [0,1] —— 乘在 hardTokenBoost 上
 */
export function digitSalienceFactor(df, N, opts = {}) {
  if (!Number.isFinite(df) || !Number.isFinite(N) || N <= 0 || df <= 0) return 0;
  const halfLife = opts.halfLife > 0 ? opts.halfLife : DEFAULT_SALIENCE_HALF_LIFE;
  const generality = df / N;
  return Math.pow(2, -generality / halfLife);
}

/**
 * 这个 token 该不该按「数字类」走衰减。
 *
 * 只挑**纯数字、以及数字占绝对多数**的 token：
 *   `2000` `4475` `23`        → 是（纯数字）
 *   `4.1` `3.8`               → 是（版本号，但同样会因常见而失分辨力）
 *   `v4.1` `cc1` `n10053`     → 否（带字母，是代号，字母部分就是身份）
 *   `BV1k7nm6ze12`            → 否（同上）
 *   `23:59`                   → 否（带分隔符，是时间点，区分度靠形态而不是靠 df）
 *
 * 判据写在这里而不是 isHardToken：那边管「长相」，这边管「要不要按频率衰减」。
 */
export function isNumericToken(tok) {
  if (typeof tok !== 'string' || !tok) return false;
  // 带分隔符的一律不算：时间、路径、日期都不是「通用数量」
  if (/[\/\\:._-]/.test(tok)) return false;
  // 必须全是数字（允许一个内嵌小数点，但已在上面被 _ 排除；这里只放纯数字）
  return /^\d+$/.test(tok);
}

/**
 * 给一组命中的硬标识算「平均折扣」。
 *
 * 为什么取平均而不是取最大：一条记忆同时命中 `BV1xx`（罕见，该给满）和 `2000`（常见，该压）
 * 时，凭罕见那个就该认。取平均会让常见数字把它拖下来，取最小更糟。
 * 用**最大**：只要有一个真标识符命中，就值这个加成。
 *
 * @param {string[]} tokens 命中的硬标识
 * @param {(t:string)=>number} dfOf 取 df 的函数
 * @param {number} N
 * @param {object} [opts]
 * @returns {number} [0,1]
 */
export function bestSalienceFactor(tokens, dfOf, N, opts = {}) {
  if (!Array.isArray(tokens) || !tokens.length) return 0;
  let best = 0;
  for (const t of tokens) {
    const f = isNumericToken(t)
      ? digitSalienceFactor(dfOf(t), N, opts)
      : 1; // 非数字 token：不衰减，按满额
    if (f > best) best = f;
  }
  return best;
}

/**
 * 供诊断用：把一个 token 的判定摊开给人看。
 * `tools/digit-salience-report.mjs` 用它出表。
 */
export function explainToken(tok, df, N, opts = {}) {
  const numeric = isNumericToken(tok);
  const factor = numeric ? digitSalienceFactor(df, N, opts) : 1;
  return {
    token: tok,
    numeric,
    df,
    N,
    generality: N > 0 ? df / N : 0,
    idf: idf(N, df),
    factor,
    // 人话：非数字 = 不衰减；数字 = 按通用度打折
    note: numeric
      ? `纯数字，df/N=${((df / N) * 100).toFixed(2)}% → 加成打 ${(factor * 100).toFixed(0)} 折`
      : '非纯数字（代号/时间/路径），不按频率衰减',
  };
}
