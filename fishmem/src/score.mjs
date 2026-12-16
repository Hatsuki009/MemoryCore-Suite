// memorycore/src/score.mjs —— 打分、recency、阈值与置信度
// 规格：memory/sub/99b-检索与注入.md §4.3–§4.5
//
// 关键：两套权重各自归一到 1.0；去掉 kind 乘子；硬标识加成在归一化之后加、再加 clamp。

/** 出厂权重，全部待评测集标定（见 config.json） */
export const WEIGHTS = {
  full:    { cosine: 0.40, bm25: 0.40, recency: 0.10, weight: 0.10 },
  lexical: { cosine: 0.00, bm25: 0.75, recency: 0.125, weight: 0.125 },
};

export const HALF_LIFE_DAYS = { work: 60, style: 90, skill: 365, life: 365 };

/**
 * 波动性感知半衰期倍率（与节点 `stability` 字段对应）：
 *   - stable   长期不变的铁律/身份/偏好 → 半衰期 ×10（几乎不衰减）
 *   - normal   默认常规事实             → ×1（与改造前逐比特一致）
 *   - volatile 临时状态/端口/短期任务   → ×0.25（衰减快，自动让位给新状态）
 */
const STABILITY_HALF_LIFE_MULTIPLIER = Object.freeze({
  stable: 10,
  normal: 1,
  volatile: 0.25,
});

const RECENT_INTENT_RE = /(?:现在|目前|当前|最新|最近|如今|现行|\bcurrently\b|\blatest\b|\bright now\b)/i;
const HISTORICAL_INTENT_RE = /(?:以前|曾经|当初|当时|去年|前年|最早|原来|那时候|\bpreviously\b|\bused to\b|\bback in\b|\bin 20\d{2}\b|20\d{2}年)/i;

/**
 * 纯规则识别查询时态意图：
 *   - 'recent'     问当前/最新状态 → 抬高 recency 权重
 *   - 'historical' 问过去/某年历史 → 压低 recency 权重，把权重还给 BM25 避免历史真相被衰减压死
 *   - 'neutral'    缺省不变（100% 向后兼容）
 */
export function detectTemporalIntent(query) {
  const q = String(query ?? '');
  if (!q) return 'neutral';
  if (HISTORICAL_INTENT_RE.test(q)) return 'historical';
  if (RECENT_INTENT_RE.test(q)) return 'recent';
  return 'neutral';
}

export const DEFAULT_WEIGHT = 0.5;

/** 硬标识整词命中的加成 */
export const HARD_TOKEN_BOOST = 0.30;

/**
 * 作用域权重（抄 dsh-long-term-memory 的「user 优先」）。
 *
 * 它**不是分数的一部分**，只是排序时的同分裁决：加进总分会让它变成"user 记忆永远更高"，
 * 那是另一种失真（一条无关的 user 记忆会压过一条精确命中的 workspace 记忆）。
 * 所以满分 0.02 的量级 —— 只够在分差 ≤0.02 时改变名次。
 *
 * 为什么 user > workspace > global：
 *   user     主人亲口说的偏好/习惯 → 换个项目也成立，最该先生效
 *   workspace 这个仓库的端口、路径 → 出了这个仓库就是错的，所以压在 user 下面
 *   global   老数据与"不属于任何一边"的通用事实 → 没有理由优先
 *
 * 默认值刻意很小。2026-11-29 实测（derive-baseline，1144 条自召回）：
 *   0 / 0.02 / 0.05 / 0.10 四档的 Top-1 全是 83.0% —— 因为现有库里
 *   **一条 scope 都没有**（全是 global），权重相同就等于没加。所以这组默认值
 *   在今天的库上是零影响；它只在真有人开始写 user/workspace 之后才起作用。
 *   也正因为如此，它不需要像 cooccurBoost 那样被实测调低：没有 "打乱排序" 的证据。
 */
export const DEFAULT_SCOPE_BOOST = { user: 0.02, workspace: 0.01, global: 0 };

/**
 * 检索侧默认值的**唯一来源**（v3.2 定）。
 * 纯函数层不读文件、不知道 config.json 存在：调用方把合并后的 cfg 传进来。
 * `config.example.json` 里那份是给人看的副本，由 test/config.test.mjs 逐项比对防漂移。
 */
