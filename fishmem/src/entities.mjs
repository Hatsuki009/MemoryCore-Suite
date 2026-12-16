// memorycore/src/entities.mjs —— 轻量中英实体槽位抽取与相对时间绝对化（P10，纯本地零依赖）
//
// 职责：
//   1. 入库增强（enrichDraftForWrite）：在不修改原文的前提下，将相对时间（昨天/上周/last month）
//      结合参考日期换算成绝对日期锚点，并提取核心专有实体补入 tags（放大 BM25F-lite 2x tags 权重）。
//   2. 索引/桥接实体抽取（extractEntities）：供 entity-bridge.mjs 构建轻量纯文件 1-hop 实体共现倒排。

const SYSTEM_TAG_RE = /^(?:D\d+:\d+|persona:|来源:|自动抽取|import-card|eval|auto-extract)/i;
const ISO_DATE_RE = /\b(20\d{2}|19\d{2})[-/](0?[1-9]|1[0-2])(?:[-/](0?[1-9]|[12]\d|3[01]))?\b/g;
const ZH_DATE_RE = /(20\d{2}|19\d{2})年(0?[1-9]|1[0-2])月(?:(0?[1-9]|[12]\d|3[01])[日号])?/g;

const MONTHS = {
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
};

const EN_STOP = new Set([
  'the', 'this', 'that', 'these', 'those', 'there', 'here', 'what', 'when', 'where', 'which', 'who', 'whom', 'whose', 'why', 'how',
  'and', 'but', 'for', 'nor', 'not', 'yet', 'with', 'from', 'into', 'about', 'after', 'before', 'over', 'under', 'between', 'through',
  'have', 'has', 'had', 'been', 'being', 'were', 'was', 'are', 'will', 'would', 'could', 'should', 'must', 'might', 'can', 'may',
  'just', 'really', 'very', 'also', 'well', 'yeah', 'yes', 'nope', 'sure', 'okay', 'hey', 'hello', 'wow', 'aww', 'oh', 'ugh', 'hmm',
  'thanks', 'thank', 'sorry', 'please', 'great', 'good', 'nice', 'cool', 'awesome', 'amazing', 'happy', 'glad', 'love', 'like', 'know',
  'think', 'feel', 'want', 'need', 'going', 'doing', 'getting', 'making', 'taking', 'looking', 'trying', 'working', 'having', 'saying',
  'told', 'said', 'asked', 'went', 'came', 'made', 'took', 'gave', 'got', 'did', 'does', 'done', 'doing', 'some', 'many', 'much', 'more',
  'most', 'other', 'another', 'each', 'every', 'both', 'few', 'any', 'all', 'only', 'even', 'still', 'back', 'then', 'than', 'now',
  'today', 'yesterday', 'tomorrow', 'last', 'next', 'week', 'month', 'year', 'years', 'days', 'time', 'times', 'day', 'night', 'morning',
  'afternoon', 'evening', 'weekend', 'tonight', 'soon', 'later', 'always', 'never', 'often', 'sometimes', 'maybe', 'probably', 'actually',
  'definitely', 'totally', 'super', 'pretty', 'quite', 'little', 'long', 'short', 'right', 'left', 'best', 'better', 'first', 'second',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'january', 'february', 'march', 'april', 'june', 'july', 'august', 'september', 'october', 'november', 'december',
  'image', 'photo', 'picture', 'looks', 'sounds', 'thing', 'things', 'stuff', 'something', 'anything', 'nothing', 'everything', 'someone',
  'anyone', 'everyone', 'people', 'person', 'friend', 'friends', 'family', 'life', 'home', 'work', 'place', 'way', 'kind', 'sort', 'part',
  'lot', 'lots', 'bit', 'much', 'such', 'same', 'own', 'still', 'again', 'too', 'very', 'been', 'they', 'them', 'their', 'ours', 'your',
  'yours', 'mine', 'hers', 'himself', 'herself', 'myself', 'yourself', 'itself', 'our', 'her', 'his', 'its', 'you', 'she', 'him', 'who',
]);

