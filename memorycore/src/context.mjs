// memory-core / src/context.mjs —— 核心上下文组装引擎（四入口共享单一正本）
//
// 职责：
//   按统一流水线组装单轮记忆核上下文：
//     永久档 → 醒来感知 → 言行示范 → 任务卡 → 想起（ESSENCE）→ 原话溯源（EVIDENCE）→
//     专业皮层 → 跨会话近期 → 叙事层 → 成长年轮 → 习惯层
//   studio.mjs / proxy.mjs / mem-mcp.mjs / mem.mjs 均平级调用此模块，消除反转依赖。

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { rememberLastInjection } from './attribution.mjs';
import { buildBiographyBlock, shouldInjectBiography } from './biography.mjs';
import { mergeConfig, parseConfig } from './config.mjs';
import { deepRecall, renderRawEvidenceBlock } from './deep-recall.mjs';
import { recallExemplars } from './exemplars.mjs';
import { buildHabitsBlock } from './habits.mjs';
import { DEFAULT_QUOTA, applyQuota, dedupeItems, renderBlock, trimByChars } from './inject.mjs';
import { detectTurnMode, isOpsText } from './mode.mjs';
import { recallNarrative, shouldRecallNarrative } from './narrative.mjs';
import {
  DEFAULT_PERSONA_ID,
  buildPersonaPinnedBlock,
  filterByPersonaScope,
  normalizePersonaId,
  readPersona,
  resolveVoiceHint,
} from './personas.mjs';
import { detectEvidenceDrillIntent, readEvidenceAnchor } from './raw.mjs';
import { retrieve } from './retrieve.mjs';
import { injectAllowed, normalizeSessionId } from './session-flags.mjs';
import { recallRecentCrossSession } from './sessions-sync.mjs';
import { recallSkillCortex } from './skill-cortex.mjs';
import { loadLibrary } from './store.mjs';
import { taskForInject } from './task.mjs';
import { appendTrace, createTrace } from './trace.mjs';
import { markInjected } from './usegate.mjs';
import { buildWakeupBlock } from './wakeup.mjs';
import { buildPinnedBlock } from '../plugin/lib/pinned.js';

export function readCfg(root) {
  try {
    const p = join(root, 'config.json');
    if (!existsSync(p)) return mergeConfig({});
    return parseConfig(readFileSync(p, 'utf8'));
  } catch {
    return mergeConfig({});
  }
}

export function readTaskBlock(root, cfg) {
  const p = join(root, 'work', 'current-task.md');
  try {
    if (!existsSync(p)) return '';
    let mtimeMs = null;
    try { mtimeMs = statSync(p).mtimeMs; } catch { mtimeMs = null; }
    return taskForInject(readFileSync(p, 'utf8'), { mtimeMs, staleHours: cfg.task?.staleHours }) || '';
  } catch {
    return '';
  }
}

/**
 * 角色段：非默认角色才产出一段系统提示，内容是「角色的永久档 + 说话口吻」。
 * 默认角色一律返回 ''，保证改造前的系统提示逐字不变。
 */
export function buildPersonaSegment(root, personaId, opts = {}) {
  const pid = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  if (pid === DEFAULT_PERSONA_ID) return '';
  let persona = null;
  try {
    persona = readPersona(root, pid);
  } catch {
    persona = null;
  }
  if (!persona) return '';
  const includePinned = opts.includePinned !== false;
  let pinned = String(opts.pinned ?? '');
  if (includePinned && !pinned) {
    try {
      const cfg = readCfg(root);
      pinned = buildPersonaPinnedBlock(root, pid, {
        enabled: cfg.memory?.pinned !== false,
        maxChars: cfg.memory?.pinnedMaxChars,
        memText: opts.memText,
        turnMode: opts.turnMode ?? 'chat',
      });
    } catch {
      pinned = '';
    }
  }
  let hint = '';
  try {
    hint = resolveVoiceHint(persona) || '';
  } catch {
    hint = '';
  }
  const lines = [`【角色】${String(persona.name || pid).trim() || pid}`];
  if (pinned) lines.push(pinned);
  if (hint) lines.push(`【角色口吻】\n（${hint}）`);
  return lines.join('\n\n');
}