export const DEFAULT_RETRIEVE = {
  mode: 'auto',
  weightsFull: { ...WEIGHTS.full },
  weightsLexical: { ...WEIGHTS.lexical },
  bm25Saturation: 5,
  bm25K1: 1.5,
  bm25B: 0.75,
  tagTfWeight: 2,
  hardTokenBoost: HARD_TOKEN_BOOST,
  // 硬标识加成的「通用度半衰点」（见 salience.mjs）：df/N 每涨这么多，加成减半。
  // 0.02 = 通用度涨 2% 掉一半加成。主人 2026-11-28 定：越通用的词越该压。
  hardTokenHalfLife: 0.02,
  // 近邻共现（见 cooccur.mjs）：查询词彼此靠近能加的分，占总分的比例上限。
  //
  // 🔴 2026-11-28 实测后**默认关掉（0）**。数据（21 条人工基线，MRR@8 越高越好）：
  //
  //   cooccurBoost | Hit@8 | MRR@8  | 正确答案平均名次
  //   -------------|-------|--------|----------------
  //   0（关）      | 9/12  | 0.5397 | 2.11   ← 最好
  //   0.05         | 9/12  | 0.5258 | 2.22
  //   0.10         | 9/12  | 0.4514 | 2.33
  //   0.15         | 9/12  | 0.4500 | 2.33
  //   0.30         | 10/12 | 0.4216 | 2.90   ← 多命中一条，但四条第 1 被挤下去
  //
  // 0.30 唯一多命中的是「那个把衣服穿回去的」（未命中 → 第 7），
  // 代价是 TTS用哪个（1→2）、哪天给你加的表情包（1→2）、
  // QQ 发图走哪个端口（2→6）、重启 DSH 用哪个脚本（1→2）。
  // 而且那条多命中本身是模糊查询（`那个` 无明确指代），进第 7 属碰巧。
  //
  // 结论：**共现信号与 BM25 已抓到的信息高度重叠，净效果是打乱排序。**
  // 为什么不删代码：lift 学词对、词性分级这些模块本身有价值，
  // 只是「共现打分」这个用法在当前语料上无效 —— 当前库小、整齐，BM25 已经够用。
  // 换更大更杂的语料可能就有用了，所以留开关，别删。
  // 验证方法：tools/measure-mrr.mjs（能同时出 Hit@8 / MRR@8 / 逐条名次变化）。
  cooccurBoost: 0,
  // 共现的距离半衰（片段数）：两个命中词隔这么远，证据减半。
  cooccurHalfLife: 6,
  topK: 8,
  minScoreFull: 0.30,
  minScoreLexical: 0.22,
  noiseMargin: 0.08,
  strongScore: 0.60,
  minCandidatesForNoise: 4,
  dedupeByHash: true,
  // 置信度"覆盖面"门限：high 档要求首名至少命中这么多个**不同的**查询词。
  // 为什么加（2026-12-11）：strongScore 是绝对分，而绝对分可以被单个稀有词堆起来
  // ——「身份证号」「北京天气」这类假阳性全从 ① 直通 high。覆盖面 ≥2 才说明
  // 这条记忆同时讲到了你的几个词，不是一个词的巧合。
  // 0 = 关掉；拿不到覆盖面数据的调用方（不传 coverage）也落到这条退路：不判覆盖面。
  highCoverageMin: 2,
};

/** 满分线：top1 到这里就当"实词基本全被这条命中"，不再问覆盖面。
 *  实测（2026-12-11，20 条探针，见 AUDIT-20261211-CONFIDENCE.md）：假阳性最高只到 0.815，0.95 以上住的都是真阳性；
 *  而"满分但覆盖面数不出来"的情况来自分词把查询切碎（短查询、硬标识被 BM25 拆开），
 *  不是证据薄。所以这条豁免没有假阳性代价，只是不让门限误杀满分命中。 */
const FULL_SCORE = 0.95;

/** BM25 饱和：有界 [0,1)、单调、不用扫全候选集归一
 *  ⚠ 这里的 `saturation` 与 BM25 的 `k1` 是**两个毫不相干的参数**，数值同为 1.5 纯属巧合。
 *  合成一个常量的话，标定时改 k1 会连带改分数量纲（症状：调了词频饱和，阈值全废）。 */
export function saturateBm25(bm25, saturation = DEFAULT_RETRIEVE.bm25Saturation) {
  const v = Number.isFinite(bm25) && bm25 > 0 ? bm25 : 0;
  return v / (v + saturation);
}

/** 时间衰减：recency = 0.5 ** (Δdays / (halfLife × stabilityMult))
 *  halfLifeDays 可覆盖（config 的 `retrieve.halfLifeDays`）—— 否则那个键写了等于没写。 */
export function recencyScore(createdAt, now, kind = 'life', halfLifeDays = HALF_LIFE_DAYS, stability = 'normal') {
  const baseHalfLife = halfLifeDays?.[kind] ?? HALF_LIFE_DAYS[kind] ?? HALF_LIFE_DAYS.life;
  const mult = STABILITY_HALF_LIFE_MULTIPLIER[stability] ?? 1;
  const halfLife = Math.max(1, baseHalfLife * mult);
  const days = Math.max(0, (now - createdAt) / 86400000);
  return Math.pow(0.5, days / halfLife);
}

