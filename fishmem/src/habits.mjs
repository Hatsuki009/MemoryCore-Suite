// memorycore/src/habits.mjs —— 习惯层（P9，触发条件 → 动作，每轮必带）
//
// 为什么要有这一层：
//   事实库回答「参数是多少」，叙事库回答「我们之前做到哪了」，示范库回答「这种场合用什么口气」，
//   任务卡回答「这件事现在做到哪」。四者都不是「**不许再犯的那几条**」——
//   「跟主人日常聊 → 一行说完，不换行，不用句号」这种话，写成事实会被检索门槛筛掉，
//   写成示范又只是一条样本（样本可以被学歪），写成任务卡它又不是任务。
//   而它恰恰是人**再三叮嘱过**、忘了就会立刻掉分的那几条。所以单独一层：
//   短、硬、无条件、每轮必带 —— 它不参与打分，也不需要被"召回"，它就是规矩。
//
// 为什么是 `<库根>/habits.md` 而不是塞进 nodes.jsonl：
//   ① 习惯没有 id 段位、没有墓碑、不参与 archive，也没有"被引用"这回事 ——
//      混进 nodes 会白占 usegate 的有用率分母（示范库开头同一条理由）。
//   ② 它是**人**写的东西：手改一行的成本必须等于打开编辑器改一行。
//      jsonl 手改要转义引号，改坏了就是坏行；md 改坏了最多是多一条怪习惯，看得见。
//   ③ 上限 20 条 / 600 字是硬约束。md 一眼能数清，jsonl 数不清。
//
// 为什么读写是**两条**代码路径（这是这一层最容易做错的地方）：
//   · 写（addHabit）超限 → **拒写**并报错，让人自己删减。沉默截尾是最坏的选择：
//     人会以为"我加上了"，而实际生效的是一份被砍过的规矩，且没有任何地方记着砍过。
//   · 读（listHabits / buildHabitsBlock）超限 → **原样全注入** + 一行 `⚠` 警告。
//     手改文件的人绕过了一切闸；此时能做的只有"照他写的做，并告诉他已超限"。
//     读侧如果也拦，表现就是"我写的习惯怎么没生效"，而这层本来就是为了防这种事。
//   两条路径的判据一致（同一份 `overLimit`），动作相反 —— 别把它们合成一个函数。
//
// 为什么 default 用 `<库根>/habits.md`、其余角色用 `<库根>/personas/<id>/habits.md`：
//   与永久档 / 示范库同一套分居规则（personas.mjs、exemplars.mjs）。**隔离是路径级的**：
//   `shareFacts: false` 的角色只可能读到自己的 `personas/<id>/habits.md`，
//   这个文件不存在时它就是没有习惯 —— 绝不会"回落到默认库"把别人的规矩安到它头上。
//   路径清洗一律走 `normalizePersonaId`（`..`、`/`、大写、中文、超长一律洗成 `''`），
//   不自己写一套 —— 一个能穿出库根的 id 就等于任意文件写。
//
// ⚠ 铁律：**旁路永不抛**。读/写都在注入热路径旁边跑（studio 每轮 assembleContext、
//   插件每轮开轮），文件抖一下不能让聊天起不来（与 personas.mjs、exemplars.mjs 同一纪律）。

import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DEFAULT_PERSONA_ID, normalizePersonaId } from './personas.mjs';

/** 角色分居目录（与 personas.mjs / exemplars.mjs 同名同义）。 */
const DIR_REL = 'personas';
/** 习惯层的文件名。两层（default / 自定义角色）共用这一个名字。 */
const FILE_NAME = 'habits.md';

/**
 * 文件头。**只在新建文件时写一次**，之后原样保留 —— 它是给手改的人看的格式说明。
 * 头里那三个数字（20 / 20 条 / 600 字）必须与下面 DEFAULTS 一致，
 * 否则人手看的是 20、代码拦的是别的数，报错时怎么也对不上。
 */
const HEADER = '# 习惯层（触发条件 → 动作，每轮必带，硬上限 20 条 / 600 字）';

/** 注入块的块头。固定，不随内容变 —— 变了就等于换了一层，模型对它的话感会漂。 */
const BLOCK_HEAD = '【执行习惯 · 出话前逐条照做】';

