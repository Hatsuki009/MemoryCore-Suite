// memorycore/src/text.mjs —— 分词、硬标识、归一化
// 规格：memory/sub/99b-检索与注入.md §4.2
//
// 三条写死的规矩，改之前先读规格：
//   1. ASCII 与 CJK 分成两股分别处理，不许混（混了就串味）
//   2. 硬标识只认「整词精确匹配」，2-gram 重叠一律不给加成
//   3. 整词匹配在原始文本上做，ASCII 部分大小写敏感

import { createHash } from 'node:crypto';

/** 分词规则版本。**只有在词表口径变了的时候才 +1**（§4.3.3 ④）：
 *  分词 / CJK 2-gram / 归一化 / 停用词 → 要；
 *  k1 / b / tagTfWeight / weights / minScore / halfLife → 不要（只影响打分，索引仍正确）。
 *  版本对不上时索引自动重建 —— 见 §4.3.3 ④，**不许复用退出码 2**。
 *
 *  家在这里而不是 index.mjs：索引只是分词结果的投影，改口径的人改的是这个文件。
 *  常量留在 index.mjs，将来调分词的人压根不会想到去那里改它。 */
export const TOKENIZER_VERSION = 6;

/** ASCII 可打印（含空格，空格后面会被当分隔符切掉） */
const ASCII_RUN = /[\x20-\x7E]+/g;

/** CJK 字符：基本区 + 扩展A + 兼容区 + 假名 + 谚文 */
const CJK_CHAR = /[\u3040-\u30FF\u3400-\u4DBF\u4E00-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF]/;

/** ASCII token 分隔符：规格原文 [^A-Za-z0-9_\-.:\/] */
const ASCII_SEP = /[^A-Za-z0-9_\-.:\\/]/;

const MIN_ASCII_TOKEN = 2;

/**
 * 停用词。**只收「没主题信息」的那一层**，不动有实义的词。
 *
 * 为什么非有不可（M1c 拿 789 条真实记忆跑出来的）：查询「denoise 设多少」时，
 * 排第一的是一条讲计费的记忆（正文有「付多少买到多少额度」）—— 它只靠 `多少` 命中，
 * 却因为 `多少` 整库里出现得少（df 低 ⇒ IDF 高）拿了 0.820，把真正讲 denoise 的压下去。
 * **这不是阈值能修的**：分数算得没错，是这个词本身不该算分。
 *
 * 为什么要按**短语删除**而不是「过滤 2-gram」（第一版就错在这里）：
 * `做什么` 切成 `做什` + `什么`，只滤掉 `什么`，`做什` 还在，照样命中；
 * `设多少` 切成 `设多` + `多少`，滤掉 `多少` 后留下 `设多` 这个谁都看不懂的碎片，
 * 而它 df=0 ⇒ IDF 最高 ⇒ 反而成了"主题词"。**2-gram 会自己造垃圾，只能整词先删干净。**
 * 删除时替换成空格（不是空串）：这样 `参数怎么调` 删完是 `参数 调`，
 * 两段各自 2-gram，不会跨过删除处拼出 `数调` 这种假 token。
 */
const STOP_PHRASES = [
  // 三字（必须排在两字前面做最长匹配，否则「做什么」会被「什么」切一半）
  '做什么', '做完了', '是不是', '有没有', '能不能', '为什么', '什么时', '干什么',
  // 疑问
  '多少', '怎么', '怎样', '什么', '为何', '哪个', '哪些', '哪里', '如何', '是否',
  '几多', '能否', '可以', '哪天', '几点', '几号',
  // 时间（问"什么时候"的那一层，不是问内容）
  '今天', '明天', '昨天', '后天', '刚才', '现在', '之前', '以后', '当时',
  // 指代
  '这个', '那个', '这些', '那些', '这样', '那样', '这里', '那里', '这次', '那次',
  '上次', '下次', '哪些事',
  // 状态/存续（问"做没做完"这一层，答案在任务卡，不在记忆里）
  '已经', '还有', '我要', '要做', '做完', '完了', '事情', '一下', '一点',
  // 通用动词：它们出现在任何主题里，本身不指任何东西
  '开始', '结束', '出了', '问题', '情况', '原因',
  // 高频虚词
  '就是', '还是', '但是', '因为', '所以', '如果', '然后', '而且', '并且', '或者',
  '我们', '你们', '他们', '她们', '它们', '自己', '时候',
].sort((a, b) => b.length - a.length);

