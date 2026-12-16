// memorycore/src/pos.mjs —— 词性与多级权重（按现代汉语 12 类词框架，2026-11-28 主人定）
//
// 主人给的框架（本文件严格照它实现）：
//   实词（6 类，能独立充当句子成分）：名词、动词、形容词、数词、量词、代词
//   虚词（6 类，主要起辅助连接作用）：副词、介词、连词、助词、叹词、拟声词
//   判据：**实词 > 虚词**
//   再叠主人前一条：**名词权重高于其他词**
//
// 所以级序（5 级）：
//   4  名词类（含各类专名）—— 主题的载体，最高
//   3  数词 / 量词         —— 实词，但常见数字要被 salience 的 df 衰减压下去
//   2  动词 / 形容词       —— 实词，但同类极多，区分度低于名词
//   1  代词               —— 形态是实词，**语义却依赖上下文**，实际区分能力接近虚词
//   0  全部虚词 + 标点     —— 副词/介词/连词/助词/叹词/拟声词，不承担主题信息
//
// 为什么代词不按实词给 2 级以上（我 2026-11-28 实测踩到的）：
//   segmentit 把 `它`/`你`/`自己`/`那个` 标成 D_R 或 D_N，若按名词给 4，
//   「你连自己的生日都记不住」这种闲聊会拿到 3 个"名词"，实词率虚高，照样去检索。
//   代词指代的东西在上下文里、不在字面上 —— 它对**检索匹配**没有贡献，
//   所以虽然是实词，权重压在动词之下。这是按用途定级，不是按语法定级，特此说明。
//
// 为什么副词归 0 而不是 1（我原先的错误）：
//   副词是虚词（汉语语法通行的分法，主人也这么给的）。`很`/`都`/`马上` 不指任何事物。
//   原先 I 把它们放在级 1，等于给了它们和动词一样的权重，是错的。

/**
 * 词性 → 级（0~4）。键是 segmentit 的 POSTAG 名字（ictclas 体系）。
 */
export const POS_LEVEL = {
  // ── 级 4：名词类（实词，最高）──
  D_N: 4, // 名词：额度、参数、桥接
  A_NR: 4, // 人名
  A_NS: 4, // 地名
  A_NT: 4, // 机构名
  A_NX: 4, // 外文/英文词：workbuddy、denoise、DSH
  A_NZ: 4, // 其他专名
  D_S: 4, // 处所词（名词性）
  D_F: 3, // 方位词（`上/下/里`）—— 名词性但极泛，降一级
  D_T: 3, // 时间词（今天/昨天）—— 名词性但常作状语用

  // ── 级 3：数词 / 量词（实词）──
  A_M: 3, // 数词：2000、4475
  A_MQ: 3, // 数量词
  A_Q: 3, // 量词：个、条、张

  // ── 级 2：动词 / 形容词（实词）──
  D_V: 2, // 动词：改、跑、看
  D_B: 2, // 区别词（非谓形容词：男、女、慢性）—— 实词
  D_Z: 2, // 状态词（通红、雪白）—— 实词
  D_I: 2, // 习用语
  D_L: 2, // 习用语（临时）

  // ── 级 1：代词（实词形态，语义依赖上下文）──
  D_R: 1, // 代词：我、这、它、那个

  // ── 级 0：虚词与标点 ──
  D_D: 0, // 副词（虚词）：很、都、马上
  D_A: 0, // 副词性
  D_P: 0, // 介词（虚词）：在、关于
  D_C: 0, // 连词（虚词）：和、虽然
  D_U: 0, // 助词（虚词）：的、了、着
  D_E: 0, // 叹词（虚词）：啊、唉
  D_O: 0, // 拟声词（虚词）：哗啦、咚咚
  D_W: 0, // 标点
  D_X: 0, // 非语素字
  D_ZH: 0, // 后接成分
};

/**
 * 级 → 权重。
 * 级差依据：实词 > 虚词，名词 > 其他实词。
 *   0 → 0.10（虚词几乎不参与，但保留极小值免得短查询无词可用）
 *   1 → 0.45（代词）
 *   2 → 0.85（动词/形容词）
 *   3 → 1.05（数词/量词，略高于动形实体；常见数字另由 salience 压）
 *   4 → 1.60（名词）
 */
export const LEVEL_WEIGHT = [0.10, 0.45, 0.85, 1.05, 1.60];

