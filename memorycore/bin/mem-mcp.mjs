#!/usr/bin/env node
// memorycore/bin/mem-mcp.mjs —— 标准 MCP Server（stdio / JSON-RPC 2.0，一核多脑）
//
// 为什么要有这个入口（P1-5）：
//   `bin/mem.mjs` 是**人**用的 CLI，`plugin/lib/index.js` 是 **DSH 宿主**用的插件。
//   这套记忆核要能挂到任何支持 MCP 的壳里（Claude Desktop、各家 IDE 的 agent、
//   以后别的宿主），就不能只有这两个入口 —— 那些壳只认 MCP。
//   所以这里做**第三个入口**，刻意薄：只做协议、不做策略，检索/写入/渲染全部复用 src/。
//
// 三条纪律（违反任何一条这个进程都会变成"看起来能连、实际上没反应"）：
//   ① **stdout 只走 JSON-RPC**。一行一个 JSON 对象，别的一个字都不能有 ——
//      往 stdout 打一行调试日志，宿主那边的 JSON 解析器立刻整条报文坏掉，
//      而报错信息通常只说"invalid message"，查起来要命。诊断一律走 stderr。
//   ② **notification 不回包**（无 `id` 字段的，如 `notifications/initialized`）。
//      回了就是协议违规，宿主会把一个正常握手判成错误。
//   ③ **旁路永不抛**。任何一个工具内部炸了，只能把这一条 `tools/call` 变成
//      `isError: true` 的文本结果 —— 进程必须活着，否则宿主侧看到的是"记忆服务器崩了"，
//      而不是"这一次查询失败了"。
//
// 依赖降级：
//   `src/mode.mjs` / `src/exemplars.mjs` / `src/ledger.mjs` 这几块是同一批施工里
//   其它任务包在做的模块。这里**一律用动态 import + try/catch** 挂上去：
//   模块不存在 → 对应能力整段缺席（分流退回工作态、言行示范不出块、账本回报"未就绪"），
//   进程照常握手、照常给别的工具服务。绝不在 import 阶段把进程带崩。
//
// 用法：
//   node bin/mem-mcp.mjs [--dir <库根>]
//   库根优先级：--dir > 环境变量 MEMORYCORE_DIR > 包目录下的 memory/

import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import { mergeConfig, parseConfig } from '../src/config.mjs';
import { KINDS, loadLibrary, writeNode } from '../src/store.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { deepRecall } from '../src/deep-recall.mjs';
import {
  addSkillKnowledge,
  listSkillPacks,
  recallSkillCortex,
  saveSkillPack,
} from '../src/skill-cortex.mjs';
import { DEFAULT_QUOTA, applyQuota, dedupeItems, renderBlock, trimByChars } from '../src/inject.mjs';
import { recallNarrative, shouldRecallNarrative } from '../src/narrative.mjs';
import { explainRecall, formatExplain } from '../src/explain.mjs';
import { taskForInject } from '../src/task.mjs';
import { buildPinnedBlock } from '../plugin/lib/pinned.js';
import {
  clearSession,
  collectAllowed,
  getFlagDefaults,
  injectAllowed,
  listSessions,
  normalizeSessionId,
  readSession,
  setSession,
} from '../src/session-flags.mjs';
import { recallRecentCrossSession } from '../src/sessions-sync.mjs';
// 原文层反查（P5）：**只在有人追问原话时**按需调，不进任何自动注入链路。
import { searchRaw } from '../src/raw.mjs';
// 醒来感知（P5）：纯本地零成本，挂在人格上下文尾部 —— 别在这里重算，规则全在 src/wakeup.mjs。
import { buildWakeupBlock } from '../src/wakeup.mjs';
// 多角色（P4-3/P4-5）。隔离规则、永久档、口吻提示全部从这一处取 ——
// Studio 与 CLI 说的是同一份真源，MCP 只是第三个入口，不许自己另立一套判断。
import {
  DEFAULT_PERSONA_ID,
  VOICE_PRESETS,
  buildPersonaPinnedBlock,
  deletePersona,
  filterByPersonaScope,
  listPersonas,
  normalizePersonaId,
  personaTagOf,
  readPersona,
  readPersonaPinned,
  resolveVoiceHint,
  savePersona,
} from '../src/personas.mjs';
// 习惯层（P9）：「触发条件 → 动作」的硬规矩，每轮必带。
// 路径、20 条 / 600 字上限、角色分居、原子写全在 src/habits.mjs —— MCP 是第三个入口，同样不自己判断。
import { addHabit, listHabits, removeHabit } from '../src/habits.mjs';
import { executeEcosystemAction, listEcosystem } from '../src/ecosystem.mjs';

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER_INFO = { name: 'memorycore-mcp', version: '0.1.0' };
const PROTOCOL_VERSION = '2024-11-05';

/**
 * 无感运行协议（initialize 返回的 `instructions`，宿主会把它拼进系统提示）。
 *
 * 这里的字数是被掐死的那种短：**350 字以内**。它是每轮都在的一句提醒，不是文档；
 * 写长了会跟人自己的提示词抢位置，而它要说的事其实只有三件 ——
 * 什么时候读、什么时候写、以及**别出声**。
 *
 * 最后那条是这个模块存在的理由：记忆一旦被宣布，「我记住啦」就会变成一种表演，
 * 人真正想要的是"它本来就知道"，而不是每轮一份回执。所以宁可写得像叮嘱，别写成规程。
 *
 * 库根**不写进来**：它可能带着人名或目录名，而这段文字是要发出去的。
 */
const INSTRUCTIONS = [
  '你手边有一个本地记忆核（MCP server：memorycore）。它的存在是底噪，不是话题。',
  '开工那一轮先静默调一次 memorycore_persona_context，query 写这一轮在聊什么，把长期设定、醒来感知和相关记忆一并取回，再开口。',
  '过程中出现值得长期留着的东西——他明确的偏好、定下来的约定、硬性约束、踩过的坑、参数与路径——顺手 memorycore_remember 记下，一条只说一件事，不必等他提醒。',
  '读和写都别出声：不要宣布「我已记住」「我查了记忆」，也不要每轮复述取回来的内容。它应该像你本来就知道。',
  '只有他追问某次聊天的原话、而普通召回没接上时，才用 memorycore_raw_search。',
  '当他问及部署、接入或按需加装附属器官（省 Token 治理/情感/资料库/ModelHub）时，调 memorycore_ecosystem 查看状态，指引去 http://127.0.0.1:3737/ 点选或按需安装。',
].join('\n');

/**
 * 内置两段提示词。它们是**给宿主模型看的开场白**，不是给人填的表单 ——
 * 所以参数全是可选的：有人从菜单里点一下就该能用，不该先弹出一个必填框。
 *
 * 为什么要 prompts：instructions 是"每轮都在的底噪"，而这两段是"这一次怎么起手"。
 * 前者容易被忽略成一横幅，后者是人主动选的一次动作，落点更实。
 */
const PROMPTS = [
  {
    name: 'memorycore_autopilot',
    description:
      '在当前对话里启用无感记忆协作：静默读取长期设定与相关记忆，过程中顺手记录值得留着的事，全程不向人汇报「我记住了」。',
    arguments: [
      { name: 'personaId', description: '可选：以哪个角色说话（缺省 default）', required: false },
      { name: 'sessionId', description: '可选：当前会话 id，用于校验该会话的采集/注入开关', required: false },
    ],
  },
  {
    name: 'memorycore_wakeup',
    description:
      '开场醒来：先把「离上次隔了多久、那会儿在做什么、有没有遗留的任务卡」取回来，再自然接上话，不寒暄、不复述。',
    arguments: [
      { name: 'personaId', description: '可选：以哪个角色说话（缺省 default）', required: false },
      { name: 'sessionId', description: '可选：当前会话 id，用于校验该会话的采集/注入开关', required: false },
    ],
  },
];

/** 把可选参数拼成一句"调用时带上这些"，空了就整句不出现（别留一个空括号）。 */
function promptArgsHint(args) {
  const said = [];
  if (typeof args.personaId === 'string' && args.personaId.trim()) said.push(`personaId: "${args.personaId.trim()}"`);
  if (typeof args.sessionId === 'string' && args.sessionId.trim()) said.push(`sessionId: "${args.sessionId.trim()}"`);
  return said.length ? `（调用时带上 ${said.join('，')}）` : '';
}

/**
 * 生成一段提示词正文。
 *
 * 正文里必须点名真实的工具名 —— 宿主模型照着做的时候，得知道具体调哪个。
 *
 * @param {string} name 提示词名（调用方已保证存在）
 * @param {object} args prompts/get 的 arguments
 * @returns {string}
 */