/** 最长匹配删除停用短语，替换成分隔符（空格）。 */
export function stripStops(text) {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  for (const p of STOP_PHRASES) {
    if (out.includes(p)) out = out.split(p).join(' ');
  }
  return out;
}

/** 英文停用词（ASCII 股走的是整词，不切 2-gram）：疑问词、助动词、代词与高频虚介词 */
const STOP_ASCII = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'have', 'will', 'are', 'was', 'were',
  'you', 'your', 'yours', 'but', 'not', 'can', 'should', 'would', 'could', 'there', 'their', 'theirs',
  'what', 'where', 'when', 'which', 'who', 'whom', 'whose', 'why', 'how',
  'did', 'does', 'doing', 'done', 'has', 'had', 'been', 'being',
  'about', 'into', 'onto', 'upon', 'over', 'under', 'above', 'after', 'before', 'between', 'during', 'through', 'without',
  'they', 'them', 'she', 'her', 'hers', 'him', 'his', 'its', 'our', 'ours', 'these', 'those',
  'than', 'then', 'here', 'just', 'only', 'also', 'very', 'more', 'most', 'some', 'such', 'other', 'much', 'many', 'each', 'both',
  'because', 'while', 'until', 'since', 'really', 'actually',
]);

/** 单字停用词：只用于「单字段退化成单字」那条路（多字段走 2-gram，不进这里） */
const SINGLE_STOP = new Set(['的', '了', '是', '在', '和', '与', '就', '也', '都', '而', '及', '或']);

/**
 * 极轻量英文词形归一（零依赖 Porter-lite，仅用于普通纯小写字母词 ≥5 位）：
 * 把 `painted→paint`、`visited→visit`、`hobbies→hobby`、`running→run`、`books→book` 归一，
 * **绝不触碰**硬标识、路径、数字、大小写混合或带下划线/连字符的代码标识符。
 */
function stemAsciiWord(w) {
  if (w.length < 4 || !/^[a-z]+$/.test(w)) return '';
  let s = w;
  if (s.length >= 5 && s.endsWith('ies')) {
    s = `${s.slice(0, -3)}y`;
  } else if (s.length >= 5 && s.endsWith('ied')) {
    s = `${s.slice(0, -3)}y`;
  } else if (s.length >= 6 && s.endsWith('ing')) {
    const base = s.slice(0, -3);
    // 去双写尾辅音：running → run, swimming → swim, planning → plan
    s = /([bcdfghjklmnpqrstvwxyz])\1$/.test(base) && base.length >= 4 ? base.slice(0, -1) : base;
  } else if (s.length >= 5 && s.endsWith('ed')) {
    const base = s.slice(0, -2);
    s = /([bcdfghjklmnpqrstvwxyz])\1$/.test(base) && base.length >= 4 ? base.slice(0, -1) : base;
  } else if (s.length >= 5 && (s.endsWith('ches') || s.endsWith('shes') || s.endsWith('xes') || s.endsWith('zes') || s.endsWith('sses'))) {
    s = s.slice(0, -2);
  } else if (s.length >= 4 && s.endsWith('s') && !s.endsWith('ss') && !s.endsWith('us') && !s.endsWith('is')) {
    s = s.slice(0, -1);
  }
  return s !== w && s.length >= 3 && !STOP_ASCII.has(s) ? s : '';
}

/**
 * 分词：返回 { ascii: string[], cjk: string[] }
 * ascii —— 按分隔符切开、长度 ≥ 2、转小写（普通英文词同时附带轻量词干）
 * cjk   —— 连续汉字段按 2-gram 切；单字段退化为单字本身（否则单字查询永远命中不了）
 */
