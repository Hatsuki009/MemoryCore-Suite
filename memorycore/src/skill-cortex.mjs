// memorycore/src/skill-cortex.mjs —— 单大脑 × 可热插拔专业记忆皮层与专长模型路由（P13）
//
// 核心架构哲学（单大脑连续意识 × 模块化专业技能脑叶）：
//   · 个人记忆库（nodes/nodes.jsonl + 永久档 + 习惯层）永远是唯一主脑：负责连续思路、偏好与性格。
//   · 专业记忆库（skills/<skillId>/rules.md + nodes.jsonl）与个人记忆物理分离：
//       - 日常闲聊（chat 态）：0 专业皮层挂载，0 Token 占用，绝不污染上下文；
//       - 专业任务（work 态或主脑/用户显式挂载）：只激活当前需要的 1~2 个专业皮层（如 coding / paper），
//         用完即卸，彻底突破上下文窗口限制；主脑判断需要跨界时可随时多挂（如 coding+paper）；
//       - 专长模型路由：每个专业皮层可绑定 ModelHub 里的专长模型别名（preferredModel），
//         同一颗大脑在执行不同专业任务时，自动借用该领域最强的大模型算力皮层，回包无缝延续同一条主线。

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { bm25Options, mergeConfig } from './config.mjs';
import { enrichDraftForWrite } from './entities.mjs';
import { buildIndex } from './index.mjs';
import { retrieve } from './retrieve.mjs';
import { loadLibrary, writeNode } from './store.mjs';

const SKILLS_DIR = 'skills';
const REGISTRY_FILE = 'registry.json';
const RULES_FILE = 'rules.md';
const SKILL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function normalizeSkillId(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  return SKILL_ID_RE.test(s) ? s : '';
}

function skillsRootOf(root) {
  return join(String(root ?? ''), SKILLS_DIR);
}

function registryPathOf(root) {
  return join(skillsRootOf(root), REGISTRY_FILE);
}

function skillDirOf(root, skillId) {
  return join(skillsRootOf(root), skillId);
}

function rulesPathOf(root, skillId) {
  return join(skillDirOf(root, skillId), RULES_FILE);
}