export function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

/**
 * 单条打分。
 * @param {{cosine?:number,bm25:number,createdAt:number,weight?:number,kind?:string}} item
 * @param {'full'|'lexical'} mode
 * @param {number} now 毫秒时间戳
 * @param {boolean} hardHit 硬标识是否整词命中
 * @param {{saturation?:number,hardTokenBoost?:number,defaultWeight?:number,halfLifeDays?:object}} [opts]
 *   四个都可调（来自 `cfg.retrieve` 的同名键）。**不许在这里改回模块常量** ——
 *   配置里有键而实现里读常量，是最难发现的一种失效：用户改了配置，分数纹丝不动，
 *   不报错、不警告，只会觉得「这个参数好像不起作用」。
 */
export function scoreItem(item, mode = 'lexical', now = Date.now(), hardHit = false, opts = {}) {
  const w = WEIGHTS[mode];
  if (!w) throw new Error(`unknown mode: ${mode}`);
  const saturation = opts.saturation ?? DEFAULT_RETRIEVE.bm25Saturation;
  const boost = opts.hardTokenBoost ?? HARD_TOKEN_BOOST;
  // hardTokenScale：[0,1]，按命中 token 的通用度打折（见 salience.mjs）。
  // 不传 = 1 = 旧行为（满额加成），所以老调用方和测试不受影响。
  // ⚠ 永远 clamp 到 [0,1]：折扣只能压、不能把加成放大 ——
  //   否则一个 df/N≈0 的罕见词会算出 >1 的因子，把加成抬到 0.30 以上，等于变相加权。
  const scale = opts.hardTokenScale === undefined ? 1 : clamp01(opts.hardTokenScale);
  const defaultWeight = opts.defaultWeight ?? DEFAULT_WEIGHT;
  const rawRecency = recencyScore(item.createdAt ?? now, now, item.kind, opts.halfLifeDays, item.stability);
  // 按查询时态意图调节 recency 曲线（绝不转移 bm25/recency 权重，避免整体压低绝对分误触 minScore 下限）：
  //   - historical（问过去/具体年份）：拉平时间衰减（旧记忆不再被时间压死，且整体分数不下降）
  //   - recent（问现在/最新）：拉陡衰减曲线，让更新的记忆相对旧记忆更有优势
  //   - neutral：原样保持（逐比特兼容）
  const effRecency =
    opts.temporalIntent === 'historical'
      ? 0.85 + 0.15 * rawRecency
      : opts.temporalIntent === 'recent'
        ? Math.pow(rawRecency, 1.8)
        : rawRecency;
  const base =
    w.cosine * (item.cosine ?? 0) +
    w.bm25 * saturateBm25(item.bm25 ?? 0, saturation) +
    w.recency * effRecency +
    w.weight * (item.weight ?? defaultWeight);
  const withBoost = base + (hardHit ? boost * scale : 0);
  return clamp01(withBoost);
}

/** 降级模式的权重必须仍然归一到 1.0（测试会验） */
export function weightsSum(mode) {
  const w = WEIGHTS[mode];
  return w.cosine + w.bm25 + w.recency + w.weight;
}