export function splitTokens(text) {
  const ascii = [];
  const cjk = [];
  if (typeof text !== 'string' || !text) return { ascii, cjk };

  // 先整词删掉停用短语（换成分隔符），再切 —— 顺序不能反（原因见 STOP_PHRASES 上方）
  const cleaned = stripStops(text);

  // ---- ASCII 股：只扫 ASCII 可打印段 ----
  for (const run of cleaned.match(ASCII_RUN) ?? []) {
    for (const piece of run.split(new RegExp(ASCII_SEP.source, 'g'))) {
      if (piece.length < MIN_ASCII_TOKEN) continue;
      const low = piece.toLowerCase();
      if (STOP_ASCII.has(low)) continue;
      ascii.push(low);
      // 仅对纯小写普通英文词追加词干（保留原词 + 词干，不破坏精确匹配与硬标识）
      if (/^[a-z]{4,}$/.test(low)) {
        const stem = stemAsciiWord(low);
        if (stem) ascii.push(stem);
      }
      // 复合 token 额外索引拆分分量：文本写 `denoise0.6`、查询写 `denoise 0.6` 时
      // 两边的 token 集原本完全不相交（BM25 = 0，且不报任何错），靠这一条接上。
      // 分量只进倒排，不参与硬标识判定（硬标识在原文上跑，见 extractHardTokens）。
      //
      // 必须按「字母段 / 数字段」抽，不能按分隔符切：`denoise0.6` 按分隔符切只有
      // `denoise0` + `6`（后者短于 2 被丢），拿不到 `denoise`，等于没修。
      for (const sub of piece.match(/[A-Za-z]+|\d+(?:\.\d+)?/g) ?? []) {
        const s = sub.toLowerCase();
        if (s.length >= MIN_ASCII_TOKEN && s !== low) ascii.push(s);
      }
    }
  }

  // ---- CJK 股：按「连续 CJK 段」切，段内 2-gram ----
  let seg = '';
  const flush = () => {
    if (!seg) return;
    const chars = [...seg];
    if (chars.length === 1) {
      // 单字段退化成单字：`锁` `图` 这种查询要能命中。纯虚词单字（的/了/是/在）单列一张表。
      if (!SINGLE_STOP.has(chars[0])) cjk.push(chars[0]);
    } else {
      for (let i = 0; i + 1 < chars.length; i++) cjk.push(chars[i] + chars[i + 1]);
    }
    seg = '';
  };
  for (const ch of cleaned) {
    if (CJK_CHAR.test(ch)) {
      seg += ch;
    } else {
      // 任何非 CJK 字符（标点、空格、ASCII 字母）都断段。
      // 不能"中英文之间不断"：那样「参数abc图片」会把「数图」拼成一个假 2-gram，
      // 跨过英文词造出两头都命不中的垃圾 token。
      flush();
    }
  }
  flush();

  return { ascii, cjk };
}

/** token 集（去重，ASCII 与 CJK 合并到一个 Set） */
export function tokenSet(text) {
  const { ascii, cjk } = splitTokens(text);
  return new Set([...ascii, ...cjk]);
}

/**
 * 是否是硬标识（值得给加成的 token）
 * 含分隔符 / 全大写缩写 / BV 号 / UUID / 4 位以上纯数字 / exit code N
 */
export function isHardToken(tok) {
  if (typeof tok !== 'string' || !tok) return false;
  if (/[\/\\:._-]/.test(tok)) return true;
  if (/^[A-Z]{2,}$/.test(tok)) return true;
  if (/^BV[0-9A-Za-z]{10}$/.test(tok)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tok)) return true;
  if (/^\d{4,}$/.test(tok)) return true;
  return false;
}

/**
 * 时间表达式：`2026年3月` / `2023-04-27` / `2026/03`。
 *
 * 单独拿出来是为了**先划区间、再抽标识**：年份和日期是「数值」，不是「标识」。
 * 它们本来就靠时间衰减参与排序，再当一次硬标识就是重复计权。
 */
const TIME_EXPR_RE = /(?:19|20)\d{2}\s*年(?:\s*\d{1,2}\s*月)?(?:\s*\d{1,2}\s*[日号])?|(?:19|20)\d{2}[-/]\d{1,2}(?:[-/]\d{1,2})?/g;

/**
 * 从查询原文里抽硬标识候选（在原文上跑正则，不依赖分词结果）
 * 这样 `exit code 5` 这种被空格切开的东西也抓得到。
 *
 * **落时间表达式区间里的匹配一律不算**（P7-3）。教训：
 * `回顾 2023-04-27 那天…` 会被 `\b\d{4,}\b` 拆出 `2023`/`04`/`27`，`2023年` 里的 `2023` 同理。
 * 一旦年份成了硬标识，`missingHardTokens` 就会要求条目正文里也出现 `2026` ——
 * 可时间事实存在 created 字段里，正文根本没有年份，于是「2026年我喝什么咖啡」被判 low、
 * 正确答案被误杀。年份该由时间衰减管，不归这条规则管。
 */
