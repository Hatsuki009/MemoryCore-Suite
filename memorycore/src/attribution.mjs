// memorycore/src/attribution.mjs —— 引用归因（P1-4，2026-12-02）
//
// 要回答的问题：这一轮**注入过**的几条记忆里，模型实际用上了哪几条？
//
// 为什么不能只看「回复里出现了 id」：模型从不在正文里报 id。可行证据只有两类：
//   ① 回复里出现了那条记忆的**硬标识**（端口 29481、BV 号、路径、UUID）——
//      这类东西一旦出现，几乎必然来自那条记忆，误判率极低；
//   ② 回复与那条记忆**共享足够多的实词 token** —— 弱一些，但覆盖「没有硬标识、
//      只有语义」的一大半情况（比如「星穹音频服务的端口保持默认就行」）。
//   两条并用：A 命中即算，否则看 B。
//
// 为什么阈值给 2 个 token 且占比 ≥ 25%：
//   只给「≥2 个交集」会被长记忆刷爆 —— 一条 200 字的记忆能和任何回复凑出两个 2-gram。
//   除以 itemTokens.size 之后，长记忆要有**成比例**的重合才算数，短记忆（本来就该
//   更容易被完整复述）不会被这条卡死。虚词已经在 text.mjs 的分词层删掉了
//   （stripStops + 长度 ≥ 2 过滤），所以「的」「不」这类不会凑进交集。
//
// ⚠ 铁律：**永不抛**。这个函数跑在采集器的会话事件回调里，
//   抛一次就是「模型回了一句话，采集器挂了」—— 归因是旁路观测，
//   它的价值与「聊天能不能继续」不是一个量级（与 usegate.mjs 同一条纪律）。

import { containsWholeToken, extractHardTokens, tokenSet } from './text.mjs';

/** 硬标识的最短长度：端口 29481（5）、BV 号（12）；4 是「群号/时间戳」那档的下限。
 *  再短的（`v4`、`9.9`）当硬标识会把普通数字全变成证据。 */
const MIN_HARD_LEN = 4;

/** 判据 B 的两个门槛：交集个数 + 占该条记忆 token 的比例 */
const MIN_INTER = 2;
const MIN_RATIO = 0.25;

/** 只留长度 ≥ 2 的 token（单字虚词/单字实词都不参与计数） */
function longTokens(text) {
  const out = new Set();
  try {
    for (const t of tokenSet(text)) {
      if (typeof t === 'string' && [...t].length >= 2) out.add(t);
    }
  } catch {
    /* 分词炸了就当没有 token */
  }
  return out;
}

/** 硬标识是否出现在回复里：先整词（技术词大小写有意义），再退到大小写不敏感子串 */
function appearsIn(replyRaw, replyLower, tok) {
  if (!tok) return false;
  if (containsWholeToken(replyRaw, tok)) return true;
  return replyLower.includes(tok.toLowerCase());
}

/**
 * 判断一条助手回复引用了哪些被注入的记忆。
 *
 * @param {string} replyText 助手这一轮的回复正文
 * @param {Array<{id:string, text:string}>} injectedItems 这一轮注入过的条目
 * @returns {string[]} 命中的 id，**保持输入顺序**，已去重
 */
export function detectReferencedIds(replyText, injectedItems) {
  try {
    if (typeof replyText !== 'string' || !replyText.trim()) return [];
    if (!Array.isArray(injectedItems) || !injectedItems.length) return [];

    const replyRaw = replyText;
    const replyLower = replyText.toLowerCase();
    const replyTokens = longTokens(replyText);

    const out = [];
    const seen = new Set();

    for (const item of injectedItems) {
      const id = String(item?.id ?? '');
      if (!id || seen.has(id)) continue;
      const text = typeof item?.text === 'string' ? item.text : '';
      if (!text) continue;

      // ---- 判据 A：硬标识命中 ----
      let hitA = false;
      try {
        for (const tok of extractHardTokens(text)) {
          if ([...tok].length < MIN_HARD_LEN) continue;
          if (appearsIn(replyRaw, replyLower, tok)) {
            hitA = true;
            break;
          }
        }
      } catch {
        hitA = false;
      }

      // ---- 判据 B：非虚词 token 重合 ----
      let hitB = false;
      if (!hitA && replyTokens.size) {
        const itemTokens = longTokens(text);
        if (itemTokens.size) {
          let inter = 0;
          for (const t of itemTokens) if (replyTokens.has(t)) inter += 1;
          if (inter >= MIN_INTER && inter / Math.max(1, itemTokens.size) >= MIN_RATIO) hitB = true;
        }
      }

      if (hitA || hitB) {
        seen.add(id);
        out.push(id);
      }
    }

    return out;
  } catch {
    // 旁路永不抛：归因失败就是这一轮没记到引用，not 一个能挡住采集的错
    return [];
  }
}

