// memorycore/src/narrative.mjs —— 叙事层检索（T4，2026-12-02 从桥接抽进核）
//
// 为什么要有这一层（桥接 memory-recall.mjs:150-204 踩出来的结论，照抄原因）：
//   事实库（nodes.jsonl）存的是"参数是多少"这类知识，但用户常问「我们之前做到哪了」
//   「那天怎么回事」——**答案在叙事里，不在事实里**。
//   桥接实测：从注入日志抽 103 条真人提问，用覆盖度判据在事实库里找答案，**0 条能对上**。
//
// 为什么叙事库单独一个 jsonl（<库根>/narrative/nodes-narrative.jsonl，id 段 n9xxxx）：
//   一条叙事 200 字，比事实长得多。混进事实库会同时污染两件事：
//   ① BM25 的 avgdl 被拉高，所有事实条目的长度归一化一起偏；
//   ② 每轮配额里叙事会挤掉事实条目。分开两个文件、两套索引，口径反而一致（同一份 BM25 参数）。
//
// 为什么这里**不重新实现检索**：
//   BM25、分词、idf 全在 src/bm25.mjs + src/index.mjs，两套打分各自调参是这个项目最怕的漂移。
//   所以这里只做「读文件 → buildIndex → scoreFromIndex → 排序 → 裁字 → 拼块」，
//   与 onboard.mjs 建自召回基线时用的是同一对函数。
//
// ⚠ 铁律：**旁路永不抛**。叙事召回失败必须吞掉（返回空块），绝不阻断注入 ——
//   注入热路径上抛一次，就是「记忆库有个文件抖了一下，聊天起不来」。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { buildIndex, scoreFromIndex } from './index.mjs';
import { readJsonl, seqOf } from './store.mjs';
import { bm25Options, mergeConfig, parseConfig } from './config.mjs';

/** 叙事库在库根下的相对路径（与 src/opening.mjs 的 NARRATIVE_REL、src/onboard.mjs 写盘处一致）。
 *  刻意**不导出**：目前只有这一个文件的 recallNarrative 需要它，多一个面向生产的导出
 *  就多一条 guard/check-wiring 要盯的孤岛（那条守卫对未接线的导出零容忍）。 */
const NARRATIVE_REL = 'narrative/nodes-narrative.jsonl';

/** 一分钟能穿过去的常量：id 段 n9xxxx（onboard.mjs 分配），日期取前 10 位 */
const EMPTY = { block: '', ids: [], count: 0 };

/**
 * 按 **Unicode 码点** 裁前 n 个字符。
 *
 * 为什么不用 `String.prototype.slice`：它按 UTF-16 码元切，emoji（🐳 U+1F433 占两个
 * 码元）正好跨在边界上时会被切成一个**孤立代理项**（U+D800..U+DFFF）—— 那个字符
 * 没法单独编码成 UTF-8，写进 prompt 后模型看到的是 U+FFFD 乱码，严重时下游
 * JSON 序列化直接抛「lone surrogate」。
 *
 * 叙事正文里 emoji 是常态（语气词、表情），maxChars 又常常正好卡在 emoji 中间，
 * 所以这一层必须是码点安全的。`[...s]` 按码点展开，代价是多一次数组分配。
 *
 * @param {unknown} s
 * @param {number} n 最多保留几个码点
 * @returns {string}
 */
function cutChars(s, n) {
  const cs = [...String(s ?? '')];
  const keep = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return cs.length <= keep ? cs.join('') : cs.slice(0, keep).join('');
}

/**
 * 「这个问题在问"那时"还是"是什么"」。
 *
 * 逐字照抄桥接 memory-recall.mjs:297 —— 这条正则不是拍出来的，是拿真实提问标过的，
 * 换一种写法就等于换一个判据，两边会开始出现「桥接查了、插件没查」的不一致。
 *
 * 为什么不能拿"事实库返回空"当判据（桥接试过，两次都不对）：
 *   ① 只在事实库空时查 —— 实测几乎不触发：1183 次注入里只有 32.5% 是空的，
 *      而用户问「我们 11 月 14 号那天在干嘛」时，BM25 会硬塞 5 条含"11月"的无关事实，
 *      永远不空，叙事永远轮不到。
 *   ② 每次都查 —— 叙事一条 200 字，每轮都塞会挤掉事实和其它注入。
 */
export const NARRATIVE_HINT_RE =
  /那天|当时|之前|上次|后来|怎么回事|来龙去脉|怎么走到|历史|经历了|那次|以前|过去|发生过|我们做过|干过什么|搞过|试过什么/;

/**
 * 这一轮要不要动叙事层。
 *
 * `factCount === 0` 那一条是**兜底**：事实库真的什么都没召到时查一次叙事，
 * 比对着空块回一句"没有相关记忆"要值。
 *
 * @param {string} query
 * @param {number} factCount 本轮事实库已选中的条数
 * @returns {boolean}
 */
export function shouldRecallNarrative(query, factCount) {
  return factCount === 0 || NARRATIVE_HINT_RE.test(String(query ?? ''));
}

/**
 * 读库根的 config.json；读不到/写坏了就回默认值。
 *
 * **为什么不抛**：这个函数在注入热路径上被调，配置文件有一个字不对就抛，
 * 等于「库的配置写错了，聊天起不来」。config 那条「未知键直接报错」的纪律
 * 由 CLI 主路径负责（那里是用户敲命令，报错才有用），这里已经是第二道，该降级。
 */