function buildPromptText(name, args = {}) {
  const hint = promptArgsHint(args);
  if (name === 'memorycore_wakeup') {
    return [
      `先别开口。这一轮开始前，静默调一次 memorycore_persona_context${hint}，query 写一句你现在要接上的事。`,
      '回来之后你会拿到：长期设定、醒来感知（离上次隔了多久、那会儿在做什么）、任务卡，以及跟这件事相关的记忆。',
      '然后直接用你已经知道的东西接上话 —— 不要复述取回来的内容，不要说「我看了记忆」「欢迎回来」，也不要总结上次聊了什么。',
      '如果确实没有可接的东西（库是空的、或者隔了很久），就像平常一样起头。',
    ].join('\n');
  }
  // memorycore_autopilot：日常那一档
  return [
    `这一轮起按无感记忆协作来，先静默调一次 memorycore_persona_context${hint}，query 写这一轮在聊什么，把它带回来的设定和记忆当作你本来就知道的事。`,
    '过程中出现值得长期留着的东西——他明确的偏好、定下来的约定、硬性约束、踩过的坑、参数与路径——顺手调 memorycore_remember 记下来，一条只说一件事。',
    '全程不出声：不宣布「我已记住」，不复述查到的内容，也不在结尾汇报这次记了什么。记忆在工作，但不该被看见在工作。',
  ].join('\n');
}

// ══════════════════════════════════════════════════════════════
// 一、启动：库根、诊断口
// ══════════════════════════════════════════════════════════════

/** 诊断只走 stderr。stdout 是 JSON-RPC 的专线，一个字节都不许借道。 */
function diag(msg) {
  try {
    process.stderr.write(`[memorycore-mcp] ${msg}\n`);
  } catch {
    /* stderr 也坏了就算了：诊断不该影响服务 */
  }
}

/**
 * 解析启动参数：
 *   --dir <库根>       库根优先级：--dir > MEMORYCORE_DIR > <包根>/memory
 *   --persona <id>     工具侧默认角色（模型调用工具时无需传 personaId，彻底消除 prompt 软约束遗忘）
 *   --lock-persona     硬锁角色：禁止模型越权传入其他 personaId，错在明处防串号
 */
function resolveStartupOptions(argv) {
  let dir = null;
  let persona = null;
  let lockPersona = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir') dir = argv[++i] ?? null;
    else if (a.startsWith('--dir=')) dir = a.slice('--dir='.length);
    else if (a === '--persona') persona = argv[++i] ?? null;
    else if (a.startsWith('--persona=')) persona = a.slice('--persona='.length);
    else if (a === '--lock-persona') lockPersona = true;
    else if (a === '--help' || a === '-h') {
      // 帮助也走 stderr：这个进程的 stdout 只认 JSON-RPC
      diag('用法: mem-mcp [--dir <库根>] [--persona <角色id>] [--lock-persona]');
      process.exit(0);
    }
  }
  const fromArg = String(dir ?? '').trim();
  const fromEnv = String(process.env.MEMORYCORE_DIR ?? '').trim();
  const root = fromArg ? resolve(fromArg) : (fromEnv ? resolve(fromEnv) : join(PKG_ROOT, 'memory'));

  const rawPersona = String(persona ?? process.env.MEMORYCORE_PERSONA ?? '').trim();
  const cleanPersona = rawPersona ? normalizePersonaId(rawPersona) : '';
  const locked = lockPersona || /^(1|true|yes|on)$/i.test(String(process.env.MEMORYCORE_LOCK_PERSONA ?? '').trim());
  return { root, rawPersona, defaultPersonaId: cleanPersona || DEFAULT_PERSONA_ID, hasExplicitPersona: Boolean(rawPersona), lockPersona: locked };
}

const STARTUP = resolveStartupOptions(process.argv.slice(2));
const ROOT = STARTUP.root;
const SERVER_DEFAULT_PERSONA = STARTUP.defaultPersonaId;
const SERVER_LOCK_PERSONA = STARTUP.lockPersona;
if (STARTUP.hasExplicitPersona) {
  const validTarget = STARTUP.defaultPersonaId && (STARTUP.defaultPersonaId === DEFAULT_PERSONA_ID || readPersona(ROOT, STARTUP.defaultPersonaId));
  if (!validTarget) {
    diag(`警告：--persona "${STARTUP.rawPersona}" 无效或不存在（拒绝静默回落 default，工具调用将明确报错）`);
  }
}

// ══════════════════════════════════════════════════════════════
// 二、可选模块（同一批施工里别处在建）—— 缺失只降级，不崩
// ══════════════════════════════════════════════════════════════

/**
 * 动态 import 一个"可能还不存在"的模块。
 *
 * 缓存的是 **Promise** 而不是结果：几行之内连着调两次时不要重复 import，
 * 失败的结果也一起缓存（模块不会在进程生命周期里凭空出现）。
 *
 * @param {string} rel 相对本文件的路径，如 '../src/ledger.mjs'
 * @returns {Promise<object|null>} 模块命名空间；不可用 → null
 */
const optionalCache = new Map();
function optionalModule(rel) {
  if (!optionalCache.has(rel)) {
    const p = import(new URL(rel, import.meta.url).href).catch((e) => {
      diag(`可选模块 ${rel} 不可用（${e?.code ?? e?.message ?? e}）：对应能力本次缺席`);
      return null;
    });
    optionalCache.set(rel, p);
  }
  return optionalCache.get(rel);
}

/**
 * 判这一轮是「干活」还是「闲聊」。
 *
 * 分流模块缺失时**退回 work**：work 态给的是全量记忆，chat 态会过滤掉 work/skill。
 * 缺一个判断函数就少给一半记忆，比多给几条更贵 —— 降级要落在"保守但完整"那一边。
 *
 * @param {unknown} modeArg 调用方显式给的 auto / chat / work
 * @param {string} query
 * @returns {Promise<'chat'|'work'>}
 */
async function resolveMode(modeArg, query) {
  if (modeArg === 'chat' || modeArg === 'work') return modeArg;
  const m = await optionalModule('../src/mode.mjs');
  const detect = m?.detectTurnMode;
  if (typeof detect !== 'function') return 'work';
  try {
    return detect(query)?.mode === 'chat' ? 'chat' : 'work';
  } catch {
    return 'work';
  }
}

/**
 * 取「运维词判定」函数（P2-1）。
 *
 * 与 resolveMode 走同一个 optionalModule：`src/mode.mjs` 里除了 detectTurnMode 还有
 * isOpsText，模块整体缺了就是**这一道筛子缺席**（退回 P1 的"只按 kind 筛"），
 * 而不是把进程带崩 —— 文件开头「依赖降级」那条纪律同样适用。
 *
 * 为什么返回函数而不是在这里就判：调用点要逐条判，逐条判的时候不该每条都 await。
 *
 * @returns {Promise<((text:unknown)=>boolean)|null>} 不可用 → null
 */
async function resolveOpsFilter() {
  const m = await optionalModule('../src/mode.mjs');
  const f = m?.isOpsText;
  return typeof f === 'function' ? f : null;
}

// ══════════════════════════════════════════════════════════════
// 三、读库（所有失败都降级，不上抛）
// ══════════════════════════════════════════════════════════════

/** 读生效配置；读不到/写坏了用默认值（与插件注入路径同一口径：配置坏了不该让服务起不来）。 */
function readCfg(root) {
  try {
    const p = join(root, 'config.json');
    if (!existsSync(p)) return mergeConfig({});
    return parseConfig(readFileSync(p, 'utf8'));
  } catch (e) {
    diag(`config.json 读不出来，改用默认值：${e?.message ?? e}`);
    return mergeConfig({});
  }
}

/** 读整库；库不存在 = 空库（还没 onboard 的人也该能连上问一句「库里有什么」）。 */
function readLib(root) {
  try {
    const lib = loadLibrary(root);
    return { items: lib.items ?? [], live: lib.live ?? [], error: null };
  } catch (e) {
    return { items: [], live: [], error: e?.message ?? String(e) };
  }
}

/** 任务卡：`<库根>/work/current-task.md`。不在就返回 ''（单步任务本来就没有卡）。 */
function readTaskBlock(root, cfg) {
  const p = join(root, 'work', 'current-task.md');
  try {
    if (!existsSync(p)) return '';
    let mtimeMs = null;
    try {
      mtimeMs = statSync(p).mtimeMs;
    } catch {
      mtimeMs = null;
    }
    return taskForInject(readFileSync(p, 'utf8'), { mtimeMs, staleHours: cfg.task?.staleHours }) || '';
  } catch {
    return '';
  }
}

// ══════════════════════════════════════════════════════════════
// 三·五、多角色（P4-3 / P4-5）
//
// 这一段是把 src/studio.mjs 里同一套逻辑在 MCP 侧复刻一遍 —— 不是抄代码图省事，
// 而是那边两个函数是模块私有的（`filterByPersonaScope` / `buildPersonaPinnedBlock`），
// 只能从 src/personas.mjs + plugin/lib/pinned.js 的原语重新拼。两边的判断必须逐条一致：
// 同一个角色在 Studio 里读得到的事实，在 MCP 里也必须读得到。
// ══════════════════════════════════════════════════════════════

/**
 * 把外部传进来的 personaId 洗成「一个真的存在的角色」。
 * 缺省/非法 → 默认角色；不存在的自定义角色也回落默认角色
 * （「没这个角色」不该让整轮注入断掉，这与 assembleContext 的取舍相同）。
 * @returns {{id:string, persona:object}}
 */
