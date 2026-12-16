// memorycore/src/sleep-consolidate.mjs —— P14 记忆免疫体检 + P15 睡眠整理反刍引擎
//
// 设计原则（机械生命记忆核的「免疫系统 + 夜间反刍」）：
//   1. 纯文件可审计：所有睡眠建议落盘 `review/sleep-YYYYMMDD.json`，绝不静默篡改主库；
//   2. 零 Token 默认可用：纯本地规则即可完成高频偏好→习惯候选、数值/事实冲突→supersedes 建议、
//      近 N 天阶段叙事草稿与免疫体检（重复/过期/僵尸/谱系）；配了轻量模型时可选精炼润色；
//   3. 全部落盘动作走现有唯一正本入口（addHabit / markDead / writeNode），可撤销可回滚。

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve as resolvePath } from 'node:path';

import { buildDigest, dateKey } from './digest.mjs';
import { addHabit, listHabits } from './habits.mjs';
import { DEFAULT_PERSONA_ID, filterByPersonaScope, normalizePersonaId, personaTagOf, readPersona } from './personas.mjs';
import { rawFileOf, searchRaw } from './raw.mjs';
import { annotate, loadLibrary, markDead, readWriteLog, writeNode } from './store.mjs';
import { normalizeForHash } from './text.mjs';
import { localIso, localMonth, parseIso } from './time.mjs';
import { appendTrace, createTrace } from './trace.mjs';
import { summarizeUsegate } from './usegate.mjs';

const SLEEP_DIR = 'review';
const SLEEP_FILE_RE = /^sleep-(\d{8})\.json$/;

const HABIT_CUE_RE = /(?:以后|不要|别再|千万别|绝不|必须|优先|习惯|总是|喜欢|讨厌|偏好|默认|每次都|记住|规矩|底线)/;

function sleepPathOf(root, date) {
  return join(root, SLEEP_DIR, `sleep-${date}.json`);
}

function writeAtomicJson(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmp, filePath);
}

