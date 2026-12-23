// memorycore/src/studio.mjs —— 独立本地可视化工作台服务端（彻底脱离 qq-bridge / DSH）
//
// 职责：
//   ① 直接连接任意 OpenAI 兼容模型接口（DeepSeek / GLM / Gemini 中转 / Ollama 等）
//   ② 多会话独立控制【采集 collect（录入数据）】与【注入 inject（提取数据）】，
//      与 DSH 插件 / MCP Server / CLI 共享同一份 `<库根>/session-flags.json`
//   ③ 注入链路与插件 / MCP 逐条一致（永久档 → 言行示范 → 任务卡 → 想起 → 那时候）
//   ④ 采集链路复用原版抽取 prompt / 质量闸 / 策略闸 / 四道闸（writeNode）+ 原文层（raw.mjs）
//   ⑤ 零外部 npm 依赖，只绑本机 127.0.0.1，API Key 落本地 memory/studio/providers.json 且永不明文回传前端

import { listenHttp } from './http-listener.mjs';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
let launchHiddenService = () => {
  throw new Error('service-launcher is only available inside MemoryCore-Suite');
};
let SERVICE_DEFS = {};
try {
  const mod = await import(new URL('../../scripts/service-launcher.mjs', import.meta.url));
  if (typeof mod.launchHiddenService === 'function') launchHiddenService = mod.launchHiddenService;
  if (mod.SERVICE_DEFS && typeof mod.SERVICE_DEFS === 'object') SERVICE_DEFS = mod.SERVICE_DEFS;
} catch {
  // Running standalone outside MemoryCore-Suite: /ops suite launcher disabled gracefully.
}
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { mergeConfig, serializeConfig } from './config.mjs';
import { assembleContext, assembleContextAsync, buildPersonaSegment, readCfg } from './context.mjs';
export { assembleContext, assembleContextAsync };
import { KINDS, loadLibrary, markDead, writeNode } from './store.mjs';
import { evictOrganCache, handleOrganHttp } from './organ-http.mjs';
import { handleExtensionHub } from './extension-hub.mjs';
import { executeEcosystemAction, listEcosystem, planGithubAction } from './ecosystem.mjs';
import { createSuiteServiceController } from './service-control.mjs';
import { createSnowLumaControl } from './snowluma.mjs';
import { mergeMcpConfigFile, renderClientConfig } from './connect.mjs';
import { appendTrace, createTrace, getTraceById, listTraces } from './trace.mjs';
import {
  approveBiographyRing,
  buildBiographyBlock,
  deleteBiographyRing,
  listBiographyRings,
  shouldInjectBiography,
  synthesizeBiographyRing,
} from './biography.mjs';
import {
  applySleepSuggestion,
  buildImmuneReport,
  healUngroundedNodes,
  maybeRunScheduledSleep,
  readSleepDecisionLog,
  readSleepPolicy,
  readSleepReport,
  rejectSleepSuggestion,
  runSleepConsolidation,
  writeSleepPolicy,
} from './sleep-consolidate.mjs';
import { retrieve } from './retrieve.mjs';
import { retrieveEnhanced } from './retrieve-enhanced.mjs';
import { deepRecall, renderRawEvidenceBlock } from './deep-recall.mjs';
import { configureLoraBackend, convertLoraDataset, exportLoraDataset, inspectLoraConfig } from './lora-kit.mjs';
import {
  addSkillKnowledge,
  deleteSkillPack,
  listSkillPacks,
  readSkillPack,
  recallSkillCortex,
  saveSkillPack,
} from './skill-cortex.mjs';
import { checkEnhancer, embedTexts } from './enhancer.mjs';
import { loadVectors, syncVectors } from './vectors.mjs';
import { readBotRouteConfig, resolveBotRoute, writeBotRouteConfig } from './bot-route.mjs';
import { readJsonBody, sendJson } from './studio-http.mjs';
import { createRemoteConsole } from './remote-console.mjs';
import { DEFAULT_QUOTA, applyQuota, dedupeItems, renderBlock, trimByChars } from './inject.mjs';
import { recallNarrative, shouldRecallNarrative } from './narrative.mjs';
import { detectTurnMode, isOpsText } from './mode.mjs';
import { appendExemplar, listExemplars, recallExemplars } from './exemplars.mjs';
// 习惯层（P9）：「触发条件 → 动作」那几条硬规矩，每轮必带、排在最后一块。
// 路径/上限/隔离全部收在 habits.mjs 里 —— Studio、CLI、MCP 三个入口说的是同一份真源。
import { addHabit, buildHabitsBlock, listHabits, removeHabit } from './habits.mjs';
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
  clearIsolatedPersonaMemory,
  getIsolatedPersonaStats,
  isolatedMemoryRootOf,
} from './personas.mjs';
import { appendRawTurn, detectEvidenceDrillIntent, readEvidenceAnchor } from './raw.mjs';
import { importCardToPersona } from './import-card.mjs';
import { readPersonaManifest } from './persona-v2.mjs';
import { buildLedger } from './ledger.mjs';
import { enrichDraftForWrite, normalizeRelativeDates } from './entities.mjs';
import { taskForInject, taskStale } from './task.mjs';
import { markInjected, markReferenced, summarizeUsegate } from './usegate.mjs';
import { buildWakeupBlock } from './wakeup.mjs';
import {
  PROXY_UPSTREAM_PRESETS,
  inferUpstreamPreset,
  readProxyUpstreamConfig,
  writeProxyUpstreamConfig,
} from './proxy-upstream.mjs';
import { fmtBytes, listSnapshots, makeSnapshot, parseSnapshotName, restoreSnapshot, snapshotSummary } from './snapshot.mjs';
import { healthOf } from './baseline.mjs';
import { buildDigest } from './digest.mjs';
import { checkLock, checkTask } from './doctor.mjs';
import { staleReport } from './lock.mjs';
import { consumeLastInjection, detectReferencedIds, rememberLastInjection } from './attribution.mjs';
import {
  clearSession,
  collectAllowed,
  flagsPath,
  getFlagDefaults,
  injectAllowed,
  listSessions as listFlagSessions,
  normalizeSessionId,
  readSession,
  setSession,
} from './session-flags.mjs';
import {
  defaultWatchDirs,
  discoverExternalSessions,
  readExternalSessionMessages,
  readRawSessionMessages,
  readSyncConfig,
  recallRecentCrossSession,
  syncWatchedSessions,
  writeSyncConfig,
} from './sessions-sync.mjs';

import { buildPinnedBlock, pinnedInfo } from '../plugin/lib/pinned.js';
import { buildMemoryExtractionPrompt, normalizeDistillMode, parseMemoryExtraction, validateCandidates } from '../plugin/lib/extract.js';
import { classify, VERDICT } from '../plugin/lib/policy.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = resolve(HERE, '..', 'ui', 'index.html');

/** 默认预置的模型档案骨架（无内置密钥，由用户在界面填入或改用本地 Ollama）。 */
const DEFAULT_PROVIDERS = [
  {
    id: 'deepseek-direct',
    name: 'DeepSeek 官方 / 中转',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    apiKey: '',
    temperature: 0.7,
    systemPrompt: '',
  },
  {
    id: 'openai-compat',
    name: '自定义 OpenAI 兼容接口（GLM / Gemini 等）',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    apiKey: '',
    temperature: 0.7,
    systemPrompt: '',
  },
  {
    id: 'ollama-local',
    name: '本机 Ollama（无需 Key）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    apiKey: 'ollama',
    temperature: 0.7,
    systemPrompt: '',
  },
];

