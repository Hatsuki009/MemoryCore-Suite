// dsh-memorycore / pinned.js —— 常驻层（永久档），**不过 recall gate**
//
// ── 它补的是哪个缺口（2026-12-01）──
//
//   桥接侧的 `pinnedMemoryBlock()`（qq-bridge/src/bridge.js:945-988）把 `00-永久.md`
//   **每轮**拼进 prompt。桥接撤掉记忆块之后，插件这边只剩「gate 过线才注入」那一条路
//   （src/gate.mjs 的 shouldRecall：闲聊轮次直接判"不必检索"）。结果就是：
//   称呼、关系、红线这些**变了就是另一回事**的东西，在最需要它的长会话后半段长期缺席。
//
//   所以这一层是独立的一条路：
//     · 不经过 gate（不看"这句像不像在问事"）
//     · 不经过检索（不做 BM25、不进【想起】）
//     · 每轮都在，只要这段文字本身存在
//
// ── 内容的正本在哪（**只有一处，不双份维护**）──
//
//   正本 = 桥接的 `qq-bridge/state/agents/memory/00-永久.md`（2243 字，`00-永久-写法.md`
//   是它的写法说明，不是正文）。桥接撤掉注入后这个文件**仍然由主人手改**，插件只读它 ——
//   仓库里不存在第二份永久档，也没有"插件副本"。理由：永久档是**主人的话**，
//   两份必然漂移，而漂移的那一份会被当成"模型记错了"。
//
//   路径解析与 index.js 里 `pinnedDocLines()`（剥用户 query 用）共用同一份候选表，
//   所以"永久档搬到哪去了"只需要改这一处。
//
// ── 与【想起】的关系：不相交，有重叠就去重 ──
//
//   永久档是**文档**（主人的几条死约定），【想起】是**检索结果**（这次这话相关的记忆）。
//   两者本来不该重复，但库里有历史节点是从这份文档里抽出来的（"自动抽取"标签之前就写过）。
//   真的撞了的时候，保留【想起】那份（它是按这句话排序出来的），永久档那一行从块里剔掉 ——
//   否则同一句话在一段 system-reminder 里出现两遍，模型会以为被强调了一次。

import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

/** 块名。与桥接同一个名字 —— 主人和日志里认的都是这四个字。 */
export const PINNED_HEADER = '【永久档】'

/**
 * 字数上限的缺省值。
 *
 * 1000 不是拍的：桥接的 `PINNED_MAX_CHARS` 就是 1000（bridge.js:952）。
 * 而**按字符算**的上限必须按字符数，不能按字节：这台机器上的正本今天是 2243 字节 /
 * **984 字符**（中文 3 字节 + 路径/命令里的 ASCII）—— 按字节判会得出"2200 字超了一倍"的错结论，
 * 按字符判它刚好贴着上限。上限的意义不是"够不够写"，是"每轮注入的东西，
 * 多一个字就是每条消息都贵一次"。
 */
export const PINNED_MAX_CHARS = 1000

/**
 * 永久档候选路径，**按优先级**（P3 脱钩：库根正本优先于历史 qq-bridge 路径）。
 *
 * ① `MEMORYCORE_PINNED_FILE` —— 显式指定；换壳或测试时用
 * ② `<库根>/00-永久.md` —— memorycore 独立记忆核正本（彻底脱离 qq-bridge）
 * ③ `<库根>/../../qq-bridge/state/agents/memory/00-永久.md` —— 历史迁移兜底
 *
 * @param {string} root 库根（memoryRoot()）
 * @returns {string[]}
 */
export function pinnedCandidates(root) {
  return [
    String(process.env.MEMORYCORE_PINNED_FILE ?? '').trim(),
    join(root, '00-永久.md'),
    join(root, '..', '..', 'qq-bridge', 'state', 'agents', 'memory', '00-永久.md'),
  ].filter(Boolean)
}

/**
 * 找到第一份存在的永久档。
 * @param {string} root
 * @returns {{path: string, mtimeMs: number} | null} 找不到返回 null（不是错误）
 */
export function findPinnedFile(root) {
  for (const p of pinnedCandidates(root)) {
    try {
      const st = statSync(p)
      if (st.isFile()) return { path: resolve(p), mtimeMs: st.mtimeMs }
    } catch {
      // 这个候选不存在 → 试下一个
    }
  }
  return null
}

// 缓存键必须**带上路径**：只看 mtime 的话，换了 MEMORYCORE_PINNED_FILE 指到另一份文件、
// 而两份恰好同 mtime 时会命中旧缓存（selftest 里踩过这个坑）。
let cache = { path: '', mtimeMs: 0, raw: '' }

