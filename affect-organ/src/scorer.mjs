// @ts-check
// affect-organ / src/scorer.mjs —— 0 Token 规则版情感与关系评估策略（Policy）
//
// 严格遵循“机制在内核（memory-core），策略在外设（affect-organ）”原则。

const POSITIVE_WARM_RE = /(?:谢谢|感谢|辛苦|喜欢|开心|暖心|安心|靠谱|信任|懂我|太棒|救命|真好|陪我|默契|appreciate|grateful|thank|trust|happy|love|awesome)/i;
const NEGATIVE_HURT_RE = /(?:生气|失望|难过|烦躁|崩溃|讨厌|背叛|骗我|敷衍|生气了|冷漠|委屈|后悔|angry|disappointed|betray|frustrated|upset|hurt)/i;
const HIGH_AROUSAL_RE = /(?:底线|绝不|千万别|核心|关键|约定|承诺|生产事故|紧急|大事|永远|never|promise|critical|urgent|always)/i;
const LOW_SIGNAL_RE = /(?:随便|顺口一提|路过|无所谓|哈哈|嗯嗯|好的|ok|whatever)/i;

/**
 * @typedef {object} AffectSignal
 * @property {number} valenceDelta   效价变化（-0.4 .. +0.4）
 * @property {number} arousalDelta   唤醒度变化（-0.2 .. +0.4）
 * @property {number} trustDelta     信任度变化（-0.25 .. +0.25）
 * @property {number} intimacyDelta  亲密度变化（-0.2 .. +0.25）
 * @property {'core' | 'important' | 'irrelevant' | null} suggestedSalience 建议写回 memory-core 内核的显著性
 * @property {string} reason         可审计的人类可读判定理由
 */

/**
 * 对一条新落盘的记忆文本评估情感与关系冲击。
 * @param {string} text
 * @returns {AffectSignal}
 */
export function evaluateAffectSignal(text) {
  const s = String(text ?? '').trim();
  if (!s) {
    return {
      valenceDelta: 0,
      arousalDelta: 0,
      trustDelta: 0,
      intimacyDelta: 0,
      suggestedSalience: null,
      reason: 'empty',
    };
  }

  const pos = POSITIVE_WARM_RE.test(s);
  const neg = NEGATIVE_HURT_RE.test(s);
  const hi = HIGH_AROUSAL_RE.test(s);
  const lo = LOW_SIGNAL_RE.test(s);

  let valenceDelta = 0;
  let arousalDelta = 0;
  let trustDelta = 0;
  let intimacyDelta = 0;
  /** @type {'core' | 'important' | 'irrelevant' | null} */
  let suggestedSalience = null;
  /** @type {string[]} */
  const reasons = [];

  if (pos) {
    valenceDelta += 0.25;
    arousalDelta += 0.1;
    trustDelta += 0.12;
    intimacyDelta += 0.12;
    reasons.push('正向暖意/信任线索');
  }
  if (neg) {
    valenceDelta -= 0.3;
    arousalDelta += 0.2;
    trustDelta -= 0.15;
    intimacyDelta -= 0.08;
    reasons.push('负向冲突/情绪波动线索');
  }
  if (hi) {
    arousalDelta += 0.25;
    if (pos) intimacyDelta += 0.08;
    reasons.push('高唤醒承诺/底线线索');
  }
  if (!pos && !neg && !hi && lo) {
    arousalDelta -= 0.05;
    suggestedSalience = 'irrelevant';
    reasons.push('低信息闲聊信号');
  }

  // 显著性策略：高唤醒或强烈正负情绪，反哺给 memory-core 内核保护与提权
  if (hi && (pos || neg)) {
    suggestedSalience = 'core';
  } else if (hi || pos || neg) {
    suggestedSalience = 'important';
  }

  return {
    valenceDelta: Number(valenceDelta.toFixed(3)),
    arousalDelta: Number(arousalDelta.toFixed(3)),
    trustDelta: Number(trustDelta.toFixed(3)),
    intimacyDelta: Number(intimacyDelta.toFixed(3)),
    suggestedSalience,
    reason: reasons.length ? reasons.join(' + ') : '中性常规记录',
  };
}
