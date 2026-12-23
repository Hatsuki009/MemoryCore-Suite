// src/proxy.mjs —— 透明 OpenAI 反代（任意支持「自定义 Base URL」的客户端零改动接入）
//
// 用户的用法只有一步：把客户端的 Base URL 从
//   https://api.deepseek.com/v1
// 改成
//   http://127.0.0.1:3739/v1
// 别的一个字都不用动。代理在中间做三件事：
//   ① 请求出去前，把记忆块悄悄append进 messages（受会话 inject 开关约束，关了就一字不改）；
//   ② 回复回来时，把这一轮对话悄悄记进本地 raw/（受会话 collect 开关约束，关了一条不落）；
//   ③ 用户的 API Key 原样透传 —— 代理**不留、不写、不记**，连前缀都不进日志。
//
// ───────────────────── 三条不许破的性质（契约逐条验） ─────────────────────
// 1. **Key 原样透传**：客户端发什么 Authorization，上游就收到什么。见 forwardHeaders()。
//    这里刻意不读、不解析 Authorization：不 split、不截断、不存变量、不进 meta，
//    于是「零落盘」不是靠事后擦除，而是代码里根本没有那条数据流。
// 2. **流式零首字延迟**：SSE 边读边写（见 pipeSse），绝不攒完再发。
//    「旁路拼完整回复」与「实时透传」是两条独立的路：拼装只为落盘，不参与发送。
// 3. **关闭即隐身**：双开关一关，messages 一字不改、raw/ 一条不落。
//    注入侧挡两道（proxy 自己 injectAllowed 一次 + assembleContext 内部再一次），
//    采集侧挡一道（collectAllowed）。
//
// ───────────────────── 隐私底线：只绑本机回环 ─────────────────────
// host 缺省 127.0.0.1，**严禁默认 0.0.0.0**。代理手里有用户的明文 API Key，
// 也有本地记忆库的读写权；绑到 0.0.0.0 等于把这两样一起放到局域网里。
// 同时**不发 CORS 头**（见 sendHeaders 上方注释）：任何网页都要能读到代理的响应，
// 才能把本地记忆读出去；不发 CORS 是浏览器层面最省事也最有效的一道锁。
//
// 设计边界（刻意不做）：不做鉴权、不做限流、不做多上游负载均衡、不做模型名改写。
// 这是个透明管道，多一件事就多一处「无感」会漏的地方。

import { listenHttp } from './http-listener.mjs';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { join, resolve as resolvePath } from 'node:path';

import { buildMemoryExtractionPrompt, normalizeDistillMode, parseMemoryExtraction, validateCandidates } from '../plugin/lib/extract.js';
import { VERDICT, classify } from '../plugin/lib/policy.js';
import { consumeLastInjection, detectReferencedIds } from './attribution.mjs';
import { listPersonas, normalizePersonaId, personaTagOf, readPersona } from './personas.mjs';
import { appendRawTurn } from './raw.mjs';
import { collectAllowed, injectAllowed, normalizeSessionId } from './session-flags.mjs';
import { listSkillPacks, normalizeSkillId } from './skill-cortex.mjs';
import { writeNode } from './store.mjs';
import { assembleContextAsync } from './context.mjs';
import { collectExternalOrganPrompts, notifyExternalOrgansWrite } from './organ-host.mjs';
import { executeMarkCommand, parseMarkCommand, parseModelCommand, parsePersonaCommand, parseSkillCommand, sendSyntheticCompletion } from './proxy-commands.mjs';
import {
  contentToText,
  createSseCollector,
  forwardHeaders,
  injectIntoMessages,
  isInternalSystemTask,
  lastUserText,
  parseScopedPath,
  readBody,
  resolveUpstreamChatUrl,
  responseHeaders,
  sendJson,
  trimSlash,
  upstreamOrigin,
  writeFileAtomicQuiet,
} from './proxy-http.mjs';
import { markReferenced } from './usegate.mjs';
import {
  PROXY_UPSTREAM_PRESETS,
  inferUpstreamPreset,
  normalizeModelMap,
  proxyUpstreamFilePath,
  readProxyUpstreamConfig,
  writeProxyUpstreamConfig,
} from './proxy-upstream.mjs';

export {
  PROXY_UPSTREAM_PRESETS,
  inferUpstreamPreset,
  proxyUpstreamFilePath,
  readProxyUpstreamConfig,
  resolveUpstreamChatUrl,
  writeProxyUpstreamConfig,
};

/** 缺省端口。3739 是 P6 契约里钉住的号，改它会打断所有已写好的客户端配置。 */
const DEFAULT_PORT = 3739;

/**
 * 缺省绑定地址。**只有本机回环**，绝不是 0.0.0.0。
 * 要改请想清楚：改成 0.0.0.0 意味着同网段任何人都能用你的 Key、读你的记忆。
 */
const DEFAULT_HOST = '127.0.0.1';

/** 缺省归属：没有 x-memorycore-session 也没有 body.user 时，所有匿名请求共用一个会话桶。 */
const DEFAULT_SESSION_ID = 'proxy-default';

/** 缺省角色。 */
const DEFAULT_PERSONA_ID = 'default';

/** 自动蒸馏的缺省攒批轮数：满 4 轮抽一次。填 1 就是每轮都抽（更贵、写得更碎）。 */
const DEFAULT_EXTRACT_EVERY = 4;

/** 抽取请求的超时。上游卡住时不能让一个后台任务一直悬着。 */
const EXTRACT_TIMEOUT_MS = 20_000;

/** 自动蒸馏写进来的节点打这个来源标记：事后一眼分得清「我自己记的」和「代理替我记的」。 */
const AUTO_EXTRACT_SOURCE = 'proxy:auto-extract';

/** 请求体上限。聊天请求正常远低于此；设上限只为别让一个错误请求把内存吃穿。 */
const MAX_BODY_BYTES = 8 * 1024 * 1024;

