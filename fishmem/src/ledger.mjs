// memorycore/src/ledger.mjs —— 成本与有用率账本（P1-4，2026-12-02）
//
// 为什么要有这份账本：
//   记忆库的价值链是「存了多少 → 每轮注入多少 → 注入了有没有被用上」。
//   这条链上原来只有中间一段可观测（inject-*.jsonl 有每轮明细），
//   两头都是散的：库有多健康要跑 `mem doctor`、有用率要跑 `mem usegate`、
//   原文占多少盘要 du 一遍。**没人会在日常里跑三条规定**，于是"账"等于不存在。
//   这里把四段合成一次调用，让人一条命令看完整条链。
//
// 四段各回答一个问题：
//   inject  —— 每轮往上下文里塞多少字（代价）
//   library —— 库里有多少活的、多长、有没有同文多份（库存质量）
//   raw     —— 原文日志占了多大盘（可回收的量）
//   usegate —— 注入的东西后来被用过没有（收益）
//
// ⚠ 铁律：**永不抛**。四段各自 try/catch，任意一段失败就给零值 ——
//   账本是给人看的旁路，不能因为 raw/ 目录权限不对就整条命令失败。

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { loadLibrary } from './store.mjs';
import { textFingerprint } from './text.mjs';
import { summarizeUsegate } from './usegate.mjs';

/** 注入日志的命名口径（与 bin/mem.mjs、plugin/lib/index.js 写侧正则是同一条） */
const INJECT_RE = /^inject-\d{6}\.jsonl$/;
/** raw 的月份目录口径（见 src/raw.mjs 的 rawFileOf） */
const MONTH_RE = /^\d{6}$/;

/** 「长条目」阈值：超过这个字数的活条目要单独数 —— 它们最可能是没切碎的长文，
 *  在 8 条 / 1000 字的配额里一条就能吃掉半轮预算。 */
const LONG_TEXT = 300;

const ZERO_INJECT = { totalTurns: 0, nonEmptyTurns: 0, avgChars: 0, maxChars: 0, truncatedTurns: 0 };
const ZERO_LIBRARY = { total: 0, live: 0, dead: 0, over300Chars: 0, nearDupSuspects: 0 };
const ZERO_RAW = { files: 0, bytes: 0 };
const ZERO_USEGATE = {
  injects: 0,
  referencedInjects: 0,
  referencedRatio: 0,
  memoriesInjected: 0,
  memoriesReferenced: 0,
  memoryCoverage: 0,
};

/** 目录下的文件名（不存在/读不了 → 空数组） */
function namesOf(dir, re) {
  try {
    if (!existsSync(dir)) return [];
    return readdirSync(dir).filter((f) => re.test(f)).sort();
  } catch {
    return [];
  }
}

/** 逐行 parse 一个 jsonl（坏行/空行跳过，永不抛） */
function rowsOf(p) {
  const out = [];
  try {
    for (const line of readFileSync(p, 'utf8').split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try {
        const o = JSON.parse(s);
        if (o && typeof o === 'object' && !Array.isArray(o)) out.push(o);
      } catch {
        /* 坏行跳过：一行脏数据不能让整本账没有数字 */
      }
    }
  } catch {
    /* 文件读不了 → 这段就是零值 */
  }
  return out;
}

const charsOf = (s) => [...String(s ?? '')].length;

/**
 * inject 段：扫 `logs/inject-*.jsonl`。
 *
 * 字段口径照写侧（bin/mem.mjs 的 cmdInject 与 plugin/lib/index.js 的 recordInjection）：
 *   chars   —— 这一轮注入正文的总字数
 *   ids     —— 这一轮摆到模型眼前的那几条
 *   blocked —— 被字符上限截掉的条数
 * 所以：
 *   nonEmptyTurns  = ids 非空（或 items > 0）的轮次 —— 「这轮其实什么都没注入」
 *   truncatedTurns = blocked > 0 的轮次 —— 预算真的切了（不是"没召回到"）
 * 这两件必须分开：前者要补检索，后者要等上下文腾地方（见 mem.mjs 里 M3 那两键的注释）。
 */