function localIsoNow(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = pad(Math.floor(Math.abs(off) / 60));
  const mm = pad(Math.abs(off) % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T`
    + `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`
  );
}

function atomicWriteJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function safeReadJson(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function maskKey(k) {
  const s = String(k ?? '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function studioDir(root) {
  return join(root, 'studio');
}

function providersPath(root) {
  return join(studioDir(root), 'providers.json');
}

function sessionsDir(root) {
  return join(studioDir(root), 'sessions');
}

function sessionFile(root, sid) {
  // 只允许安全文件名字符，防止路径穿越
  const clean = String(sid ?? '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!clean || clean === '.' || clean === '..') return '';
  return join(sessionsDir(root), `${clean}.json`);
}

function loadProviders(root) {
  const saved = safeReadJson(providersPath(root), null);
  if (Array.isArray(saved) && saved.length) return saved;
  return DEFAULT_PROVIDERS.map((p) => ({ ...p }));
}

function saveProviders(root, list) {
  atomicWriteJson(providersPath(root), list);
}

function publicProvider(p) {
  return {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    model: p.model,
    temperature: Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.7,
    systemPrompt: String(p.systemPrompt ?? ''),
    hasKey: Boolean(String(p.apiKey ?? '').trim()),
    apiKeyMasked: maskKey(p.apiKey),
  };
}

function loadStudioSessions(root) {
  const dir = sessionsDir(root);
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const obj = safeReadJson(join(dir, name), null);
    if (!obj || typeof obj.id !== 'string') continue;
    out.push(obj);
  }
  out.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
  return out;
}

function readStudioSession(root, sid) {
  const fp = sessionFile(root, sid);
  if (!fp || !existsSync(fp)) return null;
  return safeReadJson(fp, null);
}

function saveStudioSession(root, sess) {
  const fp = sessionFile(root, sess.id);
  if (!fp) throw new Error('非法会话 id');
  atomicWriteJson(fp, sess);
}

/** 状态快照里每个角色带多少字的永久档正文（只用于界面回显/编辑，不做注入）。 */
const STATE_PINNED_CAP = 8000;

/**
 * 角色列表 + 各自的永久档正文（P4-5）。旁路不抛：读不出来就给空数组。
 * @param {string} root
 * @returns {Array<object>}
 */
function publicPersonas(root) {
  let list;
  try {
    list = listPersonas(root);
  } catch {
    return [];
  }
  return (Array.isArray(list) ? list : []).map((p) => {
    const id = normalizePersonaId(p?.id) || DEFAULT_PERSONA_ID;
    let pinnedText = '';
    try {
      pinnedText = [...readPersonaPinned(root, id)].slice(0, STATE_PINNED_CAP).join('');
    } catch {
      pinnedText = '';
    }
    return {
      ...p,
      id,
      pinnedText,
      isolatedStats: id !== DEFAULT_PERSONA_ID
        ? getIsolatedPersonaStats(root, id)
        : { exists: false, count: 0, bytes: 0, dir: '' },
    };
  });
}

/** 调任意 OpenAI 兼容 Chat Completions 接口（支持注入自定义 fetchFn 便于单测 mock）。 */
async function callOpenAiCompat(provider, messages, opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  if (typeof fetchFn !== 'function') throw new Error('当前 Node 环境缺少 fetch');
  const base = String(provider.baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('模型档案缺少 baseUrl');
  const model = String(provider.model ?? '').trim();
  if (!model) throw new Error('模型档案缺少 model');

  const url = base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  const headers = { 'content-type': 'application/json' };
  const key = String(provider.apiKey ?? '').trim();
  if (key) headers.authorization = `Bearer ${key}`;
  // 仅向本机网关（如 ModelHub 3738）附带工作区与会话上下文头，绝不向第三方云端外泄本地路径
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(base)) {
    headers['x-modelhub-source'] = String(opts.source || 'memorycore-studio');
    if (opts.workspace) headers['x-modelhub-workspace'] = encodeURIComponent(String(opts.workspace));
    if (opts.sessionId) headers['x-modelhub-session'] = encodeURIComponent(String(opts.sessionId));
  }

  const body = {
    model,
    messages,
    temperature: Number.isFinite(Number(opts.temperature))
      ? Number(opts.temperature)
      : (Number.isFinite(Number(provider.temperature)) ? Number(provider.temperature) : 0.7),
    ...(Number.isFinite(Number(opts.maxTokens)) ? { max_tokens: Number(opts.maxTokens) } : {}),
    stream: false,
  };

  const ctrl = new AbortController();
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 90_000;
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetchFn(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
    const raw = await resp.text();
    let json = null;
    try { json = JSON.parse(raw); } catch { json = null; }
    if (!resp.ok) {
      const msg = json?.error?.message || json?.message || raw.slice(0, 240) || `HTTP ${resp.status}`;
      throw new Error(`模型接口报错 (${resp.status})：${msg}`);
    }
    const choice = json?.choices?.[0];
    const content = choice?.message?.content ?? choice?.text ?? '';
    const reply = Array.isArray(content)
      ? content.map((b) => (typeof b === 'string' ? b : b?.text ?? '')).join('')
      : String(content ?? '');
    return {
      reply: reply.trim(),
      usage: json?.usage ?? null,
      model: json?.model ?? model,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 从一段会话消息里抽取长期事实，过质量闸 + 策略闸 + 四道闸（writeNode）。 */
async function extractSessionMemories(root, sess, provider, opts = {}) {
  if (!collectAllowed(root, sess.id)) {
    return {
      ok: false,
      error: `会话 ${sess.id} 的「采集」开关已关闭，不允许录入数据。请先开启采集开关。`,
    };
  }
  // 角色（P4-3）：称呼取会话绑定的角色画像，缺省就是中性的「用户 / 助手」。
  const personaId = normalizePersonaId(opts.personaId ?? sess?.personaId) || DEFAULT_PERSONA_ID;
  const persona = readPersona(root, personaId) || readPersona(root, DEFAULT_PERSONA_ID);
  const userTitle = String(persona?.userTitle ?? '').trim() || '用户';
  const assistantTitle = String(persona?.assistantTitle ?? '').trim() || '助手';
  const msgs = (sess.messages || [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && String(m.content || '').trim())
    .slice(-40)
    .map((m) => ({
      speaker: m.role === 'user' ? userTitle : assistantTitle,
      text: String(m.content),
    }));
  if (msgs.length < 2) {
    return { ok: false, error: '当前对话至少需要 1 轮问答才能抽取记忆。' };
  }

  const distillMode = normalizeDistillMode(opts.distillMode || persona?.distillMode);
  const prompt = buildMemoryExtractionPrompt(msgs, { userTitle, assistantTitle, mode: distillMode, root });
  const res = await callOpenAiCompat(
    provider,
    [{ role: 'user', content: prompt }],
    { temperature: 0.1, maxTokens: 1200, fetchFn: opts.fetchFn },
  );
  const parsed = parseMemoryExtraction(res.reply);
  const { accepted, rejected } = validateCandidates(parsed, { maxItems: 24, mode: distillMode });

  const cfg = readCfg(root);
  const written = [];
  const refused = [];
  // 非默认角色的会话里抽出来的记忆挂上 `persona:<id>`，否则下次它自己读不回来。
  const personaTag = personaId === DEFAULT_PERSONA_ID ? '' : personaTagOf(personaId);
  for (const c of accepted) {
    const v = classify(c);
    if (v.verdict !== VERDICT.ALLOW) {
      refused.push({ text: String(c.text ?? '').slice(0, 50), reason: `policy-${v.verdict}(${v.why})` });
      continue;
    }
    const rawTags = Array.isArray(c.tags)
      ? c.tags
      : typeof c.tags === 'string' && c.tags.trim()
        ? c.tags.split(/[,，\s]+/)
        : [];
    const tags = rawTags.map((t) => String(t).trim()).filter(Boolean);
    if (personaTag && !tags.includes(personaTag)) tags.push(personaTag);
    const enriched = enrichDraftForWrite(
      { text: c.text, kind: c.kind ?? 'work', tags },
      { referenceDate: sess.updatedAt || new Date().toISOString() },
    );
    const w = writeNode(
      root,
      {
        text: enriched.text,
        kind: enriched.kind,
        tags: enriched.tags,
        ...(c.evidence ? { evidence: c.evidence } : {}),
        ...(c.stability ? { stability: c.stability } : {}),
        rawRef: {
          sessionId: sess.id,
          ts: sess.updatedAt || new Date().toISOString(),
          ...(personaId && personaId !== DEFAULT_PERSONA_ID ? { personaId } : {}),
        },
        source: `studio:${sess.id}`,
      },
      { guard: cfg.guard },
    );
    if (w.ok) written.push({ id: w.id, kind: w.item?.kind ?? c.kind, text: w.item?.text ?? c.text });
    else refused.push({ text: String(c.text ?? '').slice(0, 50), reason: String(w.reason ?? 'rejected') });
  }

  return {
    ok: true,
    distillMode,
    parsed: parsed.length,
    accepted: accepted.length,
    rejected: rejected.length,
    written,
    refused,
    usage: res.usage,
  };
}

function sendHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
}

/* ─────────────────────────── 记忆体检（P5-4） ─────────────────────────── */

/**
 * 体检报告。**一把尺子原则**：索引 / 孤儿 source / 重复 id / 坏行直接借
 * `baseline.healthOf`（那也是 `mem doctor` 与闸三用的同一套 check 函数），
 * 只在它上面补两件它**故意不数**的事：锁残留与任务卡。
 *
 * `healthOf` 不数锁和任务卡是有道理的（见 src/baseline.mjs 的注释：锁会被观测时机
 * 干扰、任务卡 mtime 自己会过期，都会让闸三随机亮灯）。但工作台面板要的是
 * 「人现在该不该动手」，这两项恰恰是人最该看见的，所以在这里补回来 ——
 * 补的是**报告**，不是基线口径。
 *
 * 返回体形状是前端契约的一部分（`ui/index.html` 按它渲染），字段只增不改。
 */
function buildHealth(root) {
  const cfg = readCfg(root);
  const checks = [];

  try {
    checks.push(checkLock(staleReport(join(root, 'nodes'), { staleMs: cfg.lock?.staleMs })));
  } catch (e) {
    checks.push({ name: 'lock', status: 'warn', detail: `锁状态读不出来：${e?.message ?? e}` });
  }

  const h = healthOf(root);
  for (const r of h?.results ?? []) checks.push(r);
  if (!h?.ok) checks.push({ name: 'baseline', status: 'fail', detail: `体检跑不完：${h?.error ?? '未知原因'}` });

  // 任务卡：存在性与过期分开报（过期只是提醒，不阻断）
  const taskPath = join(root, 'work', 'current-task.md');
  let taskExists = false;
  let taskMtime = null;
  try {
    taskMtime = statSync(taskPath).mtimeMs;
    taskExists = true;
  } catch {
    taskExists = false;
  }
  const now = Date.now();
  checks.push(
    checkTask(
      taskExists,
      taskMtime,
      now,
      cfg.task?.staleHours,
      taskExists ? taskStale(taskMtime, now, cfg.task?.staleHours) : false,
    ),
  );

  // 习惯层（P9）：**只在出问题时才出一笔**。缺文件/没习惯是常态，
  // 这里不出绿色条目 —— 否则体检永远多一行没信息量的"习惯层 ok"。
  // 超限时人只有在体检里才看得见"该精简了"（读侧照原样注入，不该由注入去催他）。
  // 逐角色查：习惯是**分居**的，只看 default 会让 coach 名下被手改爆的清单一直隐形。
  try {
    const pids = [];
    for (const p of listPersonas(root) ?? []) {
      const pid = normalizePersonaId(p?.id) || DEFAULT_PERSONA_ID;
      if (!pids.includes(pid)) pids.push(pid);
    }
    if (!pids.includes(DEFAULT_PERSONA_ID)) pids.unshift(DEFAULT_PERSONA_ID);
    for (const pid of pids) {
      const hb = listHabits(root, { personaId: pid });
      const label = `habits:${pid}`;
      if (!hb.ok) checks.push({ name: label, status: 'warn', detail: `习惯层读不出来：${hb.error}` });
      else if (hb.overLimit) checks.push({ name: label, status: 'warn', detail: `${hb.warn}（${hb.path}）` });
    }
  } catch (e) {
    checks.push({ name: 'habits', status: 'warn', detail: `习惯层读不出来：${e?.message ?? e}` });
  }

  let items = [];
  let live = [];
  try {
    const lib = loadLibrary(root);
    items = Array.isArray(lib?.items) ? lib.items : [];
    // loadLibrary 已经把 dead 过滤好了，别再自己按 dead 判一遍（两处口径会分叉）
    live = Array.isArray(lib?.live) ? lib.live : items.filter((it) => !it?.dead);
  } catch {
    items = [];
    live = [];
  }
  const byKind = {};
  for (const it of live) {
    const k = String(it?.kind ?? 'work');
    byKind[k] = (byKind[k] ?? 0) + 1;
  }

  // 使用闸：注入过什么、被引用过什么、哪些一次都没被想起过
  let usegate = {};
  try {
    usegate = summarizeUsegate(root) ?? {};
  } catch (e) {
    usegate = { error: e?.message ?? String(e) };
  }

  // 整理日报：只取条数与分类计数给面板用，明细留在 review/ 里不往这儿搬
  let digest = { total: 0, counts: {} };
  try {
    const d = buildDigest(root, { now: new Date() });
    const list = Array.isArray(d?.items) ? d.items : [];
    const counts = {};
    for (const it of list) {
      const t = String(it?.type ?? 'other');
      counts[t] = (counts[t] ?? 0) + 1;
    }
    digest = { total: list.length, counts, date: d?.date ?? null, auto: d?.stats?.auto ?? 0, review: d?.stats?.review ?? 0 };
  } catch (e) {
    digest = { total: 0, counts: {}, error: e?.message ?? String(e) };
  }

  let snapshots = [];
  try {
    snapshots = listSnapshots(root).map(publicSnapshot);
  } catch {
    snapshots = [];
  }

  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;

  return {
    // 只有出现 fail 才算不 ok；warn 是"该看看"，不是"坏了"
    ok: fails === 0,
    stats: {
      total: items.length,
      alive: live.length,
      dead: Math.max(0, items.length - live.length),
      byKind,
    },
    checks: checks.map((c) => ({
      name: String(c?.name ?? '?'),
      level: String(c?.status ?? 'ok'),
      detail: String(c?.detail ?? ''),
    })),
    summary: { total: checks.length, fails, warns },
    usegate,
    digest,
    snapshots,
    at: new Date(now).toISOString(),
  };
}

/** 快照 → 前端用的扁平面孔。`why` 是 MANIFEST 里唯一留下来的"人话"字段（来自 suffix）。 */
function publicSnapshot(s) {
  const sum = snapshotSummary(s);
  return {
    name: sum.name,
    at: sum.at,
    why: sum.why,
    suffix: s?.suffix ?? null,
    bytes: sum.bytes,
    sizeText: fmtBytes(sum.bytes),
    nodes: sum.nodes,
    dead: sum.dead,
    top1: sum.top1,
    ...(s?.error ? { error: String(s.error) } : {}),
  };
}

/**
 * 用户写的备注 → 合法的快照名后缀。
 *
 * 为什么不能原样用 `note` 当 suffix：快照目录名有形状约束
 * （`YYYYMMDD-HHMMSS(-suffix)`，`suffix` 只认 `[a-z0-9-]`），而中文备注一进去
 * 名字就不合法 —— `listSnapshots` 会**跳过**那个目录，于是"我明明打过一份"变成查无此事，
 * 连回滚都找不到它。所以只放行能被形状接受的字符，其余一律退化成不带后缀。
 */
function noteSuffix(note) {
  const s = String(note ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
    .replace(/-+$/, '');
  return s || null;
}

/**
 * 创建独立本地工作台 HTTP 服务。
 *
 * @param {{root: string, host?: string, port?: number, fetchFn?: Function, remoteConsole?: any, env?: Record<string, string | undefined>, gatewayUrl?: string}} opts
 */
export function createStudioServer(opts = {}) {
  const root = resolve(String(opts.root || join(HERE, '..', 'memory')));
  const host = String(opts.host || '127.0.0.1');
  const port = Number.isInteger(opts.port) ? opts.port : 3737;
  const remoteConsole = opts.remoteConsole || createRemoteConsole({ root, env: opts.env || process.env, gatewayUrl: opts.gatewayUrl });
  // 生产环境不传 opts.fetchFn 时必须回退到 globalThis.fetch，否则 sync-modelhub 会报 fetchFn is not a function
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const getProxyStatus = typeof opts.getProxyStatus === 'function' ? opts.getProxyStatus : null;
  const setProxyUpstream = typeof opts.setProxyUpstream === 'function' ? opts.setProxyUpstream : null;
  const serviceControl = opts.serviceControl || createSuiteServiceController();
  const snowLuma = opts.snowLuma || createSnowLumaControl(serviceControl);
  const overrideWatchDirs = Array.isArray(opts.watchDirs) ? opts.watchDirs : null;
  const enableBgSync = opts.autoSync !== false;
  const startedAt = Date.now();
  let lastSyncSummary = null;
  let syncTimer = null;
  let sleepTimer = null;

  function activeWatchDirs() {
    if (overrideWatchDirs) return overrideWatchDirs;
    return readSyncConfig(root).watchDirs;
  }

  function runSyncNow() {
    try {
      lastSyncSummary = syncWatchedSessions(root, { watchDirs: activeWatchDirs() });
    } catch { /* 后台同步旁路永不抛 */ }
    return lastSyncSummary;
  }

  function scheduleAutoSync() {
    if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
    if (!enableBgSync) return;
    const sc = readSyncConfig(root);
    if (!sc.autoSync) return;
    const ms = Math.max(15, sc.intervalSec) * 1000;
    syncTimer = setInterval(() => { runSyncNow(); }, ms);
    if (typeof syncTimer.unref === 'function') syncTimer.unref();
    // P17：后台每 30 分钟检查一次是否到达夜间自动代谢周期（绝不抛异常、不阻塞退出）
    if (sleepTimer) { clearInterval(sleepTimer); sleepTimer = null; }
    sleepTimer = setInterval(() => {
      try { maybeRunScheduledSleep(root); } catch { /* 后台睡眠旁路永不抛 */ }
    }, 30 * 60 * 1000);
    if (typeof sleepTimer.unref === 'function') sleepTimer.unref();
  }

  function buildState() {
    const defaults = getFlagDefaults(root);
    const providers = loadProviders(root).map(publicProvider);
    const studioSessions = loadStudioSessions(root);
    const studioIdSet = new Set(studioSessions.map((s) => s.id));
    const sessions = studioSessions.map((s) => {
      const f = readSession(root, s.id);
      return {
        id: s.id,
        title: s.title || '新对话',
        providerId: s.providerId || providers[0]?.id || '',
        personaId: normalizePersonaId(s.personaId) || DEFAULT_PERSONA_ID,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
        collect: f.collect,
        inject: f.inject,
        flagsKnown: f.known,
      };
    });

    // 合并自动发现的本机外部会话（DSH / JSONL）与 session-flags.json 里登记过的会话
    const discovered = discoverExternalSessions(root, { watchDirs: activeWatchDirs(), limit: 40 });
    const extMap = new Map();
    for (const d of discovered) {
      if (studioIdSet.has(d.sessionId)) continue;
      extMap.set(d.sessionId, d);
    }
    for (const r of listFlagSessions(root)) {
      if (studioIdSet.has(r.sessionId) || extMap.has(r.sessionId)) continue;
      extMap.set(r.sessionId, {
        sessionId: r.sessionId,
        source: 'flags',
        workspace: '',
        filePath: '',
        title: r.sessionId,
        preview: '',
        messageCount: 0,
        collect: r.collect,
        inject: r.inject,
        updatedAt: r.updatedAt,
        flagsKnown: true,
      });
    }
    const externalSessions = [...extMap.values()].sort((a, b) =>
      String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')),
    );

    const syncConfig = {
      ...readSyncConfig(root),
      defaultDirs: defaultWatchDirs(),
    };
    let ledger = null;
    try { ledger = buildLedger(root); } catch { ledger = null; }
    let pinned = null;
    try { pinned = pinnedInfo(root); } catch { pinned = null; }
    // 角色（P4-5）：列表带上各角色永久档正文（截到 STATE_PINNED_CAP），供界面直接编辑。
    let personas = [];
    try { personas = publicPersonas(root); } catch { personas = []; }
    return {
      ok: true,
      root,
      flagsFile: flagsPath(root),
      defaults,
      providers,
      sessions,
      externalSessions,
      syncConfig,
      lastSync: lastSyncSummary,
      ledger,
      pinned,
      personas,
      voicePresets: VOICE_PRESETS,
    };
  }

  function controlRequestAllowed(req) {
    if (String(req.headers['x-memorycore-control'] || '') !== '1') return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const parsedOrigin = new URL(origin);
      const addr = server.address();
      const actualPort = typeof addr === 'object' && addr ? addr.port : port;
      const originPort = Number(parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? 443 : 80));
      return (parsedOrigin.hostname === '127.0.0.1' || parsedOrigin.hostname === 'localhost')
        && originPort === actualPort;
    } catch {
      return false;
    }
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${host}`);
      const pathname = url.pathname;
      const method = (req.method || 'GET').toUpperCase();

      // Dispatch only the model protocol to the companion. Its server never listens in shared mode.
      if (opts.sharedProxy && (pathname === '/health' || pathname.startsWith('/v1/') || pathname.startsWith('/p/'))) {
        opts.sharedProxy.server.emit('request', req, res);
        return;
      }

      if (await remoteConsole.handle(req, res, url)) return;

      // 后台服务与实时日志中心（替代桌面 node/cmd 黑窗）
      if (method === 'GET' && (pathname === '/ops' || pathname === '/ops/' || pathname === '/logs')) {
        const opsHtmlPath = join(dirname(fileURLToPath(import.meta.url)), 'ops.html');
        if (!existsSync(opsHtmlPath)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`未找到日志中心页面：${opsHtmlPath}`);
          return;
        }
        sendHtml(res, readFileSync(opsHtmlPath, 'utf8'));
        return;
      }

      if (method === 'GET' && pathname === '/api/ops/status') {
        const services = await Promise.all(
          Object.values(SERVICE_DEFS).map(async (def) => {
            let online = false;
            try {
              const r = await fetch(def.healthUrl, { signal: AbortSignal.timeout(1500) });
              online = r.ok;
            } catch { online = false; }
            let logSize = 0;
            try {
              if (existsSync(def.logFile)) logSize = statSync(def.logFile).size;
            } catch { /* ignore */ }
            return { id: def.id, name: def.name, port: def.port, online, logSize };
          }),
        );
        sendJson(res, 200, { ok: true, services });
        return;
      }

      if (method === 'GET' && pathname === '/api/ops/logs') {
        const sid = String(url.searchParams.get('service') || '3743').trim();
        const def = SERVICE_DEFS[sid];
        if (!def) {
          sendJson(res, 400, { ok: false, error: '未知服务 ID' });
          return;
        }
        const tail = Math.min(1000, Math.max(20, Number(url.searchParams.get('tail') || 300)));
        let lines = [];
        let size = 0;
        try {
          if (existsSync(def.logFile)) {
            size = statSync(def.logFile).size;
            const raw = readFileSync(def.logFile, 'utf8');
            lines = raw.split(/\r?\n/);
            if (lines.length && lines[lines.length - 1] === '') lines.pop();
            if (lines.length > tail) lines = lines.slice(-tail);
          }
        } catch { /* ignore */ }
        sendJson(res, 200, { ok: true, service: sid, size, lines });
        return;
      }

      if (method === 'POST' && pathname === '/api/ops/logs/clear') {
        const body = await readJsonBody(req);
        const sid = String(body?.service || '').trim();
        const def = SERVICE_DEFS[sid];
        if (!def) {
          sendJson(res, 400, { ok: false, error: '未知服务 ID' });
          return;
        }
        try {
          if (existsSync(def.logFile)) truncateSync(def.logFile, 0);
        } catch { /* ignore */ }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/ops/restart') {
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) {
          sendJson(res, 403, { ok: false, error: '仅允许本机操作' });
          return;
        }
        const body = await readJsonBody(req);
        const sid = String(body?.service || '').trim();
        const def = SERVICE_DEFS[sid];
        if (!def || sid === '3737') {
          sendJson(res, 400, { ok: false, error: '不支持在页面内重启该服务' });
          return;
        }
        await new Promise((resolveDone) => {
          execFile(
            'powershell.exe',
            [
              '-NoProfile', '-WindowStyle', 'Hidden', '-Command',
              `$c = Get-NetTCPConnection -LocalPort ${def.port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; if ($c) { Stop-Process -Id $c.OwningProcess -Force -ErrorAction SilentlyContinue }`,
            ],
            { windowsHide: true, timeout: 5000 },
            () => resolveDone(undefined),
          );
        });
        await new Promise((r) => setTimeout(r, 900));
        const info = launchHiddenService(/** @type {any} */ (sid));
        sendJson(res, 200, { ok: true, ...info });
        return;
      }

      // 首页 UI
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        if (!existsSync(UI_HTML_PATH)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`未找到前端页面：${UI_HTML_PATH}`);
          return;
        }
        sendHtml(res, readFileSync(UI_HTML_PATH, 'utf8'));
        return;
      }

      // 轻量探活接口（用于静默后台确保运行器毫秒级探活，避免与下方记忆库体检 /api/health 冲突）
      if (method === 'GET' && pathname === '/api/ping') {
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        sendJson(res, 200, {
          ok: true,
          service: 'memorycore-studio',
          host,
          port: actualPort,
          url: `http://${host}:${actualPort}`,
          uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
          root,
        });
        return;
      }

      if (pathname === '/api/snowluma' && (method === 'GET' || method === 'POST')) {
        if (!controlRequestAllowed(req) || !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
          sendJson(res, 403, { ok: false, error: '仅允许本机 Studio 操作' });
          return;
        }
        try {
          sendJson(res, 200, await (method === 'POST' ? snowLuma.start() : snowLuma.status()));
        } catch {
          sendJson(res, 500, { ok: false, error: 'SnowLuma 操作失败，请检查安装目录与本地日志' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/services') {
        const result = await serviceControl.listStatus({ protectedPid: process.pid });
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && /^\/api\/services\/(start-all|stop-all|restart-all)$/.test(pathname)) {
        if (!controlRequestAllowed(req)) {
          sendJson(res, 403, { ok: false, error: 'Control request header or origin rejected' });
          return;
        }
        const action = pathname.split('/').pop();
        const result = await serviceControl.run(action, null, { protectedPid: process.pid });
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      const serviceMatch = method === 'POST'
        ? pathname.match(/^\/api\/services\/([a-z0-9-]+)\/(start|stop|restart)$/)
        : null;
      if (serviceMatch) {
        if (!controlRequestAllowed(req)) {
          sendJson(res, 403, { ok: false, error: 'Control request header or origin rejected' });
          return;
        }
        const [, id, action] = serviceMatch;
        const result = await serviceControl.run(action, id, { protectedPid: process.pid });
        const status = result.ok ? 200 : result.state === 'unknown_service' ? 404 : 409;
        sendJson(res, status, result);
        return;
      }

      // 整体状态快照
      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, buildState());
        return;
      }

      // 生态全景：组件状态 + 可接入 MCP 客户端（只读探测）
      if (method === 'GET' && pathname === '/api/ecosystem') {
        sendJson(res, 200, { ok: true, ...(await listEcosystem({
          dir: root,
          studioUrl: 'http://' + host + ':' + server.address().port + '/',
          proxyUrl: getProxyStatus?.()?.url,
        })) });
        return;
      }

      // 快捷接入：预览或写入某家客户端的 MCP 配置（留 .bak，坏 JSON 不动）
      if (method === 'POST' && pathname === '/api/ecosystem/connect') {
        const body = await readJsonBody(req);
        const client = String(body.client || '').trim();
        let rendered;
        try {
          rendered = renderClientConfig(client, { dir: root });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: String(err?.message ?? err) });
          return;
        }
        if (!body.write) {
          sendJson(res, 200, {
            ok: true,
            preview: true,
            client,
            serverName: rendered.serverName,
            entry: rendered.entry,
            defaultPath: rendered.defaultPath,
            guide: rendered.guide,
          });
          return;
        }
        const merged = mergeMcpConfigFile(rendered.defaultPath, rendered.entry, {
          serverName: rendered.serverName,
        });
        sendJson(res, merged.ok ? 200 : 400, { ...merged, client, serverName: rendered.serverName });
        return;
      }

      // 预留：GitHub 安装/更新计划（只返回命令，绝不执行）
      if (method === 'POST' && pathname === '/api/ecosystem/github') {
        const body = await readJsonBody(req);
        const plan = planGithubAction(String(body.id || '').trim(), String(body.action || 'install').trim());
        sendJson(res, plan.ok || plan.reserved ? 200 : 400, plan);
        return;
      }

      // 受控执行：按需一键安装/更新附属组件，并自动挂载可挂载器官到 organs.json
      if (method === 'POST' && pathname === '/api/ecosystem/install') {
        const body = await readJsonBody(req);
        const id = String(body.id || '').trim();
        const action = String(body.action || 'install').trim();
        const autoMount = body.autoMount !== false;
        const result = await executeEcosystemAction(id, action, { dir: root, autoMount });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      // 修改新会话默认开关策略（持久化到 config.json）
      if (method === 'POST' && pathname === '/api/defaults') {
        const body = await readJsonBody(req);
        const cur = readCfg(root);
        const nextUser = existsSync(join(root, 'config.json'))
          ? safeReadJson(join(root, 'config.json'), {})
          : {};
        nextUser.sessionFlags = {
          defaultCollect: typeof body.defaultCollect === 'boolean'
            ? body.defaultCollect
            : cur.sessionFlags.defaultCollect,
          defaultInject: typeof body.defaultInject === 'boolean'
            ? body.defaultInject
            : cur.sessionFlags.defaultInject,
        };
        const merged = mergeConfig(nextUser);
        mkdirSync(root, { recursive: true });
        writeFileSync(join(root, 'config.json'), serializeConfig(nextUser), 'utf8');
        sendJson(res, 200, {
          ok: true,
          defaults: {
            collect: merged.sessionFlags.defaultCollect,
            inject: merged.sessionFlags.defaultInject,
          },
        });
        return;
      }

      // 模型档案管理
      if (method === 'GET' && pathname === '/api/providers') {
        sendJson(res, 200, { ok: true, providers: loadProviders(root).map(publicProvider) });
        return;
      }
      if (method === 'POST' && pathname === '/api/providers') {
        const body = await readJsonBody(req);
        const list = loadProviders(root);
        const id = String(body.id || `prov-${randomUUID().slice(0, 8)}`).trim();
        const idx = list.findIndex((p) => p.id === id);
        const prev = idx >= 0 ? list[idx] : {};
        const item = {
          id,
          name: String(body.name || prev.name || '未命名模型').trim(),
          baseUrl: String(body.baseUrl ?? prev.baseUrl ?? '').trim(),
          model: String(body.model ?? prev.model ?? '').trim(),
          // 留空保留旧 Key；显式传 "__CLEAR__" 才清空
          apiKey: body.apiKey === '__CLEAR__'
            ? ''
            : (typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : String(prev.apiKey ?? '')),
          temperature: Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : (prev.temperature ?? 0.7),
          systemPrompt: typeof body.systemPrompt === 'string' ? body.systemPrompt : String(prev.systemPrompt ?? ''),
        };
        if (!item.baseUrl || !item.model) {
          sendJson(res, 400, { ok: false, error: 'baseUrl 和 model 必填' });
          return;
        }
        if (idx >= 0) list[idx] = item;
        else list.push(item);
        saveProviders(root, list);
        sendJson(res, 200, { ok: true, provider: publicProvider(item), providers: list.map(publicProvider) });
        return;
      }
      if (method === 'POST' && ['/api/providers/sync-modelhub', '/api/providers/sync-magpie'].includes(pathname)) {
        const { syncProviders } = await import('./studio-provider-sync.mjs');
        await syncProviders({ req, res, pathname, root, fetchFn, loadProviders, saveProviders, publicProvider });
        return;
      }

      // 透明反代上游查看与免重启热切换（Magpie 3425 / ModelHub 3738 / 自定义直连）
      if (method === 'GET' && pathname === '/api/proxy/upstream') {
        const persisted = readProxyUpstreamConfig(root);
        const live = getProxyStatus ? getProxyStatus() : null;
        const currentUpstream = live?.upstream || persisted?.upstream || PROXY_UPSTREAM_PRESETS.modelhub;
        if (url.searchParams.get('summary') === '1') {
          sendJson(res, 200, {
            ok: true, upstream: currentUpstream, proxy: live,
            preset: live?.preset || persisted?.preset || inferUpstreamPreset(currentUpstream),
            modelMap: live?.modelMap || persisted?.modelMap || {},
          });
          return;
        }
        const probeLocal = async (urlStr) => {
          try {
            const r = await fetchFn(urlStr, { signal: AbortSignal.timeout(700) });
            return Boolean(r && r.ok);
          } catch {
            return false;
          }
        };
        const [magpieOnline, modelhubOnline] = await Promise.all([
          probeLocal('http://127.0.0.1:3425/v1/models'),
          probeLocal('http://127.0.0.1:3738/api/health'),
        ]);
        sendJson(res, 200, {
          ok: true,
          upstream: currentUpstream,
          preset: live?.preset || persisted?.preset || inferUpstreamPreset(currentUpstream),
          modelMap: live?.modelMap || persisted?.modelMap || {},
          presets: PROXY_UPSTREAM_PRESETS,
          gateways: {
            magpie: { url: PROXY_UPSTREAM_PRESETS.magpie, online: magpieOnline },
            modelhub: { url: PROXY_UPSTREAM_PRESETS.modelhub, online: modelhubOnline },
          },
          proxy: live,
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/proxy/upstream') {
        const body = await readJsonBody(req);
        let saved;
        try {
          saved = writeProxyUpstreamConfig(root, body || {});
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err?.message || String(err) });
          return;
        }
        let hotApplied = false;
        if (setProxyUpstream) {
          hotApplied = Boolean(setProxyUpstream(saved.upstream, {
            preset: saved.preset,
            modelMap: saved.modelMap,
          }));
        }
        sendJson(res, 200, {
          ok: true,
          ...saved,
          hotApplied,
          proxy: getProxyStatus ? getProxyStatus() : null,
        });
        return;
      }

      // 上游模型列表实时同步 + 3739 会话级模型热切（不依赖 ModelHub，任意 OpenAI 兼容网关通用）
      if (method === 'GET' && pathname === '/api/proxy/models') {
        const persisted = readProxyUpstreamConfig(root);
        const live = getProxyStatus ? getProxyStatus() : null;
        const currentUpstream = live?.upstream || persisted?.upstream || PROXY_UPSTREAM_PRESETS.modelhub;
        const currentPreset = live?.preset || persisted?.preset || inferUpstreamPreset(currentUpstream);
        const modelMap = live?.modelMap || persisted?.modelMap || {};
        const fp = join(root, 'proxy-models.json');
        const rawBindings = existsSync(fp) ? safeReadJson(fp, {}) : {};
        const bindings = rawBindings && typeof rawBindings === 'object' && !Array.isArray(rawBindings) ? rawBindings : {};

        const modelsUrl = `${String(currentUpstream).trim().replace(/\/+$/, '').replace(/\/v1$/i, '')}/v1/models`;
        let online = false;
        let models = [];
        try {
          const r = await fetchFn(modelsUrl, { signal: AbortSignal.timeout(2500) });
          if (r && r.ok) {
            const j = await r.json().catch(() => null);
            const list = Array.isArray(j?.data) ? j.data : [];
            online = true;
            const seen = new Set();
            for (const m of list) {
              const id = String(m?.id ?? '').trim();
              if (!id || /^memorycore-proxy$/i.test(id) || seen.has(id)) continue;
              seen.add(id);
              models.push({
                id,
                label: String(m?.display_name || m?.magpie_label || id).trim(),
                ownedBy: String(m?.owned_by || '').trim(),
                isGroup: id.startsWith('group/') || id.startsWith('auto/'),
              });
            }
          }
        } catch {
          online = false;
        }
        // 把已映射/已绑定的模型兜底并入，离线时下拉框也不空
        const existingIds = new Set(models.map((m) => m.id));
        for (const extraId of [...Object.values(modelMap), ...Object.values(bindings)]) {
          const id = String(extraId || '').trim();
          if (!id || existingIds.has(id)) continue;
          existingIds.add(id);
          models.push({ id, label: id, ownedBy: 'configured', isGroup: id.startsWith('group/') || id.startsWith('auto/') });
        }
        models.sort((a, b) => {
          const ra = a.id.startsWith('group/') ? 0 : a.id.startsWith('auto/') ? 1 : 2;
          const rb = b.id.startsWith('group/') ? 0 : b.id.startsWith('auto/') ? 1 : 2;
          return ra !== rb ? ra - rb : a.id.localeCompare(b.id);
        });
        sendJson(res, 200, {
          ok: true,
          upstream: currentUpstream,
          preset: currentPreset,
          online,
          total: models.length,
          models,
          bindings,
          modelMap,
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/proxy/models') {
        const body = await readJsonBody(req);
        const sid = normalizeSessionId(body?.sessionId) || 'proxy-default';
        const rawModel = typeof body?.model === 'string' ? body.model.trim() : '';
        if (rawModel.length > 160 || /[\r\n]/.test(rawModel)) {
          return sendJson(res, 400, { ok: false, error: '模型名称不合法（不得含换行且不超过 160 字符）' });
        }
        const fp = join(root, 'proxy-models.json');
        let bindings = {};
        if (existsSync(fp)) {
          const saved = safeReadJson(fp, {});
          if (saved && typeof saved === 'object' && !Array.isArray(saved)) bindings = saved;
        }
        if (!rawModel || rawModel === '__reset__') {
          delete bindings[sid];
        } else {
          bindings[sid] = rawModel;
        }
        atomicWriteJson(fp, bindings);
        sendJson(res, 200, { ok: true, sessionId: sid, model: bindings[sid] || null, bindings });
        return;
      }
      const provDelMatch = pathname.match(/^\/api\/providers\/([^/]+)$/);
      if (method === 'DELETE' && provDelMatch) {
        const id = decodeURIComponent(provDelMatch[1]);
        const list = loadProviders(root).filter((p) => p.id !== id);
        saveProviders(root, list);
        sendJson(res, 200, { ok: true, providers: list.map(publicProvider) });
        return;
      }
      const provTestMatch = pathname.match(/^\/api\/providers\/([^/]+)\/test$/);
      if (method === 'POST' && provTestMatch) {
        const id = decodeURIComponent(provTestMatch[1]);
        const prov = loadProviders(root).find((p) => p.id === id);
        if (!prov) return sendJson(res, 404, { ok: false, error: '找不到该模型档案' });
        const t0 = Date.now();
        const r = await callOpenAiCompat(
          prov,
          [{ role: 'user', content: '只回复两个字：连通' }],
          { maxTokens: 16, temperature: 0, timeoutMs: 25_000, fetchFn },
        );
        sendJson(res, 200, { ok: true, reply: r.reply, model: r.model, durMs: Date.now() - t0 });
        return;
      }

      // 会话级【采集 / 注入】开关（支持任意会话：Studio / DSH / MCP）
      if (method === 'POST' && pathname === '/api/flags') {
        const body = await readJsonBody(req);
        const sid = normalizeSessionId(body.sessionId);
        if (!sid) return sendJson(res, 400, { ok: false, error: '缺少有效的 sessionId' });
        const changes = [];
        if (typeof body.collect === 'boolean') changes.push(body.collect ? '开启采集' : '关闭采集');
        if (typeof body.inject === 'boolean') changes.push(body.inject ? '开启注入' : '关闭注入');
        const audit = createTrace({ op: 'flags', sessionId: sid, inputSummary: changes.join('、') });
        const out = setSession(root, sid, {
          ...(typeof body.collect === 'boolean' ? { collect: body.collect } : {}),
          ...(typeof body.inject === 'boolean' ? { inject: body.inject } : {}),
        });
        if (!out.ok) return sendJson(res, 400, out);
        if (changes.length) appendTrace(root, audit.finish());
        sendJson(res, 200, { ok: true, sessionId: sid, ...out.state });
        return;
      }
      const flagDelMatch = pathname.match(/^\/api\/flags\/([^/]+)$/);
      if (method === 'DELETE' && flagDelMatch) {
        const sid = decodeURIComponent(flagDelMatch[1]);
        const out = clearSession(root, sid);
        if (!out.ok) return sendJson(res, 400, out);
        sendJson(res, 200, { ok: true, sessionId: sid, ...out.state });
        return;
      }

      // 创建新对话
      if (method === 'POST' && pathname === '/api/sessions') {
        const body = await readJsonBody(req);
        const providers = loadProviders(root);
        const id = normalizeSessionId(body.id) || `studio-${randomUUID().slice(0, 12)}`;
        const now = localIsoNow();
        const sess = {
          id,
          title: String(body.title || '新对话').trim().slice(0, 60),
          providerId: String(body.providerId || providers[0]?.id || ''),
          personaId: normalizePersonaId(body.personaId) || DEFAULT_PERSONA_ID,
          createdAt: now,
          updatedAt: now,
          messages: [],
        };
        saveStudioSession(root, sess);
        if (typeof body.collect === 'boolean' || typeof body.inject === 'boolean') {
          setSession(root, id, {
            ...(typeof body.collect === 'boolean' ? { collect: body.collect } : {}),
            ...(typeof body.inject === 'boolean' ? { inject: body.inject } : {}),
          });
        }
        const f = readSession(root, id);
        sendJson(res, 200, { ok: true, session: { ...sess, collect: f.collect, inject: f.inject, flagsKnown: f.known } });
        return;
      }

      // 单个会话：读 / 改 / 删 / 发消息 / 抽取
      const sessMatch = pathname.match(/^\/api\/sessions\/([^/]+)(?:\/(chat|extract))?$/);
      if (sessMatch) {
        const sid = decodeURIComponent(sessMatch[1]);
        const sub = sessMatch[2] || '';

        if (!sub && method === 'GET') {
          const sess = readStudioSession(root, sid);
          if (!sess) return sendJson(res, 404, { ok: false, error: '会话不存在' });
          const f = readSession(root, sid);
          sendJson(res, 200, { ok: true, session: { ...sess, collect: f.collect, inject: f.inject, flagsKnown: f.known } });
          return;
        }
        if (!sub && method === 'PATCH') {
          const sess = readStudioSession(root, sid);
          if (!sess) return sendJson(res, 404, { ok: false, error: '会话不存在' });
          const body = await readJsonBody(req);
          if (typeof body.title === 'string' && body.title.trim()) sess.title = body.title.trim().slice(0, 60);
          if (typeof body.providerId === 'string' && body.providerId.trim()) sess.providerId = body.providerId.trim();
          const pidNext = normalizePersonaId(body.personaId);
          if (pidNext) sess.personaId = pidNext;
          sess.updatedAt = localIsoNow();
          saveStudioSession(root, sess);
          const f = readSession(root, sid);
          sendJson(res, 200, { ok: true, session: { ...sess, collect: f.collect, inject: f.inject, flagsKnown: f.known } });
          return;
        }
        if (!sub && method === 'DELETE') {
          const fp = sessionFile(root, sid);
          if (fp && existsSync(fp)) unlinkSync(fp);
          clearSession(root, sid);
          sendJson(res, 200, { ok: true, deleted: sid });
          return;
        }

        // 发一轮消息：按会话开关分别执行【注入】与【采集】
        if (sub === 'chat' && method === 'POST') {
          const sess = readStudioSession(root, sid);
          if (!sess) return sendJson(res, 404, { ok: false, error: '会话不存在' });
          const body = await readJsonBody(req);
          const userText = String(body.text ?? '').trim();
          if (!userText) return sendJson(res, 400, { ok: false, error: '消息不能为空' });

          const providers = loadProviders(root);
          const pid = String(body.providerId || sess.providerId || providers[0]?.id || '');
          const prov = providers.find((p) => p.id === pid);
          if (!prov) return sendJson(res, 400, { ok: false, error: '请先在左侧/顶栏配置一个可用的模型接口' });
          sess.providerId = prov.id;

          // ① 【注入】提取数据（受 session-flags.inject 控制）
          const personaId = normalizePersonaId(body.personaId) || normalizePersonaId(sess.personaId) || DEFAULT_PERSONA_ID;
          const injection = assembleContext(root, userText, {
            sessionId: sid,
            turnMode: body.turnMode || 'auto',
            recordUsegate: true,
            personaId,
          });

          // ② 【采集】原文落盘 · 用户侧（受 session-flags.collect 控制）
          const canCollect = collectAllowed(root, sid);
          let rawUserOk = false;
          if (canCollect) {
            const r = appendRawTurn(root, { sessionId: sid, role: 'user', text: userText, source: 'studio', personaId });
            rawUserOk = Boolean(r?.ok);
          }

          // 组装发给大模型的 messages
          const sysParts = [];
          if (prov.systemPrompt && prov.systemPrompt.trim()) sysParts.push(prov.systemPrompt.trim());
          // 角色卡（P4-3）：仅非默认角色、且本轮确实在注入时加一段——默认角色维持原样（p3 契约钉死 sys2 === ''）。
          // 永久档已经随 injection.text 注入过时不再重复一遍，只补角色名与口吻。
          const personaSeg = injection.injected && injection.text
            ? buildPersonaSegment(root, personaId, { includePinned: !injection.blocks?.pinned })
            : '';
          if (personaSeg) sysParts.push(personaSeg);
          if (injection.injected && injection.text) {
            sysParts.push(
              `${injection.text}\n\n（以上来自你的本地记忆核 memorycore，请自然融入对话，不要背诵或解释记忆块本身。）`,
            );
          }
          const history = (sess.messages || []).slice(-20).map((m) => ({
            role: m.role,
            content: m.content,
          }));
          const apiMessages = [
            ...(sysParts.length ? [{ role: 'system', content: sysParts.join('\n\n') }] : []),
            ...history,
            { role: 'user', content: userText },
          ];

          const t0 = Date.now();
          const llmRes = await callOpenAiCompat(prov, apiMessages, {
            fetchFn,
            source: 'memorycore-studio',
            workspace: root,
            sessionId: sid,
          });
          const durMs = Date.now() - t0;

          // ③ 【采集】原文落盘 · 助手侧（受 session-flags.collect 控制）
          let rawAsstOk = false;
          if (canCollect && llmRes.reply) {
            const r = appendRawTurn(root, { sessionId: sid, role: 'assistant', text: llmRes.reply, source: 'studio', personaId });
            rawAsstOk = Boolean(r?.ok);
          }

          // ④ 注入归因（旁路观测，只归因注入过的条目）
          let referencedIds = [];
          if (injection.injected && llmRes.reply) {
            try {
              const last = consumeLastInjection(sid);
              if (last) {
                referencedIds = detectReferencedIds(llmRes.reply, last.items || []);
                if (referencedIds.length) markReferenced(root, last.refId, referencedIds);
              }
            } catch { /* ignore */ }
          }

          const now = localIsoNow();
          if (sess.messages.length === 0 && (!sess.title || sess.title === '新对话')) {
            sess.title = [...userText].slice(0, 18).join('');
          }
          sess.messages.push({ role: 'user', content: userText, at: now });
          const asstMsg = {
            role: 'assistant',
            content: llmRes.reply,
            at: localIsoNow(),
            meta: {
              providerId: prov.id,
              model: llmRes.model,
              durMs,
              usage: llmRes.usage,
              injected: injection.injected,
              injectReason: injection.reason,
              turnMode: injection.turnMode,
              injectChars: injection.chars,
              pickedIds: injection.picked.map((x) => x.id),
              collectedRaw: rawUserOk || rawAsstOk,
              referencedIds,
            },
          };
          sess.messages.push(asstMsg);
          sess.updatedAt = asstMsg.at;
          saveStudioSession(root, sess);

          sendJson(res, 200, {
            ok: true,
            reply: llmRes.reply,
            message: asstMsg,
            injection,
            collected: { allowed: canCollect, rawUserOk, rawAsstOk },
            referencedIds,
            sessionTitle: sess.title,
          });
          return;
        }

        // 手动触发从当前会话抽取记忆
        if (sub === 'extract' && method === 'POST') {
          const sess = readStudioSession(root, sid);
          if (!sess) return sendJson(res, 404, { ok: false, error: '会话不存在' });
          const body = await readJsonBody(req);
          const providers = loadProviders(root);
          const pid = String(body.providerId || sess.providerId || providers[0]?.id || '');
          const prov = providers.find((p) => p.id === pid);
          if (!prov) return sendJson(res, 400, { ok: false, error: '找不到可用模型档案' });
          const out = await extractSessionMemories(root, sess, prov, {
            fetchFn,
            personaId: normalizePersonaId(body.personaId) || normalizePersonaId(sess.personaId) || DEFAULT_PERSONA_ID,
          });
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
      }

      // 实时预览记忆核注入块（不调模型，纯本地零成本）
      if (method === 'POST' && pathname === '/api/memory/preview') {
        const body = await readJsonBody(req);
        const sidPrev = normalizeSessionId(body.sessionId);
        const sessPrev = sidPrev ? readStudioSession(root, sidPrev) : null;
        const out = assembleContext(root, String(body.query || ''), {
          sessionId: body.sessionId,
          turnMode: body.turnMode || 'auto',
          recordUsegate: false,
          personaId: normalizePersonaId(body.personaId) || normalizePersonaId(sessPrev?.personaId) || DEFAULT_PERSONA_ID,
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      // 手动记一条记忆（传入 sessionId 时受采集开关控制）
      if (method === 'POST' && pathname === '/api/memory/remember') {
        const body = await readJsonBody(req);
        const sid = normalizeSessionId(body.sessionId);
        if (sid && !collectAllowed(root, sid)) {
          return sendJson(res, 403, { ok: false, error: `会话 ${sid} 的「采集」开关已关闭，不录入数据。请先打开采集开关。` });
        }
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { ok: false, error: '正文不能为空' });
        const kind = KINDS.includes(body.kind) ? body.kind : 'work';
        const tags = Array.isArray(body.tags)
          ? body.tags.map((t) => String(t).trim()).filter(Boolean)
          : String(body.tags ?? '').split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean);
        // 角色（P4-3）：显式 personaId 或该会话绑定的角色，非默认一律补 `persona:<id>` 标签。
        const sidPersona = sid ? normalizePersonaId(readStudioSession(root, sid)?.personaId) : '';
        const pid = normalizePersonaId(body.personaId) || sidPersona || DEFAULT_PERSONA_ID;
        if (pid !== DEFAULT_PERSONA_ID) {
          const tag = personaTagOf(pid);
          if (!tags.includes(tag)) tags.push(tag);
        }
        const cfg = readCfg(root);
        const enrichedManual = enrichDraftForWrite(
          { text, kind, tags },
          { referenceDate: new Date().toISOString() },
        );
        const w = writeNode(
          root,
          { text: enrichedManual.text, kind: enrichedManual.kind, tags: enrichedManual.tags, source: sid ? `studio:manual:${sid}` : 'studio:manual' },
          { guard: cfg.guard },
        );
        if (!w.ok) return sendJson(res, 400, { ok: false, reason: w.reason, error: `未写入（${w.reason}）`, nearest: w.nearest });
        sendJson(res, 200, { ok: true, id: w.id, item: w.item, warn: w.warn || null, addedDates: normalizeRelativeDates(text, new Date()) });
        return;
      }

      // 言行示范锚点
      if (method === 'GET' && pathname === '/api/exemplars') {
        const pidQ = normalizePersonaId(url.searchParams.get('personaId')) || DEFAULT_PERSONA_ID;
        sendJson(res, 200, { ok: true, personaId: pidQ, items: listExemplars(root, { personaId: pidQ }) });
        return;
      }
      if (method === 'POST' && pathname === '/api/exemplars') {
        const body = await readJsonBody(req);
        const scene = String(body.scene ?? '').trim();
        const user = String(body.user ?? '').trim();
        const reply = String(body.reply ?? '').trim();
        if (!scene || !user || !reply) return sendJson(res, 400, { ok: false, error: 'scene / user / reply 必填' });
        const tags = Array.isArray(body.tags) ? body.tags : ['studio'];
        const pidEx = normalizePersonaId(body.personaId) || DEFAULT_PERSONA_ID;
        const added = appendExemplar(root, { scene, user, reply, tags }, { personaId: pidEx });
        sendJson(res, 200, {
          ok: true,
          personaId: pidEx,
          item: added,
          items: listExemplars(root, { personaId: pidEx }),
        });
        return;
      }

      // 习惯层（P9）：读 / 加 / 删。三个入口（Studio、CLI、MCP）都走 src/habits.mjs，
      // 这里只做「取 personaId + 转发 + 把 ok:false 变成 4xx」——判定一律不在 HTTP 层重写。
      // 400 而不是 409：超限、重复、非法作用域对前端来说是同一类"这条没进去"，
      // 靠返回体里的 overLimit / duplicate 区分文案，别让人去记状态码。
      if (method === 'GET' && pathname === '/api/habits') {
        const pidQ = normalizePersonaId(url.searchParams.get('personaId')) || DEFAULT_PERSONA_ID;
        const list = listHabits(root, { personaId: pidQ });
        if (!list.ok) return sendJson(res, 200, { ok: false, personaId: pidQ, error: list.error, ...list });
        sendJson(res, 200, {
          ok: true,
          personaId: pidQ,
          path: list.path,
          items: list.items,
          count: list.count,
          chars: list.chars,
          overLimit: list.overLimit,
          warn: list.warn,
          maxItems: list.maxItems,
          maxChars: list.maxChars,
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/habits') {
        const body = await readJsonBody(req);
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { ok: false, error: 'text 必填' });
        // 非法 id **不回落默认**：写进别人名下比 rejects 更糟（改错了库还看不出来）
        const rawPid = String(body.personaId ?? '').trim();
        if (rawPid && !normalizePersonaId(rawPid)) {
          return sendJson(res, 400, { ok: false, error: `角色 id 不合法：${rawPid}` });
        }
        const pidW = normalizePersonaId(rawPid) || DEFAULT_PERSONA_ID;
        const added = addHabit(root, { text, scope: body.scope, personaId: pidW });
        if (!added.ok) {
          const list = listHabits(root, { personaId: pidW });
          return sendJson(res, 400, {
            ok: false,
            personaId: pidW,
            error: added.error,
            overLimit: added.overLimit === true,
            duplicate: added.duplicate === true,
            items: list.items ?? [],
            count: list.count ?? 0,
            chars: list.chars ?? 0,
            overLimitNow: list.overLimit === true,
            warn: list.warn ?? null,
            maxItems: list.maxItems,
            maxChars: list.maxChars,
          });
        }
        const afterW = listHabits(root, { personaId: pidW });
        sendJson(res, 200, {
          ok: true,
          personaId: pidW,
          path: added.path,
          item: added.item,
          items: added.items,
          count: added.count,
          chars: added.chars,
          overLimit: added.overLimit,
          warn: added.warn,
          maxItems: afterW.maxItems,
          maxChars: afterW.maxChars,
        });
        return;
      }
      if (method === 'DELETE' && pathname === '/api/habits') {
        const body = await readJsonBody(req).catch(() => ({}));
        const rawPid = String(body.personaId ?? url.searchParams.get('personaId') ?? '').trim();
        if (rawPid && !normalizePersonaId(rawPid)) {
          return sendJson(res, 400, { ok: false, error: `角色 id 不合法：${rawPid}` });
        }
        const pidD = normalizePersonaId(rawPid) || DEFAULT_PERSONA_ID;
        const idxRaw = body.index ?? url.searchParams.get('index');
        const match = body.match ?? url.searchParams.get('match');
        const rm = removeHabit(root, {
          index: idxRaw ?? undefined,
          match: typeof match === 'string' ? match : undefined,
          personaId: pidD,
        });
        if (!rm.ok) {
          const list = listHabits(root, { personaId: pidD });
          return sendJson(res, 400, { ok: false, personaId: pidD, error: rm.error, items: list.items ?? [], count: list.count ?? 0 });
        }
        sendJson(res, 200, {
          ok: true,
          personaId: pidD,
          path: rm.path,
          removed: rm.removed,
          removedItems: rm.removedItems,
          items: rm.items,
          count: rm.count,
          chars: rm.chars,
          overLimit: rm.overLimit,
          warn: rm.warn,
        });
        return;
      }

      // 实时账本
      if (method === 'GET' && pathname === '/api/ledger') {
        sendJson(res, 200, { ok: true, ledger: buildLedger(root), pinned: pinnedInfo(root) });
        return;
      }

      // 外部会话自动发现、增量同步与跨会话设置
      if (method === 'GET' && pathname === '/api/sync/config') {
        sendJson(res, 200, { ok: true, syncConfig: readSyncConfig(root), lastSync: lastSyncSummary });
        return;
      }
      if (method === 'POST' && pathname === '/api/sync/config') {
        const body = await readJsonBody(req);
        const next = writeSyncConfig(root, body);
        scheduleAutoSync();
        sendJson(res, 200, { ok: true, syncConfig: next });
        return;
      }
      if (method === 'POST' && pathname === '/api/sync/run') {
        const summary = runSyncNow();
        sendJson(res, 200, { ok: true, summary });
        return;
      }

      // 预览或抽取任意已发现的外部会话（DSH / JSONL，找不到源文件时兜底读 memory/raw/）
      const extMatch = pathname.match(/^\/api\/external-sessions\/([^/]+)\/(messages|extract)$/);
      if (extMatch) {
        const sid = decodeURIComponent(extMatch[1]);
        const sub = extMatch[2];
        const discovered = discoverExternalSessions(root, { watchDirs: activeWatchDirs(), limit: 200 });
        const hit = discovered.find((x) => x.sessionId === sid);
        const rawFallback = (!hit || !hit.filePath) ? readRawSessionMessages(root, sid, { limit: 120 }) : null;
        const hasSource = Boolean(hit?.filePath) || Boolean(rawFallback?.messages?.length);

        if (sub === 'messages' && method === 'GET') {
          const f = readSession(root, sid);
          if (hit?.filePath) {
            const parsed = readExternalSessionMessages(hit.filePath, { limit: 120 });
            sendJson(res, 200, {
              ok: true,
              session: {
                ...hit,
                collect: f.collect,
                inject: f.inject,
                messages: parsed.messages.map((m) => ({ role: m.role, content: m.text, at: m.ts })),
              },
            });
            return;
          }
          if (rawFallback?.messages?.length) {
            sendJson(res, 200, {
              ok: true,
              session: {
                sessionId: sid,
                source: 'raw',
                workspace: 'memory/raw 原文归档',
                title: sid,
                collect: f.collect,
                inject: f.inject,
                messages: rawFallback.messages.map((m) => ({ role: m.role, content: m.text, at: m.ts })),
              },
            });
            return;
          }
          return sendJson(res, 404, {
            ok: false,
            error: '未在监控目录或 memory/raw 中找到该会话的对话记录。请确认监控目录包含本机 ~/.dsh/sessions。',
          });
        }
        if (sub === 'extract' && method === 'POST') {
          if (!hasSource) {
            return sendJson(res, 404, { ok: false, error: '未找到该外部会话的对话内容，无法抽取' });
          }
          const body = await readJsonBody(req);
          const providers = loadProviders(root);
          const pid = String(body.providerId || providers[0]?.id || '');
          const prov = providers.find((p) => p.id === pid);
          if (!prov) return sendJson(res, 400, { ok: false, error: '请先配置一个可用模型档案用于抽取' });
          const msgs = hit?.filePath
            ? readExternalSessionMessages(hit.filePath, { limit: 80 }).messages
            : rawFallback.messages.slice(-80);
          const pseudoSess = {
            id: sid,
            messages: msgs.map((m) => ({ role: m.role, content: m.text })),
          };
          const out = await extractSessionMemories(root, pseudoSess, prov, { fetchFn });
          sendJson(res, out.ok ? 200 : 400, out);
          return;
        }
      }

      // 多角色（P4-5）：列表 / 保存 / 删除
      if (method === 'GET' && pathname === '/api/immune') {
        const days = Number(url.searchParams.get('days')) || 30;
        sendJson(res, 200, buildImmuneReport(root, { days }));
        return;
      }
      if (method === 'POST' && pathname === '/api/immune/mark-dead') {
        const body = await readJsonBody(req);
        const id = typeof body?.id === 'string' ? body.id.trim() : '';
        if (!id) return sendJson(res, 400, { ok: false, error: '缺少节点 id' });
        const supersededBy = typeof body?.supersededBy === 'string' && body.supersededBy.trim()
          ? body.supersededBy.trim()
          : undefined;
        const r = markDead(root, id, supersededBy ? { by: supersededBy } : {});
        if (!r?.ok) return sendJson(res, 400, { ok: false, error: String(r?.reason ?? '标死失败') });
        sendJson(res, 200, { ok: true, id, alreadyDead: Boolean(r.alreadyDead), immune: buildImmuneReport(root) });
        return;
      }
      if (method === 'GET' && pathname === '/api/sleep') {
        const date = url.searchParams.get('date') || '';
        const report = readSleepReport(root, date);
        sendJson(res, 200, { ok: true, report });
        return;
      }
      if (method === 'POST' && pathname === '/api/sleep/run') {
        const body = await readJsonBody(req);
        const out = runSleepConsolidation(root, {
          personaId: body?.personaId,
          lookbackDays: body?.lookbackDays,
        });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/api/sleep/apply') {
        const body = await readJsonBody(req);
        const out = applySleepSuggestion(root, body?.date || '', String(body?.id || ''));
        if (!out?.ok) return sendJson(res, 400, out);
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/api/sleep/reject') {
        const body = await readJsonBody(req);
        const out = rejectSleepSuggestion(root, body?.date || '', String(body?.id || ''));
        if (!out?.ok) return sendJson(res, 400, out);
        sendJson(res, 200, out);
        return;
      }
      if (method === 'GET' && pathname === '/api/proxy-personas') {
        const fp = join(root, 'proxy-personas.json');
        let bindings = {};
        try {
          if (existsSync(fp)) {
            const raw = JSON.parse(readFileSync(fp, 'utf8'));
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) bindings = raw;
          }
        } catch {
          bindings = {};
        }
        sendJson(res, 200, {
          ok: true,
          defaultSessionId: 'proxy-default',
          bindings,
          personas: publicPersonas(root),
        });
        return;
      }
      if (method === 'POST' && pathname === '/api/proxy-personas') {
        const body = await readJsonBody(req);
        const sid = normalizeSessionId(body?.sessionId) || 'proxy-default';
        const rawPid = typeof body?.personaId === 'string' ? body.personaId.trim() : '';
        const fp = join(root, 'proxy-personas.json');
        let bindings = {};
        try {
          if (existsSync(fp)) {
            const raw = JSON.parse(readFileSync(fp, 'utf8'));
            if (raw && typeof raw === 'object' && !Array.isArray(raw)) bindings = raw;
          }
        } catch {
          bindings = {};
        }
        if (!rawPid || rawPid === '__reset__') {
          delete bindings[sid];
        } else {
          const pid = normalizePersonaId(rawPid);
          const found = pid ? readPersona(root, pid) : null;
          if (!pid || !found) {
            return sendJson(res, 400, { ok: false, error: `找不到角色「${rawPid}」` });
          }
          bindings[sid] = pid;
        }
        const audit = createTrace({
          op: 'persona', sessionId: sid, personaId: bindings[sid] || 'default',
          inputSummary: bindings[sid] ? '切换反代角色' : '恢复默认角色',
        });
        atomicWriteJson(fp, bindings);
        appendTrace(root, audit.finish());
        sendJson(res, 200, { ok: true, sessionId: sid, personaId: bindings[sid] || null, bindings });
        return;
      }
      if (method === 'POST' && pathname === '/api/import-card') {
        const body = await readJsonBody(req);
        const out = await importCardToPersona(root, {
          personaId: body?.personaId,
          name: body?.name,
          cardText: typeof body?.cardText === 'string' ? body.cardText : '',
          shareFacts: body?.shareFacts === true,
          voicePreset: typeof body?.voicePreset === 'string' ? body.voicePreset : 'chat-short',
          distillMode: typeof body?.distillMode === 'string' ? body.distillMode : undefined,
          userTitle: typeof body?.userTitle === 'string' ? body.userTitle : undefined,
          assistantTitle: typeof body?.assistantTitle === 'string' ? body.assistantTitle : undefined,
          pinnedMaxChars: body?.pinnedMaxChars,
          mode: typeof body?.mode === 'string' ? body.mode : undefined,
          dryRun: Boolean(body?.dryRun),
        });
        if (!out?.ok) {
          return sendJson(res, 400, { ok: false, error: String(out?.error ?? '拆卡导入失败') });
        }
        sendJson(res, 200, { ...out, personas: publicPersonas(root) });
        return;
      }
      if (method === 'POST' && pathname === '/api/personas/import-legacy') {
        const body = await readJsonBody(req);
        const candidates = [
          body?.sourceDir ? resolve(String(body.sourceDir)) : '',
          resolve(root, '..', '..', 'memorycore', 'memory', 'personas'),
          resolve(root, '..', '..', '..', 'memorycore', 'memory', 'personas'),
          'Z:/DeepseekFatFish/WorkArea/memorycore/memory/personas',
        ].filter(Boolean);
        const srcDir = candidates.find((p) => existsSync(p) && resolve(p) !== resolve(join(root, 'personas')));
        if (!srcDir) {
          return sendJson(res, 404, { ok: false, error: '未找到上一版角色卡目录（memorycore/memory/personas）' });
        }
        const dstDir = join(root, 'personas');
        mkdirSync(dstDir, { recursive: true });
        const imported = [];
        const skipped = [];
        for (const ent of readdirSync(srcDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const target = join(dstDir, ent.name);
          if (existsSync(target) && !body?.overwrite) {
            skipped.push(ent.name);
            continue;
          }
          cpSync(join(srcDir, ent.name), target, { recursive: true, force: Boolean(body?.overwrite) });
          imported.push(ent.name);
        }
        sendJson(res, 200, { ok: true, sourceDir: srcDir, imported, skipped, personas: publicPersonas(root) });
        return;
      }
      if (method === 'GET' && pathname === '/api/personas') {
        sendJson(res, 200, { ok: true, personas: publicPersonas(root), voicePresets: VOICE_PRESETS });
        return;
      }
      if (method === 'POST' && pathname === '/api/personas') {
        const body = await readJsonBody(req);
        const payload = body && typeof body === 'object' ? { ...body } : {};
        const oldId = String(payload.oldId || '').trim();
        const newId = String(payload.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-');
        if (oldId && newId && oldId !== newId) {
          if (oldId === 'default') return sendJson(res, 400, { ok: false, error: 'default 默认角色不可修改代号' });
          const oldDir = join(root, 'personas', oldId);
          const newDir = join(root, 'personas', newId);
          if (!existsSync(oldDir)) return sendJson(res, 404, { ok: false, error: `原角色代号 ${oldId} 不存在` });
          if (existsSync(newDir)) return sendJson(res, 409, { ok: false, error: `目标角色代号 ${newId} 已存在` });
          renameSync(oldDir, newDir);
          const bindFile = join(root, 'proxy-personas.json');
          if (existsSync(bindFile)) {
            try {
              const binds = JSON.parse(readFileSync(bindFile, 'utf8'));
              let changed = false;
              for (const k of Object.keys(binds || {})) {
                if (binds[k] === oldId) { binds[k] = newId; changed = true; }
              }
              if (changed) writeFileSync(bindFile, JSON.stringify(binds, null, 2) + '\n', 'utf8');
            } catch {}
          }
          payload.id = newId;
        }
        const out = savePersona(root, payload);
        if (!out?.ok) {
          return sendJson(res, 400, { ok: false, error: String(out?.error ?? '角色保存失败') });
        }
        sendJson(res, 200, { ok: true, persona: out.persona, personas: publicPersonas(root) });
        return;
      }
      const personaManifestMatch = pathname.match(/^\/api\/personas\/([^/]+)\/manifest$/);
      if (method === 'GET' && personaManifestMatch) {
        const pidM = decodeURIComponent(personaManifestMatch[1]);
        const manifest = readPersonaManifest(root, pidM);
        const auditPath = join(root, 'personas', pidM, 'audit.json');
        let audit = null;
        if (existsSync(auditPath)) {
          try { audit = JSON.parse(readFileSync(auditPath, 'utf8')); } catch {}
        }
        sendJson(res, 200, { ok: true, personaId: pidM, manifest, audit });
        return;
      }
      const personaClearMemMatch = pathname.match(/^\/api\/personas\/([^/]+)\/clear-memory$/);
      if (method === 'POST' && personaClearMemMatch) {
        const pidClear = decodeURIComponent(personaClearMemMatch[1]);
        const isoRoot = isolatedMemoryRootOf(root, pidClear);
        const out = clearIsolatedPersonaMemory(root, pidClear);
        if (!out.ok) {
          return sendJson(res, 400, { ok: false, error: out.error });
        }
        if (isoRoot) evictOrganCache(isoRoot);
        sendJson(res, 200, {
          ok: true,
          personaId: out.personaId,
          clearedBytes: out.clearedBytes,
          personas: publicPersonas(root),
        });
        return;
      }
      const personaDelMatch = pathname.match(/^\/api\/personas\/([^/]+)$/);
      if (method === 'DELETE' && personaDelMatch) {
        const pidDel = decodeURIComponent(personaDelMatch[1]);
        const out = deletePersona(root, pidDel);
        if (!out?.ok) return sendJson(res, 400, { ok: false, error: String(out?.error ?? '角色删除失败') });
        sendJson(res, 200, { ok: true, deleted: pidDel, personas: publicPersonas(root) });
        return;
      }

      // ── 记忆体检 + 快照（P5-4）────────────────────────────────────────────
      // 体检报告：**永远是 200** —— 这是一份报告，不是一次失败的请求。
      // 有问题要说的是响应体里的 ok，不是 HTTP 状态（前端按状态码分支会把黄灯当断网）。
      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, buildHealth(root));
        return;
      }

      // ── 本地向量与检索增强 + 伴随反代状态面板（P8 Studio 集成）────────────────
      if (method === 'GET' && pathname === '/api/enhancer') {
        const cfg = readCfg(root);
        const health = await checkEnhancer(cfg);
        const vec = loadVectors(root);
        const ctrl = safeReadJson(join(root, 'enhancer-control.json'), null);
        const canControl = Boolean(Array.isArray(ctrl?.startCmd) && ctrl.startCmd.length && Array.isArray(ctrl?.stopCmd) && ctrl.stopCmd.length);
        const proxyStatus = getProxyStatus ? getProxyStatus() : null;
        sendJson(res, 200, {
          ok: true,
          ...health,
          vectors: {
            ok: vec.ok,
            count: vec.entries?.length || 0,
            dim: vec.dim || 0,
            model: vec.model || '',
          },
          canControl,
          proxy: proxyStatus,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/enhancer/toggle') {
        const body = await readJsonBody(req);
        const ctrl = safeReadJson(join(root, 'enhancer-control.json'), null);
        if (!Array.isArray(ctrl?.startCmd) || !ctrl.startCmd.length || !Array.isArray(ctrl?.stopCmd) || !ctrl.stopCmd.length) {
          return sendJson(res, 400, { ok: false, error: '未配置 memory/enhancer-control.json（需提供 startCmd / stopCmd）' });
        }
        const cfg = readCfg(root);
        const cur = await checkEnhancer(cfg);
        const isRunning = Boolean(cur.embedding.ok || cur.rerank.ok || cur.expand.ok);
        const want = body?.action === 'start' || body?.action === 'stop' ? body.action : (isRunning ? 'stop' : 'start');
        const cmdArr = want === 'start' ? ctrl.startCmd : ctrl.stopCmd;
        const execResult = await new Promise((resolveExec) => {
          execFile(cmdArr[0], cmdArr.slice(1), { timeout: 60000, windowsHide: true }, (err, stdout, stderr) => {
            resolveExec({ ok: !err, error: err?.message || '', out: String(stdout || stderr || '').trim().slice(0, 300) });
          });
        });
        const next = await checkEnhancer(cfg);
        sendJson(res, execResult.ok ? 200 : 500, {
          ok: execResult.ok,
          action: want,
          detail: execResult.out || execResult.error,
          ...next,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/enhancer/sync-vectors') {
        const cfg = readCfg(root);
        if (!cfg.embedding?.endpoint) {
          return sendJson(res, 400, { ok: false, error: '未配置 embedding.endpoint' });
        }
        const lib = loadLibrary(root);
        const r = await syncVectors(
          root,
          lib.items || [],
          (texts) => embedTexts(texts, cfg.embedding),
          { model: cfg.embedding.model || 'default', batchSize: cfg.embedding.batchSize },
        );
        sendJson(res, r.ok ? 200 : 502, {
          ok: r.ok,
          reused: r.reused ?? 0,
          computed: r.computed ?? 0,
          total: r.total ?? 0,
          dim: r.dim ?? 0,
          model: r.model ?? '',
          error: r.ok ? '' : (r.reason || 'sync-failed'),
        });
        return;
      }

      // ── Bot / 多客户端硬隔离路由模式开关（proxy / mcp / direct + 自动降级）────
      if (method === 'GET' && pathname === '/api/route') {
        const pid = url.searchParams.get('personaId') || 'default';
        const sid = url.searchParams.get('sessionId') || '';
        const cfg = readBotRouteConfig(root);
        const resolved = await resolveBotRoute(root, { personaId: pid, sessionId: sid });
        sendJson(res, 200, { ok: true, config: cfg, resolved });
        return;
      }

      if (method === 'POST' && pathname === '/api/route') {
        const body = await readJsonBody(req);
        const r = writeBotRouteConfig(root, body || {});
        if (!r.ok) return sendJson(res, 400, r);
        const resolved = await resolveBotRoute(root, { personaId: body?.personaId || 'default' });
        sendJson(res, 200, { ok: true, config: r.config, resolved });
        return;
      }

      if (method === 'GET' && pathname === '/api/snapshots') {
        let snapshots = [];
        try {
          snapshots = listSnapshots(root).map(publicSnapshot);
        } catch (e) {
          return sendJson(res, 200, { ok: false, snapshots: [], error: e?.message ?? String(e) });
        }
        sendJson(res, 200, { ok: true, snapshots });
        return;
      }

      if (method === 'POST' && pathname === '/api/snapshots') {
        const body = await readJsonBody(req);
        const note = typeof body?.note === 'string' ? body.note.trim().slice(0, 200) : '';
        // force：用户按了"一键快照"就是此刻真想要一份，不参与 24 小时去重
        // （去重是给自动触发路径省磁盘的，不该拦人）。
        const out = makeSnapshot(root, { force: true, suffix: noteSuffix(note) ?? undefined });
        if (!out?.ok) return sendJson(res, 400, { ok: false, error: String(out?.error ?? '快照失败') });
        const name = out?.name ?? null;
        let snapshot = name
          ? publicSnapshot(
              listSnapshots(root).find((s) => s.name === name) ?? {
                name,
                dir: out?.dir,
                manifest: out?.manifest ?? null,
                bytes: out?.manifest?.totalBytes ?? 0,
                suffix: noteSuffix(note),
              },
            )
          : null;
        if (snapshot && note && !snapshot.why) snapshot.why = note;
        sendJson(res, 200, { ok: true, snapshot, note, snapshots: listSnapshots(root).map(publicSnapshot) });
        return;
      }

      if (method === 'POST' && pathname === '/api/snapshots/restore') {
        const body = await readJsonBody(req);
        const name = body?.name;
        // 严格校验：非串 / 空 / 路径穿越 / 形状不对，一律 400 ——
        // 原始字符串**绝不**拼进任何路径（parseSnapshotName 只做形状校验，但它认的形状
        // 天然排除了 `/`、`\`、`..`、`:`，所以照它来比手写黑名单更不容易漏）。
        if (typeof name !== 'string' || !name.trim()) {
          return sendJson(res, 400, { ok: false, error: 'name 必须是非空字符串' });
        }
        const clean = name.trim();
        if (/[\\/:]/.test(clean) || clean.includes('..') || !parseSnapshotName(clean)) {
          return sendJson(res, 400, { ok: false, error: `不是合法的快照名：${clean}` });
        }
        // yes:true 才是真恢复 —— 不传只 dry run，一个字节都不写，前端会以为成功。
        const out = restoreSnapshot(root, clean, { yes: true });
        if (!out?.ok) return sendJson(res, 400, { ok: false, error: String(out?.error ?? '回滚失败') });
        sendJson(res, 200, {
          ok: true,
          restored: clean,
          dryRun: Boolean(out.dryRun),
          written: out.written ?? [],
          verify: out.verify ?? null,
          beforeSnapshot: out.beforeSnapshot ?? null,
          health: out.health ?? null,
          baseline: out.baseline ?? null,
          snapshots: listSnapshots(root).map(publicSnapshot),
        });
        return;
      }

      if (pathname.startsWith('/api/tobs/')) {
        const { handleTobs } = await import('./studio-tobs.mjs');
        await handleTobs({ req, res, url, method, root });
        return;
      }

      // 检索 LoRA 标准接口：状态查询、云端/本地一键切换、数据集导出与格式转换（P12）
      if (method === 'GET' && pathname === '/api/lora') {
        sendJson(res, 200, inspectLoraConfig(root));
        return;
      }
      if (method === 'POST' && pathname === '/api/lora/use') {
        const body = await readJsonBody(req);
        const out = configureLoraBackend(root, body);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }
      if (method === 'POST' && pathname === '/api/lora/export') {
        const body = await readJsonBody(req);
        const out = exportLoraDataset(root, body);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }
      if (method === 'POST' && pathname === '/api/lora/convert') {
        const body = await readJsonBody(req);
        const out = convertLoraDataset(body?.inputPath, body?.outPath, { toFormat: body?.toFormat });
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }

      // 专业记忆皮层与专长模型路由（P13）：单大脑按需挂载/卸载专业技能槽
      if (method === 'GET' && pathname === '/api/skills') {
        const idQ = url.searchParams.get('id');
        if (idQ) {
          const sk = readSkillPack(root, idQ);
          if (!sk) return sendJson(res, 404, { ok: false, error: `未找到专业技能：${idQ}` });
          return sendJson(res, 200, { ok: true, skill: sk });
        }
        sendJson(res, 200, { ok: true, skills: listSkillPacks(root) });
        return;
      }
      if (method === 'POST' && pathname === '/api/skills') {
        const body = await readJsonBody(req);
        const out = saveSkillPack(root, body);
        sendJson(res, out.ok ? 200 : 400, { ...out, skills: listSkillPacks(root) });
        return;
      }
      if (method === 'POST' && pathname === '/api/skills/knowledge') {
        const body = await readJsonBody(req);
        const out = addSkillKnowledge(root, body?.skillId, body);
        sendJson(res, out.ok ? 200 : 400, out);
        return;
      }
      if (method === 'DELETE' && pathname === '/api/skills') {
        const body = await readJsonBody(req).catch(() => ({}));
        const idD = body?.id || url.searchParams.get('id') || '';
        const out = deleteSkillPack(root, idD);
        sendJson(res, out.ok ? 200 : 400, { ...out, skills: listSkillPacks(root) });
        return;
      }

      if (await handleOrganHttp(req, res, { root, method, pathname, url, readJsonBody, sendJson })) return;
      if (await handleExtensionHub(req, res, { method, pathname, url, sendJson })) return;
      if (method === 'GET' && pathname === '/api/traces') {
        const limit = Number(url.searchParams.get('limit') || 30);
        const op = url.searchParams.get('op') || '';
        const personaId = url.searchParams.get('personaId') || '';
        const onlyErrors = ['1', 'true', 'yes'].includes(String(url.searchParams.get('onlyErrors') || '').toLowerCase());
        return sendJson(res, 200, { ok: true, items: listTraces(root, { limit, op, personaId, onlyErrors }) });
      }
      if (method === 'GET' && pathname.startsWith('/api/traces/')) {
        const traceId = decodeURIComponent(pathname.slice('/api/traces/'.length)).trim();
        const rec = getTraceById(root, traceId);
        if (!rec) return sendJson(res, 404, { ok: false, error: `未找到指定 traceId：${traceId}` });
        return sendJson(res, 200, { ok: true, trace: rec });
      }

      // P17：夜间自动代谢与分级自治策略配置 + 决策特征审计流水
      if (method === 'GET' && pathname === '/api/sleep/policy') {
        sendJson(res, 200, { ok: true, policy: readSleepPolicy(root) });
        return;
      }
      if (method === 'GET' && pathname === '/api/sleep/decisions') {
        const limit = Number(url.searchParams.get('limit') || 50);
        sendJson(res, 200, { ok: true, items: readSleepDecisionLog(root, { limit }) });
        return;
      }
      if (method === 'POST' && pathname === '/api/sleep/policy') {
        const body = await readJsonBody(req);
        const policy = writeSleepPolicy(root, body || {});
        const runRes = body?.runNow ? maybeRunScheduledSleep(root, { force: true }) : null;
        sendJson(res, 200, { ok: true, policy: runRes?.policy || policy, ...(runRes ? { runRes } : {}) });
        return;
      }

      // P18：双平面 EVIDENCE 按锚读取原话上下文
      if (method === 'POST' && pathname === '/api/evidence/read') {
        const body = await readJsonBody(req);
        if (!body?.ref || typeof body.ref !== 'object') {
          return sendJson(res, 400, { ok: false, error: '缺少有效的 ref 锚点对象' });
        }
        const out = readEvidenceAnchor(root, body.ref, {
          window: body?.window ?? 1,
          maxChars: body?.maxChars ?? 600,
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }

      // P18：历史无溯源孤儿治理（backfill 反查 raw 回填锚点 / verify 人工转正 / kill 墓碑切除）
      if (method === 'POST' && pathname === '/api/immune/orphans/heal') {
        const body = await readJsonBody(req);
        const out = healUngroundedNodes(root, {
          ids: Array.isArray(body?.ids) ? body.ids : undefined,
          mode: body?.mode || 'backfill',
          limit: body?.limit ?? 20,
        });
        sendJson(res, 200, out);
        return;
      }

      // P19：自传体成长年轮（按角色物理隔离、可追溯、需审阅通过才注入）
      if (method === 'GET' && pathname === '/api/biography') {
        const pid = normalizePersonaId(url.searchParams.get('personaId')) || DEFAULT_PERSONA_ID;
        const limit = Number(url.searchParams.get('limit') || 20);
        sendJson(res, 200, { ok: true, personaId: pid, rings: listBiographyRings(root, { personaId: pid, limit }) });
        return;
      }
      if (method === 'POST' && pathname === '/api/biography/generate') {
        const body = await readJsonBody(req);
        const pid = normalizePersonaId(body?.personaId) || DEFAULT_PERSONA_ID;
        const out = synthesizeBiographyRing(root, {
          personaId: pid,
          lookbackDays: body?.lookbackDays ?? 7,
          title: body?.title,
          summary: body?.summary,
          autoApprove: body?.autoApprove === true,
        });
        sendJson(res, out.ok ? 200 : 400, { ...out, rings: listBiographyRings(root, { personaId: pid }) });
        return;
      }
      if (method === 'POST' && pathname === '/api/biography/approve') {
        const body = await readJsonBody(req);
        const pid = normalizePersonaId(body?.personaId) || DEFAULT_PERSONA_ID;
        const out = approveBiographyRing(root, String(body?.id || ''), { personaId: pid, summary: body?.summary });
        sendJson(res, out.ok ? 200 : 400, { ...out, rings: listBiographyRings(root, { personaId: pid }) });
        return;
      }
      if (method === 'DELETE' && pathname === '/api/biography') {
        const body = await readJsonBody(req).catch(() => ({}));
        const pid = normalizePersonaId(body?.personaId || url.searchParams.get('personaId')) || DEFAULT_PERSONA_ID;
        const id = String(body?.id || url.searchParams.get('id') || '');
        const out = deleteBiographyRing(root, id, { personaId: pid });
        sendJson(res, out.ok ? 200 : 400, { ...out, rings: listBiographyRings(root, { personaId: pid }) });
        return;
      }

      sendJson(res, 404, { ok: false, error: `未知路由：${method} ${pathname}` });
    } catch (e) {
      sendJson(res, 500, { ok: false, error: e?.message ?? String(e) });
    }
  });

  return {
    server,
    root,
    host,
    port,
    async start() {
      const info = await listenHttp(server, host, port);
      scheduleAutoSync();
      return info;
    },
    stop() {
      if (syncTimer) { clearInterval(syncTimer); syncTimer = null; }
      if (sleepTimer) { clearInterval(sleepTimer); sleepTimer = null; }
      return new Promise((resStop) => {
        server.close(() => resStop());
      });
    },
  };
}