function resolvePersona(root, personaId) {
  const pid = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  let persona = null;
  try {
    persona = readPersona(root, pid);
  } catch {
    persona = null;
  }
  if (persona) return { id: pid, persona };
  let fallback = null;
  try {
    fallback = readPersona(root, DEFAULT_PERSONA_ID);
  } catch {
    fallback = null;
  }
  return { id: DEFAULT_PERSONA_ID, persona: fallback ?? { id: DEFAULT_PERSONA_ID, shareFacts: true } };
}

/**
 * 角色段（P4-5）：`【角色】名字` + `【角色口吻】`。默认角色返回 ''（改造前一个字不变）。
 * 永久档**不在这里拼** —— 它由 safePinned 单独产出，两处都拼就会同一段话说两遍。
 */
function buildPersonaSegment(personaId, persona) {
  const pid = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  if (pid === DEFAULT_PERSONA_ID) return '';
  const lines = [];
  let name = pid;
  try {
    name = persona?.name || pid;
  } catch {
    name = pid;
  }
  lines.push(`【角色】${name}`);
  let hint = '';
  try {
    hint = resolveVoiceHint(persona);
  } catch {
    hint = '';
  }
  if (hint) lines.push(`【角色口吻】\n（${hint}）`);
  return lines.join('\n\n');
}

// ══════════════════════════════════════════════════════════════
// 四、检索 → 各个块（recall / persona_context 共用这一段）
// ══════════════════════════════════════════════════════════════

/**
 * 跑一次完整召回，返回四个块。
 *
 * 流水线顺序与插件 `buildInjection` **逐条一致**：
 *   retrieve → dedupeItems →（chat 态过滤 work/skill + P2-1 运维词）→ applyQuota → trimByChars → renderBlock
 * 这个顺序不能换：配额是按条数给的，同正文的两个 id 先配额就会白占一个名额
 * （插件那边为此专门写过注释，这里照抄，不另立口径）。
 *
 * 每个块单独 try：叙事坏了不该连累事实，示范坏了不该连累叙事。
 *
 * @param {string} root
 * @param {string} query
 * @param {{k?:number, mode?:'chat'|'work', withExemplars?:boolean, personaId?:string}} [opts]
 * @returns {Promise<{cfg:object, memBlock:string, narrativeBlock:string, exemplarBlock:string, pinnedBlock:string, picked:Array, confidence:string, error:string|null, personaId:string, persona:object}>}
 */
async function buildRecallBlocks(root, query, opts = {}) {
  const cfg = readCfg(root);
  const who = resolvePersona(root, opts.personaId);
  const out = {
    cfg,
    memBlock: '',
    narrativeBlock: '',
    exemplarBlock: '',
    pinnedBlock: '',
    picked: [],
    confidence: 'low',
    error: null,
    personaId: who.id,
    persona: who.persona,
  };

  const lib = readLib(root);
  if (lib.error) out.error = `库读不出来：${lib.error}`;
  if (!lib.items.length) {
    // 空库仍然查一次叙事与 chat 态言行示范：新库或只配了人格锚点时也要能出块
    out.narrativeBlock = safeNarrative(root, query, cfg, 0);
    out.pinnedBlock = safePinned(root, who, cfg, opts, '');
    if (opts.withExemplars && opts.mode === 'chat') {
      out.exemplarBlock = await safeExemplars(root, query, who);
    }
    return out;
  }

  const quota = { ...DEFAULT_QUOTA, ...(cfg.inject ?? {}) };
  // P2-1：chat 态的第二道筛子（正文含系统术语的历史错标条目）。模块缺失 → null = 不筛。
  const isOps = await resolveOpsFilter();
  try {
    // 检索进料先按角色收窄（P4-3）。这**不是配额过滤，是可见性**：
    // retrieve 的置信度闸门是拿参与打分的全部候选算的，别的角色那几条同主题候选
    // 会把 gap 压平、把 top1 拖到 minScore×2 以下，于是一次本来有把握的检索被判 low 返回空数组 ——
    // 下面那道隔离过滤就根本没机会看见条目。默认角色原样返回，进料与改造前完全一致。
    const pool = filterByPersonaScope(lib.items, who.id, who.persona);
    const r = retrieve(pool, query, cfg, Number.isFinite(opts.k) && opts.k > 0 ? { k: Math.floor(opts.k) } : {});
    out.confidence = r.confidence;
    const deduped = cfg.retrieve?.dedupeByHash === false ? r.items : dedupeItems(r.items);
    // 记忆隔离（P4-3）：紧接 dedupeItems 之后、applyQuota 之前 —— 被隔离的条目不该占配额。
    const isolated = filterByPersonaScope(deduped, who.id, who.persona);
    // chat 态：把 work/skill 挡在【想起】之外（P1-1 的判据）。style/life 照常给。
    // P2-1：再挡一道"正文在讲运维内部事"的条目 —— 只看正文，不看 kind（错标恰恰发生在 kind 上）。
    const scoped = opts.mode === 'chat'
      ? isolated.filter((it) => it.kind !== 'work' && it.kind !== 'skill' && isOps?.(it.text) !== true)
      : isolated;
    out.picked = trimByChars(applyQuota(scoped, quota), quota.maxChars);
    out.memBlock = renderBlock(out.picked, r.confidence, { tail: quota.tail }) || '';
  } catch (e) {
    out.error = `检索失败：${e?.message ?? e}`;
    diag(out.error);
  }

  out.narrativeBlock = safeNarrative(root, query, cfg, out.picked.length);
  // 常驻块要在记忆块之后算：dedupePinnedLines 拿 memText 去重（同一句话不必说两遍）。
  out.pinnedBlock = safePinned(root, who, cfg, opts, out.memBlock);

  if (opts.withExemplars && opts.mode === 'chat') {
    out.exemplarBlock = await safeExemplars(root, query, who);
  }
  return out;
}

/**
 * 常驻块：默认角色走原路径（`buildPinnedBlock`，含 MEMORYCORE_PINNED_FILE /
 * memory.pinned / pinnedMaxChars 全部语义）；非默认角色读自己那份 pinned.md。
 * 读坏了只是没有这一段，不抛。
 */
function safePinned(root, who, cfg, opts, memText) {
  try {
    const base = {
      enabled: cfg.memory?.pinned !== false,
      maxChars: cfg.memory?.pinnedMaxChars,
      memText,
      turnMode: opts.mode ?? 'work',
    };
    if (who.id === DEFAULT_PERSONA_ID) {
      // 默认角色的产出必须与改造前逐字一致（p1/p2 契约钉死了块头）。
      return buildPinnedBlock(root, base)?.text || '';
    }
    return buildPersonaPinnedBlock(root, who.id, base);
  } catch (e) {
    diag(`永久档读不出来（本轮没有常驻层）：${e?.message ?? e}`);
    return '';
  }
}

/** 叙事层：`shouldRecallNarrative` 说不查就不查；查坏了也只是没有这一段。 */
function safeNarrative(root, query, cfg, factCount) {
  try {
    if (!shouldRecallNarrative(query, factCount)) return '';
    const maxChars = Math.min(500, cfg.inject?.maxChars ?? DEFAULT_QUOTA.maxChars);
    return recallNarrative(root, query, { maxChars }).block || '';
  } catch (e) {
    diag(`叙事召回失败（本轮没有【那时候】）：${e?.message ?? e}`);
    return '';
  }
}

/** 言行示范：只在 chat 态挂，模块缺失就整段不出（这是增强，不是必需）。 */
async function safeExemplars(root, query, who) {
  const m = await optionalModule('../src/exemplars.mjs');
  const recall = m?.recallExemplars;
  if (typeof recall !== 'function') return '';
  try {
    const exOpts = { fallbackRecent: true };
    // 默认角色**不传** personaId/rhythmHint：产出要与改造前逐字一致（p1/p2 契约钉死了块头）。
    if (who && who.id !== DEFAULT_PERSONA_ID) {
      exOpts.personaId = who.id;
      try {
        exOpts.rhythmHint = resolveVoiceHint(who.persona);
      } catch {
        /* 提示拼不出来就当没有 */
      }
    }
    const r = recall(root, query, exOpts);
    return r?.block || '';
  } catch (e) {
    diag(`言行示范召回失败（本轮没有这一段）：${e?.message ?? e}`);
    return '';
  }
}

// ══════════════════════════════════════════════════════════════
// 五、八个工具
// ══════════════════════════════════════════════════════════════

/** 参数校验：缺必填串就抛，抛出去会被 tools/call 的那层 catch 变成 isError。 */
function needString(v, name) {
  const s = typeof v === 'string' ? v : '';
  if (!s.trim()) throw new Error(`参数 ${name} 必填（非空字符串）`);
  return s;
}