function readInject(root) {
  const out = { ...ZERO_INJECT, files: 0 };
  try {
    const dir = join(String(root ?? ''), 'logs');
    const files = namesOf(dir, INJECT_RE);
    out.files = files.length;
    if (!files.length) return out;

    let charsSum = 0;
    let charsCount = 0;
    for (const f of files) {
      for (const row of rowsOf(join(dir, f))) {
        out.totalTurns += 1;

        const ids = Array.isArray(row.ids) ? row.ids.filter(Boolean) : [];
        const items = Number(row.items);
        if (ids.length || (Number.isFinite(items) && items > 0)) out.nonEmptyTurns += 1;

        const c = Number(row.chars);
        if (Number.isFinite(c) && c >= 0) {
          charsSum += c;
          charsCount += 1;
          if (c > out.maxChars) out.maxChars = c;
        }

        const blocked = Number(row.blocked);
        if (Number.isFinite(blocked) && blocked > 0) out.truncatedTurns += 1;
      }
    }
    // 只对**写了 chars 的行**求均值：老版本日志没有这个键，
    // 把它当 0 算进去会让均值凭空变小，看起来像"预算下降了"。
    out.avgChars = charsCount ? Math.round((charsSum / charsCount) * 10) / 10 : 0;
    return out;
  } catch {
    return { ...ZERO_INJECT, files: 0 };
  }
}

/**
 * library 段：走 store.loadLibrary（墓合并 + 标注合并），不自己读 nodes.jsonl。
 *
 * nearDupSuspects 的算法：按 textFingerprint（归一化后 sha1）分组，
 * 统计**多出来的副本**（总数 - 指纹种数）。给「组数」还是「副本数」？
 * 给副本数 —— 它才是删得掉的量；组数读起来会让人以为只有几处要处理。
 */
function readLibrary(root) {
  try {
    const { items, live } = loadLibrary(root);
    const total = items.length;
    const liveCount = live.length;

    let over300Chars = 0;
    const seen = new Set();
    let duplicates = 0;
    for (const it of live) {
      if (charsOf(it?.text) > LONG_TEXT) over300Chars += 1;
      const fp = textFingerprint(String(it?.text ?? ''));
      if (seen.has(fp)) duplicates += 1;
      else seen.add(fp);
    }

    return {
      total,
      live: liveCount,
      dead: Math.max(0, total - liveCount),
      over300Chars,
      nearDupSuspects: duplicates,
      // 同文分几组（≥2 份的指纹数）：格式层展示用，让人知道"是几处重复"还是"一处重复很多份"
      dupGroups: countGroups(live),
    };
  } catch {
    return { ...ZERO_LIBRARY };
  }
}

/** 返回出现 ≥2 次的指纹组数 */
function countGroups(live) {
  const counts = new Map();
  for (const it of live) {
    const fp = textFingerprint(String(it?.text ?? ''));
    counts.set(fp, (counts.get(fp) ?? 0) + 1);
  }
  let groups = 0;
  for (const n of counts.values()) if (n >= 2) groups += 1;
  return groups;
}

/**
 * raw 段：`raw/<YYYYMM>/*.jsonl` 的文件数与总字节。
 * 只数不读内容 —— 这里要的是"可回收多少盘"，不是"原文写了什么"。
 */
function readRaw(root) {
  try {
    const base = join(String(root ?? ''), 'raw');
    if (!existsSync(base)) return { ...ZERO_RAW };
    let files = 0;
    let bytes = 0;
    for (const month of namesOf(base, MONTH_RE)) {
      const dir = join(base, month);
      let entries = [];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const f of entries) {
        if (!f.endsWith('.jsonl')) continue;
        try {
          const st = statSync(join(dir, f));
          if (!st.isFile()) continue;
          files += 1;
          bytes += st.size;
        } catch {
          /* 单个文件摸不到就跳过，不整段清零 */
        }
      }
    }
    return { files, bytes };
  } catch {
    return { ...ZERO_RAW };
  }
}

