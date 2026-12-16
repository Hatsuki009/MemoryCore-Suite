// 名词抽取：给名词网络提供高质量节点（2026-11-28）
//
// 前一版按「2~4 字滑窗」硬切，结果 11174 个节点里一半是碎片（`里的`、`不买`、`三把`）。
// 网络结构是对的（最大连通分量 86.8%），但节点不可用 —— 拿 `三把` 当锚点发散毫无意义。
//
// 所以必须带词性。用 segmentit（纯 JS、词典内置、无原生编译）。
// 但它对**技术词**认不全（实测 `鳍耳`/`cfg`/`兔耳` 的 p 是 undefined），所以要两套规则：
//
//   ① 词典认识的 → 按词性判（A_NX 外文词、D_N 名词、A_NR/NS/NT/NZ 各类专名 = 名词）
//   ② 词典不认识的 → 按**形态**判：
//      · 英文/标识符（含点、下划线、连字符）→ 几乎都是术语，收
//      · 中文未知词 → 看它是否在**已知名词表**里高频出现（从全库统计反推）
//
// 第 ② 条的后半是关键：`鳍耳` 词典不认识，但它在这 1100 条记忆里反复出现、
// 且从不作谓语 —— 这种"反复出现且位置稳定"的词，实质上就是名词。
// 判据用「出现在多少条不同记忆里」+「后面是否常跟动词」。

import pkg from 'segmentit';

// segmentit 是 CJS，ESM 下要取 default 再解构。
// 2026-11-28 踩过：直接 `import { Segment } from 'segmentit'` 报
// "Named export 'Segment' not found" —— 因为它没有 ESM 导出。
const { Segment, useDefault } = pkg;

let _seg = null;
function seg() {
  if (!_seg) {
    _seg = new Segment();
    useDefault(_seg);
  }
  return _seg;
}

/** segmentit 的 POSTAG 位标志里，属于名词的 */
const NOUN_BITS = [
  ['D_N', 1048576],   // 名词
  ['A_NR', 128],      // 人名
  ['A_NS', 64],       // 地名
  ['A_NT', 32],       // 机构名
  ['A_NX', 16],       // 外文词
  ['A_NZ', 8],        // 其他专名
];

/** 这个词性标志里有名词成分吗 */
export function hasNounPos(flag) {
  if (typeof flag !== 'number' || !Number.isFinite(flag)) return false;
  return NOUN_BITS.some(([, bit]) => (flag & bit) === bit);
}

/** 虚词/代词的位标志 —— 这些即使词典不认识也不能当名词 */
const NOT_NOUN_BITS = [
  ['D_U', 8192],      // 助词 的/了/着
  ['D_P', 262144],    // 介词 在/对/把
  ['D_C', 268435456], // 连词 和/但是
  ['D_Y', 512],       // 语气词 吧/呢/啊
  ['D_E', 67108864],  // 叹词
  ['D_W', 2048],      // 标点
  ['D_R', 65536],     // 代词 我/这/它
  ['D_D', 134217728], // 副词 很/都
];

export function hasOnlyNonNounPos(flag) {
  if (typeof flag !== 'number' || !Number.isFinite(flag)) return false;
  const any = NOT_NOUN_BITS.some(([, bit]) => (flag & bit) === bit);
  if (!any) return false;
  return !hasNounPos(flag);
}

/** 中文停用词（既非名词也无信息量） */
const STOP_CN = new Set([
  '可以', '已经', '现在', '这个', '那个', '什么', '怎么', '因为', '所以', '但是',
  '如果', '然后', '而且', '并且', '或者', '我们', '你们', '他们', '自己', '时候',
  '问题', '情况', '原因', '开始', '结束', '一下', '一点', '东西', '地方', '方法',
  '不是', '就是', '还是', '只是', '这样', '那样', '这里', '那里', '一次', '两次',
  '当时', '之前', '以后', '之后', '刚才', '今天', '明天', '昨天', '现在',
  '需要', '应该', '可能', '必须', '决定', '发现', '看到', '知道', '觉得',
  '一个', '两个', '三个', '多少', '几个', '这些', '那些', '所有', '每个',
]);

/**
 * 英文/代码标识符：形态上就是名词（术语、变量名、路径段）。
 * 这些不受词典约束，直接收 —— 技术语料里它们是最有价值的锚点。
 */