export function median(values) {
  if (!values || values.length === 0) return 0;
  const a = [...values].sort((x, y) => x - y);
  const mid = a.length >> 1;
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

/**
 * 三档置信度（v3 取代 v2 的二值拒绝）
 *
 * v2 的 `top1 - top2 >= 0.05` 已删除：多条都高度相关是「记得好」，不是噪声。
 * v2 的另一条 `top1 >= 1.5 × 候选中位数` **也不行**（写测试时才发现）：
 * 三条都 0.85 时中位数就是 0.85，条件立刻失败 —— 与 gap 条件同一类错误，更隐蔽。
 *
 * 改为噪声基线：最高分必须显著高于「候选尾部（后一半）」的平均分。
 * 尾部是噪声区，多条相关时尾部仍然是低分，不会被高分组拉高。
 * 另加一条强分直通：绝对分够高就是强证据，不再受任何相对条件约束
 * （否则「库里十条摘要都 0.8」会被噪声条件误拒）。
 *
 * @param {number[]} scores 候选分数（顺序无所谓，内部排序）
 * @param {{minScore:number, noiseMargin?:number, strongScore?:number, minCandidatesForNoise?:number,
 *   coverage?:number, highCoverageMin?:number}} opts
 *   `coverage` = 首名命中的**不同查询词数**（调用方用 index.mjs 的 `matchedTokenCount(index, 原查询, top1.seq)` 数出来，硬标识命中记 1）。
 *   传了才判覆盖面，不传就当"这个调用方没有这份数据"，不因此降档。
 * @returns {'high'|'medium'|'low'}
 */
export function confidenceOf(scores, opts = {}) {
  const {
    minScore,
    noiseMargin = DEFAULT_RETRIEVE.noiseMargin,
    strongScore = DEFAULT_RETRIEVE.strongScore,
    minCandidatesForNoise = DEFAULT_RETRIEVE.minCandidatesForNoise,
    coverage,
    highCoverageMin = DEFAULT_RETRIEVE.highCoverageMin,
  } = opts;

  if (!scores || scores.length === 0) return 'low';
  if (!Number.isFinite(minScore)) throw new Error('minScore is required');

  const sorted = [...scores].sort((a, b) => b - a);
  const top1 = sorted[0];

  // ① 强分直通（2026-12-11 加覆盖面门限）：绝对分够高 **且** 首名同时命中了
  //    highCoverageMin 个不同查询词，才直接 high。
  //    不满足就往下走 —— 分数仍然过线，所以最终落 medium（降断言，不判空）。
  //
  //    例外：FULL_SCORE（0.95）以上不问覆盖面。理由：BM25 打满意味着查询里的实词
  //    几乎全被这一条覆盖，覆盖率低是**分词把词切碎了**（「QQ 发图走哪个端口」这类
  //    短查询、硬标识被切碎），不是证据薄。实测「QQ 发图走哪个端口」top1 = 1.000、
  //    matched 只数出 2 个词；再往上没有假阳性住在 0.95 以上（20 条探针最高假阳性
  //    0.815），所以这条豁免是零代价的，只用来堵住"满分被门限误杀"这个洞。
  const covMin = Number.isFinite(coverage) ? highCoverageMin : 0;
  const fullScore = top1 >= FULL_SCORE;
  if (top1 >= strongScore && (covMin <= 0 || coverage >= covMin || fullScore)) return 'high';

  // ② 绝对下限
  if (top1 < minScore) return 'low';

  // ③ 噪声基线：尾部（后一半候选）平均分
  //    **gap 小只有在分数也不够高时才说明"分不清"。**
  //    反例（实测）：「那个哨音」四条候选 0.561/0.599/0.561/0.563，gap 只有 0.037，
  //    但它们全都真的在讲哨音（专查哨音的脚本、treble 激出哨音、后期链、响度判据）。
  //    只看 gap 大小就把一份正确答案扔了。
  if (sorted.length >= minCandidatesForNoise) {
    const half = Math.max(1, Math.floor(sorted.length / 2));
    const tail = sorted.slice(sorted.length - half);
    const noise = tail.reduce((s, x) => s + x, 0) / tail.length;
    const gapTooSmall = top1 - noise < noiseMargin;
    const levelTooLow = top1 < minScore * 2;
    if (gapTooSmall && levelTooLow) return 'low';
  }

  // ④ 到这里只可能 medium。
  //    **high 只有一条路：规则①（top1 ≥ strongScore **且** 首名命中 ≥ highCoverageMin
  //    个不同查询词）** —— 这是 YG 的判定：
  //    「假阳性不在核里解决，在适配器：那 5 条该落在 medium，不是 high」。
  //    原先还有一条「top1 ≥ minScore × 1.5 → high」，门槛算下来只有 0.33，
  //    等于把「刚过下限两倍」也叫成定论 —— 身份证号（0.589）、北京天气（0.590）
  //    这类靠罕见词凑分的假阳性全从这条路走了 high。
  //    现在它们落 medium，适配器会带「（以下记忆不太确定，可能对不上，别当定论用）」这句。
  //    **medium 不是"判空的一半"**：三个调用方拿到 'low' 都会把结果清成空数组
  //    （retrieve.mjs / explain.mjs / retrieve-enhanced.mjs 里都是 `confidence === 'low' ? [] : …`），
  //    拿到 medium 才照给、只降断言。所以'给不给'由 ②③ 两道绝对/噪声下限负责，
  //    '要不要把话说满'才由 ① 和这里负责 —— 别把这两件事混成一件。
  return 'medium';
}

/** 阈值配置：按模式取绝对下限 */
export function minScoreFor(mode, cfg = {}) {
  return mode === 'full'
    ? (cfg.minScoreFull ?? DEFAULT_RETRIEVE.minScoreFull)
    : (cfg.minScoreLexical ?? DEFAULT_RETRIEVE.minScoreLexical);
}