// ───────────────────── 进程内「上一轮注入了什么」的轻量缓存 ─────────────────────
//
// 为什么要放在这里、而不是 index.js 自己存一份：
//   注入发生在 plugin/lib/index.js（buildInjection），引用归因发生在
//   plugin/lib/collect.js（会话事件回调）。两个模块互相 import 会成环，
//   而这份数据又必须跨模块共享 —— 所以落在一个两边都能 import 的**第三方小模块**里。
//
// 为什么只在进程内（Map）、不落盘：
//   它描述的是「刚才那一轮注入了什么」，生命周期就是一次对话的几秒到几分钟。
//   落盘反而危险：重启后读到上一进程的旧 payload，会把别的一轮对话的记忆
//   误记成「被引用」。重启了就重新开始，这是正确语义而不是缺陷。
//
// 为什么是**消费语义**（consume 取出即删）：
//   同一次注入只该被归因一次。留着的话，用户连续两轮说「好的」，
//   第二轮会拿第一轮的 items 再判一次，把偶然词汇重合记成两次引用 —— 有用率虚高。

/** sid -> { refId, items, at } */
const _last = new Map();

/** 缓存条目上限：超过就丢最早插入的若干个。会话量正常时远达不到，
 *  但没有上限的 Map 在长跑进程里就是一处泄漏。 */
const MAX_ENTRIES = 256;

/**
 * 记住「这一轮给 sid 注入了什么」。sid 为空时**不存**（认不出会话就别记，
 * 否则所有匿名轮次会挤在同一个 key 上互相覆盖）。
 *
 * @param {string} sid 会话 id
 * @param {{refId?:string, items?:Array, at?:number|string}} payload
 * @returns {object|null} 存下的 payload（异常时 null），永不抛
 */
export function rememberLastInjection(sid, payload) {
  try {
    if (!sid) return null;
    if (!payload || typeof payload !== 'object') return null;
    const key = String(sid);
    // 浅拷贝：调用方后续改自己的对象不该改到缓存里的那份
    const row = { ...payload };
    _last.set(key, row);
    if (_last.size > MAX_ENTRIES) {
      for (const k of _last.keys()) {
        if (_last.size <= MAX_ENTRIES) break;
        _last.delete(k);
      }
    }
    return row;
  } catch {
    return null;
  }
}

/**
 * 取出并删除「上一轮注入了什么」。超过 maxAgeMs 视为过期：返回 null 并清理。
 *
 * `at` 收两种写法：毫秒时间戳（number）或 ISO 字符串；都解析不出来时
 * 按「没超时」处理 —— 认不出年龄不该反过来把刚存下的数据判死。
 *
 * @param {string} sid
 * @param {number} [maxAgeMs=300000]
 * @returns {object|null}
 */
export function consumeLastInjection(sid, maxAgeMs = 300_000) {
  try {
    if (!sid) return null;
    const key = String(sid);
    const row = _last.get(key);
    if (!row) return null;

    // 取出即删：无论过不过期都不留（过期的那份更没有留的理由）
    _last.delete(key);

    const raw = row?.at;
    const at = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
    if (!Number.isFinite(at)) return row;

    const ttl = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : 300_000;
    return Date.now() - at > ttl ? null : row;
  } catch {
    return null;
  }
}
