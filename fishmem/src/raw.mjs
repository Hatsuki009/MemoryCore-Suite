// memorycore / src/raw.mjs —— 原文层（T3）：对话原文落盘 + 「上次到底怎么说的」按需反查
//
// ── 它是什么，不是什么 ──
//
//   这里存的是**原始对话**：谁说的、什么时候、原话。一条一行 JSONL，纯 append。
//
//   它**不是**记忆库。记忆库那一侧（src/store.mjs 的 nodes.jsonl）装的是抽取+过闸之后
//   的事实，是"加工品"；这一层装的是"原料"。两者刻意分开：
//     · 抽取 prompt 改一版、质量闸收紧一点，代价不该是原始语料一起没了；
//     · 记忆写错了可以删节点重写，但"当时到底怎么说的"只有这一层有；
//     · 这一层坏了/长得大，也只是磁盘的事 —— 检索、注入、打分一条都不读它。
//
//   所以这个文件的读入口**只有搜索这一个**（`searchRaw`），而且是「按需 + 过闸」的：
//     · 只在有人明确追问「上次到底怎么说的」时才被调（MCP 的 `memorycore_raw_search`、
//       CLI 的 `mem raw-search`），**不进常规检索链路** —— retrieve / inject / 打分一条都不读它；
//     · 命中要过隐私闸：会话的注入开关关了就不给（闸在 bin/mem-mcp.mjs，不在这里）；
//     · 它返回的是**证据**，不是记忆：不写回 nodes.jsonl、不参与打分、不被自动注入。
//   要在终端里翻，`grep` / `less` 仍然更直接 —— 搜索是给「已经知道要找什么」的人用的。
//
// ── 目录形状 ──
//
//   <库根>/raw/YYYYMM/<safeSessionId>.jsonl
//
//   月份口径与 logs/ 一致（`YYYYMM`，**本地月**，见 src/time.mjs 的 localMonth 与规格附录 F §5.3）：
//   日志和原文放一起看的时候不该差一个月。
//
//   按会话分文件而不是所有会话混一个：一个会话一个文件，坏了只坏一个，
//   删也只删一个，`wc -l` 就能数出"这个会话说了多少句"。
//
//   文件名必须**安全**：会话 id 来自宿主，可能带 `/`、`:`、`?` —— 直接拼进路径
//   在 Windows 上轻则建目录、重则整条落盘失败。所以只留 `[A-Za-z0-9._-]`，其余换 `_`。
//   过滤后可能撞名（`a/b` 和 `a:b` 都变 `a_b`），但这一层的用途是"留底"，
//   撞名的代价只是两个会话进了同一个文件 —— 行里有 `sessionId` 字段，分得开。
//
// ── 纪律：**永不抛** ──
//
//   调用点在 `session/event` 上（plugin/lib/collect.js）。在那里抛异常 = 宿主的
//   append feed 里出现一个插件异常，最坏的结果是聊天被记忆旁路拖住。
//   **原文落盘失败必须被吞掉**：少留一份底 ≠ 聊天出错。所以：
//     · 参数不合法（没 root、没正文）→ 返回 `{ ok: false, error }`，不抛；
//     · 磁盘满了、权限没了、路径坏了 → catch 住，同样返回 `{ ok: false, error }`；
//     · 调用方可以完全不看返回值。
//
//   返回值存在的意义只有一个：让自测和诊断能区分"真写了"和"静默没写"。

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve as resolvePath } from 'node:path'
import { localIso, localMonth } from './time.mjs'
import { containsWholeToken, extractHardTokens, isHardToken, splitTokens } from './text.mjs'

/** 文件名里允许出现的字符；其余一律换成 `_`（见文件头「目录形状」）。 */
const UNSAFE_FILENAME_CHARS = /[^A-Za-z0-9._-]/g

/** 会话 id 过滤后最长多少字符。宿主 sid 是随机串，正常远小于这个数。 */
const MAX_SID_LEN = 80

/** 会话 id 过滤后为空时的兜底名。不叫 `''`，因为那会变成 `.jsonl` 这种隐藏文件。 */
const FALLBACK_SID = 'unknown'

/** 合法角色 id（与 src/personas.mjs 同口径：小写字母数字开头，含 _ - ，最长 40 位）。 */
const PERSONA_ID_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/

function cleanRawPersonaId(personaId) {
  const s = typeof personaId === 'string' ? personaId.trim().toLowerCase() : ''
  if (!s || s === 'default') return ''
  return PERSONA_ID_RE.test(s) ? s : ''
}