function atomicWriteText(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    writeFileSync(tmp, text, 'utf8');
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

function readRegistry(root) {
  const p = registryPathOf(root);
  try {
    if (!existsSync(p)) return { schema: 1, skills: {} };
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    if (!raw || typeof raw !== 'object' || typeof raw.skills !== 'object' || Array.isArray(raw.skills)) {
      return { schema: 1, skills: {} };
    }
    return { schema: 1, skills: { ...raw.skills } };
  } catch {
    return { schema: 1, skills: {} };
  }
}

function writeRegistry(root, reg) {
  atomicWriteText(registryPathOf(root), `${JSON.stringify({ schema: 1, skills: reg.skills || {} }, null, 2)}\n`);
}

function clipChars(str, max) {
  const arr = [...String(str ?? '')];
  return arr.length <= max ? arr.join('') : `${arr.slice(0, Math.max(1, max - 1)).join('')}…`;
}

/** 列出全部已注册专业技能皮层（永不抛）。 */
export function listSkillPacks(root) {
  const reg = readRegistry(root);
  return Object.values(reg.skills || {})
    .filter((s) => s && normalizeSkillId(s.id))
    .map((s) => {
      const id = normalizeSkillId(s.id);
      const rPath = rulesPathOf(root, id);
      let rulesChars = 0;
      if (existsSync(rPath)) {
        try {
          rulesChars = [...readFileSync(rPath, 'utf8').trim()].length;
        } catch {
          rulesChars = 0;
        }
      }
      const lib = loadLibrary(skillDirOf(root, id));
      const nodeCount = (lib.items || []).filter((it) => it && !it.dead).length;
      return {
        id,
        name: String(s.name || id),
        description: String(s.description || ''),
        keywords: Array.isArray(s.keywords) ? s.keywords.map(String).filter(Boolean) : [],
        preferredModel: String(s.preferredModel || ''),
        maxRuleChars: Number(s.maxRuleChars) || 600,
        maxNodes: Number(s.maxNodes) || 4,
        enabled: s.enabled !== false,
        rulesChars,
        nodeCount,
        updatedAt: s.updatedAt || null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** 读取单个专业技能皮层（含 rules.md 正文与知识条数）。 */
export function readSkillPack(root, skillId) {
  const id = normalizeSkillId(skillId);
  if (!id) return null;
  const reg = readRegistry(root);
  const meta = reg.skills?.[id];
  if (!meta) return null;
  const rPath = rulesPathOf(root, id);
  let rulesText = '';
  if (existsSync(rPath)) {
    try {
      rulesText = readFileSync(rPath, 'utf8').trim();
    } catch {
      rulesText = '';
    }
  }
  const lib = loadLibrary(skillDirOf(root, id));
  const aliveNodes = (lib.items || []).filter((it) => it && !it.dead);
  return {
    id,
    name: String(meta.name || id),
    description: String(meta.description || ''),
    keywords: Array.isArray(meta.keywords) ? meta.keywords.map(String).filter(Boolean) : [],
    preferredModel: String(meta.preferredModel || ''),
    maxRuleChars: Number(meta.maxRuleChars) || 600,
    maxNodes: Number(meta.maxNodes) || 4,
    enabled: meta.enabled !== false,
    rulesText,
    rulesChars: [...rulesText].length,
    nodeCount: aliveNodes.length,
    updatedAt: meta.updatedAt || null,
  };
}

/** 新建或更新专业技能皮层（元数据 + rules.md）。 */
export function saveSkillPack(root, spec = {}) {
  const id = normalizeSkillId(spec.id);
  if (!id) {
    return { ok: false, error: '技能 id 不合法（只允许小写字母数字开头，含 _ - ，最长 32 位）' };
  }
  const reg = readRegistry(root);
  const prev = reg.skills?.[id] || {};
  const keywords = Array.isArray(spec.keywords)
    ? spec.keywords.map((k) => String(k).trim()).filter(Boolean)
    : typeof spec.keywords === 'string'
      ? spec.keywords.split(/[,，\s]+/).map((k) => k.trim()).filter(Boolean)
      : Array.isArray(prev.keywords)
        ? prev.keywords
        : [];

  const next = {
    id,
    name: String(spec.name ?? prev.name ?? id).trim() || id,
    description: String(spec.description ?? prev.description ?? '').trim(),
    keywords: [...new Set(keywords)],
    preferredModel: String(spec.preferredModel ?? prev.preferredModel ?? '').trim(),
    maxRuleChars: Math.max(120, Math.min(2000, Number(spec.maxRuleChars ?? prev.maxRuleChars ?? 600) || 600)),
    maxNodes: Math.max(1, Math.min(10, Number(spec.maxNodes ?? prev.maxNodes ?? 4) || 4)),
    enabled: spec.enabled === undefined ? prev.enabled !== false : Boolean(spec.enabled),
    updatedAt: new Date().toISOString(),
  };

  reg.skills[id] = next;
  writeRegistry(root, reg);

  if (typeof spec.rulesText === 'string') {
    atomicWriteText(rulesPathOf(root, id), spec.rulesText.trim() ? `${spec.rulesText.trim()}\n` : '');
  } else if (!existsSync(rulesPathOf(root, id))) {
    mkdirSync(skillDirOf(root, id), { recursive: true });
  }

  return { ok: true, skill: readSkillPack(root, id) };
}

/** 删除一个专业技能皮层（含其独立知识库，绝不触碰个人主脑库）。 */
export function deleteSkillPack(root, skillId) {
  const id = normalizeSkillId(skillId);
  if (!id) return { ok: false, error: `无效的技能 id：${skillId}` };
  const reg = readRegistry(root);
  if (!reg.skills?.[id]) return { ok: false, error: `未找到专业技能：${id}` };
  delete reg.skills[id];
  writeRegistry(root, reg);
  const dir = skillDirOf(root, id);
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  return { ok: true, id };
}

/** 往指定专业技能包的独立库写入一条专业知识（物理隔离于个人主脑库）。 */
export function addSkillKnowledge(root, skillId, entry = {}) {
  const id = normalizeSkillId(skillId);
  if (!id) return { ok: false, error: `无效的技能 id：${skillId}` };
  const pack = readSkillPack(root, id);
  if (!pack) return { ok: false, error: `专业技能「${id}」不存在，请先创建` };

  const text = String(entry.text ?? '').trim();
  if (!text) return { ok: false, error: '专业知识正文不能为空' };
  const rawTags = Array.isArray(entry.tags)
    ? entry.tags.map((t) => String(t).trim()).filter(Boolean)
    : typeof entry.tags === 'string'
      ? entry.tags.split(/[,，\s]+/).map((t) => t.trim()).filter(Boolean)
      : [];
  const enriched = enrichDraftForWrite(
    { text, kind: entry.kind || 'skill', tags: rawTags },
    { referenceDate: entry.referenceDate || new Date().toISOString() },
  );
  const dir = skillDirOf(root, id);
  const w = writeNode(
    dir,
    {
      text: enriched.text,
      kind: enriched.kind,
      tags: enriched.tags,
      weight: entry.weight,
      source: entry.source || `skill:${id}`,
    },
    { force: Boolean(entry.force) },
  );
  if (!w.ok) return { ok: false, error: w.reason || '写入失败', duplicateOf: w.duplicateOf };
  return { ok: true, skillId: id, id: w.id, item: w.item };
}

/**
 * 识别当前回合需要激活的专业皮层列表（支持显式单挂/多挂 + work 态关键词自动按需挂载）。
 * 日常 chat 态未显式指定技能时永远返回空数组（0 挂载、0 Token、纯个人主脑）。
 */
export function detectActiveSkills(root, query, opts = {}) {
  const all = listSkillPacks(root).filter((s) => s.enabled);
  if (!all.length) return [];
  const byId = new Map(all.map((s) => [s.id, s]));
  const maxActive = Math.max(1, Math.min(4, Number(opts.maxActive) || 2));

  // 1. 显式挂载优先（支持主脑/用户跨界组合，如 ['coding', 'paper']）
  const explicitRaw = Array.isArray(opts.skills)
    ? opts.skills
    : typeof opts.skills === 'string' && opts.skills.trim()
      ? opts.skills.split(/[+,，\s]+/)
      : [];
  const picked = [];
  const pickedIds = new Set();
  for (const rawId of explicitRaw) {
    const id = normalizeSkillId(rawId);
    const pack = id ? byId.get(id) : null;
    if (pack && !pickedIds.has(id)) {
      pickedIds.add(id);
      picked.push({ skill: pack, reason: 'explicit', score: 100 });
    }
  }

  // 2. 自动按需挂载（仅在 work 态或 opts.autoDetect === true 时运行；chat 态默认 0 挂载）
  const allowAuto = opts.autoDetect === false ? false : opts.turnMode === 'work' || opts.autoDetect === true;
  const qLower = String(query ?? '').toLowerCase();
  if (allowAuto && qLower && picked.length < maxActive) {
    const scored = [];
    for (const pack of all) {
      if (pickedIds.has(pack.id)) continue;
      const hits = [];
      for (const kw of pack.keywords) {
        const k = String(kw || '').trim().toLowerCase();
        if (k && qLower.includes(k)) hits.push(kw);
      }
      if (hits.length > 0) {
        scored.push({ skill: pack, reason: `keywords:${hits.slice(0, 3).join(',')}`, score: hits.length });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id));
    for (const cand of scored) {
      if (picked.length >= maxActive) break;
      pickedIds.add(cand.skill.id);
      picked.push(cand);
    }
  }

  return picked;
}

/**
 * 召回激活的专业技能皮层（规则锚点 + 独立专业库检索 + 专长模型路由建议）。
 * 绝不抛错；未激活任何技能时返回空块与 modelRoute: null。
 */
export function recallSkillCortex(root, query, opts = {}) {
  const empty = { activeSkills: [], blocks: [], block: '', modelRoute: null };
  try {
    const activated = detectActiveSkills(root, query, opts);
    if (!activated.length) return empty;

    const cfg = mergeConfig(opts.cfg || {});
    const blocks = [];
    let modelRoute = null;

    for (const entry of activated) {
      const pack = readSkillPack(root, entry.skill.id);
      if (!pack) continue;

      // 首选主激活技能的专长模型路由（有配置才建议切换，没配保持主脑原模型）
      if (!modelRoute && pack.preferredModel) {
        modelRoute = {
          skillId: pack.id,
          skillName: pack.name,
          model: pack.preferredModel,
          reason: entry.reason,
        };
      }

      const lines = [`【专业皮层 · ${pack.name} (${pack.id})】`];
      if (pack.rulesText) {
        lines.push(clipChars(pack.rulesText, pack.maxRuleChars));
      }

      // 在该技能独立的 nodes.jsonl 里精准检索专业知识（零污染个人主脑库）
      const sDir = skillDirOf(root, pack.id);
      const lib = loadLibrary(sDir);
      const alive = (lib.items || []).filter((it) => it && !it.dead);
      let pickedNodes = [];
      if (alive.length > 0 && String(query ?? '').trim()) {
        const idx = buildIndex(alive, bm25Options(cfg));
        const r = retrieve(alive, String(query), cfg, { k: pack.maxNodes, index: idx });
        pickedNodes = r.items || [];
        // 如果该专业库很小且直搜未命中（例如刚显式挂载该技能做全局规划），兜底带前 2 条高权重核心专业条目
        if (!pickedNodes.length && entry.reason === 'explicit') {
          pickedNodes = [...alive]
            .sort((a, b) => (Number(b.weight ?? 0.5) - Number(a.weight ?? 0.5)))
            .slice(0, Math.min(2, pack.maxNodes));
        }
      } else if (alive.length > 0 && entry.reason === 'explicit') {
        pickedNodes = alive.slice(0, Math.min(2, pack.maxNodes));
      }

      for (const n of pickedNodes) {
        lines.push(`- ${clipChars(n.text, 180)}`);
      }

      if (lines.length > 1) {
        blocks.push({
          skillId: pack.id,
          name: pack.name,
          reason: entry.reason,
          preferredModel: pack.preferredModel,
          nodeCount: pickedNodes.length,
          text: lines.join('\n'),
        });
      }
    }

    return {
      activeSkills: activated.map((a) => ({
        id: a.skill.id,
        name: a.skill.name,
        reason: a.reason,
        preferredModel: a.skill.preferredModel,
      })),
      blocks,
      block: blocks.map((b) => b.text).join('\n\n'),
      modelRoute,
    };
  } catch {
    return empty;
  }
}
