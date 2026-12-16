#!/usr/bin/env node
// dsh-memorycore 外部守卫 / check-memorycore.mjs
//
// ── 它解决什么问题 ──────────────────────────────────────────────
// 插件失效的典型形态是**安静**的：engines.dsh 预发布 semver 不匹配、显式依赖的
// 服务没出现（inject 未满足）、注册时抛错 —— 这几种都可能在 bundle 层被跳过，
// DSH 照常启动、聊天照常能用，只是**记忆没了**，而且没人告诉你。
//
// 靠插件自己报告是不行的：插件正是那个"没被加载"的东西。
// 靠 dsh-qqbot-bridge 告警也不行：桥接本身也是 DSH 插件，DSH 起不来它一样发不出消息。
//
// 所以判据必须是外部的、可数的、二值的：
//
//   DSH 在跑  ∧  (没有 apply=ok  或者  最后一条 apply=ok 早于 DSH 本次启动)
//     → 判异常
//
// 这两条都满足才叫"这次启动把插件装起来了"。只看"日志里有 ok"会漏掉
// 「上一次启动写了 ok、这一次根本没加载」—— 而这恰恰是最常见的形态。
//
// ── 纪律 ──────────────────────────────────────────────────────
//   · 幂等、无副作用、可反复跑：不杀进程、不重启任何东西、不改记忆库
//   · 只读：读进程表、读 plugin-boot.log、跑 bin/mem.mjs 的只读 stat
//   · 永不抛：任何一步失败都降级成"这一项未知"，而不是让守卫自己崩掉
//     （守卫崩掉比不装守卫更糟 —— 它会让"没告警"被误读成"没问题"）
//   · 退出码：0 = 正常，1 = 异常（给计划任务和别的脚本用）
//
// 用法：node /path/to/memorycore/guard/check-memorycore.mjs
// 环境变量：MEMORYCORE_DIR（库根，默认 ../memory）、MEMORYCORE_GUARD_NO_ALERT=1（不发 QQ）、
//           MEMORYCORE_GUARD_ALERT_DEDUPE_MIN（同因去重窗口，默认 180 分钟，0=关）

