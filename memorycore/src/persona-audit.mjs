// @ts-check
// memory-core / src/persona-audit.mjs —— Persona System 2.0 (P0)
// 职责：
//   1. Critical Anchor（不可压缩核心规则）自动识别与保护（防止拆卡/压缩丢失身份、关系与红线）
//   2. Persona Coverage Audit（原文段落级覆盖率审计，标记 mapped / compressed / referenced / unresolved）
// 零外部依赖，纯函数实现。

import { createHash } from 'node:crypto';

const CRITICAL_SECTION_RE = /(?:身份|核心|关系|主人|称呼|定位|使命|原则|红线|约束|底线|禁忌|规则|identity|relationship|constraint|rule|critical|core)/i;
const CRITICAL_LINE_RE = /(?:主人|称呼|身份|定位|永远|始终|严禁|禁止|不得|绝不|必须|不可违背|不编造|不伪造|跨模型|immutable|forbidden|critical|must not|never)/i;

/**
 * @param {string} text
 */
function sha1Short(text) {
  return createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * 提取文本中的高辨识度词元（2字以上中文片段或英文词），用于轻量化语义覆盖判定。
 * @param {string} text
 * @returns {string[]}
 */
function extractTokens(text) {
  const s = String(text || '').toLowerCase();
  const out = new Set();
  const en = s.match(/[a-z0-9_-]{3,}/g) || [];
  for (const w of en) out.add(w);
  const cjk = s.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const seg of cjk) {
    if (seg.length <= 4) {
      out.add(seg);
    } else {
      for (let i = 0; i <= seg.length - 2; i += 2) {
        out.add(seg.slice(i, i + 2));
      }
    }
  }
  return [...out];
}

/**
 * 计算源文本在目标文本中的词元覆盖率（0~1）。
 * @param {string} src
 * @param {string} targetLower
 * @returns {number}
 */
function overlapRatio(src, targetLower) {
  const tokens = extractTokens(src);
  if (!tokens.length) return 1;
  let hit = 0;
  for (const t of tokens) {
    if (targetLower.includes(t)) hit += 1;
  }
  return hit / tokens.length;
}

/**
 * 将原始角色卡按标题与段落切分为可审计的语义块。
 * @param {string} cardText
 * @returns {Array<{ sourceId: string, section: string, content: string, hash: string, isCritical: boolean }>}
 */
export function parseCardChunks(cardText) {
  const lines = String(cardText || '').replace(/\r\n/g, '\n').split('\n');
  /** @type {Array<{ sourceId: string, section: string, content: string, hash: string, isCritical: boolean }>} */
  const chunks = [];
  let section = '通用设定';
  /** @type {string[]} */
  let buf = [];

  const flush = () => {
    const content = buf.join('\n').trim();
    buf = [];
    if (!content || content.length < 4) return;
    const idx = chunks.length + 1;
    const isCritical = CRITICAL_SECTION_RE.test(section) || CRITICAL_LINE_RE.test(content);
    chunks.push({
      sourceId: `chunk_${String(idx).padStart(3, '0')}`,
      section,
      content,
      hash: sha1Short(content),
      isCritical,
    });
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const hMatch = line.match(/^#{1,4}\s+(.+)$/) || line.match(/^【([^】]{1,24})】$/);
    if (hMatch) {
      flush();
      section = hMatch[1].trim();
      continue;
    }
    if (!line) {
      flush();
      continue;
    }
    buf.push(line);
  }
  flush();
  return chunks;
}

/**
 * 从角色卡原文自动识别 Critical Anchor（不可压缩核心规则）。
 * @param {string} cardText
 * @returns {Array<{ id: string, section: string, content: string, priority: 'critical', compression: 'forbidden', retrieval: 'always', hash: string }>}
 */
export function extractCriticalAnchors(cardText) {
  const chunks = parseCardChunks(cardText);
  /** @type {Array<{ id: string, section: string, content: string, priority: 'critical', compression: 'forbidden', retrieval: 'always', hash: string }>} */
  const anchors = [];
  const seen = new Set();
  for (const ch of chunks) {
    if (!ch.isCritical) continue;
    const subLines = ch.content.split('\n').map((l) => l.replace(/^[-*•\d.)、]+\s*/, '').trim()).filter(Boolean);
    for (const sl of subLines) {
      if (sl.length < 4) continue;
      if (!CRITICAL_LINE_RE.test(sl) && !CRITICAL_SECTION_RE.test(ch.section)) continue;
      const h = sha1Short(sl);
      if (seen.has(h)) continue;
      seen.add(h);
      anchors.push({
        id: `anchor_${String(anchors.length + 1).padStart(3, '0')}`,
        section: ch.section,
        content: sl.length > 160 ? sl.slice(0, 160) : sl,
        priority: 'critical',
        compression: 'forbidden',
        retrieval: 'always',
        hash: h,
      });
      if (anchors.length >= 24) return anchors;
    }
  }
  return anchors;
}