export function extractHardTokens(rawText) {
  const out = new Set();
  if (typeof rawText !== 'string' || !rawText) return out;

  const timeSpans = [];
  for (const m of rawText.matchAll(TIME_EXPR_RE)) {
    timeSpans.push([m.index, m.index + m[0].length]);
  }
  const inTimeExpr = (i) => timeSpans.some(([s, e]) => i >= s && i < e);

  const patterns = [
    /[A-Za-z]:[\\/][^\s"'<>|，。；、）】]*/g,          // Windows 路径 /tmp/a
    // 绝对路径：盘符（/tmp）、相对前缀（./a、../b）、多段 POSIX（/usr/local/bin）
    // 裸 `/` 不算——`and/or` 会切出假路径 `/or`，所以 POSIX 分支要求至少两段
    /(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|\/(?:[\w.-]+\/)+)[^\s"'<>|，。；、）】]*/g,
    // 带扩展名的多段相对路径：work/95-本地出图.md、src/bridge.js
    // 扩展名必须字母开头，否则 `0.6/1.5` 会被整段当成路径
    /[\w\u4e00-\u9fff.-]+(?:[\\/][\w\u4e00-\u9fff.-]+)+\.[A-Za-z][A-Za-z0-9]{0,7}\b/g,
    /BV[0-9A-Za-z]{10}/g,                              // B 站 BV 号
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    /exit\s*code\s*\d+/gi,                             // exit code 1
    /\b[A-Z]{2,}\b/g,                                  // 全大写缩写
    // 字母数字混合的精确标识：4SAPI、qwen3、SDXL2、denoise0.6（这条抓的是「没有分隔符」的那种，
    // 带分隔符的由上面几条管）。要求的格式是「至少一个字母 + 至少一个数字 + 总长 ≥4」——
    // `v4`（长度 2）和 `0.60`（没字母）都会被排除，否则普通数字全成了硬标识。
    /\b(?=[A-Za-z0-9]*[A-Za-z])(?=[A-Za-z0-9]*\d)[A-Za-z0-9]{4,}\b/g,
    /\b[A-Za-z0-9_]+(?:[._\-\/][A-Za-z0-9_]+)+\b/g,    // 含分隔符的复合词 denoise0.6 / node_modules
    /\b\d{4,}\b/g,                                     // 长数字（群号、端口、时间戳）
  ];
  for (const re of patterns) {
    for (const m of rawText.matchAll(re)) {
      const t = m[0].trim();
      if (!t) continue;
      // 纯小数（0.8 / 1.5 / 2.1）不是标识，是数值。它会被「含分隔符的复合词」那条规则抓进来
      // （`.` 是允许的分隔符），一旦当上硬标识，含 `0.8-1.6` 的价格记录就能靠整词命中
      // 拿到豁免权，绕过主题筛 —— 实测里它把「denoise 0.8」的正确答案压到了第 5。
      if (/^\d+(?:\.\d+)+$/.test(t)) continue;
      // 时间表达式内的匹配（年份、月日、整段日期）不是标识 —— 见 TIME_EXPR_RE 的说明
      if (inTimeExpr(m.index)) continue;
      out.add(t);
    }
  }
  return out;
}

function isAlnumChar(ch) {
  return ch !== '' && ch !== undefined && /[A-Za-z0-9]/.test(ch);
}

/**
 * 整词匹配：needle 在 hay 里出现，且前后都不是字母数字。
 * 大小写敏感（技术词大小写有意义；宁可漏加一次权，也不误加把无关条目顶上来）。
 */
export function containsWholeToken(hay, needle) {
  if (typeof hay !== 'string' || typeof needle !== 'string' || !needle) return false;
  let i = hay.indexOf(needle);
  while (i >= 0) {
    const before = i === 0 ? '' : hay[i - 1];
    const after = hay[i + needle.length];
    if (!isAlnumChar(before) && !isAlnumChar(after)) return true;
    i = hay.indexOf(needle, i + 1);
  }
  return false;
}

/** 条目里是否有任一硬标识整词命中 */
export function hasHardHit(itemText, hardTokens) {
  for (const t of hardTokens) {
    if (containsWholeToken(itemText, t)) return true;
  }
  return false;
}

/**
 * 命中的硬标识列表（不是布尔）。
 * hasHardHit 只答"有没有"，打分层要按「命中了哪些」算通用度折扣 —— 见 salience.mjs。
 * 两个函数共用 containsWholeToken，不要各写一份匹配逻辑。
 */
export function hardHits(itemText, hardTokens) {
  const out = [];
  for (const t of hardTokens) {
    if (containsWholeToken(itemText, t)) out.push(t);
  }
  return out;
}

/** 写库前的归一化（只用于算 hash 与近重复，不改原文） */
export function normalizeForHash(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\uFF01-\uFF5E]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
    .replace(/\u3000/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sha1(text) {
  return createHash('sha1').update(text, 'utf8').digest('hex');
}

/** 归一化后的文本指纹 */
export function textFingerprint(text) {
  return sha1(normalizeForHash(text));
}