const TOOLS = [
  {
    name: 'memorycore_recall',
    description:
      '从本地人格记忆核检索：事实条目（【想起】）+ 需要时附叙事块（【那时候】），chat 态附言行示范。'
      + '返回可直接拼进 prompt 的文本；空结果也是正常答案，不是错误。传入 sessionId 时遵循该会话的注入开关。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要查什么（用自然语言一句话）' },
        k: { type: 'number', description: '最多几条（缺省走库配置的主题 topK）' },
        mode: {
          type: 'string',
          enum: ['auto', 'chat', 'work'],
          description: '本轮形态；auto = 按 query 自动判（缺省）。chat 态走一级快直觉，work/计划态自动开启二级精确回忆',
        },
        deep: {
          type: 'boolean',
          description: '可选：强制开关二级精确深回忆（1-hop 实体桥接 + raw 原文补证 + 可选二次迭代追问）；不传时 chat 态关、work 态开',
        },
        personaId: {
          type: 'string',
          description: '可选：以哪个角色检索（缺省 default）。带隔离：shareFacts=false 的角色只看得见自己的记忆',
        },
        sessionId: { type: 'string', description: '可选：当前会话 id，用于校验该会话的「注入」开关' },
      },
      required: ['query'],
    },
  },
  {
    name: 'memorycore_assemble',
    description:
      '把一次「回忆」直接组装成可拼进 prompt 的记忆包（organ.assemble）：多 query 合并 → 去重 → 按预算裁剪 → 可选带原文块。'
      + '适合"要给某个场景凑一份上下文"而不是"查一条事实"的场合；只要检索结果就用 memorycore_recall。'
      + '返回 JSON（items/budget/traceId）；render=true 时返回拼好的纯文本。',
    inputSchema: {
      type: 'object',
      properties: {
        queries: {
          type: 'array',
          items: { type: 'string' },
          description: '一个或多个查询（同一个 id 只留最高分那次命中）；也可用 query 传单个字符串',
        },
        query: { type: 'string', description: '单个查询（与 queries 二选一）' },
        personaId: { type: 'string', description: '可选：以哪个角色检索（缺省 default，带隔离）' },
        kind: {
          type: 'string',
          enum: ['work', 'life', 'style', 'skill'],
          description: '可选：只在某个类别里找',
        },
        limit: { type: 'number', description: '可选：每个 query 先取几条候选（缺省 12）' },
        budgetUnits: { type: 'number', description: '可选：记忆包预算（字符单位，缺省 1200，最小 200）' },
        fidelity: {
          type: 'string',
          enum: ['balanced', 'verbatim'],
          description: '可选：verbatim 会带原文证据块（缺省 balanced）',
        },
        render: { type: 'boolean', description: '可选：true 返回拼好的纯文本，否则返回 JSON' },
        header: { type: 'string', description: '可选：render 时放在最前面的一行标题' },
      },
    },
  },
  {
    name: 'memorycore_raw_search',
    description:
      '在**原文层**（raw/ 对话原文）里反查某句话到底是怎么说的。'
      + '精选层装的是抽取过的事实，「暗号是青苔」到那儿可能只剩「取书暗号」—— 要找原话、精确细节、'
      + '或普通记忆召回漏掉了上下文时用这个。命中会带回同会话的前后邻轮，方便看当时在说什么。'
      + '**仅当**用户追问某次聊天的原话、精确细节，或普通记忆召回漏掉上下文时 **按需调用，不要每轮常规闲聊都调**。'
      + '传入 sessionId 时遵循该会话的「注入」开关；不传则全库搜，并自动剔除关闭注入的会话。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '要找的原话/关键词（用自然语言一句话）' },
        limit: { type: 'number', description: '可选：最多几条命中（缺省 5）' },
        contextTurns: { type: 'number', description: '可选：每条命中前后各带几条同会话的上下文（缺省 1）' },
        sessionId: {
          type: 'string',
          description: '可选：只在这个会话里搜，并校验该会话的「注入」开关；缺省 = 全库搜（自动剔除关闭注入的会话）',
        },
        personaId: {
          type: 'string',
          description: '可选：按角色隔离检索该角色私有原文通道（personas/<id>/raw/）；缺省 = default 公共原文层',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'memorycore_remember',
    description:
      '往记忆核写一条。一条只装一件事。走完整写路径（发号 → 四道闸 → 回读校验），重复/近重复会被拒并告知像哪条。'
      + '传入 sessionId 时遵循该会话的「采集」开关。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要记的事，一句话说清' },
        kind: { type: 'string', enum: KINDS, description: '类别，缺省 work' },
        tags: { type: 'array', items: { type: 'string' }, description: '几个关键词，方便以后被想起来' },
        source: { type: 'string', description: '这条从哪来（如 mcp:some-host），写进条目便于追溯' },
        personaId: {
          type: 'string',
          description: '可选：这条属于哪个角色（缺省 default）。非默认角色会自动追加 persona:<id> 标签',
        },
        sessionId: { type: 'string', description: '可选：当前会话 id，用于校验该会话的「采集」开关' },
      },
      required: ['text'],
    },
  },
  {
    name: 'memorycore_persona_context',
    description:
      '一步拿到完整人格上下文包：永久档（【永久档】）→ 任务卡（【当前任务】）→ 召回记忆（【想起】）'
      + '→ 叙事（【那时候】）→ chat 态的言行示范。给宿主在开轮时一次性取用。传入 sessionId 时遵循该会话的注入开关。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '这一轮用户那句真话' },
        turnMode: {
          type: 'string',
          enum: ['auto', 'chat', 'work'],
          description: '这一轮是干活还是闲聊；auto = 自动判（缺省）',
        },
        sessionId: { type: 'string', description: '可选：当前会话 id，用于校验该会话的「注入」开关' },
        personaId: {
          type: 'string',
          description: '可选：以哪个角色的人格包出（缺省 default）。带隔离：独立角色只看得见自己的记忆',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'memorycore_personas',
    description:
      '多角色（人格）管理。list = 列全部角色（default 永远第一）；get = 看一个角色（画像 + 永久档 + 实际生效的口吻提示）；'
      + 'save = 新建/更新角色（可一次带 pinnedText 写永久档）；delete = 删一个角色（default 不许删）；'
      + 'presets = 四套活人感预设。每个角色有独立永久档与记忆隔离（shareFacts=false 连全局事实都读不到）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'get', 'save', 'delete', 'presets'],
          description: '操作类型：list / get / save / delete / presets',
        },
        id: {
          type: 'string',
          description: '角色 id（action=get/save/delete 时必填）：小写字母数字开头，含 _ - ，≤40 位',
        },
        name: { type: 'string', description: 'action=save 可选：角色名（如「架构导师」）' },
        userTitle: { type: 'string', description: 'action=save 可选：怎么称呼使用者（如「教练」）' },
        assistantTitle: { type: 'string', description: 'action=save 可选：这个角色自称什么' },
        shareFacts: {
          type: 'boolean',
          description: 'action=save 可选：false = 记忆完全独立（全局事实也读不到）；缺省 true = 共享客观事实',
        },
        voicePreset: {
          type: 'string',
          enum: VOICE_PRESETS.map((p) => p.id),
          description: 'action=save 可选：口吻预设（presets 动作可查全部）',
        },
        rhythmHint: { type: 'string', description: 'action=save 可选：自己写的节奏提示（优先于预设）' },
        antiAiRules: {
          type: 'array',
          items: { type: 'string' },
          description: 'action=save 可选：反 AI 味规条，如 ["结论先行","禁用空洞夸奖"]',
        },
        pinnedText: {
          type: 'string',
          description: 'action=save 可选：这个角色的永久档全文（写进 personas/<id>/pinned.md）',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'memorycore_session_flags',
    description:
      '查看或切换会话级【采集 collect（录入数据）】与【注入 inject（提取数据）】开关，与 DSH 插件、CLI、Web 工作台共享 memory/session-flags.json。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'clear', 'list'], description: '操作类型：get / set / clear / list' },
        sessionId: { type: 'string', description: '目标会话 id（action=get/set/clear 时必填）' },
        collect: { type: 'boolean', description: 'action=set 时可选：true=开启采集，false=关闭采集' },
        inject: { type: 'boolean', description: 'action=set 时可选：true=开启注入，false=关闭注入' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memorycore_explain',
    description: '解释某一条记忆为什么被召回/为什么落选：切词、df/idf、各分项贡献、排名与结论。只读诊断。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '当时用的那句查询' },
        id: { type: 'string', description: '要诊断的条目 id，如 n0123' },
      },
      required: ['query', 'id'],
    },
  },
  {
    name: 'memorycore_ledger',
    description: '记忆库体检账本：注入成本（平均/最大字数）、库健康（活/死条数）、原文归档、引用归因。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'memorycore_habit',
    description: '习惯层：每轮必带的「触发条件 → 动作」硬规矩（列 / 加 / 删）。默认角色写 <库根>/habits.md，其他角色 personas/<id>/habits.md；硬上限 20 条 / 600 字，超了**写入会被拒并说明原因**，不会静默截尾。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove'], description: '操作类型：list / add / remove' },
        personaId: { type: 'string', description: '角色 id（省略 = default）' },
        scope: { type: 'string', enum: ['all', 'chat', 'work'], description: 'action=add 时可选：生效场景，默认 all' },
        text: { type: 'string', description: 'action=add 时必填：习惯正文（一句话，不能换行）' },
        index: { type: 'number', description: 'action=remove：删第几条（从 1 起）' },
        match: { type: 'string', description: 'action=remove：删掉正文里含这个词的所有条' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memorycore_skill',
    description:
      '专业记忆皮层（单大脑按需挂载/沉淀专业领域知识，与个人记忆物理隔离）。'
      + '当主脑认为当前任务需要额外专业技能知识时调 mount 挂载（支持多技能如 coding+paper），'
      + '有新的专业规范/踩坑结论时调 add 存入对应技能库而不污染个人日常记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'mount', 'add', 'save'], description: 'list 列出 / mount 按需挂载检索 / add 写入专业知识 / save 新建更新技能皮层' },
        skillId: { type: 'string', description: '技能 id（mount 时支持 + 号多挂，如 coding+paper）' },
        query: { type: 'string', description: 'action=mount 时：当前专业任务问题' },
        text: { type: 'string', description: 'action=add 时必填：一条专业知识或踩坑结论' },
        name: { type: 'string', description: 'action=save 时：技能显示名' },
        keywords: { type: 'array', items: { type: 'string' }, description: 'action=save 时：自动触发关键词列表' },
        preferredModel: { type: 'string', description: 'action=save 时：可选 ModelHub 专长模型别名（如 chat-pro）' },
        rulesText: { type: 'string', description: 'action=save 时：该专业领域的精简核心规范' },
      },
      required: ['action'],
    },
  },
  {
    name: 'memorycore_ecosystem',
    description:
      '查看 MemoryCore 生态部署进度、本地网关地址（http://127.0.0.1:3737/）与各附属器官安装状态，或在用户明确确认后按需安装/更新/挂载附属器官（context-governor / affect-organ / corpus-organ / modelhub / channel-organ）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'install', 'update', 'mount', 'unmount'],
          description: 'status（默认）：只读查看 3 步部署引导与缺失器官；install/update/mount/unmount：仅在用户明确要求时执行按需安装或挂载',
        },
        component: {
          type: 'string',
          description: 'action 非 status 时必填：组件 id（如 context-governor / affect-organ / corpus-organ / modelhub / channel-organ）',
        },
      },
    },
  },
];