/**
 * 原文目录根：
 *   - 默认角色 / 未指定 → `<root>/raw`（老库逐字节不变）
 *   - 指定非默认角色    → `<root>/personas/<personaId>/raw`（单角色物理隔离通道）
 *
 * @param {string} root
 * @param {unknown} [personaId]
 * @returns {string}
 */
export function rawBaseDirOf(root, personaId) {
  const pid = cleanRawPersonaId(personaId)
  const r = String(root ?? '')
  return pid ? join(r, 'personas', pid, 'raw') : join(r, 'raw')
}

/**
 * 把宿主给的会话 id 变成能当文件名的形状。
 *
 * @param {unknown} sessionId
 * @returns {string} 非空、≤80 字符、只含 `[A-Za-z0-9._-]`
 */
export function safeSessionId(sessionId) {
  let s = ''
  try {
    s = String(sessionId ?? '')
  } catch {
    s = ''
  }
  s = s.replace(UNSAFE_FILENAME_CHARS, '_')
  if (s.length > MAX_SID_LEN) s = s.slice(0, MAX_SID_LEN)
  return s || FALLBACK_SID
}

/**
 * 从 `ts` 里取 `YYYYMM`（本地月口径）。
 *
 * 解析顺序刻意是"**先看字符串前缀，再退回 Date**"，而不是直接 `Date.parse`：
 *   `ts` 在库里一律是带偏移的本地 ISO（`2026-12-02T10:30:00+08:00`），
 *   直接 `new Date()` 再取本地月，在机器时区不是东八区时会把月末/月初几小时
 *   归到**别的月**去 —— 那正是"看起来没问题、月底才发现错一个月"的那类错。
 *   前缀就是写的人想表达的那个月，不动它。
 *
 * @param {unknown} ts
 * @returns {string} `YYYYMM`
 */
export function monthOf(ts) {
  if (ts instanceof Date && !Number.isNaN(ts.getTime())) return localMonth(ts)
  if (typeof ts === 'string') {
    const m = /^(\d{4})-(\d{2})/.exec(ts.trim())
    if (m) return `${m[1]}${m[2]}`
    const t = Date.parse(ts)
    if (!Number.isNaN(t)) return localMonth(new Date(t))
  } else if (typeof ts === 'number' && Number.isFinite(ts)) {
    const d = new Date(ts)
    if (!Number.isNaN(d.getTime())) return localMonth(d)
  }
  // 没有 ts / 认不出来 → 按"现在"算。落盘时间是次优信息，**不值得为它失败一次**。
  return localMonth()
}

/**
 * 这个会话这一刻该写进哪个文件。
 *
 * @param {string} root 库根（memoryRoot()）
 * @param {unknown} sessionId
 * @param {unknown} [ts] 时间（ISO 字符串 / Date / 毫秒数）；缺省 = 现在
 * @param {{personaId?: string} | string} [opts] 可选：角色 id；非 default 时落到 `personas/<id>/raw/`
 * @returns {string} `<root>/raw/<YYYYMM>/<safeSid>.jsonl` 或 `<root>/personas/<id>/raw/<YYYYMM>/<safeSid>.jsonl`
 */
export function rawFileOf(root, sessionId, ts, opts) {
  const personaId = typeof opts === 'string' ? opts : opts?.personaId
  return join(rawBaseDirOf(root, personaId), monthOf(ts), `${safeSessionId(sessionId)}.jsonl`)
}

/**
 * 任意值 → 字符串，读不出来就是 `''`。**不抛**（`String()` 对带恶意 `toString` 的对象会抛）。
 *
 * @param {unknown} v
 * @returns {string}
 */
function toRawString(v) {
  try {
    if (v === null || v === undefined) return ''
    return typeof v === 'string' ? v : String(v)
  } catch {
    return ''
  }
}

/**
 * `ts` 统一成和别处一样的带偏移本地 ISO。
 *
 * 为什么不让 Date / 毫秒数原样进 JSON：`JSON.stringify(new Date())` 给的是 **UTC 的 Z 串**，
 * 那样同一个文件里就会出现两种时间口径，读的人要换算、月度归档也会在时区边界上错一天。
 * 字符串**原样保留**（调用方已经按口径写好了，改它才是错的）。
 *
 * @param {unknown} ts
 * @returns {string}
 */
