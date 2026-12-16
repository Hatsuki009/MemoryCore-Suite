// memory-core / src/biography.mjs —— P19 自传体成长年轮（Autobiographical Synthesis）
//
// 职责：
//   把离散的日常事实与原话，按周期（如每周/每阶段）整合成可追溯的「成长年轮」：
//   - 物理隔离：默认角色落 `<root>/biography.jsonl`，独立角色落 `<root>/personas/<id>/biography.jsonl`
//   - 强制溯源：每圈年轮携带 `sourceNodeIds` 与 `evidenceRefs[]`，拒绝以无溯源孤儿为主证
//   - 人机协同：默认产出 `status: 'pending'` 供审阅，经 `approveBiographyRing` 确认后才进入对话注入
//   - 零噪音注入：仅在跨天重逢（wakeup）或用户提及阶段/关系/往事时按需带入最近 1–2 圈（≤240 字）

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DEFAULT_PERSONA_ID, filterByPersonaScope, normalizePersonaId, readPersona } from './personas.mjs';
import { loadLibrary } from './store.mjs';
import { localIso, parseIso } from './time.mjs';

const BIO_CUE_RE = /(?:最近|这段时间|这周|这个月|成长|变化|一路|一起经历|回顾|阶段|默契|关系|相处|之前咱们|我们一起|回忆|timeline|lately|recently|journey|how\s+have\s+we)/i;

function clip(str, max) {
  const arr = [...String(str ?? '').trim()];
  return arr.length <= max ? arr.join('') : `${arr.slice(0, Math.max(1, max - 1)).join('')}…`;
}

function dateYmd(d) {
  const dt = d instanceof Date ? d : new Date();
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const day = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function biographyFileOf(root, personaId = DEFAULT_PERSONA_ID) {
  const pid = normalizePersonaId(personaId) || DEFAULT_PERSONA_ID;
  return pid === DEFAULT_PERSONA_ID
    ? join(root, 'biography.jsonl')
    : join(root, 'personas', pid, 'biography.jsonl');
}

function readRingsRaw(filePath) {
  try {
    if (!existsSync(filePath)) return [];
    const lines = readFileSync(filePath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
    const out = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && obj.id) out.push(obj);
      } catch { /* skip bad line */ }
    }
    return out;
  } catch {
    return [];
  }
}

function writeRingsAtomic(filePath, rings) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const content = rings.map((r) => JSON.stringify(r)).join('\n') + (rings.length ? '\n' : '');
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, filePath);
}

/**
 * 读取指定角色的成长年轮（新到旧）。
 */
export function listBiographyRings(root, { personaId = DEFAULT_PERSONA_ID, status = '', limit = 20 } = {}) {
  const fp = biographyFileOf(root, personaId);
  let rings = readRingsRaw(fp).reverse();
  if (status) rings = rings.filter((r) => r.status === status);
  const cap = Math.max(1, Math.min(100, Number(limit) || 20));
  return rings.slice(0, cap);
}

/**
 * 0 Token 提炼一圈阶段成长年轮（默认 status='pending' 待人眼审阅）。
 */
