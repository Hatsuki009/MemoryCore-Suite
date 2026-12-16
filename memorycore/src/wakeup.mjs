#!/usr/bin/env node
// memorycore / src/wakeup.mjs —— 零成本「醒来感知」开场块
//
// 要解决的那件事：人和助手隔了 12 小时、隔了 3 天再开口，助手的反应永远是同一句
// 「好的，有什么可以帮你」。它**不知道中间隔了很久**，因为上下文里没有"时间"这个维度。
//
// 补这个维度的正确做法不是让模型去算时间（那要多一次调用、还可能算错），
// 而是**在注入里放一行已经算好的话**：
//
//   【醒来感知】
//   现在是上午，距上次对话已过约 12 小时。上次收尾聊到：今晚先把文档结构定下来。
//
// 这一行不花任何 token 预算以外的钱 —— 它是纯本地计算，零模型调用。
//
// ── 三条纪律 ────────────────────────────────────────────────────────
//
// ① **绝不刷屏**。间隔短于 minGapMinutes（默认 30）就静默返回空串。
//    每条消息都来一句「距上次对话已过约 3 分钟」是灾难，不是人格。
//
// ② **绝不泄漏**。当前会话自己的记录要排除（"你刚才说的"不是"醒来感知"）；
//    注入开关关掉的会话（injectAllowed === false）整条跳过 —— 那个会话里
//    写进 raw/ 的东西，凭"它存在"这一条不该被别的会话看见。
//
// ③ **绝不抛**。raw/ 是旁路日志，可能被手动删、被写到一半、被别的工具改过格式。
//    任何一条读不出来就跳过那一条，读不出整个文件就跳过那个文件，
//    最终读不到任何东西就返回 `{ text: '', skipped: 'no-raw' }`。
//    **一个醒不来的开场块不该让整轮开工失败。**

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { injectAllowed } from './session-flags.mjs'

/** 间隔短于这个值就静默（分钟）。30 分钟是按"人离开键盘去干别的事"定的。 */
const DEFAULT_MIN_GAP_MINUTES = 30
/** 整块字符预算（码点，不是 UTF-16 单元）。 */
const DEFAULT_MAX_CHARS = 220
/** 往最近几个月找。raw/ 按月归档，跨月一次对话完全正常（23:50 聊到 00:10）。 */
const SCAN_MONTHS = 3
/** 收尾摘要自己的预算，留出余量给前面那句时段与间隔。 */
const TAIL_MAX_CHARS = 90
/** 最多回看几条记录来拼收尾摘要。 */
const TAIL_TURNS = 4
/** 收尾摘要最多留几句。 */
const TAIL_SENTENCES = 2

/**
 * `now` → 毫秒。认数字 / Date / ISO 串，认不出来就当"现在"。
 *
 * @param {unknown} now
 * @returns {number}
 */
function toMs(now) {
  if (now === null || now === undefined) return Date.now()
  if (now instanceof Date) {
    const t = now.getTime()
    return Number.isNaN(t) ? Date.now() : t
  }
  if (typeof now === 'number') return Number.isFinite(now) ? now : Date.now()
  if (typeof now === 'string') {
    const t = Date.parse(now)
    return Number.isNaN(t) ? Date.now() : t
  }
  return Date.now()
}

/**
 * 本地小时 → 时段名。分档刻意粗：**说得越细越像机器**（"上午十点十七分"没人这么说）。
 *
 * @param {number} hour 0-23
 * @returns {string}
 */
function slotOf(hour) {
  if (hour >= 5 && hour <= 8) return '清晨'
  if (hour >= 9 && hour <= 11) return '上午'
  if (hour >= 12 && hour <= 13) return '中午'
  if (hour >= 14 && hour <= 17) return '午后'
  if (hour >= 18 && hour <= 21) return '傍晚'
  return '深夜' // 22-23, 0-4
}

/**
 * 间隔 → 人话（**不带"约"**，"约"由模板加，避免"约约"）。
 *
 * 单位只在跨过下一个量级时才换：59 分钟说"59 分钟"不说"1 小时"，
 * 47 小时说"47 小时"不说"2 天" —— 人对"多久"的精度感受跟这个一致。
 *
 * @param {number} minutes 非负整数
 * @returns {string}
 */