function normalizeTs(ts) {
  if (ts instanceof Date && !Number.isNaN(ts.getTime())) return localIso(ts)
  if (typeof ts === 'number' && Number.isFinite(ts)) {
    const d = new Date(ts)
    if (!Number.isNaN(d.getTime())) return localIso(d)
  }
  return toRawString(ts) || localIso()
}

/**
 * 追加一条原文。**纯 append，永不抛。**
 *
 * @param {string} root 库根。空/无效 → `{ ok: false }`
 * @param {{sessionId?: unknown, role?: string, text?: string, ts?: unknown, source?: string, meta?: object}} record
 * @returns {{ok: true, path: string, bytes: number} | {ok: false, error: string}}
 */
export function appendRawTurn(root, record) {
  try {
    if (!root) return { ok: false, error: 'root 为空，不落原文' }
    const text = record?.text
    if (typeof text !== 'string') return { ok: false, error: 'text 不是字符串，不落原文' }
    if (!text.trim()) return { ok: false, error: 'text 是空白，不落原文' }

    const pid = cleanRawPersonaId(record?.personaId)
    const tsNorm = normalizeTs(record?.ts)
    const file = rawFileOf(root, record?.sessionId, tsNorm, pid)
    // 行里存**原始**会话 id，不是文件名那份过滤后的：文件名会撞名（`a/b` 与 `a:b`
    // 都变 `a_b`，见文件头），行里再丢一次信息就再也对不回去了。
    // JSON.stringify 自己会转义引号/换行/控制字符，不必在这里先处理。
    const sid = toRawString(record?.sessionId) || FALLBACK_SID
    const line =
      `${JSON.stringify({
        v: 1,
        // ts 写"这条消息发生的时间"，不是"这次写的时刻" —— 补写/回填时两者会分叉。
        ts: tsNorm,
        sessionId: sid,
        role: toRawString(record?.role) || 'unknown',
        text,
        source: toRawString(record?.source) || 'unknown',
        ...(pid ? { personaId: pid } : {}),
        // meta 只在给了的时候才出现：空对象会让每一行都多 12 字节，而 99% 的行没有它。
        ...(record?.meta ? { meta: record.meta } : {}),
      })}\n`

    // recursive: true —— 月份目录、raw/ 甚至库根本身都可能还不存在。
    mkdirSync(dirname(file), { recursive: true })
    // 计算 1-based 精确行号，作为 ESSENCE ↔ EVIDENCE 双平面锚点
    let lineNo = 1
    if (existsSync(file)) {
      const prev = readFileSync(file, 'utf8')
      if (prev.length) {
        let nl = 0
        for (let i = 0; i < prev.length; i += 1) {
          if (prev.charCodeAt(i) === 10) nl += 1
        }
        lineNo = prev.endsWith('\n') ? nl + 1 : nl + 2
      }
    }
    appendFileSync(file, line, 'utf8')
    const relPath = relative(String(root), file).replace(/\\/g, '/')
    const anchor = {
      sessionId: sid,
      rawFile: relPath,
      line: lineNo,
      ts: tsNorm,
      ...(pid ? { personaId: pid } : {}),
    }
    // bytes 用 byteLength 而不是 line.length：中文一个字 3 字节，诊断时要的是磁盘上的数。
    return { ok: true, path: file, relPath, line: lineNo, ts: tsNorm, anchor, bytes: Buffer.byteLength(line, 'utf8') }
  } catch (e) {
    // 磁盘满 / 权限 / 非法路径 / JSON 循环引用（meta 里）—— 全都在这儿收口。
    return { ok: false, error: String(e?.message ?? e) }
  }
}

// ─────────────── 读：按需反查「上次到底怎么说的」 ───────────────

/** searchRaw 的缺省值（见 task book §4.2 的表）。 */
const SEARCH_DEFAULTS = {
  limit: 5,
  contextTurns: 1,
  maxChars: 1600,
  maxFiles: 120,
}

/** 月份目录名。与写入侧 `YYYYMM` 同一口径，别写成 `YYYY-MM`。 */
const MONTH_DIR = /^\d{6}$/

/** 数字型 opts 的兜底：非有限数就用缺省，别把 NaN 传进 slice。 */
function numOr(v, dflt) {
  const n = Number(v)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt
}

/**
 * 列出指定 raw 目录下的月份目录，**从新到旧**。
 * 读不到（目录不存在 / 权限）就返回空数组 —— 空库不是错误。
 */