/**
 * 工具实现表。每个都返回**要回给调用方的文本**；失败就抛，由 tools/call 兜成 isError。
 * @type {Record<string, (args:object) => Promise<string>|string>}
 */
const HANDLERS = {
  async memorycore_recall(args = {}) {
    const query = needString(args.query, 'query');
    const sid = normalizeSessionId(args.sessionId);
    if (sid && !injectAllowed(ROOT, sid)) {
      return `（会话 ${sid} 的「注入」开关已关闭，本次不提取记忆。如需开启请调用 memorycore_session_flags。）`;
    }
    const mode = await resolveMode(args.mode, query);
    const wantDeep = typeof args.deep === 'boolean' ? args.deep : mode === 'work';
    if (wantDeep) {
      const cfg = readCfg(ROOT);
      const lib = readLib(ROOT);
      if (lib.error) throw new Error(`库读不出来：${lib.error}`);
      const who = resolvePersona(ROOT, args.personaId);
      const pool = filterByPersonaScope(lib.items, who.id, who.persona);
      const isIsolated = who.id !== DEFAULT_PERSONA_ID && who.persona?.shareFacts === false;
      const dr = await deepRecall(ROOT, pool, query, cfg, {
        topK: Number.isFinite(Number(args.k)) && Number(args.k) > 0 ? Number(args.k) : undefined,
        turnMode: mode,
        deep: true,
        allowRaw: true,
        personaId: who.id,
        includeSharedRaw: !isIsolated,
      });
      const quota = { ...DEFAULT_QUOTA, ...(cfg.inject ?? {}) };
      const mult = Math.max(1, Math.min(2.5, Number(cfg.retrieve?.deepRecall?.budgetMultiplier) || 1.5));
      const deduped = cfg.retrieve?.dedupeByHash === false ? dr.items : dedupeItems(dr.items);
      const picked = trimByChars(applyQuota(deduped, quota), Math.round((quota.maxChars || 1000) * mult));
      const memBlock = renderBlock(picked, dr.confidence, { tail: quota.tail, includeEvidence: true }) || '';
      const narrativeBlock = isIsolated ? '' : safeNarrative(ROOT, query, cfg, picked.length);
      const parts = [memBlock, dr.rawEvidenceBlock, narrativeBlock].filter(Boolean);
      return parts.length ? parts.join('\n\n') : '（库里没有找到相关记忆或叙事。空结果是正常答案。）';
    }
    const r = await buildRecallBlocks(ROOT, query, {
      k: Number(args.k),
      mode,
      withExemplars: true,
      personaId: args.personaId,
      // chat 态才要言行示范；work 态不挂
    });
    const parts = [r.memBlock, r.narrativeBlock, r.exemplarBlock].filter(Boolean);
    if (r.error && !parts.length) throw new Error(r.error);
    // 空结果是正常答案：说清楚"库里没有"比抛错有用，也不会让宿主以为服务器挂了
    return parts.length ? parts.join('\n\n') : '（库里没有找到相关记忆或叙事。空结果是正常答案。）';
  },

  /**
   * 记忆包组装（organ.assemble）：一次给一组 query，拿回已经按预算裁好、
   * 可直接拼进 prompt 的记忆块。和 recall 的分工是"凑上下文" vs "查一条"。
   */
  async memorycore_assemble(args = {}) {
    const rawQ = args.queries ?? args.query;
    const queries = (Array.isArray(rawQ) ? rawQ : [rawQ]).map((q) => String(q ?? '').trim()).filter(Boolean);
    if (!queries.length) throw new Error('memorycore_assemble 需要至少一个非空 query/queries');

    let organ;
    try {
      organ = await import('../src/organ.mjs');
    } catch (e) {
      throw new Error(`记忆器官模块不可用：${e?.message ?? e}`);
    }
    if (typeof organ.openMemoryOrgan !== 'function') {
      throw new Error('记忆器官模块缺少 openMemoryOrgan（src/organ.mjs 版本不匹配）');
    }

    const api = organ.openMemoryOrgan(ROOT, {});
    const res = api.assemble({
      queries,
      personaId: args.personaId,
      kind: args.kind,
      limit: Number(args.limit ?? args.k),
      budgetUnits: Number(args.budgetUnits ?? args.budget),
      fidelity: args.fidelity,
      render: Boolean(args.render),
      header: args.header,
    });
    if (!res || res.ok === false) throw new Error(res?.error ?? 'assemble 失败');
    if (args.render) return String(res.text ?? '');
    return JSON.stringify(res, null, 2);
  },

  /**
   * 原文层反查（P5）。隐私闸的两个方向都在这里，**顺序不能反**：
   *   ① 给了 sessionId → 先查注入开关，关了**立刻拒**，绝不"先搜出来再过滤"
   *      （结果一旦进了内存/日志/返回值，泄露就已经发生了）；
   *   ② 没给 sessionId → 全库搜，然后整条剔除「注入=关」的会话的命中。
   * 任何情况下都返回文本，空结果也返回一句话（空字符串对调用方毫无信息量）。
   */
  memorycore_raw_search(args = {}) {
    const query = needString(args.query, 'query');
    const sid = normalizeSessionId(args.sessionId);

    // ① 指定会话：先过闸，再搜 —— 拒的时候连盘都不碰
    if (sid && !injectAllowed(ROOT, sid)) {
      return `（会话 ${sid} 的「注入」开关已关闭，本次不检索原文。如需开启请调用 memorycore_session_flags。）`;
    }

    const who = args.personaId ? resolvePersona(ROOT, args.personaId) : null;
    const rawPersonaId = who && who.id !== DEFAULT_PERSONA_ID ? who.id : undefined;
    const includeShared = Boolean(rawPersonaId && who.persona?.shareFacts !== false);

    const r = searchRaw(ROOT, query, {
      limit: args.limit == null ? undefined : Number(args.limit),
      contextTurns: args.contextTurns == null ? undefined : Number(args.contextTurns),
      sessionId: sid || undefined,
      personaId: rawPersonaId,
      includeShared,
    });
    let hits = Array.isArray(r?.hits) ? r.hits : [];

    // ② 全库搜：整条剔除关闭注入的会话。按会话缓存判定结果，别对每条命中都读一次 flags 文件。
    if (!sid) {
      const verdict = new Map();
      hits = hits.filter((h) => {
        const s = String(h?.sessionId ?? '');
        if (!s) return true;
        if (!verdict.has(s)) verdict.set(s, injectAllowed(ROOT, s));
        return verdict.get(s);
      });
    }

    if (!hits.length) return `（在原文层没有找到关于「${query}」的记录。这层只存对话原文，没命中不代表库里没这条记忆。）`;

    const blocks = hits.map((h) => {
      const lines = [`[${h.sessionId} ${h.ts} ${h.role}]`, h.text];
      // 邻轮是"当时到底在说什么"的关键，有就带出来；正文里已经有的不重复贴
      const ctx = (label, arr) => {
        const list = Array.isArray(arr) ? arr : [];
        if (!list.length) return;
        lines.push(`  ${label}：${list.map((c) => `${c.role}「${c.text}」`).join(' / ')}`);
      };
      ctx('前', h.before);
      ctx('后', h.after);
      return lines.join('\n');
    });

    const tail = r?.truncated ? '\n\n（结果已按预算截断；要更早的原文请缩小关键词或加 sessionId。）' : '';
    return `${blocks.join('\n\n')}${tail}`;
  },

  memorycore_remember(args = {}) {
    const text = needString(args.text, 'text');
    const sid = normalizeSessionId(args.sessionId);
    if (sid && !collectAllowed(ROOT, sid)) {
      throw new Error(`未写入：会话 ${sid} 的「采集」开关已关闭（不录入数据）。如需录入请先开启采集开关。`);
    }
    const kind = args.kind == null ? 'work' : String(args.kind);
    if (!KINDS.includes(kind)) throw new Error(`kind 必须是 ${KINDS.join(' / ')} 之一，收到：${kind}`);
    // 角色归属（P4-5）：非默认角色写进来的条目自动打上 persona:<id>，
    // 隔离规则就靠这一个标签分流。调用方自己的 tags 原样保留，只追加、不覆盖。
    const pid = normalizePersonaId(args.personaId) || DEFAULT_PERSONA_ID;
    const given = Array.isArray(args.tags) ? args.tags.filter((t) => typeof t === 'string' && t.trim()) : [];
    let tags = given.length ? given : undefined;
    if (pid !== DEFAULT_PERSONA_ID) {
      const tag = personaTagOf(pid);
      if (!given.includes(tag)) tags = [...given, tag];
    }
    const source = args.source == null ? undefined : String(args.source);

    // 自愈（P6）：库根整个不存在时（刚接上的客户端就这状态），先把目录建出来再写。
    // writeNode 自己会建到 nodes/ 这一层，但它拿锁要的是**已存在的 nodes 目录** ——
    // 缺了那一步就会以 busy 收场，而这个错误对人来说毫无意义（"我什么都没开"）。
    try {
      mkdirSync(join(ROOT, 'nodes'), { recursive: true });
    } catch (e) {
      throw new Error(`未写入：建不了库目录 ${join(ROOT, 'nodes')}（${e?.message ?? e}）。请检查路径是否可写。`);
    }

    const w = writeNode(ROOT, { text, ...(args.kind == null ? {} : { kind }), ...(tags ? { tags } : {}), ...(source ? { source } : {}) });
    if (w.ok) {
      return [
        `已写入 ${w.id}　[${w.item?.kind ?? kind}]${Array.isArray(w.item?.tags) && w.item.tags.length ? ` #${w.item.tags.join(' #')}` : ''}`,
        String(w.item?.text ?? text),
        ...(w.warn ? [`（提醒：${w.warn === 'too-long' ? '这条超过 300 字，该拆了' : w.warn}）`] : []),
        ...(w.threat ? [`（提醒：命中威胁模式 ${w.threat.hits?.join(', ') ?? ''}，已标记 threatWarn）`] : []),
      ].join('\n');
    }
    if (w.reason === 'duplicate') {
      throw new Error(`未写入：和 ${w.nearest?.item?.id ?? '库里某条'} 完全重复（sha1 指纹相同）。`);
    }
    if (w.reason === 'near-duplicate') {
      const n = w.nearest;
      throw new Error(
        `未写入：和 ${n?.item?.id ?? '库里某条'} 太像（Jaccard ${Number(n?.jaccard ?? 0).toFixed(2)} ≥ 阈值）。`
        + `真新事实就改写法；确实是同一件事的更新就带上 supersedes。\n原条：${String(n?.item?.text ?? '').slice(0, 120)}`,
      );
    }
    if (w.reason === 'threat') {
      throw new Error(`未写入：命中威胁模式（${w.threat?.hits?.join(', ') ?? '高危'}）—— 这条像注入/覆盖指令，拒写。`);
    }
    if (w.reason === 'busy') {
      throw new Error(`未写入：拿不到写锁（${w.error?.message ?? 'busy'}）。稍后重试。`);
    }
    throw new Error(`未写入：${w.error?.message ?? w.reason ?? '未知原因'}`);
  },

  async memorycore_persona_context(args = {}) {
    const query = needString(args.query, 'query');
    const sid = normalizeSessionId(args.sessionId);
    if (sid && !injectAllowed(ROOT, sid)) {
      return `（会话 ${sid} 的「注入」开关已关闭，本次不提取人格上下文。如需开启请调用 memorycore_session_flags。）`;
    }
    const mode = await resolveMode(args.turnMode, query);
    const r = await buildRecallBlocks(ROOT, query, { mode, withExemplars: true, personaId: args.personaId });

    // 常驻层由 buildRecallBlocks 里的 safePinned 产好（默认角色走原路径、
    // 非默认角色读自己那份 pinned.md），并且已经拿【想起】去过重 —— 这里直接用。
    const personaBlock = buildPersonaSegment(r.personaId, r.persona);
    const taskBlock = readTaskBlock(ROOT, r.cfg);
    let recentCrossBlock = '';
    try {
      recentCrossBlock = recallRecentCrossSession(ROOT, { currentSessionId: sid }).block || '';
    } catch {
      recentCrossBlock = '';
    }
    // 醒来感知（P5）：纯本地零成本。规则、阈值、字符预算全在 src/wakeup.mjs 里，
    // 这里只负责"拿不到就空着" —— 上下文组装不许因为这一段挂掉。
    let wakeupBlock = '';
    try {
      wakeupBlock = buildWakeupBlock(ROOT, { currentSessionId: sid }).text || '';
    } catch {
      wakeupBlock = '';
    }
    // 拼装顺序与插件 / Studio 一致：
    // 永久档 → 角色段（名字+口吻）→ 醒来感知 → 任务卡 → 记忆 → 跨会话刚聊过 → 叙事 → 言行示范
    // 醒来感知排在任务卡**之前**：它是"刚睁眼"的信息，说的是"离上次隔了多久、那会儿在干什么"，
    // 得先有这个底色，后面的具体任务才接得上。
    const parts = [r.pinnedBlock, personaBlock, wakeupBlock, taskBlock, r.memBlock, recentCrossBlock, r.narrativeBlock, r.exemplarBlock].filter(Boolean);
    if (!parts.length) {
      if (r.error) throw new Error(r.error);
      return `（这个库里还没有可注入的内容。库根：${ROOT}）`;
    }
    return parts.join('\n\n');
  },

  /**
   * 多角色管理（P4-5）。五个动作全是 src/personas.mjs 的薄壳 —— 这里不留任何自己的规则，
   * 否则「同一个角色在 MCP / CLI / Studio 表现不一致」就是迟早的事。
   * 失败一律 throw（由 tools/call 兜成 isError），不返回"看起来成功"的文本。
   */
  memorycore_personas(args = {}) {
    const action = needString(args.action, 'action');
    if (action === 'presets') return JSON.stringify(VOICE_PRESETS, null, 2);

    if (action === 'list') return JSON.stringify(listPersonas(ROOT), null, 2);

    if (action === 'get') {
      const id = needString(args.id, 'id');
      const pid = normalizePersonaId(id);
      if (!pid) throw new Error(`角色 id 不合法：只允许小写字母数字开头，含 _ - ，最长 40 位（收到：${id}）`);
      const persona = readPersona(ROOT, pid);
      if (!persona) throw new Error(`没有这个角色：${pid}（先用 action=list 看看现有的）`);
      const pinnedText = readPersonaPinned(ROOT, pid);
      const voiceHint = resolveVoiceHint(persona);
      return JSON.stringify({ ...persona, pinnedText, voiceHint }, null, 2);
    }

    if (action === 'save') {
      const id = needString(args.id, 'id');
      const pid = normalizePersonaId(id);
      if (!pid) throw new Error(`角色 id 不合法：只允许小写字母数字开头，含 _ - ，最长 40 位（收到：${id}）`);
      if (args.voicePreset != null && !VOICE_PRESETS.some((p) => p.id === args.voicePreset)) {
        throw new Error(`不认识的口吻预设：${args.voicePreset}。可选：${VOICE_PRESETS.map((p) => p.id).join(' / ')}`);
      }
      // pinnedText 只在真给了字符串时才带：不带就该保留原来的永久档，而不是清空。
      const patch = {
        id: pid,
        ...(typeof args.name === 'string' && args.name.trim() ? { name: args.name } : {}),
        ...(typeof args.userTitle === 'string' && args.userTitle.trim() ? { userTitle: args.userTitle } : {}),
        ...(typeof args.assistantTitle === 'string' && args.assistantTitle.trim() ? { assistantTitle: args.assistantTitle } : {}),
        ...(typeof args.voicePreset === 'string' && args.voicePreset.trim() ? { voicePreset: args.voicePreset } : {}),
        ...(typeof args.rhythmHint === 'string' ? { rhythmHint: args.rhythmHint } : {}),
        ...(typeof args.shareFacts === 'boolean' ? { shareFacts: args.shareFacts } : {}),
        ...(Array.isArray(args.antiAiRules) ? { antiAiRules: args.antiAiRules.filter((s) => typeof s === 'string' && s.trim()) } : {}),
        ...(typeof args.pinnedText === 'string' ? { pinnedText: args.pinnedText } : {}),
      };
      const r = savePersona(ROOT, patch);
      if (!r.ok) throw new Error(`没保存角色 ${pid}：${r.error}`);
      return `已保存角色 ${r.persona.id}　${r.persona.name}（记忆${r.persona.shareFacts === false ? '完全独立' : '共享客观事实'}；预设 ${r.persona.voicePreset}）`;
    }

    if (action === 'delete') {
      const id = needString(args.id, 'id');
      const pid = normalizePersonaId(id);
      if (!pid) throw new Error(`角色 id 不合法：只允许小写字母数字开头，含 _ - ，最长 40 位（收到：${id}）`);
      const r = deletePersona(ROOT, pid);
      if (!r.ok) throw new Error(`删不掉 ${pid}：${r.error}`);
      return r.removed ? `已删除角色 ${r.id}` : `角色 ${r.id} 本来就没有目录（无事可做）`;
    }

    throw new Error(`action 必须是 list / get / save / delete / presets 之一，收到：${action}`);
  },

  /**
   * 习惯层（P9）：四个入口里的第三个，判定照样全在 src/habits.mjs（上限、隔离、原子写）。
   *
   * 两条与别处一致的口径：
   *   · 角色 id 给了但不合法 —— **throw**，不回落默认角色（读错库少几条规矩，写错库是改错别人的库）；
   *   · 超限在**读**这里照原样全给 + 末尾一句 ⚠；写入被拒由 addHabit 自己给原因，我这里只负责抛。
   */
  memorycore_habit(args = {}) {
    const action = needString(args.action, 'action');
    const rawPid = typeof args.personaId === 'string' ? args.personaId.trim() : '';
    if (rawPid && !normalizePersonaId(rawPid)) {
      throw new Error(`角色 id 不合法：只允许小写字母数字开头，含 _ - ，最长 40 位（收到：${rawPid}）`);
    }
    const pid = normalizePersonaId(rawPid) || DEFAULT_PERSONA_ID;

    if (action === 'list') {
      const list = listHabits(ROOT, { personaId: pid });
      if (!list.ok) throw new Error(`习惯层读不出来：${list.error}`);
      // 结构化回给模型（scope / index / overLimit / warn 都在里面），别让人从排版里猜
      return JSON.stringify(
        {
          personaId: pid,
          path: list.path,
          count: list.count,
          chars: list.chars,
          maxItems: list.maxItems,
          maxChars: list.maxChars,
          overLimit: list.overLimit,
          warn: list.warn,
          items: list.items.map((it) => ({ index: it.index, scope: it.scope, text: it.text })),
        },
        null,
        2,
      );
    }

    if (action === 'add') {
      const text = needString(args.text, 'text');
      const r = addHabit(ROOT, { text, scope: args.scope, personaId: pid });
      if (!r.ok) throw new Error(r.error);
      return `已加入习惯（${r.personaId} 第 ${r.item.index} 条）：${r.item.text}　现 ${r.count}/${r.maxItems} 条 / ${r.chars}/${r.maxChars} 字`;
    }

    if (action === 'remove') {
      const hasIdx = args.index != null && String(args.index).trim() !== '';
      const hasMatch = typeof args.match === 'string' && args.match.trim() !== '';
      if (!hasIdx && !hasMatch) throw new Error('action=remove 时必须提供 index（第几条，从 1 起）或 match（正文关键词）');
      const r = removeHabit(ROOT, {
        index: hasIdx ? args.index : undefined,
        match: hasMatch ? args.match : undefined,
        personaId: pid,
      });
      if (!r.ok) throw new Error(r.error);
      const gone = r.removedItems.map((it) => `[${it.scope}] ${it.text}`).join('；');
      return `已删除 ${r.removed} 条习惯：${gone}　现剩 ${r.count} 条 / ${r.chars} 字`;
    }

    throw new Error(`action 必须是 list / add / remove 之一，收到：${action}`);
  },

  memorycore_skill(args = {}) {
    const action = needString(args.action, 'action');
    if (action === 'list') {
      const list = listSkillPacks(ROOT);
      return JSON.stringify({ count: list.length, skills: list }, null, 2);
    }
    if (action === 'mount') {
      const sk = recallSkillCortex(ROOT, String(args.query || ''), {
        skills: args.skillId || '',
        turnMode: 'work',
        autoDetect: !args.skillId,
      });
      if (!sk.block) return '（未命中或尚未配置对应专业技能皮层。）';
      const routeNote = sk.modelRoute ? `\n\n（建议专长模型路由：${sk.modelRoute.model}）` : '';
      return `${sk.block}${routeNote}`;
    }
    if (action === 'add') {
      const skillId = needString(args.skillId, 'skillId');
      const text = needString(args.text, 'text');
      const r = addSkillKnowledge(ROOT, skillId, { text, tags: args.tags });
      if (!r.ok) throw new Error(r.error);
      return `已存入专业皮层 [${r.skillId}]（${r.id}，与个人日常记忆隔离）：${r.item?.text || text}`;
    }
    if (action === 'save') {
      const id = needString(args.skillId, 'skillId');
      const r = saveSkillPack(ROOT, {
        id,
        name: args.name,
        keywords: args.keywords,
        preferredModel: args.preferredModel,
        rulesText: args.rulesText,
      });
      if (!r.ok) throw new Error(r.error);
      return `已保存专业皮层：${r.skill.id}（${r.skill.name}${r.skill.preferredModel ? `，专长模型=${r.skill.preferredModel}` : ''}）`;
    }
    throw new Error(`action 必须是 list / mount / add / save 之一，收到：${action}`);
  },

  memorycore_session_flags(args = {}) {
    const action = needString(args.action, 'action');
    const defs = getFlagDefaults(ROOT);
    if (action === 'list') {
      const rows = listSessions(ROOT);
      const head = `默认策略：采集=${defs.collect ? '开' : '关'}，注入=${defs.inject ? '开' : '关'}｜已显式记录 ${rows.length} 个会话`;
      if (!rows.length) return head;
      return `${head}\n` + rows.map((r) => `- ${r.sessionId}  采集=${r.collect ? '开' : '关'}  注入=${r.inject ? '开' : '关'}  (${r.updatedAt || '-'})`).join('\n');
    }
    const sid = normalizeSessionId(args.sessionId);
    if (!sid) throw new Error(`action=${action} 时必须提供有效的 sessionId`);
    if (action === 'get') {
      const st = readSession(ROOT, sid);
      return `会话 ${sid}：采集=${st.collect ? '开' : '关'}，注入=${st.inject ? '开' : '关'}（${st.known ? `显式记录于 ${st.updatedAt ?? '?'}` : '走默认策略'}）`;
    }
    if (action === 'set') {
      const out = setSession(ROOT, sid, {
        ...(typeof args.collect === 'boolean' ? { collect: args.collect } : {}),
        ...(typeof args.inject === 'boolean' ? { inject: args.inject } : {}),
      });
      if (!out.ok) throw new Error(out.error);
      return `已更新会话 ${sid}：采集=${out.state.collect ? '开' : '关'}，注入=${out.state.inject ? '开' : '关'}`;
    }
    if (action === 'clear') {
      const out = clearSession(ROOT, sid);
      if (!out.ok) throw new Error(out.error);
      return `已清除会话 ${sid} 的显式开关，恢复默认策略（采集=${out.state.collect ? '开' : '关'}，注入=${out.state.inject ? '开' : '关'}）`;
    }
    throw new Error(`不支持的 action：${action}（可用：get / set / clear / list）`);
  },

  memorycore_explain(args = {}) {
    const query = needString(args.query, 'query');
    const id = needString(args.id, 'id');
    const cfg = readCfg(ROOT);
    const lib = readLib(ROOT);
    if (lib.error) throw new Error(`库读不出来：${lib.error}`);
    const r = explainRecall(lib.items, query, id, cfg, {});
    return formatExplain(r);
  },

  async memorycore_ledger() {
    const m = await optionalModule('../src/ledger.mjs');
    const build = m?.buildLedger;
    const format = m?.formatLedger;
    if (typeof build !== 'function' || typeof format !== 'function') {
      throw new Error('账本模块还没就绪（src/ledger.mjs 无法加载）。这是依赖缺失，不是你的库坏了。');
    }
    return format(build(ROOT));
  },

  async memorycore_ecosystem(args = {}) {
    const action = typeof args.action === 'string' && args.action.trim() ? args.action.trim() : 'status';
    if (action === 'status') {
      const eco = await listEcosystem({ dir: ROOT });
      const ob = eco.onboarding;
      const lines = [
        '🧭 **MemoryCore 快速部署与按需选装引导**',
        `- 本地网关可视化面板：${ob.studioUrl}（点「通用客户端接入」可一键点选安装与挂载）`,
        `- 透明 OpenAI 反代：${ob.proxyUrl}`,
        `- 当前记忆库目录：${ob.memoryDir}`,
        '',
        '**3 步部署状态**：',
        ...ob.steps.map((s) => `- ${s.done ? '✅' : '👉'} 第 ${s.step} 步 · ${s.title}：${s.summary}`),
        '',
        '**附属器官按需选装清单**（不必全装，需要哪项再装哪项）：',
        ...ob.recommendedOnDemand.map((c) => {
          const st = c.installed
            ? (c.organMountable ? (c.mounted ? '已安装·已挂载' : '已安装·未挂载') : (c.online ? '已安装·在线' : '已安装·离线'))
            : '未安装';
          return `- **${c.name}**（${c.role}）[${st}]：${c.whenNeeded}`;
        }),
        '',
        '提示：你可以直接引导用户打开本地网关界面点「一键安装」，或在用户确认需要某个组件后调用 `memorycore_ecosystem(action="install", component="<id>")` 代为安装并自动挂载。',
      ];
      return lines.join('\n');
    }
    const component = needString(args.component, 'component');
    const res = await executeEcosystemAction(component, action, { dir: ROOT, autoMount: true });
    if (!res.ok) throw new Error(res.error || `${component} ${action} 失败`);
    return [
      `✅ ${component} ${action} 完成`,
      res.note ? `- 说明：${res.note}` : '',
      res.dir ? `- 目录：${res.dir}` : '',
      res.startCmd ? `- 启动命令：${res.startCmd}` : '',
    ].filter(Boolean).join('\n');
  },
};

