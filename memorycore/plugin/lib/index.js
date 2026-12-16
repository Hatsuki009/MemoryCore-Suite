// dsh-memorycore / lib/index.js —— memorycore 本地记忆核的 DSH 插件半边
//
// 这个文件只做三件事，其余全交给 ../src/*.mjs：
//   ① 注册七个 MCP 工具（recall / remember / session_flags / explain / task_get / task_set / status）
//   ② 每轮往运行时上下文里注入「任务卡 + 相关记忆」
//   ③ 把 src/ 抛出来的任何异常、任何坏数据都吃掉 —— 记忆坏了不能挡住聊天
//
// ⚠ 一条纪律贯穿全文件：**这里不重新实现检索**。
//   BM25、时间衰减、硬标识加成、写入闸、任务卡压缩，全在 src/ 里，而且有 232 条测试盯着。
//   插件层重新实现一遍 = 立刻多出一份会漂移的算法。所以这里只做「搬运 + 格式化」。
//
// ⚠ 第二条纪律：**src/ 一行都不改**。
//   插件只 import 已经 export 的东西。下面每个 import 都能在 src/*.mjs 里用 grep 找到
//   对应的 `export`，没有一个是我为了让插件好写而新加的。

import { existsSync, readFileSync, statSync, mkdirSync, writeFileSync, appendFileSync, readdirSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// node:fs 的 appendFileSync / readdirSync 在上面一次性取齐。
// 为什么不用 `await import('node:fs')` 临时取：那会让调用它的函数必须变成 async，
// 而 recordInjection 在注入热路径上、status 的 execute 也不是 async —— 多一层 await
// 换来的只是"少一行 import"，不划算。

// ---------- 核：只取已导出的 API ----------
import { loadLibrary, writeNode, StoreError } from '../../src/store.mjs'
import { retrieve } from '../../src/retrieve.mjs'
import { explainRecall, formatExplain } from '../../src/explain.mjs'
import { applyQuota, dedupeItems, renderBlock, trimByChars } from '../../src/inject.mjs'
import { buildIndex, verifyIndex } from '../../src/index.mjs'
import { loadIndex } from '../../src/lexicon.mjs'
import { mergeConfig, parseConfig } from '../../src/config.mjs'
import { renderTaskCard, taskForInject, taskStale } from '../../src/task.mjs'
import { shouldRecall } from '../../src/gate.mjs'
// 叙事层（T4，2026-12-02）：从桥接抽进核的 src/narrative.mjs。
// 为什么核里要这一层：事实库答"参数是多少"，叙事库答"那天怎么回事" ——
// 桥接实测 103 条真实提问里，事实库对"那时候"类问题**0 条能对上**。
// 这里只做搬运：判据、打分、裁字、拼块全在 src/narrative.mjs，插件不重新实现。
import { recallNarrative, shouldRecallNarrative } from '../../src/narrative.mjs'
import { markInjected } from '../../src/usegate.mjs'
// 对话态分流（P1-1，2026-12-02）：这一轮是"干活"还是"闲聊"。
// 纯正则判定（src/mode.mjs 里写明为什么不查库、不调模型），成本近似为零。
// 两个用处，都在 buildInjection 里：
//   ① chat 态不把 work/skill 记忆塞进日常情绪对话（【想起】只留 style/life）；
//   ② chat 态让常驻层（永久档）剥掉运维条款，见 pinned.js 的 splitPinnedByMode。
//   ③ chat 态再按**正文**筛掉"写着系统术语却标成 style/life"的历史错标条目（P2-1），
//      见 src/mode.mjs 的 isOpsText —— 只按 kind 过滤挡不住错标的那些。
import { detectTurnMode, isOpsText } from '../../src/mode.mjs'
// 言行示范锚点层（P1-3，2026-12-02）：从桥接抽进核的 src/exemplars.mjs。
// 为什么核里要这一层：事实库答"参数是多少"、叙事库答"那天怎么回事"，
// 但两者都答不了"这种场合该用什么口气说话" —— 评测里最刺眼的退化不是记错事实，
// 是**脱卡**（记忆都注进来了，模型却用助手腔把内容复述一遍）。
// 这里只做搬运：检索、裁字、拼块全在 src/exemplars.mjs，插件不重新实现。
// 只在 chat 态给（见 buildInjection 里那一段），work 态给示范等于干扰干活。
import { recallExemplars } from '../../src/exemplars.mjs'
// 引用归因的「上一轮注入了什么」跨模块缓存（P1-4，2026-12-02）。
// 为什么从 src/attribution.mjs 取而不是本文件自己存一份：注在这里、归因在 collect.js，
// 两个模块互相 import 会成环 —— 数据只能落在两边都能 import 的第三方小模块里。
import { rememberLastInjection } from '../../src/attribution.mjs'

// ---------- 会话级两个开关（采集 / 注入）----------
// 状态是本插件自己的一个本地文件（session-flags.json），判定全部在进程内完成。
// **刻意不走桥接、不走 SnowLuma、不走 remote/typert** —— 见 session-flags.js 开头的注释。
import {
  collectAllowed,
  injectAllowed,
  readSession,
  setSession,
  clearSession,
  sessionIdOf,
  flagsPath,
  normalizeSessionId,
  FLAG_DEFAULTS,
} from './session-flags.js'
// 界面通道：webServer 路由（可选服务，见 apply 里 ④ 那段注释）
import { registerSessionFlagsRoutes, SESSION_FLAGS_PATH } from './flags-http.js'

// ---------- 缺口一：常驻层（永久档，不过 recall gate，2026-12-01）----------
// 内容来自桥接的 `state/agents/memory/00-永久.md`（正本，只读；插件不留副本）。
// 受 T2（会话注入开关）与 `memory.pinned` 管，见 residentBlock() 的注释。
import {
  buildPinnedBlock,
  dedupePinnedLines,
  findPinnedFile,
  logPinnedOnce,
  pinnedCandidates,
  pinnedInfo,
  resetPinnedCache,
  splitPinnedByMode,
  truncatePinned,
  PINNED_HEADER,
  PINNED_MAX_CHARS,
} from './pinned.js'

// ---------- 缺口二：采集编排（T1，2026-12-01）----------
// 攒批 → ctx.llm.stream() → 解析 → 质量闸 → 策略闸 → store.writeNode。
// prompt/解析/质量闸与策略闸是从桥接**搬**过来的（extract.js / policy.js），不是重写。
import { createCollector, COLLECT_DEFAULTS, messageText, resolveModel } from './collect.js'
import {
  buildMemoryExtractionPrompt,
  parseMemoryExtraction,
  validateCandidates,
  findDanglingPronoun,
  EXTRACT_LIMITS,
} from './extract.js'
import { classify, VERDICT, policySummary } from './policy.js'

// ---------- 插件元信息（Cordis 契约）----------
// name 只是 Cordis 的**运行时标识**（用于日志和去重），不参与加载匹配 ——
// 查过 cordis/lib/index.js:1625：`let name = plugin.name` 之后只存进 runtime，
// 真正决定加载的是 `resolve(plugin)` 能不能拿到 apply。
// 所以这里用短名 'memorycore'，跟 cordis.patch.yml 的 id 对上，排错时好认。
export const name = 'memorycore'

// inject：这两个服务不出现，本插件就不该激活 —— 它俩是本插件的全部立足点。
//   systemPrompt：注入要靠它；没有它，装了也只是一堆没人调的工具。
//   tools：注册入口。
// 刻意不声明 agents / timer / sessions：本插件用**全局注册 + 装配期读 context.agent**，
// 不需要轮询每个 agent，也不需要自己起定时器。少一个 inject 就少一种激活失败的可能。
export const inject = ['systemPrompt', 'tools']

/**
 * 插件版本 —— 从 package.json 读，不写死。
 *
 * 为什么：写死的版本号必然跟 package.json 漂移（同行踩过：界面上写 v0.9.7，
 * package.json 已经 1.0.4）。读不到就显示 '?'，绝不猜一个数字骗人。
 */
function readVersion() {
  try {
    const p = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'))
    return String(p.version || '?')
  } catch {
    return '?'
  }
}
export const version = readVersion()

/** 包根目录 = plugin/ 的上一级 = memorycore 根。配置与记忆库的默认位置都从这儿算。 */
const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

/**
 * 记忆库根。
 *
 * 优先级：MEMORYCORE_DIR 环境变量 > <包根>/memory。
 *
 * 为什么不用 config.json 里的 dataDir：
 *   那是**库内部**的相对路径，得先知道库在哪才能读它 —— 用它定位它自己是个循环。
 *   库的位置属于"这台机器上的事实"，只能来自环境变量或约定位置。
 * 为什么用环境变量而不是 patch 里的 `config:`：
 *   cordis.patch.yml 会随包发布，也会被 profile 的 --patch 覆盖、被插件管理器重写。
 *   把本机路径写进随包文件的默认值里，换台机器就是错的，而且错得很安静。
 */
export function memoryRoot() {
  const fromEnv = String(process.env.MEMORYCORE_DIR || '').trim()
  if (fromEnv) return resolve(fromEnv)
  return join(PKG_ROOT, 'memory')
}

/** 注入开关：MEMORYCORE_INJECT=0 / off / false 时完全不注入（工具照常可用）。 */
function injectionEnabled() {
  const v = String(process.env.MEMORYCORE_INJECT ?? '').trim().toLowerCase()
  return !(v === '0' || v === 'off' || v === 'false' || v === 'no')
}

// ══════════════════════════════════════════════════════════════
// 一、读库：所有失败都降级成空，绝不上抛
// ══════════════════════════════════════════════════════════════

/**
 * 读生效配置。读不到 / 解析失败 → 用默认值。
 *
 * 为什么解析失败不报错：
 *   配置坏了确实该让人知道，但那是 `memorycore_status` 的活 —— 它会把错误明说并给出修法。
 *   在**注入路径**上抛异常等于「配置文件写错一个字，从此每轮对话都崩」。
 *   诊断归诊断，注入归注入，两条路不能交叉。
 */
function readConfig(root) {
  const p = join(root, 'config.json')
  try {
    if (!existsSync(p)) return { cfg: mergeConfig({}), error: null }
    return { cfg: parseConfig(readFileSync(p, 'utf8')), error: null }
  } catch (e) {
    return { cfg: mergeConfig({}), error: e?.message ?? String(e) }
  }
}

/**
 * 读整库。库不存在 → 空库（不是错误：还没 onboard 的人也该能用工具）。
 * @returns {{items:Array, live:Array, bad:Array, error:string|null}}
 */
function readLibrary(root) {
  try {
    const { items, live, bad } = loadLibrary(root)
    return { items: items ?? [], live: live ?? [], bad: bad ?? [], error: null }
  } catch (e) {
    return { items: [], live: [], bad: [], error: e?.message ?? String(e) }
  }
}

/**
 * 拿索引，**两级降级**。
 *
 * 第一级 persist:true —— 复用磁盘快照 + 只重放尾部。这是快路径，大库上差一个数量级。
 * 第二级 persist:false —— 第一级炸了（只读盘、目录权限、快照文件坏了）就纯内存重建。
 *
 * 为什么要有第二级：loadIndex 在快照重建分支里会**写盘**（writeSnapshot 没有 try/catch）。
 * 库放在只读介质上时，persist:true 会让整条注入路径抛异常 → 这个插件在那种机器上
 * 会静默地"什么都不注入"，而用户看不出为什么。退一步纯内存重建，功能全在，只是慢点。
 *
 * @returns {{index:object|null, error:string|null}}
 */
function loadIndexSafely(root, cfg, items) {
  try {
    return { index: loadIndex(root, cfg, { items, persist: true }).index, error: null }
  } catch (e1) {
    try {
      return { index: loadIndex(root, cfg, { items, persist: false }).index, error: null }
    } catch (e2) {
      return { index: null, error: `${e1?.message ?? e1} / ${e2?.message ?? e2}` }
    }
  }
}

/** 任务卡：不在就返回 null（单步任务本来就没有卡，这不是错误）。 */
function readTaskCard(root) {
  const p = join(root, 'work', 'current-task.md')
  try {
    if (!existsSync(p)) return null
    let mtimeMs = null
    try {
      mtimeMs = statSync(p).mtimeMs
    } catch {
      mtimeMs = null
    }
    return { path: p, text: readFileSync(p, 'utf8'), mtimeMs }
  } catch {
    return null
  }
}

// ══════════════════════════════════════════════════════════════
// 二、格式化：人话，不是 JSON 倾倒
// ══════════════════════════════════════════════════════════════

const KIND_LABEL = { work: '工作', life: '日常', style: '风格', skill: '技能' }

/** 单行化 + 截断。记忆正文里可能有换行，塞进一行列表会毁掉可读性。 */
function oneLine(s, max = 120) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  const cs = [...t]
  return cs.length <= max ? t : `${cs.slice(0, max - 1).join('')}…`
}

function clip(s, max) {
  const cs = [...String(s ?? '')]
  return cs.length <= max ? cs.join('') : `${cs.slice(0, max - 1).join('')}…`
}