function clip(str, max) {
  const arr = [...String(str ?? '').trim()];
  return arr.length <= max ? arr.join('') : `${arr.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/**
 * P14：聚合记忆免疫体检报告（零修改，纯只读）。
 * 整合：库健康统计（含 evidence/supersedes/stability 谱系）+ digest 建议 + usegate 零引用僵尸 + 最近写侧审计流水。
 */
export function buildImmuneReport(root, opts = {}) {
  const now = opts.now ?? new Date();
  const { items, live, bad } = loadLibrary(root);
  const digest = buildDigest(root, { now });
  const usegate = summarizeUsegate(root, { days: opts.days ?? 30 });
  const writeLog = readWriteLog(root, { limit: opts.writeLogLimit ?? 30 });

  const liveById = new Map(live.map((it) => [it.id, it]));
  let withEvidence = 0;
  let withRawRef = 0;
  let withEvidenceRefs = 0;
  let ungroundedAutoCount = 0;
  let withSupersedes = 0;
  const stabilityCounts = { stable: 0, normal: 0, volatile: 0, unset: 0 };

  const isAutoDerived = (it) => Boolean(it.source && /^(?:proxy:auto-extract|auto)/i.test(String(it.source)));
  const hasGrounding = (it) => Boolean(it.evidence || it.rawRef || (Array.isArray(it.evidenceRefs) && it.evidenceRefs.length));

  for (const it of live) {
    if (it.evidence) withEvidence += 1;
    if (it.rawRef) withRawRef += 1;
    if (Array.isArray(it.evidenceRefs) && it.evidenceRefs.length) withEvidenceRefs += 1;
    if (isAutoDerived(it) && !hasGrounding(it)) ungroundedAutoCount += 1;
    if (it.supersedes) withSupersedes += 1;
    if (it.stability && Object.prototype.hasOwnProperty.call(stabilityCounts, it.stability)) {
      stabilityCounts[it.stability] += 1;
    } else {
      stabilityCounts.unset += 1;
    }
  }

  // 僵尸条目：注入次数 ≥ 2 但引用率为 0 的活节点（neverReferenced 是 id 数组，次数在 byId[id] 里）
  const byId = usegate.byId || {};
  const zombies = (usegate.neverReferenced || [])
    .map((id) => ({ id, injected: byId[id]?.injected ?? 0 }))
    .filter((z) => z.injected >= 2 && liveById.has(z.id))
    .slice(0, 15)
    .map((z) => {
      const node = liveById.get(z.id);
      return {
        id: z.id,
        injected: z.injected,
        kind: node.kind,
        text: clip(node.text, 120),
        evidence: node.evidence || '',
        created: node.created || '',
      };
    });

  // 近期带证据胶囊或替代谱系的典型节点（供 Studio 点开看谱系）
  const recentProvenance = live
    .filter((it) => it.evidence || it.supersedes || it.rawRef || (Array.isArray(it.evidenceRefs) && it.evidenceRefs.length))
    .slice(-20)
    .reverse()
    .map((it) => ({
      id: it.id,
      kind: it.kind,
      text: clip(it.text, 120),
      evidence: it.evidence || '',
      stability: it.stability || 'normal',
      supersedes: it.supersedes || null,
      rawRef: it.rawRef || null,
      evidenceRefs: Array.isArray(it.evidenceRefs) ? it.evidenceRefs : [],
      source: it.source || '',
      created: it.created || '',
    }));

  // P18：无溯源自动蒸馏孤儿列表（最新 40 条，供一键回填锚点 / 人工转正 / 墓碑切除）
  const ungroundedNodes = live
    .filter((it) => isAutoDerived(it) && !hasGrounding(it))
    .slice(-40)
    .reverse()
    .map((it) => ({
      id: it.id,
      kind: it.kind,
      text: clip(it.text, 120),
      source: it.source || '',
      tags: Array.isArray(it.tags) ? it.tags : [],
      created: it.created || '',
    }));

  return {
    ok: true,
    generatedAt: localIso(now),
    summary: {
      totalNodes: items.length,
      liveNodes: live.length,
      deadNodes: items.length - live.length,
      badLines: bad.length,
      withEvidence,
      withRawRef,
      withEvidenceRefs,
      ungroundedAutoCount,
      withSupersedes,
      stabilityCounts,
      digestItems: digest.items.length,
      zombieCount: zombies.length,
      usegateRefRate: usegate.refRate ?? 0,
    },
    digestItems: digest.items.slice(0, 30),
    zombies,
    ungroundedNodes,
    recentProvenance,
    writeLog,
  };
}

/**
 * 读取指定日期（或最新一份）的睡眠整理简报。不存在返回 null。
 */
export function readSleepReport(root, date = '') {
  try {
    const dir = join(root, SLEEP_DIR);
    if (!existsSync(dir)) return null;
    let targetDate = String(date || '').trim();
    if (!targetDate) {
      const files = readdirSync(dir)
        .map((f) => SLEEP_FILE_RE.exec(f))
        .filter(Boolean)
        .map((m) => m[1])
        .sort()
        .reverse();
      if (!files.length) return null;
      targetDate = files[0];
    }
    const fp = sleepPathOf(root, targetDate);
    if (!existsSync(fp)) return null;
    const obj = JSON.parse(readFileSync(fp, 'utf8'));
    return obj && typeof obj === 'object' && Array.isArray(obj.suggestions) ? obj : null;
  } catch {
    return null;
  }
}

/**
 * P15：运行一次睡眠整理（Sleep Consolidation）。
 * 扫描近期新增记忆，产出三类待人眼审核的建议：
 *   1. `habit_candidate`     —— 从高频偏好/规矩表述中提炼的新习惯候选
 *   2. `supersede_candidate` —— 数值/事实演进冲突，建议用新节点替代旧节点
 *   3. `narrative_draft`     —— 近 N 天零碎记忆合成的阶段叙事草稿
 *
 * 所有建议落盘 `review/sleep-YYYYMMDD.json`，**绝不静默改动主库**。
 */
export function runSleepConsolidation(root, opts = {}) {
  const now = opts.now ?? new Date();
  const date = dateKey(now);
  const lookbackDays = Math.max(1, Math.min(90, Number(opts.lookbackDays) || 7));
  const cutoffMs = now.getTime() - lookbackDays * 86400000;
  const personaId = normalizePersonaId(opts.personaId) || DEFAULT_PERSONA_ID;
  const persona = readPersona(root, personaId) || readPersona(root, DEFAULT_PERSONA_ID);
  const tr = opts.trace !== false
    ? createTrace({
        op: 'sleep',
        personaId,
        inputSummary: `date=${date} lookbackDays=${lookbackDays}`,
        plane: 'sleep',
        now,
      })
    : null;

  const { live } = loadLibrary(root);
  const scoped = filterByPersonaScope(live, personaId, persona);
  const recent = scoped.filter((it) => {
    const t = parseIso(it.created)?.getTime();
    return Number.isFinite(t) ? t >= cutoffMs : false;
  });
  tr?.step('scan', { live: live.length, scoped: scoped.length, recent: recent.length });

  const existingHabitsRes = listHabits(root, { personaId });
  const existingHabits = Array.isArray(existingHabitsRes?.items) ? existingHabitsRes.items : [];
  const existingHabitNorms = new Set(existingHabits.map((h) => normalizeForHash(h.text || '')));

  const suggestions = [];
  let seq = 0;
  const nextId = (prefix) => `${prefix}-${String((seq += 1)).padStart(3, '0')}`;

  // ① 新习惯候选：从近期带偏好/规矩触发词的节点里提炼，排除已存在习惯
  // P16 双平面契约：自动蒸馏但完全缺失溯源（无 evidenceRefs / rawRef / evidence）的孤儿 ESSENCE 节点，
  // 予以隔离、不自动推荐升格为常驻习惯。
  const seenHabit = new Set();
  let isolatedUngrounded = 0;
  for (const it of [...recent].reverse()) {
    const t = String(it.text || '').trim();
    if (!t || [...t].length < 8 || [...t].length > 80) continue;
    if (!HABIT_CUE_RE.test(t) && it.kind !== 'style') continue;
    const isAuto = Boolean(it.source && /^(?:proxy:auto-extract|auto)/i.test(String(it.source)));
    const grounded = Boolean(it.evidence || it.rawRef || (Array.isArray(it.evidenceRefs) && it.evidenceRefs.length));
    if (isAuto && !grounded) {
      isolatedUngrounded += 1;
      continue;
    }
    const norm = normalizeForHash(t);
    if (!norm || existingHabitNorms.has(norm) || seenHabit.has(norm)) continue;
    seenHabit.add(norm);
    suggestions.push({
      id: nextId('hab'),
      type: 'habit_candidate',
      personaId,
      title: '提炼新习惯候选',
      text: clip(t, 60),
      sourceNodeId: it.id,
      evidence: it.evidence || '',
      evidenceRefs: Array.isArray(it.evidenceRefs) ? it.evidenceRefs : [],
      reason: it.kind === 'style' ? '近期 style 偏好记录，可升格为常驻习惯' : '含明确规矩/偏好触发词，建议固化为习惯',
      status: 'pending',
    });
    if (suggestions.length >= 6) break;
  }

  // ② 冲突/替代建议：复用 digest 的 stale（同骨架改数值）建议
  const digest = buildDigest(root, { now, include: ['stale', 'duplicate'] });
  const liveById = new Map(live.map((it) => [it.id, it]));
  for (const d of digest.items) {
    if (d.type !== 'stale' || !d.keep || !Array.isArray(d.targets) || !d.targets.length) continue;
    const oldId = d.targets[0];
    const oldNode = liveById.get(oldId);
    const newNode = liveById.get(d.keep);
    if (!oldNode || !newNode) continue;
    suggestions.push({
      id: nextId('sup'),
      type: 'supersede_candidate',
      personaId,
      title: `事实演进：建议用 ${d.keep} 替代 ${oldId}`,
      oldId,
      newId: d.keep,
      oldText: clip(oldNode.text, 90),
      newText: clip(newNode.text, 90),
      reason: d.reason,
      status: 'pending',
    });
  }

  // ③ 阶段叙事草稿：把近期 ≥3 条非重复记忆揉成一份阶段回顾草稿
  if (recent.length >= 3) {
    const highlights = recent
      .slice(-6)
      .map((it) => clip(String(it.text || '').replace(/\s+/g, ' '), 48));
    const draft = `[${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)} 阶段回顾] 近 ${lookbackDays} 天关键进展与记忆：${highlights.join('；')}。`;
    suggestions.push({
      id: nextId('nar'),
      type: 'narrative_draft',
      personaId,
      title: `近 ${lookbackDays} 天阶段回忆草稿（${recent.length} 条浓缩）`,
      text: clip(draft, 260),
      sourceNodeIds: recent.slice(-6).map((it) => it.id),
      reason: '将零碎记录整合为连贯阶段叙事，提升跨天连续记忆感',
      status: 'pending',
    });
  }

  // ④ 高置信度/高显著性长期规则自动晋升为 stability: 'stable'（只追加 + supersedes 墓碑，不原地改写 nodes.jsonl）
  // 解决 assemble_request 找不到 stable 节点导致 x-cg-breakpoint-index: 0、吃不满 KV Cache 稳定前缀红利的问题。
  const promotedStable = [];
  if (opts.promoteStable !== false) {
    const maxPromote = Math.max(1, Math.min(30, Number(opts.maxPromoteStable) || 12));
    const usegate = summarizeUsegate(root);
    const refCounts = usegate?.byNode && typeof usegate.byNode === 'object' ? usegate.byNode : {};
    const candidates = [];

    for (const it of scoped) {
      if (it.stability === 'stable' || it.stability === 'volatile') continue;
      const itTags = Array.isArray(it.tags) ? it.tags : [];
      if (it.noPromote === true || itTags.includes('no-promote')) continue; // 隔离会话/禁晋升条目绝不自动晋升为全局稳定前缀
      const sal = Number(it.salience ?? 0);
      if (sal < 0) continue; // 忽略/错误节点绝不晋升
      const t = String(it.text || '').trim();
      if (!t || [...t].length < 4) continue;
      const isAuto = Boolean(it.source && /^(?:proxy:auto-extract|auto)/i.test(String(it.source)));
      const grounded = Boolean(it.evidence || it.rawRef || (Array.isArray(it.evidenceRefs) && it.evidenceRefs.length));
      if (isAuto && !grounded) continue; // 遵守双平面契约：无溯源自动蒸馏孤儿绝不晋升

      const used = Number(refCounts[it.id]?.used || 0);
      const weight = Number(it.weight ?? 1);
      let promoteReason = '';
      let priority = 0;

      if (sal >= 2) {
        promoteReason = '核心显著性记忆（salience>=2）晋升为稳定前缀';
        priority = 100 + sal * 10;
      } else if (sal >= 1) {
        promoteReason = '高显著性重要记忆（salience>=1）晋升为稳定前缀';
        priority = 80 + sal * 10;
      } else if (used >= 2) {
        promoteReason = `高频复现引用记忆（used=${used}）晋升为稳定前缀`;
        priority = 60 + used;
      } else if ((it.kind === 'style' || HABIT_CUE_RE.test(t)) && grounded) {
        promoteReason = '有溯源的长期规则/偏好晋升为稳定前缀';
        priority = 50;
      } else if (weight >= 1.5 && grounded) {
        promoteReason = `高权重有溯源记忆（weight=${weight}）晋升为稳定前缀`;
        priority = 40;
      }

      if (promoteReason) {
        candidates.push({ item: it, reason: promoteReason, priority });
      }
    }

    candidates.sort((a, b) => b.priority - a.priority);
    for (const c of candidates.slice(0, maxPromote)) {
      const it = c.item;
      const tags = Array.isArray(it.tags) ? [...it.tags] : [];
      if (personaId !== DEFAULT_PERSONA_ID) {
        const pTag = personaTagOf(personaId);
        if (!tags.includes(pTag)) tags.push(pTag);
      }
      const wr = writeNode(
        root,
        {
          text: it.text,
          kind: it.kind || 'work',
          tags,
          ...(typeof it.weight === 'number' ? { weight: it.weight } : {}),
          ...(it.scope ? { scope: it.scope } : {}),
          stability: 'stable',
          ...(it.evidence ? { evidence: it.evidence } : {}),
          ...(it.rawRef ? { rawRef: it.rawRef } : {}),
          ...(Array.isArray(it.evidenceRefs) && it.evidenceRefs.length ? { evidenceRefs: it.evidenceRefs } : {}),
          supersedes: it.id,
          source: `sleep:promote-stable:${date}`,
        },
        { now, force: true },
      );
      if (wr?.ok && wr.id) {
        const sal = Number(it.salience ?? 0);
        if (sal > 0) {
          try {
            annotate(root, wr.id, { salience: sal, organ: 'sleep-consolidate', note: c.reason }, { now });
          } catch {
            /* 继承显著性失败不阻断晋升 */
          }
        }
        promotedStable.push({
          fromId: it.id,
          toId: wr.id,
          reason: c.reason,
          text: clip(it.text, 80),
        });
      }
    }
    tr?.step('promote_stable', { candidates: candidates.length, promoted: promotedStable.length });
  }

  const report = {
    v: 1,
    date,
    generatedAt: localIso(now),
    personaId,
    lookbackDays,
    isolatedUngrounded,
    scannedRecent: recent.length,
    promotedStable,
    suggestions,
  };

  writeAtomicJson(sleepPathOf(root, date), report);
  if (tr) {
    tr.step('persist', {
      suggestions: suggestions.length,
      promotedStable: promotedStable.length,
      isolatedUngrounded,
      file: `review/sleep-${date}.json`,
    });
    appendTrace(
      root,
      tr.finish({
        ok: true,
        status: 'ok',
        plane: 'sleep',
        resultSummary: {
          date,
          scannedRecent: recent.length,
          suggestions: suggestions.length,
          promotedStable: promotedStable.length,
          isolatedUngrounded,
        },
        now,
      }),
      now,
    );
  }
  return { ok: true, report, ...(tr ? { traceId: tr.traceId } : {}) };
}

/**
 * 确认采纳一条睡眠整理建议（按类型走唯一正本写入入口，幂等防重）。
 */
export function applySleepSuggestion(root, date, suggestionId, opts = {}) {
  const report = readSleepReport(root, date);
  if (!report) return { ok: false, error: `找不到日期 ${date || '最新'} 的睡眠整理简报` };
  const item = report.suggestions.find((s) => s.id === suggestionId);
  if (!item) return { ok: false, error: `找不到建议项 ${suggestionId}` };
  if (item.status === 'applied') return { ok: true, alreadyApplied: true, item, report };

  const now = opts.now ?? new Date();
  let outcome = null;

  if (item.type === 'habit_candidate') {
    const r = addHabit(root, { text: item.text, personaId: item.personaId || report.personaId || DEFAULT_PERSONA_ID });
    if (!r?.ok) return { ok: false, error: r?.error || '写入习惯失败' };
    outcome = { kind: 'habit', habit: r.habit };
  } else if (item.type === 'supersede_candidate') {
    const r = markDead(root, item.oldId, { by: item.newId, now });
    if (!r?.ok) return { ok: false, error: r?.reason || '标死旧节点失败' };
    outcome = { kind: 'supersede', oldId: item.oldId, newId: item.newId };
  } else if (item.type === 'narrative_draft') {
    const pid = item.personaId || report.personaId || DEFAULT_PERSONA_ID;
    const tags = ['睡眠整理', '阶段回顾'];
    if (pid !== DEFAULT_PERSONA_ID) tags.push(personaTagOf(pid));
    const r = writeNode(
      root,
      {
        text: item.text,
        kind: 'life',
        tags,
        stability: 'stable',
        source: `sleep:${report.date}`,
      },
      { now, force: true },
    );
    if (!r?.ok) return { ok: false, error: r?.reason || '写入阶段叙事失败' };
    outcome = { kind: 'narrative', id: r.id };
  } else {
    return { ok: false, error: `未知建议类型：${item.type}` };
  }

  item.status = 'applied';
  item.appliedAt = localIso(now);
  writeAtomicJson(sleepPathOf(root, report.date), report);
  return { ok: true, item, outcome, report };
}

/**
 * 否决一条睡眠整理建议（不再提醒，不动主库）。
 */
export function rejectSleepSuggestion(root, date, suggestionId, opts = {}) {
  const report = readSleepReport(root, date);
  if (!report) return { ok: false, error: `找不到日期 ${date || '最新'} 的睡眠整理简报` };
  const item = report.suggestions.find((s) => s.id === suggestionId);
  if (!item) return { ok: false, error: `找不到建议项 ${suggestionId}` };
  item.status = 'rejected';
  item.rejectedAt = localIso(opts.now ?? new Date());
  writeAtomicJson(sleepPathOf(root, report.date), report);
  return { ok: true, item, report };
}

// ─────────────── P17：夜间自动代谢 + 分级自治策略 ───────────────

const SLEEP_POLICY_FILE = 'sleep-policy.json';
const DEFAULT_SLEEP_POLICY = {
  autoRun: true,
  intervalHours: 24,
  lookbackDays: 7,
  autoArchiveZombies: false,
  zombieMinInjected: 5,
  lastAutoRunAt: '',
  lastAutoArchived: 0,
};

/** 旁路追加夜间巩固决策特征日志（logs/sleep-decisions-YYYYMM.jsonl），为可审计与未来自适应策略提供数据底座。 */
function appendSleepDecisionLog(root, entry, now = new Date()) {
  try {
    const file = join(root, 'logs', `sleep-decisions-${localMonth(now)}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, `${JSON.stringify({ v: 1, ts: localIso(now), ...entry })}\n`, 'utf8');
  } catch {
    /* 决策审计日志永不阻塞主流程 */
  }
}