/** 只认这三个作用域：`all` 一律带，`chat`/`work` 按当前轮形态二选一。 */
const SCOPES = ['all', 'chat', 'work'];

/** 硬上限（§2.3）。默认值；调用方可显式覆盖（测试要造边界）。 */
const DEFAULTS = { maxItems: 20, maxChars: 600 };

/**
 * 习惯层文件路径。
 *
 * 口径：`default`（含空、非法、未给）→ `<库根>/habits.md`；其余 → `<库根>/personas/<id>/habits.md`。
 * 非法 id 经 `normalizePersonaId` 洗成 `''` 后落回 default —— 这里是**读路径的兜底**，
 * 写路径必须先 `resolvePersonaId` 拦下来（否则「我要写 coach 的」会静默写进默认库）。
 *
 * @param {string} root 库根
 * @param {string} [personaId]
 * @returns {string}
 */
export function habitsPathOf(root, personaId) {
  const r = String(root ?? '');
  const id = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  if (id === DEFAULT_PERSONA_ID) return join(r, FILE_NAME);
  return join(r, DIR_REL, id, FILE_NAME);
}

/**
 * 写路径的角色 id 解析：**给了但不合法必须报错**，不能像读路径那样落回 default。
 *
 * 为什么不能共用一套：读的时候把 `../etc/passwd` 读成默认角色，最坏是"少了几条习惯"；
 * 写的时候这么做，就是"我以为记在 coach 名下，实际改坏了默认库"。同一份兜底，
 * 两个方向的风险差一个量级。
 */
function resolvePersonaId(personaId) {
  const raw = typeof personaId === 'string' ? personaId.trim() : '';
  if (!raw) return { ok: true, id: DEFAULT_PERSONA_ID };
  const id = normalizePersonaId(raw);
  if (!id) {
    return {
      ok: false,
      error: `角色 id 不合法：${raw}（只允许小写字母数字开头，含 _ - ，最长 40 位）`,
    };
  }
  return { ok: true, id };
}

const clampLimit = (v, fallback) => {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fallback;
};

/** 去重用的归一化：空白折叠 + 小写。只用于"是不是同一条"，不改写入的原文。 */
const normText = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** 码点数 —— 用展开而不是 `.length`，避免把 emoji / 组合字符算成两个（§2.3）。 */
const cpLen = (s) => [...String(s ?? '')].length;

/**
 * 习惯正文的行格式（文件里长什么样）。
 * 保持 `- [scope] 正文`：人一眼看得到作用域，`mem habit list` 与 Studio 也照这个渲染。
 */
const lineOf = (it) => `- [${it.scope}] ${it.text}`;

/** 字数统计口径 = 所有条目的**行文本**码点数（不含文件头与注释行）。 */
const charsOf = (items) => cpLen(items.map(lineOf).join('\n'));

/**
 * 把文件正文解析成条目。
 *
 * 容错口径（宁多勿少）：
 *   · 空行、`#` 注释行 → 跳过
 *   · `- [chat] 正文` / `* [work] 正文` → scope + 正文
 *   · `- 正文`（没写作用域）→ 当 `all`
 *   · `- [别的词] 正文`（作用域写错）→ 当 `all`，正文照收
 *   · 整行没有 `- ` 前缀（手写忘了格式）→ 整行当正文、`all`
 *   · 正文为空（`- [chat]` 后面什么也没有）→ 跳过：它注入时只会变成一行空习惯
 *
 * 为什么不丢「格式不对」的行：这一层是人手写的，格式不对与"他确实想这么要求"分不开。
 * 丢掉的那条**不会报错**，只会在某轮悄无声息地少一条规矩 —— 正是这层要防的事。
 *
 * @returns {Array<{index:number, scope:string, text:string, raw:string, lineNo:number}>}
 */