/**
 * 双平面按需下钻（ESSENCE → EVIDENCE）：
 * 仅在用户明确追问「原话 / 当时怎么说 / 精确数值」时，顺着命中 ESSENCE 节点的
 * `evidenceRefs` / `rawRef` 锚点从 `raw/` 捞取邻轮原文片段；旧 raw 缺失时优雅降级。
 */
export function drillEvidenceBlock(root, picked, query, { maxChars = 520 } = {}) {
  if (!detectEvidenceDrillIntent(query) || !Array.isArray(picked) || !picked.length) {
    return { block: '', triggered: false, hits: 0, missing: 0 };
  }
  const snippets = [];
  let used = 0;
  let hits = 0;
  let missing = 0;
  const seenKey = new Set();

  for (const node of picked) {
    if (hits >= 2 || used >= maxChars) break;
    const refs = Array.isArray(node.evidenceRefs) && node.evidenceRefs.length
      ? node.evidenceRefs
      : (node.rawRef && typeof node.rawRef === 'object' ? [node.rawRef] : []);
    for (const ref of refs) {
      if (hits >= 2 || used >= maxChars) break;
      const key = `${ref.rawFile || ref.sessionId || ''}:${ref.line || ref.ts || ''}`;
      if (seenKey.has(key)) continue;
      seenKey.add(key);
      const res = readEvidenceAnchor(root, ref, { window: 1, maxChars: Math.min(260, maxChars - used) });
      if (!res.ok) {
        if (res.missing) missing += 1;
        continue;
      }
      const text = res.turns
        .map((t) => `${t.role === 'user' ? '用户' : (t.role === 'assistant' ? '助手' : t.role)}：${t.text}`)
        .join(' / ');
      if (!text) continue;
      const line = `- [${node.id} · ${res.rawFile}#L${res.anchorLine}] ${text}`;
      snippets.push(line);
      used += [...line].length;
      hits += 1;
    }
  }

  return {
    block: snippets.length ? `【原话溯源】\n${snippets.join('\n')}` : '',
    triggered: true,
    hits,
    missing,
  };
}

/**
 * 组装单轮记忆核上下文（与 DSH 插件 / MCP 同一套流水线）。
 * 会先检查 `injectAllowed(root, sessionId)`，关闭时零检索、零注入。
 */
