// memorycore/src/inject.mjs —— 配额、截断、去重、渲染、重复窗口
// 规格：memory/sub/99f-注入协议.md §5.1–§5.3
//
// 铁律：阈值优先于 floor —— floor 只从「已过阈值的 work」里取，不足就少给，不硬凑。

import { textFingerprint } from './text.mjs';

export const DEFAULT_QUOTA = {
  maxItems: 8,
  maxChars: 1000,
  workFloor: 2,
  repeatWindow: 5,
  taskMaxLines: 5,
};

/**
 * 注入预算分档表（2026-11-28，抄 DSH-Mem0 + dsh-strata 的 `strataBudget`）。
 *
 * 为什么要有这个：主人原话「上下文快满时仍在塞 1000 字，等于加速压缩」。
 * 静态上限 `maxChars` 只管"最多给多少"，不管"现在还剩多少地方" ——
 * 上下文已经 90% 时还给 1000 字，模型要么压缩掉旧历史（丢真相），
 * 要么把这次注入也压掉（白花检索的钱）。分档表补的就是这个：**越满给得越少**。
 *
 * ⚠ 对方给的是「正常给满、过 65% 减半、超紧时最多 512」—— 那个 512 的单位是 **token**，
 *   我们这套的单位是**字**。照抄会得到一个反向激励：紧档 512 字 > 半额档 500 字，
 *   「上下文越紧」反而「塞得越多」。所以按同一比例折成字，第三档取 300。
 *   （注：config 校验会拦住任何"后一档 maxChars 比前一档大"的配置，防的就是这一类手滑。）
 *
 * 第一档 atRatio 必须是 0 —— 否则 ratio=0（不知道占用率）时会落到 fallback，
 * 预算就变成"看调用方心情"，而默认路径必须与加这个功能之前完全一致。
 */
export const DEFAULT_BUDGET_TIERS = [
  { atRatio: 0, maxChars: DEFAULT_QUOTA.maxChars },
  { atRatio: 0.65, maxChars: 500 },
  { atRatio: 0.85, maxChars: 300 },
];

/**
 * 按上下文占用比例挑这一轮的 maxChars。纯函数，不读盘、不读时钟。
 *
 * 取「atRatio ≤ usageRatio 的最后一档」，不是"最近的一档"——
 * 分档表是累计的阈值（过了 0.65 就一直算半额，直到过了 0.85 才再降）。
 *
 * 三种情况回落 fallbackMaxChars（= `inject.maxChars`），也就是"和以前一样：
 *   · usageRatio 不是有限数（调用方没给 / 给坏了）—— 不猜占用率，给满额
 *   · 分档表空/不是数组 —— 配置坏了不该让注入变少（少给记忆的代价更贵）
 *   · 没有任何一档命中（第一档 atRatio > 0，说明表写错了）
 *
 * @param {number} usageRatio 上下文占用比例 0~1（超出范围按端点夹住）
 * @param {Array<{atRatio:number,maxChars:number}>} [tiers]
 * @param {number} [fallbackMaxChars]
 * @returns {number} 这一轮该用的字符上限
 */
export function budgetForContext(usageRatio, tiers = DEFAULT_BUDGET_TIERS, fallbackMaxChars = DEFAULT_QUOTA.maxChars) {
  const fallback = Number.isFinite(fallbackMaxChars) && fallbackMaxChars > 0
    ? Math.floor(fallbackMaxChars)
    : DEFAULT_QUOTA.maxChars;

  const ratio = Number(usageRatio);
  if (!Number.isFinite(ratio)) return fallback;

  const list = Array.isArray(tiers) ? tiers : [];
  if (!list.length) return fallback;

  const r = Math.min(1, Math.max(0, ratio));
  // 防御性排序：config 校验已经保证升序，但纯函数不该依赖调用方的纪律
  const sorted = [...list]
    .filter((t) => t && Number.isFinite(t.atRatio) && Number.isFinite(t.maxChars) && t.maxChars > 0)
    .sort((a, b) => a.atRatio - b.atRatio);
  if (!sorted.length) return fallback;

  let picked = null;
  for (const t of sorted) {
    if (t.atRatio <= r) picked = t;
    else break;
  }
  return picked ? Math.floor(picked.maxChars) : fallback;
}

/** 组内顺序：work 在前 */
const GROUP_ORDER = ['work', 'style', 'skill', 'life'];
const WORK = 'work';

/** medium 档的块首标注（规格 §4.5：medium 照常注入，但要标「不太确定」） */
export const UNCERTAIN_NOTE = '（以下记忆不太确定，可能对不上，别当定论用）';

/**
 * 块尾说明。目录名是渲染契约的一部分、不是数据路径，但仍允许被 config 覆盖 ——
 * 「代码里不许出现写死路径」这条铁律不给自己留例外。
 */
export const DEFAULT_TAIL =
  '（细节在 work/ 与 life/ 分册，要展开就翻；这些是顺着话头想起来的，不是全部）';

function charsOf(items) {
  return items.reduce((s, it) => s + [...(it.text ?? '')].length, 0);
}

/**
 * 取前 maxItems 条，并保证其中 work 至少 workFloor 条（只从已过阈值的里补）。
 * @param {Array<{id:string,text:string,kind:string,score:number}>} ranked 已按分数降序、已过阈值
 */