/** 每个级对应的词性阵营，供诊断输出（人话） */
export const LEVEL_CAMP = ['虚词', '实词·代词', '实词·动/形', '实词·数/量', '实词·名词'];

// 从 segmentit POSTAG 常量表预先建好 [name, bit]，按 bit 从大到小（解码顺序稳定）
const POS_BITS = [
  ['D_A', 1073741824], ['D_B', 536870912], ['D_C', 268435456], ['D_D', 134217728],
  ['D_E', 67108864], ['D_F', 33554432], ['D_I', 16777216], ['D_L', 8388608],
  ['A_M', 4194304], ['D_MQ', 2097152], ['D_N', 1048576], ['D_O', 524288],
  ['D_P', 262144], ['A_Q', 131072], ['D_R', 65536], ['D_S', 32768],
  ['D_T', 16384], ['D_U', 8192], ['D_V', 4096], ['D_W', 2048],
  ['D_X', 1024], ['D_Y', 512], ['D_Z', 256], ['A_NR', 128],
  ['A_NS', 64], ['A_NT', 32], ['A_NX', 16], ['A_NZ', 8], ['D_ZH', 4],
];

/**
 * 把 segmentit 的位标志解码成词性名字数组。
 * segmentit 允许多词性叠加（`的` 可能是助词+语气词），解码后取最高级。
 * @param {number|undefined} flag
 * @returns {string[]}
 */
export function decodePos(flag) {
  if (typeof flag !== 'number' || !Number.isFinite(flag)) return [];
  const out = [];
  for (const [name, bit] of POS_BITS) {
    if ((flag & bit) === bit) out.push(name);
  }
  return out;
}

/**
 * 代词表：这些词即使是实词，也不承担检索上的区分作用。
 * 与 POS_LEVEL 的 D_R 一致（都是 1 级），这里另列是因为 segmentit 常把它们
 * 标成 D_N（名词）—— 实测 `每个`/`哪个`/`什么` 都标 D_N，靠词表兜住。
 */
const PRONOUNS = new Set([
  '我', '你', '他', '她', '它', '我们', '你们', '他们', '她们', '它们',
  '自己', '这', '那', '这个', '那个', '这些', '那些', '这里', '那里',
  '每个', '各个', '某', '某些', '什么', '哪个', '哪些', '谁', '哪儿', '多少',
  '其', '之', '此', '该', '本', '咱', '咱们', '人家', '咋', '啥',
]);

/**
 * 一个词的级。多个词性取最高级；代词与虚词按表强制降级。
 * @param {number|undefined} flag
 * @param {string} [word]
 * @returns {number} 0~4
 */
export function levelOf(flag, word) {
  if (word && PRONOUNS.has(word)) return 1;
  const names = decodePos(flag);
  let best = 0;
  for (const n of names) {
    const lv = POS_LEVEL[n];
    if (typeof lv === 'number' && lv > best) best = lv;
  }
  return best;
}

/** 级 → 权重 */
export function weightOfLevel(level) {
  const w = LEVEL_WEIGHT[level];
  return typeof w === 'number' ? w : 1;
}

/**
 * 给一段已分词的序列打级。
 * @param {Array<{w:string,p?:number}>} tokens segmentit 的 doSegment 结果
 * @returns {Array<{w:string, level:number, weight:number, pos:string[]}>}
 */
export function tagLevels(tokens) {
  return (tokens ?? []).map((t) => {
    const level = levelOf(t.p, t.w);
    return { w: t.w, level, weight: weightOfLevel(level), pos: decodePos(t.p) };
  });
}

/**
 * 一句话的「实词率」——判断它值不值得去库里翻记忆。
 *
 * 主人的「不同词性应该帮助定位…语境」的间接用法：
 * 级 ≥3 的词占比太低（全是「我 觉得 这样 吧」），多半是闲聊。
 *
 * @param {Array<{level:number}>} tagged
 */
export function contentProfile(tagged) {
  const arr = tagged ?? [];
  const total = arr.length;
  if (!total) return { contentRatio: 0, nounRatio: 0, nounCount: 0, total: 0 };
  let content = 0;
  let nouns = 0;
  for (const t of arr) {
    if (t.level >= 3) content += 1;
    if (t.level >= 4) nouns += 1;
  }
  return {
    contentRatio: Number((content / total).toFixed(4)),
    nounRatio: Number((nouns / total).toFixed(4)),
    nounCount: nouns,
    total,
  };
}
