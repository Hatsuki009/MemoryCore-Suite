// memorycore/src/tobs-sync.mjs —— tobs (botharness) Bot 自动扫描、角色同步与 ModelHub 零侵入接管
//
// 设计原则（零侵入 / 尽量无感 / 兼容插件升级）：
//   1. 只读扫描本机 botharness 目录（~/.dsh/botharness/bots/*/memory/），绝不修改 tobs 插件源码、
//      绝不写入 botharness.db、绝不修改 bot 原 SOUL.md（避免破坏 tobs 的 git 记忆校验与后续升级）。
//   2. 同步时将原 SOUL.md 备份到 <memorycoreRoot>/backups/，再用 importCard 拆入独立隔离角色（shareFacts: false），
//      映射关系保存在 <memorycoreRoot>/tobs-sync.json，重复扫描/同步幂等且不覆盖已有 habits.md。
//   3. ModelHub 接管完全走 ModelHub 官方 HTTP API：
//        · 为每个 bot 注册专属内部供应商 memorycore-<personaId> -> <proxyUrl>/p/<personaId>/s/<personaId>/v1
//        · 注册逻辑别名（主链走 memorycore 反代，备链自动复刻 ModelHub 现有云端线路实现反代宕机毫秒级降级）
//        · 调用 ModelHub 自带的 /api/dsh/sync/register-provider 刷新 DSH 的 modelhub 模型目录
//      取消接管时仅禁用别名里的 memorycore 主链，别名自动平滑直连云端，正在使用该别名的 bot 零报错。

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { readBotRouteConfig } from './bot-route.mjs';
import { importCardToPersona } from './import-card.mjs';
import { DEFAULT_PERSONA_ID, listPersonas, normalizePersonaId } from './personas.mjs';

const STATE_FILE = 'tobs-sync.json';
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;

