// memorycore/src/layers.mjs —— 热/冷分层（2026-11-28）
//
// 抄的是 dsh-memory-layers 的分层，但**只抄到"机制"那一层**，不抄它的自动决策：
//
//   hot.md            每轮都在眼前的那几条（人可读 markdown）
//   cold/YYYY-MM/     按天一个文件，需要时 recall
//   summaries/        日 1500 / 周 1000 / 月 700 字  ← **这一层没做**
//
// ── 为什么只做冷层 + 热层门面 ──
//
//   摘要那一层我们已经有了（narrative/ 叙事层），再叠一套按日/周/月压缩的摘要，
//   等于两套摘要各自算"什么重要"、互相不一致。所以这次只补"分层"这个**位置**概念。
//
// ── 为什么不做自动下沉（重要，别以为是忘了）──
//
//   主人原话：「我们只能手动 mem archive，而且『哪个该进热层』没有判据。」
//   判据的核心是「这条记忆被注入过几次、被真的用上几次」—— 那是 **usegate 数据**
//   （src/usegate.mjs，同日并行在做）。没有那份数据，任何"自动挑该下沉的"都只能
//   退回按时间/按分数猜，而按分数猜正是我们现在**已经在做**的事（检索分数本来就会排）。
//   拿一个和检索同源的信号去决定"该不该留在热层"，不会有新信息。
//
//   所以这一版只把机制留好：
//     · demote(root, ids) 已经能用（手动点名）
//     · 自动决策等 usegate：`summarizeUsegate(root).neverReferenced` 就是**输入**，
//       它将来的调用形状是 demote(root, neverReferenced.slice(0, N))，不需要改这里。
//   到那时要做的是**判据**（注入够多次、引用为 0、够老），不是新机制。
//
// ── 三条 IO 纪律（和项目其它旁路模块一致）──
//
//   ① 所有入口不抛：分层是**管理面**功能，它坏了不能挡住记忆的读写主流程。
//      每个函数都 try/catch 成 { ok:false, error }，CLI 照它打人话。
//   ② 先写冷层，再改热层（与 bin/mem.mjs 的 cmdArchive 同一顺序）。
//      反过来崩在中间就是"热层删了没落地"，那是真丢数据；这个顺序崩在中间
//      只会在冷层留一份多余的拷贝 —— 可检测（按 id 去重）、可重跑。
//   ③ 冷层写入按 id 去重：崩在中间后重跑不会写出两行同样的东西。
//
// ── 为什么是 markdown 而不是 jsonl ──
//
//   这一层是**给人看的**（"我这轮眼前放着什么"），而且要能 git diff、能 grep。
//   jsonl 是为机器写日志用的（nodes / inject / usegate），两者的读者不同。

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { localIso, localMonth } from './time.mjs';

/** 热层相对路径。放 work/ 下 —— 它和工作层的任务卡是同一个"眼前"概念。 */
export const HOT_REL = 'work/hot.md';

/** 热层默认上限（字）。dsh-memory-layers 给的是 ~600 字，这里沿用那个量级。 */
export const DEFAULT_HOT_MAX_CHARS = 600;

/** 热层里一条记忆的格式：`- [n0100] 正文`。行首的模式就是这一层的"契约"。 */
const HOT_LINE_RE = /^\s*[-*]\s*\[(n\d+)\]\s*(.*)$/;

const charsOf = (s) => [...String(s ?? '')].length;

/** 一个 6 位的 YYYYMM，给不出就返回当前月 */
const monthOf = (yyyymm) => {
  const s = String(yyyymm ?? '').trim();
  return /^\d{6}$/.test(s) ? s : localMonth();
};