export function assembleContext(root, query, opts = {}) {
  const sid = normalizeSessionId(opts.sessionId);
  const q = String(query ?? '').trim();
  const modeInfo = opts.turnMode === 'chat' || opts.turnMode === 'work'
    ? { mode: opts.turnMode, why: 'explicit' }
    : detectTurnMode(q);
  const mode = modeInfo.mode;
  const personaId = normalizePersonaId(opts.personaId) || DEFAULT_PERSONA_ID;
  const persona = readPersona(root, personaId) || readPersona(root, DEFAULT_PERSONA_ID);
  const enableTrace = opts.trace !== false && opts._skipTrace !== true;
  const tr = enableTrace
    ? createTrace({
        op: 'recall',
        personaId,
        sessionId: sid || null,
        inputSummary: q,
        plane: 'essence',
        now: opts.now instanceof Date ? opts.now : new Date(),
      })
    : null;

  if (sid && !injectAllowed(root, sid)) {
    if (tr) {
      tr.step('gate', { allowed: false, reason: 'session-inject-off' }, false);
      appendTrace(root, tr.finish({ ok: true, status: 'empty', resultSummary: { reason: 'session-inject-off' } }));
    }
    return {
      injected: false,
      reason: 'session-inject-off',
      turnMode: mode,
      turnWhy: modeInfo.why,
      chars: 0,
      text: '',
      blocks: { pinned: '', wakeup: '', exemplars: '', task: '', memory: '', recentCross: '', narrative: '', habits: '' },
      picked: [],
      confidence: 'low',
      personaId,
      ...(tr ? { traceId: tr.traceId } : {}),
    };
  }
  tr?.step('gate', { allowed: true, turnMode: mode, turnWhy: modeInfo.why });

  const cfg = readCfg(root);
  const quota = { ...DEFAULT_QUOTA, ...(cfg.inject ?? {}) };

  let picked = [];
  let confidence = 'low';
  let memBlock = '';
  try {
    const lib = loadLibrary(root);
    if (lib.items?.length && q) {
      const pool = filterByPersonaScope(lib.items, personaId, persona);
      const r = retrieve(pool, q, cfg, {});
      confidence = r.confidence;
      const deduped = cfg.retrieve?.dedupeByHash === false ? r.items : dedupeItems(r.items);
      const isolated = filterByPersonaScope(deduped, personaId, persona);
      const scoped = mode === 'chat'
        ? isolated.filter((it) => it.kind !== 'work' && it.kind !== 'skill' && isOpsText(it.text) !== true)
        : isolated;
      picked = trimByChars(applyQuota(scoped, quota), quota.maxChars);
      memBlock = renderBlock(picked, r.confidence, {
        tail: quota.tail,
        includeEvidence: mode === 'work',
      }) || '';
      tr?.step('retrieve', { pool: pool.length, matched: r.items.length, picked: picked.length, confidence });
    } else {
      tr?.step('retrieve', { pool: lib.items?.length ?? 0, picked: 0, skipped: !q });
    }
  } catch (e) {
    picked = [];
    memBlock = '';
    tr?.step('retrieve', { degraded: true, error: e instanceof Error ? e.message : String(e) }, false);
  }

  const isolatedPersona = personaId !== DEFAULT_PERSONA_ID && persona?.shareFacts === false;

  let narrativeBlock = '';
  if (!isolatedPersona) {
    try {
      if (q && shouldRecallNarrative(q, picked.length)) {
        const maxChars = Math.min(500, cfg.inject?.maxChars ?? DEFAULT_QUOTA.maxChars);
        narrativeBlock = recallNarrative(root, q, { maxChars }).block || '';
      }
    } catch {
      narrativeBlock = '';
    }
  }

  let pinnedBlock = '';
  try {
    if (personaId === DEFAULT_PERSONA_ID) {
      pinnedBlock = buildPinnedBlock(root, {
        enabled: cfg.memory?.pinned !== false,
        maxChars: cfg.memory?.pinnedMaxChars,
        memText: memBlock,
        turnMode: mode,
      })?.text || '';
    } else {
      pinnedBlock = buildPersonaPinnedBlock(root, personaId, {
        enabled: cfg.memory?.pinned !== false,
        maxChars: cfg.memory?.pinnedMaxChars,
        memText: memBlock,
        turnMode: mode,
      });
    }
  } catch {
    pinnedBlock = '';
  }

  let exemplarBlock = '';
  if (mode === 'chat') {
    try {
      const exOpts = { topK: 3, maxChars: 450, fallbackRecent: true };
      if (personaId !== DEFAULT_PERSONA_ID) {
        exOpts.personaId = personaId;
        exOpts.rhythmHint = resolveVoiceHint(persona);
      }
      exemplarBlock = recallExemplars(root, q, exOpts)?.block || '';
    } catch {
      exemplarBlock = '';
    }
  }

  const taskBlock = isolatedPersona ? '' : readTaskBlock(root, cfg);
  let recentCrossBlock = '';
  if (!isolatedPersona) {
    try {
      recentCrossBlock = recallRecentCrossSession(root, { currentSessionId: sid }).block || '';
    } catch {
      recentCrossBlock = '';
    }
  }

  let wakeupBlock = '';
  if (!isolatedPersona) {
    try {
      wakeupBlock = buildWakeupBlock(root, {
        now: opts.now,
        currentSessionId: sid,
      }).text || '';
    } catch {
      wakeupBlock = '';
    }
  }

  let skillBlock = '';
  let activeSkills = [];
  let skillModelRoute = null;
  try {
    const personaDefaultSkills = Array.isArray(persona?.defaultSkills) ? persona.defaultSkills : [];
    const optSkills = Array.isArray(opts.skills)
      ? opts.skills
      : typeof opts.skills === 'string' && opts.skills.trim()
        ? opts.skills.split(/[+,，\s]+/)
        : [];
    const mergedSkills = [...new Set([...personaDefaultSkills, ...optSkills].filter(Boolean))];
    const sk = recallSkillCortex(root, q, {
      turnMode: mode,
      ...(mergedSkills.length ? { skills: mergedSkills } : {}),
      cfg,
    });
    skillBlock = sk.block || '';
    activeSkills = sk.activeSkills || [];
    skillModelRoute = sk.modelRoute || null;
  } catch {
    skillBlock = '';
  }

  let habitsBlock = '';
  try {
    habitsBlock = buildHabitsBlock(root, { personaId, turnMode: mode }).block || '';
  } catch {
    habitsBlock = '';
  }

  let biographyBlock = '';
  try {
    if (shouldInjectBiography(q, { hasWakeup: Boolean(wakeupBlock) })) {
      biographyBlock = buildBiographyBlock(root, { personaId, maxChars: 240, maxRings: 2 }).block || '';
    }
  } catch {
    biographyBlock = '';
  }

  const drill = drillEvidenceBlock(root, picked, q);
  const evidenceBlock = drill.block;
  if (tr) {
    tr.step('drill', { triggered: drill.triggered, hits: drill.hits, missing: drill.missing }, !(drill.triggered && drill.hits === 0 && drill.missing > 0));
  }

  const parts = [
    pinnedBlock,
    wakeupBlock,
    exemplarBlock,
    taskBlock,
    memBlock,
    evidenceBlock,
    skillBlock,
    recentCrossBlock,
    narrativeBlock,
    biographyBlock,
    habitsBlock,
  ].filter(Boolean);
  const text = parts.join('\n\n');

  if (opts.recordUsegate && sid && picked.length) {
    try {
      const refId = markInjected(root, q, picked.map((it) => it.id));
      if (refId) rememberLastInjection(sid, refId, picked);
    } catch {
      /* 旁路观测绝不挡住主流程 */
    }
  }

  if (tr) {
    const drillDegraded = drill.triggered && drill.hits === 0 && drill.missing > 0;
    const finalStatus = drillDegraded ? 'degraded' : (text ? 'ok' : 'empty');
    appendTrace(
      root,
      tr.finish({
        ok: true,
        status: finalStatus,
        plane: drill.triggered ? 'hybrid' : 'essence',
        resultSummary: {
          injected: Boolean(text),
          chars: [...text].length,
          picked: picked.length,
          confidence,
          drillTriggered: drill.triggered,
          drillHits: drill.hits,
          drillMissing: drill.missing,
        },
      }),
    );
  }

  return {
    injected: Boolean(text),
    reason: text ? 'ok' : 'empty',
    turnMode: mode,
    turnWhy: modeInfo.why,
    chars: [...text].length,
    text,
    personaId,
    ...(tr ? { traceId: tr.traceId } : {}),
    blocks: {
      pinned: pinnedBlock,
      wakeup: wakeupBlock,
      exemplars: exemplarBlock,
      task: taskBlock,
      memory: memBlock,
      ...(evidenceBlock ? { evidence: evidenceBlock } : {}),
      skills: skillBlock,
      recentCross: recentCrossBlock,
      narrative: narrativeBlock,
      ...(biographyBlock ? { biography: biographyBlock } : {}),
      habits: habitsBlock,
    },
    ...(drill.triggered ? { evidenceDrill: { triggered: true, hits: drill.hits, missing: drill.missing } } : {}),
    activeSkills,
    skillModelRoute,
    picked: picked.map((it) => ({ id: it.id, kind: it.kind, score: Number(it.score ?? 0), text: it.text })),
    confidence,
  };
}

