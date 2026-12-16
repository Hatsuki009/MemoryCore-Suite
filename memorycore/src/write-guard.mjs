// @ts-check
// memorycore/src/write-guard.mjs —— 写入侧三道闸
// 规格：memory/sub/99c-接口配置与运维.md §9
//
// 写入噪声比查询噪声更致命：查询可以重试，写进去的脏数据会一直影响检索。
//   ① 指纹完全相同 → 拒（零成本）
//   ② 2-gram Jaccard ≥ 0.80 → 拒（提示 --force-merge）
//   ③ 单条 > 300 字 → 警告并建议拆分（不拒）
//
// 这个闸只管「字面重复」，抓不到「换个说法」。语义去重留给 M3 的向量相似度。
// 阈值 0.80 的依据（2026-11-10 实测，50 字样本）：
//   改1字 0.88 / 改2字 0.83 / 改3字 0.68 / 改5字 0.45 / 换说法 0.18 / 无关 0
// 卡在 0.80 正好：错字与标点被拦，改了数值（新事实）放行。

import { tokenSet, normalizeForHash, sha1 } from './text.mjs';
import { scanThreat } from './threats.mjs';

export const GUARD_DEFAULTS = {
  jaccardThreshold: 0.80,   // 待评测集标定，初值见上方实测
  maxLenRatio: 2,           // 长度比超过 2:1 时不比（不同粒度不算重复）
  minCharsForNearDup: 30,   // 短于 30 字不做近重复：短文本 J 不可靠，且改一字常是新事实
  warnChars: 300,
  // 威胁扫描（src/threats.mjs）。**默认开**，但它是"标记型"的闸：
  // 只有 A 级（注入覆盖句/明文凭据/双向覆盖符）才拒写，破坏性载荷只打 threatWarn。
  // 为什么默认开：它拦的是抽取管道被动带进来的脏数据，那种东西没人会主动去查。
  // 关掉的方式：config 里 `guard.threatScan: false`，或单次 `mem write --no-threat-scan`。
  threatScan: true,
};

/**
 * 2-gram Jaccard。token 集按 §4.2 的规则切（ASCII 转小写 + CJK 2-gram），
 * 两边必须用同一套规则，否则中英混写句子的 J 会虚高。
 */
export function jaccard(aText, bText) {
  const A = tokenSet(aText ?? '');
  const B = tokenSet(bText ?? '');
  if (A.size === 0 && B.size === 0) return 1;
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  const union = A.size + B.size - inter;
  return union === 0 ? 0 : inter / union;
}

/**
 * 「只改了数值」判定：两段文本把数字统一换成 `#` 之后骨架相同，但数字本身不同。
 *
 * 为什么要单列这一条（v3.2 补的）：Jaccard 与文本长度强相关 —— 句子越长，
 * 改一个数值在 2-gram 里占的比例越小。实测 50 字句子把 `0.60` 改成 `0.70`，
 * J = 0.935，远超 0.80 阈值，于是「改了数值 = 新事实」这条规则在长句子上
 * **根本执行不了**。阈值不是可调的东西：调高会放行错字，调低会拦掉新事实。
 *
 * 所以数值变化走一条显式的旁路，先于近重复判定：非数字骨架一致 + 数字不同
 * = 同一条认知被更新，必须放行。
 */
export function numbersOnlyDiff(aText, bText) {
  const strip = (s) => String(s ?? '').replace(/\d+(?:\.\d+)?/g, '#');
  const nums = (s) => (String(s ?? '').match(/\d+(?:\.\d+)?/g) ?? []).join(',');
  if (normalizeForHash(strip(aText)) !== normalizeForHash(strip(bText))) return false;
  return nums(aText) !== nums(bText);
}

/** 允许比长度比：返回 true 表示粒度差太多，跳过近重复检测 */export function lengthRatioSkipped(aText, bText, maxRatio = GUARD_DEFAULTS.maxLenRatio) {
  const a = [...(aText ?? '')].length;
  const b = [...(bText ?? '')].length;
  if (a === 0 || b === 0) return a !== b;
  return Math.max(a, b) / Math.min(a, b) > maxRatio;
}

/**
 * 写入前检查。
 * @param {string} text 待写入的文本
 * @param {string[]} existingTexts 库内已有文本（调用方可用短名单，不必全库）
 * @returns {{ok:boolean, reason?:string, warn?:string, threat?:any, nearest?:{index:number,jaccard:number}}}
 */
export function checkWrite(text, existingTexts = [], opts = {}) {
  const cfg = { ...GUARD_DEFAULTS, ...opts };
  // 空串 / 纯空白：指纹有意义（sha1('') 是个合法值），但写进去是一条零信息碎片，
  // 而且它和另一条空串的 J = 1，会以「近重复」的名义把第二条也拦掉 —— 先把源头拒掉。
  if (typeof text !== 'string' || text.trim() === '') {
    return { ok: false, reason: 'empty' };
  }
  const fp = sha1(normalizeForHash(text));
  const chars = [...text].length;
  const tooShortForNearDup = chars < cfg.minCharsForNearDup;

  // ⓪ 威胁扫描（src/threats.mjs）。**排在去重之前**，理由是报错要说对原因：
  //    一段注入文本就算和库里某条撞了，用户该看到的是「这条像注入」，
  //    而不是「和 n0123 太像，加 --force-merge」。何况 --force-merge 会**放过**它。
  //    reject 才算拒写；warn 只是带一个标记往下走（见 threats.mjs 文件头的取舍）。
  let threat = null;
  if (cfg.threatScan) {
    threat = scanThreat(text);
    if (threat.level === 'reject') {
      return { ok: false, reason: 'threat', threat };
    }
  }

  let nearest = null;
  for (let i = 0; i < existingTexts.length; i++) {
    const other = existingTexts[i];

    // ① 指纹完全相同（不分长短，短文本也查）
    if (sha1(normalizeForHash(other)) === fp) {
      return { ok: false, reason: 'duplicate', nearest: { index: i, jaccard: 1 } };
    }

    // ② 近重复（短文本跳过；粒度差太多也跳过）
    if (tooShortForNearDup) continue;
    if (lengthRatioSkipped(text, other, cfg.maxLenRatio)) continue;
    // 「只改了数值」= 新事实，先于 Jaccard 放行（详见 numbersOnlyDiff 的说明）
    if (numbersOnlyDiff(text, other)) continue;
    const j = jaccard(text, other);
    if (!nearest || j > nearest.jaccard) nearest = { index: i, jaccard: j };
    if (j >= cfg.jaccardThreshold) {
      return { ok: false, reason: 'near-duplicate', nearest };
    }
  }

  // ③ 太长只警告
  if (chars > cfg.warnChars) {
    return { ok: true, warn: 'too-long', nearest, ...(threat ? { threat } : {}) };
  }
  return { ok: true, nearest, ...(threat ? { threat } : {}) };
}