function monthDirsOf(baseDir) {
  try {
    return readdirSync(baseDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && MONTH_DIR.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse()
  } catch {
    return []
  }
}

/** 一个月份目录里的 jsonl 文件（按文件名升序，纯 append 的写侧天然有序）。 */
function jsonlOf(baseDir, month) {
  try {
    return readdirSync(join(baseDir, month))
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .map((f) => join(baseDir, month, f))
  } catch {
    return []
  }
}

/**
 * 读一个文件的全部记录。**逐行容错**：坏 JSON 行跳过，整个文件读不出来返回空数组。
 * @returns {Array<{sessionId: string, ts: string, role: string, text: string}>}
 */
function readRawRecords(file) {
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return []
  }
  const out = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    let obj = null
    try {
      obj = JSON.parse(line)
    } catch {
      continue // 坏行只坏这一行，后面的照读
    }
    const text = toRawString(obj?.text)
    if (!text) continue
    out.push({
      sessionId: toRawString(obj?.sessionId) || FALLBACK_SID,
      ts: toRawString(obj?.ts),
      role: toRawString(obj?.role) || 'unknown',
      text,
    })
  }
  return out
}

/**
 * token 权重：硬标识 > 长 ASCII > 普通 token。
 * 硬标识直接问 src/text.mjs 要（**不许在这里再写一套判定**），原文层不追求精确，
 * 只要能把「编号/路径/暗号」这类必须整词命中的东西顶上去就够了。
 */
function tokenWeight(tok) {
  if (isHardToken(tok)) return 3
  return tok.length >= 4 && /^[a-z0-9]+$/.test(tok) ? 1.5 : 1
}

/** ts 排序键。认不出时间的记录排在最前面（0），不让它挡住后面的上下文。 */
function tsKey(ts) {
  const n = Date.parse(ts)
  return Number.isFinite(n) ? n : 0
}

/** 命中里带出去的那三行（上下文与正文同形）。 */
function shapeTurn(r) {
  return { role: r.role, text: r.text, ts: r.ts }
}

const EMPTY_RESULT = () => ({ hits: [], totalScanned: 0, truncated: false })

/**
 * 在原文层里反查一句话。**旁路：不进检索链路、永不抛。**
 *
 * 这条路径的用途只有一个：回答「上次到底怎么说的」。精选层（nodes.jsonl）装的是
 * 抽取+过闸之后的事实，「暗号是青苔」到那儿可能只剩「取书暗号」；原始措辞只有
 * 这一层有。所以它是**按需**的（MCP 的 memorycore_raw_search / CLI 的 mem raw-search），
 * **不进** retrieve / inject / 自动注入任何一条链路（契约 P5-1 第 3 条反向卡的就是这个）。
 *
 * @param {string} root 库根
 * @param {string} query 查询原话
 * @param {{limit?: number, contextTurns?: number, sessionId?: string, maxChars?: number, maxFiles?: number}} [opts]
 * @returns {{hits: Array<object>, totalScanned: number, truncated: boolean}}
 */