/**
 * 创建透明记忆反代。
 *
 * @param {object} opts
 * @param {string} opts.root           记忆库根（必填）
 * @param {string} opts.upstream       上游 OpenAI 兼容基址（必填）
 * @param {string} [opts.host]         绑定地址，缺省 127.0.0.1（**绝不缺省 0.0.0.0**）
 * @param {number} [opts.port]         端口，缺省 3739，支持 0 走随机口（测试用）
 * @param {string} [opts.defaultSessionId] 归属会话，缺省 'proxy-default'
 * @param {string} [opts.defaultPersonaId] 归属角色，缺省 'default'
 * @param {Function} [opts.fetchFn]    注入 mock 便于单测
 * @param {boolean} [opts.autoExtract] 满 N 轮自动旁路蒸馏。缺省 **true**（施工单口径：默认无感开）；<br>传 false 关闭。注意它会让代理替你写记忆，故 /health 与启动横幅如实自曝
 * @param {number} [opts.extractEveryTurns] 每攒满几轮抽一次，缺省 4（≥1；填 1 = 每轮都抽）
 * @param {string} [opts.extractModel] 抽取用的模型名，缺省沿用触发那一轮的模型
 * @returns {{server: import('node:http').Server, root: string, host: string, port: number,
 *            url: string, start: Function, stop: Function}}
 */