function parseHabits(raw) {
  const lines = String(raw ?? '').split('\n');
  const items = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const s = line.trim();
    if (!s || s.startsWith('#')) continue;
    const m = /^[-*]\s*(?:\[([^\]]*)\])?\s*(.*)$/.exec(s);
    let scope = 'all';
    let text = s;
    if (m) {
      const tag = String(m[1] ?? '').trim().toLowerCase();
      if (SCOPES.includes(tag)) scope = tag;
      text = String(m[2] ?? '').trim();
    }
    if (!text) continue;
    items.push({ index: items.length + 1, scope, text, raw: line, lineNo: i });
  }
  return items;
}

/** 超限时说给**读的人**那句话（§2.3 的措辞照抄，别改）。 */
const warnOf = (count, chars, maxItems, maxChars) =>
  `⚠ 习惯层已超上限（实际 ${count} 条 / ${chars} 字，上限 ${maxItems} 条 / ${maxChars} 字），请精简`;

/** 空/失败的统一面孔 —— 形状固定，调用方不用到处判 undefined。 */
const emptyList = (path, maxItems, maxChars) => ({
  ok: true,
  path,
  items: [],
  count: 0,
  chars: 0,
  overLimit: false,
  warn: null,
  maxItems,
  maxChars,
});

/**
 * 读出习惯层。**永不抛**。
 *
 * @param {string} root 库根
 * @param {{personaId?:string, maxItems?:number, maxChars?:number}} [opts]
 * @returns {{ok:boolean, path:string, items:Array<object>, count:number, chars:number,
 *            overLimit:boolean, warn:string|null, maxItems:number, maxChars:number, error?:string}}
 */