import { existsSync, readFileSync, statSync, mkdirSync, appendFileSync, writeFileSync, renameSync, openSync, readSync, closeSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const GUARD_DIR = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(GUARD_DIR, '..')
const MEM_ROOT = String(process.env.MEMORYCORE_DIR || '').trim()
  ? resolve(String(process.env.MEMORYCORE_DIR).trim())
  : join(PKG_ROOT, 'memory')

const BOOT_LOG_DEFAULT = join(MEM_ROOT, 'logs', 'plugin-boot.log')
// --log <path>：**只给自测/反例用**（拿一份日志副本证明守卫没变成"永远绿灯"）。
// 指过来之后不发 QQ 告警 —— 测试路径不该往主人手机上添一条消息。
const argv = process.argv.slice(2)
const LOG_OVERRIDE = (() => {
  const i = argv.findIndex((a) => a === '--log' || a.startsWith('--log='))
  if (i < 0) return null
  const raw = argv[i].includes('=') ? argv[i].slice('--log='.length) : argv[i + 1]
  const v = typeof raw === 'string' ? raw.trim() : ''
  return v || null
})()
const TEST_LOG = Boolean(LOG_OVERRIDE)
const BOOT_LOG = TEST_LOG ? resolve(LOG_OVERRIDE) : BOOT_LOG_DEFAULT
const STATUS_FILE = join(GUARD_DIR, 'last-check.json')
const GUARD_LOG = join(GUARD_DIR, 'guard.log')
const MEM_BIN = join(PKG_ROOT, 'bin', 'mem.mjs')
// 本机真实路径一律走环境变量，仓库里只留占位符：
//   MEMORYCORE_SAY / MEMORYCORE_ALERT_FILE / MEMORYCORE_ALERT_CWD
const SAY = process.env.MEMORYCORE_SAY || '/path/to/qq-bridge/scripts/say.mjs'
// 告警正文写这里、传参用 `/tmp/xxx.txt`：say.mjs 里是 path.resolve(p)，
// 盘符相对的 `/tmp/...` 会补成"当前盘:\tmp\..." —— 所以下面 spawn 时把 cwd 钉在 Z:\。
// （实测教训：传 `/z/tmp/xxx.txt` 会被解析成 Z:\z\tmp\xxx.txt 而失败。）
const ALERT_FILE = process.env.MEMORYCORE_ALERT_FILE || '/tmp/memorycore-guard-alert.txt'
// ALERT_FILE 是"写"，ALERT_FILE_ARG 是"读回给 say.mjs"，两者恒等，共用一个 env。
const ALERT_FILE_ARG = process.env.MEMORYCORE_ALERT_FILE || '/tmp/memorycore-guard-alert.txt'
// spawn 时把 cwd 钉在盘符根，让盘符相对的 `/tmp/...` 落到该盘的 \tmp\...
// 本机可通过 MEMORYCORE_ALERT_CWD 指定巡查工作目录（缺省取当前进程工作目录）。
const ALERT_CWD = process.env.MEMORYCORE_ALERT_CWD || process.cwd()

const DSH_EXE = 'DeepSeek Harness.exe'
const DEDUPE_MIN = Number.isFinite(Number(process.env.MEMORYCORE_GUARD_ALERT_DEDUPE_MIN))
  ? Number(process.env.MEMORYCORE_GUARD_ALERT_DEDUPE_MIN)
  : 180

const evidence = []
const notes = []
const say = (s) => { evidence.push(String(s)); }

// ─────────────────────────────────────────────────────────────
// 一、找 DSH 进程 + 它的启动时间
// ─────────────────────────────────────────────────────────────

/**
 * 用 PowerShell 取进程表。走 -EncodedCommand（base64/UTF-16LE）而不是拼命令行：
 * 这段脚本里本来就有单双引号，从 Node 往 PowerShell 传参时任何一层转义出错
 * 都会变成"查不到进程"，而"查不到"跟"DSH 没在跑"在判据里长得一模一样 ——
 * 那会让守卫永久静默误判成正常。
 */
function psJson(script) {
  const enc = Buffer.from(script, 'utf16le').toString('base64')
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  })
  if (r.error) return { ok: false, error: String(r.error.message ?? r.error) }
  if (r.status !== 0) return { ok: false, error: `powershell exit=${r.status} ${String(r.stderr || '').trim().slice(0, 300)}` }
  const text = String(r.stdout || '').trim()
  if (!text) return { ok: true, rows: [] }
  try {
    const parsed = JSON.parse(text)
    return { ok: true, rows: Array.isArray(parsed) ? parsed : [parsed] }
  } catch (e) {
    return { ok: false, error: `JSON 解析失败：${e?.message ?? e}｜${text.slice(0, 200)}` }
  }
}

/** Get-CimInstance 的 DateTime 经 ConvertTo-Json 是 `/Date(<epochMs>)/`。 */
function epochOf(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v
  const s = String(v ?? '')
  const m = s.match(/\/Date\((-?\d+)\)\//)
  if (m) return Number(m[1])
  const t = Date.parse(s) // 有些环境给的是 ISO
  return Number.isFinite(t) ? t : null
}

function listDshProcesses() {
  const primary = psJson(
    `$ErrorActionPreference='Stop'; $p = @(Get-CimInstance Win32_Process -Filter "Name='${DSH_EXE}'" | Select-Object ProcessId,ParentProcessId,CreationDate); ConvertTo-Json -InputObject $p -Compress`,
  )
  if (primary.ok && primary.rows.length) {
    return { how: `Win32_Process Name='${DSH_EXE}'`, rows: primary.rows, error: null }
  }
  // 退一步：Electron 被改名/包在别的壳里时，认命令行里带 DeepSeekHarness 的 node.exe。
  const fallback = psJson(
    `$ErrorActionPreference='Stop'; $p = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*DeepSeekHarness*' } | Select-Object ProcessId,ParentProcessId,CreationDate,CommandLine); ConvertTo-Json -InputObject $p -Compress`,
  )
  if (fallback.ok) {
    return {
      how: `node.exe CommandLine like *DeepSeekHarness*`,
      rows: fallback.rows,
      error: primary.ok ? null : primary.error,
    }
  }
  return { how: null, rows: [], error: primary.error || fallback.error || '未查到' }
}

/**
 * 主进程 = 父进程不在自己这批里的那个（Electron 的渲染/GPU/utility 都是主进程的孩子）。
 * 都是孩子（异常情况）时退回"启动最早的那个"。
 * 判据要的是**这一次 DSH 启动的时间**，所以必须挑主进程，不能随便挑一个子进程。
 */
function pickMain(procs) {
  const ids = new Set(procs.map((p) => p.pid))
  const roots = procs.filter((p) => !ids.has(p.ppid))
  if (roots.length) return roots[0]
  return [...procs].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))[0]
}