/** 读取最近的夜间巩固决策特征日志（新到旧，永不抛）。 */
export function readSleepDecisionLog(root, { limit = 50 } = {}) {
  try {
    const dir = join(root, 'logs');
    if (!existsSync(dir)) return [];
    const files = readdirSync(dir)
      .filter((f) => /^sleep-decisions-\d{6}\.jsonl$/.test(f))
      .sort()
      .reverse();
    const out = [];
    const cap = Math.max(1, Math.min(200, Number(limit) || 50));
    for (const f of files) {
      const lines = readFileSync(join(dir, f), 'utf8').split(/\r?\n/).filter((l) => l.trim()).reverse();
      for (const line of lines) {
        try { out.push(JSON.parse(line)); } catch { /* skip bad line */ }
        if (out.length >= cap) return out;
      }
    }
    return out;
  } catch {
    return [];
  }
}

export function readSleepPolicy(root) {
  try {
    const fp = join(root, SLEEP_POLICY_FILE);
    if (!existsSync(fp)) return { ...DEFAULT_SLEEP_POLICY };
    const saved = JSON.parse(readFileSync(fp, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { ...DEFAULT_SLEEP_POLICY };
    return {
      autoRun: typeof saved.autoRun === 'boolean' ? saved.autoRun : DEFAULT_SLEEP_POLICY.autoRun,
      intervalHours: Math.max(1, Math.min(168, Number(saved.intervalHours) || DEFAULT_SLEEP_POLICY.intervalHours)),
      lookbackDays: Math.max(1, Math.min(90, Number(saved.lookbackDays) || DEFAULT_SLEEP_POLICY.lookbackDays)),
      autoArchiveZombies: typeof saved.autoArchiveZombies === 'boolean' ? saved.autoArchiveZombies : false,
      zombieMinInjected: Math.max(2, Math.min(50, Number(saved.zombieMinInjected) || DEFAULT_SLEEP_POLICY.zombieMinInjected)),
      lastAutoRunAt: typeof saved.lastAutoRunAt === 'string' ? saved.lastAutoRunAt : '',
      lastAutoArchived: Number.isFinite(Number(saved.lastAutoArchived)) ? Number(saved.lastAutoArchived) : 0,
    };
  } catch {
    return { ...DEFAULT_SLEEP_POLICY };
  }
}

export function writeSleepPolicy(root, patch = {}) {
  const cur = readSleepPolicy(root);
  const next = {
    autoRun: typeof patch.autoRun === 'boolean' ? patch.autoRun : cur.autoRun,
    intervalHours: patch.intervalHours !== undefined
      ? Math.max(1, Math.min(168, Number(patch.intervalHours) || cur.intervalHours))
      : cur.intervalHours,
    lookbackDays: patch.lookbackDays !== undefined
      ? Math.max(1, Math.min(90, Number(patch.lookbackDays) || cur.lookbackDays))
      : cur.lookbackDays,
    autoArchiveZombies: typeof patch.autoArchiveZombies === 'boolean'
      ? patch.autoArchiveZombies
      : cur.autoArchiveZombies,
    zombieMinInjected: patch.zombieMinInjected !== undefined
      ? Math.max(2, Math.min(50, Number(patch.zombieMinInjected) || cur.zombieMinInjected))
      : cur.zombieMinInjected,
    lastAutoRunAt: typeof patch.lastAutoRunAt === 'string' ? patch.lastAutoRunAt : cur.lastAutoRunAt,
    lastAutoArchived: patch.lastAutoArchived !== undefined
      ? Math.max(0, Number(patch.lastAutoArchived) || 0)
      : cur.lastAutoArchived,
  };
  writeAtomicJson(join(root, SLEEP_POLICY_FILE), next);
  return next;
}

/**
 * P17 定时检查入口：超过 intervalHours 后自动运行睡眠整理；
 * 分级自治边界：
 *   - 习惯升格 / 永久档改写：永远仅写入待审简报，绝不自动篡改；
 *   - 低风险高置信僵尸（注入 ≥ zombieMinInjected 次且 0 引用）：仅在 autoArchiveZombies=true 时自动墓碑归档；
 *   - 每次评估均向 `logs/sleep-decisions-YYYYMM.jsonl` 记录输入特征与决策结果，保持全链路可审计。
 */
export function maybeRunScheduledSleep(root, opts = {}) {
  const now = opts.now ?? new Date();
  const policy = readSleepPolicy(root);
  if (!policy.autoRun && !opts.force) {
    return { ok: true, ran: false, reason: 'auto-run-disabled', policy };
  }
  const lastMs = policy.lastAutoRunAt ? (parseIso(policy.lastAutoRunAt)?.getTime() ?? 0) : 0;
  const elapsedMs = now.getTime() - lastMs;
  if (!opts.force && lastMs > 0 && elapsedMs < policy.intervalHours * 3600_000) {
    return { ok: true, ran: false, reason: 'not-due', policy };
  }

  const runDate = dateKey(now);
  const sleepRes = runSleepConsolidation(root, {
    now,
    lookbackDays: opts.lookbackDays ?? policy.lookbackDays ?? 7,
    personaId: opts.personaId,
  });
  const archivedIds = [];
  const immune = buildImmuneReport(root, { now, days: 30 });
  const liveSalienceById = new Map(
    loadLibrary(root).live.map((it) => [it.id, typeof it.salience === 'number' ? it.salience : 0]),
  );
  for (const z of immune.zombies || []) {
    const createdMs = parseIso(z.created)?.getTime();
    const ageDays = Number.isFinite(createdMs) ? Math.max(0, Number(((now.getTime() - createdMs) / 86400_000).toFixed(2))) : null;
    const salience = liveSalienceById.get(z.id) ?? 0;
    const features = {
      injected: z.injected ?? 0,
      referenced: 0,
      ageDays,
      kind: z.kind,
      salience,
      threshold: policy.zombieMinInjected,
    };
    let decision = 'skipped-policy-off';
    if (policy.autoArchiveZombies) {
      if (salience >= 1) {
        decision = 'skipped-high-salience';
      } else if ((z.injected ?? 0) >= policy.zombieMinInjected) {
        const mr = markDead(root, z.id, { now });
        if (mr?.ok) {
          archivedIds.push(z.id);
          decision = 'archived';
        } else {
          decision = 'archive-failed';
        }
      } else {
        decision = 'skipped-below-threshold';
      }
    }
    appendSleepDecisionLog(root, {
      type: 'zombie_eval',
      runDate,
      nodeId: z.id,
      features,
      decision,
    }, now);
  }
  const updatedPolicy = writeSleepPolicy(root, {
    lastAutoRunAt: localIso(now),
    lastAutoArchived: archivedIds.length,
  });
  appendSleepDecisionLog(root, {
    type: 'run_summary',
    runDate,
    policy: {
      intervalHours: updatedPolicy.intervalHours,
      lookbackDays: updatedPolicy.lookbackDays,
      autoArchiveZombies: updatedPolicy.autoArchiveZombies,
      zombieMinInjected: updatedPolicy.zombieMinInjected,
    },
    scannedRecent: sleepRes.report?.scannedRecent ?? 0,
    suggestionCount: sleepRes.report?.suggestions?.length ?? 0,
    isolatedUngrounded: sleepRes.report?.isolatedUngrounded ?? 0,
    evaluatedZombies: (immune.zombies || []).length,
    archivedCount: archivedIds.length,
  }, now);
  return {
    ok: true,
    ran: true,
    report: sleepRes.report,
    archivedIds,
    policy: updatedPolicy,
  };
}

// ─────────────── P18：历史无溯源孤儿一键治理（回填锚点 / 人工转正 / 墓碑切除） ───────────────

/**
 * 对历史无溯源自动蒸馏孤儿执行治理（严格遵守「只追加 + 墓碑、绝不原地改写正本」铁律）：
 *   - mode='backfill'：按节点文本反查 raw/ 原文，命中后写入带 evidenceRefs + evidence + supersedes 的升级节点；
 *   - mode='verify'  ：人工确认转正，写入 source='manual:verified' + supersedes 的新节点脱离孤儿隔离；
 *   - mode='kill'    ：批量墓碑切除。
 */
export function healUngroundedNodes(root, opts = {}) {
  const now = opts.now ?? new Date();
  const mode = ['backfill', 'verify', 'kill'].includes(opts.mode) ? opts.mode : 'backfill';
  const limit = Math.max(1, Math.min(50, Number(opts.limit) || 20));
  const targetIds = Array.isArray(opts.ids) && opts.ids.length
    ? new Set(opts.ids.map((s) => String(s || '').trim()).filter(Boolean))
    : null;
  const tr = opts.trace !== false
    ? createTrace({
        op: 'heal',
        inputSummary: `mode=${mode} limit=${limit}${targetIds ? ` ids=${targetIds.size}` : ''}`,
        plane: 'evidence',
        now,
      })
    : null;

  const { live } = loadLibrary(root);
  const isAutoDerived = (it) => Boolean(it.source && /^(?:proxy:auto-extract|auto)/i.test(String(it.source)));
  const hasGrounding = (it) => Boolean(it.evidence || it.rawRef || (Array.isArray(it.evidenceRefs) && it.evidenceRefs.length));

  const candidates = live
    .filter((it) => (targetIds ? targetIds.has(it.id) : (isAutoDerived(it) && !hasGrounding(it))))
    .slice(0, limit);

  const rootAbs = resolvePath(String(root));
  const healed = [];
  const unmatched = [];
  const errors = [];

  for (const node of candidates) {
    if (mode === 'kill') {
      const mr = markDead(root, node.id, { now });
      if (mr?.ok) healed.push({ oldId: node.id, action: 'killed' });
      else errors.push({ id: node.id, error: mr?.reason || 'markDead failed' });
      continue;
    }

    if (mode === 'verify') {
      const wr = writeNode(
        root,
        {
          text: node.text,
          kind: node.kind || 'work',
          tags: Array.isArray(node.tags) ? node.tags : [],
          ...(node.scope ? { scope: node.scope } : {}),
          ...(node.stability ? { stability: node.stability } : {}),
          ...(node.weight != null ? { weight: node.weight } : {}),
          supersedes: node.id,
          source: 'manual:verified',
        },
        { now, force: true },
      );
      if (wr?.ok) healed.push({ oldId: node.id, newId: wr.id, action: 'verified' });
      else errors.push({ id: node.id, error: wr?.reason || 'writeNode failed' });
      continue;
    }

    // mode === 'backfill'：按角色隔离范围反查 raw/ 原文并回填精确 evidenceRefs
    const pTag = (Array.isArray(node.tags) ? node.tags : []).find((t) => String(t).startsWith('persona:'));
    const pid = pTag ? String(pTag).slice('persona:'.length) : '';
    const sr = searchRaw(root, node.text, {
      limit: 1,
      contextTurns: 0,
      maxChars: 240,
      ...(pid ? { personaId: pid } : {}),
    });
    const hit = sr?.hits?.[0];
    if (!hit || !hit.text) {
      unmatched.push({ id: node.id, reason: 'no-raw-match' });
      continue;
    }
    const rawAbs = hit.file ? resolvePath(String(hit.file)) : rawFileOf(rootAbs, hit.sessionId, hit.ts, pid);
    const relPath = relative(rootAbs, rawAbs).replace(/\\/g, '/');
    const anchor = {
      sessionId: hit.sessionId,
      rawFile: relPath,
      ts: hit.ts,
      ...(pid ? { personaId: pid } : {}),
    };
    const wr = writeNode(
      root,
      {
        text: node.text,
        kind: node.kind || 'work',
        tags: Array.isArray(node.tags) ? node.tags : [],
        ...(node.scope ? { scope: node.scope } : {}),
        ...(node.stability ? { stability: node.stability } : {}),
        ...(node.weight != null ? { weight: node.weight } : {}),
        evidence: clip(hit.text, 160),
        rawRef: anchor,
        evidenceRefs: [anchor],
        supersedes: node.id,
        source: `${node.source || 'proxy:auto-extract'}:backfilled`,
      },
      { now, force: true },
    );
    if (wr?.ok) healed.push({ oldId: node.id, newId: wr.id, action: 'backfilled', anchor });
    else errors.push({ id: node.id, error: wr?.reason || 'writeNode failed' });
  }

  if (tr) {
    tr.step('heal', { mode, scanned: candidates.length, healed: healed.length, unmatched: unmatched.length, errors: errors.length }, errors.length === 0);
    appendTrace(
      root,
      tr.finish({
        ok: errors.length === 0,
        status: errors.length > 0 ? 'degraded' : 'ok',
        plane: 'evidence',
        resultSummary: { mode, scanned: candidates.length, healedCount: healed.length, unmatchedCount: unmatched.length, errorCount: errors.length },
        now,
      }),
      now,
    );
  }

  return {
    ok: true,
    mode,
    scanned: candidates.length,
    healedCount: healed.length,
    unmatchedCount: unmatched.length,
    healed,
    unmatched,
    errors,
    ...(tr ? { traceId: tr.traceId } : {}),
  };
}