function kb(bytes) {
  if (!Number.isFinite(bytes)) return '?'
  return bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`
}

/** 相对时间，只给量级。 */
function ago(ms) {
  if (!Number.isFinite(ms)) return '?'
  const d = Date.now() - ms
  if (d < 60_000) return '刚刚'
  if (d < 3600_000) return `${Math.floor(d / 60_000)} 分钟前`
  if (d < 86400_000) return `${Math.floor(d / 3600_000)} 小时前`
  return `${Math.floor(d / 86400_000)} 天前`
}

// ══════════════════════════════════════════════════════════════
// 三、统一返回信封
// ══════════════════════════════════════════════════════════════
//
// 形状固定成 { ok, tool, text }。schema 定义在下面 OUTPUT_SPEC，这里只是两个构造器。

function envelope(tool, ok, text) {
  return { ok: Boolean(ok), tool, text: String(text ?? '') }
}

/**
 * 失败信封。
 *
 * 铁律（noema 的做法，照抄）：**错误信息必须包含下一步动作**。
 *   ✗ "库读取失败"               —— 说了等于没说
 *   ✓ "库不存在…先跑 node bin/mem.mjs init" —— 用户看完就知道该敲什么
 */
function failure(tool, message, nextStep) {
  const tail = nextStep ? `\n下一步：${nextStep}` : ''
  return envelope(tool, false, `${message}${tail}`)
}

/**
 * 每次调用都会附在工具描述末尾的一段话。
 *
 * 为什么必须有它：模型的默认行为是**不主动想起记忆工具**。
 * 只写"检索记忆"是在描述功能；写"在重要工作之前先检索"是在给时机。
 * 少了这一句，工具注册得再对，也基本只有用户点名时才会被调用。
 */
export const MEMORYCORE_USAGE_HINT =
  '\n\n【什么时候用这一组】memorycore 是本机（DSH）的长期记忆库：事实、约定、参数、路径、踩过的坑都在这儿。' +
  '**开始一件重要的工作之前，先用 memorycore_recall 查一遍相关背景**；' +
  '过程中遇到值得长期留着的事（用户的偏好、定下来的决定、硬性约束、踩到的坑），' +
  '**当场用 memorycore_remember 记下来**，不用等用户提醒。' +
  '日常琐事（吃了什么、天气怎样）不记。'

// ══════════════════════════════════════════════════════════════
// 四、defineTool：有就用宿主的，没有就用等价实现
// ══════════════════════════════════════════════════════════════
//
// 为什么要做这个判断（不是防御性编程，是真实故障）：
//   同行插件在 Desktop 的 profile 上整条 `failed to import` —— 只因为顶部裸 import 了
//   `@deepseek-ai/dsh-tools`，而它在 package.json 里是 optional peer，桌面版不装它。
//   结果 DSH 把 bundle 条目直接摘掉、页面 404，用户以为插件坏了。
//   → 本插件零依赖：拿得到就借宿主的（参数会走严格校验），拿不到用下面这份等价实现。
let hostDefineTool = null
try {
  const mod = await import('@deepseek-ai/dsh-tools')
  if (typeof mod.defineTool === 'function') hostDefineTool = mod.defineTool
} catch {
  // 预期之内（脱离 DSH 跑、或用的是桌面版）。不打印、不抛 —— 静默走降级。
  hostDefineTool = null
}

/**
 * 作者侧参数 DSL → 原生 JSON Schema。
 *
 * 为什么降级路径必须真做这个转换：
 *   宿主 `defineTool` 收的 `parameters` 不是 JSON Schema，是一张**属性表**
 *   （`{text:{type:'string',required:true,description}}`）。
 *   如果拿不到宿主就直接把这张表当 `parameters` 交给 registry，
 *   `assertSupportedJsonSchema` 会拒掉（根节点没有 `type`），工具根本挂不上 ——
 *   那不是"降级"，那是"装了个哑巴"。所以这里把同一张表编译成合法 schema。
 *
 * 只实现本插件用到的子集：string / number / boolean / array / object / enum。
 * 出现别的类型就当成宽松对象 —— 宁可放过，不许因为一个没见过的类型让整包挂不上。
 */
function paramSpecToJsonSchema(spec) {
  const properties = {}
  const required = []
  for (const [key, def] of Object.entries(spec ?? {})) {
    const d = def && typeof def === 'object' ? def : {}
    const node = {}
    if (typeof d.description === 'string') node.description = d.description
    if (Array.isArray(d.enum)) {
      node.type = 'string'
      node.enum = d.enum.slice()
    } else if (d.type === 'array') {
      node.type = 'array'
      node.items = d.items && typeof d.items === 'object' ? paramSpecToJsonSchema({ v: d.items }).properties.v : { type: 'string' }
    } else if (d.type === 'object') {
      const sub = paramSpecToJsonSchema(d.properties ?? {})
      node.type = 'object'
      node.properties = sub.properties
      node.additionalProperties = true
    } else if (['string', 'number', 'integer', 'boolean', 'null'].includes(d.type)) {
      node.type = d.type
    }
    // 没写 type / 写了认不出的 type：**省略 type**（JSON Schema 里省略即为任意值）。
    // 为什么不写 `type: 'json'`：那是宿主作者 DSL 的写法，不是 JSON Schema 的合法 type ——
    // 落进 assertSupportedJsonSchema 会直接被拒，整包工具挂不上。
    properties[key] = node
    if (d.required === true) required.push(key)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

/**
 * 作者侧 value schema（宿主 defineTool 的 output.schema）→ 原生 JSON Schema。
 *
 * 为什么降级路径必须真做这个转换（踩过就知道这不是洁癖）：
 *   宿主的作者 DSL 里，属性级的 `required: true` 是个**布尔**；
 *   而原生 JSON Schema 的 `required` 必须是**字符串数组**，且只能出现在 object 层。
 *   拿作者 DSL 直接喂给 registry 的 `assertSupportedJsonSchema`，会得到
 *   `schema.properties.ok.required is not supported on type "boolean"` 之类的拒绝。
 *   所以：宿主在就用 DSL（它会编译 + 严格校验），宿主不在就自己编译成原生形状。
 */
function authorValueSpecToRaw(spec) {
  const s = spec && typeof spec === 'object' ? spec : {}
  const node = {}
  if (s.type === 'object') {
    node.type = 'object'
    node.additionalProperties = s.additionalProperties === true
    const sub = paramSpecToJsonSchema(s.properties ?? {})
    node.properties = sub.properties
    if (sub.required) node.required = sub.required
  } else if (s.type === 'array') {
    node.type = 'array'
    node.items = authorValueSpecToRaw(s.items ?? { type: 'string' })
  } else if (['string', 'number', 'integer', 'boolean', 'null'].includes(s.type)) {
    node.type = s.type
    if (Array.isArray(s.enum)) node.enum = s.enum.slice()
  } else {
    node.type = 'object'
    node.additionalProperties = true
    node.properties = {}
  }
  return node
}

/**
 * 六个工具统一的返回信封，**写成宿主作者 DSL 的形状**。
 *
 * 形状是 { ok, tool, text }。为什么不把结构化数据直接丢回去：
 *   ① 模型读 text 比读嵌套 JSON 省 token，也不容易把字段名念错；
 *   ② 调用方只看 ok 就能判断成败；
 *   ③ 六个工具一个形状 → 上层不用为每个工具写一套分支。
 * text 里该有的信息一样不少（分数、id、置信度都在行内），只是排成人能扫过去的样子。
 */
const OUTPUT_SPEC = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    tool: { type: 'string', required: true },
    text: { type: 'string', required: true },
  },
}

/**
 * 建一个可注册的工具定义。
 *
 * 两条路产出同一个形状，所以 execute / render / presentCall 只写一次：
 *   · 有宿主 defineTool：交给它 —— 它会做参数校验，把越界的调用拦成 INVALID_ARGS
 *   · 没有：自己拼一个等价对象（少了参数校验，功能一点不少）
 */
function makeTool(spec) {
  const output = {
    schema: OUTPUT_SPEC,
    // render 必须返回内容块数组，且**不能为空** —— 空结果会让界面一直转圈。
    // 成败用 ✓/✗ 打头，让用户扫一眼就知道这条记忆到底动没动。
    render(_args, value) {
      const mark = value && value.ok === false ? '✗ ' : '✓ '
      const body = value && typeof value.text === 'string' && value.text ? value.text : '（没有内容）'
      return [{ type: 'text', text: mark + body }]
    },
  }

  if (hostDefineTool) {
    try {
      return hostDefineTool({
        name: spec.name,
        description: spec.description,
        parameters: spec.parameters,
        output,
        presentCall: spec.presentCall,
        execute: spec.execute,
      })
    } catch {
      // 宿主版本对不上（字段改名、校验更严）—— 退回自己的形状。
      // 别让一个工具的定义问题拖垮整包：那种失败在界面上只是一行 warning，很难查。
    }
  }

  return {
    name: spec.name,
    description: spec.description,
    parameters: paramSpecToJsonSchema(spec.parameters),
    output: {
      schema: authorValueSpecToRaw(OUTPUT_SPEC),
      render: output.render,
    },
    ...(spec.presentCall ? { presentCall: spec.presentCall } : {}),
    // 第二个参数是宿主的 ToolRunContext（dsh-tools/src/contracts.ts:245），里面有
    // `agent` —— 这是工具侧**唯一**能拿到"这一票是谁在调"的官方口子。
    // 会话级开关（T1 采集）必须靠它，不能靠"最后一次注入的会话"去猜：
    // 猜错的形态是"把 A 会话的内容记进了 B 会话的开关名下"，而且不会报错。
    async execute(args, runCtx) {
      return spec.execute(args, runCtx)
    },
  }
}

// ══════════════════════════════════════════════════════════════
// 五、检索：recall / explain 共用的那一段
// ══════════════════════════════════════════════════════════════

/**
 * 跑一次检索，返回原始结果 + 元信息。
 *
 * 只包一层：把「库空」「索引建不出来」「配置坏了」都变成可读的 error 字符串，
 * 而不是让异常穿出去 —— 工具调用抛异常在界面上只有一行红字，用户不知道该干嘛。
 */
function runRecall(root, query, opts = {}) {
  const { cfg, error: cfgErr } = readConfig(root)
  const lib = readLibrary(root)
  if (lib.error) return { error: `库读不出来：${lib.error}`, cfg, lib: null, r: null, index: null }
  if (!lib.items.length) return { error: null, empty: true, cfg, lib, r: null, index: null }

  const { index, error: idxErr } = loadIndexSafely(root, cfg, lib.items)
  if (!index) return { error: `索引建不出来：${idxErr}`, cfg, lib, r: null, index: null }

  try {
    const r = retrieve(lib.items, query, cfg, { index, ...opts })
    // index 一起带回去：explain 要用同一份。
    // 为什么不让它自己再 load 一次 —— loadIndex 有 200ms 级的词典/倒排构建成本，
    // 而且两次之间库可能刚好被写，两份索引算出来的结论会对不上（explain 的自检会报"不一致"）。
    return { error: null, cfg, lib, r, index, cfgErr }
  } catch (e) {
    return { error: `检索失败：${e?.message ?? e}`, cfg, lib, r: null, index: null, cfgErr }
  }
}

/** 把检索结果排成能读的清单。分数留在行里 —— 用户要判断"这条到底相不相关"就靠它。 */
function formatHits(items) {
  return items
    .map((it, i) => {
      const n = String(i + 1).padStart(2)
      const score = Number(it.score ?? 0).toFixed(3)
      const kind = KIND_LABEL[it.kind] ?? it.kind ?? '?'
      return `${n}. ${score}  [${kind}] ${it.id}\n    ${oneLine(it.text, 200)}`
    })
    .join('\n')
}

// ══════════════════════════════════════════════════════════════
// 六、七个工具
// ══════════════════════════════════════════════════════════════

function buildTools() {
  return [
    // ---------------------------------------------------------------
    {
      name: 'memorycore_recall',
      description:
        '从本机长期记忆库里检索相关条目，返回带分数的清单（每一行：分数、类别、id、正文）。' +
        '**在会话开头、或接手一件新任务之前先调它** —— 用一句描述用户诉求的话当 query，' +
        '把以前记下的事实、约定、参数、路径捞上来。' +
        '分数是 BM25 + 时间衰减 + 硬标识加成之后的综合分，0 到 1；分数低不代表无关，' +
        '但低于 0.2 基本是巧合命中。**搜不到会明确告诉你搜不到**（这个库宁可返回空也不给"最像的几条"），' +
        '那时改用 memorycore_explain 查为什么，别自己猜。' + MEMORYCORE_USAGE_HINT,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '要查什么，用自然语言一句话（如「denoise 参数调多少」「上次那个接口地址」）。别只给一个词。',
        },
        k: {
          type: 'number',
          description: '最多返回几条，默认 8，上限 30。想多看看就调大，代价是占上下文。',
        },
        kind: {
          type: 'string',
          enum: ['work', 'life', 'style', 'skill'],
          description: '只在这个类别里找。不传=全库。拿不准就别传 —— 过滤错类别会直接搜不到。',
        },
      },
      presentCall: (args) => ({
        card: 'generic',
        kind: 'read',
        title: `回忆：${clip(args?.query ?? '', 40)}`,
        rawInput: args?.query,
      }),
      execute(args) {
        const tool = 'memorycore_recall'
        const query = String(args?.query ?? '').trim()
        if (!query) {
          return failure(tool, 'query 是空的，没法检索。', '传一句描述诉求的话，比如「上次那个报错怎么解决的」。')
        }
        const root = memoryRoot()
        if (!existsSync(root)) {
          return failure(
            tool,
            `记忆库不存在：${root}`,
            `先建库：node "${join(PKG_ROOT, 'bin', 'mem.mjs')}" init --dir "${root}"，` +
              '或者设 MEMORYCORE_DIR 指向已有的库。',
          )
        }

        const kRaw = Number(args?.k)
        const k = Number.isFinite(kRaw) ? Math.max(1, Math.min(30, Math.floor(kRaw))) : undefined
        const out = runRecall(root, query, { ...(k ? { k } : {}) })
        if (out.error) return failure(tool, out.error, '用 memorycore_status 看库和索引的状态。')
        if (out.empty) {
          return envelope(tool, true, `库里还没有任何记忆（${root}）。\n先写一条：memorycore_remember，或跑 mem onboard 从会话建库。`)
        }

        let items = out.r.items ?? []
        const kindFilter = typeof args?.kind === 'string' ? args.kind : ''
        // 类别过滤放在检索**之后**做，不是之前：
        //   retrieve 的阈值和置信度是拿"全部候选"算的，先过滤会让本来够格的条目
        //   因为分母变了而被判成 low → 一条都不返回。检索完再筛，语义才是"这些结果里我要哪类"。
        if (kindFilter) items = items.filter((it) => it.kind === kindFilter)

        const head =
          `查询「${clip(query, 60)}」\n` +
          `候选 ${out.r.candidateCount} 条 · 置信度 ${out.r.confidence}` +
          (kindFilter ? ` · 只看「${KIND_LABEL[kindFilter] ?? kindFilter}」` : '')

        if (!items.length) {
          const why = out.r.confidence === 'low'
            ? '置信度判成 low —— 查询里的词在库里撑不起证据（多半是库里真没有这件事）'
            : kindFilter
              ? `有召回结果，但没有「${KIND_LABEL[kindFilter] ?? kindFilter}」类的`
              : '过了阈值的候选为 0'
          return envelope(
            tool,
            true,
            `${head}\n没找到相关记忆（${why}）。\n` +
              '想要一句人话解释：memorycore_explain 拿某个 id 去看它为什么落选；' +
              '确认库里确实没有，就用 memorycore_remember 记下来。',
          )
        }
        return envelope(tool, true, `${head}\n\n${formatHits(items)}`)
      },
    },

    // ---------------------------------------------------------------
    {
      name: 'memorycore_remember',
      description:
        '往长期记忆库写一条。**一条只装一件事** —— 一个属性、一个约定、一次事件。' +
        '「她身高一米七、体重 52.5、侧睡」是三件事，分三次写；挤在一条里，检索时只能整条捞出来，' +
        '问到体重会把身高一起拖进来。' +
        '只记长期有价值的：用户明确说过的重要的话、定下来的约定、硬性约束、偏好、踩过的坑、' +
        '参数和路径这类下次还要用的硬事实。**不要记**日常琐事（吃了什么、天气）、' +
        '也不要记你自己这一轮做了什么（那是日志，不是记忆）。' +
        '写入有三道闸：一模一样的内容会被拒；跟已有条目高度重合会被拒；超过 300 字只警告不拒。' +
        '被拒时返回的是"跟哪条像、像到什么程度"，看清楚了再决定是改写法还是用 memorycore_recall 确认已有。' +
        MEMORYCORE_USAGE_HINT,
      parameters: {
        text: {
          type: 'string',
          required: true,
          description:
            '要记的事，一句话说清，100 字上下最好。**人称**：你自己是「我」，用户是「ta」，' +
            '别人和别的 AI 直接写名字 —— 别把别人也写成「ta」。别写「今天/昨天」，时间由系统记。',
        },
        kind: {
          type: 'string',
          enum: ['work', 'life', 'style', 'skill'],
          description:
            '类别，默认 work。work=项目/参数/路径/决定；life=日常与关系；style=表达风格与喜好；skill=可复用的做法。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '几个关键词，以后靠它们被想起来（如 ["denoise","参数","stable-diffusion"]）。',
        },
      },
      presentCall: (args) => ({
        card: 'generic',
        kind: 'execute',
        title: `记住：${clip(args?.text ?? '', 40)}`,
        rawInput: args?.text,
      }),
      execute(args, runCtx) {
        const tool = 'memorycore_remember'
        const text = String(args?.text ?? '').trim()
        if (!text) return failure(tool, 'text 是空的，没有可记的内容。', '把要记的那一件事写成一句话再调一次。')

        const root = memoryRoot()

        // ── T1（会话级「采集」开关）—— 写库前唯一的那道会话闸 ──
        //
        // 为什么闸在这里而不是在 src/store.mjs：
        //   store 是**库**的写入层，它看不见会话（也不该看见）。会话级开关属于插件层，
        //   而插件层里唯一"把内容写进库"的入口就是这个工具 —— 抽取通道在桥接那边
        //   （memory-extractor 是 QQ 那条链的，见报告 §SnowLuma 边界），不在这条路上。
        //
        // 取不到会话 id（selftest / 直接调 execute）时不拦：缺省值是"开"，
        // 而一次 id 取失败就拒写，会表现成"工具突然不能用了"，没有任何线索。
        const sid = sessionIdOf(runCtx?.agent?.session)
        if (sid && !collectAllowed(root, sid)) {
          return failure(
            tool,
            '这个会话的「采集」开关是关的，内容不会进库（这是你自己在会话窗口里关的）。',
            '确实要记就把开关打开：会话窗口 composer 右边那两个开关点一下，或用 memorycore_session_flags {action:"set", collect:true} 再重试。',
          )
        }

        // 库目录不存在时**自动建**，不是报错：
        //   写记忆是用户明确表达的意图，为了一个空目录拒绝它毫无意义 ——
        //   而且 src/store.mjs 的 writeNode 本来就会 ensureDir + 自己发号，空目录能直接写。
        try {
          mkdirSync(join(root, 'nodes'), { recursive: true })
        } catch (e) {
          return failure(tool, `建不了库目录 ${root}：${e?.message ?? e}`, '检查这个路径的写权限，或把 MEMORYCORE_DIR 指到可写的位置。')
        }

        const { cfg } = readConfig(root)
        let r
        try {
          r = writeNode(
            root,
            {
              text,
              kind: typeof args?.kind === 'string' ? args.kind : 'work',
              tags: Array.isArray(args?.tags) ? args.tags : undefined,
            },
            { guard: cfg.guard, timeoutMs: cfg.lock?.timeoutMs, staleMs: cfg.lock?.staleMs },
          )
        } catch (e) {
          if (e instanceof StoreError) {
            return failure(tool, `拒写：${e.message}`, '按提示改内容或类别，再调一次。')
          }
          return failure(tool, `写库失败：${e?.message ?? e}`, '用 memorycore_status 看库状态；库被占着就等几秒再试。')
        }

        if (r.ok) {
          const bits = [`已记住 ${r.id}  [${KIND_LABEL[r.item.kind] ?? r.item.kind}]  ${r.item.created}`, oneLine(r.item.text, 200)]
          if (r.warn === 'too-long') {
            bits.push(
              `⚠ 这条 ${r.item.text.length} 字，超过建议的 ${cfg.guard.warnChars} 字 —— 已写入，但一条一件事才检索得准，` +
                '下次拆成几条更好。',
            )
          }
          return envelope(tool, true, bits.join('\n'))
        }

        // 三道闸拒写：把「跟谁像、像多少」摊开，让调用方能自己决定下一步
        if (r.reason === 'busy') {
          return failure(
            tool,
            `库被占用，没写成：${r.error?.message ?? '拿不到锁'}`,
            `等几秒重试；如果一直这样，跑 node "${join(PKG_ROOT, 'bin', 'mem.mjs')}" doctor --dir "${root}" 看锁是不是残留了。`,
          )
        }
        const near = r.nearest
        // 「跟谁像」和「像到什么程度」要分行说：拼成一句时，"太像。"会跑到
        // 那条记忆正文的末尾去（因为正文本身是多行的），读起来像是原文的一部分。
        const who = near?.item
          ? `与 ${near.item.id}（相似度 ${Number(near.jaccard ?? 0).toFixed(2)}）\n  那条：${oneLine(near.item.text, 120)}`
          : '与某条已有记忆'
        const advice =
          r.reason === 'duplicate'
            ? '内容一模一样。要确认是不是已经有了，用 memorycore_recall 搜一下；确实是新的（比如数值变了），就换个说法重记。'
            : '跟已有条目高度重合。是真的新事实就改写法（补上新数值/新条件）再记；否则这条不用记，已有的那条够用。'
        return failure(tool, `拒写：${who}`, advice)
      },
    },

    // ---------------------------------------------------------------
    {
      name: 'memorycore_session_flags',
      description:
        '读 / 改**当前会话**的两个开关（都是会话级，缺省两个都开）：\n' +
        '· `collect` —— 这个会话的内容能不能被 memorycore 读取、抽取、整理进库。关掉 = 本会话不再写库（已有的不动）。\n' +
        '· `inject` —— memorycore 能不能在这个会话里自动注入回忆（任务卡 + 记忆块）。关掉 = 本会话不再注入，别的会话不受影响。\n' +
        '两个开关互不牵连：关采集照样注入，关注入照样可以手动记。状态存在本机 memory/session-flags.json。' +
        '会话窗口 composer 右边那两个开关读写的是同一份状态，任一处改另一处即时跟着变。' +
        MEMORYCORE_USAGE_HINT,
      parameters: {
        action: {
          type: 'string',
          required: true,
          enum: ['get', 'set', 'clear'],
          description: 'get = 读当前会话的开关；set = 改；clear = 删掉本会话的记录，恢复缺省（都开）。',
        },
        collect: {
          type: 'boolean',
          description: 'action=set 时可选：true = 允许采集，false = 这个会话不写库。',
        },
        inject: {
          type: 'boolean',
          description: 'action=set 时可选：true = 允许注入，false = 这个会话不注入。',
        },
        sessionId: {
          type: 'string',
          description: '可选：要操作的会话 id。省略 = 当前正在调用的会话（正常都省略；跨会话排查时才给）。',
        },
      },
      presentCall: (args) => ({
        card: 'generic',
        kind: 'execute',
        title: `会话开关：${args?.action ?? 'get'}`,
        rawInput: [args?.collect === undefined ? '' : `采集=${args.collect}`, args?.inject === undefined ? '' : `注入=${args.inject}`]
          .filter(Boolean)
          .join(' '),
      }),
      execute(args, runCtx) {
        const tool = 'memorycore_session_flags'
        const action = String(args?.action ?? 'get')
        const root = memoryRoot()
        // 显式给的 sessionId 优先（跨会话排查），否则用这次调用自己的会话。
        const sid = normalizeSessionId(String(args?.sessionId ?? '')) || sessionIdOf(runCtx?.agent?.session)
        if (!sid) {
          return failure(
            tool,
            '拿不到会话 id，没法定位是哪一个会话的开关。',
            '这个工具依赖宿主的 ToolRunContext.agent.session；如果是在没有会话的上下文里调它，改用会话窗口上的开关。',
          )
        }

        const describe = (row) =>
          `会话 ${sid}\n· 采集 collect = ${row.collect ? '开' : '关'}\n· 注入 inject  = ${row.inject ? '开' : '关'}` +
          `\n（${row.known ? `显式记录于 ${row.updatedAt ?? '?'}` : '没有显式记录，走缺省：两个都开'}）` +
          `\n状态文件：${flagsPath(root)}`

        if (action === 'get') {
          return envelope(tool, true, describe(readSession(root, sid)))
        }

        if (action === 'clear') {
          const out = clearSession(root, sid)
          if (!out.ok) return failure(tool, out.error, '检查状态文件的写权限。')
          return envelope(tool, true, `${out.removed ? '已删掉这个会话的记录，' : '本来就没有记录，'}恢复缺省：\n${describe(out.state)}`)
        }

        if (action !== 'set') {
          return failure(tool, `action 只认 get / set / clear，收到「${action}」。`, '改一次：action:"set" 加 collect 或 inject。')
        }
        const patch = {}
        if (typeof args?.collect === 'boolean') patch.collect = args.collect
        if (typeof args?.inject === 'boolean') patch.inject = args.inject
        if (!Object.keys(patch).length) {
          return failure(tool, 'set 至少要给 collect 或 inject 一个布尔值。', '例如 {action:"set", inject:false}。')
        }
        const out = setSession(root, sid, patch)
        if (!out.ok) return failure(tool, out.error, '检查状态文件的写权限；磁盘满了也会这样。')
        return envelope(tool, true, `已改：\n${describe(out.state)}\n\n下一轮起生效（注入是每轮现读，不用重启）。`)
      },
    },

    // ---------------------------------------------------------------
    {
      name: 'memorycore_explain',
      description:
        '诊断一条记忆**为什么被召回 / 为什么没被召回**：查询怎么切词、每个 token 的 df 与 idf、' +
        'BM25 贡献多少、时间衰减扣了多少、硬标识加成加了多少、排名第几、结论是什么。' +
        '**只在 memorycore_recall 的结果不符合预期时用** —— 比如「我知道库里有这条，怎么就搜不出来」。' +
        '它是只读诊断，不改任何数据、也不影响之后的检索行为。' +
        '"没被召回"是正常答案，不是错误。' + MEMORYCORE_USAGE_HINT,
      parameters: {
        query: {
          type: 'string',
          required: true,
          description: '当时用的那句查询，尽量跟 memorycore_recall 里传的一致，否则比较的就不是同一件事。',
        },
        id: {
          type: 'string',
          required: true,
          description: '要诊断的那条记忆的 id（形如 n0123）。从 memorycore_recall 或 memorycore_status 里拿。',
        },
      },
      presentCall: (args) => ({
        card: 'generic',
        kind: 'read',
        title: `为什么召回：${args?.id ?? '?'} ← ${clip(args?.query ?? '', 30)}`,
        rawInput: `${args?.id ?? ''} / ${args?.query ?? ''}`,
      }),
      execute(args) {
        const tool = 'memorycore_explain'
        const query = String(args?.query ?? '').trim()
        const id = String(args?.id ?? '').trim()
        if (!query || !id) {
          return failure(tool, 'query 和 id 都要给。', '两个参数分别填"当时那句查询"和"要诊断的条目 id（n0123 这种）"。')
        }
        if (!/^n\d+$/.test(id)) {
          return failure(tool, `id 格式不对：${id}`, '记忆 id 形如 n0123（小写 n + 数字）。用 memorycore_recall 查到正确的 id。')
        }

        const root = memoryRoot()
        if (!existsSync(root)) {
          return failure(tool, `记忆库不存在：${root}`, `先建库：node "${join(PKG_ROOT, 'bin', 'mem.mjs')}" init --dir "${root}"。`)
        }
        const out = runRecall(root, query)
        if (out.error) return failure(tool, out.error, '用 memorycore_status 看库和索引的状态。')
        if (out.empty) return envelope(tool, false, `库里还没有任何记忆（${root}），没什么可诊断的。`)
        if (!out.index) return failure(tool, '索引不可用。', `重建索引：node "${join(PKG_ROOT, 'bin', 'mem.mjs')}" reindex --dir "${root}"。`)

        try {
          // 用 runRecall 带回来的那一份索引：explainRecall 内部会重跑一次 retrieve 做一致性
          // 自检，两边必须是同一份索引，否则自检会报"流水线漂移"（假警报）。
          const r = explainRecall(out.lib.items, query, id, out.cfg, { index: out.index })
          return envelope(tool, true, formatExplain(r))
        } catch (e) {
          return failure(tool, `诊断失败：${e?.message ?? e}`, '这多半是数据坏了；跑 mem doctor 看是哪种坏法。')
        }
      },
    },

    // ---------------------------------------------------------------
    {
      name: 'memorycore_task_get',
      description:
        '读当前的**任务卡**：目标 / 当前步 / 下一步 / 阻塞 / 已知坑，五行。' +
        '**接着做一件多步任务之前先读它** —— 这张卡回答的是"我们做到哪了、下一步是什么"，' +
        '而不是"我们知道什么"（那个归 memorycore_recall）。' +
        '它每轮也会自动注入进上下文，所以这个工具主要用于"想确认注入的是不是最新的"或"卡过期了没有"。' +
        '没有卡时明确返回"没有"，不是错误 —— 单步任务本来就没有卡。' +
        MEMORYCORE_USAGE_HINT,
      parameters: {},
      presentCall: () => ({ card: 'generic', kind: 'read', title: '看任务卡' }),
      execute() {
        const tool = 'memorycore_task_get'
        const root = memoryRoot()
        const card = readTaskCard(root)
        if (!card) {
          return envelope(
            tool,
            true,
            `没有任务卡（${join(root, 'work', 'current-task.md')} 不存在）。\n` +
              '单步任务不需要它。要做多步任务，先用 memorycore_task_set 写下"下一步"，别让它活在对话历史里 —— ' +
              '历史会被压缩，卡不会。',
          )
        }
        const { cfg } = readConfig(root)
        const stale = taskStale(card.mtimeMs, Date.now(), cfg.task.staleHours)
        const badge = stale
          ? `⚠ 这张卡 ${ago(card.mtimeMs)}更新的，超过 ${cfg.task.staleHours} 小时 —— 可能已经跟不上了，读的时候留个余地。\n`
          : `（${ago(card.mtimeMs)}更新）\n`
        return envelope(tool, true, badge + card.text.trimEnd())
      },
    },

    // ---------------------------------------------------------------
    {
      name: 'memorycore_task_set',
      description:
        '写任务卡（整张覆盖）：目标 / 当前步 / 下一步 / 阻塞 / 已知坑。' +
        '**多步任务每推进一步就更新一次，尤其是 next** —— 这张卡是跨轮次、跨压缩唯一活着的东西；' +
        '对话历史会被压缩，卡不会。三步以上的活、或者中间会被打断的活，都必须靠它。' +
        'next 不能为空：卡的全部价值就在那一行 —— 没有"下一步"的卡等于没写。' +
        'block 填当前卡住的事（没有就留空，会自动写"无"）；pitfall 填已经踩过的坑（下一个接手的人靠它少走弯路）。' +
        MEMORYCORE_USAGE_HINT,
      parameters: {
        goal: { type: 'string', description: '这件事要办成什么样，一句话。缺省会被写成「（未填）」。' },
        step: { type: 'string', description: '当前走到哪一步了 / 正在做什么。' },
        next: {
          type: 'string',
          required: true,
          description: '下一个具体动作。**不能为空** —— 要具体到"改哪个文件的哪一段"，不要写"继续优化"。',
        },
        block: { type: 'string', description: '现在卡在哪（等谁、缺什么、报什么错）。没有就不传。' },
        pitfall: { type: 'string', description: '已知坑：踩过什么、为什么、怎么绕。没有就不传。' },
      },
      presentCall: (args) => ({
        card: 'generic',
        kind: 'execute',
        title: `更新任务卡：${clip(args?.next ?? '', 40)}`,
        rawInput: args?.next,
      }),
      execute(args) {
        const tool = 'memorycore_task_set'
        const root = memoryRoot()
        const { cfg } = readConfig(root)

        let md
        try {
          // renderTaskCard 会抛「下一步不能为空」—— 那是规格硬要求，不是参数小毛病
          md = renderTaskCard(
            { goal: args?.goal, step: args?.step, next: args?.next, block: args?.block, pitfall: args?.pitfall },
            localIsoNow(),
          )
        } catch (e) {
          return failure(
            tool,
            e?.message ?? String(e),
            '至少把 next 填上：下一步要具体到"改哪个文件、加哪一段"，不要写"继续"。',
          )
        }

        try {
          mkdirSync(join(root, 'work'), { recursive: true })
          writeFileSync(join(root, 'work', 'current-task.md'), md, 'utf8')
        } catch (e) {
          return failure(tool, `任务卡写不进去：${e?.message ?? e}`, '检查记忆库目录的写权限，或把 MEMORYCORE_DIR 指到可写的位置。')
        }

        // 顺手报一下注入段有多长：超了 400 字上限时注入会被砍，
        // 与其让人纳闷"为什么注入的卡少了一行"，不如写完就说。
        const n = [...md].length
        const over = n > cfg.task.maxChars ? `　⚠️ 正文 ${n} 字，超过注入上限 ${cfg.task.maxChars} 字 —— 注入时会从最后一行往前砍` : ''
        return envelope(tool, true, `任务卡已更新（${join(root, 'work', 'current-task.md')}）\n\n${md.trimEnd()}${over}`)
      },
    },

    // ---------------------------------------------------------------
    {
      name: 'memorycore_status',
      description:
        '看一眼记忆库的体检结果：条数（活/死）、各类别分布、体积、索引是否自洽、注入日志量、任务卡状态、库路径。' +
        '**memorycore_recall 说"没找到"、或者任何工具报错之后先调它** —— ' +
        '它能分清"库里真的没有"和"库/索引坏了所以搜不出来"，这两种情况下一步该做的事完全相反。' +
        '也是唯一会明确告诉你配置错在哪儿的工具（其余工具为了不挡住聊天，配置坏了会静默用默认值）。' +
        MEMORYCORE_USAGE_HINT,
      parameters: {},
      presentCall: () => ({ card: 'generic', kind: 'read', title: '记忆库状态' }),
      execute() {
        const tool = 'memorycore_status'
        const root = memoryRoot()
        const lines = [`库：${root}`, `插件：dsh-memorycore ${version}`, `注入：${injectionEnabled() ? '开' : '关（MEMORYCORE_INJECT）'}`]

        if (!existsSync(root)) {
          lines.push('状态：库目录不存在（还没建库）')
          return envelope(
            tool,
            false,
            lines.join('\n') +
              `\n\n下一步：node "${join(PKG_ROOT, 'bin', 'mem.mjs')}" init --dir "${root}"` +
              '\n或者 node bin/mem.mjs onboard --src ~/.dsh/sessions 从已有会话建库。',
          )
        }

        const { cfg, error: cfgErr } = readConfig(root)
        if (cfgErr) {
          lines.push(`⚠ config.json 解析失败：${cfgErr}`)
          lines.push('  → 现在用的是默认配置。修法：把 config.json 改回合法 JSON，或删掉它重跑 mem config 生成一份。')
        }

        const lib = readLibrary(root)
        if (lib.error) {
          lines.push(`✗ 库读不出来：${lib.error}`)
          return envelope(tool, false, lines.join('\n') + '\n\n下一步：跑 mem doctor 看是哪一层坏了；节点文件只追加，坏行不会自己好。')
        }

        const live = lib.live.length
        const dead = lib.items.length - live
        lines.push(`节点：活 ${live} / 死 ${dead} / 共 ${lib.items.length}${lib.bad.length ? `（另有 ${lib.bad.length} 行坏数据被跳过）` : ''}`)

        const byKind = {}
        for (const it of lib.live) byKind[it.kind] = (byKind[it.kind] ?? 0) + 1
        const kindRow = ['work', 'life', 'style', 'skill'].filter((k) => byKind[k]).map((k) => `${KIND_LABEL[k]} ${byKind[k]}`)
        if (kindRow.length) lines.push(`  ${kindRow.join('　')}`)

        const sizeOf = (rel) => {
          try {
            return statSync(join(root, rel)).size
          } catch {
            return 0
          }
        }
        let logCount = 0
        let logLines = 0
        try {
          const logsDir = join(root, 'logs')
          const files = existsSync(logsDir) ? readdirSync(logsDir).filter((f) => /^inject-\d{6}\.jsonl$/.test(f)) : []
          logCount = files.length
          for (const f of files) {
            try {
              logLines += readFileSync(join(logsDir, f), 'utf8').split('\n').filter(Boolean).length
            } catch {
              /* 单个文件读不了不影响别的 */
            }
          }
        } catch {
          /* 日志目录整个读不了就算了 —— 它只是旁路观测 */
        }
        lines.push(
          `体积：nodes ${kb(sizeOf('nodes/nodes.jsonl'))}｜墓碑 ${kb(sizeOf('nodes/tombstones.jsonl'))}｜` +
            `注入日志 ${logCount} 个文件 ${logLines} 行`,
        )

        // 索引体检：这才是这个工具最该回答的问题 —— "搜不出来"到底是没数据还是索引坏了
        if (lib.items.length) {
          const { index, error: idxErr } = loadIndexSafely(root, cfg, lib.items)
          if (!index) {
            lines.push(`✗ 索引状态：建不出来（${idxErr}）`)
            lines.push(`  → 下一步：node "${join(PKG_ROOT, 'bin', 'mem.mjs')}" reindex --dir "${root}"`)
          } else {
            const problems = verifyIndex(index)
            const snap = existsSync(join(root, 'index', 'lexicon.json'))
            lines.push(
              problems.length
                ? `✗ 索引状态：${problems.length} 处不自洽（${problems.slice(0, 3).join('；')}${problems.length > 3 ? '…' : ''}）`
                : `✓ 索引状态：自洽（${index.N} 篇，快照${snap ? '已落盘' : '未落盘，下次会重建'}）`,
            )
            if (problems.length) lines.push(`  → 下一步：node "${join(PKG_ROOT, 'bin', 'mem.mjs')}" reindex --dir "${root}"`)
          }
        } else {
          lines.push('索引状态：库里 0 条，没什么可建的')
        }

        const card = readTaskCard(root)
        if (!card) {
          lines.push('任务卡：没有（多步任务会失忆，用 memorycore_task_set 建一张）')
        } else {
          const stale = taskStale(card.mtimeMs, Date.now(), cfg.task.staleHours)
          lines.push(`任务卡：${ago(card.mtimeMs)}更新${stale ? '　⚠ 可能过期' : ''}`)
        }

        if (lib.bad.length) {
          lines.push('')
          lines.push(`⚠ 有 ${lib.bad.length} 行坏数据被跳过（节点文件只追加，坏行不会自己好）。`)
          const first = lib.bad[0]
          if (first) lines.push(`  第一处：${first.file ?? '?'} 第 ${first.no} 行 —— ${first.error}`)
        }

        return envelope(tool, true, lines.join('\n'))
      },
    },
  ]
}

/** 任务卡里的「更新」时间用带偏移的本地 ISO —— 与库里其它时间戳同一个口径。 */
function localIsoNow(d = new Date()) {
  const pad = (n) => String(Math.abs(Math.trunc(n))).padStart(2, '0')
  const offMin = -d.getTimezoneOffset()
  const sign = offMin >= 0 ? '+' : '-'
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(offMin / 60)}:${pad(offMin % 60)}`
  )
}