export function listHabits(root, opts = {}) {
  const maxItems = clampLimit(opts?.maxItems, DEFAULTS.maxItems);
  const maxChars = clampLimit(opts?.maxChars, DEFAULTS.maxChars);
  const p = habitsPathOf(root, opts?.personaId);
  try {
    if (!existsSync(p)) return emptyList(p, maxItems, maxChars);
    const items = parseHabits(readFileSync(p, 'utf8'));
    const chars = charsOf(items);
    const overLimit = items.length > maxItems || chars > maxChars;
    return {
      ok: true,
      path: p,
      items,
      count: items.length,
      chars,
      overLimit,
      warn: overLimit ? warnOf(items.length, chars, maxItems, maxChars) : null,
      maxItems,
      maxChars,
    };
  } catch (e) {
    // 读不出来 ≠ 没有习惯。`ok:false` 让 doctor / Studio 能把"文件坏了"与"空文件"分开。
    return { ...emptyList(p, maxItems, maxChars), ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 追加一条习惯。**超限拒写**（§2.3 写路径）。**永不抛**。
 *
 * @param {string} root
 * @param {{text:string, scope?:'all'|'chat'|'work', personaId?:string,
 *          maxItems?:number, maxChars?:number}} opts
 * @returns {{ok:true, path:string, personaId:string, item:object, items:Array<object>,
 *            count:number, chars:number, overLimit:boolean, warn:string|null}
 *          | {ok:false, error:string, duplicate?:boolean, overLimit?:boolean, count?:number, chars?:number}}
 */
export function addHabit(root, opts = {}) {
  const r = String(root ?? '').trim();
  if (!r) return { ok: false, error: 'root 为空' };

  const text = typeof opts?.text === 'string' ? opts.text.trim() : '';
  if (!text) return { ok: false, error: '习惯正文不能为空' };
  // 一条习惯必须是**一行**：多行写进去之后，注入时会被读成一堆断句，
  // 而"第几条"也数不清（删不掉某一条）。宁可当场报错让人自己决定怎么拆。
  if (/[\r\n]/.test(text)) {
    return { ok: false, error: '一条习惯只占一行：正文里不能有换行（拆成两条，或先把换行改成空格）' };
  }

  const scope = String(opts?.scope ?? 'all').trim().toLowerCase() || 'all';
  if (!SCOPES.includes(scope)) {
    return { ok: false, error: `作用域只认 ${SCOPES.join(' / ')}，收到：${String(opts?.scope)}` };
  }

  const pid = resolvePersonaId(opts?.personaId);
  if (!pid.ok) return { ok: false, error: pid.error };

  const cur = listHabits(r, { personaId: pid.id, maxItems: opts?.maxItems, maxChars: opts?.maxChars });
  if (!cur.ok) return { ok: false, error: `习惯层读不出来：${cur.error}` };

  const norm = normText(text);
  const dup = cur.items.find((it) => normText(it.text) === norm);
  if (dup) {
    return {
      ok: false,
      duplicate: true,
      error: `这条习惯已经在列表里（第 ${dup.index} 条）：${dup.text}`,
      count: cur.count,
      chars: cur.chars,
    };
  }

  const nextChars = charsOf([...cur.items, { scope, text }]);
  const nextCount = cur.count + 1;
  if (nextCount > cur.maxItems || nextChars > cur.maxChars) {
    // 措辞里必须留「绝不静默截尾」：它是这一层的承诺，也是报错时最该被看见的一句。
    return {
      ok: false,
      overLimit: true,
      count: nextCount,
      chars: nextChars,
      error: `习惯层已满（${nextCount}/${cur.maxItems} 条 / ${nextChars}/${cur.maxChars} 字），`
        + '请先删减或合并旧条，绝不静默截尾',
    };
  }

  let tmp = '';
  try {
    mkdirSync(dirname(cur.path), { recursive: true });
    const existing = existsSync(cur.path) ? readFileSync(cur.path, 'utf8') : '';
    let base;
    if (!existing.trim()) base = `${HEADER}\n\n`;
    else base = existing.endsWith('\n') ? existing : `${existing}\n`;
    tmp = `${cur.path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${base}${lineOf({ scope, text })}\n`, 'utf8');
    renameSync(tmp, cur.path);
  } catch (e) {
    try {
      if (tmp && existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* 临时文件清不掉不值得再抛一次 */
    }
    return { ok: false, error: `写不进去：${e?.message ?? String(e)}` };
  }

  // 回读一次，返回的 items 与磁盘一致（手改过的文件可能带怪行，别拿内存里的糊弄人）
  const after = listHabits(r, { personaId: pid.id, maxItems: cur.maxItems, maxChars: cur.maxChars });
  return {
    ok: true,
    path: after.path,
    personaId: pid.id,
    item: { index: nextCount, scope, text },
    items: after.items,
    count: after.count,
    chars: after.chars,
    overLimit: after.overLimit,
    warn: after.warn,
    // 上限一起带回来：三个入口都要显示「现 X/20 条」，别各处自己写死 20
    maxItems: after.maxItems,
    maxChars: after.maxChars,
  };
}

/**
 * 删一条（或几条）习惯。按 1 起序号 `index` 或关键词 `match`。**永不抛**。
 *
 * 保留文件里其它行（注释、空行）：人写过的东西不该被我们的重写顺手抹掉。
 *
 * @param {string} root
 * @param {{index?:number, match?:string, personaId?:string, maxItems?:number, maxChars?:number}} opts
 * @returns {{ok:true, path:string, personaId:string, removed:number, removedItems:Array<object>,
 *            items:Array<object>, count:number, chars:number, overLimit:boolean, warn:string|null}
 *          | {ok:false, error:string}}
 */
export function removeHabit(root, opts = {}) {
  const r = String(root ?? '').trim();
  if (!r) return { ok: false, error: 'root 为空' };

  const pid = resolvePersonaId(opts?.personaId);
  if (!pid.ok) return { ok: false, error: pid.error };

  const cur = listHabits(r, { personaId: pid.id, maxItems: opts?.maxItems, maxChars: opts?.maxChars });
  if (!cur.ok) return { ok: false, error: `习惯层读不出来：${cur.error}` };
  if (!cur.items.length) return { ok: false, error: `习惯层是空的（${cur.path}）` };

  const hasIndex = opts?.index !== undefined && opts?.index !== null && String(opts.index).trim() !== '';
  const needleRaw = typeof opts?.match === 'string' ? opts.match.trim() : '';
  if (!hasIndex && !needleRaw) {
    return { ok: false, error: '要么给 index（第几条，从 1 起），要么给 match（关键词）' };
  }

  let targets;
  if (hasIndex) {
    const n = Number(opts.index);
    if (!Number.isInteger(n) || n < 1 || n > cur.items.length) {
      return { ok: false, error: `index 超出范围：${String(opts.index)}（当前共 ${cur.items.length} 条，从 1 起）` };
    }
    targets = cur.items.filter((it) => it.index === n);
  } else {
    const needle = normText(needleRaw);
    targets = cur.items.filter((it) => normText(it.text).includes(needle));
    // 关键词命中几条就删几条：含糊地"只删第一条"会让人反复执行同一条命令却看不出进展。
    if (!targets.length) return { ok: false, error: `没有哪条习惯含「${needleRaw}」（当前共 ${cur.items.length} 条）` };
  }

  let tmp = '';
  try {
    const lines = readFileSync(cur.path, 'utf8').split('\n');
    const drop = new Set(targets.map((t) => t.lineNo));
    const keep = lines.filter((_, i) => !drop.has(i));
    // 收掉尾部空行：删完最后一条时不该留一串空行（下次追加会多出一段空白）
    while (keep.length && !keep[keep.length - 1].trim()) keep.pop();
    tmp = `${cur.path}.tmp-${process.pid}`;
    writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '', 'utf8');
    renameSync(tmp, cur.path);
  } catch (e) {
    try {
      if (tmp && existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* 同上 */
    }
    return { ok: false, error: `写不进去：${e?.message ?? String(e)}` };
  }

  const after = listHabits(r, { personaId: pid.id, maxItems: cur.maxItems, maxChars: cur.maxChars });
  return {
    ok: true,
    path: after.path,
    personaId: pid.id,
    removed: targets.length,
    removedItems: targets.map((t) => ({ index: t.index, scope: t.scope, text: t.text })),
    items: after.items,
    count: after.count,
    chars: after.chars,
    overLimit: after.overLimit,
    warn: after.warn,
    maxItems: after.maxItems,
    maxChars: after.maxChars,
  };
}

/**
 * 出注入块。**永不抛**；没有习惯 / 文件不存在 → `block: ''`（一个字符都不占）。
 *
 * 切片口径（§2.4）：`all` 永远带；`chat` 只在聊时段带；`work` 只在干活段带。
 * 冲突（本轮是 chat、某条是 work）→ 不带，且不提示（这不是错，是本轮不该看）。
 *
 * 为什么注入的正文**不带** `[chat]` 前缀：切片已经做过了，再带一遍只会让模型
 * 把作用域读成内容的一部分（"这条只在闲聊生效"这种话不该进它的行为约束里）。
 *
 * 为什么 `⚠` 行放在**末尾**：它是对人的提示（"请精简"），不是给模型照着做的一条习惯。
 * 放在习惯中间，长列表里它会被读成第 N 条规矩，模型会开始"精简输出"。
 *
 * @param {string} root
 * @param {{personaId?:string, turnMode?:'chat'|'work', maxItems?:number, maxChars?:number}} [opts]
 * @returns {{block:string, count:number, chars:number, overLimit:boolean, warn:string|null,
 *            total:number, path:string, turnMode:string}}
 */
export function buildHabitsBlock(root, opts = {}) {
  const turnMode = opts?.turnMode === 'work' ? 'work' : 'chat';
  const cur = listHabits(root, { personaId: opts?.personaId, maxItems: opts?.maxItems, maxChars: opts?.maxChars });
  const empty = {
    block: '',
    count: 0,
    chars: 0,
    overLimit: Boolean(cur?.overLimit),
    warn: cur?.warn ?? null,
    total: Number(cur?.count ?? 0),
    path: String(cur?.path ?? ''),
    turnMode,
  };
  if (!cur?.ok || !cur.items?.length) return empty;

  const shown = cur.items.filter((it) => it.scope === 'all' || it.scope === turnMode);
  // 本轮一条都不生效 → 不出块。带上只有 ⚠ 的空块是噪音：人看不出它属于哪一轮。
  if (!shown.length) return empty;

  const lines = [BLOCK_HEAD, ...shown.map((it) => `- ${it.text}`)];
  if (cur.overLimit && cur.warn) lines.push(cur.warn);
  const block = lines.join('\n');
  return {
    block,
    count: shown.length,
    chars: cpLen(block),
    overLimit: Boolean(cur.overLimit),
    warn: cur.warn ?? null,
    total: cur.count,
    path: cur.path,
    turnMode,
  };
}