function dshCheck() {
  const found = listDshProcesses()
  if (found.error && !found.rows.length) {
    notes.push(`进程查询失败：${found.error}`)
  }
  const procs = found.rows
    .map((r) => ({
      pid: Number(r.ProcessId ?? r.processId ?? 0),
      ppid: Number(r.ParentProcessId ?? r.parentProcessId ?? 0),
      startedAt: epochOf(r.CreationDate ?? r.creationDate),
      cmd: typeof r.CommandLine === 'string' ? r.CommandLine : undefined,
    }))
    .filter((p) => Number.isFinite(p.pid) && p.pid > 0)

  if (!procs.length) {
    return { running: false, query: found.how, queryError: found.error || null, procs: [] }
  }
  const main = pickMain(procs)
  return {
    running: true,
    query: found.how,
    queryError: found.error || null,
    pid: main.pid,
    startedAt: main.startedAt,
    startedAtLocal: Number.isFinite(main.startedAt) ? isoLocal(new Date(main.startedAt)) : null,
    processCount: procs.length,
    procs,
  }
}

// ─────────────────────────────────────────────────────────────
// 二、读 plugin-boot.log 里的固定格式启动记录
// ─────────────────────────────────────────────────────────────

// 两行两种形状，所以分两段解析：
//   [memorycore-boot] 2026-11-30T15:07:03.110Z pid=36008 apply=start ctx.tools=object register=function systemPrompt=object
//   [memorycore-boot] 2026-11-30T15:07:03.112Z pid=36008 apply=ok tools=6/6
const BOOT_LINE_RE = /^\[memorycore-boot\]\s+(\S+)\s+pid=(\d+)\s+(.*)$/
const APPLY_START_RE = /^apply=start\b/
const APPLY_RESULT_RE = /^apply=(ok|partial|fail)\s+tools=(\d+)\/(\d+)(?:\s+reason=(.*))?$/

// ── 旧格式（2026-11-30 之前插件写的"人话两行配对"），只做兜底 ──────────
//   <ISO> apply 被调用；ctx.tools=object register=function systemPrompt=object
//   <ISO> 工具注册：成功 <N>/<M>[；错误：...]
// 为什么必须留这条路：插件改成 [memorycore-boot] 结构化行之后，**已经在跑的那个 DSH
// 进程**加载的还是旧代码，写出来的只有这两行。只认新格式，守卫就会在"插件其实
// 装好了"的情况下每小时报一次 no-apply-ok（2026-11-30 实况，误报）。
// 为什么新格式优先：结构化行带 pid，能多做一层"写这条的进程是不是本次 DSH"的核对。
// 注意：`被调用` 后面**不能**用 \b —— 那是 ASCII 词边界，CJK 字符两边都不算 word
// 字符，`被调用\b` 永远匹配不上（第一版就踩了这个，21 组配对全被判成"没有 apply"）。
const LEGACY_START_RE = /^(\S+\d{2}:\d{2}:\d{2}\S*)\s+apply 被调用/
const LEGACY_RESULT_RE = /^(\S+\d{2}:\d{2}:\d{2}\S*)\s+工具注册：成功\s*(\d+)\/(\d+)(?:\s*[；;]\s*错误：(.*))?$/