// ══════════════════════════════════════════════════════════════
// 六、JSON-RPC 2.0（stdio，一行一个对象）
// ══════════════════════════════════════════════════════════════

const RPC_ERRORS = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
};

/** 只往 stdout 写一行 JSON。**除了这里，全进程不许有第二个 stdout 写入点。** */
function send(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

/** 工具结果：成功 `content`，失败 `isError`（**协议层的成功**，只是这一次工具调用失败）。 */
function toolText(text) {
  return { content: [{ type: 'text', text: String(text) }] };
}
function toolError(text) {
  return { isError: true, content: [{ type: 'text', text: String(text) }] };
}

/**
 * 处理一条报文，返回响应对象；返回 `null` = 不回包（notification）。
 *
 * @param {any} msg 已 JSON.parse 的对象
 * @returns {object|null}
 */
async function dispatch(msg) {
  // notification（无 id 字段）**一律不回包** —— 包括 notifications/initialized：
  // 回了就是协议违规，宿主会把一次正常握手判成错误。
  // ⚠ 判据必须是 `'id' in msg` 而不是 `msg.id != null`：`id: 0` 是合法请求。
  const isNotification = !msg || typeof msg !== 'object' || !('id' in msg);
  const id = isNotification ? null : msg.id;

  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    if (isNotification) return null;
    return fail(id, RPC_ERRORS.INVALID_REQUEST, '不是合法的 JSON-RPC 2.0 请求（需要 jsonrpc:"2.0" + method）');
  }

  const method = msg.method;
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};

  try {
    switch (method) {
      case 'initialize': {
        const personaHint = STARTUP.hasExplicitPersona
          ? `\n当前 MCP 服务端已绑定默认角色：${SERVER_DEFAULT_PERSONA}${SERVER_LOCK_PERSONA ? '（硬锁定，不可切换）' : ''}，调用各记忆工具时无需再传 personaId。`
          : '';
        return isNotification ? null : ok(id, {
          protocolVersion: params.protocolVersion || PROTOCOL_VERSION,
          // prompts 也一并声明：宿主看到它才会去列提示词，人才能在菜单里点到
          // 「无感协作」和「开场醒来」这两个动作。
          capabilities: { tools: {}, prompts: {} },
          serverInfo: SERVER_INFO,
          instructions: `${INSTRUCTIONS}${personaHint}`,
        });
      }

      case 'ping':
        return isNotification ? null : ok(id, {});

      case 'prompts/list':
        return isNotification ? null : ok(id, { prompts: PROMPTS });

      case 'prompts/get': {
        const pname = typeof params.name === 'string' ? params.name : '';
        const known = PROMPTS.some((p) => p.name === pname);
        if (!known) {
          // 找不到提示词是**参数错**（-32602），不是"方法不支持" —— 宿主据此提示人换个名字，
          // 而不是以为这个服务根本没有提示词能力。
          return isNotification
            ? null
            : fail(id, RPC_ERRORS.INVALID_PARAMS, `未知提示词：${pname || '(空)'}。可用：${PROMPTS.map((p) => p.name).join(', ')}`);
        }
        const pargs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const desc = PROMPTS.find((p) => p.name === pname)?.description || '';
        return isNotification
          ? null
          : ok(id, {
            description: desc,
            // 正文交给 user 角色：它不是"助手说了什么"，而是**给模型的一条指令**。
            messages: [{ role: 'user', content: { type: 'text', text: buildPromptText(pname, pargs) } }],
          });
      }

      case 'tools/list':
        return isNotification ? null : ok(id, { tools: TOOLS });

      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const rawArgs = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        const handler = Object.hasOwn(HANDLERS, name) ? HANDLERS[name] : null;
        if (!handler) {
          const text = `未知工具：${name || '(空)'}。可用：${TOOLS.map((t) => t.name).join(', ')}`;
          return isNotification ? null : ok(id, toolError(text));
        }

        // 工具侧角色默认值与硬锁定（消除长上下文中靠 prompt 软约束记 personaId 的遗忘隐患）
        let args = rawArgs;
        if (STARTUP.hasExplicitPersona) {
          const existsNow =
            STARTUP.defaultPersonaId === DEFAULT_PERSONA_ID || Boolean(readPersona(ROOT, STARTUP.defaultPersonaId));
          if (!existsNow) {
            return isNotification
              ? null
              : ok(id, toolError(`MCP 服务端绑定的 --persona "${STARTUP.rawPersona}" 不存在，拒绝静默回落 default`));
          }
          const callerPid = typeof rawArgs.personaId === 'string' ? rawArgs.personaId.trim() : '';
          if (SERVER_LOCK_PERSONA && callerPid && normalizePersonaId(callerPid) !== SERVER_DEFAULT_PERSONA) {
            return isNotification
              ? null
              : ok(
                  id,
                  toolError(
                    `当前 MCP 实例已锁定角色 "${SERVER_DEFAULT_PERSONA}"（--lock-persona），拒绝越权访问 "${callerPid}"`,
                  ),
                );
          }
          if (!callerPid) {
            args = { ...rawArgs, personaId: SERVER_DEFAULT_PERSONA };
          }
        }

        try {
          const text = await handler(args);
          return isNotification ? null : ok(id, toolText(text));
        } catch (e) {
          // 工具内部失败 = 这一条 isError，**进程照常活着**
          return isNotification ? null : ok(id, toolError(e?.message ?? String(e)));
        }
      }

      default:
        // `notifications/initialized` 这类没登记的 notification 走这里：静默忽略
        if (isNotification) return null;
        return fail(id, RPC_ERRORS.METHOD_NOT_FOUND, `不支持的方法：${method}`);
    }
  } catch (e) {
    if (isNotification) return null;
    return fail(id, RPC_ERRORS.INTERNAL, e?.message ?? String(e));
  }
}