/** 默认 botharness 数据目录（跨平台，绝不硬编码用户名或盘符）。 */
export function defaultTobsDir() {
  const envDir = String(process.env.TOBS_BOTHARNESS_DIR || '').trim();
  if (envDir) return envDir;
  const dshHome = String(process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh');
  return join(dshHome, 'botharness');
}

function defaultModelHubUrl(root, opts = {}) {
  const explicit = String(opts.modelhubUrl || process.env.MODELHUB_URL || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const routeCfg = readBotRouteConfig(root);
  const up = String(routeCfg.upstreamUrl || 'http://127.0.0.1:3738/v1').trim();
  return up.replace(/\/v1\/?$/i, '').replace(/\/+$/, '') || 'http://127.0.0.1:3738';
}

function defaultProxyUrl(root, opts = {}) {
  const explicit = String(opts.proxyUrl || '').trim();
  if (explicit) return explicit.replace(/\/+$/, '');
  const routeCfg = readBotRouteConfig(root);
  return String(routeCfg.proxyUrl || 'http://127.0.0.1:3739').trim().replace(/\/+$/, '');
}

function sha12(text) {
  return createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex').slice(0, 12);
}

function statePathOf(root) {
  return join(String(root ?? ''), STATE_FILE);
}

/** 读取已同步映射状态（永不抛）。 */
export function readTobsSyncState(root) {
  const p = statePathOf(root);
  try {
    if (!existsSync(p)) return { schema: 1, bots: {} };
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.bots !== 'object' || Array.isArray(raw.bots)) {
      return { schema: 1, bots: {} };
    }
    return { schema: 1, bots: { ...raw.bots } };
  } catch {
    return { schema: 1, bots: {} };
  }
}

function writeTobsSyncState(root, state) {
  const p = statePathOf(root);
  mkdirSync(String(root), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, `${JSON.stringify({ schema: 1, bots: state.bots || {} }, null, 2)}\n`, 'utf8');
    renameSync(tmp, p);
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * 为 tobs bot 推导稳定的 memorycore personaId。
 * 规则：优先保留已绑定 id；其次匹配同名已有隔离角色；否则用 `tobs-<slug尾8位>`（纯 ASCII 合法且全局唯一）。
 */
function suggestPersonaId(slug, displayName, savedEntry, existingPersonas) {
  if (savedEntry?.personaId && normalizePersonaId(savedEntry.personaId)) {
    return normalizePersonaId(savedEntry.personaId);
  }
  const cleanName = String(displayName || '').trim();
  if (cleanName) {
    const byName = existingPersonas.find(
      (p) => p.id !== DEFAULT_PERSONA_ID && p.id.startsWith('tobs-') && String(p.name || '').trim() === cleanName,
    );
    if (byName) return byName.id;
  }
  const cleanSlug = String(slug || '').toLowerCase().replace(/^bot-/, '').replace(/[^a-z0-9]/g, '');
  const suffix = cleanSlug.slice(0, 8) || sha12(slug).slice(0, 8);
  const asciiName = String(displayName || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 18);
  const candidate = asciiName ? `tobs-${asciiName}-${suffix.slice(0, 4)}` : `tobs-${suffix}`;
  return normalizePersonaId(candidate) || `tobs-${sha12(slug).slice(0, 8)}`;
}

function suggestAliasId(personaId, savedEntry, mhAliases = []) {
  if (savedEntry?.aliasId) return String(savedEntry.aliasId).trim();
  // 如果 ModelHub 里已有指向该 persona 路径的别名，直接复用它（避免建重复别名）
  const expectedProvider = `memorycore-${personaId}`;
  const found = (Array.isArray(mhAliases) ? mhAliases : []).find(
    (a) => Array.isArray(a?.targets) && a.targets.some((t) => t?.providerId === expectedProvider),
  );
  if (found?.id) return String(found.id);
  const stripped = String(personaId || '').replace(/^tobs-/, '');
  return normalizePersonaId(`tobs-${stripped}`) || `tobs-${sha12(personaId).slice(0, 6)}`;
}

/** 尝试只读读取 botharness.db 中的 persona_bots.modelPlan（失败静默返回空 Map）。 */
async function readBotModelPlansSafe(tobsDir) {
  const map = new Map();
  const dbPath = join(tobsDir, 'botharness.db');
  if (!existsSync(dbPath)) return map;
  let db = null;
  try {
    const sqlite = await import('node:sqlite');
    if (typeof sqlite?.DatabaseSync !== 'function') return map;
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare('SELECT body FROM persona_bots').all();
    for (const row of rows) {
      try {
        const b = JSON.parse(row.body);
        if (b?.slug) {
          map.set(String(b.slug), {
            displayName: String(b.displayName || '').trim(),
            orchestrator: b.modelPlan?.orchestrator || null,
          });
        }
      } catch {
        /* ignore single malformed row */
      }
    }
  } catch {
    /* 老版本 Node 或锁冲突时静默跳过，只靠文件系统扫描即可 */
  } finally {
    try {
      db?.close?.();
    } catch {
      /* ignore */
    }
  }
  return map;
}

async function fetchJsonSafe(fetchFn, url, opts = {}, timeoutMs = 1800) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...opts, signal: ctrl.signal });
    const data = await res.json().catch(() => null);
    return { ok: Boolean(res?.ok), status: Number(res?.status || 0), data };
  } catch (e) {
    return { ok: false, status: 0, data: null, error: e?.message ?? String(e) };
  } finally {
    clearTimeout(timer);
  }
}

async function probeModelHub(modelhubUrl, fetchFn) {
  const [pRes, aRes] = await Promise.all([
    fetchJsonSafe(fetchFn, `${modelhubUrl}/api/providers`),
    fetchJsonSafe(fetchFn, `${modelhubUrl}/api/aliases`),
  ]);
  if (!pRes.ok || !aRes.ok) {
    return {
      online: false,
      url: modelhubUrl,
      providers: [],
      aliases: [],
      error: pRes.error || aRes.error || `HTTP ${pRes.status || aRes.status}`,
    };
  }
  return {
    online: true,
    url: modelhubUrl,
    providers: Array.isArray(pRes.data?.providers) ? pRes.data.providers : [],
    aliases: Array.isArray(aRes.data?.aliases) ? aRes.data.aliases : [],
    error: null,
  };
}