function bootCheck() {
  if (!existsSync(BOOT_LOG)) {
    return { exists: false, path: BOOT_LOG, records: [], lastOk: null, lastResult: null, badLines: 0, total: 0 }
  }
  let text = ''
  try {
    text = readFileSync(BOOT_LOG, 'utf8')
  } catch (e) {
    return { exists: true, path: BOOT_LOG, error: `读不出来：${e?.message ?? e}`, records: [], lastOk: null, lastResult: null, badLines: 0, total: 0 }
  }
  const records = []
  let badLines = 0
  for (const line of text.split('\n')) {
    const s = line.trim()
    if (!s.startsWith('[memorycore-boot]')) continue
    const head = s.match(BOOT_LINE_RE)
    if (!head) {
      badLines += 1 // 以 [memorycore-boot] 开头却连 pid 都拆不出来 = 格式真漂了
      continue
    }
    const at = Date.parse(head[1])
    if (!Number.isFinite(at)) {
      badLines += 1
      continue
    }
    const pid = Number(head[2])
    const tail = head[3]
    if (APPLY_START_RE.test(tail)) {
      records.push({ at, atLocal: head[1], pid, status: 'start', ok: null, total: null, reason: null })
      continue
    }
    const r = tail.match(APPLY_RESULT_RE)
    if (!r) {
      badLines += 1 // 既不是 start 也不是结果行 —— 落一个"看得见的信号"，别静默跳过
      continue
    }
    records.push({
      at,
      atLocal: head[1],
      pid,
      status: r[1],
      ok: Number(r[2]),
      total: Number(r[3]),
      reason: r[4] ? r[4].trim() : null,
      source: 'struct',
    })
  }

  // ── 旧格式兜底 ────────────────────────────────────────────────
  // 触发条件：**一份"结果级"的新格式记录都没有**。这样新格式一出现就自动只走新格式，
  // 不会出现"新旧两套各算一遍、结论互相打架"。
  const hasStructuredResult = records.some((x) => x.status && x.status !== 'start')
  let legacyPairs = 0
  let legacyUnpaired = 0
  if (!hasStructuredResult) {
    let pendingApplyAt = null
    for (const line of text.split('\n')) {
      const s = line.trim()
      const st = s.match(LEGACY_START_RE)
      if (st) {
        pendingApplyAt = st[1] // 「apply 被调用」只作为配对前提，本身不算结果
        continue
      }
      const rs = s.match(LEGACY_RESULT_RE)
      if (!rs) continue
      const at = Date.parse(rs[1])
      if (!Number.isFinite(at)) continue
      if (pendingApplyAt === null) {
        // 没有配对的 start 行就不认 —— 这条判据的全部意义是"apply 真的被调到了"
        legacyUnpaired += 1
        continue
      }
      const ok = Number(rs[2])
      const total = Number(rs[3])
      records.push({
        at,
        atLocal: rs[1],
        pid: null, // 旧格式没有 pid，交叉核对会因此跳过（见 judge）
        // 旧代码不管成没成都写「成功 N/M」，所以状态从**数字**推，不从那个词推：
        // 全挂上=ok、挂一部分=partial、一个没挂=fail —— 跟新格式的三态语义对齐。
        status: ok > 0 && ok === total ? 'ok' : ok > 0 ? 'partial' : 'fail',
        ok,
        total,
        reason: rs[4] ? rs[4].trim() : null,
        source: 'legacy',
        applyAt: pendingApplyAt,
        applyAtLocal: pendingApplyAt,
      })
      legacyPairs += 1
      pendingApplyAt = null
    }
    if (legacyUnpaired > 0) {
      notes.push(`旧格式里有 ${legacyUnpaired} 行「工具注册：成功」前面没有「apply 被调用」，不参与判定`)
    }
    records.sort((a, b) => a.at - b.at)
  }

  if (badLines > 0) {
    // 兜底：格式漂移时至少从形如 "... apply=ok tools=6/6" 的片段里捞一条，
    // 免得"日志格式变了"被误报成"插件没加载"（那会把人引到完全错误的方向）。
    for (const line of text.split('\n')) {
      const m = line.match(/\[memorycore-boot\]\s+(\S+)\s+pid=(\d+)\s+apply=(ok|partial|fail)\s+tools=(\d+)\/(\d+)/)
      if (!m) continue
      const at = Date.parse(m[1])
      if (!Number.isFinite(at)) continue
      if (records.some((x) => x.atLocal === m[1] && x.pid === Number(m[2]) && x.status === m[3])) continue
      records.push({ at, atLocal: m[1], pid: Number(m[2]), status: m[3], ok: Number(m[4]), total: Number(m[5]), reason: null, salvaged: true, source: 'struct' })
    }
    records.sort((a, b) => a.at - b.at)
  }
  const lastOk = [...records].reverse().find((r) => r.status === 'ok') ?? null
  const lastResult = [...records].reverse().find((r) => r.status !== 'start') ?? null
  const lastAny = records.length ? records[records.length - 1] : null
  return { exists: true, path: BOOT_LOG, records, lastOk, lastResult, lastAny, badLines, total: records.length, legacyPairs, legacyUnpaired }
}

// ─────────────────────────────────────────────────────────────
// 三、库的只读自检（等价 memorycore_status 的最小版）
// ─────────────────────────────────────────────────────────────