// ══════════════════════════════════════════════════════════════
// 七、自动注入
// ══════════════════════════════════════════════════════════════

/**
 * 宿主自己塞进会话的 `user/message` —— 它们**长得和用户说话一模一样**，
 * 只有 `data.source.kind` 说得清是谁写的。
 *
 * 为什么这层判断必须先于一切文本处理：
 *   实测当前会话（`session.v4.jsonl.zstd`）5 条 user/message 里只有 1 条是真人说的，
 *   其余 4 条是 `runtime-context` / `skill-catalog` / `time-context` / `tool-jobs`。
 *   它们**没有任何 `【…】` 前缀**（开头就是 `Current runtime context.` 或 `<system-reminder>`），
 *   所以纯文本判据永远认不出来；而它们每一轮都在、内容几乎不变 ——
 *   拿它当查询，就是"每轮同一批召回"的另一半成因。
 *   `source.kind` 是宿主给的**结构证据**，比猜文本形状可靠一个数量级。
 *
 * 认不出的 kind 一律**当真人**（宁可多检索一次，不可静默失忆）。
 */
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
 * 每条 user/message 的正文，**新的在前**，已剔掉宿主 source.kind 那几类。
 *
 * @returns {string[]}
 */
function userTexts(session) {
  const out = []
  try {
    if (!session || typeof session.snapshotEvents !== 'function') return out
    const events = session.snapshotEvents() || []
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      if (!e || e.type !== 'user/message') continue
      // user/message 的 data 直接就是 message 本身（见 dsh-session 的 deriveEventMessage）
      const d = e.data ?? e.payload ?? {}
      if (isHostSourced(d)) continue
      const txt = textOfMessage(d)
      if (txt) out.push(txt)
    }
  } catch {
    /* 会话读不出来 = 这轮不注入，绝不因此让请求失败 */
  }
  return out
}

