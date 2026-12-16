// 库内基线 + 体检计数：中间层（digest / apply / snapshot）共用的**一把尺子**。
//
// 为什么这个模块要单独存在（而不是让 digest 和 apply 各抄一份）：
//   中间层有两个地方需要「库现在什么水平」—— 快照的 MANIFEST、以及 apply 的第三道闸。
//   抄两份就有两份口径，口径一分叉，"这次掉了 0.4 点"就不再可比，
//   闸三也就成了一个看起来在工作、其实在比两组不同数字的假闸。
//   所以口径只在这里写一次，两边都调它。
//
// 与 tools/derive-baseline.mjs 的关系：那支是**离线造基线文件**的工具（带缓存、写 json），
// 这里只算一个数（Top-1 命中率）给闸用。两者共用同一套「造问题」的规则 ——
// 改一边必须改另一边，否则闸量的是另一件事。
//
// ⚠ 这个数的定位必须说清（抄 derive-baseline 的结论）：自召回比真实提问**容易**，
//   因为 query 的词面与答案重合度高。它只配用来**比较同一个库的两个版本**，
//   不能当"用户满意度"，更不能拿来标定阈值。

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { loadLibrary } from './store.mjs';
import { loadIndex } from './lexicon.mjs';
import { mergeConfig } from './config.mjs';
import { retrieve } from './retrieve.mjs';
import { buildIndex, verifyIndex } from './index.mjs';
import { checkDupIds, checkIndex, checkOrphanSources } from './doctor.mjs';
import { bm25Options } from './config.mjs';

/**
 * 评估用的「现在」固定成一个常量。
 *
 * 为什么必须固定：recency 项（§4.4）随真实时间流逝而变。日报是昨晚生成的、
 * apply 是今早跑的，中间过了 20 小时 —— 各自取 `Date.now()` 的话，
 * 两条时间线上每条记忆的 recency 都各自滑落了一点点，得分跟着变，
 * 于是「掉了 0.5 点」里可能有一半是时钟走过去的，不是这次操作弄掉的。
 *
 * 这是闸三最容易被自己骗到的地方：被测的是"库变了多少"，干扰项必须是常量。
 */
export const BASELINE_NOW = Date.parse('2026-11-22T08:00:00+08:00');

/** 从一条记忆造一个问题（口径与 tools/derive-baseline.mjs 一致） */
export function makeQuery(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const head = t.split(/[，。；：,;:]/)[0].trim();
  if (head.length < 4) return null;
  return head.length > 30 ? head.slice(0, 30) : head;
}

/** 读库根下的配置。**解析失败退回默认值**（IO/解析静默降级，本项目一贯原则） */
export function configOf(root) {
  const p = join(root, 'config.json');
  try {
    return existsSync(p) ? mergeConfig(JSON.parse(readFileSync(p, 'utf8'))) : mergeConfig({});
  } catch {
    return mergeConfig({});
  }
}

/**
 * 造题：每条活着的记忆反手当一个问题，正确答案是它自己。
 *
 * `cases` 会被 apply 的闸三**前后各用一遍同一个数组** —— 这一点是整个闸成立的前提：
 * 如果每次各自造题，那"标死一条"之后第二次造出来的题里就没有那条了，
 * 于是"少了一个答不上来的题"被读成"分数没变"。那正是第一版实现里的洞：
 * 把一条正确答案标死，Top-1 从 4/4 变成 3/3，看起来 100% → 100%，闸三完全没反应。
 *
 * @returns {Array<{q:string, expect:string}>}
 */