function libraryCheck() {
  const nodesFile = join(MEM_ROOT, 'nodes', 'nodes.jsonl')
  const out = { root: MEM_ROOT, nodesFile, exists: existsSync(nodesFile), readable: false, live: null, dead: null, total: null, lastWrite: null, exitCode: null, error: null }

  if (!existsSync(MEM_ROOT)) {
    out.error = `库根不存在：${MEM_ROOT}`
    return out
  }
  if (!existsSync(nodesFile)) {
    out.error = `nodes/nodes.jsonl 不存在`
    return out
  }
  try {
    // 只 stat + 读开头 4KB，确认"文件在、读得动" —— 不用把整份 nodes.jsonl（现在 577KB，
    // 以后可能到几十 MB）读进内存。整份内容对不对是下一步 mem stat 的活。
    statSync(nodesFile)
    const fd = openSync(nodesFile, 'r')
    try {
      readSync(fd, Buffer.alloc(4096), 0, 4096, 0)
    } finally {
      closeSync(fd)
    }
    out.readable = true
  } catch (e) {
    out.error = `节点文件读不了：${e?.message ?? e}`
    return out
  }

  // 真正的"记忆还认不认字"必须问核自己：直接跑 mem.mjs stat（只读，不起服务）。
  const r = spawnSync(process.execPath, [MEM_BIN, 'stat', '--dir', MEM_ROOT], {
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  })
  out.exitCode = r.status
  if (r.error) {
    out.error = `mem stat 起不来：${String(r.error.message ?? r.error)}`
    return out
  }
  const text = `${r.stdout || ''}`
  if (r.status !== 0) {
    out.error = `mem stat 退出码 ${r.status}：${(text + (r.stderr || '')).trim().slice(0, 300)}`
    return out
  }
  const m = text.match(/节点：活\s+(\d+)\s*\/\s*死\s+(\d+)\s*\/\s*共\s+(\d+)/)
  if (m) {
    out.live = Number(m[1])
    out.dead = Number(m[2])
    out.total = Number(m[3])
  }
  const lw = text.match(/最后写入：(n\d+)\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/)
  if (lw) out.lastWrite = { id: lw[1], at: lw[2] }
  if (!m) out.error = 'mem stat 输出里没有「节点：活/死/共」（格式变了？）'
  return out
}

// ─────────────────────────────────────────────────────────────
// 四、判定
// ─────────────────────────────────────────────────────────────