const ASCII_NOUN = /^[A-Za-z][A-Za-z0-9_.-]{1,30}$/;

/**
 * 技术标识符形态。
 *
 * ⚠ 这一版改了判据，因为**原判据是死代码**（实测发现，记在这里防复发）：
 *   我一开始写的是「候选词里含 ASCII 字母/数字/下划线/点 → +2.5」，
 *   但 segmentit **永远不会**把中英混排吐成一个 token ——
 *   `A股`→["A","股"]、`3D打印`→["3","D","打印"]、`vue3组件`→["vue","3","组件"]，
 *   一个都不例外。而候选池只收"含汉字"的词，于是那条判据一次都命中不了。
 *   一个永远不生效的权重，比没有这条权重更坏 —— 它会让人以为"技术词已经照顾到了"。
 *
 * ✅ 真正有区分度的是**粘连**：中文字符和 ASCII **中间没有空格**地挨着。
 *   实测库里这类形态很少（16 次）但极准：`QQ桥接` `C盘` `b站` `音色ID` `UU远程` `DeepSeek鲸鱼`。
 *   「技术词紧贴中文书写」本身就是"这是个术语"的证据 ——
 *   人不会把普通动词粘在英文后面（`cfg 桥接` 中间有空格，`QQ桥接` 没有）。
 */
const ASCII_TOKEN = /^[A-Za-z0-9][A-Za-z0-9_.\-]*$/;

const QUANTITY_SHAPE = /^\d+[\u4e00-\u9fff]+$/;

