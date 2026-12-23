// @ts-check
// memory-core / src/persona-v2.mjs —— Persona System 2.0 (P1)
// 职责：
//   1. Persona Manifest（manifest.json）生成与读写（L0-L3 四层配置、模块级 Hash、默认预算、审计摘要）
//   2. Persona Budget Controller（按上下文压力 low/medium/high/critical 动态裁剪 L2/L3，永不丢弃 L0/Critical）
//   3. Persona Diff（新旧版本角色卡模块级差异比对与 Critical 变更告警）
// 零外部依赖，100% 向后兼容现有 personas/<id>/ 目录。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { extractCriticalAnchors, parseCardChunks } from './persona-audit.mjs';

/**
 * 轻量中英文混合 Token 估算（无外部 tokenizer 依赖时的保守估计）。
 * @param {string} text
 * @returns {number}
 */
export function estimateTokensRough(text) {
  const s = String(text || '');
  if (!s) return 0;
  let cjk = 0;
  for (const ch of s) {
    if (ch >= '\u4e00' && ch <= '\u9fff') cjk += 1;
  }
  const nonCjk = Math.max(0, s.length - cjk);
  return Math.ceil(cjk * 1.15 + nonCjk / 3.8);
}

/**
 * @param {string} text
 */
function sha1Short(text) {
  return createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * 构建 Persona 2.0 Manifest 对象。
 * @param {{
 *   personaId: string,
 *   name: string,
 *   version?: string,
 *   pinnedText: string,
 *   exemplarCount: number,
 *   nodeCount: number,
 *   rawCardText?: string,
 *   criticalAnchors?: Array<any>,
 *   audit?: Record<string, any>,
 *   tokenBudget?: Partial<{ total: number, L0: number, L1: number, L2: number, L3: number }>,
 * }} input
 */
export function buildPersonaManifest(input) {
  const budget = {
    total: Number(input.tokenBudget?.total || 1800),
    L0: Number(input.tokenBudget?.L0 || 350),
    L1: Number(input.tokenBudget?.L1 || 550),
    L2: Number(input.tokenBudget?.L2 || 400),
    L3: Number(input.tokenBudget?.L3 || 500),
  };
  return {
    persona_id: input.personaId,
    name: input.name,
    version: String(input.version || '2.0'),
    schema_version: '2.0',
    updated_at: new Date().toISOString(),
    layers: {
      L0: { path: 'pinned.md', always_load: true, stable_prefix: true, hash: sha1Short(input.pinnedText) },
      L1: { path: 'persona.json', always_load: true, stable_prefix: true },
      L2: { path: 'exemplars.jsonl', always_load: false, count: Number(input.exemplarCount || 0) },
      L3: { path: 'nodes.jsonl', always_load: false, count: Number(input.nodeCount || 0) },
      raw: { path: 'source-card.raw.md', hash: sha1Short(input.rawCardText || '') },
    },
    token_budget: budget,
    critical_anchors_count: Array.isArray(input.criticalAnchors) ? input.criticalAnchors.length : 0,
    audit: {
      coverage_passed: Boolean(input.audit?.passed),
      coverage_score: Number(input.audit?.coverageScore ?? 100),
      critical_rules_passed: Boolean(input.audit?.criticalPassed ?? true),
      unresolved_count: Number(input.audit?.unresolvedCount ?? 0),
    },
  };
}

/**
 * 写入 personas/<pid>/manifest.json
 * @param {string} root
 * @param {string} personaId
 * @param {Record<string, any>} manifest
 */
export function writePersonaManifest(root, personaId, manifest) {
  const dir = join(root, 'personas', personaId);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'manifest.json');
  writeFileSync(filePath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return filePath;
}

/**
 * 读取 personas/<pid>/manifest.json（不存在时返回 null）
 * @param {string} root
 * @param {string} personaId
 */
export function readPersonaManifest(root, personaId) {
  const filePath = join(root, 'personas', personaId, 'manifest.json');
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Persona Budget Controller：按上下文压力与总预算动态裁剪 L2/L3，永不丢弃 L0/Critical Anchor。
 * @param {{ l0Text: string, l1Text?: string, l2Items?: string[], l3Items?: string[] }} layers
 * @param {{ totalBudget?: number, pressure?: 'low'|'medium'|'high'|'critical' }} [opts]
 */
export function applyPersonaBudget(layers, opts = {}) {
  const pressure = opts.pressure || 'low';
  const baseBudget = Number(opts.totalBudget || 1800);
  const pressureFactor = pressure === 'critical' ? 0.55 : pressure === 'high' ? 0.7 : pressure === 'medium' ? 0.85 : 1;
  const effectiveBudget = Math.max(200, Math.round(baseBudget * pressureFactor));

  const l0 = String(layers.l0Text || '').trim();
  const l1 = String(layers.l1Text || '').trim();
  const l0Tokens = estimateTokensRough(l0);
  const l1Tokens = estimateTokensRough(l1);

  // L0 与 L1 核心规则无条件保全（绝不因预算不足丢弃 Critical Anchor）
  let usedTokens = l0Tokens + l1Tokens;
  /** @type {string[]} */
  const keptL2 = [];
  /** @type {string[]} */
  const keptL3 = [];
  /** @type {string[]} */
  const omitted = [];

  const l2List = Array.isArray(layers.l2Items) ? layers.l2Items : [];
  const l3List = Array.isArray(layers.l3Items) ? layers.l3Items : [];

  // critical 压力下停止非必要 L2/L3 扩展，仅保留 L0 + L1
  if (pressure === 'critical') {
    if (l2List.length) omitted.push(`L2:exemplars(${l2List.length})`);
    if (l3List.length) omitted.push(`L3:extended(${l3List.length})`);
  } else {
    const l2Cap = pressure === 'high' ? 1 : pressure === 'medium' ? 2 : l2List.length;
    for (let i = 0; i < l2List.length; i += 1) {
      const item = String(l2List[i] || '').trim();
      if (!item) continue;
      const t = estimateTokensRough(item);
      if (keptL2.length < l2Cap && usedTokens + t <= effectiveBudget) {
        keptL2.push(item);
        usedTokens += t;
      } else {
        omitted.push(`L2:item_${i + 1}`);
      }
    }
    for (let i = 0; i < l3List.length; i += 1) {
      const item = String(l3List[i] || '').trim();
      if (!item) continue;
      const t = estimateTokensRough(item);
      if (usedTokens + t <= effectiveBudget) {
        keptL3.push(item);
        usedTokens += t;
      } else {
        omitted.push(`L3:item_${i + 1}`);
      }
    }
  }

  return {
    pressure,
    effectiveBudget,
    usedTokens,
    l0Tokens,
    l1Tokens,
    l0Text: l0,
    l1Text: l1,
    l2Items: keptL2,
    l3Items: keptL3,
    omitted,
  };
}

/**
 * Persona Diff：对比新旧版本角色卡原文，输出新增/修改/删除段落及 Critical 规则变更告警。
 * @param {string} oldRaw
 * @param {string} newRaw
 */
export function diffPersonaVersions(oldRaw, newRaw) {
  const oldChunks = parseCardChunks(oldRaw);
  const newChunks = parseCardChunks(newRaw);
  const oldByHash = new Map(oldChunks.map((c) => [c.hash, c]));
  const newByHash = new Map(newChunks.map((c) => [c.hash, c]));
  const oldBySec = new Map();
  for (const c of oldChunks) {
    const arr = oldBySec.get(c.section) || [];
    arr.push(c);
    oldBySec.set(c.section, arr);
  }

  /** @type {Array<{ section: string, preview: string, critical: boolean }>} */
  const added = [];
  /** @type {Array<{ section: string, preview: string, critical: boolean }>} */
  const modified = [];
  /** @type {Array<{ section: string, preview: string, critical: boolean }>} */
  const removed = [];
  /** @type {string[]} */
  const unchanged = [];

  for (const nc of newChunks) {
    if (oldByHash.has(nc.hash)) {
      unchanged.push(nc.section);
      continue;
    }
    const preview = nc.content.length > 64 ? `${nc.content.slice(0, 64)}…` : nc.content;
    if (oldBySec.has(nc.section)) {
      modified.push({ section: nc.section, preview, critical: nc.isCritical });
    } else {
      added.push({ section: nc.section, preview, critical: nc.isCritical });
    }
  }

  for (const oc of oldChunks) {
    if (newByHash.has(oc.hash)) continue;
    const preview = oc.content.length > 64 ? `${oc.content.slice(0, 64)}…` : oc.content;
    const stillInNewSec = newChunks.some((nc) => nc.section === oc.section);
    if (!stillInNewSec) {
      removed.push({ section: oc.section, preview, critical: oc.isCritical });
    }
  }

  const oldAnchors = extractCriticalAnchors(oldRaw);
  const newAnchors = extractCriticalAnchors(newRaw);
  const newAnchorHashes = new Set(newAnchors.map((a) => a.hash));
  const droppedCritical = oldAnchors.filter((a) => !newAnchorHashes.has(a.hash)).map((a) => a.content);

  return {
    added,
    modified,
    removed,
    unchangedCount: unchanged.length,
    criticalChanged: droppedCritical.length > 0 || modified.some((m) => m.critical) || removed.some((r) => r.critical),
    droppedCritical,
  };
}
