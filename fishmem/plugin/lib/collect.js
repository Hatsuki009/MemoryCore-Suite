// dsh-memorycore / collect.js —— 采集编排（T1）：攒批 → 调模型 → 解析 → 过闸 → 写核
//
// ── 它补的是哪个缺口（2026-12-01）──
//
//   桥接原来自己维护一套写通道：`feedMemoryWindow` 攒批（bridge.js:3701）、
//   `maybeQueueMemoryExtraction` 排队（3720）、`ensureMemoryExtractSession` **另起一个 DSH 会话**
//   当抽取器（3750）、`runMemoryExtraction` 拼 prompt → 调那个会话 → 解析 → `writeCandidates`（3795）。
//   插件这边一条都没有：库是只读的，对话里产生的新事实永远进不去。
//
//   这一份就是那套编排在 DSH 进程内的等价物，**但绕法不要学**：
//     · 不另起会话 —— 插件里直接 `ctx.llm.stream()`（@deepseek-ai/dsh-llm 的公开 API）
//     · 不自己拼 HTTP —— 一个 async 函数就够
//     · 不 import 桥接文件 —— prompt/质量闸/策略闸已经从桥上**搬**成 plugin/lib/extract.js
//       与 plugin/lib/policy.js（那两份的注释里写了来历与"只在这份上改"的纪律）
//
// ── 挂哪个节点 ──
//
//   `session/event`（dsh-session/src/index.ts:62-79，post-commit fire-and-forget）。
//   不是 `agent/inbox/inserted` —— 那个事件**不是每轮都来**（实测 76 次注入只收到 24 次，
//   见 plugin/lib/index.js:1110 附近的老注释）。也不是 `agent/pre-step`：那一步之前
//   助手的话还没落盘，"成对"拿不到。
//   所以口径是：`user/message` + `assistant/message` 攒着，`turn/end` 时结算这一轮。
//
//   ⚠ 这套旁听与传输无关：QQ 桥接走的是官方 RPC，和本地窗口写进同一份日志 ——
//     所以 QQ 会话与本地窗口**一视同仁**，桥接一行代码都不用改。
//
// ── 两个闸（缺一不可）──
//
//   T1 采集开关：`session-flags.js` 的 `collectAllowed(root, sid)`。**每次触发前判一次，
//      不在攒批时判** —— 开关是随时可翻转的（界面点一下），攒批时不代表结算时还开着。
//      关掉的会话：缓冲**立刻清空**，不是"留着等它开"（留着等于偷偷采集了内容）。
//   成本闸：见下面 COLLECT_DEFAULTS 的 everyTurns / minMessages / minChars / minIntervalMs，
//      四个都要满足才起一次模型调用。
//
// ── 失败怎么办 ──
//
//   抽取是**旁路**：任何异常都在这里吃掉并写一行日志，绝不向 `session/event` 抛
//   （那里抛等于让宿主的 append feed 里出现一个插件异常）。但"安静"不等于"装死"：
//   每一次尝试都落 `<库根>/logs/collect-YYYYMM.jsonl`，成功记写了哪几条、失败记为什么。

import { appendFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { collectAllowed, sessionIdOf } from './session-flags.js'
import {
  buildMemoryExtractionPrompt,
  parseMemoryExtraction,
  takeWindow,
  validateCandidates,
  EXTRACT_LIMITS,
} from './extract.js'
import { classify, policySummary, VERDICT } from './policy.js'
import { writeNode } from '../../src/store.mjs'
import { appendRawTurn } from '../../src/raw.mjs'
// 引用归因（P1-4，2026-12-02）：注入侧（plugin/lib/index.js 的 recordInjection）把
// 「这一轮给这个 sid 注入了什么」存进 attribution 的进程内缓存，采集这边在助手回完话后
// 取出来判「实际用上了哪几条」，再交给 usegate 记 referenced 事件。
// 判据与阈值全在 src/attribution.mjs（硬标识优先、实词重合兜底），这里只做搬运。
import { consumeLastInjection, detectReferencedIds } from '../../src/attribution.mjs'
import { markReferenced } from '../../src/usegate.mjs'

/**
 * 采集编排的缺省参数。**每一个都有来历，不是旋钮**。
 *
 * everyTurns = 4
 *   为什么不是 1（每轮都抽）：一次抽取要发一次完整的对话批次（约 2–4 千 token）。
 *   按每轮抽，一段 40 个来回的对话 = 40 次调用，而其中大部分轮次没有新事实。
 *   为什么不是 20：那要等 10 个来回才抽一次，中途会话被压缩/搬家就可能丢一批。
 *   4 轮 ≈ 8 条消息（一句问 + 一句答算两条），正好等于桥接的 MIN_WINDOW_MESSAGES。
 *
 * minMessages = 8 / maxMessages = 60 —— 与桥接完全一致（extract.js 里那两个常量）。
 *
 * minChars = 1200
 *   8 条消息但全是"在吗""嗯""好"这种，抽出来只会是噪声 —— 而一次模型调用的钱照付。
 *   1200 字 ≈ 每条约 150 字，是"这段对话里确实说了点事"的经验下限。
 *
 * minIntervalMs = 120000（2 分钟）
 *   攒批阈值都满足时，连着几个 turn/end 可能一分钟内各触发一次（长会话一次进来五句）。
 *   这条把两次抽取压开，同时防止"上一批还没跑完又起一批"。
 *
 * maxTokens = 1200
 *   一批最多 24 条 × 每条 ≤300 字，正常输出在 600–1000 token 之间；1200 是够用的上限，
 *   再大只是给"模型开始解释"留空间。
 */
export const COLLECT_DEFAULTS = Object.freeze({
  enabled: true,
  everyTurns: 4,
  minMessages: EXTRACT_LIMITS.MIN_WINDOW_MESSAGES,
  maxMessages: EXTRACT_LIMITS.MAX_WINDOW_MESSAGES,
  minChars: 1200,
  minIntervalMs: 120000,
  maxTokens: 1200,
  maxItems: EXTRACT_LIMITS.MAX_ITEMS_PER_BATCH,
  temperature: 0.1,
  timeoutMs: 90000,
  /** 缓冲里最多留多少条消息。超过就丢最老的 —— 防止"永远凑不够阈值"的会话把内存吃掉。 */
  maxBuffer: 200,
  /** 显式指定抽取用的模型；空 = 用会话自己那条路由（见 resolveModel）。 */
  provider: '',
  model: '',
  /** 写进节点的 source 标记。以后要一键筛掉自动写入的，就靠它和「自动抽取」标签。 */
  source: 'plugin:auto-extract',
})

/** 宿主的这些 `user/message` 不是人说的话（与 index.js 的 HOST_SOURCE_KINDS 同一份口径）。 */
const HOST_SOURCE_KINDS = new Set([
  'runtime-context',
  'skill-catalog',
  'time-context',
  'tool-jobs',
  'compact-checkpoint',
])

function isHostSourced(d) {
  try {
    const k = d?.source?.kind
    return typeof k === 'string' && HOST_SOURCE_KINDS.has(k)
  } catch {
    return false
  }
}

/**
 * 一条消息的正文。
 *
 * 与 index.js 的 `textOfMessage` 同口径，但**只取 text 块**：注入路径上什么块都拼
 * （宁可多给），采集路径上拼进 tool-call/图片会污染抽取语料。
 */
export function messageText(message) {
  const CAP = 20000
  try {
    if (!message) return ''
    if (typeof message === 'string') return message.slice(0, CAP)
    if (typeof message.text === 'string') return message.text.slice(0, CAP)
    if (typeof message.content === 'string') return message.content.slice(0, CAP)
    if (Array.isArray(message.content)) {
      const parts = []
      for (const b of message.content) {
        if (typeof b === 'string') parts.push(b)
        else if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
      }
      if (parts.length) return parts.join(' ').slice(0, CAP)
    }
  } catch {
    /* 读不出来就当这条没有正文 */
  }
  return ''
}

/**
 * 这个会话在用哪个模型。
 *
 * 顺序（与老的 dsh-fish-memory 插件同一套判据，那套在真机上跑过）：
 *   ① 配置显式指定（`extract.provider/model`）—— 主人在 config.json 里写死的那条
 *   ② 会话自己的请求头（`session.requestHeader().config`）—— 最省事：它一定存在，
 *      而且**跟着这个会话走**（本地窗口和 QQ 会话可能不是同一个模型）
 *   ③ `agentDefaultModel` 服务的当前选择 —— 会话还没发过请求时兜底
 * 都没有 → 返回 null，这一批不抽（记日志），**不猜**。
 *
 * @param {{cfg?: object, session?: object, getDefaultModel?: () => any}} p
 * @returns {{provider: string, model: string, from: string} | null}
 */
export function resolveModel(p = {}) {
  const cfg = p.cfg ?? {}
  if (typeof cfg.provider === 'string' && cfg.provider && typeof cfg.model === 'string' && cfg.model) {
    return { provider: cfg.provider, model: cfg.model, from: 'config' }
  }
  try {
    const header = p.session && typeof p.session.requestHeader === 'function' ? p.session.requestHeader() : null
    const c = header && header.config
    if (c && typeof c.provider === 'string' && c.provider && typeof c.model === 'string' && c.model) {
      return { provider: c.provider, model: c.model, from: 'session' }
    }
  } catch {
    /* 拿不到就看下一条 */
  }
  try {
    const sel = typeof p.getDefaultModel === 'function' ? p.getDefaultModel() : null
    if (sel && typeof sel.provider === 'string' && sel.provider && typeof sel.model === 'string' && sel.model) {
      return { provider: sel.provider, model: sel.model, from: 'default' }
    }
  } catch {
    /* 同上 */
  }
  return null
}

/** 月分片日志文件名（与 bridge 的 extract-YYYYMM.jsonl 同一口径，方便一起看）。 */
export function collectLogPath(root, d = new Date()) {
  const month = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`
  return join(root, 'logs', `collect-${month}.jsonl`)
}

/**
 * 造一个采集器。**纯依赖注入**：不碰 DSH 的 ctx，便于自测用假 ctx / 假 llm 验。
 *
 * @param {{
 *   root: string,
 *   config?: object,
 *   getLlm?: () => any,
 *   getDefaultModel?: () => any,
 *   writeNodeFn?: Function,
 *   guard?: object,
 *   now?: () => Date,
 *   log?: (msg: string, entry?: object) => void,
 * }} opts
 */
export function createCollector(opts = {}) {
  const root = opts.root
  const cfg = { ...COLLECT_DEFAULTS, ...(opts.config ?? {}) }
  const now = typeof opts.now === 'function' ? opts.now : () => new Date()
  const writeNodeFn = typeof opts.writeNodeFn === 'function' ? opts.writeNodeFn : writeNode

  /** sid → { messages, chars, turns, lastAt, busy } */
  const buffers = new Map()
  /** sid → 上一次抽取完成的时间戳（ms），用于 minIntervalMs */
  const lastRun = new Map()
  /** 已经为"这个会话被关掉采集"记过一行的 sid —— 只记一次，不然就是心跳日志。 */
  const offLogged = new Set()
  const stats = {
    triggered: 0,
    calls: 0,
    written: 0,
    refused: 0,
    errors: 0,
    skipped: {},
    // T3 原文层：写入条数 / 字节 / 失败数 / 第一条失败原因（诊断用，不含正文）
    rawWritten: 0,
    rawBytes: 0,
    rawFailed: 0,
    rawLastError: '',
  }

  function skip(why) {
    stats.skipped[why] = (stats.skipped[why] ?? 0) + 1
  }

  function bufOf(sid) {
    let b = buffers.get(sid)
    if (!b) {
      b = { messages: [], chars: 0, turns: 0, lastAt: 0, busy: false }
      buffers.set(sid, b)
    }
    return b
  }

  function push(sid, speaker, text) {
    const t = String(text ?? '').trim()
    if (!t) return
    const b = bufOf(sid)
    b.messages.push({ speaker, text: t })
    b.chars += [...t].length
    // 上限：丢最老的。丢的时候把字数也减掉，否则 chars 会永远虚高、阈值再也对不上。
    while (b.messages.length > cfg.maxBuffer) {
      const gone = b.messages.shift()
      b.chars -= [...String(gone?.text ?? '')].length
    }
    b.lastAt = now().getTime()
  }

  function logLine(entry) {
    try {
      mkdirSync(join(root, 'logs'), { recursive: true })
      appendFileSync(collectLogPath(root, now()), `${JSON.stringify(entry)}\n`, 'utf8')
    } catch {
      /* 日志是旁路 */
    }
    try {
      if (typeof opts.log === 'function') opts.log('[dsh-memorycore] 采集', entry)
    } catch {
      /* ignore */
    }
  }

  /** 库没初始化就**拒绝写**：`writeNode` 会自己 mkdir，写歪了照样"成功"（桥接踩过，见 memory-writer.mjs）。 */
  function libraryReady() {
    try {
      return existsSync(join(root, 'nodes', 'nodes.jsonl'))
    } catch {
      return false
    }
  }

  /**
   * 真抽一批。**绝不抛** —— 返回一条日志形状的结果（自测也拿它当"到底发生了什么"）。
   * @returns {Promise<object>}
   */
  async function runBatch(sid, session, messages) {
    const t0 = Date.now()
    const entry = {
      at: now().toISOString(),
      sid,
      messages: messages.length,
      chars: messages.reduce((s, m) => s + [...String(m.text ?? '')].length, 0),
      model: null,
      parsed: 0,
      accepted: 0,
      rejected: 0,
      written: [],
      refused: [],
      policy: null,
      durMs: 0,
    }

    const llm = (() => {
      try {
        return typeof opts.getLlm === 'function' ? opts.getLlm() : null
      } catch {
        return null
      }
    })()
    if (!llm || typeof llm.stream !== 'function') {
      entry.error = 'no-llm'
      entry.durMs = Date.now() - t0
      stats.errors += 1
      logLine(entry)
      return entry
    }

    const model = resolveModel({ cfg, session, getDefaultModel: opts.getDefaultModel })
    if (!model) {
      entry.error = 'no-model'
      entry.durMs = Date.now() - t0
      stats.errors += 1
      logLine(entry)
      return entry
    }
    entry.model = model

    if (!libraryReady()) {
      entry.error = 'library-not-initialized'
      entry.durMs = Date.now() - t0
      stats.errors += 1
      logLine(entry)
      return entry
    }

    const prompt = buildMemoryExtractionPrompt(messages, { root })
    let raw = ''
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null
    const timer = ctrl ? setTimeout(() => { try { ctrl.abort() } catch { /* ignore */ } }, cfg.timeoutMs) : null
    try {
      stats.calls += 1
      for await (const chunk of llm.stream({
        provider: model.provider,
        model: model.model,
        // 与桥接同一份 prompt，作为**一条 user 消息**发出去（桥接也是这么用的，
        // 而且那套 prompt 的"不可信语料"提醒写在正文里，靠系统提示传会弱一档）。
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: cfg.maxTokens,
        temperature: cfg.temperature,
        ...(ctrl ? { signal: ctrl.signal } : {}),
      })) {
        if (!chunk) continue
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') raw += chunk.text
        if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
          const f = chunk.reason.failure ?? {}
          entry.error = `model-error:${f.code ?? f.message ?? '?'}`
        }
        if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'aborted' && !entry.error) {
          entry.error = 'model-aborted'
        }
      }
    } catch (e) {
      entry.error = `stream-throw:${e?.message ?? e}`
    } finally {
      if (timer) clearTimeout(timer)
    }

    if (entry.error) {
      entry.durMs = Date.now() - t0
      stats.errors += 1
      logLine(entry)
      return entry
    }

    // ---- 解析 + 质量闸（extract.js）----
    const parsed = parseMemoryExtraction(raw)
    entry.parsed = parsed.length
    const { accepted, rejected } = validateCandidates(parsed, { maxItems: cfg.maxItems })
    entry.accepted = accepted.length
    entry.rejected = rejected.length
    if (rejected.length) entry.rejectedSample = rejected.slice(0, 5)

    if (!accepted.length) {
      entry.durMs = Date.now() - t0
      logLine(entry)
      return entry
    }

    // ---- 策略闸（policy.js）：凭证 / 绕过手段 / 第三方隐私 / 过程流水 ----
    const allow = []
    const review = []
    const reject = []
    for (const c of accepted) {
      const v = classify(c)
      if (v.verdict === VERDICT.ALLOW) allow.push(c)
      else {
        const row = { text: String(c.text ?? '').slice(0, 40), reason: `policy-${v.verdict}(${v.why})` }
        entry.refused.push(row)
        if (v.verdict === VERDICT.REVIEW) review.push(row)
        else reject.push(row)
      }
    }
    entry.policy = policySummary({ allow, review, reject })
    if (!allow.length) {
      entry.durMs = Date.now() - t0
      stats.refused += entry.refused.length
      logLine(entry)
      return entry
    }

    // ---- 写库：只走 store.writeNode（发号、三道闸、回读校验都在里面）----
    for (const c of allow) {
      try {
        const res = writeNodeFn(
          root,
          { text: c.text, kind: c.kind ?? 'work', tags: c.tags ?? [], source: cfg.source },
          { guard: opts.guard, now: now() },
        )
        if (res && res.ok) {
          entry.written.push(res.id)
          stats.written += 1
        } else {
          const reason = String(res?.reason ?? 'unknown')
          entry.refused.push({ text: String(c.text ?? '').slice(0, 40), reason })
          stats.refused += 1
        }
      } catch (e) {
        entry.refused.push({ text: String(c?.text ?? '').slice(0, 40), reason: `throw:${e?.message ?? e}` })
        stats.refused += 1
      }
    }

    entry.durMs = Date.now() - t0
    logLine(entry)
    return entry
  }

  /**
   * 结算这一轮：够阈值就起一批（返回的 promise 只在自测里 await；生产路径不 await）。
   * @returns {Promise<object|null>}
   */
  function maybeRun(sid, session) {
    if (!cfg.enabled) {
      skip('disabled')
      return Promise.resolve(null)
    }
    // T1：**每次触发前**判一次。关掉的会话立刻清缓冲 —— 留着等于偷偷采集了内容。
    if (!collectAllowed(root, sid)) {
      const b = buffers.get(sid)
      if (b) {
        b.messages = []
        b.chars = 0
        b.turns = 0
      }
      skip('collect-off')
      // 留一行痕（**每个会话只一次**）：不然"这个会话到底是被关掉了，还是采集坏了"
      // 在日志里长得一模一样。而每次都写就是纯心跳（同行的心跳日志占过 97%）。
      if (!offLogged.has(sid)) {
        offLogged.add(sid)
        logLine({ at: now().toISOString(), sid, skipped: 'collect-off' })
      }
      return Promise.resolve(null)
    }
    const b = bufOf(sid)
    if (b.busy) {
      skip('busy')
      return Promise.resolve(null)
    }
    if (b.turns < cfg.everyTurns) {
      skip('turns')
      return Promise.resolve(null)
    }
    const last = lastRun.get(sid) ?? 0
    if (now().getTime() - last < cfg.minIntervalMs) {
      skip('interval')
      return Promise.resolve(null)
    }
    const window = takeWindow(b.messages, { minMessages: cfg.minMessages, maxMessages: cfg.maxMessages })
    if (!window) {
      skip('too-few-messages')
      return Promise.resolve(null)
    }
    const chars = window.reduce((s, m) => s + [...String(m.text ?? '')].length, 0)
    if (chars < cfg.minChars) {
      skip('too-few-chars')
      return Promise.resolve(null)
    }

    // 取走这一批：**先清缓冲再 await**，否则抽取跑着的这两秒里新进来的消息会被算进下一批
    // 的 turns 而实际已经抽过了（也会让"同一批"被抽两次）。
    b.busy = true
    stats.triggered += 1
    const snapshot = window.map((m) => ({ speaker: m.speaker, text: m.text }))
    // 窗口永远是缓冲的**末尾 N 条**（takeWindow 只 slice(-max)），所以砍掉末尾这 N 条 =
    // 砍掉"这一批"。前面还没凑进窗口的（正常不存在）留着不动。
    const keep = Math.max(0, b.messages.length - snapshot.length)
    b.messages = b.messages.slice(0, keep)
    b.chars = b.messages.reduce((s, m) => s + [...String(m.text ?? '')].length, 0)
    b.turns = 0

    return Promise.resolve()
      .then(() => runBatch(sid, session, snapshot))
      .catch((e) => {
        stats.errors += 1
        logLine({ at: now().toISOString(), sid, error: `run-throw:${e?.message ?? e}` })
        return null
      })
      .finally(() => {
        b.busy = false
        lastRun.set(sid, now().getTime())
      })
  }

  /**
   * T3：原文落盘旁路（`src/raw.mjs`）。**纯 append，永不抛，不参与任何阈值判断。**
   *
   * 为什么它必须在这里、且必须在 `push` 之前独立成一步：
   *
   *   · 抽取那一路是"有损"的 —— 要凑够 everyTurns / minMessages / minChars / minIntervalMs，
   *     还要过质量闸与策略闸，最后写进库的是一句被加工过的事实。所以"原始对话"在那边
   *     根本没留下。这一层补的就是原料：每来一条有效对话就立刻追加一行，一条不落。
   *   · 因此它**不受四个阈值约束**，也不看 `cfg.enabled`（关掉自动抽取 ≠ 不留底），
   *     只受**一个**闸：`collectAllowed(root, sid)` —— 会话级「采集」开关。主人关掉采集
   *     就是"这个会话的内容别进 memorycore"，原文层也算进，所以一样要停。
   *   · 落盘失败只记数、不记日志行：这一层每轮都跑，写一行日志就成了心跳（`logs/` 下
   *     同行的心跳日志占过 97%，见 collect.js 文件头与 maybeRun 里的注释）。
   *
   * @param {string} sid 已归一化的会话 id（`sessionIdOf` 的产物，非空）
   * @param {'user'|'assistant'} role
   * @param {string} text 正文；空则什么都不做（`appendRawTurn` 自己也会拒）
   */
  function rawTurn(sid, role, text) {
    try {
      if (!text || !String(text).trim()) {
        skip('raw-empty-text')
        return
      }
      if (!collectAllowed(root, sid)) {
        skip('raw-collect-off')
        return
      }
      const res = appendRawTurn(root, {
        sessionId: sid,
        role,
        text,
        source: 'dsh-session',
      })
      if (res && res.ok) {
        stats.rawWritten += 1
        stats.rawBytes += Number(res.bytes) || 0
      } else {
        stats.rawFailed += 1
        // 只留最后一处痕迹（第一次失败的原因），免得每轮失败都往 stats 里塞一份长字符串
        if (!stats.rawLastError) stats.rawLastError = String(res?.error ?? 'unknown')
      }
    } catch (e) {
      // appendRawTurn 本身承诺不抛；这里是"连它都坏了"的最后一道兜底。
      stats.rawFailed += 1
      if (!stats.rawLastError) stats.rawLastError = String(e?.message ?? e)
    }
  }

  /**
   * P1-4：这一轮助手回的话**用上**了上一轮注入的哪几条记忆。
   *
   * 为什么放在采集器里、而不是注入那一侧：
   *   注入发生在一轮的开头（buildInjection），而"用没用上"只有助手把话说完才知道 ——
   *   这是**异步**观测，注入那一侧根本没有这个时刻。会话事件流是唯一能看到它的地方。
   *
   * 为什么消费语义（`consumeLastInjection` 取出即删）：
   *   一次注入只该被归因一次。留着的话，用户连着两轮说「好的」，第二轮会拿第一轮的
   *   items 再判一次，把偶然的词面重合记成第二次引用 —— 有用率整体虚高。
   *
   * 为什么**不看**采集开关（`collectAllowed`）：
   *   这个开关管的是「这个会话的内容能不能进库」。归因记的是「注入过的东西有没有被用」，
   *   是注入侧的对账，不是采集内容 —— 关掉采集时恰恰更需要看得见注入有没有用。
   *
   * ⚠ 旁路永不抛：归因失败就是这一轮没记到引用，绝不能挡住对话。
   * @param {string} sid 已归一化的会话 id
   * @param {string} text 助手这一轮的回话正文
   */
  function attributeTurn(sid, text) {
    try {
      const body = String(text ?? '')
      if (!body.trim()) return
      const last = consumeLastInjection(sid)
      if (!last) return
      const usedIds = detectReferencedIds(body, Array.isArray(last.items) ? last.items : [])
      if (!usedIds.length) return
      markReferenced(root, last.refId, usedIds)
    } catch {
      // 连错误计数都不记的理由：这条路径一次对话只跑一次，真坏了要看的是注入侧日志；
      // 而 stats.errors 是「采集编排」的计数，混进来会让人以为抽取挂了。
    }
  }

  /**
   * `session/event` 的入口。
   *
   * 返回值是 promise（这一批跑完 resolve）—— 生产路径**不看**它（fire-and-forget），
   * 自测里 `await` 它就能精确知道"跑完了没有"。任何情况下都不会 reject。
   *
   * @param {any} session
   * @param {{type?: string, data?: any}} event
   * @returns {Promise<object|null>}
   */
  function onSessionEvent(session, event) {
    try {
      const type = String(event?.type ?? '')
      if (!type) return Promise.resolve(null)
      const sid = sessionIdOf(session)
      if (!sid) {
        skip('no-session-id')
        return Promise.resolve(null)
      }
      if (type === 'user/message') {
        // user/message 的 data 直接就是 message 本身（见 dsh-session 的 deriveEventMessage）
        const d = event.data ?? event.payload ?? {}
        if (isHostSourced(d)) {
          skip('host-message')
          return Promise.resolve(null)
        }
        const text = messageText(d)
        rawTurn(sid, 'user', text)
        push(sid, '用户', text)
        return Promise.resolve(null)
      }
      if (type === 'assistant/message') {
        const d = event.data ?? event.payload ?? {}
        // 助手侧的形状与 user 侧不同：正文可能在 `d.message` 里（deriveEventMessage 的包装）。
        const text = messageText(d.message ?? d)
        rawTurn(sid, 'assistant', text)
        // P1-4：归因放在 rawTurn **之后** —— 原文层是第一优先（一条不落），
        // 归因是旁路观测，顺序反了就会出现"归因抛了、这一轮原文没留下来"。
        attributeTurn(sid, text)
        push(sid, 'Assistant', text)
        return Promise.resolve(null)
      }
      if (type === 'turn/end') {
        const b = bufOf(sid)
        b.turns += 1
        return maybeRun(sid, session)
      }
      return Promise.resolve(null)
    } catch (e) {
      // 采集坏了不能挡住对话 —— 这里就是最后一道兜底
      stats.errors += 1
      try {
        logLine({ at: now().toISOString(), error: `event-throw:${e?.message ?? e}` })
      } catch {
        /* ignore */
      }
      return Promise.resolve(null)
    }
  }

  /** 自测/诊断用：看看缓冲里有什么（不返回正文，只返回规模）。 */
  function inspect() {
    const rows = []
    for (const [sid, b] of buffers.entries()) {
      rows.push({ sid, messages: b.messages.length, chars: b.chars, turns: b.turns, busy: b.busy })
    }
    return { buffers: rows, stats: { ...stats }, config: { ...cfg } }
  }

  return { onSessionEvent, inspect, runBatch, resolveModel: (p) => resolveModel(p), config: cfg }
}