/**
 * 从会话里取"这一轮用户真说的那句话"（**原文，未剥注入**）。
 *
 * 为什么不能用 `agent/inbox/inserted` 事件攒一个 lastText：
 *   那个事件**不是每轮都来**（同行实测 76 次注入只收到 24 次）。一旦它不来，
 *   query 就永远停在上一次那句，于是每一轮都拿同一句去检索、召回同一条 —— 而且看不出来。
 *   会话日志里最后一条 user/message 一定是这一轮的输入，它才是可靠来源。
 *
 * ⚠ 它只回答"最后一条**真人**消息的原文是什么"，**不保证里面只有用户说的话** ——
 *   桥接会把【永久档】【想起】【开工包】全拼进同一条消息。要能拿去检索，必须再走
 *   stripHostContext；两条路径（取哪条 / 剥多干净）分开，是因为它们的判据来源不同：
 *   前者靠 `source.kind`（结构），后者靠文本形状。
 *
 * @returns {string} 取到就返回原文，取不到返回 ''（调用方据此决定不注入）
 */
function lastUserText(session) {
  const texts = userTexts(session)
  return texts.length ? texts[0] : ''
}

/** 从一条 message 里把文字块拼出来。数组/字符串/嵌套三种形状都认。 */
/**
 * 从一条 message 里把文字块拼出来。数组/字符串/嵌套三种形状都认。
 *
 * ⚠ 上限 20000 而不是 4000 —— 这是缺陷一的**第二个真因**，比"没剥前缀"更隐蔽。
 *
 *   桥接把【永久档】【想起】拼在**用户原话前面**，而【管理员】+正文在**最末尾**。
 *   原来这里 `slice(0, 4000)`：一条 7366 字的 prompt，第 4000 字**还没走到**
 *   第 189 行的【永久档】，用户的真话更是整个落在截断之外。
 *   于是"取到的文本"永远是前面那截角色卡/永久档 —— 不管后面的剥离逻辑写得多对，
 *   真话根本不在手里。表现却和"前缀没剥"一模一样：日志里的 q 就是那段永久档。
 *
 *   这正是它难查的地方：**两个完全不同的因，产出一模一样的果**。
 *   只改剥离逻辑，日志里 q 会变成另一段注入文本（如【长期记忆索引】的正文），
 *   看起来"修了但没修好"，很容易误判成剥离规则不够狠。
 *
 *   实测 2258 条带【管理员】的桥接消息：1.7%（38 条）超过 4000 字，
 *   而这 38 条的【管理员】**全部**在 4000 之后 —— 这 38 轮的用户真话 100% 丢失。
 *   最长一条 12188 字，所以 20000 覆盖实测全集；超出这个长度仍截断，
 *   但那种长度已经不是一个 IM 单条消息的范畴了。
 */
function textOfMessage(p) {
  const CAP = 20000
  if (!p) return ''
  if (typeof p === 'string') return p.slice(0, CAP)
  if (typeof p.text === 'string') return p.text.slice(0, CAP)
  if (typeof p.content === 'string') return p.content.slice(0, CAP)
  if (Array.isArray(p.content)) {
    const parts = []
    for (const b of p.content) {
      if (typeof b === 'string') parts.push(b)
      else if (b && typeof b.text === 'string') parts.push(b.text)
    }
    if (parts.length) return parts.join(' ').slice(0, CAP)
  }
  return ''
}

/**
 * 桥接/宿主往**同一条**用户消息里拼的那些块的首行标记。
 *
 * 为什么要逐个列出来，而不是"凡是【…】都算"：
 *   实测 2603 条桥接 prompt 里，行首【…】不止注入块，还有模型自己写的标题
 *   （【结论】【做了什么】【卡点2｜代码正被并发改动】…）。一律当注入剥掉，
 *   会把用户真正的提问也剥没。所以只认**已知的注入块名**。
 *
 * 名单来源不是猜的：`grep` 遍 48 个真实会话的 user/message 行首、按出现次数排序，
 * 取前 40 个里凡是"桥接/插件/宿主产出的"那些（见报告第四节）。
 * 出现次数：当前时间 2599 / 角色 2255 / 管理员 2253 / 永久档 2175 / 表情 1438 /
 * 想起·工作 996 / 想起·日常 755 / 想起 315 / 提醒 270 / 当前任务 76 /
 * 图片/表情 57 / 对话要求 44 / 开工包 5 / 那时候 6 / 补投 2 …
 */
const INJECT_BLOCK_NAMES = [
  '永久档',
  '永久档·每轮都在',
  '角色',
  '当前角色',
  '想起',
  '想起·工作',
  '想起·日常',
  '当前任务',
  '对话要求',
  '开工包',
  '那时候',
  '补投',
  '当前时间',
  '表情',
  '可用表情包',
  '管理员',
  '群规',
  '长期记忆索引',
  '你的身份',
  '你记得的事',
  '本次消息快照',
  '当前唤醒',
  '引导唤醒',
  '唤醒',
  '提醒',
  '拦截',
  '图片/表情',
  '反AI味',
  '积极性',
  '首回复节奏',
  '此刻状态',
  '参与度参考',
  '沉睡前强制等待',
  '说话方式',
  '行动前',
  '引用：只在必要时用',
  '私聊上下文',
  '回复检查',
  '插话',
  '会话令牌',
  '首轮·memorycore',
]

/** `【永久档】` / `【想起·工作】` / `【插话·测试】` —— 认块名，不认"任何【…】"。 */
function injectHeaderName(line) {
  const m = /^【([^】]{1,24})】/.exec(line)
  if (!m) return null
  const name = m[1].trim()
  for (const n of INJECT_BLOCK_NAMES) {
    if (name === n || name.startsWith(`${n}·`)) return name
  }
  return null
}

/**
 * 把桥接/宿主拼进消息里的那些块剥掉，只留用户自己说的话。
 *
 * 为什么必须剥：这些内容会被当成"用户这一轮说的话"喂进检索，
 * 于是每轮的 query 都长得一模一样（都是那段永久档），召回结果也永远是那几条。
 *
 * ── 为什么这个 bug 极难查（这部分是给人看的）──
 *
 *   ① 注入块**不是都在开头**。桥接的【永久档】排在角色卡后面：实测那条 210 行的
 *      prompt 里它在第 189 行，后面紧跟【想起·工作】【想起·日常】。
 *      "从顶部往下剥、剥到第一行不像注入的就停"这种写法**根本剥不到它**——
 *      第 0 行【当前时间】剥掉后第 2 行是 `# 角色卡：…`，看着像正文，于是停手，
 *      整段角色卡 + 永久档 + 想起全都进了 query。
 *
 *   ② 日志**只截 80 字**，两个真因截出来的开头几乎一模一样。实测：
 *      真因①（剥漏）和真因②（4000 字截断）产出的 q 都是 `> 只放**最重的那几条**…`，
 *      因为那 80 字里正好落着【长期记忆索引】的引用块和【永久档】的引用块 ——
 *      两段不同的内容、同一副开头。所以"看 q 开头是什么"完全无法指认坏在哪一层，
 *      只能拿真实 prompt 跑一遍才能分开。查这个 bug 花了比写修法更久，就坏在这。
 *
 *   ③ 真话和注入块**同排不同段**，没有分隔符。桥接把【管理员】直接接在正文前面
 *      （`'【管理员】' + textContent`，无换行），所以"按行切块"会把用户的字和
 *      标记一起切掉或一起留下。这条只有读桥接源码（bridge.js 的 promptText 拼接）
 *      才知道，光看数据会以为【管理员】是独立一行。
 *
 * 剥法（按可靠度排序）：
 *   ① 宿主直投的消息（`source.kind`）在 userTexts 那层就挡掉了 —— 到这里只剩桥接拼的
 *   ② 有【管理员】→ 从该标记到文末**整段**就是用户正文（结构证据，最准）
 *   ③ 没有的话：取最后一个注入块**之后**的那一段，再剔掉块体（`- ` 列表 / `#` 标题 /
 *      `> ` 引用），剩下非块体的尾部就是用户的话（群聊是 `昵称：正文`）
 *   ④ 宿主元信息那几行（Current runtime context / <system-reminder> …）
 */
function stripHostContext(raw) {
  const text = String(raw ?? '').replace(/\r\n?/g, '\n')

  // ② 【管理员】是最强的锚：桥接把它和正文拼在**同一条**、而且它恒在正文之前。
  //    找到它 = 正文起点。后面可能再跟一条【图片/表情】提示（mediaHintFor），也剔掉。
  //
  //    ⚠ 2026-11-30：这一支**也要过 dropPinnedDocLines**。
  //    原因不是"用户的话里可能真引用永久档"（那是他的自由），而是这条链路上永久档
  //    还在【管理员】**之后**出现过一次：桥接的 `pinnedMemoryBlock()` 拼在 promptText
  //    最前面，但 13315 行那份 base 里也有一份 pinnedLine —— 两种拼法都可能把文档
  //    留在正文后面。锚点只保证"从哪儿开始是正文"，不保证"正文里没有文档"。
  const adminAt = text.lastIndexOf('【管理员】')
  if (adminAt >= 0) {
    let body = text.slice(adminAt + '【管理员】'.length)
    body = body.replace(/\n?【图片\/表情】[\s\S]*$/, '')
    const out = squash(dropPinnedDocLines(body.split('\n')).join('\n'))
    if (out) return out
  }

  // ③ 逐行剥：从最后一个注入块往后，块体（列表/标题/引用）丢掉，剩下的尾部留下。
  const lines = text.split('\n')
  let lastHeader = -1
  for (let i = 0; i < lines.length; i++) {
    if (injectHeaderName(lines[i].trim())) lastHeader = i
  }
  const keep = []
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim()
    if (i <= lastHeader) continue // 第一个注入块之前的角色卡等，也在块区里
    if (injectHeaderName(t)) continue
    if (isBlockBody(t)) continue // ④ 引用块与块体
    if (HOST_META_RE.test(t)) continue
    keep.push(lines[i])
  }
  // ⑤ 还剩下的逐字出自永久档 → 那是文档，不是他的话（见 dropPinnedDocLines 的长注释）。
  const out = squash(dropPinnedDocLines(keep).join('\n'))
  return out
}