function gapLabelOf(minutes) {
  if (minutes < 60) return `${minutes} 分钟`
  // 小时也取整到最近：59 分钟进位成"1 小时"、11 小时 59 分进位成"12 小时"。
  // 相邻单位之间不留缝（不然 1 小时 59 分会被说成"1 小时"，差了一半）。
  if (minutes < 47.5 * 60) return `${Math.round(minutes / 60)} 小时`
  return `${Math.round(minutes / 1440)} 天`
}

/**
 * 按**码点**截断。`String.prototype.slice` 按 UTF-16 单元切，
 * 切在 emoji / 生僻字中间会留下半个代理对，渲染出来是"�"。
 *
 * @param {string} s
 * @param {number} max
 * @returns {string}
 */
function clampChars(s, max) {
  const chars = [...String(s ?? '')]
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

/** 空白归一：换行/多空格压成单个空格，首尾去空。 */
function oneLine(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 列出最近几个月的 raw/ 目录名（`YYYYMM`），新的在前。
 *
 * @param {string} root
 * @returns {string[]}
 */
function recentMonths(root) {
  let names = []
  try {
    names = readdirSync(join(String(root ?? ''), 'raw'), { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^\d{6}$/.test(e.name))
      .map((e) => e.name)
  } catch {
    return [] // 还没有 raw/ = 这个库还没采集过，不是错误
  }
  return names.sort().reverse().slice(0, SCAN_MONTHS)
}

/**
 * 读最近几个月里所有能解析的记录。
 *
 * 坏行**逐行跳过**而不是整文件放弃：raw/ 是 append 写的，写到一半断电会留半行，
 * 但那半行前面的几十条都是好的，没有理由因为最后一行坏掉就全丢。
 *
 * @param {string} root
 * @param {string[]} months
 * @returns {Array<{sessionId:string, role:string, text:string, tsMs:number}>}
 */
function readTurns(root, months) {
  const out = []
  for (const month of months) {
    const dir = join(String(root ?? ''), 'raw', month)
    let files = []
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'))
    } catch {
      continue
    }
    for (const f of files) {
      let raw = ''
      try {
        raw = readFileSync(join(dir, f), 'utf8')
      } catch {
        continue
      }
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue
        let rec = null
        try {
          rec = JSON.parse(line)
        } catch {
          continue // 半行/坏行
        }
        if (!rec || typeof rec !== 'object') continue
        const text = typeof rec.text === 'string' ? rec.text : ''
        if (!text.trim()) continue
        const tsMs = Date.parse(String(rec.ts ?? ''))
        if (Number.isNaN(tsMs)) continue // 没有可信时间就没法算间隔，这条不参与
        out.push({
          sessionId: String(rec.sessionId ?? ''),
          role: String(rec.role ?? 'unknown'),
          text,
          tsMs,
        })
      }
    }
  }
  // 稳定排序：同一毫秒的按读入顺序（`sort` 在 V8 上是稳定的），
  // 这样"最后一句"不会因为月份目录顺序而在两条同刻记录间乱跳
  return out.sort((a, b) => a.tsMs - b.tsMs)
}

/**
 * 从最后几条记录里抽一张"上次聊到哪儿"的摘要。
 *
 * 挑法：取最后 TAIL_TURNS 条（**排除当前会话**），拼成一句，按句末标点切成句子，
 * 只留最后 TAIL_SENTENCES 句 —— 收尾永远在结尾，开头那句"在吗"没有信息量。
 *
 * @param {Array<{role:string, text:string}>} turns 时间正序
 * @returns {string}
 */
function tailOf(turns) {
  const recent = turns.slice(-TAIL_TURNS)
  if (!recent.length) return ''
  // 把多行正文压成一行再切句：一条记录里带换行的很正常（代码块、列表）
  const merged = oneLine(recent.map((t) => oneLine(t.text)).filter(Boolean).join(' '))
  if (!merged) return ''
  // 保留句末标点（`split` 带捕获组），这样拼回去还是完整句子
  const sentences = merged.split(/(?<=[。！？!?；;])/).map((s) => s.trim()).filter(Boolean)
  const picked = (sentences.length ? sentences : [merged]).slice(-TAIL_SENTENCES).join('')
  return clampChars(picked, TAIL_MAX_CHARS)
}

/**
 * 生成「醒来感知」开场块。
 *
 * **零模型调用、零网络、纯本地读**。所有失败路径都收敛成 `text: ''`。
 *
 * @param {string} root 库根（memoryRoot()）
 * @param {object} [opts]
 * @param {number|string|Date} [opts.now] 现在；缺省 = 真实当前时间（测试可注入）
 * @param {number} [opts.minGapMinutes=30] 间隔短于它就静默
 * @param {string} [opts.currentSessionId] 当前会话 id，其记录不参与（"你刚说的"不算醒来感知）
 * @param {number} [opts.maxChars=220] 整块字符预算（码点）
 * @returns {{text:string, skipped?:'no-raw'|'recent', gapMinutes?:number, slot?:string, lastSessionId?:string}}
 */
export function buildWakeupBlock(root, opts = {}) {
  try {
    const nowMs = toMs(opts?.now)
    const minGap = Number.isFinite(Number(opts?.minGapMinutes))
      ? Math.max(0, Number(opts.minGapMinutes))
      : DEFAULT_MIN_GAP_MINUTES
    const maxChars = Number.isFinite(Number(opts?.maxChars))
      ? Math.max(1, Number(opts.maxChars))
      : DEFAULT_MAX_CHARS
    const currentSid = String(opts?.currentSessionId ?? '')

    const all = readTurns(root, recentMonths(root))
    if (!all.length) return { text: '', skipped: 'no-raw' }

    // 当前会话自己的记录不参与；注入关掉的会话整条跳过。
    // 两件事分开写而不是合成一个 filter：前者是"语境不对"，后者是"不该看"，混起来以后没人分得清。
    const visible = all.filter((t) => {
      if (!t.sessionId) return false
      if (currentSid && t.sessionId === currentSid) return false
      // 判不出开关就按"允许"走：injectAllowed 只在**明确关掉**时返回 false，
      // 读不到 flags 文件时它本身就给 true —— 这里不再叠一层自己的判断
      try {
        return injectAllowed(root, t.sessionId) !== false
      } catch {
        return true
      }
    })
    if (!visible.length) return { text: '', skipped: 'no-raw' }

    const last = visible[visible.length - 1]
    const gapMs = nowMs - last.tsMs
    // 负数 = 最后一条的时间戳在"现在"之后（补写历史、或系统时钟被改过）。
    // 那种情况不说"距上次对话已过约 -3 小时"，直接静默 —— 算不准就不开口。
    if (!Number.isFinite(gapMs) || gapMs < 0) return { text: '', skipped: 'recent', gapMinutes: 0 }

    // 取整到**最近**的分钟而不是向下：模板里已经写了"约"，
    // 再向下取整就成了"约 11 小时"（真的过了 11 小时 59 分 30 秒），比不写"约"还误导。
    // 阈值判定用的是取整后的值，所以 minGap=30 时 29 分 40 秒算 30 → 不静默，符合"约半小时"的语感。
    const gapMinutes = Math.round(gapMs / 60_000)
    if (gapMinutes < minGap) return { text: '', skipped: 'recent', gapMinutes }

    const slot = slotOf(new Date(nowMs).getHours())
    const tail = tailOf(visible)

    const lines = ['【醒来感知】']
    const head = `现在是${slot}，距上次对话已过约 ${gapLabelOf(gapMinutes)}。`
    // 收尾摘要是"可选装饰"：抽不出来时宁可只说时段与间隔，也不要说"上次收尾聊到："后面空着
    lines.push(tail ? `${head}上次收尾聊到：${tail}` : head)
    const text = clampChars(lines.join('\n'), maxChars)

    return { text, gapMinutes, slot, lastSessionId: last.sessionId }
  } catch {
    // 兜底：raw/ 是旁路日志，任何形态的意外都不该让开工失败
    return { text: '', skipped: 'no-raw' }
  }
}