function judge(dsh, boot, lib) {
  const problems = []

  // ① 附加检查：库读不出来 / 核自己说不行 —— 这跟插件有没有加载是两件事，分别算账
  if (!lib.readable) problems.push({ code: 'library-unreadable', detail: lib.error || '节点文件读不了' })
  else if (lib.exitCode !== 0) problems.push({ code: 'library-stat-failed', detail: lib.error || `exit=${lib.exitCode}` })
  else if (lib.total === 0) problems.push({ code: 'library-empty', detail: '库是空的（共 0 条）' })

  // ② 主判据
  if (!boot.exists) {
    problems.push({ code: 'no-boot-log', detail: `没有 ${BOOT_LOG}` })
  } else if (boot.error) {
    problems.push({ code: 'boot-log-unreadable', detail: boot.error })
  } else if (boot.badLines > 0) {
    problems.push({ code: 'boot-log-format-drift', detail: `${boot.badLines} 行以 [memorycore-boot] 开头但解析不了` })
  }

  if (!dsh.running) {
    // DSH 没在跑 → 没有可判的对象，正常情况别把人半夜叫起来。
    // 但要分清"确实没在跑"和"我根本没查动"：后者如果也判正常，那守卫就变成了
    // "永远绿灯" —— 这套系统最怕的正是这个。查不动就报警，让人来看一眼。
    if (dsh.queryError) {
      problems.push({ code: 'dsh-query-failed', detail: `查不到 DSH 进程，无法判断：${dsh.queryError}` })
      return { verdict: 'fail', reason: 'dsh-query-failed', problems }
    }
    return { verdict: problems.length ? 'fail' : 'ok', reason: problems.length ? problems[0].code : 'dsh-not-running', problems }
  }

  if (!boot.exists || boot.error) {
    return { verdict: 'fail', reason: problems.find((p) => p.code.startsWith('boot') || p.code === 'no-boot-log')?.code ?? 'no-boot-log', problems }
  }

  // 最近一次 apply **结果**就是这块插件的现状（apply=start 不算结果，见上）
  if (boot.lastResult && boot.lastResult.status !== 'ok') {
    problems.push({
      code: `apply-${boot.lastResult.status}`,
      detail: `最后一次启动记录是 apply=${boot.lastResult.status} tools=${boot.lastResult.ok}/${boot.lastResult.total}` + (boot.lastResult.reason ? `，原因：${boot.lastResult.reason}` : ''),
    })
    return { verdict: 'fail', reason: `apply-${boot.lastResult.status}`, problems }
  }

  if (!boot.lastOk) {
    problems.push({ code: 'no-apply-ok', detail: '日志里没有任何一条 apply=ok —— apply 从没成功过' })
    return { verdict: 'fail', reason: 'no-apply-ok', problems }
  }

  if (Number.isFinite(dsh.startedAt)) {
    if (boot.lastOk.at < dsh.startedAt) {
      problems.push({
        code: 'stale-apply-ok',
        detail: `最后一条 apply=ok 是 ${boot.lastOk.atLocal}（pid=${boot.lastOk.pid ?? '旧格式无'}），早于 DSH 本次启动 ${dsh.startedAtLocal} —— 这次启动没加载插件`,
      })
      return { verdict: 'fail', reason: 'stale-apply-ok', problems }
    }
  } else {
    // 拿不到启动时间就没法做那条最关键的比较 —— 明说，不假装正常
    notes.push('拿不到 DSH 进程启动时间，无法判断 apply=ok 是否属于本次启动（这条只是降级，不算通过）')
  }

  // 位置检查（不参与判定，只写进证据）：本次启动的 pid 有没有出现在记录里
  if (dsh.running && Number.isFinite(dsh.startedAt) && boot.lastOk.at >= dsh.startedAt) {
    // 只看"时间对得上"是不够的：任何进程 import 了这个插件、又把 MEMORYCORE_DIR 指到真库，
    // 都会写一条 apply=ok —— 那会把"DSH 根本没装插件"掩盖成正常。
    // 所以再核一层：写这条记录的 pid 是不是本次 DSH 的进程之一。
    // 不把它做成硬失败，是因为无法先验证 apply 一定跑在主进程还是某个子进程里
    // （DSH 重启前验不了），做成硬失败可能造成每次启动都误报。所以只记为证据。
    const livePids = new Set((dsh.procs ?? []).map((p) => p.pid))
    if (boot.lastOk.source === 'legacy' || boot.lastOk.pid == null) {
      // 旧格式那两行不带 pid，做不了"这条是不是本次 DSH 写的"核对。
      // 不硬失败（那条判据本来就靠时间比较），但要说清楚这是降级，别让人以为核过了。
      notes.push('最后一条 apply=ok 来自旧格式（无 pid 字段），跳过"pid 属于本次 DSH 进程组"的交叉核对，判定只按时间比较')
    } else {
      const pidInDsh = livePids.has(boot.lastOk.pid)
      if (!pidInDsh) {
        notes.push(
          `最后一条 apply=ok 的 pid=${boot.lastOk.pid} 不在当前 DSH 进程组里（${[...livePids].join(',')}）—— `
          + '如果这条是手工跑插件/自测写下的，它不能证明 DSH 本次启动装了插件；判定仍按时间比较给出，请人工确认。',
        )
      } else {
        notes.push(`最后一条 apply=ok 的 pid=${boot.lastOk.pid} 属于本次 DSH 进程组（对得上）`)
      }
    }
  }

  return { verdict: problems.length ? 'fail' : 'ok', reason: problems.length ? problems[0].code : 'fresh-apply-ok', problems }
}

// ─────────────────────────────────────────────────────────────
// 五、输出：状态文件（原子写）+ guard.log（追加）
// ─────────────────────────────────────────────────────────────

/**
 * 带本地偏移的 ISO 时间（如 2026-11-30T23:08:25+08:00）。
 * 为什么不用 toLocaleString：它受系统区域设置影响，同一份 json 在两台机器上格式不同，
 * 而状态文件是要被别的脚本和人一起读的，格式必须定死。
 */