const ZH_STOP = new Set([
  '用户', '助手', '系统', '问题', '今天', '昨天', '明天', '现在', '时候', '东西', '事情', '大家', '自己', '什么', '怎么', '为什么',
  '可以', '应该', '需要', '已经', '还是', '或者', '因为', '所以', '但是', '不过', '如果', '然后', '就是', '不是', '没有', '一个', '一些',
]);

const pad2 = (n) => String(n).padStart(2, '0');
const fmtYmd = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
const fmtYm = (d) => `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;

/**
 * 解析多种常见参考日期格式（ISO、Date、时间戳、LoCoMo 风格英文日期、中文年月日）。
 * 解析失败返回 null，永不抛。
 */
function parseReferenceDate(ref) {
  if (!ref) return null;
  if (ref instanceof Date) return Number.isFinite(ref.getTime()) ? ref : null;
  if (typeof ref === 'number' && Number.isFinite(ref)) return new Date(ref);
  const s = String(ref).trim();
  if (!s) return null;

  // ISO / YYYY-MM-DD
  const iso = /\b(20\d{2}|19\d{2})[-/](0?[1-9]|1[0-2])[-/](0?[1-9]|[12]\d|3[01])\b/.exec(s);
  if (iso) {
    return new Date(Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3])));
  }
  // LoCoMo 风格：`1:56 pm on 8 May, 2023` 或 `8 March, 2025`
  const enDmy = /\b(0?[1-9]|[12]\d|3[01])\s+([A-Za-z]+),?\s+(20\d{2}|19\d{2})\b/.exec(s);
  if (enDmy) {
    const mon = MONTHS[enDmy[2].toLowerCase()];
    if (mon) return new Date(Date.UTC(Number(enDmy[3]), mon - 1, Number(enDmy[1])));
  }
  // 美式英文：`May 8, 2023`
  const enMdy = /\b([A-Za-z]+)\s+(0?[1-9]|[12]\d|3[01]),?\s+(20\d{2}|19\d{2})\b/.exec(s);
  if (enMdy) {
    const mon = MONTHS[enMdy[1].toLowerCase()];
    if (mon) return new Date(Date.UTC(Number(enMdy[3]), mon - 1, Number(enMdy[2])));
  }
  // 中文：`2026年12月5日`
  const zh = /(20\d{2}|19\d{2})年(0?[1-9]|1[0-2])月(0?[1-9]|[12]\d|3[01])[日号]?/.exec(s);
  if (zh) {
    return new Date(Date.UTC(Number(zh[1]), Number(zh[2]) - 1, Number(zh[3])));
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t) : null;
}

/**
 * 将文本中的相对时间结合参考日期归一化为绝对日期锚点（YYYY-MM-DD / YYYY-MM / YYYY）。
 * 同时提取文本内已有的绝对日期锚点；不篡改原文。
 */
export function normalizeRelativeDates(text, refDate = null) {
  const s = String(text ?? '');
  const out = new Set();

  // 1. 提取文内已有绝对日期
  for (const m of s.matchAll(ISO_DATE_RE)) {
    const y = m[1];
    const mo = pad2(Number(m[2]));
    out.add(m[3] ? `${y}-${mo}-${pad2(Number(m[3]))}` : `${y}-${mo}`);
  }
  for (const m of s.matchAll(ZH_DATE_RE)) {
    const y = m[1];
    const mo = pad2(Number(m[2]));
    out.add(m[3] ? `${y}-${mo}-${pad2(Number(m[3]))}` : `${y}-${mo}`);
  }
  // 英文 `May 2023` / `8 May, 2023`
  const enMonthYearRe = /\b(?:(0?[1-9]|[12]\d|3[01])\s+)?(January|February|March|April|May|June|July|August|September|October|November|December),?\s+(20\d{2}|19\d{2})\b/gi;
  for (const m of s.matchAll(enMonthYearRe)) {
    const mon = MONTHS[m[2].toLowerCase()];
    if (!mon) continue;
    out.add(m[1] ? `${m[3]}-${pad2(mon)}-${pad2(Number(m[1]))}` : `${m[3]}-${pad2(mon)}`);
  }

  // 2. 结合参考日期换算相对时间
  const ref = parseReferenceDate(refDate) || parseReferenceDate(s.slice(0, 60));
  if (ref) {
    const shiftDays = (delta) => {
      const d = new Date(ref.getTime());
      d.setUTCDate(d.getUTCDate() + delta);
      return fmtYmd(d);
    };
    const shiftMonths = (delta) => {
      const d = new Date(Date.UTC(ref.getUTCFullYear(), ref.getUTCMonth() + delta, 1));
      return fmtYm(d);
    };

    if (/\byesterday\b|昨天|昨日/i.test(s)) out.add(shiftDays(-1));
    if (/\bday before yesterday\b|前天/i.test(s)) out.add(shiftDays(-2));
    if (/\btomorrow\b|明天|明日/i.test(s)) out.add(shiftDays(1));
    if (/\blast\s+week\b|上周|上星期/i.test(s)) out.add(shiftDays(-7));
    if (/\bnext\s+week\b|下周|下星期/i.test(s)) out.add(shiftDays(7));
    if (/\blast\s+month\b|上个月|上月/i.test(s)) out.add(shiftMonths(-1));
    if (/\bnext\s+month\b|下个月|下月/i.test(s)) out.add(shiftMonths(1));
    if (/\blast\s+year\b|去年/i.test(s)) out.add(String(ref.getUTCFullYear() - 1));
    if (/\bnext\s+year\b|明年/i.test(s)) out.add(String(ref.getUTCFullYear() + 1));
  }

  return [...out];
}

/**
 * 从文本与显式标签中提取高区分度实体锚点（全小写规范化，去重）。
 * 供入库增强与 1-hop 实体共现桥接共同使用。
 */
export function extractEntities(text, tags = []) {
  const out = new Set();
  const add = (raw) => {
    const clean = String(raw ?? '')
      .trim()
      .replace(/^["'「」《》【】()（）[\].,!?;:]+|["'「」《》【】()（）[\].,!?;:]+$/g, '')
      .toLowerCase();
    if (!clean || clean.length < 2 || clean.length > 48) return;
    if (/^\d+$/.test(clean)) return; // 纯数字太泛（日期由 YYYY-MM 处理）
    if (EN_STOP.has(clean) || ZH_STOP.has(clean)) return;
    out.add(clean);
  };

  // 1. 显式业务 tags（排除系统标签与对话行号）
  for (const t of Array.isArray(tags) ? tags : []) {
    const s = String(t ?? '').trim();
    if (!s || SYSTEM_TAG_RE.test(s)) continue;
    add(s);
  }

  const rawText = String(text ?? '');
  // 去掉行首时间戳 `[...]` 与 `Speaker: ` 说话人前缀，避免把日期格式词和说话人反复抽成噪声
  const body = rawText
    .replace(/^\[[^\]]{4,40}\]\s*/, '')
    .replace(/^[A-Za-z0-9_\u4e00-\u9fff]{1,20}:\s*/, '');

  // 2. 英文专有双词短语（如 Pottery Class, Sunrise Yoga, New York, Pride Parade）
  const properPhraseRe = /\b([A-Z][a-zA-Z0-9'-]{1,20}(?:\s+[A-Z][a-zA-Z0-9'-]{1,20}){1,2})\b/g;
  for (const m of body.matchAll(properPhraseRe)) {
    const phrase = m[1].trim();
    const parts = phrase.split(/\s+/);
    if (parts.every((p) => !EN_STOP.has(p.toLowerCase()))) {
      add(phrase);
    }
  }

  // 3. 英文高信息实词与专有名词（全大写缩写如 LGBTQ/NASA/SQL、驼峰/带连字符技术词如 bge-m3/DeepSeek、以及长度 ≥ 4 的实词）
  const enWordRe = /\b[A-Za-z][A-Za-z0-9_.-]{1,32}\b/g;
  for (const m of body.matchAll(enWordRe)) {
    const w = m[0];
    const lw = w.toLowerCase();
    if (EN_STOP.has(lw)) continue;
    const isAcronym = /^[A-Z]{2,8}$/.test(w);
    const isTech = /[0-9_.-]/.test(w) || /[a-z][A-Z]/.test(w);
    const isLongContent = lw.length >= 4 && /^[a-z]+$/.test(lw);
    if (isAcronym || isTech || isLongContent) {
      // 轻度英文复数/所有格词干归一，避免 painting / paintings 断桥
      const stem = lw.endsWith("'s")
        ? lw.slice(0, -2)
        : lw.length >= 6 && lw.endsWith('ies')
          ? `${lw.slice(0, -3)}y`
          : lw.length >= 5 && lw.endsWith('s') && !lw.endsWith('ss') && !lw.endsWith('us') && !lw.endsWith('is')
            ? lw.slice(0, -1)
            : lw;
      add(stem);
    }
  }

  // 4. 中文引号 / 书名号内明确实体（如「大肥鱼」、《三体》）
  const zhQuotedRe = /[「《【"]([^」》】"\n]{2,20})[」》】"]/g;
  for (const m of body.matchAll(zhQuotedRe)) {
    add(m[1]);
  }

  // 5. 中文 2~4 字连续名词段（作为辅助实体锚点，高频泛词会在 entity-bridge 的 DF 闸门自动过滤）
  const zhRuns = body.match(/[\u4e00-\u9fff]{2,12}/g) || [];
  for (const run of zhRuns) {
    if (run.length <= 4) {
      add(run);
    } else {
      // 对较长中文连续段抽首尾及 2-3 字切块（保留关键专名，避免整句当实体）
      for (let i = 0; i + 2 <= Math.min(run.length, 10); i += 2) {
        add(run.slice(i, i + 2));
      }
    }
  }

  // 6. 绝对日期锚点（YYYY-MM-DD / YYYY-MM）
  for (const d of normalizeRelativeDates(rawText, null)) {
    if (d.length >= 7) out.add(d);
  }

  return [...out];
}

/**
 * 入库轻量增强：将绝对日期锚点与高区分度实体补进 draft.tags（绝不修改 draft.text）。
 *
 * @param {{text: string, tags?: string[]}} draft
 * @param {{referenceDate?: string|Date|number, maxAddedTags?: number, maxTotalTags?: number}} [opts]
 */
export function enrichDraftForWrite(draft, opts = {}) {
  const baseTags = Array.isArray(draft?.tags) ? draft.tags.map((t) => String(t).trim()).filter(Boolean) : [];
  const maxAdded = Number.isInteger(opts.maxAddedTags) ? opts.maxAddedTags : 4;
  const maxTotal = Number.isInteger(opts.maxTotalTags) ? opts.maxTotalTags : 10;
  const seen = new Set(baseTags.map((t) => t.toLowerCase()));
  const added = [];

  const pushTag = (t) => {
    if (added.length >= maxAdded || baseTags.length + added.length >= maxTotal) return;
    const key = String(t || '').trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    added.push(String(t).trim());
  };

  // 1. 优先补绝对日期锚点（相对时间转绝对日期）
  const dates = normalizeRelativeDates(draft?.text || '', opts.referenceDate);
  for (const d of dates) pushTag(d);

  // 2. 补充文本中的高区分度实体（书名号/引号、英文专名短语、技术标识）
  const raw = String(draft?.text || '');
  for (const m of raw.matchAll(/[「《【"]([^」》】"\n]{2,18})[」》】"]/g)) pushTag(m[1]);
  for (const m of raw.matchAll(/\b([A-Z][a-zA-Z0-9'-]{1,18}(?:\s+[A-Z][a-zA-Z0-9'-]{1,18}){1,2})\b/g)) {
    const parts = m[1].split(/\s+/);
    if (parts.every((p) => !EN_STOP.has(p.toLowerCase()))) pushTag(m[1]);
  }
  for (const m of raw.matchAll(/\b([A-Za-z][A-Za-z0-9_.-]*[0-9_-][A-Za-z0-9_.-]*|[A-Z]{2,8})\b/g)) {
    if (!EN_STOP.has(m[1].toLowerCase())) pushTag(m[1]);
  }

  return {
    ...draft,
    tags: [...baseTags, ...added],
    addedTags: added,
  };
}