/**
 * 异步增强版上下文组装（A 路扩词/精排 + B 路 Embedding + 双速深回忆）。
 * 当 enhancer、embedding 与 deepRecall 均未启用时，零毫秒直通同步 assembleContext()。
 */
export async function assembleContextAsync(root, query, opts = {}) {
  const cfg = readCfg(root);
  const hasEnh = Boolean(cfg.enhancer?.enabled && (cfg.enhancer?.expand?.enabled || cfg.enhancer?.rerank?.enabled));
  const hasEmb = Boolean(cfg.retrieve?.mode !== 'lexical' && cfg.embedding?.mode !== 'lexical' && cfg.embedding?.endpoint);
  const deepCfg = cfg.retrieve?.deepRecall || {};
  const qRaw = String(query ?? '').trim();
  const modeHint =
    opts.turnMode === 'work' || opts.turnMode === 'chat'
      ? opts.turnMode
      : detectTurnMode(qRaw).mode;
  const wantDeep =
    opts.deep === false
      ? false
      : opts.deep === true || (deepCfg.enabled !== false && deepCfg.autoOnWork !== false && modeHint === 'work');

  if (!hasEnh && !hasEmb && !wantDeep) {
    return assembleContext(root, query, opts);
  }

  const base = assembleContext(root, query, { ...opts, recordUsegate: false, _skipTrace: true });
  if (base.reason === 'session-inject-off') return base;

  const q = String(query ?? '').trim();
  const sid = normalizeSessionId(opts.sessionId);
  const personaId = normalizePersonaId(opts.personaId) || DEFAULT_PERSONA_ID;
  const persona = readPersona(root, personaId) || readPersona(root, DEFAULT_PERSONA_ID);
  const quota = { ...DEFAULT_QUOTA, ...(cfg.inject ?? {}) };
  const isIsolated = personaId !== DEFAULT_PERSONA_ID && persona?.shareFacts === false;
  const tr = opts.trace !== false
    ? createTrace({
        op: 'recall',
        personaId,
        sessionId: sid || null,
        inputSummary: q,
        plane: wantDeep ? 'hybrid' : 'essence',
        now: opts.now instanceof Date ? opts.now : new Date(),
      })
    : null;
  tr?.step('gate', { allowed: true, async: true, hasEnh, hasEmb, wantDeep, turnMode: base.turnMode });

  let picked = [];
  let confidence = base.confidence;
  let memBlock = base.blocks.memory;
  let rawEvidenceBlock = '';
  let trace = null;
  let deepTrace = null;
  let recallTier = 'fast';

  try {
    const lib = loadLibrary(root);
    if (lib.items?.length && q) {
      const pool = filterByPersonaScope(lib.items, personaId, persona);
      const r = await deepRecall(root, pool, q, cfg, {
        fetchFn: opts.fetchFn,
        turnMode: base.turnMode,
        deep: wantDeep,
        allowRaw: true,
        personaId,
        includeSharedRaw: !isIsolated,
      });
      confidence = r.confidence;
      trace = r.trace ?? null;
      deepTrace = r.deepTrace ?? null;
      recallTier = r.tier || 'fast';
      const deduped = cfg.retrieve?.dedupeByHash === false ? r.items : dedupeItems(r.items);
      const isolated = filterByPersonaScope(deduped, personaId, persona);
      const scoped = base.turnMode === 'chat'
        ? isolated.filter((it) => it.kind !== 'work' && it.kind !== 'skill' && isOpsText(it.text) !== true)
        : isolated;
      const mult = recallTier === 'deep' ? Math.max(1, Math.min(2.5, Number(deepCfg.budgetMultiplier) || 1.5)) : 1;
      const effMaxChars = Math.round((quota.maxChars || 1000) * mult);
      picked = trimByChars(applyQuota(scoped, quota), effMaxChars);
      memBlock = renderBlock(picked, r.confidence, {
        tail: quota.tail,
        includeEvidence: recallTier === 'deep',
      }) || '';
      rawEvidenceBlock = r.rawEvidenceBlock || renderRawEvidenceBlock(r.rawEvidence, deepCfg.maxRawChars);
      tr?.step('deep_recall', { tier: recallTier, picked: picked.length, confidence, rawEvidence: Boolean(rawEvidenceBlock) });
    }
  } catch (e) {
    if (tr) {
      tr.step('deep_recall', { degraded: true, error: e instanceof Error ? e.message : String(e) }, false);
      appendTrace(root, tr.finish({ ok: true, status: 'degraded', error: e, resultSummary: { fallbackToBase: true } }));
    }
    return { ...base, ...(tr ? { traceId: tr.traceId } : {}) };
  }

  const asyncDrill = drillEvidenceBlock(root, picked, q);
  if (tr) {
    tr.step('drill', { triggered: asyncDrill.triggered, hits: asyncDrill.hits, missing: asyncDrill.missing }, !(asyncDrill.triggered && asyncDrill.hits === 0 && asyncDrill.missing > 0));
  }
  const blocks = {
    ...base.blocks,
    memory: memBlock,
    rawEvidence: rawEvidenceBlock,
    ...(asyncDrill.block ? { evidence: asyncDrill.block } : {}),
  };
  const parts = [
    blocks.pinned,
    blocks.wakeup,
    blocks.exemplars,
    blocks.task,
    blocks.memory,
    blocks.evidence,
    blocks.rawEvidence,
    blocks.skills,
    blocks.recentCross,
    blocks.narrative,
    blocks.biography,
    blocks.habits,
  ].filter(Boolean);
  const text = parts.join('\n\n');

  if (opts.recordUsegate && sid && picked.length) {
    try {
      const refId = markInjected(root, q, picked.map((it) => it.id));
      if (refId) rememberLastInjection(sid, refId, picked);
    } catch {
      /* ignore */
    }
  }

  if (tr) {
    const drillDegraded = asyncDrill.triggered && asyncDrill.hits === 0 && asyncDrill.missing > 0;
    appendTrace(
      root,
      tr.finish({
        ok: true,
        status: drillDegraded ? 'degraded' : (text ? 'ok' : 'empty'),
        plane: asyncDrill.triggered || rawEvidenceBlock ? 'hybrid' : 'essence',
        resultSummary: {
          injected: Boolean(text),
          chars: [...text].length,
          picked: picked.length,
          confidence,
          recallTier,
          drillTriggered: asyncDrill.triggered,
          drillHits: asyncDrill.hits,
        },
      }),
    );
  }

  return {
    ...base,
    injected: Boolean(text),
    reason: text ? 'ok' : 'empty',
    chars: [...text].length,
    text,
    blocks,
    ...(tr ? { traceId: tr.traceId } : {}),
    ...(asyncDrill.triggered ? { evidenceDrill: { triggered: true, hits: asyncDrill.hits, missing: asyncDrill.missing } } : {}),
    picked: picked.map((it) => ({
      id: it.id,
      kind: it.kind,
      score: Number(it.score ?? 0),
      text: it.text,
      ...(it.bridged ? { bridged: true, bridgeVia: it.bridgeVia } : {}),
      ...(it.followupVia ? { followupVia: it.followupVia } : {}),
    })),
    confidence,
    recallTier,
    trace,
    deepTrace,
  };
}