function readCfg(root) {
  try {
    const p = join(String(root ?? ''), 'config.json');
    if (!existsSync(p)) return mergeConfig({});
    return parseConfig(readFileSync(p, 'utf8'));
  } catch {
    return mergeConfig({});
  }
}

/**
 * 叙事库检索。
 *
 * 口径（与桥接 narrativeRecall 逐条对齐）：
 *   · 只保留 `score > 0` 的条目（scoreFromIndex 的 OR 语义：任一 token 命中即入选）
 *   · 按分降序，取 topK（默认 2 —— 叙事条长，默认只给 2 条）
 *   · 拼块**只给时间和正文，不带 id**（与事实库 renderBlock 的口径一致：
 *     模型看得见的是内容，id 是给 usegate 记账用的）
 *   · 总长按 maxChars（默认 500）裁；每条正文先压成单行再裁，裁到空就停
 *
 * @param {string} root 库根
 * @param {string} query
 * @param {{topK?:number, maxChars?:number, cfg?:object}} [opts]
 * @returns {{block:string, ids:string[], count:number}}
 */
export function recallNarrative(root, query, opts = {}) {
  try {
    const p = join(String(root ?? ''), NARRATIVE_REL);
    if (!existsSync(p)) return { ...EMPTY };

    // 坏行跳过（readJsonl 读侧容错：一行脏数据不能让注入整体失效）
    const { rows } = readJsonl(root, NARRATIVE_REL);
    const items = rows.map((r) => r.data).filter((o) => o && typeof o === 'object' && !Array.isArray(o));
    if (!items.length) return { ...EMPTY };

    const topK = Number.isFinite(opts.topK) && opts.topK > 0 ? Math.floor(opts.topK) : 2;
    const maxChars = Number.isFinite(opts.maxChars) && opts.maxChars > 0 ? Math.floor(opts.maxChars) : 500;

    const cfg = opts.cfg ?? readCfg(root);
    const index = buildIndex(items, bm25Options(cfg));
    // N=0（全是坏 id / 全死）→ 索引一个词都没有，直接给空，不必往下走
    if (!index.N) return { ...EMPTY };

    const scores = scoreFromIndex(index, String(query ?? ''), {});
    if (!scores.size) return { ...EMPTY };

    // seq → 原始条目：scoreFromIndex 只回 seq，id 的段位由 store.seqOf 归一（n9xxxx → 9xxxx）
    const bySeq = new Map();
    for (const it of items) {
      const seq = seqOf(it?.id);
      if (seq) bySeq.set(seq, it);
    }

    const picked = [...scores.entries()]
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1])
      .map(([seq]) => bySeq.get(seq))
      .filter(Boolean)
      .slice(0, topK);
    if (!picked.length) return { ...EMPTY };

    return renderLines(picked, maxChars);
  } catch {
    // 旁路永不抛：叙事召回失败 = 这一轮没有叙事块，记忆注入照常
    return { ...EMPTY };
  }
}

/**
 * 把选中的叙事条渲染成块，**总长不超过 maxChars**。
 *
 * 预算口径（2026-12-02 修）：`maxChars` 指的是**整块**——标题行 `【那时候】` 和
 * 行间换行都算在里面。此前 `used` 从 0 起算，标题与换行等于"免费"，`maxChars=500`
 * 实际能产出 520 字左右的块，与函数头「总长按 maxChars 裁」的说法不符；上下文紧的
 * 时候（budgetTiers 已把 maxChars 压到 300）这几十个字是实打实挤掉事实条目的。
 *
 * 裁字一律按码点（见 cutChars）：`maxChars: 31` 这种极小额度正好会落在 emoji 中间，
 * 按码元切就会留下孤立代理项 —— 那是乱码，也是下游 JSON 序列化会抛的东西。
 *
 * @param {Array<object>} picked 已按分数排好序的叙事条目
 * @param {number} maxChars 整块预算（码点）
 * @returns {{block:string, ids:string[], count:number}}
 */
function renderLines(picked, maxChars) {
  const HEADER = '【那时候】';
  // 标题行 + 它与第一行之间那个换行
  let used = [...HEADER].length + 1;
  const lines = [];
  for (const r of picked) {
    const head = `· ${cutChars(r.created ?? '', 10)} `;
    const headLen = [...head].length;
    const room = Math.max(0, maxChars - used - headLen);
    // 压成单行 → 按码点裁到剩余额度（绝不切裂 emoji，见 cutChars 的说明）
    const body = cutChars(String(r.text ?? '').replace(/\s+/g, ' ').trim(), room);
    if (!body) break;
    lines.push(head + body);
    // 记账也按码点算：`body.length` 是 UTF-16 码元数，emoji 会翻倍，
    // 用它会让剩余额度偏低。三个调用点口径必须一致。
    // +1 是这一行后面的换行（末行那个多算一次，让预算偏保守，不会超）。
    used += headLen + [...body].length + 1;
    if (used >= maxChars) break;
  }
  if (!lines.length) return { ...EMPTY };

  return {
    block: `${HEADER}\n${lines.join('\n')}`.trimEnd(),
    ids: picked.map((r) => String(r.id)),
    count: picked.length,
  };
}