/**
 * 保护 Critical Anchor：若拆卡后的常驻 pinnedText 漏掉了关键规则，自动补回不可压缩锚点区块。
 * @param {string} pinnedText
 * @param {Array<{ id: string, section: string, content: string }>} anchors
 * @returns {{ pinnedText: string, injectedAnchors: string[] }}
 */
export function enforceCriticalAnchors(pinnedText, anchors) {
  const base = String(pinnedText || '').trim();
  const baseLower = base.toLowerCase();
  /** @type {string[]} */
  const missing = [];
  for (const a of anchors || []) {
    if (overlapRatio(a.content, baseLower) < 0.45) {
      missing.push(a.content);
    }
  }
  if (!missing.length) return { pinnedText: base, injectedAnchors: [] };
  const block = `【不可压缩核心规则（Critical Anchors）】\n${missing.map((m) => `- ${m}`).join('\n')}`;
  const merged = base ? `${base}\n\n${block}` : block;
  return { pinnedText: merged, injectedAnchors: missing };
}

/**
 * 执行原文段落级覆盖率审计（Persona Coverage Audit）。
 * @param {string} cardText
 * @param {{ pinnedText?: string, exemplars?: Array<any>, nodes?: Array<any> }} split
 * @param {Array<{ id: string, section: string, content: string, hash: string }>} [anchors]
 */
export function auditPersonaCoverage(cardText, split, anchors = []) {
  const chunks = parseCardChunks(cardText);
  const pinnedLower = String(split?.pinnedText || '').toLowerCase();
  const exLower = (Array.isArray(split?.exemplars) ? split.exemplars : [])
    .map((e) => `${e?.user || ''} ${e?.assistant || ''} ${e?.text || ''}`)
    .join('\n')
    .toLowerCase();
  const nodesLower = (Array.isArray(split?.nodes) ? split.nodes : [])
    .map((n) => `${n?.title || ''} ${n?.summary || ''} ${n?.content || ''}`)
    .join('\n')
    .toLowerCase();

  /** @type {Array<{ sourceId: string, section: string, targetLayer: string, status: 'mapped'|'compressed'|'referenced'|'unresolved', critical: boolean, score: number, hash: string, preview: string }>} */
  const auditedChunks = [];
  /** @type {Array<{ sourceId: string, section: string, preview: string, critical: boolean }>} */
  const unresolved = [];

  for (const ch of chunks) {
    const pScore = overlapRatio(ch.content, pinnedLower);
    const eScore = overlapRatio(ch.content, exLower);
    const nScore = overlapRatio(ch.content, nodesLower);

    /** @type {'mapped'|'compressed'|'referenced'|'unresolved'} */
    let status = 'unresolved';
    let targetLayer = 'none';
    let bestScore = Math.max(pScore, eScore, nScore);

    if (pScore >= 0.55) {
      status = pScore >= 0.85 ? 'mapped' : 'compressed';
      targetLayer = 'L0/L1';
      bestScore = pScore;
    } else if (eScore >= 0.45) {
      status = 'referenced';
      targetLayer = 'L2';
      bestScore = eScore;
    } else if (nScore >= 0.4) {
      status = 'referenced';
      targetLayer = 'L3';
      bestScore = nScore;
    } else if (pScore >= 0.35) {
      status = 'compressed';
      targetLayer = 'L0/L1';
      bestScore = pScore;
    }

    const preview = ch.content.length > 72 ? `${ch.content.slice(0, 72)}…` : ch.content;
    auditedChunks.push({
      sourceId: ch.sourceId,
      section: ch.section,
      targetLayer,
      status,
      critical: ch.isCritical,
      score: Number(bestScore.toFixed(2)),
      hash: ch.hash,
      preview,
    });
    if (status === 'unresolved') {
      unresolved.push({ sourceId: ch.sourceId, section: ch.section, preview, critical: ch.isCritical });
    }
  }

  const criticalList = anchors.length ? anchors : extractCriticalAnchors(cardText);
  let criticalPreserved = 0;
  for (const a of criticalList) {
    if (overlapRatio(a.content, pinnedLower) >= 0.45) criticalPreserved += 1;
  }
  const criticalTotal = criticalList.length;
  const criticalPassed = criticalTotal === 0 || criticalPreserved === criticalTotal;
  const totalChunks = auditedChunks.length;
  const coveredChunks = totalChunks - unresolved.length;
  const coverageScore = totalChunks > 0 ? Math.round((coveredChunks / totalChunks) * 100) : 100;

  return {
    schemaVersion: '2.0-p0',
    auditedAt: new Date().toISOString(),
    totalChunks,
    coveredChunks,
    unresolvedCount: unresolved.length,
    coverageScore,
    criticalTotal,
    criticalPreserved,
    criticalPassed,
    passed: criticalPassed && unresolved.length === 0,
    unresolved,
    chunks: auditedChunks,
  };
}