/** 从 ModelHub 现有已启用配置中自动提取降级备链（绝不硬编码任何供应商 id）。 */
function inferFallbackChain(mhState) {
  const providers = Array.isArray(mhState?.providers) ? mhState.providers : [];
  const aliases = Array.isArray(mhState?.aliases) ? mhState.aliases : [];
  const enabledNonFish = new Map(
    providers
      .filter((p) => p && p.enabled !== false && p.baseUrl && !String(p.id || '').startsWith('memorycore-'))
      .map((p) => [p.id, p]),
  );

  // 1. 优先从现有已启用别名（如 dsh / qq-chat / chat-fast）复刻真实云端备链
  const preferredAliasOrder = ['dsh', 'qq-chat', 'chat-fast'];
  const sortedAliases = [...aliases].sort((a, b) => {
    const ia = preferredAliasOrder.indexOf(a?.id);
    const ib = preferredAliasOrder.indexOf(b?.id);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });

  let baseModel = '';
  const fallbackTargets = [];
  const seen = new Set();

  for (const al of sortedAliases) {
    if (!al || al.enabled === false || !Array.isArray(al.targets)) continue;
    const validTargets = al.targets.filter(
      (t) => t && t.enabled !== false && enabledNonFish.has(t.providerId) && t.model,
    );
    if (!validTargets.length) continue;
    if (!baseModel) baseModel = String(al.id);
    for (const t of validTargets) {
      const key = `${t.providerId}::${t.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      fallbackTargets.push({ providerId: t.providerId, model: t.model, enabled: true });
      if (fallbackTargets.length >= 4) break;
    }
    if (fallbackTargets.length >= 2) break;
  }

  // 2. 如果没有已启用别名，退回到任意已启用非 memorycore 供应商的第一个模型
  if (!fallbackTargets.length) {
    for (const p of enabledNonFish.values()) {
      const m = Array.isArray(p.models) && p.models.length ? String(p.models[0]) : '';
      if (!m) continue;
      fallbackTargets.push({ providerId: p.id, model: m, enabled: true });
      if (!baseModel) baseModel = `${p.id}/${m}`;
      if (fallbackTargets.length >= 2) break;
    }
  }

  return {
    baseModel: baseModel || 'auto',
    fallbackTargets,
  };
}

function readSingleDiskBot(botsDir, slug, dbMeta) {
  const memDir = join(botsDir, slug, 'memory');
  if (!existsSync(memDir)) return null;
  const soulPath = join(memDir, 'SOUL.md');
  const botJsonPath = join(memDir, '.botharness', 'bot.json');

  let displayName = dbMeta?.displayName || slug;
  let bio = '';
  let tags = [];
  if (existsSync(botJsonPath)) {
    try {
      const bj = JSON.parse(readFileSync(botJsonPath, 'utf8'));
      if (bj?.name) displayName = String(bj.name).trim();
      if (bj?.bio) bio = String(bj.bio).trim();
      if (Array.isArray(bj?.tags)) tags = bj.tags.map(String).slice(0, 8);
    } catch {
      /* ignore */
    }
  }

  let soulChars = 0;
  let soulHash = '';
  let soulMtime = null;
  const hasSoul = existsSync(soulPath);
  if (hasSoul) {
    try {
      const raw = readFileSync(soulPath, 'utf8');
      soulChars = [...raw].length;
      soulHash = sha12(raw);
      soulMtime = statSync(soulPath).mtime.toISOString();
    } catch {
      /* ignore */
    }
  }

  return {
    slug,
    displayName,
    bio,
    tags,
    hasSoul,
    soulPath: hasSoul ? soulPath : '',
    soulChars,
    soulHash,
    soulMtime,
    currentModelPlan: dbMeta?.orchestrator || null,
  };
}

/**
 * 自动扫描本机 tobs (botharness) 里的全部 Bot，并结合 memorycore 与 ModelHub 状态给出同步/接管建议。
 */
export async function scanTobsBots(root, opts = {}) {
  const tobsDir = String(opts.tobsDir || defaultTobsDir());
  const botsDir = join(tobsDir, 'bots');
  const modelhubUrl = defaultModelHubUrl(root, opts);
  const proxyUrl = defaultProxyUrl(root, opts);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  const [dbPlans, mh] = await Promise.all([
    readBotModelPlansSafe(tobsDir),
    opts.probeModelHub === false
      ? Promise.resolve({ online: false, url: modelhubUrl, providers: [], aliases: [], error: 'skipped' })
      : probeModelHub(modelhubUrl, fetchFn),
  ]);

  if (!existsSync(botsDir)) {
    return {
      ok: true,
      found: false,
      tobsDir,
      modelhub: { online: mh.online, url: mh.url, error: mh.error },
      proxyUrl,
      bots: [],
      summary: {
        total: 0,
        syncedCount: 0,
        outdatedCount: 0,
        unsyncedCount: 0,
        takeoverCount: 0,
        needsSyncCount: 0,
        needsTakeoverCount: 0,
        shouldPrompt: false,
      },
    };
  }

  const state = readTobsSyncState(root);
  const existingPersonas = listPersonas(root);
  const personaMap = new Map(existingPersonas.map((p) => [p.id, p]));

  const entries = readdirSync(botsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && SLUG_RE.test(d.name))
    .map((d) => d.name)
    .sort();

  const bots = [];
  for (const slug of entries) {
    const disk = readSingleDiskBot(botsDir, slug, dbPlans.get(slug));
    if (!disk) continue;
    const saved = state.bots[slug] || null;
    const personaId = suggestPersonaId(slug, disk.displayName, saved, existingPersonas);
    const personaExists = personaMap.has(personaId);
    const aliasId = suggestAliasId(personaId, saved, mh.aliases);
    const providerId = `memorycore-${personaId}`;

    // 判断 ModelHub 实际接管状态：优先认实时 ModelHub 路由（供应商存在且启用，或别名里主链指向该 memorycore 路径）
    const expectedBase = `${proxyUrl}/p/${personaId}/s/${personaId}/v1`;
    const mhProvider = mh.providers.find(
      (p) => p.id === providerId || String(p.baseUrl || '').replace(/\/+$/, '') === expectedBase,
    );
    const mhAlias = mh.aliases.find(
      (a) =>
        a.id === aliasId ||
        (Array.isArray(a.targets) &&
          a.targets.some((t) => t.providerId === (mhProvider?.id || providerId))),
    );
    const primaryTarget = mhAlias?.targets?.find(
      (t) => t.providerId === (mhProvider?.id || providerId),
    );
    const takeoverActive = Boolean(
      mh.online &&
        mhProvider &&
        mhProvider.enabled !== false &&
        mhAlias &&
        mhAlias.enabled !== false &&
        primaryTarget &&
        primaryTarget.enabled !== false,
    );

    let syncStatus = 'unsynced';
    if (personaExists) {
      if (saved?.soulHash && disk.soulHash && saved.soulHash !== disk.soulHash) {
        syncStatus = 'outdated';
      } else {
        syncStatus = 'synced';
      }
    }

    const activeAliasId = mhAlias?.id || aliasId;
    const botUsingTakeover = Boolean(
      disk.currentModelPlan &&
        disk.currentModelPlan.provider === 'modelhub' &&
        disk.currentModelPlan.model === activeAliasId,
    );

    bots.push({
      ...disk,
      personaId,
      personaExists,
      syncStatus,
      syncedAt: saved?.syncedAt || null,
      takeover: {
        enabled: takeoverActive,
        aliasId: activeAliasId,
        providerId: mhProvider?.id || providerId,
        proxyBaseUrl: expectedBase,
        botSelected: botUsingTakeover,
      },
    });
  }

  const syncedCount = bots.filter((b) => b.syncStatus === 'synced').length;
  const outdatedCount = bots.filter((b) => b.syncStatus === 'outdated').length;
  const unsyncedCount = bots.filter((b) => b.syncStatus === 'unsynced').length;
  const takeoverCount = bots.filter((b) => b.takeover.enabled).length;
  const needsSyncCount = unsyncedCount + outdatedCount;
  const needsTakeoverCount = bots.filter((b) => b.hasSoul && !b.takeover.enabled).length;

  return {
    ok: true,
    found: bots.length > 0,
    tobsDir,
    modelhub: { online: mh.online, url: mh.url, error: mh.error },
    proxyUrl,
    bots,
    summary: {
      total: bots.length,
      syncedCount,
      outdatedCount,
      unsyncedCount,
      takeoverCount,
      needsSyncCount,
      needsTakeoverCount,
      shouldPrompt: bots.length > 0 && (needsSyncCount > 0 || needsTakeoverCount > 0),
    },
  };
}

/**
 * 同步单个 tobs bot 到 memorycore 独立隔离角色（零改动原 bot 文件）。
 * 当 opts.takeover === true 时，自动连带开启 ModelHub 接管。
 */
export async function syncTobsBot(root, slug, opts = {}) {
  const cleanSlug = String(slug ?? '').trim();
  if (!SLUG_RE.test(cleanSlug)) {
    return { ok: false, error: `无效的 tobs bot slug：${cleanSlug}` };
  }

  const scan = await scanTobsBots(root, { ...opts, probeModelHub: Boolean(opts.takeover) });
  const bot = scan.bots.find((b) => b.slug === cleanSlug);
  if (!bot) return { ok: false, error: `未找到 tobs bot：${cleanSlug}` };
  if (!bot.hasSoul || !bot.soulPath) {
    return { ok: false, error: `Bot「${bot.displayName}」缺少 SOUL.md，无法拆卡同步` };
  }

  const targetPersonaId = normalizePersonaId(opts.personaId) || bot.personaId;
  if (!targetPersonaId || targetPersonaId === DEFAULT_PERSONA_ID) {
    return { ok: false, error: '目标角色 id 不可为空或 default' };
  }

  // 备份原 SOUL.md 到 memorycore 自己的 backups/ 目录（绝不写原 bot 目录）
  const backupDir = join(String(root), 'backups');
  mkdirSync(backupDir, { recursive: true });
  const backupPath = join(backupDir, `${targetPersonaId}-SOUL.md.bak`);
  copyFileSync(bot.soulPath, backupPath);

  const imported = await importCardToPersona(root, {
    filePath: bot.soulPath,
    personaId: targetPersonaId,
    name: bot.displayName,
    shareFacts: false,
    voicePreset: opts.voicePreset || 'chat-short',
  });
  if (!imported.ok) {
    return { ok: false, error: `拆卡同步失败：${imported.error}` };
  }

  const state = readTobsSyncState(root);
  const prev = state.bots[cleanSlug] || {};
  state.bots[cleanSlug] = {
    slug: cleanSlug,
    displayName: bot.displayName,
    personaId: targetPersonaId,
    aliasId: opts.aliasId || prev.aliasId || bot.takeover.aliasId,
    providerId: `memorycore-${targetPersonaId}`,
    soulHash: bot.soulHash,
    soulChars: bot.soulChars,
    backupPath,
    syncedAt: new Date().toISOString(),
    takeoverEnabled: Boolean(prev.takeoverEnabled || bot.takeover.enabled),
  };
  writeTobsSyncState(root, state);

  let takeover = null;
  if (opts.takeover === true) {
    takeover = await enableModelHubTakeover(root, cleanSlug, {
      ...opts,
      personaId: targetPersonaId,
      aliasId: state.bots[cleanSlug].aliasId,
    });
  }

  return {
    ok: true,
    slug: cleanSlug,
    displayName: bot.displayName,
    personaId: targetPersonaId,
    backupPath,
    imported,
    takeover,
  };
}

/**
 * 为指定 tobs bot 开启 ModelHub 零侵入接管（未同步时自动先同步，一键到位）。
 */
export async function enableModelHubTakeover(root, slug, opts = {}) {
  const cleanSlug = String(slug ?? '').trim();
  if (!SLUG_RE.test(cleanSlug)) {
    return { ok: false, error: `无效的 tobs bot slug：${cleanSlug}` };
  }

  const modelhubUrl = defaultModelHubUrl(root, opts);
  const proxyUrl = defaultProxyUrl(root, opts);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;

  const scan = await scanTobsBots(root, { ...opts, modelhubUrl, proxyUrl, probeModelHub: true });
  let bot = scan.bots.find((b) => b.slug === cleanSlug);
  if (!bot) return { ok: false, error: `未找到 tobs bot：${cleanSlug}` };

  if (!scan.modelhub.online) {
    return {
      ok: false,
      modelhubOffline: true,
      error: `ModelHub (${modelhubUrl}) 未运行，请先启动 ModelHub 后再开启接管`,
    };
  }

  // 如果尚未同步角色，自动先完成拆卡同步，做到真正一键无感
  if (!bot.personaExists) {
    const syncRes = await syncTobsBot(root, cleanSlug, { ...opts, takeover: false });
    if (!syncRes.ok) return syncRes;
    const rescan = await scanTobsBots(root, { ...opts, modelhubUrl, proxyUrl, probeModelHub: true });
    bot = rescan.bots.find((b) => b.slug === cleanSlug) || bot;
  }

  const personaId = normalizePersonaId(opts.personaId) || bot.personaId;
  const aliasId = String(opts.aliasId || bot.takeover.aliasId || personaId).trim();
  const providerId = `memorycore-${personaId}`;
  const proxyBaseUrl = `${proxyUrl}/p/${personaId}/s/${personaId}/v1`;

  const mh = await probeModelHub(modelhubUrl, fetchFn);
  const { baseModel, fallbackTargets } = inferFallbackChain(mh);

  // 1. 注册/启用 memorycore 专属本地供应商
  const pRes = await fetchJsonSafe(
    fetchFn,
    `${modelhubUrl}/api/providers`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: providerId,
        name: `memorycore 记忆反代 · ${bot.displayName}`,
        baseUrl: proxyBaseUrl,
        apiKey: 'mh-dsh',
        models: [baseModel],
        enabled: true,
      }),
    },
    5000,
  );
  if (!pRes.ok || pRes.data?.ok === false) {
    return { ok: false, error: `ModelHub 注册供应商失败：${pRes.data?.error || pRes.error || pRes.status}` };
  }

  // 2. 注册/更新主备逻辑别名（主链走 memorycore 反代，备链自动降级直连云端）
  const targets = [
    { providerId, model: baseModel, enabled: true },
    ...fallbackTargets,
  ];
  const aRes = await fetchJsonSafe(
    fetchFn,
    `${modelhubUrl}/api/aliases`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: aliasId,
        name: `${bot.displayName}（memorycore 记忆+习惯 · 故障自动直连降级）`,
        description: `tobs Bot「${bot.displayName}」专属 ModelHub 接管别名，反代故障自动 Failover 直连云端，零侵入插件`,
        enabled: true,
        targets,
      }),
    },
    5000,
  );
  if (!aRes.ok || aRes.data?.ok === false) {
    return { ok: false, error: `ModelHub 注册别名失败：${aRes.data?.error || aRes.error || aRes.status}` };
  }

  // 3. 调用 ModelHub 原生 dsh-sync 刷新 DSH 的 modelhub 模型目录（可选跳过，批量时末尾统一刷一次）
  let dshSync = null;
  if (opts.syncDsh !== false) {
    const sRes = await fetchJsonSafe(
      fetchFn,
      `${modelhubUrl}/api/dsh/sync/register-provider`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profiles: Array.isArray(opts.profiles) ? opts.profiles : ['desktop'] }),
      },
      6000,
    );
    dshSync = { ok: Boolean(sRes.ok && sRes.data?.ok !== false), error: sRes.data?.error || sRes.error || null };
  }

  const state = readTobsSyncState(root);
  const prev = state.bots[cleanSlug] || {};
  state.bots[cleanSlug] = {
    ...prev,
    slug: cleanSlug,
    displayName: bot.displayName,
    personaId,
    aliasId,
    providerId,
    soulHash: prev.soulHash || bot.soulHash,
    soulChars: prev.soulChars || bot.soulChars,
    syncedAt: prev.syncedAt || new Date().toISOString(),
    takeoverEnabled: true,
    takeoverAt: new Date().toISOString(),
  };
  writeTobsSyncState(root, state);

  return {
    ok: true,
    slug: cleanSlug,
    displayName: bot.displayName,
    personaId,
    aliasId,
    providerId,
    proxyBaseUrl,
    baseModel,
    fallbackCount: fallbackTargets.length,
    dshSync,
    tip: `已开启 ModelHub 接管：在 tobs 中将「${bot.displayName}」选为 modelhub / ${aliasId} 即可无感生效`,
  };
}

/**
 * 平滑关闭指定 tobs bot 的 ModelHub 接管：
 * 只停用别名中的 memorycore 主链，保留云端备链，确保正在使用该别名的 bot 零报错直接回落云端。
 */
export async function disableModelHubTakeover(root, slug, opts = {}) {
  const cleanSlug = String(slug ?? '').trim();
  if (!SLUG_RE.test(cleanSlug)) {
    return { ok: false, error: `无效的 tobs bot slug：${cleanSlug}` };
  }

  const modelhubUrl = defaultModelHubUrl(root, opts);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const scan = await scanTobsBots(root, { ...opts, modelhubUrl, probeModelHub: true });
  const bot = scan.bots.find((b) => b.slug === cleanSlug);
  if (!bot) return { ok: false, error: `未找到 tobs bot：${cleanSlug}` };
  if (!scan.modelhub.online) {
    return { ok: false, modelhubOffline: true, error: `ModelHub (${modelhubUrl}) 未运行` };
  }

  const mh = await probeModelHub(modelhubUrl, fetchFn);
  const providerId = bot.takeover.providerId;
  const aliasId = bot.takeover.aliasId;
  const existingProv = mh.providers.find((p) => p.id === providerId);
  const existingAlias = mh.aliases.find((a) => a.id === aliasId);

  if (existingProv) {
    await fetchJsonSafe(
      fetchFn,
      `${modelhubUrl}/api/providers`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...existingProv, enabled: false }),
      },
      5000,
    );
  }

  if (existingAlias && Array.isArray(existingAlias.targets)) {
    const updatedTargets = existingAlias.targets.map((t) =>
      t.providerId === providerId ? { ...t, enabled: false } : t,
    );
    await fetchJsonSafe(
      fetchFn,
      `${modelhubUrl}/api/aliases`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...existingAlias, targets: updatedTargets }),
      },
      5000,
    );
  }

  const state = readTobsSyncState(root);
  if (state.bots[cleanSlug]) {
    state.bots[cleanSlug] = { ...state.bots[cleanSlug], takeoverEnabled: false };
    writeTobsSyncState(root, state);
  }

  return {
    ok: true,
    slug: cleanSlug,
    displayName: bot.displayName,
    aliasId,
    tip: `已关闭「${bot.displayName}」的 memorycore 接管（ModelHub 别名 ${aliasId} 已平滑回退直连云端）`,
  };
}

/**
 * 批量一键同步（及可选一键开启 ModelHub 接管）全部待处理 tobs bot。
 */
export async function syncAllTobsBots(root, opts = {}) {
  const modelhubUrl = defaultModelHubUrl(root, opts);
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
  const wantTakeover = opts.takeover === true;

  const scan = await scanTobsBots(root, { ...opts, modelhubUrl, probeModelHub: true });
  const results = [];
  let synced = 0;
  let takenOver = 0;
  let skipped = 0;
  let failed = 0;

  for (const bot of scan.bots) {
    if (!bot.hasSoul) {
      skipped += 1;
      continue;
    }
    const needSync = opts.force === true || bot.syncStatus !== 'synced';
    const needTakeover = wantTakeover && !bot.takeover.enabled;
    if (!needSync && !needTakeover) {
      skipped += 1;
      continue;
    }
    try {
      let syncRes = null;
      if (needSync) {
        syncRes = await syncTobsBot(root, bot.slug, { ...opts, takeover: false });
        if (!syncRes.ok) {
          failed += 1;
          results.push({ slug: bot.slug, displayName: bot.displayName, ok: false, error: syncRes.error });
          continue;
        }
        synced += 1;
      }
      let tkRes = null;
      if (needTakeover) {
        tkRes = await enableModelHubTakeover(root, bot.slug, { ...opts, syncDsh: false });
        if (tkRes.ok) {
          takenOver += 1;
        } else {
          failed += 1;
          results.push({
            slug: bot.slug,
            displayName: bot.displayName,
            ok: false,
            synced: Boolean(syncRes?.ok),
            error: tkRes.error,
          });
          continue;
        }
      }
      results.push({
        slug: bot.slug,
        displayName: bot.displayName,
        ok: true,
        personaId: tkRes?.personaId || syncRes?.personaId || bot.personaId,
        aliasId: tkRes?.aliasId || bot.takeover.aliasId,
        synced: Boolean(syncRes?.ok),
        takenOver: Boolean(tkRes?.ok),
      });
    } catch (e) {
      failed += 1;
      results.push({ slug: bot.slug, displayName: bot.displayName, ok: false, error: e?.message ?? String(e) });
    }
  }

  // 批量接管结束后统一同步一次 DSH（避免每个 bot 写一次磁盘）
  let dshSync = null;
  if (takenOver > 0 && opts.syncDsh !== false) {
    const sRes = await fetchJsonSafe(
      fetchFn,
      `${modelhubUrl}/api/dsh/sync/register-provider`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ profiles: Array.isArray(opts.profiles) ? opts.profiles : ['desktop'] }),
      },
      6000,
    );
    dshSync = { ok: Boolean(sRes.ok && sRes.data?.ok !== false), error: sRes.data?.error || sRes.error || null };
  }

  const after = await scanTobsBots(root, { ...opts, modelhubUrl, probeModelHub: true });
  return {
    ok: failed === 0,
    synced,
    takenOver,
    skipped,
    failed,
    dshSync,
    results,
    scan: after,
  };
}