/** 启动后是否已经写过那行"常驻注入就绪"。写一次就够 —— 心跳日志没有诊断价值。 */
let logged = false

/**
 * 读永久档正文（按 mtime + 路径缓存）。
 *
 * **绝不抛**：读不到就是"这台机器上没有那个壳"，返回空。
 * 缓存命中时返回同一份字符串（内容稳定 = 宿主那边"内容没变就不重复注入"才生效）。
 *
 * @param {string} root
 * @returns {{text: string, chars: number, path: string, mtimeMs: number, found: boolean}}
 */
export function readPinnedDoc(root) {
  const empty = { text: '', chars: 0, path: '', mtimeMs: 0, found: false }
  const hit = findPinnedFile(root)
  if (!hit) {
    // 找不到时必须**把缓存清掉**：否则上一次读到的正文会一直生效，
    // 「永久档被删了」这条路径就永远测不出来。
    cache = { path: '', mtimeMs: 0, raw: '' }
    return empty
  }
  if (cache.path === hit.path && cache.mtimeMs === hit.mtimeMs) {
    return { text: cache.raw, chars: [...cache.raw].length, path: hit.path, mtimeMs: hit.mtimeMs, found: true }
  }
  try {
    const raw = readFileSync(hit.path, 'utf8').replace(/\r\n?/g, '\n').trim()
    cache = { path: hit.path, mtimeMs: hit.mtimeMs, raw }
    return { text: raw, chars: [...raw].length, path: hit.path, mtimeMs: hit.mtimeMs, found: true }
  } catch {
    cache = { path: '', mtimeMs: 0, raw: '' }
    return empty
  }
}

/** 截断标记。**必须显眼且可 grep** —— 它同时是"该精简永久档了"的告警。 */
export function truncMark(total, cap) {
  return `…（永久档已截断：原文 ${total} 字 > 上限 ${cap} 字，请精简 memory/00-永久.md）`
}

/**
 * 按上限截断正文，超了就留标记。
 * @param {string} text
 * @param {number} cap
 * @returns {{text: string, truncated: boolean, total: number}}
 */
export function truncatePinned(text, cap = PINNED_MAX_CHARS) {
  const s = String(text ?? '')
  const total = [...s].length
  const limit = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : PINNED_MAX_CHARS
  if (total <= limit) return { text: s, truncated: false, total }
  // 按**字符**切，不按 UTF-16 单元切：切在代理对中间会产出半个 emoji（真出过）
  const cut = [...s].slice(0, limit).join('')
  return { text: `${cut}\n${truncMark(total, limit)}`, truncated: true, total }
}