function isoLocal(d = new Date()) {
  const p2 = (n) => String(Math.abs(Math.trunc(n))).padStart(2, '0')
  const offMin = -d.getTimezoneOffset()
  const sign = offMin >= 0 ? '+' : '-'
  const abs = Math.abs(offMin)
  const date = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`
  const time = `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`
  return `${date}T${time}${sign}${p2(abs / 60)}:${p2(abs % 60)}`
}

function writeStatus(obj) {
  try {
    mkdirSync(GUARD_DIR, { recursive: true })
    const tmp = `${STATUS_FILE}.tmp`
    writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8')
    renameSync(tmp, STATUS_FILE) // 原子替换：别的脚本任何时刻读到的都是一份完整的 json
    return true
  } catch (e) {
    process.stderr.write(`[guard] last-check.json 写不进去：${e?.message ?? e}\n`)
    return false
  }
}

function appendGuardLog(line) {
  try {
    mkdirSync(GUARD_DIR, { recursive: true })
    appendFileSync(GUARD_LOG, `${line}\n`, 'utf8')
  } catch { /* 日志写不进去不能挡判定 */ }
}

function lastAlertReason() {
  // 去重只看 guard.log 末尾几行，不额外建状态文件（不引入第二份真相）
  try {
    const lines = readFileSync(GUARD_LOG, 'utf8').trimEnd().split('\n').slice(-40)
    for (const line of lines.reverse()) {
      const m = line.match(/^(\S+)\s+verdict=\S+\s+reason=(\S+).*?\balert=sent\b/)
      if (m) return { at: Date.parse(m[1]), reason: m[2] }
    }
  } catch { /* ignore */ }
  return null
}

function sendAlert(status) {
  if (String(process.env.MEMORYCORE_GUARD_NO_ALERT || '') === '1') return { sent: false, why: 'no-alert-env' }
  if (!existsSync(SAY)) return { sent: false, why: 'say.mjs 不存在' }
  if (!existsSync(join(dirname(SAY), '..', 'state', 'console-token'))) return { sent: false, why: 'console-token 不存在' }

  if (DEDUPE_MIN > 0) {
    const prev = lastAlertReason()
    if (prev && prev.reason === status.reason && Number.isFinite(prev.at) && Date.now() - prev.at < DEDUPE_MIN * 60_000) {
      return { sent: false, why: `同因去重（${DEDUPE_MIN} 分钟内已发过 ${status.reason}）` }
    }
  }

  const lines = [
    '【memorycore 守卫】记忆插件可能没加载',
    `判定：${status.reason}`,
    ...status.problems.slice(0, 3).map((p) => `· ${p.detail}`),
    `DSH pid=${status.dsh.pid ?? '?'} 启动于 ${status.dsh.startedAtLocal ?? '?'}`,
    `最后 apply=ok：${status.boot.lastOk?.atLocal ?? '无'}`,
    `详情：memorycore\\guard\\last-check.json`,
  ]
  try {
    mkdirSync(dirname(ALERT_FILE), { recursive: true })
    writeFileSync(ALERT_FILE, `${lines.join('\n')}\n`, 'utf8')
  } catch (e) {
    return { sent: false, why: `告警正文写不了：${e?.message ?? e}` }
  }
  const r = spawnSync(process.execPath, [SAY, '--file', ALERT_FILE_ARG], {
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
    cwd: ALERT_CWD, // 让 path.resolve('/tmp/...') 落到 /tmp/...
  })
  if (r.error) return { sent: false, why: `say.mjs 起不来：${String(r.error.message ?? r.error)}` }
  if (r.status !== 0) return { sent: false, why: `say.mjs exit=${r.status} ${String(r.stderr || '').trim().slice(0, 200)}` }
  return { sent: true, why: String(r.stdout || '').trim().slice(0, 120) }
}

// ─────────────────────────────────────────────────────────────
// 六、主流程
// ─────────────────────────────────────────────────────────────

function main() {
  const checkedAt = new Date()

  const dsh = dshCheck()
  const boot = bootCheck()
  const lib = libraryCheck()
  const v = judge(dsh, boot, lib)

  say(dsh.running
    ? `DSH 在跑：pid=${dsh.pid} 启动 ${dsh.startedAtLocal}（同类进程 ${dsh.processCount} 个，查询=${dsh.query}）`
    : `DSH 没在跑（查询=${dsh.query ?? '失败'}${dsh.queryError ? `；${dsh.queryError}` : ''}）`)
  say(boot.exists
    ? `启动记录 ${boot.total ?? 0} 条（新格式 ${(boot.records ?? []).filter((r) => r.source === 'struct' && r.status !== 'start').length} 条、旧格式配对 ${boot.legacyPairs ?? 0} 组）；最后一条 apply=ok：${boot.lastOk ? `${boot.lastOk.atLocal} pid=${boot.lastOk.pid ?? '旧格式无'} tools=${boot.lastOk.ok}/${boot.lastOk.total}（来源=${boot.lastOk.source ?? '?'}）` : '无'}；最后一条任意记录：${boot.lastAny ? `${boot.lastAny.atLocal} apply=${boot.lastAny.status}` : '无'}`
    : `没有启动记录文件：${BOOT_LOG}`)
  say(lib.readable
    ? `库可读：活 ${lib.live} / 死 ${lib.dead} / 共 ${lib.total}；最后写入 ${lib.lastWrite ? `${lib.lastWrite.id} ${lib.lastWrite.at}` : '?'}`
    : `库不可读：${lib.error}`)

  const status = {
    checkedAt: checkedAt.toISOString(),
    checkedAtLocal: isoLocal(checkedAt),
    host: process.env.COMPUTERNAME || '?',
    verdict: v.verdict,
    reason: v.reason,
    problems: v.problems,
    notes,
    evidence,
    dsh: {
      running: dsh.running,
      pid: dsh.pid ?? null,
      startedAt: Number.isFinite(dsh.startedAt) ? new Date(dsh.startedAt).toISOString() : null,
      startedAtLocal: dsh.startedAtLocal ?? null,
      processCount: dsh.processCount ?? 0,
      query: dsh.query ?? null,
      queryError: dsh.queryError ?? null,
    },
    boot: {
      logPath: BOOT_LOG,
      forcedByArgv: TEST_LOG,
      exists: boot.exists,
      records: boot.total ?? 0,
      structuredResults: (boot.records ?? []).filter((r) => r.source === 'struct' && r.status !== 'start').length,
      legacyPairs: boot.legacyPairs ?? 0,
      badLines: boot.badLines ?? 0,
      lastOkSource: boot.lastOk?.source ?? null,
      lastOk: boot.lastOk
        ? { at: boot.lastOk.atLocal, pid: boot.lastOk.pid ?? null, tools: `${boot.lastOk.ok}/${boot.lastOk.total}`, source: boot.lastOk.source ?? null }
        : null,
      lastAny: boot.lastAny
        ? { at: boot.lastAny.atLocal, pid: boot.lastAny.pid, status: boot.lastAny.status, tools: `${boot.lastAny.ok}/${boot.lastAny.total}`, reason: boot.lastAny.reason }
        : null,
    },
    library: {
      root: lib.root,
      readable: lib.readable,
      live: lib.live,
      dead: lib.dead,
      total: lib.total,
      lastWrite: lib.lastWrite,
      statExit: lib.exitCode,
      error: lib.error,
    },
  }

  // 告警：异常才发；发不发得出都不影响退出码
  if (v.verdict === 'fail') {
    status.alert = TEST_LOG
      ? { sent: false, why: '测试日志(--log)，不告警' }
      : sendAlert({ ...status, ...v, dsh, boot })
  } else {
    status.alert = { sent: false, why: 'verdict=ok' }
  }

  if (TEST_LOG) {
    // --log 点的是测试副本 → **不写** last-check.json / guard.log。
    // 一次反例测试（故意造 FAIL）不该把真状态改成红的，也不该在真日志里留一条假告警历史。
    // 状态照样出，直接打到 stdout，谁要看谁拿。
    status.testLog = BOOT_LOG
    process.stdout.write(JSON.stringify(status, null, 2) + '\n')
  } else {
    writeStatus(status)

    const alertTag = status.alert.sent ? 'alert=sent' : `alert=skip(${String(status.alert.why).replace(/\s+/g, '_')})`
    appendGuardLog(
      `${status.checkedAt} verdict=${v.verdict} reason=${v.reason} `
      + `dsh=${dsh.pid ?? 'none'} dshStart=${status.dsh.startedAt ?? 'none'} `
      + `lastOk=${boot.lastOk?.atLocal ?? 'none'} lib=${lib.readable ? `ok(${lib.total})` : 'fail'} ${alertTag}`,
    )
  }

  // 人看的一行（计划任务的历史里能看到）
  process.stdout.write(
    `${v.verdict === 'ok' ? 'OK' : 'FAIL'} reason=${v.reason} ` +
    `dsh=${dsh.running ? `pid ${dsh.pid} @ ${status.dsh.startedAt}` : 'not-running'} ` +
    `lastApplyOk=${boot.lastOk?.atLocal ?? 'none'}(${boot.lastOk?.source ?? '-'}) lib=${lib.readable ? `${lib.total} 条` : `不可读(${lib.error})`}\n`,
  )
  for (const p of v.problems) process.stdout.write(`  · ${p.code}: ${p.detail}\n`)
  for (const n of notes) process.stdout.write(`  · note: ${n}\n`)

  process.exitCode = v.verdict === 'ok' ? 0 : 1
}

main()