/** 一个 YYYY-MM-DD，给不出就返回今天 */
const dayOf = (ymd) => {
  const s = String(ymd ?? '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const iso = localIso();
  return iso.slice(0, 10); // localIso 是 `YYYY-MM-DDTHH:mm:ss±hh:mm`
};

/** 热层文件绝对路径 */
export function hotPath(root) {
  return join(String(root ?? ''), HOT_REL);
}

/**
 * 某月的冷层目录。
 * @param {string} root 库根
 * @param {string} [yyyymm] `202611`；不给就是当前月
 */
export function coldDir(root, yyyymm) {
  return join(String(root ?? ''), 'cold', monthOf(yyyymm));
}

/** 某天的冷层文件（`cold/202611/202611-11-28.md` 是错的，所以日期和月份分开算） */
export function coldPath(root, ymd) {
  const day = dayOf(ymd);
  return join(coldDir(root, day.slice(0, 7).replace('-', '')), `${day}.md`);
}

/** 把一条记忆渲染成冷层的一行。**不转义、不改写**：正文原样，才 grep 得动 */
export function coldLine(item) {
  const id = String(item?.id ?? '').trim();
  const text = String(item?.text ?? '').replace(/\r?\n/g, ' ').trim();
  return `- [${id}] ${text}`;
}

/**
 * 追加一条到冷层。**永不抛**。
 *
 * @param {string} root
 * @param {{id:string, text:string}} item
 * @param {object} [opts]
 * @param {string} [opts.date] `YYYY-MM-DD`，默认今天（按记忆自己的 created 分桶时传它）
 * @returns {{ok:boolean, path?:string, skipped?:string, error?:string}}
 */
export function appendCold(root, item, opts = {}) {
  try {
    const id = String(item?.id ?? '').trim();
    const text = String(item?.text ?? '').trim();
    if (!id || !text) return { ok: false, error: 'id 和 text 都不能为空' };

    const p = coldPath(root, opts.date);
    mkdirSync(join(p, '..'), { recursive: true });

    // 幂等：同一天同一个 id 已经在文件里就不再加一行。
    // 这条是给「冷层写成功、热层改写前崩了 → 重跑」兜底的（见文件头 ③）。
    if (existsSync(p)) {
      const have = readFileSync(p, 'utf8');
      if (new RegExp(`^\\s*[-*]\\s*\\[${id}\\]`, 'm').test(have)) {
        return { ok: true, path: p, skipped: 'already-there' };
      }
      // 已有文件：只追加一行，不重写（append-only 才不怕并发）
      appendFileSync(p, `${coldLine(item)}\n`, 'utf8');
      return { ok: true, path: p };
    }

    // 新文件：带一行标题（日期），人打开就知道这是哪天的
    const day = dayOf(opts.date);
    const body = `# ${day}\n\n${coldLine(item)}\n`;
    writeFileSync(p, body, 'utf8');
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 读热层，超限就按**整行**截断。
 *
 * 为什么按行而不是按字：热层是给人看的 markdown，从半个句子中间砍断
 * 比少给一条更难读（而且下一轮人还会以为文件坏了）。
 * 所以上限的意义是"最多能放几条**完整**记忆"，而不是"最多能显示多少字"。
 *
 * @param {string} root
 * @param {number} [maxChars]
 * @returns {{ok:boolean, text:string, chars:number, truncated:boolean, dropped:string, totalChars:number, error?:string}}
 */
export function readHot(root, maxChars = DEFAULT_HOT_MAX_CHARS) {
  const empty = { ok: true, text: '', chars: 0, truncated: false, dropped: '', totalChars: 0 };
  try {
    const p = hotPath(root);
    if (!existsSync(p)) return empty;
    const raw = readFileSync(p, 'utf8');
    const limit = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_HOT_MAX_CHARS;

    if (charsOf(raw) <= limit) {
      return { ok: true, text: raw, chars: charsOf(raw), truncated: false, dropped: '', totalChars: charsOf(raw) };
    }

    // 逐行累加，累到再加一行就超限为止。标题（# 开头）和空行不算"记忆"，
    // 但占字数 —— 这里一视同仁地算，因为上限针对的是**注入出去的文字量**。
    const lines = raw.split('\n');
    const kept = [];
    let used = 0;
    let cutAt = -1;
    for (let i = 0; i < lines.length; i++) {
      const cost = charsOf(lines[i]) + (i > 0 ? 1 : 0); // +1 是换行
      if (used + cost > limit) { cutAt = i; break; }
      kept.push(lines[i]);
      used += cost;
    }

    if (cutAt < 0) {
      return { ok: true, text: raw, chars: charsOf(raw), truncated: false, dropped: '', totalChars: charsOf(raw) };
    }
    return {
      ok: true,
      text: kept.join('\n'),
      chars: used,
      truncated: true,
      dropped: lines.slice(cutAt).join('\n'),
      totalChars: charsOf(raw),
    };
  } catch (e) {
    return { ...empty, ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 从热层里解析出条目（不判断对不对，只按行格式认）。
 * @returns {{ok:boolean, items:Array<{id:string, text:string, line:string, no:number}>, others:string[], error?:string}}
 */
export function parseHot(root) {
  try {
    const p = hotPath(root);
    if (!existsSync(p)) return { ok: true, items: [], others: [] };
    const lines = readFileSync(p, 'utf8').split('\n');
    const items = [];
    const others = [];
    for (let i = 0; i < lines.length; i++) {
      const m = HOT_LINE_RE.exec(lines[i]);
      if (m) items.push({ id: m[1], text: m[2], line: lines[i], no: i });
      else others.push(lines[i]);
    }
    return { ok: true, items, others };
  } catch (e) {
    return { ok: false, items: [], others: [], error: e?.message ?? String(e) };
  }
}

/**
 * 把指定 id 从热层挪到冷层。**先写冷、再改热**（见文件头 ②）。
 *
 * 语义只做"搬家"：不删节点、不动 nodes.jsonl、不改墓碑。
 * 挪下去的条目照样能被检索到（它还在 nodes 里）—— 热冷分层管的是**注入面**，
 * 不是存储面。这点必须说清，否则"下沉"会被理解成"淘汰"，那是另一件事。
 *
 * @param {string} root
 * @param {string[]} ids 要下沉的 id（`n0100` 这种）
 * @param {object} [opts]
 * @param {string} [opts.date] 冷层分桶日期，默认今天
 * @param {boolean} [opts.dryRun] 只看会挪什么，一个字节都不写
 * @returns {{ok:boolean, moved:string[], notFound:string[], coldFiles:string[], dryRun?:boolean, error?:string}}
 */
export function demote(root, ids, opts = {}) {
  const out = { ok: false, moved: [], notFound: [], coldFiles: [] };
  try {
    const want = [...new Set((Array.isArray(ids) ? ids : []).map((x) => String(x ?? '').trim()).filter(Boolean))];
    if (!want.length) return { ...out, ok: false, error: '没有给要下沉的 id' };

    const parsed = parseHot(root);
    if (!parsed.ok) return { ...out, error: parsed.error || '热层读不出来' };

    const targets = new Map(); // id -> item
    for (const it of parsed.items) {
      if (want.includes(it.id) && !targets.has(it.id)) targets.set(it.id, it);
    }
    const notFound = want.filter((id) => !targets.has(id));
    if (!targets.size) {
      return { ...out, ok: true, notFound };
    }

    if (opts.dryRun) {
      return { ...out, ok: true, moved: [...targets.keys()], notFound, coldFiles: [coldPath(root, opts.date)], dryRun: true };
    }

    // ① 先写冷层。任何一条失败就整体放弃（热层一个字都不动）
    const files = new Set();
    for (const it of targets.values()) {
      const r = appendCold(root, { id: it.id, text: it.text }, opts);
      if (!r.ok) return { ...out, error: `冷层写入失败（${it.id}）：${r.error}，热层未改动` };
      if (r.path) files.add(r.path);
    }

    // ② 再原子重写热层：只删掉被下沉的那几行，其余**原样保留**（含注释、空行）
    const p = hotPath(root);
    const raw = readFileSync(p, 'utf8');
    const kept = [];
    const seen = new Set();
    for (const line of raw.split('\n')) {
      const m = HOT_LINE_RE.exec(line);
      if (m && targets.has(m[1]) && !seen.has(m[1])) {
        seen.add(m[1]);
        continue;
      }
      kept.push(line);
    }
    // 收尾的空行留一行就够（删过行的文件常常留下一串空行）
    while (kept.length > 1 && kept[kept.length - 1] === '' && kept[kept.length - 2] === '') kept.pop();

    const tmp = `${p}.tmp-${process.pid}`;
    writeFileSync(tmp, kept.join('\n'), 'utf8');
    try {
      renameSync(tmp, p);
    } catch (e) {
      try { unlinkSync(tmp); } catch { /* 清理失败不该盖住真正的原因 */ }
      return { ...out, error: `热层重写失败：${e?.message ?? e}（冷层已写好，重跑会按 id 去重）` };
    }

    return { ...out, ok: true, moved: [...seen], notFound, coldFiles: [...files] };
  } catch (e) {
    return { ...out, error: e?.message ?? String(e) };
  }
}

/**
 * 列出某个月的冷层文件（或所有月）。
 *
 * @param {string} root
 * @param {string} [yyyymm] `202611`；不给就是当前月
 * @returns {{ok:boolean, month:string, files:Array<{name:string, path:string, chars:number, lines:number, items:number}>, error?:string}}
 */
export function listCold(root, yyyymm) {
  const month = monthOf(yyyymm);
  try {
    const dir = coldDir(root, month);
    if (!existsSync(dir)) return { ok: true, month, files: [] };
    const files = [];
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith('.md')) continue;
      const p = join(dir, name);
      let chars = 0;
      let lines = 0;
      let items = 0;
      try {
        const text = readFileSync(p, 'utf8');
        chars = charsOf(text);
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          lines += 1;
          if (HOT_LINE_RE.test(line)) items += 1;
        }
      } catch {
        /* 单文件读不出来就报 0，不影响其它文件 */
      }
      let mtimeMs = null;
      try { mtimeMs = statSync(p).mtimeMs; } catch { mtimeMs = null; }
      files.push({ name, path: p, chars, lines, items, mtimeMs });
    }
    return { ok: true, month, files };
  } catch (e) {
    return { ok: false, month, files: [], error: e?.message ?? String(e) };
  }
}

/**
 * 列出库里所有有冷层数据的月份。
 * @returns {{ok:boolean, months:string[], error?:string}}
 */
export function coldMonths(root) {
  try {
    const dir = join(String(root ?? ''), 'cold');
    if (!existsSync(dir)) return { ok: true, months: [] };
    const months = readdirSync(dir).filter((n) => /^\d{6}$/.test(n)).sort();
    return { ok: true, months };
  } catch (e) {
    return { ok: false, months: [], error: e?.message ?? String(e) };
  }
}