export function synthesizeBiographyRing(root, opts = {}) {
  const now = opts.now ?? new Date();
  const personaId = normalizePersonaId(opts.personaId) || DEFAULT_PERSONA_ID;
  const persona = readPersona(root, personaId) || readPersona(root, DEFAULT_PERSONA_ID);
  const lookbackDays = Math.max(1, Math.min(90, Number(opts.lookbackDays) || 7));
  const cutoffMs = now.getTime() - lookbackDays * 86400_000;

  const { live } = loadLibrary(root);
  const scoped = filterByPersonaScope(live, personaId, persona);
  const isAutoDerived = (it) => Boolean(it.source && /^(?:proxy:auto-extract|auto)/i.test(String(it.source)));
  const hasGrounding = (it) => Boolean(it.evidence || it.rawRef || (Array.isArray(it.evidenceRefs) && it.evidenceRefs.length));

  // 只采信窗口期内、且具备溯源（或人工显式写入）的节点，隔离无溯源自动孤儿
  let isolatedCount = 0;
  const recent = [];
  for (const it of scoped) {
    const t = parseIso(it.created)?.getTime();
    if (!Number.isFinite(t) || t < cutoffMs) continue;
    if (isAutoDerived(it) && !hasGrounding(it)) {
      isolatedCount += 1;
      continue;
    }
    recent.push(it);
  }

  if (!recent.length) {
    return {
      ok: false,
      error: `近 ${lookbackDays} 天内暂无可溯源的阶段记忆（已跳过 ${isolatedCount} 条无溯源孤儿）`,
      isolatedCount,
    };
  }

  // 统计高频主题标签与分类分布
  const tagCounts = new Map();
  const kindCounts = { work: 0, life: 0, style: 0, skill: 0 };
  const evidenceRefs = [];
  const seenRef = new Set();

  for (const it of recent) {
    if (Object.prototype.hasOwnProperty.call(kindCounts, it.kind)) kindCounts[it.kind] += 1;
    for (const rawTag of Array.isArray(it.tags) ? it.tags : []) {
      const t = String(rawTag || '').trim();
      if (!t || t.startsWith('persona:') || t === '自动抽取') continue;
      tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
    }
    const refs = Array.isArray(it.evidenceRefs) && it.evidenceRefs.length
      ? it.evidenceRefs
      : (it.rawRef && typeof it.rawRef === 'object' ? [it.rawRef] : []);
    for (const r of refs) {
      const k = `${r.rawFile || r.sessionId || ''}:${r.line || r.ts || ''}`;
      if (!seenRef.has(k) && evidenceRefs.length < 8) {
        seenRef.add(k);
        evidenceRefs.push(r);
      }
    }
  }

  const topThemes = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([t]) => t);

  const pickedNodes = recent.slice(-6);
  const highlights = pickedNodes.map((it) => clip(String(it.text || '').replace(/\s+/g, ' '), 44));
  const periodStart = dateYmd(new Date(cutoffMs));
  const periodEnd = dateYmd(now);
  const title = typeof opts.title === 'string' && opts.title.trim()
    ? clip(opts.title.trim(), 48)
    : `${periodStart} ~ ${periodEnd} 成长年轮${topThemes.length ? `（${topThemes.slice(0, 3).join(' · ')}）` : ''}`;

  const toneNote = kindCounts.style > 0
    ? `相处习惯更新 ${kindCounts.style} 条`
    : (kindCounts.life >= kindCounts.work ? '以日常陪伴与生活记录为主' : '以协作推进与工程共创为主');

  const summary = typeof opts.summary === 'string' && opts.summary.trim()
    ? clip(opts.summary.trim(), 220)
    : clip(
        `近 ${lookbackDays} 天共沉淀 ${recent.length} 条可溯源记忆（${toneNote}）。关键轨迹：${highlights.join('；')}。`,
        220,
      );

  const fp = biographyFileOf(root, personaId);
  const existing = readRingsRaw(fp);
  const ring = {
    v: 1,
    id: `bio-${periodEnd.replace(/-/g, '')}-${String(existing.length + 1).padStart(3, '0')}`,
    personaId,
    periodStart,
    periodEnd,
    lookbackDays,
    title,
    summary,
    themes: topThemes,
    highlights,
    sourceNodeIds: pickedNodes.map((n) => n.id),
    evidenceRefs,
    isolatedCount,
    status: opts.autoApprove === true ? 'approved' : 'pending',
    created: localIso(now),
  };

  existing.push(ring);
  writeRingsAtomic(fp, existing);
  return { ok: true, ring, totalRings: existing.length };
}

/** 审阅通过（可选微调摘要）一圈成长年轮，通过后方可进入对话注入。 */
export function approveBiographyRing(root, id, { personaId = DEFAULT_PERSONA_ID, summary, now = new Date() } = {}) {
  const fp = biographyFileOf(root, personaId);
  const rings = readRingsRaw(fp);
  const target = rings.find((r) => r.id === id);
  if (!target) return { ok: false, error: `找不到成长年轮：${id}` };
  if (typeof summary === 'string' && summary.trim()) {
    target.summary = clip(summary.trim(), 220);
  }
  target.status = 'approved';
  target.approvedAt = localIso(now);
  writeRingsAtomic(fp, rings);
  return { ok: true, ring: target };
}

/** 删除一圈成长年轮。 */
export function deleteBiographyRing(root, id, { personaId = DEFAULT_PERSONA_ID } = {}) {
  const fp = biographyFileOf(root, personaId);
  const rings = readRingsRaw(fp);
  const next = rings.filter((r) => r.id !== id);
  if (next.length === rings.length) return { ok: false, error: `找不到成长年轮：${id}` };
  writeRingsAtomic(fp, next);
  return { ok: true, deleted: id };
}

/** 判断本轮是否需要按需带入成长年轮（跨天醒来或明确谈及近期/关系/回顾）。 */
export function shouldInjectBiography(query, { hasWakeup = false } = {}) {
  if (hasWakeup) return true;
  const q = typeof query === 'string' ? query.trim() : '';
  return q ? BIO_CUE_RE.test(q) : false;
}

/**
 * 组装极精炼的 `【成长年轮】` 注入块（仅采纳 status='approved'，严格 ≤ maxChars）。
 */
export function buildBiographyBlock(root, { personaId = DEFAULT_PERSONA_ID, maxChars = 240, maxRings = 2 } = {}) {
  try {
    const approved = listBiographyRings(root, { personaId, status: 'approved', limit: maxRings });
    if (!approved.length) return { block: '', rings: [] };
    const lines = [];
    let used = 0;
    const kept = [];
    for (const r of approved) {
      const line = `- [${r.periodStart}~${r.periodEnd}] ${r.summary}`;
      const len = [...line].length;
      if (used + len > maxChars && lines.length > 0) break;
      lines.push(used + len > maxChars ? clip(line, maxChars) : line);
      used += len;
      kept.push(r.id);
    }
    return {
      block: lines.length ? `【成长年轮】\n${lines.join('\n')}` : '',
      rings: kept,
    };
  } catch {
    return { block: '', rings: [] };
  }
}