export function buildCases(root, opts = {}) {
  const limit = opts.limit ?? Number.POSITIVE_INFINITY;
  try {
    const { items } = loadLibrary(root);
    const out = [];
    for (const it of items) {
      if (it.dead) continue;
      const q = makeQuery(it.text);
      if (!q) continue;
      if (out.length >= limit) break;
      out.push({ q, expect: it.id });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 用**给定的**题集打分。
 *
 * 判据是"这条记忆还召不召得回来"，所以题在、而那条记忆死了（或被标成 dead）
 * 的时候**算没命中** —— 这正是我们要测的损失。
 */
export function scoreCases(root, cases, opts = {}) {
  const k = opts.k ?? 5;
  const now = opts.now ?? BASELINE_NOW;
  if (!Array.isArray(cases) || !cases.length) {
    return { ok: false, total: 0, hit1: 0, hit5: 0, top1: Number.NaN, error: '题集是空的' };
  }
  try {
    const cfg = configOf(root);
    const { items } = loadLibrary(root);
    if (!items.length) return { ok: false, total: 0, hit1: 0, hit5: 0, top1: Number.NaN, error: '库是空的' };
    const li = loadIndex(root, cfg, { items });

    let hit1 = 0;
    let hit5 = 0;
    for (const c of cases) {
      const r = retrieve(items, c.q, cfg, { k, index: li.index, now });
      const ids = (r.items ?? []).map((x) => x.id);
      if (ids[0] === c.expect) hit1 += 1;
      if (ids.includes(c.expect)) hit5 += 1;
    }
    return { ok: true, total: cases.length, hit1, hit5, top1: (hit1 / cases.length) * 100 };
  } catch (e) {
    return { ok: false, total: 0, hit1: 0, hit5: 0, top1: Number.NaN, error: e?.message ?? String(e) };
  }
}

/**
 * 跑一遍自召回基线。
 *
 * @param {string} root 库根（memory 目录）
 * @param {{limit?:number, k?:number, now?:number, cases?:Array}} [opts]
 * @returns {{ok:boolean,total:number,hit1:number,hit5:number,top1:number,error?:string}}
 *          `top1` 是百分比（0–100）；算不出来时 ok:false 且 top1 是 NaN —— 调用方**必须**判 ok。
 *
 * 为什么算不出来要能 ok:false 而不是返回 0：
 *   闸三拿它比前后。库坏了 / 抛了的时候若返回 0，闸三会认为「从 83% 掉到 0%」
 *   然后把一批正常操作回滚掉；反过来（前一次失败、这次成功）会把一次退化读成进步。
 *   **不知道 ≠ 0。**
 */
export function computeBaseline(root, opts = {}) {
  const cases = opts.cases ?? buildCases(root, opts);
  if (!cases.length) {
    return { ok: false, total: 0, hit1: 0, hit5: 0, top1: Number.NaN, error: '没有可造问题的记忆' };
  }
  return scoreCases(root, cases, opts);
}

/**
 * 体检计数：把 `mem doctor` 里**可以前后比较**的那几项抽出来数一遍。
 *
 * 为什么只数三项（index / orphan / dupId），不数锁和任务卡：
 *   锁会在我们自己持锁时读成 held、上一次读成 free —— 那是观测时机造成的差异，不是库变差；
 *   任务卡的 mtime 每小时都在变，也会自己过期。这两项进闸三，等于让闸三随机亮灯。
 *   留下的是**纯数据层**的三项：它们只因为"库里的东西变了"才变。
 *
 * 为什么无关项也要算进来当基线：库里现在就有 400 多条孤儿 source，那是历史存量。
 * 把存量当恶化会让闸三永远红灯，于是所有人学会无视它，等于没有闸。**只比增量。**
 */
export function healthOf(root) {
  try {
    const cfg = configOf(root);
    const { items, bad } = loadLibrary(root);
    const results = [
      checkIndex(verifyIndex(buildIndex(items, bm25Options(cfg)))),
      checkOrphanSources(items, (s) => existsSync(join(root, s)) || existsSync(s), cfg.sourceRoots),
      checkDupIds(items),
    ];
    if (bad?.length) results.push({ name: 'parse', status: 'warn', detail: `${bad.length} 行坏数据被跳过` });
    const warns = results.filter((r) => r.status === 'warn').length;
    const fails = results.filter((r) => r.status === 'fail').length;
    return { ok: true, warns, fails, results };
  } catch (e) {
    return { ok: false, warns: 0, fails: 0, results: [], error: e?.message ?? String(e) };
  }
}