/** 归一化：去掉首尾空白、折叠连续空白 —— 只用于"这两行是不是同一句"的比较。 */
export function squash(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 从永久档正文里剔掉【想起】已经带了的行（逐字相同的才剔）。
 *
 * 为什么是**逐字**而不是相似度：永久档是主人的原话，改一个字就是另一句话；
 * 相似度判定会误杀"他重复叮嘱同一件事"这种正当内容。代价是【想起】里那条
 * 稍作改写就和永久档重复了 —— 这个代价比误删一行红线小得多。
 *
 * @param {string} pinnedText
 * @param {string} memText
 * @returns {{text: string, dropped: number}}
 */
export function dedupePinnedLines(pinnedText, memText) {
  const pinned = String(pinnedText ?? '')
  const mem = String(memText ?? '')
  if (!pinned || !mem) return { text: pinned, dropped: 0 }
  const seen = new Set(
    mem
      .split('\n')
      .map((l) => squash(l))
      .filter((l) => l.length >= 12),
  )
  if (!seen.size) return { text: pinned, dropped: 0 }
  let dropped = 0
  const kept = []
  for (const line of pinned.split('\n')) {
    const k = squash(line)
    // 太短的行不判（"好""在吗"这种撞上就误杀），与 index.js 的 dropPinnedDocLines 同口径
    if (k.length >= 12 && seen.has(k)) {
      dropped += 1
      continue
    }
    kept.push(line)
  }
  return { text: kept.join('\n'), dropped }
}

/**
 * 常驻层的**整段**标题（`## ` 二级标题）里出现这些词的，chat 态整段不出。
 *
 * 为什么按标题整段剔、而不是逐行挑：永久档里的 `## 四、动手时必须守` 那一段
 * 讲的全是同一件事（放哪、不上传、走子代理），挑剩下的半段比整段不给更糟 ——
 * 它会变成一串没有前提的命令，模型照着念就成了"对着闲聊回运维纪律"。
 *
 * 那几段进了 chat 态，正是 P1-1 要修的同一个病：日常情绪对话里冒出工程纪律。
 */
const CHAT_DROP_SECTION = /动手时|运维|工程|索引|派活/

/**
 * chat 态逐行剔除：**行里任何一个系统术语**就把这一行整行去掉。
 *
 * 为什么是整行而不是把那几个词替换掉：永久档是主人的原话，删词造句等于我替他
 * 改话；而留下的半句（"只认两个入口："）比没有更误导。
 *
 * 每一条为什么在这里：
 *   · `QQ 桥接` / `DSH 窗口` —— 入口接线，闲聊里用不上，说了还会让模型惦记"我该从哪进来"
 *   · `scripts\/say.mjs` —— 手动发消息的具体命令
 *   · `[A-Z]:\\` —— 盘符纪律（如 `D:\Workspace\`）
 *   · `提示词不上传` / `不外传不落日志` —— 审查纪律，属于干活场景
 *   · `MEMORY\.md` / `本地读` —— 分册索引与本地读法
 *   · `子代理` / `工具调用` —— 派活口径
 */
const CHAT_DROP_LINE =
  /QQ\s*桥接|DSH\s*窗口|scripts\/say\.mjs|[A-Z]:\\|提示词不上传|不外传不落日志|MEMORY\.md|子代理|工具调用|本地读/

/** 去掉段首段尾的空行（切段后每个块都会带一堆）。 */
function trimBlankLines(lines) {
  let a = 0
  let b = lines.length
  while (a < b && lines[a].trim() === '') a += 1
  while (b > a && lines[b - 1].trim() === '') b -= 1
  return lines.slice(a, b)
}

/**
 * 按回合模式把永久档拆成两份视图（P1-2 常驻层拆离）。
 *
 * ── 为什么要拆 ──
 *
 *   永久档里混着两种东西：
 *     ① **人格**：「我是鱼予」「不承诺永远」—— 闲聊最需要，一句都不能少；
 *     ② **干活纪律**：盘符放哪、提示词不上传、走子代理 —— 只对干活那几轮有意义。
 *   不加区分地每轮全给，闲聊轮次就变成"每句话后面跟一段运维条例"，
 *   模型读到的语气是"你正在值班"，回一句"累不累"都带着排障腔。
 *
 * ── 兼容性是这个函数的硬约束 ──
 *
 *   `turnMode !== 'chat'`（含 `'work'`、`undefined`、随便什么脏值）**原样返回**，
 *   一个字节都不改。理由：现有 290+ 项自测全部按"永久档逐字进来"写的，
 *   而且 work 态本来就该看见全文 —— 拆分只在 chat 态那一条路上生效。
 *
 * ── 规则（全部是纯字符串处理，绝不抛）──
 *
 *   ① 按 `## ` 二级标题切段（`# 一级` 与首个 `##` 之前的导语算"前导段"，不参与标题剔除）
 *   ② 标题命中 CHAT_DROP_SECTION 的整段剔除
 *   ③ 其余段逐行过滤，命中 CHAT_DROP_LINE 的行整行去掉
 *   ④ 清理：段内已无正文行的标题一并去掉；折叠连续空行；去首尾空行
 *
 * @param {string} rawText 永久档正文
 * @param {'work'|'chat'|string} [turnMode] 缺省 `'work'`（= 原样返回）
 * @returns {string}
 */
export function splitPinnedByMode(rawText, turnMode = 'work') {
  const raw = String(rawText ?? '')
  if (turnMode !== 'chat') return raw
  try {
    // ① 切段：每个块 = { heading: '## …' | null, body: string[] }
    const blocks = []
    let cur = { heading: null, body: [] }
    for (const line of raw.split(/\r?\n/)) {
      if (/^##\s/.test(line)) {
        blocks.push(cur)
        cur = { heading: line, body: [] }
      } else {
        cur.body.push(line)
      }
    }
    blocks.push(cur)

    // ②③④ 剔段 + 逐行过滤 + 清理
    const kept = []
    for (const b of blocks) {
      if (b.heading && CHAT_DROP_SECTION.test(b.heading)) continue
      const body = trimBlankLines(b.body.filter((l) => !CHAT_DROP_LINE.test(l)))
      // 标题下面一行正文都不剩 → 连标题一起去掉（不留空壳标题）
      if (b.heading && body.length === 0) continue
      kept.push({ heading: b.heading, body })
    }

    // 拼回去：块之间一个空行，连续空行折叠成一个
    const out = []
    for (const b of kept) {
      const lines = b.heading ? [b.heading, ...b.body] : b.body
      if (!lines.length) continue
      if (out.length) out.push('')
      for (const line of lines) {
        if (line.trim() === '' && (out.length === 0 || out[out.length - 1].trim() === '')) continue
        out.push(line)
      }
    }
    while (out.length && out[out.length - 1].trim() === '') out.pop()
    return out.join('\n')
  } catch {
    // 拆坏了也不能让注入断：退回原文（宁可多给，不可少给身份）
    return raw
  }
}

/**
 * 组装常驻块。
 *
 * 返回 `{ text, chars, truncated, dropped, sourcePath }`；`text` 为 `''` 表示这轮没有。
 *
 * ⚠ **幂等**：同一个文件内容 → 同一个返回串。调用方（buildInjection）把它拼进去**一次**，
 * 重复调用 `buildInjection` 不会累加（它是纯函数，块不是 append 出来的）。
 * 主人在 `memory.pinned === false` 时整档关掉（配置闸，与桥接同名同义）。
 *
 * @param {string} root 库根
 * @param {{maxChars?: number, enabled?: boolean, memText?: string, turnMode?: 'work'|'chat'}} [opts]
 */
export function buildPinnedBlock(root, opts = {}) {
  const out = { text: '', chars: 0, truncated: false, dropped: 0, sourcePath: '' }
  if (opts.enabled === false) return out
  const doc = readPinnedDoc(root)
  if (!doc.found || !doc.text) return out
  out.sourcePath = doc.path

  // 先按回合模式拆（P1-2）：chat 态剥掉运维条款与系统术语。work 态（或缺省）
  // 这一步是恒等变换，逐字返回原文。
  // **顺序**：拆在截断**之前** —— 上限是"每轮注入多少字"的成本闸，
  // chat 态本来就该给得更少，先截后拆会让被剥掉的条款白占配额。
  const modeText = splitPinnedByMode(doc.text, opts.turnMode ?? 'work')
  if (!modeText.trim()) return out

  const cap = Number(opts.maxChars)
  const limit = Number.isFinite(cap) && cap > 0 ? cap : PINNED_MAX_CHARS
  const cut = truncatePinned(modeText, limit)
  const deduped = dedupePinnedLines(cut.text, opts.memText)
  const body = deduped.text.trim()
  if (!body) {
    // 整档都被【想起】覆盖了 → 这一轮不出块（不是出个空标题）
    return { ...out, truncated: cut.truncated, dropped: deduped.dropped }
  }
  const text = `${PINNED_HEADER}\n${body}`
  return {
    text,
    chars: [...text].length,
    truncated: cut.truncated,
    dropped: deduped.dropped,
    sourcePath: doc.path,
  }
}

/**
 * 把常驻块写进日志（只记一行摘要，不记正文）。
 *
 * 为什么值得写：这是"每轮都在"的东西 —— 它一旦静默消失（文件被改名、路径变了），
 * 现象是"模型又开始忘称呼了"，没有任何线索。所以启动后第一次产出时留一行。
 *
 * @param {string} root
 * @param {{chars: number, truncated: boolean, dropped: number, sourcePath: string}} info
 * @param {(line: string) => void} [sink]
 */
export function logPinnedOnce(root, info, sink) {
  try {
    if (logged) return
    if (!info || !info.sourcePath) return
    logged = true
    const line =
      `${new Date().toISOString()} 常驻注入就绪：${info.chars} 字` +
      `${info.truncated ? '（已截断）' : ''}${info.dropped ? `，与【想起】重复剔掉 ${info.dropped} 行` : ''}` +
      `，取自 ${info.sourcePath}\n`
    if (typeof sink === 'function') {
      sink(line)
      return
    }
    const dir = join(root, 'logs')
    mkdirSync(dir, { recursive: true })
    appendFileSync(join(dir, 'plugin-boot.log'), line, 'utf8')
  } catch {
    /* 日志是旁路 */
  }
}

/** 这一份文件的元信息（status 工具/自测要能问"常驻层到底读到哪份了"）。 */
export function pinnedInfo(root) {
  const doc = readPinnedDoc(root)
  return {
    found: doc.found,
    path: doc.path,
    chars: doc.chars,
    candidates: pinnedCandidates(root),
    exists: pinnedCandidates(root).filter((p) => existsSync(p)),
  }
}

/**
 * 清掉读取缓存（**只给自测用**）。
 *
 * 生产路径上不需要它：缓存键是「路径 + mtime」，换文件、改内容都自动失效。
 * 但自测里要在同一个进程内来回换 MEMORYCORE_PINNED_FILE、还要验"日志只写一次"，
 * 没有它就只能 sleep 等 mtime 变。
 */
export function resetPinnedCache() {
  cache = { path: '', mtimeMs: 0, raw: '' }
  logged = false
}