export function applyQuota(ranked, quota = {}) {
  const { maxItems, workFloor } = { ...DEFAULT_QUOTA, ...quota };
  const picked = ranked.slice(0, maxItems);

  let workCount = picked.filter((it) => it.kind === WORK).length;
  if (workCount < workFloor) {
    const outside = ranked.slice(maxItems).filter((it) => it.kind === WORK);
    for (const extra of outside) {
      if (workCount >= workFloor) break;
      // 挤掉 picked 里分数最低的非 work；没有可挤的就停（不硬凑）
      let victimIdx = -1;
      for (let i = picked.length - 1; i >= 0; i--) {
        if (picked[i].kind !== WORK) { victimIdx = i; break; }
      }
      if (victimIdx < 0) break;
      picked[victimIdx] = extra;
      workCount++;
    }
    picked.sort((a, b) => b.score - a.score);
  }
  return picked;
}

/**
 * 字数截断：先砍 life，再砍 work，但绝不砍到 0 条。
 */
export function trimByChars(items, maxChars = DEFAULT_QUOTA.maxChars) {
  let cur = [...items];
  if (charsOf(cur) <= maxChars) return cur;

  for (const kindToCut of ['life', 'style', 'skill', 'work']) {
    while (cur.length > 1 && charsOf(cur) > maxChars) {
      // 从分数最低的那条开始砍
      let victimIdx = -1;
      for (let i = cur.length - 1; i >= 0; i--) {
        if (cur[i].kind === kindToCut) { victimIdx = i; break; }
      }
      if (victimIdx < 0) break;
      cur = cur.filter((_, i) => i !== victimIdx);
    }
    if (charsOf(cur) <= maxChars) break;
  }
  return cur;
}

/**
 * 去重：同 id 或同文本指纹只留分数最高的一条。
 *
 * 契约不靠调用方：内部先按 score 降序稳定排序再取第一个。写成「第一个遇到的
 * 就是最高分」等于把「入参已降序」当成前置条件，而那个条件写在注释里、测不到，
 * M1b 一次误传未排序数组就会静默留下低分副本。
 */
export function dedupeItems(items) {
  const sorted = [...(items ?? [])].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const seenIds = new Set();
  const seenHash = new Set();
  const out = [];
  for (const it of sorted) {
    const h = textFingerprint(it.text ?? '');
    if (seenIds.has(it.id) || seenHash.has(h)) continue;
    seenIds.add(it.id);
    seenHash.add(h);
    out.push(it);
  }
  return out;
}

/**
 * 重复窗口：最近 window 轮（= 最近 window 次 inject 调用）里给过的 id，本轮不再给。
 * 状态不在内存里 —— 由调用方从 inject 日志最后 window 行读出来传进来。
 * @param {string[]} blockedIds 最近 window 轮给过的 id
 */
export function filterRepeatWindow(items, blockedIds) {
  const blocked = new Set(blockedIds ?? []);
  return items.filter((it) => !blocked.has(it.id));
}

/**
 * 从 inject 日志行里取「最近 window 轮的 id 集合」。
 * 每行形如 { ids: [...] }；空结果的轮也算一轮，所以调用方必须为空结果也写行。
 * @param {Array<{ids?:string[]}>} logLines 按时间升序
 */
export function recentWindowIds(logLines, window = DEFAULT_QUOTA.repeatWindow) {
  const recent = (logLines ?? []).slice(-window);
  const set = new Set();
  for (const line of recent) {
    for (const id of line?.ids ?? []) set.add(id);
  }
  return set;
}

/**
 * 渲染成可直接拼进 prompt 的文本块。
 * 不带 id；某组为空不输出该组标题；全空整段不输出。
 *
 * @param {Array<{text:string,kind:string}>} items
 * @param {'high'|'medium'|'low'} confidence 只认 high/medium；medium 在块首加一行不确定标注。
 *   low 不渲染（调用方应给空数组），但传进来也照常渲染——判定归 score.mjs。
 * @param {{tail?:string}} [opts] tail 覆盖尾行（默认提到 work/ 与 life/ 两个目录名）
 */
export function renderBlock(items, confidence = 'high', opts = {}) {
  if (!items || items.length === 0) return '';

  const groups = new Map();
  for (const it of items) {
    const g = groups.get(it.kind) ?? [];
    g.push(it);
    groups.set(it.kind, g);
  }

  const parts = [];
  if (confidence === 'medium') parts.push(UNCERTAIN_NOTE);

  const includeEvidence = opts.includeEvidence === true;
  const pushItem = (it) => {
    parts.push(`- ${it.text}`);
    if (includeEvidence && typeof it.evidence === 'string' && it.evidence.trim()) {
      const ev = it.evidence.trim();
      if (!String(it.text ?? '').includes(ev.slice(0, Math.min(20, ev.length)))) {
        parts.push(`  ↳ 原话：${ev}`);
      }
    }
  };

  const workItems = groups.get('work') ?? [];
  if (workItems.length) {
    parts.push('【想起·工作】');
    for (const it of workItems) pushItem(it);
  }

  const lifeItems = GROUP_ORDER.filter((k) => k !== 'work')
    .flatMap((k) => groups.get(k) ?? []);
  if (lifeItems.length) {
    parts.push('【想起·日常】');
    for (const it of lifeItems) pushItem(it);
  }

  if (!parts.length) return '';

  parts.push(opts.tail ?? DEFAULT_TAIL);
  return parts.join('\n');
}