export function searchRaw(root, query, opts = {}) {
  try {
    const limit = numOr(opts?.limit, SEARCH_DEFAULTS.limit)
    const contextTurns = numOr(opts?.contextTurns, SEARCH_DEFAULTS.contextTurns)
    const maxChars = numOr(opts?.maxChars, SEARCH_DEFAULTS.maxChars)
    const maxFiles = numOr(opts?.maxFiles, SEARCH_DEFAULTS.maxFiles)
    const onlySid = toRawString(opts?.sessionId).trim()

    // 分词口径**必须**走 src/text.mjs：自己再写一套 = 两层对同一个词切出不同 token，
    // 结果就是「精选层能搜到、原文层搜不到」，那种 bug 极难排查（task book §4.3 ②）。
    const { ascii, cjk } = splitTokens(query)
    const queryTokens = new Set([...ascii, ...cjk])
    const queryHard = [...extractHardTokens(query)]
    // 空查询 / 非字符串 / 全是停用词 → 空结果，**不扫盘**
    if (!queryTokens.size && !queryHard.length) return EMPTY_RESULT()
    if (!root) return EMPTY_RESULT()

    // ---- 扫盘：月份目录从新到旧，累计到 maxFiles 个文件就停 ----
    // 角色隔离口径：
    //   - 未传 personaId 或 default：只扫 `<root>/raw`（绝不触碰其他角色私有 raw/）
    //   - 传了非 default personaId：扫 `<root>/personas/<id>/raw`；仅当 includeShared===true 时附带扫 `<root>/raw`
    const pid = cleanRawPersonaId(opts?.personaId)
    const scanDirs = pid
      ? (opts?.includeShared === true
          ? [{ dir: rawBaseDirOf(root, pid), pid }, { dir: rawBaseDirOf(root, ''), pid: '' }]
          : [{ dir: rawBaseDirOf(root, pid), pid }])
      : [{ dir: rawBaseDirOf(root, ''), pid: '' }]

    let truncated = false
    let totalScanned = 0
    /** @type {Map<string, Array<{sessionId: string, ts: string, role: string, text: string, personaId?: string}>>} */
    const bySession = new Map()
    outer: for (const { dir, pid: dirPid } of scanDirs) {
      for (const month of monthDirsOf(dir)) {
        for (const file of jsonlOf(dir, month)) {
          if (totalScanned >= maxFiles) {
            truncated = true
            break outer
          }
          totalScanned += 1
          for (const rec of readRawRecords(file)) {
            if (onlySid && rec.sessionId !== onlySid) continue
            const bucketKey = `${dirPid || 'default'}::${rec.sessionId}`
            let arr = bySession.get(bucketKey)
            if (!arr) {
              arr = []
              bySession.set(bucketKey, arr)
            }
            arr.push(dirPid ? { ...rec, personaId: dirPid } : rec)
          }
        }
      }
    }

    // 每个会话按时间升序 —— before/after 是「按位置切」，位置必须是时间序。
    for (const arr of bySession.values()) {
      arr.sort((a, b) => tsKey(a.ts) - tsKey(b.ts))
    }

    // 若整条查询本身就是单个无空白硬标识（例如直接查 UUID / 路径 / 唯一暗号 ALICE-ISOLATION-7Q），
    // 要求必须整词命中该完整硬标识，避免被其拆出的普通子词（如 ALICE）误捞无关会话。
    const qTrim = toRawString(query).trim()
    const singleHardQuery = qTrim && !/\s/.test(qTrim) && isHardToken(qTrim) ? qTrim : ''

    // ---- 打分：加权 token 重叠 + 硬标识整词加成 ----
    /** @type {Array<{score: number, sessionId: string, ts: string, role: string, text: string, before: object[], after: object[]}>} */
    const cands = []
    for (const arr of bySession.values()) {
      for (let i = 0; i < arr.length; i++) {
        const rec = arr[i]
        if (singleHardQuery && !containsWholeToken(rec.text, singleHardQuery)) continue
        const docTokens = new Set([...splitTokens(rec.text).ascii, ...splitTokens(rec.text).cjk])
        let score = 0
        for (const t of queryTokens) {
          if (docTokens.has(t)) score += tokenWeight(t)
        }
        for (const h of queryHard) {
          // 硬标识只认整词（src/text.mjs 的第 2 条规矩），2-gram 重叠不给加成
          if (containsWholeToken(rec.text, h)) score += 4
        }
        if (score <= 0) continue
        cands.push({
          score,
          sessionId: rec.sessionId,
          ...(rec.personaId ? { personaId: rec.personaId } : {}),
          ts: rec.ts,
          role: rec.role,
          text: rec.text,
          before: arr.slice(Math.max(0, i - contextTurns), i).map(shapeTurn),
          after: arr.slice(i + 1, i + 1 + contextTurns).map(shapeTurn),
        })
      }
    }

    // score 降序，**同分按时间降序**（新的在前）
    cands.sort((a, b) => (b.score - a.score) || (tsKey(b.ts) - tsKey(a.ts)))

    // ---- 预算：按条截断，**按码点**切（String.slice 会切出半个代理对） ----
    const hits = []
    let used = 0
    for (const c of cands) {
      if (hits.length >= limit) break
      const budget = maxChars - used
      if (budget <= 0) {
        truncated = true
        break
      }
      const chars = [...c.text]
      const text = chars.length > budget ? chars.slice(0, budget).join('') : c.text
      if (text !== c.text) truncated = true
      used += [...text].length
      hits.push({ ...c, text })
    }

    return { hits, totalScanned, truncated }
  } catch {
    // 兜底：这条路径是聊天的旁路，宁可空手也别把异常甩到调用方脸上。
    return EMPTY_RESULT()
  }
}

// ─────────────── P16：ESSENCE ↔ EVIDENCE 双平面按锚下钻 ───────────────

const EVIDENCE_DRILL_RE = /(?:原话|原文|逐字|一字不差|当时怎么说|具体怎么说|怎么说的|具体说了什么|准确数字|精确数值|exact\s+quote|verbatim|word\s+for\s+word|what\s+did\s+(?:i|we|you)\s+say)/i