export function createMemoryProxy(opts = {}) {
  const root = opts.root ? resolvePath(String(opts.root)) : '';
  if (!root) throw new Error('createMemoryProxy 需要 root（记忆库根目录）');

  let currentUpstream = trimSlash(opts.upstream);
  if (!currentUpstream) throw new Error('createMemoryProxy 需要 upstream（上游基址，如 http://127.0.0.1:3738/v1）');
  let currentPreset = inferUpstreamPreset(currentUpstream);
  let currentModelMap = normalizeModelMap(opts.modelMap);
  const watchUpstreamFile = opts.watchUpstreamFile !== false;
  const upstreamConfigFile = proxyUpstreamFilePath(root);
  let upstreamConfigMtime = -1;

  function applyUpstreamRuntime(nextUrl, extra = {}) {
    const clean = trimSlash(nextUrl);
    if (!clean || !/^https?:\/\/.+/i.test(clean)) return false;
    currentUpstream = clean;
    currentPreset = ['magpie', 'modelhub', 'custom'].includes(extra.preset)
      ? extra.preset
      : inferUpstreamPreset(clean);
    if (extra.modelMap !== undefined) {
      currentModelMap = normalizeModelMap(extra.modelMap);
    }
    return true;
  }

  function syncUpstreamFromDisk() {
    if (!watchUpstreamFile) return;
    try {
      if (!existsSync(upstreamConfigFile)) {
        upstreamConfigMtime = 0;
        return;
      }
      const mtime = statSync(upstreamConfigFile).mtimeMs;
      if (mtime === upstreamConfigMtime) return;
      const saved = readProxyUpstreamConfig(root);
      if (saved) {
        applyUpstreamRuntime(saved.upstream, { preset: saved.preset, modelMap: saved.modelMap });
      }
      upstreamConfigMtime = mtime;
    } catch {
      /* 旁路热加载失败沿用当前内存值 */
    }
  }
  if (watchUpstreamFile && opts.respectPersistedUpstream === true) {
    syncUpstreamFromDisk();
  }

  const host = String(opts.host || DEFAULT_HOST);
  const port = Number.isInteger(opts.port) ? opts.port : DEFAULT_PORT;
  const defaultSessionId = normalizeSessionId(opts.defaultSessionId) || DEFAULT_SESSION_ID;
  const defaultPersonaId = String(opts.defaultPersonaId || DEFAULT_PERSONA_ID);
  // 生产不传 fetchFn 时必须回退到 globalThis.fetch（Node 18+ 自带）
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  // 自动蒸馏（P7-1）：零阻塞后台抽取、严格服从 collect 闸门、Key 只借不存、默认开启。
  const sessionLastUser = new Map();
  //      代价说清楚：默认开意味着代理会替你写记忆，所以启动横幅与 /health 都如实自曝。
  const autoExtract = opts.autoExtract !== false;

  const extractEveryTurns =
    Number.isInteger(opts.extractEveryTurns) && opts.extractEveryTurns >= 1
      ? opts.extractEveryTurns
      : DEFAULT_EXTRACT_EVERY;

  const extractModel = typeof opts.extractModel === 'string' ? opts.extractModel.trim() : '';

  /** 攒批缓冲：`${sessionId}::${personaId}` → { turns, messages }。只在内存里，进程一退就没。 */
  const extractBuffers = new Map();
  /** 正在抽的 key。同一个会话不并发抽两份（否则同一段对话会被抽两遍、写两遍）。 */
  const extractInflight = new Set();

  /** 会话热切角色绑定文件路径：聊天框 `/persona` 或 Studio 图形化切换共用同一份文件。 */
  const sessionPersonaFile = join(root, 'proxy-personas.json');
  /** 内存缓存：sessionId → personaId（按文件 mtimeMs 自动热刷新，Studio 切换免重启即时生效）。 */
  const sessionPersonas = new Map();
  let sessionPersonasMtime = -1;

  function syncSessionPersonasFromDisk() {
    try {
      if (!existsSync(sessionPersonaFile)) {
        if (sessionPersonasMtime !== 0) {
          sessionPersonas.clear();
          sessionPersonasMtime = 0;
        }
        return;
      }
      const mtime = statSync(sessionPersonaFile).mtimeMs;
      if (mtime === sessionPersonasMtime) return;
      const saved = JSON.parse(readFileSync(sessionPersonaFile, 'utf8'));
      sessionPersonas.clear();
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [sid, pid] of Object.entries(saved)) {
          const cleanSid = normalizeSessionId(sid);
          const cleanPid = normalizePersonaId(pid);
          if (cleanSid && cleanPid) sessionPersonas.set(cleanSid, cleanPid);
        }
      }
      sessionPersonasMtime = mtime;
    } catch {
      /* 旁路状态读坏了忽略，沿用当前内存或退回缺省角色 */
    }
  }
  syncSessionPersonasFromDisk();

  function persistSessionPersonas() {
    const obj = {};
    for (const [k, v] of sessionPersonas.entries()) obj[k] = v;
    if (writeFileAtomicQuiet(sessionPersonaFile, `${JSON.stringify(obj, null, 2)}\n`)) {
      try {
        sessionPersonasMtime = statSync(sessionPersonaFile).mtimeMs;
      } catch {
        sessionPersonasMtime = -1;
      }
    }
  }

  /** 会话级模型热切绑定文件路径：聊天框 `/model` 与 Studio 面板共用同一份文件（按 mtimeMs 自动热刷新）。 */
  const sessionModelFile = join(root, 'proxy-models.json');
  const sessionModels = new Map();
  let sessionModelsMtime = -1;

  function syncSessionModelsFromDisk() {
    try {
      if (!existsSync(sessionModelFile)) {
        if (sessionModelsMtime !== 0) {
          sessionModels.clear();
          sessionModelsMtime = 0;
        }
        return;
      }
      const mtime = statSync(sessionModelFile).mtimeMs;
      if (mtime === sessionModelsMtime) return;
      const saved = JSON.parse(readFileSync(sessionModelFile, 'utf8'));
      sessionModels.clear();
      if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
        for (const [sid, mid] of Object.entries(saved)) {
          const cleanSid = normalizeSessionId(sid);
          const cleanMid = typeof mid === 'string' ? mid.trim().slice(0, 160) : '';
          if (cleanSid && cleanMid && !/[\r\n]/.test(cleanMid)) sessionModels.set(cleanSid, cleanMid);
        }
      }
      sessionModelsMtime = mtime;
    } catch {
      /* 旁路状态读坏了忽略，沿用当前内存或退回缺省路由 */
    }
  }
  syncSessionModelsFromDisk();

  function persistSessionModels() {
    const obj = {};
    for (const [k, v] of sessionModels.entries()) obj[k] = v;
    if (writeFileAtomicQuiet(sessionModelFile, `${JSON.stringify(obj, null, 2)}\n`)) {
      try {
        sessionModelsMtime = statSync(sessionModelFile).mtimeMs;
      } catch {
        sessionModelsMtime = -1;
      }
    }
  }

  /** 原地处理 `/model` 会话级模型热切指令（0 Token，不计入 raw/）。 */
  async function handleModelCommand(cmd, { req, res, body, sessionId, effectivePersonaId }) {
    const stream = body.stream === true;
    const reqModel = typeof body.model === 'string' ? body.model.trim() : '';
    const replyModel = reqModel || 'memorycore-proxy';

    if (cmd.action === 'status') {
      syncUpstreamFromDisk();
      const bound = sessionModels.get(sessionId) || '';
      const mapped = reqModel && currentModelMap[reqModel] ? currentModelMap[reqModel] : '';
      const effective = bound || mapped || reqModel || '（由客户端指定）';
      const sourceNote = bound
        ? '来源：本会话 /model 热切覆写'
        : mapped
          ? `来源：全局 modelMap（${reqModel} → ${mapped}）`
          : '来源：客户端默认模型';
      const content =
        `[memorycore] 当前会话(${sessionId})生效模型：${effective}（${sourceNote}）\n`
        + `上游网关：${currentPreset} · ${currentUpstream}\n`
        + '用法：发 `/model list [关键词]` 查看上游模型，发 `/model <模型ID>` 切换，发 `/model reset` 恢复默认。';
      sendSyntheticCompletion(res, { model: replyModel, content, stream, sessionId, personaId: effectivePersonaId, command: 'model' });
      return;
    }

    if (cmd.action === 'reset') {
      sessionModels.delete(sessionId);
      persistSessionModels();
      const content = `[memorycore] 已清除本会话(${sessionId})的模型覆写，恢复默认路由（0 Token）。`;
      sendSyntheticCompletion(res, { model: replyModel, content, stream, sessionId, personaId: effectivePersonaId, command: 'model' });
      return;
    }

    if (cmd.action === 'list') {
      const target = `${getOrigin()}/v1/models`;
      let ids = [];
      let errMsg = '';
      try {
        const headers = forwardHeaders(req.headers);
        const r = await fetchFn(target, {
          method: 'GET',
          headers,
          signal: typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(2500) : undefined,
        });
        if (!r.ok) {
          errMsg = `HTTP ${r.status}`;
        } else {
          const j = await r.json().catch(() => null);
          ids = Array.isArray(j?.data)
            ? j.data.map((m) => String(m?.id ?? '').trim()).filter((id) => id && !/^memorycore-proxy$/i.test(id))
            : [];
        }
      } catch (e) {
        errMsg = String(e?.message ?? e);
      }
      const kw = (cmd.filter || '').toLowerCase();
      const filtered = kw ? ids.filter((id) => id.toLowerCase().includes(kw)) : ids;
      filtered.sort((a, b) => {
        const ra = a.startsWith('group/') ? 0 : a.startsWith('auto/') ? 1 : 2;
        const rb = b.startsWith('group/') ? 0 : b.startsWith('auto/') ? 1 : 2;
        return ra !== rb ? ra - rb : a.localeCompare(b);
      });
      const bound = sessionModels.get(sessionId) || '';
      const shown = filtered.slice(0, 25);
      const listText = shown.length
        ? shown.map((id) => `${id === bound ? '▶ ' : '  '}${id}`).join('\n')
        : (errMsg ? `（拉取上游 ${target} 失败：${errMsg}）` : '（未匹配到可用模型）');
      const moreNote = filtered.length > shown.length
        ? `\n…共 ${filtered.length} 个模型，仅展示前 ${shown.length} 个；可发 \`/model list <关键词>\` 筛选。`
        : '';
      const content =
        `[memorycore] 上游可用模型（${currentPreset} · ${currentUpstream}）：\n${listText}${moreNote}\n`
        + '发 `/model <模型ID>` 立即为本会话切换（0 Token）。';
      sendSyntheticCompletion(res, { model: replyModel, content, stream, sessionId, personaId: effectivePersonaId, command: 'model' });
      return;
    }

    const nextModel = String(cmd.rawModel || '').trim().slice(0, 160);
    if (!nextModel || /[\r\n]/.test(nextModel)) {
      const content = '[memorycore] 模型名称无效，请发 `/model <模型ID>` 或 `/model list` 查看列表。';
      sendSyntheticCompletion(res, { model: replyModel, content, stream, sessionId, personaId: effectivePersonaId, command: 'model' });
      return;
    }
    sessionModels.set(sessionId, nextModel);
    persistSessionModels();
    const content = `[memorycore] 已切换本会话(${sessionId})模型 → ${nextModel}（0 Token 拦截）。下轮对话立即生效。`;
    sendSyntheticCompletion(res, { model: replyModel, content, stream, sessionId, personaId: effectivePersonaId, command: 'model' });
  }

  function formatPersonaList(activePid) {
    const all = listPersonas(root);
    return all
      .map((p) => {
        const mark = p.id === activePid ? '▶ ' : '  ';
        const mode = p.shareFacts === false ? '独立隔离' : '共享事实';
        return `${mark}${p.id}（${p.name} · ${mode} · 永久档 ${p.pinnedChars} 字）`;
      })
      .join('\n');
  }

  /**
   * 原地处理 `/persona` 聊天指令（不发上游，0 Token）。
   * 优先级说明：若请求硬编码了 `x-memorycore-persona` 头，会提示该头覆盖会话绑定。
   */
  function handlePersonaCommand(cmd, { res, body, sessionId, effectivePersonaId, headerLocked }) {
    const stream = body.stream === true;
    const model = typeof body.model === 'string' ? body.model : 'memorycore-proxy';

    if (cmd.action === 'list') {
      const bound = sessionPersonas.get(sessionId);
      const sourceNote = headerLocked
        ? '来源：请求头 x-memorycore-persona（高于聊天热切）'
        : bound
          ? '来源：本会话 /persona 热切'
          : '来源：代理缺省角色';
      const content =
        `[memorycore] 当前会话(${sessionId})生效角色：${effectivePersonaId}（${sourceNote}）\n`
        + `可用角色：\n${formatPersonaList(effectivePersonaId)}\n`
        + '用法：发 `/persona <id>` 切换角色，发 `/persona reset` 恢复缺省。';
      sendSyntheticCompletion(res, { model, content, stream, sessionId, personaId: effectivePersonaId, command: 'persona' });
      return;
    }

    if (cmd.action === 'reset') {
      sessionPersonas.delete(sessionId);
      persistSessionPersonas();
      const nextPid = headerLocked ? effectivePersonaId : defaultPersonaId;
      const content = headerLocked
        ? `[memorycore] 已清除本会话热切绑定，但请求头 x-memorycore-persona=${effectivePersonaId} 仍在生效。`
        : `[memorycore] 已恢复缺省角色：${defaultPersonaId}（会话 ${sessionId}，0 Token）。`;
      sendSyntheticCompletion(res, { model, content, stream, sessionId, personaId: nextPid, command: 'persona' });
      return;
    }

    const rawQuery = String(cmd.rawId || '').trim();
    const rawLower = rawQuery.toLowerCase();
    let pid = normalizePersonaId(rawQuery);
    let target = pid ? readPersona(root, pid) : null;
    if (!target && rawQuery) {
      const allP = listPersonas(root);
      const exact = allP.find((p) => String(p.id || '').toLowerCase() === rawLower || String(p.name || '').trim().toLowerCase() === rawLower);
      const fuzzy = !exact ? allP.filter((p) => String(p.name || '').toLowerCase().includes(rawLower)) : [];
      const matched = exact || (fuzzy.length === 1 ? fuzzy[0] : null);
      if (matched) {
        pid = matched.id;
        target = readPersona(root, pid);
      }
    }
    if (!pid || !target) {
      const content =
        `[memorycore] 找不到角色「${cmd.rawId}」。\n`
        + `当前可用角色：\n${formatPersonaList(effectivePersonaId)}\n`
        + '请发 `/persona <id>`（例如 `/persona default`）。';
      sendSyntheticCompletion(res, { model, content, stream, sessionId, personaId: effectivePersonaId, command: 'persona' });
      return;
    }

    sessionPersonas.set(sessionId, pid);
    persistSessionPersonas();
    const mode = target.shareFacts === false ? '独立隔离' : '共享事实';
    const nextPid = headerLocked ? effectivePersonaId : pid;
    const headerNote = headerLocked
      ? `\n注意：当前客户端请求带了固定头 x-memorycore-persona=${effectivePersonaId}，它优先级更高；去掉该请求头即可由热切接管。`
      : '';
    const content =
      `[memorycore] 已切换本会话(${sessionId})角色 → ${pid}（${target.name} · ${mode}，0 Token 拦截）。下轮对话立即生效。${headerNote}`;
    sendSyntheticCompletion(res, { model, content, stream, sessionId, personaId: nextPid, command: 'persona' });
  }

  const getChatUrl = () => {
    syncUpstreamFromDisk();
    return resolveUpstreamChatUrl(currentUpstream);
  };
  const getOrigin = () => {
    syncUpstreamFromDisk();
    return upstreamOrigin(currentUpstream);
  };

  /** 会话级手动挂载的专业皮层（P13：/skill coding+paper 0 Token 热挂，/skill off 卸载） */
  const sessionSkills = new Map();

  function handleSkillCommand(cmd, { res, body, sessionId, effectivePersonaId }) {
    const all = listSkillPacks(root).filter((s) => s.enabled);
    const cur = sessionSkills.get(sessionId) || [];
    const model = typeof body.model === 'string' && body.model.trim() ? body.model : 'memorycore-skill';
    const stream = Boolean(body.stream);
    let content = '';
    if (cmd.action === 'list') {
      const curStr = cur.length ? cur.join(' + ') : '自动按需（chat 态 0 挂载，work 态自动匹配）';
      const listStr = all.length
        ? all.map((s) => `- ${s.id}（${s.name}${s.preferredModel ? ` → 专长模型 ${s.preferredModel}` : ''}，规则 ${s.rulesChars} 字 / 知识 ${s.nodeCount} 条）`).join('\n')
        : '（尚未创建专业技能皮层，可用 mem skill save 创建）';
      content = `[memorycore] 当前会话专业皮层：${curStr}\n可用专业皮层：\n${listStr}\n用法：/skill coding 或 /skill coding+paper 挂载；/skill off 卸载。`;
    } else if (cmd.action === 'off') {
      sessionSkills.delete(sessionId);
      content = '[memorycore] 已卸载本会话手动挂载的专业皮层，恢复「日常纯个人大脑 / 工作自动按需」模式（0 Token）。';
    } else {
      const ids = cmd.raw.split(/[+,，]+/).map(normalizeSkillId).filter(Boolean);
      const validMap = new Map(all.map((s) => [s.id, s]));
      const valid = ids.filter((id) => validMap.has(id));
      const missing = ids.filter((id) => !validMap.has(id));
      if (!valid.length) {
        content = `[memorycore] 未找到专业皮层：${cmd.raw}。可用：${all.map((s) => s.id).join(', ') || '（空）'}`;
      } else {
        sessionSkills.set(sessionId, valid);
        const routeModel = valid.map((id) => validMap.get(id)?.preferredModel).find(Boolean) || '';
        content =
          `[memorycore] 已为本会话挂载专业皮层：${valid.map((id) => `${validMap.get(id).name}(${id})`).join(' + ')}` +
          (routeModel ? `（自动路由专长模型：${routeModel}）` : '') +
          (missing.length ? `\n忽略不存在的技能：${missing.join(', ')}` : '');
      }
    }
    sendSyntheticCompletion(res, { model, content, stream, sessionId, personaId: effectivePersonaId, command: 'skill' });
  }

  /**
   * 旁路观测统一收口：无论里面发生什么，都不许影响主线。
   * 这里尤其要吞掉的是「落盘失败」——磁盘满、权限、库根不存在，都只该是一次静默丢失。
   */
  function sideChannel(fn) {
    try {
      fn();
    } catch {
      /* 旁路观测永不抛、永不挡住用户 */
    }
  }

  /**
   * 记这一轮：用户原文 → 助手原文 → 引用归因。
   *
   * 顺序是刻意的（用户在前）：契约在拿到响应正文后会**立刻**去 raw/ 查，
   * 所以调用点必须在 res.end() 之前完成落盘（见 handleChat 的调用位置）。
   *
   * `ctx` 只带三样短命的东西：personaId、那一刻的 headers 副本、当轮模型名 ——
   * 自动蒸馏要用它们去发抽取请求，但**不复制、不缓存、不落盘**（Key 的边界见 runAutoExtract）。
   */
  function recordTurn(sessionId, userText, assistantText, injected, ctx = null) {
    sideChannel(() => {
      if (!collectAllowed(root, sessionId)) return;
      const rawPersonaId = normalizePersonaId(ctx?.personaId) || DEFAULT_PERSONA_ID;
      const turnAnchors = [];
      if (userText && userText.trim()) {
        const uRes = appendRawTurn(root, { sessionId, role: 'user', text: userText, source: 'proxy', personaId: rawPersonaId });
        if (uRes?.ok && uRes.anchor) turnAnchors.push(uRes.anchor);
      }
      if (assistantText && assistantText.trim()) {
        const aRes = appendRawTurn(root, { sessionId, role: 'assistant', text: assistantText, source: 'proxy', personaId: rawPersonaId });
        if (aRes?.ok && aRes.anchor) turnAnchors.push(aRes.anchor);
      }
      if (injected && assistantText && assistantText.trim()) {
        // consumeLastInjection 是消费语义：同一次注入只归因一次
        const last = consumeLastInjection(sessionId);
        if (last) {
          const ids = detectReferencedIds(assistantText, last.items || []);
          if (ids.length) markReferenced(root, last.refId, ids);
        }
      }
      // 攒够 N 轮就在这儿静默抽一批 —— 同步只做加法，抽取在后台（见 noteTurnForExtraction）
      noteTurnForExtraction(
        sessionId,
        String(ctx?.personaId || DEFAULT_PERSONA_ID),
        userText,
        assistantText,
        ctx ? { ...ctx, turnAnchors } : { turnAnchors },
      );
    });
  }

  /**
   * 攒一轮、必要时触发一次抽取。
   *
   * **这个函数是同步的**：只往缓冲里加两条消息、可能 `void` 一个后台任务就返回。
   * 于是「记这一轮」的耗时与不开自动蒸馏时完全一样，响应路径上一毫秒都没多。
   */
  function noteTurnForExtraction(sessionId, personaId, userText, assistantText, ctx) {
    if (!autoExtract) return;
    const key = `${sessionId}::${personaId}`;

    // 采集关掉的会话：连缓冲里之前攒的那些也一起丢掉（用户不想被记，就别留半截）
    if (!collectAllowed(root, sessionId)) {
      extractBuffers.delete(key);
      return;
    }

    const slot = extractBuffers.get(key) || { turns: 0, messages: [], anchors: [] };
    if (userText && userText.trim()) {
      slot.messages.push({ role: 'user', text: String(userText) });
      slot.turns += 1;
    }
    if (assistantText && assistantText.trim()) {
      slot.messages.push({ role: 'assistant', text: String(assistantText) });
    }
    if (Array.isArray(ctx?.turnAnchors)) {
      for (const a of ctx.turnAnchors) {
        if (a && slot.anchors.length < 6) slot.anchors.push(a);
      }
    }
    if (!slot.messages.length) return;
    extractBuffers.set(key, slot);

    if (slot.turns < extractEveryTurns) return;
    if (extractInflight.has(key)) return; // 上一批还没抽完：这批继续攒着，不叠着抽

    // 取走这一批（先清零），再交给后台 —— 缓冲里不再留这段对话的副本
    extractBuffers.delete(key);
    extractInflight.add(key);
    void runAutoExtract({ key, sessionId, personaId, messages: slot.messages, anchors: slot.anchors, ctx });
  }

  /**
   * 从上游的 chat.completion 信封里取出**正文**。
   *
   * 抽取请求是 stream:false 的普通补全，所以正文在 `choices[0].message.content` 里 ——
   * 直接把整个信封喂给 parseMemoryExtraction 是抽不出东西的（它只认数组）。
   * 少数本地端会直接回一段裸文本，那就原样用。
   */
  function completionTextOf(raw) {
    const text = String(raw ?? '');
    try {
      const o = JSON.parse(text);
      const c = Array.isArray(o?.choices) ? o.choices[0] : null;
      const inner = c?.message?.content ?? c?.text ?? c?.delta?.content;
      if (typeof inner === 'string' && inner.trim()) return inner;
    } catch {
      /* 不是 JSON：当裸文本处理 */
    }
    return text;
  }

  /**
   * 后台抽一批已攒满的对话 → 质量闸 / 策略闸 / 四道闸 → writeNode。
   *
   * 全程不许抛：调用方是 `void`，抛出去就是 unhandledRejection，能把进程带走。
   * **Key 的边界就在这个函数的参数里**：`ctx.headers` 是那次请求的转发头副本，
   * 抽取结束后随栈一起回收；不存进任何长命结构，也不进日志或节点。
   */
  async function runAutoExtract({ key, sessionId, personaId, messages, anchors = [], ctx }) {
    try {
      if (!collectAllowed(root, sessionId)) return; // 二次确认：攒的过程中可能刚被关掉
      if (!Array.isArray(messages) || messages.length < 2) return;

      // 称呼与蒸馏粒度取角色画像（缺省 strict 严格事实，可按角色切换 narrative / verbatim）
      const persona = readPersona(root, personaId) || readPersona(root, DEFAULT_PERSONA_ID);
      const userTitle = String(persona?.userTitle ?? '').trim() || '用户';
      const assistantTitle = String(persona?.assistantTitle ?? '').trim() || '助手';
      const distillMode = normalizeDistillMode(opts.distillMode || persona?.distillMode);
      const turns = messages.map((m) => ({
        speaker: m.role === 'user' ? userTitle : assistantTitle,
        text: m.text,
      }));

      const prompt = buildMemoryExtractionPrompt(turns, { userTitle, assistantTitle, mode: distillMode, root });
      const headers = { ...(ctx?.headers || {}) };
      headers['content-type'] = 'application/json';
      // 抽取是廉价活：温度压低（同一批对话要给出稳定的表述），max_tokens 也别放开
      const payload = {
        model: extractModel || String(ctx?.model || ''),
        temperature: 0.1,
        stream: false,
        messages: [{ role: 'user', content: prompt }],
      };

      let res;
      try {
        res = await fetchFn(getChatUrl(), {
          method: 'POST',
          headers,
          body: JSON.stringify(payload),
          signal:
            typeof AbortSignal?.timeout === 'function' ? AbortSignal.timeout(EXTRACT_TIMEOUT_MS) : undefined,
        });
      } catch {
        return; // 上游没通：这一批就当没抽过（不重试、不排队、不拖住任何东西）
      }
      if (!res || !res.ok) return;

      let reply = '';
      try {
        reply = completionTextOf(await res.text());
      } catch {
        return;
      }
      if (!collectAllowed(root, sessionId)) return; // 等回复这段时间里可能又被关掉了

      const { accepted } = validateCandidates(parseMemoryExtraction(reply), { maxItems: 24, mode: distillMode });
      // 非默认角色抽出来的记忆挂上 `persona:<id>`，否则下次这个角色读不回来
      const personaTag = personaId === DEFAULT_PERSONA_ID ? '' : personaTagOf(personaId);

      for (const c of accepted) {
        // 策略闸：只有明确的 allow 才落盘。**review 也不写** —— 后台没人能替用户点这个头。
        const v = classify(c);
        if (v.verdict !== VERDICT.ALLOW) continue;

        const rawTags = Array.isArray(c.tags) ? c.tags : [];
        const tags = rawTags.map((t) => String(t).trim()).filter(Boolean);
        if (personaTag && !tags.includes(personaTag)) tags.push(personaTag);

        // 去重 / 近重复 / 威胁扫描在 writeNode 里；命中它不是错误，是这次抽取的正常结局
        const firstAnchor = Array.isArray(anchors) && anchors.length ? anchors[0] : null;
        const wr = writeNode(root, {
          text: c.text,
          kind: c.kind || 'work',
          tags,
          ...(c.evidence ? { evidence: c.evidence } : {}),
          ...(c.stability ? { stability: c.stability } : {}),
          rawRef: firstAnchor || {
            sessionId,
            ts: new Date().toISOString(),
            ...(personaId && personaId !== DEFAULT_PERSONA_ID ? { personaId } : {}),
          },
          ...(Array.isArray(anchors) && anchors.length ? { evidenceRefs: anchors } : {}),
          source: AUTO_EXTRACT_SOURCE,
        });
        if (wr?.id) {
          notifyExternalOrgansWrite(root, { id: wr.id, personaId, kind: c.kind || 'work', text: c.text, evidenceRefs: Array.isArray(anchors) ? anchors : [], tags, source: AUTO_EXTRACT_SOURCE }).catch(() => {});
        }
      }
    } catch {
      /* 后台整理失败，对用户来说就是「什么都没发生」 */
    } finally {
      extractInflight.delete(key);
    }
  }

  /** ① 健康检查：只说自己在哪儿，绝不出现 Key（连前缀都不给） */
  function handleHealth(res) {
    syncUpstreamFromDisk();
    sendJson(res, 200, {
      ok: true,
      service: 'memorycore-proxy',
      upstream: currentUpstream,
      preset: currentPreset,
      modelMap: currentModelMap,
      defaultPersonaId,
      defaultSessionId,
      // 自动蒸馏的三个旋钮如实自曝：让人一眼看清这台代理会不会替自己写记忆
      autoExtract,
      extractEveryTurns,
      extractModel: extractModel || null,
    });
  }

  /** ② 非聊天路由的透明透传（/v1/models、/v1/embeddings…） */
  async function handlePassthrough(req, res, pathname, search, reqBody) {
    const hop = Number(req.headers['x-memorycore-hop'] || 0);
    if (Number.isFinite(hop) && hop >= 1) {
      sendJson(res, 508, {
        ok: false,
        error: `检测到循环转发（memorycore-proxy → ${currentUpstream} → memorycore-proxy），已熔断拦截防止死锁`,
      });
      return;
    }
    const target = `${getOrigin()}${pathname}${search}`;
    const headers = forwardHeaders(req.headers);
    headers['x-memorycore-hop'] = String((Number.isFinite(hop) ? hop : 0) + 1);

    // Responses may stream for many minutes. Limit time to headers, then relay with backpressure.
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, pathname.startsWith('/v1/responses') ? 120_000 : 10_000);
    res.once('close', abort);
    try {
      const upstreamRes = await fetchFn(target, {
        method: req.method,
        headers,
        body: reqBody?.length ? reqBody : undefined,
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.destroyed) return;
      res.writeHead(upstreamRes.status, responseHeaders(upstreamRes.headers));
      if (!upstreamRes.body) return res.end();
      await pipeline(Readable.fromWeb(upstreamRes.body), res);
    } catch (err) {
      if (res.destroyed) return;
      if (res.headersSent) return res.destroy();
      sendJson(res, 502, { ok: false, error: '上游请求失败', detail: String(err?.message ?? err) });
    } finally {
      clearTimeout(timer);
      res.off('close', abort);
    }
  }

  /**
   * 流式透传：边读边写。
   *
   * **零首字延迟的实现在这里**：拿到上游 chunk 立刻 `res.write`，
   * 拼装完整回复是同一循环里的旁路动作。绝不能先 await 收完整个流再发。
   */
  async function pipeSse(upstreamRes, res, sessionId, personaId, userText, injected, extractCtx) {
    const headers = {
      ...responseHeaders(upstreamRes.headers),
      'x-memorycore-injected': injected ? '1' : '0',
      'x-memorycore-session': sessionId,
      'x-memorycore-persona': personaId,
      ...(extractCtx?.model ? { 'x-memorycore-model': extractCtx.model } : {}),
    };
    res.writeHead(upstreamRes.status, headers);
    // 立刻把头发出去：客户端据此就能开始渲染，而不是等第一块正文
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const collector = createSseCollector();
    const reader = upstreamRes.body?.getReader?.();
    if (!reader) {
      res.end();
      return;
    }

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          // 先写给用户 —— 这一步不等任何旁路工作
          if (!res.writableEnded) res.write(Buffer.from(value));
          collector.feed(value);
        }
      }
    } catch {
      // 上游中途断了：把已经收到的字留着，正常收尾（客户端至少看到半句，好过挂住）
    } finally {
      try { reader.releaseLock?.(); } catch { /* ignore */ }
    }

    const assistantText = collector.finish();
    // **先落盘，再 end**：契约在 res.text() 之后立刻查 raw/；仅上游 2xx 且非内部系统任务时落盘。
    if (upstreamRes.ok && !extractCtx?.skipRecord) recordTurn(sessionId, userText, assistantText, injected, extractCtx);
    if (!res.writableEnded) res.end();
  }

  /** ③ 核心无感附体通道 */
  async function handleChat(req, res, reqBody, routeScope = null) {
    const hop = Number(req.headers['x-memorycore-hop'] || 0);
    if (Number.isFinite(hop) && hop >= 1) {
      sendJson(res, 508, {
        ok: false,
        error: `检测到循环转发（memorycore-proxy → ${currentUpstream} → memorycore-proxy），请检查 /model 或上游路由组是否指回了 memorycore 自身`,
      });
      return;
    }
    let body;
    try {
      body = JSON.parse(reqBody.toString('utf8') || '{}');
    } catch {
      sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON —— 代理只做转发，请检查客户端发出的内容' });
      return;
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { ok: false, error: '请求体应是一个 JSON 对象' });
      return;
    }

    // (b) 归属：路径前缀 > 请求头 > 会话热切/body.user > 缺省（URL 路径防剥头静默串号）
    syncSessionPersonasFromDisk();
    syncSessionModelsFromDisk();
    const pathSid = routeScope?.sessionId || '';
    const headerSid = req.headers['x-memorycore-session'];
    const bodyUser = typeof body.user === 'string' ? body.user : '';
    const sessionId = normalizeSessionId(
      pathSid || (typeof headerSid === 'string' ? headerSid : '') || bodyUser || defaultSessionId,
    ) || defaultSessionId;
    const pathPid = routeScope?.personaId || '';
    const headerPidRaw = typeof req.headers['x-memorycore-persona'] === 'string' ? req.headers['x-memorycore-persona'].trim() : '';
    const headerLocked = Boolean(pathPid || headerPidRaw);
    const personaId = String(pathPid || headerPidRaw || sessionPersonas.get(sessionId) || defaultPersonaId);

    // (c) 本轮用户说了什么
    const userText = lastUserText(body.messages);

    // (c.1) 聊天框 0 Token 斜杠指令拦截（/persona、/skill、/model、/mark），不发上游、不记 raw/
    const personaCmd = parsePersonaCommand(userText);
    if (personaCmd) {
      handlePersonaCommand(personaCmd, { res, body, sessionId, effectivePersonaId: personaId, headerLocked });
      return;
    }
    const skillCmd = parseSkillCommand(userText);
    if (skillCmd) {
      handleSkillCommand(skillCmd, { res, body, sessionId, effectivePersonaId: personaId });
      return;
    }
    const modelCmd = parseModelCommand(userText);
    if (modelCmd) {
      await handleModelCommand(modelCmd, { req, res, body, sessionId, effectivePersonaId: personaId });
      return;
    }
    const markCmd = parseMarkCommand(userText);
    if (markCmd) {
      const content = await executeMarkCommand(root, markCmd, { personaId, lastUserText: sessionLastUser.get(sessionId) || '' });
      sendSyntheticCompletion(res, { model: body?.model || 'memorycore-proxy', content, stream: body?.stream === true, sessionId, personaId, command: 'mark' });
      return;
    }

    // (c.3) 宿主内部系统任务（如上下文压缩 compaction engine）：纯透传，不注入、不落 raw/、不蒸馏
    const skipMemoryBypass = isInternalSystemTask(userText);
    if (userText && !skipMemoryBypass) sessionLastUser.set(sessionId, userText);

    // (d) 无感注入。**第一道闸**：会话关注入或内部系统任务 → messages 一字不改；内部异常/超时自动降级纯透传。
    const mayInject = !skipMemoryBypass && injectAllowed(root, sessionId);
    let outMessages = Array.isArray(body.messages) ? body.messages : [];
    let injected = false;
    let degraded = false;
    let injectReason = 'session-inject-off';
    let activeSkills = [];
    let routedSkillModel = '';

    if (mayInject) {
      // assembleContext 内部还有**第二道闸**（它自己也会返回 injected:false）
      let injection = null;
      const explicitSkills = sessionSkills.get(sessionId);
      try {
        injection = await assembleContextAsync(root, userText, {
          sessionId,
          personaId,
          ...(explicitSkills?.length ? { skills: explicitSkills } : {}),
          recordUsegate: true,
        });
      } catch {
        injection = null;
        degraded = true; // 记忆组装出错：自动降级为透明透传上游，绝不挡聊
      }
      if (injection?.activeSkills?.length) {
        activeSkills = injection.activeSkills;
      }
      if (injection?.skillModelRoute?.model && req.headers['x-memorycore-no-skill-route'] !== '1') {
        routedSkillModel = injection.skillModelRoute.model;
      }
      const organBlock = await collectExternalOrganPrompts(root, personaId).catch(() => '');
      const finalInjectText = [injection?.injected ? injection.text : '', organBlock].filter(Boolean).join('\n\n');
      if (finalInjectText) {
        const applied = injectIntoMessages(outMessages, finalInjectText);
        outMessages = applied.messages;
        injected = applied.injected;
        injectReason = applied.reason;
      } else {
        injectReason = degraded ? 'degraded-passthrough' : (injection?.reason || 'empty');
      }
    }

    // (e) 转发上游（优先级：专业皮层专长模型 > 会话级 /model 覆写 > 全局 modelMap > 客户端原值）
    const activeChatUrl = getChatUrl();
    const rawModel = typeof body.model === 'string' ? body.model.trim() : '';
    const sessionModelOverride = sessionModels.get(sessionId) || '';
    const mappedModel = !routedSkillModel && !sessionModelOverride && rawModel && currentModelMap[rawModel]
      ? currentModelMap[rawModel]
      : '';
    let effectiveModel = routedSkillModel || sessionModelOverride || mappedModel || rawModel;
    // 防套娃自循环守卫：上游为 Magpie 时，禁止将指向 memorycore 自身的路由组（如 group/qq-chat、group/dafayu、group/tobs-*、memorycore-*）再次发回 Magpie
    if (
      currentPreset === 'magpie'
      && /^(?:memorycore[-/]|group\/(?:qq-chat|dafayu|tobs-))/i.test(effectiveModel)
    ) {
      effectiveModel = currentModelMap.dsh || 'group/dsh';
    }
    const payload = {
      ...body,
      ...(effectiveModel ? { model: effectiveModel } : {}),
      messages: outMessages,
    };
    const headers = forwardHeaders(req.headers);
    headers['content-type'] = 'application/json';
    headers['x-memorycore-hop'] = String((Number.isFinite(hop) ? hop : 0) + 1);

    // 自动蒸馏要借这次调用的转发头（Key 只借不存，随这一轮结束消失）与当轮模型名 —— 都是短命引用
    const extractCtx = {
      personaId,
      headers,
      model: typeof payload.model === 'string' ? payload.model : '',
      skipRecord: skipMemoryBypass,
    };

    let upstreamRes;
    try {
      upstreamRes = await fetchFn(activeChatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
    } catch (e) {
      sendJson(res, 502, {
        ok: false,
        error: `上游没通，检查 --upstream 指得对不对（${currentUpstream}）`,
        detail: String(e?.message ?? e),
      });
      return;
    }

    const ctype = String(upstreamRes.headers.get('content-type') || '');
    const isSse = ctype.includes('text/event-stream') && upstreamRes.body;

    // (f) 流式
    if (isSse) {
      await pipeSse(upstreamRes, res, sessionId, personaId, userText, injected, extractCtx);
      return;
    }

    // (f) 非流式：先读成文本再回写（要解析 assistantText），状态码与正文原样回
    const text = await upstreamRes.text();
    let assistantText = '';
    try {
      const json = JSON.parse(text);
      const c = json?.choices?.[0]?.message?.content;
      assistantText = typeof c === 'string' ? c : contentToText(c);
    } catch {
      assistantText = ''; // 上游给了非 JSON，那就没什么可采集的
    }

    if (upstreamRes.ok && !skipMemoryBypass) recordTurn(sessionId, userText, assistantText, injected, extractCtx);

    if (res.writableEnded) return;
    res.writeHead(upstreamRes.status, {
      ...responseHeaders(upstreamRes.headers),
      'content-type': ctype || 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'x-memorycore-injected': injected ? '1' : '0',
      'x-memorycore-degraded': degraded ? '1' : '0',
      'x-memorycore-session': sessionId,
      'x-memorycore-persona': personaId,
      ...(effectiveModel ? { 'x-memorycore-model': effectiveModel } : {}),
      ...(activeSkills.length ? { 'x-memorycore-skills': activeSkills.map((s) => s.id).join(',') } : {}),
      ...(routedSkillModel ? { 'x-memorycore-skill-model': routedSkillModel } : {}),
    });
    res.end(text);

    // injectReason 目前只用于诊断语义清晰度，不外发（避免多一个客户端可能误读的头）
    void injectReason;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`);
      const rawPathname = url.pathname;
      const search = url.search || '';
      const method = String(req.method || 'GET').toUpperCase();

      // ① 健康检查
      if (rawPathname === '/health' && (method === 'GET' || method === 'HEAD')) {
        handleHealth(res);
        return;
      }

      // ①.5 路径前缀隔离路由（/p/<personaId>[/s/<sessionId>]/v1/...），绝不因剥头静默串号
      const scoped = parseScopedPath(rawPathname);
      let routeScope = null;
      if (scoped.scoped) {
        const cleanPid = normalizePersonaId(scoped.rawPersonaId);
        const foundPersona = cleanPid ? readPersona(root, cleanPid) : null;
        if (!cleanPid || !foundPersona) {
          sendJson(res, 404, {
            ok: false,
            error: `未知角色路径 /p/${scoped.rawPersonaId}（拒绝静默回落 default 防串人格）`,
          });
          return;
        }
        routeScope = {
          personaId: cleanPid,
          sessionId: scoped.rawSessionId ? normalizeSessionId(scoped.rawSessionId) : '',
        };
      }
      const pathname = scoped.innerPath;

      // ③ 核心通道
      if (pathname === '/v1/chat/completions' && method === 'POST') {
        let raw;
        try {
          raw = await readBody(req, MAX_BODY_BYTES);
        } catch (e) {
          if (e?.code === 'BODY_TOO_LARGE') {
            sendJson(res, 413, { ok: false, error: '请求体超过代理上限' });
            return;
          }
          throw e;
        }
        await handleChat(req, res, raw, routeScope);
        return;
      }

      // ② 其余 /v1/* 一律透明透传（自动剥离 /p/<personaId> 前缀再发上游）
      if (pathname.startsWith('/v1/')) {
        let raw;
        try {
          const limit = pathname === '/v1/responses' && opts.onResponses ? 64 * 1024 * 1024 : MAX_BODY_BYTES;
          raw = method === 'GET' || method === 'HEAD' ? null : await readBody(req, limit);
        } catch (e) {
          if (e?.code === 'BODY_TOO_LARGE') {
            sendJson(res, 413, { ok: false, error: '请求体超过代理上限' });
            return;
          }
          throw e;
        }
        if (method === 'POST' && rawPathname === '/v1/responses' && opts.onResponses
          && await opts.onResponses(req, res, raw)) return;
        await handlePassthrough(req, res, pathname, search, raw);
        return;
      }

      sendJson(res, 404, {
        ok: false,
        error: `未知路由：${method} ${rawPathname}。可用：/v1/*、/p/<personaId>/v1/* 与 /health`,
      });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: `代理内部错误：${e?.message ?? String(e)}` });
    }
  });

  let stopping = null;

  return {
    server,
    root,
    host,
    port,
    url: `http://${host}:${port}`,
    getUpstream() {
      syncUpstreamFromDisk();
      return { upstream: currentUpstream, preset: currentPreset, modelMap: { ...currentModelMap } };
    },
    setUpstream(nextUrl, extra = {}) {
      return applyUpstreamRuntime(nextUrl, extra);
    },
    /** 等真正 listen 到才返回（端口 0 时回真实端口）。 */
    start() {
      return listenHttp(server, host, port);
    },
    /** 关服务。**可重复调用**：第二次直接返回同一个 Promise。 */
    stop() {
      if (stopping) return stopping;
      stopping = new Promise((resStop) => {
        // 攒了一半的对话不跨实例存活：缓冲纯内存，服务一停就作废（不落盘、不留残留）
        extractBuffers.clear();
        let timer = null;
        server.close(() => {
          if (timer) clearTimeout(timer);
          resStop();
        });
        // keep-alive 连接会让 close() 一直等下去（fetch 的连接池就是），先把空闲的断掉
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
        timer = setTimeout(() => {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        }, 1000);
        if (typeof timer.unref === 'function') timer.unref();
      });
      return stopping;
    },
  };
}