/** usegate 段：取 summarizeUsegate 的核心六个数字（字段名与它逐一对齐） */
function readUsegate(root) {
  try {
    const s = summarizeUsegate(root);
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    return {
      injects: num(s?.injects),
      referencedInjects: num(s?.referencedInjects),
      referencedRatio: num(s?.referencedRatio),
      memoriesInjected: num(s?.memoriesInjected),
      memoriesReferenced: num(s?.memoriesReferenced),
      memoryCoverage: num(s?.memoryCoverage),
    };
  } catch {
    return { ...ZERO_USEGATE };
  }
}

/**
 * 一次算出四段账本。**永不抛**，任何一段失败就给零值。
 *
 * @param {string} root 库根
 * @returns {{inject:object, library:object, raw:object, usegate:object}}
 */
export function buildLedger(root) {
  try {
    return {
      inject: readInject(root),
      library: readLibrary(root),
      raw: readRaw(root),
      usegate: readUsegate(root),
    };
  } catch {
    return {
      inject: { ...ZERO_INJECT },
      library: { ...ZERO_LIBRARY },
      raw: { ...ZERO_RAW },
      usegate: { ...ZERO_USEGATE },
    };
  }
}

/** 字节数给人看的写法（账本第一读者是人，一长串数字看不出量级） */
function humanBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let x = v;
  let i = 0;
  while (x >= 1024 && i < units.length - 1) {
    x /= 1024;
    i += 1;
  }
  return `${i === 0 ? x : x.toFixed(1)} ${units[i]}`;
}

const pct = (x) => `${(Number(x) * 100 || 0).toFixed(1)}%`;

/**
 * 把四段渲染成人类可读的多行文本。**永不抛**（渲染不出来也要有个标题）。
 * @param {ReturnType<typeof buildLedger>} ledger
 * @returns {string}
 */
export function formatLedger(ledger) {
  try {
    const L = ledger ?? {};
    const inj = L.inject ?? ZERO_INJECT;
    const lib = L.library ?? ZERO_LIBRARY;
    const raw = L.raw ?? ZERO_RAW;
    const ug = L.usegate ?? ZERO_USEGATE;

    const lines = [
      '【记忆账本】',
      '',
      '· 注入成本（代价：每轮往上下文里塞多少）',
      `  轮次 ${inj.totalTurns}（其中有内容 ${inj.nonEmptyTurns}，空注入 ${Math.max(0, (inj.totalTurns ?? 0) - (inj.nonEmptyTurns ?? 0))}）`,
      `  平均 ${inj.avgChars} 字/轮，峰值 ${inj.maxChars} 字`,
      `  被预算截断 ${inj.truncatedTurns} 轮${inj.truncatedTurns > 0 ? '（字符上限起了作用，见 next：等上下文腾地方，不是检索不够）' : ''}`,
      '',
      '· 库健康（库存：有多少活的、多长、有没有同文多份）',
      `  总 ${lib.total} 条：活 ${lib.live} / 死 ${lib.dead}`,
      `  超 ${LONG_TEXT} 字的长条目 ${lib.over300Chars} 条`,
      `  完全同文的多余副本 ${lib.nearDupSuspects} 条${lib.dupGroups ? `（分成 ${lib.dupGroups} 组）` : ''}`,
      '',
      '· 原文日志（可回收：raw/ 占多少盘）',
      `  ${raw.files} 个文件，共 ${raw.bytes} 字节（${humanBytes(raw.bytes)}）`,
      '',
      '· 有用率（收益：注入的有多少后来真被用上）',
      `  注入 ${ug.injects} 次，其中被引用过 ${ug.referencedInjects} 次（${pct(ug.referencedRatio)}）`,
      `  记忆条数：注入过 ${ug.memoriesInjected} 条，被引用过 ${ug.memoriesReferenced} 条（覆盖 ${pct(ug.memoryCoverage)}）`,
      '',
      '说明：没被引用 ≠ 没用（模型可能读了却没回指）；样本还受"今天注入的还没到引用窗口"影响，',
      '      所以这条只当嫌疑信号看，别当判决用。',
    ];
    return lines.join('\n');
  } catch {
    return '【记忆账本】（渲染失败）';
  }
}