/**
 * 识别当前查询是否明确需要从 ESSENCE 下钻到 EVIDENCE 原文平面。
 * 日常聊天返回 false（0 额外 I/O、0 额外 Token）。
 */
export function detectEvidenceDrillIntent(query) {
  const s = typeof query === 'string' ? query.trim() : ''
  return s ? EVIDENCE_DRILL_RE.test(s) : false
}

/** 安全解析 EVIDENCE 相对路径（严禁路径穿越，必须落在 <root>/raw/ 或 <root>/personas/<id>/raw/ 内）。 */
function resolveSafeEvidencePath(root, ref) {
  if (!root || !ref || typeof ref !== 'object') return ''
  const rootAbs = resolvePath(String(root))
  const rawFile = typeof ref.rawFile === 'string' ? ref.rawFile.trim().replace(/\\/g, '/') : ''
  if (rawFile) {
    if (rawFile.includes('..') || rawFile.startsWith('/')) return ''
    if (!/^(?:raw\/|personas\/[a-z0-9][a-z0-9_-]{0,39}\/raw\/)\d{6}\/[A-Za-z0-9._-]+\.jsonl$/i.test(rawFile)) {
      return ''
    }
    const target = resolvePath(rootAbs, rawFile)
    if (!target.startsWith(rootAbs)) return ''
    return target
  }
  if (ref.sessionId) {
    return rawFileOf(rootAbs, ref.sessionId, ref.ts, ref.personaId)
  }
  return ''
}

/**
 * 沿 ESSENCE 节点携带的显式锚点（evidenceRefs / rawRef）精确读取 EVIDENCE 平面原文邻轮。
 *
 * 契约性质：
 *   - 旧 raw/ 文件已过期删除时优雅降级返回 `{ ok: false, missing: true, turns: [] }`，绝不抛异常；
 *   - 按 `window`（默认 ±1 轮）与 `maxChars`（默认 420 字）严格控预算。
 */
export function readEvidenceAnchor(root, ref, opts = {}) {
  try {
    const file = resolveSafeEvidencePath(root, ref)
    if (!file || !existsSync(file)) {
      return { ok: false, missing: true, rawFile: ref?.rawFile || '', turns: [] }
    }
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    // 去掉末尾空行
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop()
    if (!lines.length) {
      return { ok: false, missing: true, rawFile: ref?.rawFile || '', turns: [] }
    }

    const window = numOr(opts.window, 1)
    const maxChars = Math.max(80, numOr(opts.maxChars, 420))
    let idx = -1

    // 1) 优先精确 1-based 行号
    if (Number.isInteger(ref?.line) && ref.line >= 1 && ref.line <= lines.length) {
      idx = ref.line - 1
    } else if (ref?.ts) {
      // 2) 退回按时间戳找最接近的一行
      const targetMs = tsKey(ref.ts)
      let bestDiff = Infinity
      for (let i = 0; i < lines.length; i += 1) {
        if (!lines[i].trim()) continue
        try {
          const obj = JSON.parse(lines[i])
          const diff = Math.abs(tsKey(obj.ts) - targetMs)
          if (diff < bestDiff) {
            bestDiff = diff
            idx = i
          }
        } catch { /* skip bad line */ }
      }
    }
    if (idx < 0) idx = lines.length - 1

    const start = Math.max(0, idx - window)
    const end = Math.min(lines.length - 1, idx + window)
    const turns = []
    let used = 0
    for (let i = start; i <= end; i += 1) {
      if (!lines[i].trim()) continue
      let obj
      try { obj = JSON.parse(lines[i]) } catch { continue }
      const rawText = toRawString(obj?.text).trim()
      if (!rawText) continue
      const remain = maxChars - used
      if (remain <= 0) break
      const chars = [...rawText]
      const text = chars.length > remain ? `${chars.slice(0, Math.max(1, remain - 1)).join('')}…` : rawText
      used += [...text].length
      turns.push({
        line: i + 1,
        role: toRawString(obj?.role) || 'unknown',
        ts: toRawString(obj?.ts),
        text,
      })
    }

    const relPath = relative(resolvePath(String(root)), file).replace(/\\/g, '/')
    return { ok: turns.length > 0, missing: false, rawFile: relPath, anchorLine: idx + 1, turns }
  } catch {
    return { ok: false, missing: true, rawFile: ref?.rawFile || '', turns: [] }
  }
}