/** 块体行：引用(`> `)、列表(`- ` `* ` `· `)、标题(`#`)。这些是注入块的内容，不是用户的话。 */
function isBlockBody(t) {
  if (!t) return true
  if (/^>/.test(t)) return true
  if (/^[-*·]\s/.test(t)) return true
  if (/^#{1,6}\s/.test(t)) return true
  // 2026-11-30 补：反引号开头的行也是块体。
  //
  // 为什么 —— 修 99m 缺陷一时量出来的**唯一残留**：`00-永久.md` 最后一行「索引」是
  //   `` `MEMORY.md` → `memory/`：说话格式[40]、… ``
  // 既不是引用、不是列表、也不是标题，于是整段永久档剥完之后**正好剩这一行**，
  // 它成为 query 的全部内容，每轮都拿它去检索。
  //
  // 用户自己说话几乎不会以反引号开头（那是 Markdown 代码/行内代码的写法，是「文档」的形态）；
  // 而这一步只处理**注入块剥完之后**的残余，真话前面已经有【管理员】那条更强的锚兜住了。
  if (/^`/.test(t)) return true
  return false
}

/** 宿主元信息那几行 */
const HOST_META_RE = /^(Current runtime context|Current DSH|Current working directory|Current DeepSeek Harness|Browser time zone|Time sampled|Elapsed since|Approval (policy|prompts)|<system-reminder>|<\/system-reminder>|<available_skills>|<\/available_skills>|A skill is a reusable|If the user names a skill|A user may also invoke)/i

/** 压空白，留一行。 */
function squash(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 剪掉「永久档」的正文 —— 修 99m 缺陷一的第二层（2026-11-30）。
 *
 * ── 为什么还需要第二层 ──
 *
 *   第一层（INJECT_BLOCK_NAMES + isBlockBody）是**按形状**剥：认块名、丢块体
 *   （引用/列表/标题/反引号）。修完之后实测永久档只剩**一行**漏进 query —— 它的「索引」行：
 *
 *     `MEMORY.md` → `memory/`：说话格式[40]、机器线路[10]（链在 sub/10f）…
 *
 *   这一行不带任何块名，形状判据认不出它。而**它足够长**（60+ 字），于是 `buildQuery`
 *   不会判"剥空了"，每轮都拿这段索引去检索，召回的还是同一批 ——
 *   症状和原来一模一样，只是从 400 字变成 60 字。
 *
 * ── 为什么按"内容"判而不是继续加形状规则 ──
 *
 *   形状规则是**开集**：堵掉反引号，下一版永久档可能用表格、用括号、用纯段落。
 *   而永久档是**一份已知的文件**（壳那边叫 `00-永久.md`），正文可读 ——
 *   直接拿「这一行是不是在永久档里逐字出现过」判，就跟它换什么写法无关了。
 *
 * ── 为什么用"整行逐字命中"而不是相似度 ──
 *
 *   相似度会误伤：用户说的话可能跟永久档里某句**语义相近**（他就爱重复叮嘱同一件事），
 *   那种必须留下；只有**逐字相同**才是"这段文字是从文件里搬来的"。
 *   代价是永久档改一个字这层就失效 —— 所以第一层形状判据必须同时在，两层互为兜底。
 *
 * @param {string[]} lines 已经过形状过滤、准备当成"用户的话"留下的行
 * @returns {string[]} 剔掉"逐字出自永久档"的行之后的结果
 */
function dropPinnedDocLines(lines) {
  if (!lines.length) return lines
  const doc = pinnedDocLines()
  if (!doc.size) return lines
  return lines.filter((l) => {
    const t = squash(l)
    // 太短的行不判：「好」「在吗」恰好与永久档某行相同的误杀代价太大，
    // 而短行本身也当不成 query（buildQuery 那边有 QUERY_MIN_CHARS 兜底）。
    if ([...t].length < 12) return true
    return !doc.has(t)
  })
}

/**
 * 永久档的正文行集合（`squash` 之后），**按 mtime 缓存**。
 *
 * 路径从哪来：跟桥接的 `pinnedMemoryBlock()` 读的是同一份文件。这里不 import 桥接
 * （两个包互不依赖，插件要能单独装），而是按桥接那套约定找：
 *   ① `MEMORYCORE_PINNED_FILE` 环境变量（显式指定，换壳时用）
 *   ② `<库根>/../../qq-bridge/state/agents/memory/00-永久.md`（本机的实际布局）
 *   ③ 库根下的 `00-永久.md`（把库和分册放一起的人）
 *
 * 找不到就返回空集 —— 这层静默不生效，第一层照常工作。
 * **不打印、不抛**：读不到永久档不是错误，是"这台机器上没有那个壳"。
 */
let pinnedDocCache = { mtimeMs: 0, path: '', lines: new Set() }
function pinnedDocLines() {
  const root = memoryRoot()
  // 2026-12-01：候选表与"读正文"搬到 pinned.js（常驻注入那一层要用同一份），
  // 这里只留"把正文切成行集合"这一件事 —— 两处各写一份候选表，迟早会漂移成
  // "剥 query 读到了永久档、常驻注入读不到"这种只在一边生效的怪现象。
  const hit = findPinnedFile(root)
  if (!hit) {
    // ⚠ 找不到时必须**把缓存清掉**：否则上一次读到的集合会一直生效，
    // 「永久档被删了」这条路径就永远测不出来（缓存里还留着那份文档）。
    pinnedDocCache = { mtimeMs: 0, path: '', lines: new Set() }
    return new Set()
  }
  // 缓存键要**带上路径**：只看 mtime 的话，换了 MEMORYCORE_PINNED_FILE 指到另一份文件、
  // 而两份恰好同 mtime 时会命中旧缓存（测试里就是这个坑 —— 前者写作「缓存键必须含路径」）。
  if (pinnedDocCache.path === hit.path && pinnedDocCache.mtimeMs === hit.mtimeMs) return pinnedDocCache.lines
  try {
    const raw = readFileSync(hit.path, 'utf8').replace(/\r\n?/g, '\n')
    const lines = new Set(raw.split('\n').map((l) => squash(l)).filter((l) => [...l].length >= 12))
    pinnedDocCache = { mtimeMs: hit.mtimeMs, path: hit.path, lines }
    return lines
  } catch {
    pinnedDocCache = { mtimeMs: 0, path: '', lines: new Set() }
    return new Set()
  }
}

// ══════════════════════════════════════════════════════════════
// 缺陷二：桥接与插件双挂（2026-11-29）
// ══════════════════════════════════════════════════════════════

/**
 * 这一轮桥接是否**已经注入过记忆块**。
 *
 * ── 为什么这条判据成立（关键，别看漏）──
 *
 *   两个注入源写的是**两个不同的地方**：
 *     · 桥接 → 把块拼进**用户消息正文**（bridge.js `promptText = …+ recallBlock + …`）
 *     · 插件 → 写进 **systemPrompt.context**（本文件 `ctx.systemPrompt.context({…})`）
 *   所以：**用户消息里出现桥接的块，只可能来自桥接。** 插件永远不会在自己的判据里
 *   污染自己 —— 这一条把"怎么分辨这块是谁写的"整个问题消掉了。
 *
 * ── 为什么用"读证据"而不是文件锁 / 让桥接改环境变量 ──
 *
 *   ① 文件锁（谁先写标记，另一个跳过）有跨进程竞态：读-判-写之间有 IO 间隔，
 *      两侧同时进来就都能读到旧值，锁等于没锁；还多一份会过期、会残留的状态。
 *
 *   ② 桥接加 `MEMORYCORE_INJECT` 让路 —— **在这台机器上根本传不到插件**：
 *      桥接不 spawn DSH（本会话实测：DSH 由桌面快捷方式启动，profile `tobs-merged`），
 *      两者环境变量互不相干。那个开关只能逼人去手动改一处配置，
 *      而"配错了没有任何报错"正是这次双挂的成因，不能再加一处。
 *
 *   ③ 读证据（本方案）：桥接的块必然带【想起…】（src/inject.mjs 的 renderBlock
 *      恒定产出），而它就拼在这一轮的 user 消息里。不需要两边事先约定，
 *      不需要任何人先动手，也没有任何要维护的状态。
 *
 * ── 为什么不会"两边都让路，谁都不注入" ──
 *
 *   **只有插件会让路，桥接一次都不让。** 让路条件是"我看见了桥接的块"——
 *   这个条件不可能凭空成立（没注入就没有块）。所以必然：
 *     · 桥接在（QQ 那路）→ 有块 → 插件让，桥接那份生效
 *     · 桥接不在（本地窗口/桥接关了）→ 无块 → 插件照常注入
 *   两条互斥且覆盖全部情况，不存在两边都空的那一格。
 *
 * ── 为什么要锚"行首 + 】后面紧跟正文"（踩过的坑）──
 *
 *   第一版判据是"出现过【想起】就算桥接"，实测**误判了**：
 *   任务书里有一行 ``- `【永久档】`、`【角色】`、`【想起】`…``，
 *   用户把标记当例子列在反引号里，插件就以为桥接注过了，整轮让路 ——
 *   而且**不会报错**，只会表现成"这一轮它没想起来"。和这个 bug 一贯的毛病一样。
 *
 *   真块有两个可证明的形状特征（都来自桥接源码，不是猜的）：
 *     a) **在行首**：`【开工包】…`（拼接处必是新段开头，见 bridge.js promptText 拼接）；
 *     b) **】后面紧跟正文**：`【开工包】下面…`、`【想起·工作】`（该行就是标记本身，
 *        正文在下一行）—— 但**不是**行尾收束成"被列举"的样子。
 *
 *   所以判据 = 行首 + `】` 后不是反引号/逗号句号这类收尾。
 *   不用把用户可能粘贴的格式列全，只认注入器产出的形状。
 *
 * @returns {string} 让路理由（写进日志）；不该让路返回 ''
 */
function bridgeBlockPresent(session) {
  const texts = userTexts(session)
  if (!texts.length) return ''
  const cur = String(texts[0] ?? '')
  // 行首 + 】后不能是「反引号」「中文并列标点」、也不能是一个"整行就到此为止+后面紧跟另一处列举"。
  // 注意：】 后跟换行是**合法**的（`【想起·工作】\n- …`），所以不排除 \n。
  const R = (name) => new RegExp(`^${name}(?![，、。；])`, 'm')
  if (R('【想起(?:·[^】\\n]*)?】').test(cur)) return 'bridge-recall'
  if (R('【开工包】').test(cur)) return 'bridge-opening'
  if (R('【那时候】').test(cur)) return 'bridge-narrative'
  return ''
}

/**
 * 这一轮桥接是否**已经注过任务卡**（2026-12-01 加，修"重启后两份【当前任务】"）。
 *
 * ── 为什么单开一条判据，不并进 bridgeBlockPresent ──
 *
 *   两块东西**可以有其一没有其二**，共用一个判据必然在某一格上判错：
 *     · 桥接的取用闸说"这轮不用记忆" → recall() 在 readTaskBlock 之前就返回空串
 *       （memory-recall.mjs:238-244）→ **记忆和任务卡一起没有**
 *     · 召回到了东西、任务卡文件却读不到 → 记忆有、卡没有
 *   所以"看见【想起】"推不出"卡已经给过"，"没看见【想起】"也推不出"卡没给过"。
 *   而判错的表现都是"安静地少一段"或"安静地多一段" —— 这个项目最难查的一类。
 *
 * ── 判据的形状（与 bridgeBlockPresent 同一套口径）──
 *
 *   行首 + 】后面不是列举收尾标点。真块的形状来自 task.mjs：
 *     【当前任务】 后面直接换行接 `- 目标：…`
 *     （过期时它前面还会多一行 [可能过期，最后更新 MM-DD]，不影响行首判定）
 *   桥接的两种拼法**都在行首**：
 *     ① 接在【永久档】之后（bridge.js:987 的块尾是空行）
 *     ② 包在首轮的【首轮·memorycore】块里（opening.mjs:528 用的是同一个 taskForInject）
 *
 * ── 必须排除"插件自己注过的那一份"（不写这条就会永久关掉自己）──
 *
 *   插件自己的卡也是 taskForInject 渲染的，**逐字一样**。把它认成桥接的，本地窗口
 *   从第二轮起就永远让路 —— 正好是"任务卡彻底消失"这个最坏结果。
 *   两道防线：
 *     ① 结构：宿主把 systemPrompt.context 投影成 source.kind='runtime-context'
 *        的 user 消息，userTexts() 已经在那一层剔掉了（见 isHostSourced）
 *     ② 文本：那一层"认不出的 kind 一律当真人"是故意的，所以这里再按形状兜一层 ——
 *        宿主投影的块以 <system-reminder 或 Current runtime context 开头，不算证据。
 *
 * @returns {string} 让路理由（写进日志）；不该让路返回 ''
 */
function bridgeTaskCardPresent(session) {
  const texts = userTexts(session)
  if (!texts.length) return ''
  const cur = String(texts[0] ?? '')
  if (!cur) return ''
  const head = cur.trimStart()
  if (head.startsWith('<system-reminder') || head.startsWith('Current runtime context')) return ''
  if (/^【当前任务】(?![，、。；`])/m.test(cur)) return 'bridge-taskcard'
  return ''
}

/**
 * 这一轮插件该不该注入记忆。
 *
 * 返回 `{ ok: true, why }` 或 `{ ok: false, why }`。
 *
 * ── 2026-11-30 改：显式 owner 开关（修 99m 缺陷二）──
 *
 * 11-29 那版的判据是「读证据让路」（bridgeBlockPresent，见下面那几个正则的注释）：
 * 看见用户消息里有桥接的块就跳过。它有效，但**只是启发式** —— 认错了就静默双注、
 * 或静默两边都不注。所以补一层**配置闸**：`memory.injectOwner`
 * （定义在 src/config.mjs 的 DEFAULT_MEMORY，四档 auto/plugin/bridge/both）。
 *
 * 四档：
 *   'auto'    → 纯证据判定（**默认**，= 加这个键之前的行为，逐字节一致）
 *   'bridge'  → 整轮不注入。**不是注空块，是压根不走这条路径**
 *   'plugin'  → 注入，但仍看证据（看见了桥接的块就让路）
 *   'both'    → 注入，且**不看证据**（对比测试专用档，要的就是两份都出现）
 *
 * ── 为什么 'plugin' 下还要看证据 ──
 *
 *   'plugin' 是"我该注"的承诺，而两侧读的是**两个不同的配置文件**
 *   （qq-bridge/config.json 与 memorycore/memory/config.json），迁移期必然一先一后改。
 *   那个窗口里证据是唯一能拦住双注的东西；代价最多是少注一轮。
 *
 * ── 为什么默认是 'auto' 而不是 99m 建议的 'bridge' ──
 *
 *   照 99m 的建议把默认写死 'bridge'，会**静默**打坏另一条路径：这台机器的会话入口
 *   有两个 —— QQ 桥接（桥接在注，插件该让）与本地 DSH 窗口（桥接根本不参与，
 *   全靠插件注）。一个全局开关表达不了"同一个进程里按会话分流"，写死 'bridge' 的
 *   结果就是本地窗口从此一个字记忆都没有，还不报错。详见 config.mjs 的 DEFAULT_MEMORY。
 */
function injectionAllowed(session) {
  // ── T2（会话级「注入」开关）——**这是第一道闸，排在最前面** ──
  //
  // 主人 12-01 的原话：那个开关管的是「memorycore 能不能在**这个**会话里自动注入回忆」。
  // 所以它必须比后面所有闸都先判：cleanGate（MEMORYCORE_INJECT）→ ownerGate（injectOwner）
  // → evidenceGate（bridgeBlockPresent）。理由不是"哪个更正确"，而是**语义归属**：
  //   后面那三闸回答的是"这一轮该不该注、谁该注"，
  //   这一闸回答的是"这个会话根本参不参与" —— 前者的答案对一个明确关掉的会话没有意义，
  //   而且下面每一闸都可能返回 ok:true，那时候 T2 就漏了。
  //
  // 认不出会话 id（sid 为空）时**不关**：一次 id 取失败不该悄悄停掉整个会话的记忆。
  // 这也保证了 selftest 里那些不传 session 的调用逐字不变。
  //
  // 2026-12-01 晚：这一段抽成 `sessionInjectAllowed()`，因为**常驻层（永久档）也要走同一闸** ——
  // 两处各写一份的话，"关掉会话照样注入永久档"就是迟早的事（永久档那块原本不过任何闸）。
  const t2 = sessionInjectAllowed(session)
  if (!t2.ok) return t2

  if (!injectionEnabled()) return { ok: false, why: 'MEMORYCORE_INJECT' }

  // 配置闸：读得到就按它办；读不到（库还没建 / 配置坏了）→ 走证据判定。
  let owner = ''
  try {
    const { cfg } = readConfig(memoryRoot())
    owner = String(cfg?.memory?.injectOwner ?? '')
  } catch {
    owner = ''
  }
  if (owner === 'bridge') return { ok: false, why: 'owner-bridge' }
  if (owner === 'both') return { ok: true, why: 'owner-both' }

  const ev = bridgeBlockPresent(session)
  if (ev) return { ok: false, why: ev }
  return { ok: true, why: owner === 'plugin' ? 'owner-plugin' : 'plugin-only' }
}

/**
 * T2（会话级「注入」开关）本身。
 *
 * 为什么单独抽出来（2026-12-01 晚）：注入有**两块**，记忆/任务卡走 `injectionAllowed()`
 * 那一串闸，常驻层（永久档）走 `residentBlock()` 这一条直路 —— 而后者**没有** recall gate。
 * 如果 T2 只在 `injectionAllowed()` 里判，关掉会话之后永久档会照旧每轮进来，
 * 现象是"开关关了但称呼还在"，而且没有任何报错（正是这个项目最怕的那种坏）。
 *
 * 认不出会话 id（sid 为空）时**不关**：一次 id 取失败不该悄悄停掉整个会话的记忆。
 * @param {any} session
 * @returns {{ok: boolean, why: string}}
 */
function sessionInjectAllowed(session) {
  const sid = sessionIdOf(session)
  if (sid && !injectAllowed(memoryRoot(), sid)) return { ok: false, why: 'session-inject-off' }
  return { ok: true, why: 'session-inject-on' }
}

/**
 * 常驻层（永久档）—— 这一轮该不该出块。
 *
 * 与 `injectionAllowed()` 的差别只有一条：**不看 recall gate、不看 bridgeBlockPresent**。
 * 理由见 plugin/lib/pinned.js 的文件头：这一层回答的是"我是谁、认谁、不能做什么"，
 * 它对每一轮都成立，包括闲聊。
 *
 * 但它**必须**受 T2 与 owner 闸管：
 *   · T2 关掉 → 整块不出（同 `injectionAllowed` 的第一道闸）
 *   · `memory.injectOwner === 'bridge'` → 整块不出（桥接那边在注，整块归它）
 *   · `memory.pinned === false` → 整块不出（配置闸，与桥接的 `config.memory.pinned` 同名同义）
 *
 * @param {string} root
 * @param {any} session
 * @param {{cfg?: object, memText?: string, turnMode?: 'work'|'chat'}} [opts]
 * @returns {{text: string, chars: number, truncated: boolean, dropped: number, why: string, sourcePath: string}}
 */