/** 路径 / URL 碎片：候选里混进来的一律排除（它们的主场在 ASCII 分支） */
const PATH_LIKE = /[/\\:@?#=]/;

/**
 * 一条候选词的「来源」：优先用 source（形如 `sub/70a-史实区.md:7`），
 * 去掉行号后作为"会话/分册"口径。
 *
 * 为什么要这个：一条记忆里同一个词出现 8 次，和它在 8 个不同会话里各出现 1 次，
 * 前者很可能是那条记忆自己的写法习惯（甚至是切碎的碎片），后者才是真正的术语。
 * 没有 source 的库（手写的、别人给的）退化成"每条记忆各算一个来源" ——
 * 那时这个信号等于恒为 1，不会误伤，只是不区分。
 */
function originOf(doc) {
  const s = doc?.source;
  if (typeof s === 'string' && s) return s.split(':')[0];
  return `#${doc?.id ?? ''}`;
}

/**
 * 从一段文本里抽名词。
 *
 * @param {string} text
 * @param {object} [opts]
 * @param {Set<string>} [opts.knownNouns] 从全库统计反推出的「事实名词」表（词典不认识但确实是名词的）
 * @returns {Array<{w:string, pos:number, kind:'ascii'|'dict'|'learned'}>}
 */
export function extractNouns(text, opts = {}) {
  const src = String(text ?? '');
  if (!src) return [];
  const known = opts.knownNouns ?? null;
  const out = [];
  let cursor = 0;

  for (const tok of seg().doSegment(src)) {
    const w = tok.w;
    const at = cursor;
    cursor += w.length;

    // 标点、空白直接跳过（但仍推进 cursor 以保持位置准确）
    if (!w.trim()) continue;

    // ① 英文/标识符：形态即名词
    if (ASCII_NOUN.test(w)) {
      out.push({ w: w.toLowerCase(), pos: at, kind: 'ascii' });
      continue;
    }

    // ② 中文：至少 2 字
    if ([...w].length < 2) continue;
    if (STOP_CN.has(w)) continue;

    // ③ 词典给了词性：只收名词类
    if (typeof tok.p === 'number') {
      if (hasNounPos(tok.p)) { out.push({ w, pos: at, kind: 'dict' }); continue; }
      if (hasOnlyNonNounPos(tok.p)) continue;   // 明确是虚词/动词/代词，丢
      // 词性不明（undefined 或混合）：往下走 ④
    }

    // ④ 词典不认识：查「学到的名词表」
    if (known && known.has(w)) { out.push({ w, pos: at, kind: 'learned' }); continue; }
  }

  return out;
}

/**
 * 从全库反推「事实名词表」：词典不认识、但确实是名词的词。
 *
 * ── 为什么从「单一判据 + 阈值」改成「多信号打分」（2026-11-28）──
 *
 * ⚠ 第一版只按 df≥4 筛，学到 `不用`/`改成`/`完要`/`当前`/`三条`。
 * ⚠ 第二版加了 df≥8 + 边界计数 + 动词尾，仍学到
 *   `当前 默认 一条 注入 要求 自动 返回 一行 这类 干活 重建 闲聊 直接 …`（76 个里一多半是功能词）。
 *   两次失败指向同一件事：**df 本身不带词性信息**。高频 ≠ 名词，而"高频"是唯一被
 *   量化的东西，于是所有高频功能词都排在候选榜首。
 *
 * ⭐ 所以改成 dsh-noema 那种"多信号投票"（主人挑出来的值得抄的判据）：
 *   每个候选词算一个分，信号各自独立、有正有负，超过阈值才认。
 *   好处不是"更准"（它也不会全对），而是**错的时候你能看出是哪个信号错了** ——
 *   第二版那种"一错全错、只能整体退回去"的调试体验，才是真正卡住的地方。
 *
 * ── 各信号为什么这么定 ──
 *
 *   ① 词典词性（真投票，不是过滤器）
 *      · 词典**不认识**（p = undefined）+2：`鳍耳`/`桥接`/`兔耳` 都在这一类。
 *        技术语料里新词比旧词多，"词典没有"这个事实本身是弱正向的。
 *      · 词典**明确标成非名词**（D_V/D_MQ/A_M/A_Q…）−2.5：
 *        `不用`(D_V) `改成`(D_V) `当前`(D_V) `默认`(D_V) `一条`(D_MQ) `三条`(D_MQ)
 *        全是这一类 —— 第二版之所以放进它们，是因为 D_V/D_MQ 没被列进
 *        NOT_NOUN_BITS（那张表只列了虚词/代词），于是"不是虚词"被当成了"可能是名词"。
 *        现在它们不进过滤器、进**负分**：单次误判不该决定一个词的生死。
 *      · 有名词位的词直接跳过（词典已认，不需要"学"）。
 *
 *   ② 技术标识符形态 +2.5 / 纯"数字+汉字" −3
 *      `cfg`/`denoise`/`img2img`/`vue3` 是术语，最有价值的锚点。
 *      但**不能"含数字就算"**：实测库里 `30秒`(12) `4步`(9) `3分钟`(7) `4条`(6)
 *      —— 数字+汉字几乎全是数量短语，正是 `一条`/`三条` 那一类错误的同族。
 *      所以按"有没有字母/下划线/点"判标识符，而不是"有没有数字"。
 *
 *   ③ df 适中：区间内 +1.5，太高 −1，太低 −2
 *      太低不成立（偶然撞见的碎片）；太高是功能词（`当前` 的 df 比 `鳍耳` 高一个量级）。
 *      区间按语料规模**按比例**算，不写死 8 —— 1160 条的库和 11600 条的库，
 *      "常见"的门槛不该一样，写死就是换个库就失效。
 *
 *   ④ 来源分散度（位置分布）+1.5，全挤在一处 −1
 *      **同一个词出现在 8 个不同会话里 ≫ 在一条记忆里出现 8 次。**
 *      后者往往那条记忆自己的写法习惯，甚至是长文档里被切碎的片段；
 *      前者才说明它是这个领域共用的说法。source 形如 `sub/70a-史实区.md:7`，
 *      取冒号前那段当"会话/分册"口径；没有 source 的库退化成按 id 算（信号恒正、不误伤）。
 *
 *   ⑤ 结尾/开头形态（沿用第二版，扩了动补补语）−3
 *      `成/用/要/于/着/过/…` 结尾、`不/没/已/…` 开头，多半是谓语。
 *      这一版补上 `进/通/掉/回/完/好/起/住/错` —— 实测库里 `拷进`(5) `跑通`(8)
 *      `修掉`(6) `切回`(4) `修完` 全是**动补结构**，它们和 `改成` 是同一类错误，
 *      只是第二版的尾巴表没覆盖到。补的是尾巴表，不是新判据。
 *
 *   ⑦ 「的」检验 +2（结构助词前的名词性测试）
 *      汉语里能直接带 `的` 的多是名词短语（`Assistant的…`、`鳍耳的…`）。
 *      实测：Assistant 18/91、鳍耳 4/35、文生图 2/15；而当前 0/29、默认 0/61、一条 0/50。
 *      注意**是小样本陷阱区**：跑通 3/8 也很高，所以要求 df ≥ 4 才启用这条，
 *      而且上限只给 +2（不足以单独把任何词推过阈值）。
 *
 *   ⑧ 长词是短词的切分残余 −3
 *      `启桥接` df=5，而它的后缀 `桥接` df=39 ——「重启桥接」被切成了 `重|启桥接`。
 *      判据：长度 ≥3 的未知词，若它的某个 ≥2 字前后缀**也是候选且 df 不低于它自己**，
 *      那它多半是切分产物。只惩罚"更短的反而更常见"这种不对称，
 *      所以 `文生图`(df15) 里有 `生图`(df9) 不会被误伤 —— 长的更常见是正常的复合词。
 *
 *   ⑥ 停用词 / 路径 / URL —— **直接排除**，不参与打分
 *      这类词进来只会污染，给它一个 −5 也还是占着候选位。排除比扣分省事。
 *
 * ⚠ 阈值是**人眼标定**的，不是最优解。跑 `node tools/tune-nouns.mjs` 看各档抽样，
 *   自己挑一档。别指望哪个阈值能让 76 个候选全对 —— 这层的产出是"名词网络的
 *   候选节点"，不是词典，允许有噪；但不能允许 `当前`/`一条` 这类词占榜首。
 */

/** 单条记忆里认定候选的字符长度窗口（超出的多半是句子碎片，不是词） */
const MIN_WORD_CHARS = 2;
const MAX_WORD_CHARS = 8;

/** 动/形谓语的结尾与开头（沿用第二版判据，补上动补补语） */
const VERB_TAIL = /[成用要于着过做取给到让使得能会了吗呢吧啊进通掉回完起住错切传]$/;
// ⚠ 这里**不能**加 `$`：加了它就变成"整词必须恰好等于上一个字"，即只认 `拿`/`改` 这种单字词。
//   实测踩到：`想跑`/`要贴`/`再劝` 都被放过（因为它们不是单字）。开头判定要的是前缀匹配。
const VERB_HEAD = /^(不|没|已|正|再|又|还|就|才|都|也|很|太|更|最|想|要|别|再|改成|变成|拷|跑|修|切|重|点|拉|推|改|做|拿)/;

/**
 * 多信号权重。全部集中在这里 —— 调参时只该动这张表，不该动判定顺序。
 * 正负号的语义：**正 = 更像名词，负 = 更像功能词/碎片**。
 */
export const NOUN_SIGNALS = {
  posUnknown: 2.0,
  posNonNoun: -2.5,
  techShape: 2.5,
  quantityShape: -3.0,
  dfMid: 1.5,
  dfLowOk: 1.0,
  dfTooHigh: -1.0,
  dfTooLow: -1.5,
  spread: 1.5,
  spreadLow: -1.0,
  verbShape: -3.0,
  boundaryThin: -1.5,
  deSuffix: 2.0,
  cutResidual: -3.0,
};

/**
 * df 区间的**比例**口径（相对于库里的记忆条数），不是绝对值。
 * 候选词至少要出现在 `dfFloorRatio × N` 条记忆里才算"成立"；
 * 超过 `dfHighRatio × N` 就是功能词了。
 *
 * 为什么 floor 只有 0.4%（1160 条库 ≈ 5 条）：一刀切 8 会把 `鳍耳`(df 20) 之外的
 * 真术语全砍掉（`文生图` 7、`生图` 7、`图生图` 14 都过不了原来的 df≥8）。
 * 门槛降到 5 之后，靠**其他信号**把碎片挑出去，而不是靠一个数字全砍 ——
 * 那正是第二版的失败方式。dfTooLow 的罚分也相应降了（−1.5），
 * 因为"少见但形态像术语"是个合理的组合。
 */
export const NOUN_DF_RATIO = { floor: 0.004, high: 0.12, mid: 0.02 };

/** 「的」检验的最小样本量：df < 4 时比例波动太大（跑通 3/8 会被误判成名词） */
const DE_SUFFIX_MIN_DF = 4;


/** 默认阈值。改它之前先跑 tools/tune-nouns.mjs —— 注释里写清是标定值，不是推导值。 */
export const NOUN_SCORE_THRESHOLD = 2.5;

/** 候选收集：至少含一个汉字，允许混 ASCII（`vue3组件` 这种） */
const CANDIDATE_RE = /^[\u4e00-\u9fffA-Za-z0-9_.-]+$/;
const HAS_CJK = /[\u4e00-\u9fff]/;

/**
 * 把原标题里的函数拆成「收集 + 打分」两半，是为了让 tools/tune-nouns.mjs
 * 能拿到**带分数**的候选（不然只能反复用不同阈值重跑全库，慢十倍还看不清分布）。
 *
 * @param {Array<{text:string, source?:string, id?:string}>} docs
 * @param {object} [opts]
 * @param {number} [opts.minDocs] df 硬下限（旧参数，保留兼容）
 * @returns {Array<{w:string, score:number, df:number, origins:number, hits:number, signals:Array<{name:string,weight:number}>}>}
 */
export function scoreNounCandidates(docs, opts = {}) {
  const list = Array.isArray(docs) ? docs : [];

  // 词 -> 统计
  const stat = new Map();
  const touch = (w) => {
    let s = stat.get(w);
    if (!s) {
      s = {
        w, df: 0, hits: 0, boundary: 0, deCount: 0, glued: 0,
        origins: new Set(),
        posUnknown: 0, posNonNoun: 0,
      };
      stat.set(w, s);
    }
    return s;
  };

  for (const d of list) {
    const text = String(d?.text ?? '');
    if (!text) continue;
    const origin = originOf(d);
    const toks = seg().doSegment(text);
    const seenInDoc = new Set();

    // 分词项在原文里的真实位置。为什么要 indexOf 而不是累加长度：
    //   doSegment 会**吃掉空白**（`cfg 0.6` 只吐两个 token，中间那个空格不在 token 里），
    //   累加长度算出来的位置会一路漂，判"是否粘连"就全错。
    //   实测踩到过：累加版本把 981 个词判成"粘着 ASCII"，真值只有 37 个。
    let cursor = 0;
    const at = [];
    for (const tk of toks) {
      const idx = text.indexOf(tk.w, cursor);
      const pos = idx >= 0 ? idx : cursor;
      at.push(pos);
      cursor = pos + tk.w.length;
    }
    const gluedToAscii = (i) => {
      const w = toks[i].w;
      const p = at[i];
      const prev = toks[i - 1];
      const next = toks[i + 1];
      if (prev && ASCII_TOKEN.test(prev.w) && at[i - 1] + prev.w.length === p) return true;
      if (next && ASCII_TOKEN.test(next.w) && p + w.length === at[i + 1]) return true;
      return false;
    };

    for (let i = 0; i < toks.length; i++) {
      const raw = toks[i].w;
      const w = String(raw ?? '').trim();
      if (!w) continue;

      // ⑥ 停用词 / 路径 / URL：直接排除（不扣分，扣分也还占位）
      if (STOP_CN.has(w)) continue;
      if (PATH_LIKE.test(w)) continue;
      if (/^(https?|www)\./i.test(w)) continue;
      if (!HAS_CJK.test(w)) {
        // 纯 ASCII：extractNouns 的 ① 已经按形态收了，不需要在这里"学"
        continue;
      }
      if (!CANDIDATE_RE.test(w)) continue;
      const nChars = [...w].length;
      if (nChars < MIN_WORD_CHARS || nChars > MAX_WORD_CHARS) continue;

      // ① 词典已认的名词 → 跳过（不用学）；明确非名词 → 记账当负信号
      if (typeof toks[i].p === 'number') {
        if (hasNounPos(toks[i].p)) continue;
        if (hasOnlyNonNounPos(toks[i].p)) continue; // 虚词/代词：直接排除
      }

      const s = touch(w);
      s.hits += 1;
      s.boundary += 1;
      if (typeof toks[i].p !== 'number') s.posUnknown += 1;
      else s.posNonNoun += 1;
      if (gluedToAscii(i)) s.glued += 1;

      // ⑦ 「的」检验：紧跟着结构助词 `的`，说明它在当名词短语的中心语
      if (toks[i + 1]?.w === '的') s.deCount += 1;

      // ⑤ 边界形态：夹在两个单字之间，很可能是从长句里切出来的中间片段
      const prev = toks[i - 1]?.w ?? '';
      const next = toks[i + 1]?.w ?? '';
      const suspicious = [...prev].length === 1 && [...next].length === 1;
      if (!suspicious && !seenInDoc.has(w)) {
        seenInDoc.add(w);
        s.origins.add(origin);
      }
    }

    for (const w of seenInDoc) touch(w).df += 1;
  }

  // df 区间按 N 的比例算，但两端留了绝对值兜底（floor 至少 4、high 至少 10）：
  // 小库上纯比例会退化 —— N=3 时 floor=2、high=3，等于"见过 3 次就算太常见"，
  // 三条记忆里重复出现的任何词都会被判成功能词。那种库本来也学不出名词，
  // 但不该把机制判反（宁可一个不学，也不要学出 3 条记忆里的口头禅）。
  const N = Math.max(1, list.length);
  const floor = Math.max(4, Math.round(N * NOUN_DF_RATIO.floor));
  const high = Math.max(floor * 2, Math.round(N * NOUN_DF_RATIO.high));
  const minDocs = Number.isFinite(opts.minDocs) ? opts.minDocs : 0;

  const out = [];
  for (const s of stat.values()) {
    if (s.df <= 0) continue;
    if (minDocs && s.df < minDocs) continue;

    const signals = [];
    const add = (name, weight) => {
      if (weight !== 0) signals.push({ name, weight });
    };

    // ① 词性
    let posLabel = 'posNonNoun';
    if (s.posUnknown > 0 && s.posNonNoun === 0) {
      posLabel = 'posUnknown';
      add('posUnknown', NOUN_SIGNALS.posUnknown);
    } else if (s.posUnknown > 0 && s.posNonNoun > 0) {
      // 两种标注都见过：谁多听谁的，权重按比例折半（不确定就少说话）
      posLabel = 'posMixed';
      const share = s.posUnknown / (s.posUnknown + s.posNonNoun);
      const blend = NOUN_SIGNALS.posUnknown * share + NOUN_SIGNALS.posNonNoun * (1 - share);
      add('posMixed', Number((blend * 0.5).toFixed(2)));
    } else add('posNonNoun', NOUN_SIGNALS.posNonNoun);

    // ② 形态
    // techShape 判的是"黏着 ASCII 书写"（见 ASCII_TOKEN 上方那段说明 —— 原判据是死代码）
    if (s.glued > 0) add('techShape', NOUN_SIGNALS.techShape);
    if (QUANTITY_SHAPE.test(s.w)) add('quantityShape', NOUN_SIGNALS.quantityShape);

    // ③ df 区间（按语料比例，不写死绝对值）
    // ⚠ 第一版只有「< floor 罚 / ≥ mid 奖 / ≥ high 罚」三档，中间 floor~mid 是一段**空白带**，
    //   没有任何信号 —— `鳍耳`（df 20，floor 5 / mid 23）就掉在里面，得分只有 2.0，
    //   比垃圾候选 `时读` 高不了多少。补一档 dfLowOk：成立但样本少，给半份奖励。
    const mid = Math.max(floor, Math.round(N * NOUN_DF_RATIO.mid));
    if (s.df >= high) add('dfTooHigh', NOUN_SIGNALS.dfTooHigh);
    else if (s.df >= mid) add('dfMid', NOUN_SIGNALS.dfMid);
    else if (s.df >= floor) add('dfLowOk', NOUN_SIGNALS.dfLowOk);
    else add('dfTooLow', NOUN_SIGNALS.dfTooLow);

    // ④ 来源分散度
    const origins = s.origins.size;
    if (origins >= 2 && origins >= Math.ceil(s.df * 0.5)) add('spread', NOUN_SIGNALS.spread);
    else if (origins <= 1 && s.df >= 3) add('spreadLow', NOUN_SIGNALS.spreadLow);

    // ⑤ 谓语形态
    const verbish = VERB_TAIL.test(s.w) || VERB_HEAD.test(s.w);
    if (verbish) add('verbShape', NOUN_SIGNALS.verbShape);

    // ⑦ 「的」检验：df 太小不算（比例无意义），比例过半才算。
    // ⚠ 和 ⑤ **互斥**：`跑通`(df5, 带 的 3 次) 第一版同时拿了 verbShape −3 和 deSuffix +2，
    //   净剩 2.5 正好卡在阈值上 —— 这是"信号互相抵消"的假中性，比单纯判错更难发现。
    //   道理上也该互斥：「X 的」这个检验的鉴别力恰恰来自"X 不是谓语"——
    //   `跑通的参数` 和 `鳍耳的尺寸` 语法上一样，能分开它们的不是 `的`，是词形。
    // ⚠ 和 ① posNonNoun 也互斥：`出来`（词典明确标 D_V）靠 9/14 的「的」率拿了 +2，
    //   正好补回词性的 −2.5。「词典说它不是名词」+「它后面带 的」两条同时成立时，
    //   后者没有额外信息量 —— 动词后面当然也能跟 的（它的、出来的）。白给的分就是噪。
    if (!verbish && posLabel !== 'posNonNoun'
        && s.df >= DE_SUFFIX_MIN_DF && s.deCount * 2 >= s.df) {
      add('deSuffix', NOUN_SIGNALS.deSuffix);
    }

    // 边界计数：作为独立词只被切出来 1 次，说明它主要是拼接产物
    if (s.boundary < 2) add('boundaryThin', NOUN_SIGNALS.boundaryThin);

    const score = Number(signals.reduce((x, y) => x + y.weight, 0).toFixed(2));
    out.push({ w: s.w, score, df: s.df, origins, hits: s.hits, deCount: s.deCount, signals });
  }

  // ⑧ 长词是短词的切分残余：`启桥接`(df 5) 而 `桥接`(df 39) —— 前者是从「重启桥接」切出来的。
  // 判据只看**不对称**：更短的那半比它自己明显更常见，说明它不是一个独立的词。
  // ⚠ 第一版写成 `pd >= c.df`（相等也算），结果 `文生图`(df 7) 被 `生图`(df 7) 判成残余 ——
  //   而 `文生图` 是**更完整**的那个说法，正好判反。
  //   现在要求「短的一半至少是它的两倍常见，且多出 3 条以上」：
  //   启桥接 5 vs 桥接 39 ✓ 砍掉；文生图 7 vs 生图 7 ✗ 留住。
  //   为什么两个条件都要：小 df 时"两倍"可能只差 1 条（2 vs 4），那点差距说明不了任何事。
  const isResidual = (short, long) => short >= long * 2 && short - long >= 3;
  const dfOf = new Map(out.map((c) => [c.w, c.df]));
  for (const c of out) {
    const chars = [...c.w];
    if (chars.length < 3) continue;
    let residual = false;
    for (let len = 2; len < chars.length && !residual; len++) {
      for (const piece of [chars.slice(0, len).join(''), chars.slice(-len).join('')]) {
        const pd = dfOf.get(piece);
        if (pd !== undefined && isResidual(pd, c.df)) {
          residual = true;
          break;
        }
      }
    }
    if (residual) {
      c.signals.push({ name: 'cutResidual', weight: NOUN_SIGNALS.cutResidual });
      c.score = Number((c.score + NOUN_SIGNALS.cutResidual).toFixed(2));
    }
  }

  out.sort((a, b) => b.score - a.score || b.df - a.df || (a.w < b.w ? -1 : 1));
  return out;
}

/**
 * 学到的事实名词表（Set，给 extractNouns 的 knownNouns 用）。
 *
 * 第二参数兼容旧签名：给数字 = df 硬下限；给对象 = { threshold, minDocs }。
 *
 * @returns {Set<string>}
 */
export function learnNouns(docs, arg = {}) {
  const opts = typeof arg === 'number' ? { minDocs: arg } : (arg ?? {});
  const threshold = Number.isFinite(opts.threshold) ? opts.threshold : NOUN_SCORE_THRESHOLD;
  const scored = scoreNounCandidates(docs, opts);
  return new Set(scored.filter((c) => c.score >= threshold).map((c) => c.w));
}


/** 诊断：看一段文本抽出了什么 */
export function explainExtraction(text, opts = {}) {
  const nouns = extractNouns(text, opts);
  return {
    text,
    nouns: nouns.map((n) => `${n.w}(${n.kind})`),
    count: nouns.length,
  };
}