function handleLine(line) {
  const s = String(line ?? '').trim();
  if (!s) return null;
  let msg;
  try {
    msg = JSON.parse(s);
  } catch (e) {
    return fail(null, RPC_ERRORS.PARSE, `不是合法 JSON：${e?.message ?? e}`);
  }
  return dispatch(msg);
}

/**
 * 串行处理：**一条一条按到达顺序处理完再写下一条**。
 *
 * 为什么不并发：几个工具都走同一条写路径（writeNode 要拿锁），并发会让
 * "先记的还没落盘、后面的就查"变成竞态 —— 那正是这个进程最该避免的那种
 * "偶发查不到"。串行也保证响应顺序与请求顺序一致，盯着日志的人好对。
 */
function main() {
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let chain = Promise.resolve();

  rl.on('line', (line) => {
    chain = chain
      .then(() => handleLine(line))
      .then((resp) => {
        if (resp) send(resp);
      })
      .catch((e) => {
        // 走到这里说明 dispatch 自己炸了（理论上不会）—— 报一条内部错误，进程继续
        diag(`内部错误：${e?.stack ?? e}`);
      });
  });

  rl.on('close', () => {
    chain.then(() => {
      // stdin 关了且队列排空 → 事件循环自然退出，退出码 0。
      // 不调 process.exit()：那会截断还没冲出去的 stdout（管道是异步写）。
      process.exitCode = 0;
    });
  });
}

main();