function residentBlock(root, session, opts = {}) {
  const empty = { text: '', chars: 0, truncated: false, dropped: 0, why: '', sourcePath: '' }
  let cfg = opts.cfg
  if (!cfg) {
    try {
      cfg = readConfig(root).cfg
    } catch {
      cfg = null
    }
  }
  const mem = cfg?.memory ?? {}

  const t2 = sessionInjectAllowed(session)
  if (!t2.ok) return { ...empty, why: t2.why }
  if (String(mem.injectOwner ?? '') === 'bridge') return { ...empty, why: 'owner-bridge' }
  if (mem.pinned === false) return { ...empty, why: 'pinned-off' }
  // 迁移期不双注：这一轮桥接的 user 消息里已经有【永久档】→ 让路（只出一份）
  const ev = bridgePinnedPresent(session)
  if (ev) return { ...empty, why: ev }

  const out = buildPinnedBlock(root, {
    maxChars: Number(mem.pinnedMaxChars) > 0 ? Number(mem.pinnedMaxChars) : undefined,
    enabled: true,
    memText: opts.memText,
    // P1-2：chat 态剥掉运维条款与系统术语（人格那几条照旧）。
    // **缺省 'work'** 是有意的：本函数的老调用方（自测、直接调 __test.residentBlock 的代码）
    // 拿到的必须是"永久档原文"那个老行为，否则 290+ 项自测会因为"少了几行"整片翻红。
    turnMode: opts.turnMode ?? 'work',
  })
  if (!out.text) return { ...empty, why: out.sourcePath ? 'pinned-empty' : 'pinned-missing' }
  // 第一次产出时留一行痕（写一次就够，不轮轮写）
  logPinnedOnce(root, out)
  return { ...out, why: 'pinned' }
}

/**
 * 这一轮桥接是否**已经注过永久档**（2026-12-01 加，常驻层去重）。
 *
 * 为什么要单独一条：常驻层（residentBlock）**不看 recall gate**，
 * 而 `bridgeBlockPresent` 认的是【想起】【开工包】【那时候】—— 桥接这轮没召回记忆时
 * 那些块都不出现，可【永久档】照样在（它不经过取用闸，bridge.js 里是每轮无条件拼）。
 * 所以"没看见【想起】"推不出"没看见永久档"。
 *
 * 判据与 bridgeBlockPresent 同一套：**行首 + 】后不是列举标点**。
 * 反引号里列举的那一串 `【永久档】`、`【角色】`… 不在行首，天然不命中。
 *
 * 插件自己注的那一份不会被认成桥接的：宿主把 systemPrompt.context 投影成
 * source.kind='runtime-context' 的 user 消息，`userTexts()` 已经剔掉了（见 isHostSourced）。
 *
 * ⚠ 迁移期的作用：桥接现在（2026-12-01）仍在每轮拼【永久档】，这一条让它和插件不双注。
 *   桥接按目标态撤掉记忆块之后，这个判据自然永远返回 ''，插件那一层接管 ——
 *   两个阶段之间不需要改代码。
 *
 * @returns {string} 让路理由；不该让路返回 ''
 */
function bridgePinnedPresent(session) {
  const texts = userTexts(session)
  if (!texts.length) return ''
  const cur = String(texts[0] ?? '')
  if (!cur) return ''
  return /^【永久档】(?![，、。；`])/m.test(cur) ? 'bridge-pinned' : ''
}

/**
 * 这一轮**任务卡**该不该注入（2026-12-01 加）。
 *
 * 与 injectionAllowed 平行，但管的是另一块：记忆那一半早就走闸了，任务卡一直
 * 是无条件给（只要 owner 不是 'bridge'）。而桥接自己也拼一份任务卡
 * （memory-recall.mjs:283 readTaskBlock），于是磁盘版一旦被加载，QQ 会话里就会有
 * **两份【当前任务】** —— 一份在桥接的 user 消息里，一份在插件的 system-reminder 里。
 * 这是 99m 缺陷二（桥接与插件双挂）的同一个病，上一轮只把记忆那一半接进闸，卡漏在外面。
 *
 * ── 判据为什么不是"这个会话是不是从 QQ 来的" ──
 *
 *   插件这边**拿不到**可靠的来源标记：桥接是 DSH 的外部客户端，走的是同一个
 *   api.sessions.prompt，sid 一样是随机串。按来源猜一定会误伤本地窗口 ——
 *   那里桥接根本不参与，卡必须照给，让掉就是"任务卡彻底消失"。
 *   所以用**证据**：这一轮 user 消息里有没有桥接的【当前任务】。
 *     有 → 卡已经在里面了，让路（结果：正好一份）
 *     没有 → 照给（本地窗口永远没有这个证据，于是永远照给）
 *
 * owner 的语义与记忆那一半一致：
 *   'both' 是对比测试专用档，明说"两份都要"，**不看证据**；
 *   其余档（auto/plugin）一律证据优先 —— 'plugin' 是"我该注"的承诺，
 *   而两侧读的是两份不同配置文件，迁移期必然一先一后改，那段时间只能靠证据兜。
 */
function taskCardAllowed(session, owner = '') {
  // T2 管的是**整块注入**，任务卡也算注入（buildInjection 的注释里已经按这个口径写过：
  // "owner 说谁注，就是整块归谁"）。所以这里和 injectionAllowed 用同一道会话闸。
  // 不然会出现"记忆停了、【当前任务】还在每轮出现"这种半关状态 —— 主人要的是"这个会话别注入"。
  const sid = sessionIdOf(session)
  if (sid && !injectAllowed(memoryRoot(), sid)) return { ok: false, why: 'session-inject-off' }

  if (owner === 'both') return { ok: true, why: 'owner-both' }
  const ev = bridgeTaskCardPresent(session)
  if (ev) return { ok: false, why: ev }
  return { ok: true, why: owner === 'plugin' ? 'owner-plugin' : 'plugin-only' }
}

/**
 * 这一轮的检索线索。
 *
 * 会做四件事，每一件都是为了让 `memorycore` 的 gate（src/gate.mjs）做得对：
 *   ① 只从**真人**发的消息里取（`source.kind` 已在 userTexts 挡掉宿主直投）
 *   ② 剥掉桥接拼进来的注入块（见 stripHostContext）
 *   ③ 剥完太短就**往前找一条真话**（「推」「在吗」单独去搜什么都搜不到）
 *   ④ 截到 400 字 —— 查询越长，BM25 里那些噪声词的 df 权重越会把真词淹掉
 *
 * ⚠ ③ 的兜底**不再拿原句**：从前剥空就退回原文，于是"剥干净了也没用" ——
 *   原文就是那段永久档。现在改为继续往前翻消息；全都剥不出东西就返回 ''
 *   （不检索，比检索错的强：空 query 会让 gate 直接放行、不写召回，
 *   而错误 query 每轮都稳定召回同一批不相干的记忆，还静默地看起来很正常）。
 */
function buildQuery(session) {
  const texts = userTexts(session)
  if (!texts.length) return ''

  let clean = stripHostContext(texts[0])

  // 剥完太短：这一条里用户可能只说了两个字（「在吗」），也可能整条都是注入。
  // 两种情况都往前翻；**当前的这句话永远排在最前**，因为它才是这一轮的意图。
  if ([...clean].length < QUERY_MIN_CHARS) {
    const borrowed = []
    for (const t of texts.slice(1)) {
      const c = stripHostContext(t)
      if ([...c].length < QUERY_MIN_CHARS) continue
      borrowed.push(c.slice(0, 120))
      if (borrowed.length >= 3) break
    }
    if (borrowed.length) clean = `${clean} ${borrowed.join(' ')}`.trim()
  }

  // 全部剥完还是空的：这一轮没有任何"人话"可检索。返回空串 = 不检索。
  if (!clean) return ''
  const cs = [...clean]
  return cs.length > 400 ? cs.slice(0, 400).join('') : clean
}

/** 短于此就认为"这句不足以下判断"，往前借上下文。4 字：`在吗` 两字，`好的吧` 三字。 */
const QUERY_MIN_CHARS = 4

/**
 * 每轮的注入缓存。
 *
 * 为什么必须有（这是实测数字，不是臆想）：同一次模型请求里，`text()` 会被调用 3~4 遍
 * （长思考时更多）。每一遍都重新检索整库 + 写一条注入日志，库大时就是每轮多花几十毫秒、
 * 日志里还会堆一半是重复行。
 * 按 `sid|query` 缓存 1.5 秒：并发进来的那几遍直接复用第一次的结果；
 * query 变了或超过 1.5 秒照常重算 —— 所以不会把上一轮的结果错发给下一轮。
 */
const injectCache = { key: '', at: 0, text: '' }

/**
 * 已经记过的让路理由（`${sid}|${why}`）。只用来防日志刷屏，见 apply() 里那段注释。
 * 进程内、不落盘：插件重启后第一轮会重新记一条，正好是"这次启动的配置是这样"的证据。
 */
const gateLogSeen = new Map()

/**
 * 组装这一轮的注入文本：任务卡在前，记忆在后。
 *
 * 为什么任务卡排前面且**不看 gate**：
 *   任务卡回答的是"我们现在在干什么"，它对**每一轮**都成立 —— 包括闲聊。
 *   而记忆回答的是"这件事以前怎么样"，闲聊轮次翻记忆纯属浪费上下文。
 *   所以：卡常给（成本固定 ≤400 字），记忆按 gate 给（闲聊轮次零开销）。
 */
function buildInjection(root, query, opts = {}) {
  // P0-2：装配耗时。放在**最前面**，包括 owner 闸那条 early return 之前 ——
  // 计时的意义是"这一轮为了拼这块文本花了多久"，闸不通过也是花了时间（读配置）。
  const t0 = Date.now()
  const { cfg } = readConfig(root)

  // ---- P1-1：先判这一轮是干活还是闲聊（放最前，后面两条路都要用）----
  //
  // 为什么用 `query` 而不是 session 里的历史：`query` 就是这一轮那句真话
  // （buildQuery 已经剥掉宿主注入与永久档），"他现在在干什么"只有它能回答。
  // `detectTurnMode` 绝不抛；返回的 why 只进日志/返回值，不参与判分。
  const turn = detectTurnMode(query)

  // ---- 0. owner 闸：'bridge' 时**整轮不产出任何东西**（修 99m 缺陷二）----
  //
  // 为什么把这一句放在最前面而不是放在记忆那一半：
  //   任务卡也是注入。桥接的 recall() 自己会读 work/current-task.md 并拼【当前任务】
  //   （src/memory-recall.mjs 的 readTaskBlock），插件这份是**同一张卡的第二份**。
  //   只让掉记忆、照给任务卡，双注入就只解决了一半 —— 而"同一段字每轮出现两遍"
  //   正是这个 bug 的可见形态。owner 说谁注，就是**整块**归谁。
  //
  // 返回空块（不是不返回）：调用方（systemPrompt.context）按约定空串会被宿主过滤掉，
  // 不会留下一段空白标题。见 apply() 里那段注释。
  let owner = ''
  try {
    owner = String(cfg?.memory?.injectOwner ?? '')
  } catch {
    owner = ''
  }
  if (owner === 'bridge') {
    // turnMode 照样带出去：调用方/日志要能看见"这一轮判成了什么"，
    // 哪怕整块让路（P1-1 的契约里所有返回路径都带 turnMode）。
    return { text: '', picked: [], confidence: 'low', taskBlock: '', memBlock: '', narrativeBlock: '', pinnedBlock: '', exemplarBlock: '', memoryGate: { ok: false, why: 'owner-bridge' }, turnMode: turn.mode, turnWhy: turn.why }
  }

  // ---- 任务卡（默认给；**只有桥接这一轮已经给过时才让路**）----
  //
  // 2026-12-01：这三行原来是**无条件**执行的（只要 owner 不是 'bridge'）。
  // 后果：QQ 会话里桥接注一份【当前任务】、插件再注一份，同一段字每轮出现两遍。
  // 现在走 taskCardAllowed：证据是"这一轮 user 消息里有没有桥接的【当前任务】"。
  // 本地窗口没有这个证据 → 照给；QQ 会话有 → 让路。让路时**不是整块不注**，
  // 记忆那一半照旧按自己的闸判，两块互不牵连（见 taskCardAllowed 的注释）。
  let taskBlock = ''
  const taskGate = taskCardAllowed(opts.session, owner)
  if (taskGate.ok) {
    const card = readTaskCard(root)
    if (card) {
      try {
        taskBlock = taskForInject(card.text, { mtimeMs: card.mtimeMs, staleHours: cfg.task.staleHours }) || ''
      } catch {
        taskBlock = ''
      }
    }
  }

  // ---- 记忆（先过 gate）----
  let memBlock = ''
  let picked = []
  let confidence = 'low'
  // 叙事块（T4）：与 memBlock 同一道 gate 出生的另一块 —— 它答的是"那天怎么回事"，
  // 事实库答不了。gate.ok 为 false（含 bridgeBlockPresent 命中）时它同样为空，
  // 「桥接与插件双注叙事」就靠这一条天然挡掉，不需要再加第二个判据。
  let narrativeBlock = ''
  // 缺陷二（2026-11-29）：桥接已经注过就让路。这一闸**只管记忆**这一半；
  // 任务卡有自己那一闸（taskCardAllowed，2026-12-01 补）—— 从前这里写的是
  // "任务卡照给"，理由是"桥接那份里没有它"。那个理由 11-28 起就不成立了：
  // 桥接的 recall() 也读同一张卡（memory-recall.mjs:283）。于是双注只解决了一半。
  const gate = opts.skipMemory ? { ok: false, why: opts.skipMemory } : injectionAllowed(opts.session)
  if (query && gate.ok) {
    let need = { need: true, why: 'default' }
    try {
      need = shouldRecall(query)
    } catch {
      // gate 坏了就当作"要取"—— 宁可多给一段，不要因为一个判断函数静默失忆
      need = { need: true, why: 'gate-error' }
    }
    if (need.need) {
      const out = runRecall(root, query)
      if (out.r && out.r.items?.length) {
        confidence = out.r.confidence
        try {
          const quota = { ...cfg.inject }
          // 与 CLI（bin/mem.mjs 的 cmdInject）**同一条链路、同一个顺序**：先去重 → 再配额 → 再裁字。
          //   为什么必须先并掉重复：配额是按条数给的，同正文的两个 id 先配额就会白占一个名额，
          //   用户看到"8 条"里其实只有 7 条不同的内容 —— 而重复在跨会话采集时是常态，不是意外。
          //   `retrieve.dedupeByHash === false` 照旧可关（调试时要看全量候选）。
          const deduped = cfg.retrieve?.dedupeByHash === false ? out.r.items : dedupeItems(out.r.items)
          // ---- P1-1：chat 态不让 work/skill 入侵日常情绪对话 ----
          //
          // 位置是刻意的：**去重之后、配额之前**。
          //   · 去重在前 → 被滤掉的那几条不会白占名额（先配额就会"看着 8 条其实 5 条"）；
          //   · 配额在后 → 滤完再按条数/字数裁，chat 态拿到的就是**纯 style/life**，
          //     而不是"配额被 work 占满、剩下几条才轮到 style"。
          // 代价：库里只有 work/skill 命中时，chat 态这一轮就没有【想起】——
          // 这正是要的效果（闲聊轮次本来就不该翻工程笔记），任务卡与永久档照给。
          // work 态这一个分支是恒等，行为与此前**逐字一致**。
          //
          // ---- P2-1（2026-12-02）：chat 态再按**正文**筛一道运维词 ----
          //
          // 盲评实测：库里有 3 处旧节点标着 `kind: 'style'`，正文其实是「QQ 桥接 / DSH 窗口 /
          // 子代理」这类系统术语。上面那条只看 kind，错标条目正是从这一格漏出去的 ——
          // 所以补一条只看正文的判据（`isOpsText(it.text)`），不管它标的是 style 还是 life。
          //
          // 位置**必须与上面那条同一格**（去重之后、配额之前）：早于去重会白算哈希，
          // 晚于配额会让运维条目先占掉名额、chat 态只剩几条残渣。
          // work 态这一支仍是恒等 —— 干活时这些术语正是要的信息，一行都不改。
          const scoped = turn.mode === 'chat'
            ? deduped.filter((it) => it.kind !== 'work' && it.kind !== 'skill' && isOpsText(it.text) !== true)
            : deduped
          picked = trimByChars(applyQuota(scoped, quota), quota.maxChars)
          memBlock = renderBlock(picked, out.r.confidence, { tail: quota.tail }) || ''
        } catch {
          picked = []
          memBlock = ''
        }
        // 注入日志 + usegate：都是旁路观测，失败了也绝不能影响注入本身
        // P0-2：带上 session（去重 key 要用 sid）与 durMs（装配耗时）。
        if (picked.length) recordInjection(root, query, picked, out.r, { session: opts.session, durMs: Math.max(0, Date.now() - t0) })
      }

      // ---- 叙事层（T4，2026-12-02）----
      //
      // 位置：`query && gate.ok && need.need` **三个条件都过了之后**，与记忆同一段。
      //   为什么必须是这一格而不是另起一处：
      //     · `gate.ok === false`（含 bridgeBlockPresent 命中的 'bridge-*' 理由）时让路 ——
      //       否则桥接注一份【那时候】、插件再注一份就是双注。这一条**不做成第二个 if**：
      //       同一个理由写两处，迟早就有一处忘改。
      //     · `need.need === false`（闲聊轮次）时让路 —— 桥接那边取用闸一关，叙事根本走不到；
      //       插件跟着不查，闲聊轮次的记忆开销才是真正的零。
      //   放在 runRecall **之后**是因为判据要用 `picked.length`（事实库没召到 → 兜底查叙事）。
      //
      // 为什么与事实库**并列而不是互斥**（桥接也是并列）：
      //   命中叙事词（"那天 / 后来 / 怎么回事"）的提问往往同时要事实与经过；
      //   而事实库真的一条都没召到时，查一次叙事比空着手回"没有相关记忆"值。
      //
      // maxChars 取 min(500, cfg.inject.maxChars)：叙事一条 200 字，给满配额会挤掉事实；
      //   上下文紧的时候（budgetTiers 已把 maxChars 压到 300）它跟着收紧 —— 不另设一档。
      try {
        if (shouldRecallNarrative(query, picked.length)) {
          narrativeBlock = recallNarrative(root, query, { maxChars: Math.min(500, cfg.inject.maxChars) }).block
        }
      } catch {
        // 旁路永不抛：叙事召回坏了 = 这一轮没有【那时候】，记忆与任务卡照常注入
        narrativeBlock = ''
      }
    }
  }

  // ---- 常驻层（永久档）：**不看 recall gate**，但过 T2 与 owner 闸（2026-12-01）----
  //
  // 位置：**排在最后计算、拼在最前面**。
  //   计算放最后是因为它要做"和【想起】逐行去重"—— 得先有 memBlock 才知道剔哪些行。
  //   文本拼在最前面是因为它回答的是"我是谁、认谁、红线是什么"，
  //   这段东西被塞到任务卡和检索结果后面，读起来像附注（桥接也是把它拼在最前面）。
  const pinned = residentBlock(root, opts.session, { cfg, memText: memBlock, turnMode: turn.mode })
  const pinnedBlock = pinned.text

  // ---- 言行示范锚点（P1-3，2026-12-02）：**只在 chat 态给** ----
  //
  // 三个决定，都是刻意的：
  //   ① 只判 `turn.mode === 'chat' && gate.ok`，**不看 shouldRecall**。
  //      shouldRecall 问的是"要不要翻事实库"，示范锚点问的是"这一轮该用什么口气" ——
  //      闲聊轮次恰恰经常判成"不需要取记忆"，而那正是最需要语气锚点的时候
  //      （脱卡就发生在闲聊里）。跟着 shouldRecall 走等于在需要它的时候关掉它。
  //   ② 要过 `gate.ok`：会话级「注入」开关关掉、或 owner 让给桥接时，
  //      示范锚点也一样不注 —— 它是一段注入文本，归同一道闸。
  //   ③ `fallbackRecent: true`：脱卡发生在"这句话跟历史示范没有词面重叠"时，
  //      零命中还要空手，这一层就永远在最需要的时候缺席。
  // 失败一律当没有：示范是语气旁路，读不到就这一轮没锚点，聊天照常。
  let exemplarBlock = ''
  if (turn.mode === 'chat' && gate.ok) {
    try {
      exemplarBlock = recallExemplars(root, query, { topK: 3, maxChars: 450, fallbackRecent: true }).block || ''
    } catch {
      exemplarBlock = ''
    }
  }

  // 拼装顺序（T4 加 narrativeBlock，P1-3 加 exemplarBlock）：
  //   永久档 → 言行示范 → 任务卡 → 记忆 → 那时候。
  //   为什么叙事排**最后**：它答的是"那天怎么回事"，是顺着话头想起来的细节；
  //   排在事实之前会把"我是谁 / 我在干什么"挤到后面（桥接也是把叙事收在尾部）。
  //   为什么示范紧跟永久档：它是**语气**层，紧挨着"我是谁"读起来才像同一个人的口气；
  //   夹在任务卡和记忆中间会被当成"参考资料"而不是"我平时这么说话"。
  const parts = [pinnedBlock, exemplarBlock, taskBlock, memBlock, narrativeBlock].filter(Boolean)
  return {
    text: parts.join('\n\n'),
    picked,
    confidence,
    taskBlock,
    memBlock,
    narrativeBlock,
    pinnedBlock,
    // P1-3：言行示范块（work 态或零命中时是 ''，调用方不必再判 null）
    exemplarBlock,
    pinnedInfo: pinned,
    taskGate,
    memoryGate: gate,
    // P1-1：这一轮判成什么（'work' | 'chat'）。契约要求**每条返回路径**都带它，
    // 包括上面 owner === 'bridge' 那条 early return。
    turnMode: turn.mode,
    turnWhy: turn.why,
  }
}

/**
 * 进程内"刚写过"表：防同一轮重复落盘（P0-2）。
 *
 * 为什么需要：`systemPrompt.context` 在同一次模型请求里会被调用 3~4 遍
 * （长思考时更多）。上面那个 1.5 秒的 injectCache 只挡得住"装配"，
 * 挡不住落盘 —— 实测日志里约 65% 的 inject 行是同一 sid + 同一 query + 同一批 id。
 * usegate 也一样被喂重复行，于是"这条记忆被注入了多少次"这个统计整体虚高。
 *
 * key = `${sid}|${query}|${ids.join(',')}`：三者全同才算"同一轮的同一次注入"，
 * 少一个都不算 —— 同一句话换一批 id 是真·新注入，换会话更不是同一件事。
 * 进程内、不落盘：插件重启后第一轮重新写一条，正好是"这次启动发生过注入"的证据。
 */
const _recentWrites = new Map()
const RECENT_WRITE_TTL_MS = 30_000
const RECENT_WRITE_MAX = 200

/**
 * 记一笔注入日志。
 *
 * 为什么值得写：`usegate` 的整份统计（注入过几次、被引用过几次、哪些从没被引用）
 * 全靠这个日志。没有它，"这条记忆到底有没有用"就永远只能靠感觉。
 * 但它**是旁路** —— 任何失败都在这里吃掉，绝不向上抛。
 *
 * P0-2（2026-12-02）：窗口内重复 → 整体跳过（日志 + markInjected 一起跳），
 * 但**不影响 buildInjection 的返回值** —— 跳过的是记录，不是注入。
 *
 * @param {string} root
 * @param {string} query
 * @param {Array<{id: string, text?: string}>} picked
 * @param {any} r runRecall 的 r（items/confidence/mode）
 * @param {{session?: any, durMs?: number}} [opts]
 */
function recordInjection(root, query, picked, r, opts = {}) {
  // sid 取法与 buildInjection 里那几道会话闸同一口径（session-flags.js 的 sessionIdOf）。
  // 认不出会话时退回 '?'：宁可把"认不出"的几轮归到一起，也不要变成每轮都写一行。
  //
  // 2026-12-02（P1-4）：这一行**提到了第一层 try 之前**。原来它写在里面，
  // 而下面 usegate 那一段是第二个 try —— 引用归因的缓存要按 sid 存，
  // 两段各算一次 sid 就会有两个"看起来一样"的取法，迟早漂。取失败仍退回 '?'。
  let sid = '?'
  try {
    sid = sessionIdOf(opts.session) || '?'
  } catch {
    sid = '?'
  }
  try {
    const ids = picked.map((it) => it.id)
    const key = `${sid}|${query}|${ids.join(',')}`
    const now = Date.now()

    // ---- 防重复落盘：窗口内直接返回 ----
    const prev = _recentWrites.get(key)
    if (prev !== undefined && now - prev < RECENT_WRITE_TTL_MS) return

    const ts = localIsoNow()
    const durMs = Number(opts.durMs)
    const entry = {
      ts,
      q: [...query].slice(0, 80).join(''),
      qlen: [...query].length,
      ids,
      items: picked.length,
      chars: picked.reduce((s, it) => s + [...String(it.text ?? '')].length, 0),
      confidence: r.confidence,
      mode: r.mode,
      topK: r.items.length,
      blocked: Math.max(0, (r.items?.length ?? 0) - picked.length),
      // P0-2：装配耗时（毫秒，数值型、≥0）。调用方没给就写 0，保证这一行**永远**有这一键。
      durMs: Number.isFinite(durMs) && durMs >= 0 ? Math.round(durMs) : 0,
      source: 'dsh-plugin',
    }
    const p = join(root, 'logs', `inject-${localMonthNow()}.jsonl`)
    mkdirSync(dirname(p), { recursive: true })
    // 直接 append，不绕 src/store.mjs 的 appendLine：
    // 那个函数在 ensureDir 之后不再兜异常（它把"写失败"当上层的事），
    // 而这里必须**吞掉** —— 注入日志是旁路观测，写不进去不能让这轮对话失败。
    appendFileSync(p, `${JSON.stringify(entry)}\n`, { encoding: 'utf8' })
    // 写成功了才登记：写失败（比如磁盘满）不该把后面 30 秒的写入一起吞掉。
    _recentWrites.set(key, now)
    pruneRecentWrites(now)
  } catch {
    /* 日志是旁路，写不进去就算了 */
  }
  try {
    const res = markInjected(root, query, picked.map((it) => it.id), { confidence: r.confidence })
    // ---- P1-4：把"这一轮注入了什么"留给采集器做引用归因 ----
    //
    // 为什么存的是 `{refId, items:[{id,text}]}` 而不是只存 refId：
    //   `detectReferencedIds(replyText, injectedItems)` 要拿**正文**去比硬标识与实词，
    //   光有 id 判不了。为什么不存整个 `picked`：它带着配额/分数等内部字段，
    //   而这份缓存的唯一用途是归因，多存的每个字段都是一处会过期的假设。
    //
    // 为什么 `refId` 必须来自 markInjected 的返回值：
    //   usegate 的引用事件靠 refId 回连到那一条 inject 行（markReferenced 会用它 findInject）。
    //   自己另起一个 refId 就等于记了一条谁都对不上的引用。
    //
    // 只在 `res.ok` 时存：inject 行没落盘，后面记"被引用"就是记给一个不存在的事件。
    // 整段仍包在 try/catch 里 —— 归因缓存是旁路，存不进去只是这一轮没有归因。
    if (res && res.ok && res.refId) {
      rememberLastInjection(sid, {
        refId: res.refId,
        items: picked.map((it) => ({ id: it.id, text: it.text })),
        at: Date.now(),
      })
    }
  } catch {
    /* 同上 */
  }
}

/**
 * 清 `_recentWrites`：先删过期项；还超上限就按时间戳从旧到新删到上限以内。
 * 只在**写入之后**调用，不在热路径的读分支上跑（那一支要快）。
 * @param {number} now
 */
function pruneRecentWrites(now) {
  if (_recentWrites.size <= RECENT_WRITE_MAX) return
  for (const [k, at] of _recentWrites) {
    if (now - at >= RECENT_WRITE_TTL_MS) _recentWrites.delete(k)
  }
  if (_recentWrites.size <= RECENT_WRITE_MAX) return
  // 还超：按时间戳升序删最旧的几条，直到降到上限。
  const byAge = [..._recentWrites.entries()].sort((a, b) => a[1] - b[1])
  for (const [k] of byAge.slice(0, _recentWrites.size - RECENT_WRITE_MAX)) _recentWrites.delete(k)
}

function localMonthNow(d = new Date()) {
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}`
}

// ══════════════════════════════════════════════════════════════
// 八、Cordis 入口
// ══════════════════════════════════════════════════════════════

/**
 * 插件挂载点。DSH 调这个函数，把 ctx 交进来。
 *
 * 结构上刻意做成"每一块各自 try/catch"：
 *   一个工具注册失败不该让注入失效，注入挂不上也不该让工具消失。
 *   记忆核坏了只是"没有记忆"，不能变成"这个会话不能用了"。
 */
export function apply(ctx) {
  // ---------- ⓪ 启动记录（2026-11-30）----------
  // 固定格式、机器可读，写给 DSH **外面**的守卫（memorycore/guard/check-memorycore.mjs）：
  //
  //   [memorycore-boot] <ISO8601> pid=<pid> apply=start ctx.tools=<t> register=<r> systemPrompt=<s>
  //   [memorycore-boot] <ISO8601> pid=<pid> apply=<ok|partial|fail> tools=<N>/<M>[ reason=<...>]
  //
  // 为什么定死格式：守卫要靠正则算「这一次 DSH 启动到底把插件装起来没有」。
  //   人话日志一改措辞判据就断 —— 而这套系统最典型的失败就是**安静地不工作**
  //   （engines 不匹配时插件在 bundle 层被静默跳过，一行记录都没有）。
  // 为什么两行配对：apply=start 证明 apply 真被调到了；结果行证明注册成没成。
  //   只有结果行的话，"apply 没被调用"和"apply 调了但注册全崩"在日志里长得一样。
  // 为什么写文件而不是只打 logger：DSH 是 GUI 进程，console 没有重定向，
  //   logger 也可能被吞（这项目吃过亏：guard 的 console.error 也没落盘）。
  //
  // ⚠ ESM 模块里没有 require —— 2026-11-29 自己踩的：第一版写 require('node:fs')，
  //   包在 try/catch 里静默抛 ReferenceError，于是"apply 有没有被调用"这个诊断
  //   本身失效，反而多花一小时。这里用文件顶部已经 import 过的 fs 具名导入。
  const bootPid = process.pid
  const bootLogPath = () => join(memoryRoot(), 'logs', 'plugin-boot.log')
  const bootCtx = `ctx.tools=${typeof ctx?.tools} register=${typeof ctx?.tools?.register} systemPrompt=${typeof ctx?.systemPrompt}`
  // 每次写**两行**，共用一个时间戳：
  //   ① 人话行 —— 旧格式（`apply 被调用` / `工具注册：成功 N/M`）。给人看的，而且
  //      守卫的兜底分支认它（2026-11-30 教训：插件换格式后，已经在跑的 DSH 进程写的是
  //      这一种，守卫只认新格式就每小时误报一次 no-apply-ok）。
  //   ② 结构化行 —— `[memorycore-boot] <ISO> pid=<pid> apply=...`。给守卫算判据用的，
  //      带 pid，能多做一层核对。两种一起写，谁先上线都不会把对方饿死。
  // 一行一个 appendFileSync 会中途失败两截不一致，所以拼成一串一次写。
  const bootLines = (human, status) => {
    const iso = new Date().toISOString()
    return `${iso} ${human}\n[memorycore-boot] ${iso} pid=${bootPid} ${status}\n`
  }
  try {
    mkdirSync(join(memoryRoot(), 'logs'), { recursive: true })
    appendFileSync(bootLogPath(), bootLines(`apply 被调用；${bootCtx}`, `apply=start ${bootCtx}`))
  } catch { /* 落盘失败也不能挡 */ }
  const root = memoryRoot()

  // ---------- ① 工具 ----------
  // 全局注册（不按 agent 挂）：
  //   按 agent 挂需要轮询 agents 列表、处理会话开关抖动，而且会话一开一关工具列表就变，
  //   一变提示词前缀就全量重算 —— 同行为这个付过代价，最后改回全局常驻。
  //   本插件的记忆本来就只有一份（单机单库），没有"每个会话一份"的需求。
  let registered = 0
  const registerErrors = []
  // 工具总数单独算一次：结果行要写 tools=<N>/<M>，而 buildTools() 自己也可能抛。
  // 抛了就当 0 个、留一条 reason —— 绝不让"算总数"把结果行一起带走。
  let toolSpecs = []
  try {
    toolSpecs = buildTools()
  } catch (e) {
    registerErrors.push(`buildTools: ${e?.message ?? e}`)
  }
  for (const spec of toolSpecs) {
    try {
      if (!ctx.tools || typeof ctx.tools.register !== 'function') {
        registerErrors.push('ctx.tools.register 不可用')
        break
      }
      ctx.tools.register(makeTool(spec))
      registered += 1
    } catch (e) {
      // 2026-11-29：把**完整的**错误落盘。之前只拼 message，被 logger 吞掉后就查不到
      // 根因。register() 里那一堆校验（output.schema 必须能被 assertSupportedJsonSchema
      // 接受、name 不许是 run_code、timeoutMs 必须正数）全是 TypeError，message 够用，
      // 但 stack 能看出是哪一条。
      registerErrors.push(`${spec.name}: ${e?.message ?? e}`)
      try {
        appendFileSync(
          join(memoryRoot(), 'logs', 'plugin-boot.log'),
          `${new Date().toISOString()} 注册失败 ${spec.name}: ${e?.stack?.split('\n').slice(0, 3).join(' / ') ?? e}\n`,
        )
      } catch { /* ignore */ }
    }
  }
  if (registerErrors.length) {
    try {
      ctx.logger?.warn?.(`[dsh-memorycore] ${registerErrors.length} 个工具没挂上：${registerErrors.join('；')}`)
    } catch {
      /* 日志都没有就算了 */
    }
  }
  // 注册结果落盘（守卫的**唯一判据**）：logger 在 GUI 进程里可能被吞，
  // "注册了几个 / 报了什么错"必须有个不依赖 logger 的去处。
  // 三种状态：
  //   ok      = 全挂上（registered === total 且 total > 0）
  //   partial = 挂了一部分（有工具上线，但有失败）
  //   fail    = 一个都没挂上（含 ctx.tools.register 不可用、buildTools 抛）
  const toolTotal = toolSpecs.length
  const applyStatus =
    registered > 0 && registered === toolTotal ? 'ok' : registered > 0 ? 'partial' : 'fail'
  try {
    const tail = registerErrors.length ? `；错误：${registerErrors.join(' | ').replace(/[\r\n]+/g, ' ')}` : ''
    appendFileSync(bootLogPath(), bootLines(
      `工具注册：成功 ${registered}/${toolTotal}${tail}`,
      `apply=${applyStatus} tools=${registered}/${toolTotal}`
      + (registerErrors.length
        ? ` reason=${registerErrors.join(' | ').replace(/[\r\n]+/g, ' ')}`
        : ''),
    ))
  } catch { /* 落盘失败也不能挡 */ }

  // ---------- ② 注入 ----------
  if (!injectionEnabled()) {
    try {
      ctx.logger?.info?.('[dsh-memorycore] 注入已按 MEMORYCORE_INJECT 关闭；工具照常可用')
    } catch {
      /* ignore */
    }
    return
  }

  try {
    ctx.systemPrompt.context({
      name: 'memorycore',
      // 排在宿主自己的运行环境那几条（100~210）**后面**：
      // 记忆是"补充说明"，不该插在"你在哪个目录"前面把基本信息挤下去。
      order: 900,
      // ⚠ 必须是 false。这段是**纯文本**，里面是用户自己的记忆原文 ——
      //   而宿主的 context/section 默认会做 `{{变量}}` 替换，查不到变量名就直接抛
      //   `unknown prompt variable`。记忆里存一句带双花括号的话（代码、模板、日志都可能），
      //   整间会话每一轮都会失败，用户只能卸插件。这个开关就是为这种情况准备的。
      interpolate: false,
      text: (context) => {
        try {
          const session = context?.agent?.session
          const sid = (() => {
            try {
              return String(session?.id ?? session?.sessionId ?? '') || '?'
            } catch {
              return '?'
            }
          })()

          const query = buildQuery(session)
          // 缓存键里带上 T2 的状态（2026-12-01）：不带的话，界面刚把「注入」关掉，
          // 之后 1.5 秒内的调用还会拿到旧文本（缓存里是"关之前算出来的"）。
          // 1.5 秒很短，但"我明明关了它还在注"是最容易被当成故障报上来的那种现象。
          const t2On = sessionInjectAllowed(session).ok ? '1' : '0'
          const key = `${sid}|${t2On}|${query}`
          const now = Date.now()
          if (key === injectCache.key && now - injectCache.at < 1500) return injectCache.text

          // 缺陷二：把 session 传进去，让注入闸能看见"这一轮的 user 消息里有没有桥接的块"。
          const { text, memoryGate, taskGate, pinnedInfo: pinnedGate } = buildInjection(root, query, { session })
          // 让路要留痕。不留痕的话，"插件突然什么都不注入了"会是一个
          // 完全没有线索的故障 —— 正是这个 bug 的老毛病（安静地坏）。
          // 只在**判据生效**时写，不轮轮写（心跳日志没有诊断价值）。
          //
          // 2026-11-30：「同一 sid + 同一理由」只记头一次。
          //   默认 memory.injectOwner='bridge' 时**每一轮**都会让路，逐轮写就是
          //   一条纯心跳（同行的心跳日志占到全部日志的 97%，一点诊断价值没有）。
          //   而真正要回答的问题是「插件有没有在按配置让路」—— 记第一次就够了。
          if (memoryGate && !memoryGate.ok) {
            const gateKey = `${sid}|${memoryGate.why}`
            if (gateLogSeen.get(gateKey) !== true) {
              gateLogSeen.set(gateKey, true)
              try {
                appendFileSync(
                  join(root, 'logs', 'plugin-boot.log'),
                  `${new Date().toISOString()} 注入让路：${memoryGate.why}（sid=${sid}）\n`,
                )
              } catch { /* 日志写不进去不能挡注入 */ }
            }
          }
          // 2026-12-01：任务卡也有自己的让路理由（bridge-taskcard）。同样只记第一次 ——
          // QQ 会话里它每轮都成立，逐轮写就是纯心跳。前缀 `task|` 与记忆闸的 key 分开，
          // 免得两个不同的理由共用一条记录（那样后到的那个永远不落盘）。
          if (taskGate && !taskGate.ok) {
            const taskKey = `${sid}|task|${taskGate.why}`
            if (gateLogSeen.get(taskKey) !== true) {
              gateLogSeen.set(taskKey, true)
              try {
                appendFileSync(
                  join(root, 'logs', 'plugin-boot.log'),
                  `${new Date().toISOString()} 注入让路：任务卡 ${taskGate.why}（sid=${sid}）\n`,
                )
              } catch { /* 日志写不进去不能挡注入 */ }
            }
          }
          // 常驻层（永久档）也有自己的理由：pinned-off / pinned-missing / session-inject-off。
          // 它最怕的是**静默消失**（文件被改名、路径变了 → 现象只是"模型又开始忘称呼"），
          // 所以第一次不产出时必须留一行。理由里已经带了 path 判定，不打印正文。
          if (pinnedGate && pinnedGate.why && pinnedGate.why !== 'pinned') {
            const pinKey = `${sid}|pinned|${pinnedGate.why}`
            if (gateLogSeen.get(pinKey) !== true) {
              gateLogSeen.set(pinKey, true)
              try {
                appendFileSync(
                  join(root, 'logs', 'plugin-boot.log'),
                  `${new Date().toISOString()} 常驻注入未生效：${pinnedGate.why}（sid=${sid}）\n`,
                )
              } catch { /* 日志写不进去不能挡注入 */ }
            }
          }
          // 空文本要原样返回 ''：宿主会把它过滤掉（renderContextSections 丢掉空串），
          // 不会留下一段空白标题。
          injectCache.key = key
          injectCache.at = now
          injectCache.text = text
          return text
        } catch {
          // 记忆坏了不能影响对话。这里是全文件最后一道兜底。
          return ''
        }
      },
    })
  } catch (e) {
    try {
      ctx.logger?.warn?.(`[dsh-memorycore] 注入挂不上：${e?.message ?? e}（工具仍可用）`)
    } catch {
      /* ignore */
    }
  }

  // ---------- ③ 采集（T1，2026-12-01）----------
  //
  // 挂 `session/event` 旁听（post-commit，与磁盘日志逐字节一致），在 `turn/end` 结算。
  // 采集的一切都在这一个 collector 里：攒批、阈值、T1 开关、调模型、解析、两道闸、写核。
  //
  // 为什么用 ctx.on 而不是 ctx.inject(['sessions'])：
  //   监听一个**事件**不需要持有服务 —— 服务不在时事件根本不会发，所以"没事件"和
  //   "没服务"结果一样。真正常用的是 `llm`，而它**不能**写进 export inject：
  //   headless / CLI profile 里不一定有 llm 适配器，写进去会让整包不激活（连工具都没了）。
  //   所以 llm 在**要用的时候**才取（getLlm），取不到就记一行日志跳过这一批。
  let collector = null
  try {
    const { cfg } = readConfig(root)
    collector = createCollector({
      root,
      // 采集参数放在 config.json 的 `extract` 段（见 src/config.mjs 的 DEFAULT_EXTRACT）。
      // 读不到就用 COLLECT_DEFAULTS —— 缺省是"开、4 轮、1200 字"，与拆掉桥接之前的行为等价。
      config: cfg?.extract ?? {},
      guard: cfg?.guard,
      // ⚠ 顺序：**先 `ctx.get('llm')`，再退到属性读 `ctx.llm`，两段各自独立 try。**
      //
      //   `llm` 没有写进 export inject（理由见上面那段注释与文件头：headless / CLI profile
      //   不一定有 llm 适配器，写进去会让整包不激活）。代价是 cordis 的
      //   ReflectService.handler.get（@deepseek-ai/cordis/lib/index.js:1257）对**未声明的服务属性**
      //   直接抛 `cannot get property "llm" without inject`。
      //
      //   2026-12-01 实测的原始缺陷：先读 `ctx.llm` → 那一抛把整段 try 送进 `catch → return null`
      //   → 后面本来能成功的 `ctx.get('llm')` 永远执行不到 → getLlm() **恒定 null**
      //   → collect.js 判 `no-llm`，`collect-*.jsonl` 每条都是 `written:[]`（插件侧采集一次都没跑过）。
      //   → 修法就是把 `ctx.get` 提到前面。**不要**改成往 inject 里加 'llm'。
      getLlm: () => {
        let viaGet = null
        try {
          viaGet = typeof ctx.get === 'function' ? ctx.get('llm') : null
        } catch {
          viaGet = null
        }
        if (viaGet && typeof viaGet.stream === 'function') return viaGet
        try {
          const direct = ctx.llm
          return direct && typeof direct.stream === 'function' ? direct : null
        } catch {
          return null
        }
      },
      getDefaultModel: () => {
        try {
          const svc = ctx.agentDefaultModel ?? (typeof ctx.get === 'function' ? ctx.get('agentDefaultModel') : null)
          const sel = svc && typeof svc.currentSelection === 'function' ? svc.currentSelection() : null
          return sel ?? null
        } catch {
          return null
        }
      },
      log: (_msg, entry) => {
        try {
          // 只打摘要，不打正文（抽取内容属于对话原文，日志里不需要它）
          ctx.logger?.info?.(`[dsh-memorycore] 采集：${JSON.stringify({
            sid: entry?.sid,
            written: entry?.written?.length ?? 0,
            error: entry?.error ?? null,
          })}`)
        } catch {
          /* ignore */
        }
      },
    })
    if (typeof ctx.on === 'function') {
      ctx.on('session/event', (session, event) => collector.onSessionEvent(session, event))
      // 启动痕（只写一次）：采集是**静默**的，没有这一行，"它到底挂上了没有"
      // 只能靠等 4 轮之后看有没有 collect-*.jsonl —— 那太晚了，而且分不清"没挂上"
      // 和"挂了但没到阈值"。格式与 `常驻注入就绪` 同一套，守卫/人眼都能 grep。
      try {
        appendFileSync(
          join(root, 'logs', 'plugin-boot.log'),
          `${new Date().toISOString()} 采集就绪：session/event，每 ${collector.config.everyTurns} 轮`
            + `（至少 ${collector.config.minMessages} 条 / ${collector.config.minChars} 字，间隔 ≥ ${Math.round(collector.config.minIntervalMs / 1000)} 秒）抽一次\n`,
        )
      } catch {
        /* 日志写不进去不能挡 */
      }
    } else {
      ctx.logger?.warn?.('[dsh-memorycore] ctx.on 不可用，采集没挂上（记忆库将只读）')
    }
  } catch (e) {
    try {
      ctx.logger?.warn?.(`[dsh-memorycore] 采集没挂上：${e?.message ?? e}（记忆库仍可读、可手动记）`)
    } catch {
      /* ignore */
    }
  }

  // ---------- ④ 会话开关的界面通道（可选服务，没有就算了）----------
  //
  // 会话窗口上那两个开关读写的是 /memorycore/session-flags 这一个端点，端点背后就是
  // memory/session-flags.json —— 也就是工具和注入闸读的同一份文件。
  // 三条通道（界面 / 工具 / 文件）指向一个状态，所以不可能出现"界面显示开、实际是关"。
  //
  // 为什么用 ctx.inject 而不是把它加进 export const inject：
  //   headless / CLI profile 里根本没有 webServer，写进 inject 会让整包**不激活**，
  //   连工具都一起没有。这里按"可选服务"处理（references/practices.md 的同一条要求）。
  try {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (host) => {
        // effect 的回调返回 disposer —— registerSessionFlagsRoutes 正好返回一个，
        // 插件卸载 / 热重载时路由一起撤掉，不会叠出第二条同名路由（宿主对重复 path 会抛）。
        host.effect(
          () => registerSessionFlagsRoutes(host.webServer, root, {
            log: (m) => {
              try { ctx.logger?.info?.(`[dsh-memorycore] ${m}`) } catch { /* ignore */ }
            },
          }),
          'dsh-memorycore: session-flags http',
        )
      })
    }
  } catch (e) {
    try {
      ctx.logger?.warn?.(`[dsh-memorycore] 会话开关端点没挂上：${e?.message ?? e}`)
    } catch {
      /* ignore */
    }
  }

  // 挂载信息只记一行，不每轮打 —— 同行的心跳日志占到全部日志的 97%，没什么诊断价值。
  try {
    ctx.logger?.info?.(`[dsh-memorycore] ${version} 已挂上：库 ${root}，工具 ${registered} 个`)
  } catch {
    /* ignore */
  }
}

// ══════════════════════════════════════════════════════════════
// 九、给自测用的出口
// ══════════════════════════════════════════════════════════════
//
// 为什么单独导出一个 `__test`：
//   自测脚本 plugin/selftest.mjs 不能依赖 DSH 运行时，但它必须能验证
//   "工具定义能建出来、execute 能跑、返回结构对"。把内部零件集中在这一处，
//   既让自测拿得到，又不会污染上面那些面向宿主的正式导出。
export const __test = {
  memoryRoot,
  readConfig,
  readLibrary,
  readTaskCard,
  loadIndexSafely,
  buildTools,
  makeTool,
  paramSpecToJsonSchema,
  envelope,
  failure,
  buildQuery,
  buildInjection,
  stripHostContext,
  dropPinnedDocLines,
  pinnedDocLines,
  textOfMessage,
  lastUserText,
  userTexts,
  isHostSourced,
  bridgeBlockPresent,
  bridgeTaskCardPresent,
  bridgePinnedPresent,
  taskCardAllowed,
  injectionAllowed,
  formatHits,
  localIsoNow,
  PKG_ROOT,
  // ── 叙事层（T4，2026-12-02）──
  // 自测要能在没有 DSH 的情况下验：判据、拼块形状、空库不抛。
  // 注意 check-wiring 只扫 src/ 里被生产代码引用/自用的导出，这两个在 buildInjection 里已接线。
  shouldRecallNarrative,
  recallNarrative,
  // ── 会话级两个开关（采集 / 注入）──
  // 自测要能在没有 DSH 的情况下验：缺省值、写入、两个闸、以及"认不出会话 id 时不误杀"。
  sessionFlags: {
    FLAG_DEFAULTS,
    flagsPath,
    normalizeSessionId,
    sessionIdOf,
    readSession,
    setSession,
    clearSession,
    collectAllowed,
    injectAllowed,
  },
  registerSessionFlagsRoutes,
  SESSION_FLAGS_PATH,

  // ── 缺口一：常驻层（永久档，2026-12-01）──
  // 自测要能在没有 DSH 的情况下验：读到正本、按上限截断留标记、与【想起】逐行去重、
  // T2 关掉时不注入、以及"同一轮重复调用产出逐字相同的块"（幂等）。
  residentBlock,
  pinned: {
    buildPinnedBlock,
    dedupePinnedLines,
    findPinnedFile,
    pinnedCandidates,
    pinnedInfo,
    resetPinnedCache,
    // P1-2：chat 态永久档拆离（纯函数）。自测要能直接验"哪几段被剔、哪几行被剔"，
    // 不必每次都去造临时文件再跑 buildInjection。
    splitPinnedByMode,
    truncatePinned,
    PINNED_HEADER,
    PINNED_MAX_CHARS,
  },

  // ── 缺口二：采集编排（T1，2026-12-01）──
  // 自测用假 ctx / 假 llm 直接喂事件，验证阈值、T1 开关、两道闸、真写入临时库。
  collect: {
    createCollector,
    COLLECT_DEFAULTS,
    messageText,
    resolveModel,
  },
  extract: {
    buildMemoryExtractionPrompt,
    parseMemoryExtraction,
    validateCandidates,
    findDanglingPronoun,
    EXTRACT_LIMITS,
  },
  policy: { classify, VERDICT, policySummary },
}
