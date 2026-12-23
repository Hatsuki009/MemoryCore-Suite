// memorycore/src/import-card.mjs —— 超长角色卡一键无损拆三层导入器
//
// 为什么要有这一层：
//   动辄 5,000~20,000+ 字的超长角色卡直接塞进永久档会被 PINNED_MAX_CHARS(1000) 截断，
//   而整卡硬塞进每轮 system 又既烧 Token 又容易让模型注意力漂移。
//   本模块把任意长度的角色卡（Markdown / 纯文本 / JSON / SillyTavern 卡片）自动拆进三层：
//     ① 永久档（≤900 字）：身份、核心性格、说话铁律与底线，每轮常驻
//     ② 言行示范（exemplars.jsonl）：从卡里的典型对白提取，闲聊轮按话头召回 Top-3
//     ③ 原子细则（nodes.jsonl，带 persona:<id> 标签）：背景/偏好/场景/规则拆条入库，聊到才召回
//
// 两种模式：
//   - 本地零费用启发式拆卡（缺省，无需模型、无需联网，毫秒级完成）
//   - LLM 精拆模式（传 upstream + model 时，调用用户自己的模型生成更精炼的三层结构，失败自动回退本地拆卡）

import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { appendExemplar, exemplarFileOf } from './exemplars.mjs';
import { auditPersonaCoverage, enforceCriticalAnchors, extractCriticalAnchors } from './persona-audit.mjs';
import { buildPersonaManifest, diffPersonaVersions, writePersonaManifest } from './persona-v2.mjs';
import { DEFAULT_PERSONA_ID, normalizePersonaId, personaTagOf, readPersona, savePersona } from './personas.mjs';
import { resolveUpstreamChatUrl } from './proxy.mjs';
import { loadLibrary, markDead, writeNode } from './store.mjs';

const DEFAULT_PINNED_BUDGET = 900;
const DEFAULT_CHUNK_CHARS = 240;
const MAX_EXEMPLARS = 40;
const MAX_NODES = 80;

const HEADING_RE = /^(?:#{1,4}\s+.+|[〇零一二三四五六七八九十百]+[、.．]\s*.+|\d+[、.．]\s*\S.*)$/;
const PINNED_SECTION_RE = /总纲|人设|性格|你是谁|身份|定位|说话|铁律|原则|底线|红线|禁|黑名单|core|identity|personality|rules/i;
const LIFE_SECTION_RE = /喜好|爱好|日常|作息|四季|饮食|游戏|背景|经历|故事|生活|习惯|偏好|hobby|life|story|background/i;

function clipChars(str, max) {
  const arr = [...String(str ?? '')];
  return arr.length <= max ? arr.join('') : arr.slice(0, max).join('');
}

/**
 * 读取角色卡文本：兼容纯文本 / Markdown、{"prompt":"..."} JSON、以及 SillyTavern V2/V3 JSON。
 * @param {string} raw
 * @returns {{text: string, guessedName: string}}
 */
function extractCardText(raw) {
  const src = String(raw ?? '').trim();
  if (!src) return { text: '', guessedName: '' };
  if (src.startsWith('{') && src.endsWith('}')) {
    try {
      const obj = JSON.parse(src);
      const data = obj?.data && typeof obj.data === 'object' ? obj.data : obj;
      const guessedName = String(data?.name || obj?.name || '').trim();
      if (typeof data?.prompt === 'string' && data.prompt.trim()) {
        return { text: data.prompt.trim(), guessedName };
      }
      const parts = [];
      for (const [label, key] of [
        ['角色设定', 'description'],
        ['性格', 'personality'],
        ['场景', 'scenario'],
        ['系统提示', 'system_prompt'],
        ['对话示范', 'mes_example'],
      ]) {
        if (typeof data?.[key] === 'string' && data[key].trim()) {
          parts.push(`## ${label}\n${data[key].trim()}`);
        }
      }
      if (parts.length) return { text: parts.join('\n\n'), guessedName };
    } catch {
      /* 当普通纯文本处理 */
    }
  }
  return { text: src, guessedName: '' };
}

/**
 * 把角色卡按标题切分为章节数组。
 * @param {string} cardText
 * @returns {Array<{title: string, body: string}>}
 */
function parseCardSections(cardText) {
  const lines = String(cardText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const sections = [];
  let curTitle = '核心设定';
  let curBuf = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line && HEADING_RE.test(line) && [...line].length <= 45) {
      const body = curBuf.join('\n').trim();
      if (body) sections.push({ title: curTitle, body });
      curTitle = line.replace(/^#+\s*/, '').replace(/^[〇零一二三四五六七八九十百\d]+[、.．]\s*/, '').trim() || line;
      curBuf = [];
    } else {
      curBuf.push(rawLine);
    }
  }
  const tail = curBuf.join('\n').trim();
  if (tail) sections.push({ title: curTitle, body: tail });
  return sections;
}

/** 从文本里抽取「对方/用户 → 回复/你可以」形式的示范对白。 */
function extractExemplarsFromText(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n').map((l) => l.trim()).filter(Boolean);
  const out = [];
  const seen = new Set();

  const USER_RE = /^(?:他|用户|对方|User|Human|Q)[：:]\s*(.+)$/i;
  const REPLY_RE = /^(?:你可以|她|助手|回复|答|Assistant|Bot|A)[：:]\s*(.+)$/i;

  for (let i = 0; i < lines.length - 1; i += 1) {
    const um = USER_RE.exec(lines[i]);
    if (!um) continue;
    const rm = REPLY_RE.exec(lines[i + 1]);
    if (!rm) continue;
    const user = um[1].trim();
    const reply = rm[1].trim();
    if (!user || !reply) continue;
    const key = `${user}::${reply}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      scene: clipChars(user, 20),
      user: clipChars(user, 100),
      reply: clipChars(reply, 180),
      tags: extractSimpleTags(`${user} ${reply}`),
    });
    if (out.length >= MAX_EXEMPLARS) break;
  }
  return out;
}

/** 从标题和正文提炼轻量检索标签（中文词段 + 英文词）。 */
function extractSimpleTags(text, title = '') {
  const tags = [];
  const push = (t) => {
    const clean = String(t ?? '').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
    if (!clean || [...clean].length < 2 || [...clean].length > 16) return;
    if (!tags.includes(clean)) tags.push(clean);
  };
  for (const part of String(title).split(/[：:（）()、/+\s·—-]+/)) push(part);
  const ascii = String(text).match(/[A-Za-z][A-Za-z0-9_-]{2,15}/g) || [];
  for (const w of ascii.slice(0, 4)) push(w);
  return tags.slice(0, 8);
}

/** 把单个长章节按段落或句子切成多条 ≤ chunkChars 的原子文本块。 */
function chunkSection(title, body, chunkChars = DEFAULT_CHUNK_CHARS) {
  const paras = body
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter((p) => [...p].length >= 12);

  const chunks = [];
  let acc = '';
  const flush = () => {
    if (!acc.trim()) return;
    chunks.push(`【${title}】${acc.trim()}`);
    acc = '';
  };

  for (const p of paras) {
    if ([...p].length > chunkChars) {
      flush();
      const sents = p.split(/(?<=[。！？!?；;])/).filter(Boolean);
      for (const s of sents) {
        if ([...(acc + s)].length > chunkChars && acc) flush();
        acc += s;
      }
      flush();
      continue;
    }
    if ([...(acc ? `${acc} ${p}` : p)].length > chunkChars && acc) flush();
    acc = acc ? `${acc} ${p}` : p;
  }
  flush();
  return chunks;
}

/**
 * 纯本地零费用启发式拆卡（无需模型）：把超长卡拆成永久档 + 示范 + 原子记忆条目。
 * @param {string} cardText
 * @param {{pinnedMaxChars?: number, chunkChars?: number}} [opts]
 */
function splitCardHeuristic(cardText, opts = {}) {
  const pinnedMax = Math.min(950, Math.max(200, Number(opts.pinnedMaxChars) || DEFAULT_PINNED_BUDGET));
  const chunkChars = Math.min(320, Math.max(120, Number(opts.chunkChars) || DEFAULT_CHUNK_CHARS));

  const sections = parseCardSections(cardText);
  const exemplars = extractExemplarsFromText(cardText);

  // 第 1 层：优先从核心性格/身份/说话铁律章节抽取浓缩永久档
  const pinnedParts = [];
  const coreSections = sections.filter((s) => PINNED_SECTION_RE.test(s.title));
  const srcForPinned = coreSections.length ? coreSections : sections.slice(0, 3);
  let budgetLeft = pinnedMax;

  for (const sec of srcForPinned) {
    if (budgetLeft <= 40) break;
    const flat = sec.body.replace(/\s+/g, ' ').trim();
    const sliceLen = Math.min(budgetLeft, Math.max(140, Math.floor(pinnedMax / Math.min(srcForPinned.length, 4))));
    const piece = `【${sec.title}】${clipChars(flat, sliceLen)}`;
    pinnedParts.push(piece);
    budgetLeft -= [...piece].length + 1;
  }
  const pinnedText = clipChars(pinnedParts.join('\n'), pinnedMax).trim();

  // 第 3 层：按章节切分原子细则（跳过纯示范章节以免与 exemplars 重复）
  const nodes = [];
  for (const sec of sections) {
    if (/示例|示范|范例|example/i.test(sec.title) && exemplars.length >= 3) continue;
    const kind = LIFE_SECTION_RE.test(sec.title) ? 'life' : 'style';
    const pieces = chunkSection(sec.title, sec.body, chunkChars);
    for (const piece of pieces) {
      nodes.push({
        kind,
        text: clipChars(piece, 300),
        tags: extractSimpleTags(piece, sec.title),
      });
      if (nodes.length >= MAX_NODES) break;
    }
    if (nodes.length >= MAX_NODES) break;
  }

  return {
    method: 'heuristic',
    pinnedText,
    exemplars,
    nodes,
  };
}

/** 构造调用外部 LLM 精拆角色卡的结构化 Prompt。 */
export function buildCardSplitPrompt(cardText, opts = {}) {
  const pinnedMax = Math.min(950, Math.max(300, Number(opts.pinnedMaxChars) || DEFAULT_PINNED_BUDGET));
  return [
    '请把下面这份长角色卡无损拆解为三层记忆结构，输出单个合法 JSON（不要 markdown 代码块、不要多余说明）：',
    `1. pinnedText：不超过 ${pinnedMax} 字的永久核心骨血（身份、核心性格、说话节奏与不可违背红线）；`,
    '2. exemplars：8~28 组高频典型对白数组，每项 {"scene":"场景","user":"对方话","reply":"角色回复","tags":["关键词"]}；',
    '3. nodes：15~50 条独立原子细则数组，每项 {"kind":"style或life","text":"单条100~260字完整规则或偏好","tags":["主题词"]}。',
    '',
    '原始角色卡：',
    clipChars(cardText, 28000),
  ].join('\n');
}

/** 容错解析 LLM 返回的三层拆卡 JSON；结构不合法返回 null。 */
function parseLlmSplitResult(raw, pinnedMaxChars = DEFAULT_PINNED_BUDGET) {
  const m = String(raw ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const o = JSON.parse(m[0]);
    const pinnedText = clipChars(String(o?.pinnedText ?? '').trim(), Math.min(950, pinnedMaxChars));
    if (!pinnedText) return null;
    const exemplars = Array.isArray(o?.exemplars)
      ? o.exemplars
          .filter((e) => e && typeof e.user === 'string' && typeof e.reply === 'string' && e.user.trim() && e.reply.trim())
          .slice(0, MAX_EXEMPLARS)
          .map((e) => ({
            scene: clipChars(String(e.scene || e.user).trim(), 30),
            user: clipChars(e.user.trim(), 120),
            reply: clipChars(e.reply.trim(), 200),
            tags: Array.isArray(e.tags) ? e.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [],
          }))
      : [];
    const nodes = Array.isArray(o?.nodes)
      ? o.nodes
          .filter((n) => n && typeof n.text === 'string' && n.text.trim())
          .slice(0, MAX_NODES)
          .map((n) => ({
            kind: n.kind === 'life' ? 'life' : 'style',
            text: clipChars(n.text.trim(), 300),
            tags: Array.isArray(n.tags) ? n.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 8) : [],
          }))
      : [];
    return { method: 'llm', pinnedText, exemplars, nodes };
  } catch {
    return null;
  }
}

/**
 * 将角色卡文件导入指定角色（默认 shareFacts: false 完全独立隔离，绝不动 default 角色）。
 *
 * @param {string} root 记忆库根目录
 * @param {object} opts
 * @param {string} [opts.filePath]    角色卡文件路径
 * @param {string} [opts.cardText]    直接传角色卡正文（与 filePath 二选一）
 * @param {string} opts.personaId     目标角色 id（禁止为 default 以防误覆盖主永久档）
 * @param {string} [opts.name]        角色展示名
 * @param {boolean} [opts.shareFacts] 是否共享客观事实（缺省 false = 完全独立隔离）
 * @param {string} [opts.voicePreset] 活人感预设（缺省 chat-short）
 * @param {number} [opts.pinnedMaxChars] 永久档字数上限（≤950）
 * @param {string} [opts.upstream]    可选：上游 OpenAI 兼容基址，启用 LLM 精拆
 * @param {string} [opts.model]       可选：精拆模型名
 * @param {string} [opts.apiKey]      可选：上游 API Key（仅本次请求内存使用，零落盘）
 * @param {Function} [opts.fetchFn]   测试注入用 fetch
 * @param {boolean} [opts.dryRun]     true 时只返回拆卡预览，不写磁盘
 */
export async function importCardToPersona(root, opts = {}) {
  const pid = normalizePersonaId(opts.personaId);
  if (!pid) return { ok: false, error: '非法 personaId（只允许小写字母、数字、连字符和下划线）' };
  if (pid === DEFAULT_PERSONA_ID) {
    return { ok: false, error: '为防覆盖主库 00-永久.md，import-card 不允许直接写入 default，请指定新角色 id' };
  }

  let raw = typeof opts.cardText === 'string' ? opts.cardText : '';
  if (!raw && opts.filePath) {
    if (!existsSync(opts.filePath)) return { ok: false, error: `找不到角色卡文件：${opts.filePath}` };
    raw = readFileSync(opts.filePath, 'utf8');
  }
  const { text: cardText, guessedName } = extractCardText(raw);
  if (!cardText) return { ok: false, error: '角色卡内容为空' };

  const pinnedMax = Math.min(950, Math.max(200, Number(opts.pinnedMaxChars) || DEFAULT_PINNED_BUDGET));
  let split = null;

  if (opts.upstream && opts.model) {
    const chatUrl = resolveUpstreamChatUrl(opts.upstream);
    const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : globalThis.fetch;
    try {
      const headers = { 'content-type': 'application/json' };
      if (opts.apiKey) headers.authorization = `Bearer ${opts.apiKey}`;
      const res = await fetchFn(chatUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: String(opts.model),
          temperature: 0.2,
          stream: false,
          max_tokens: 4096,
          messages: [{ role: 'user', content: buildCardSplitPrompt(cardText, { pinnedMaxChars: pinnedMax }) }],
        }),
      });
      if (res && res.ok) {
        const json = await res.json();
        const content = json?.choices?.[0]?.message?.content || '';
        split = parseLlmSplitResult(content, pinnedMax);
      }
    } catch {
      /* 上游失败自动回退本地启发式拆卡 */
    }
  }

  if (!split) split = splitCardHeuristic(cardText, { pinnedMaxChars: pinnedMax });

  // Persona System 2.0 (P0): Critical Anchor 自动识别与保护 + 原文覆盖率审计
  const criticalAnchors = extractCriticalAnchors(cardText);
  const enforced = enforceCriticalAnchors(split.pinnedText, criticalAnchors);
  split = { ...split, pinnedText: enforced.pinnedText };
  const audit = auditPersonaCoverage(cardText, split, criticalAnchors);

  const mode = ['create', 'overwrite', 'merge'].includes(String(opts.mode || '').toLowerCase())
    ? String(opts.mode).toLowerCase()
    : 'create';
  const existing = readPersona(root, pid);
  if ((mode === 'overwrite' || mode === 'merge') && !existing) {
    return { ok: false, error: `目标角色「${pid}」不存在，无法执行${mode === 'merge' ? '合并' : '覆盖'}` };
  }

  const name = String(opts.name || (mode === 'merge' ? existing?.name : '') || guessedName || pid).trim() || pid;
  const shareFacts = opts.shareFacts === true || (mode === 'merge' && existing?.shareFacts === true && opts.shareFacts !== false);

  // Persona System 2.0 (P1): 若已有旧版原始角色卡，自动计算版本 Diff
  const prevRawPath = join(root, 'personas', pid, 'source-card.raw.md');
  const diff = existsSync(prevRawPath)
    ? diffPersonaVersions(readFileSync(prevRawPath, 'utf8'), cardText)
    : null;

  const manifest = buildPersonaManifest({
    personaId: pid,
    name,
    pinnedText: split.pinnedText,
    exemplarCount: split.exemplars.length,
    nodeCount: split.nodes.length,
    rawCardText: cardText,
    criticalAnchors,
    audit,
  });

  const result = {
    ok: true,
    dryRun: Boolean(opts.dryRun),
    mode,
    personaId: pid,
    name,
    shareFacts,
    method: split.method,
    sourceChars: [...cardText].length,
    pinnedChars: [...split.pinnedText].length,
    exemplarCount: split.exemplars.length,
    nodeCount: split.nodes.length,
    pinnedPreview: clipChars(split.pinnedText, 180),
    criticalAnchorsCount: criticalAnchors.length,
    injectedAnchorsCount: enforced.injectedAnchors.length,
    audit,
    diff,
    manifest,
  };

  if (opts.dryRun) return result;

  const finalPinnedText = mode === 'merge' && existing?.pinnedText
    ? clipChars(`${String(existing.pinnedText).trim()}\n\n${split.pinnedText}`.trim(), Math.min(2200, pinnedMax * 2 + 400))
    : split.pinnedText;

  const saved = savePersona(root, {
    id: pid,
    name,
    shareFacts,
    voicePreset: opts.voicePreset || existing?.voicePreset || 'chat-short',
    ...(opts.distillMode || existing?.distillMode ? { distillMode: opts.distillMode || existing?.distillMode } : {}),
    ...(opts.userTitle || existing?.userTitle ? { userTitle: opts.userTitle || existing?.userTitle } : {}),
    ...(opts.assistantTitle || existing?.assistantTitle ? { assistantTitle: opts.assistantTitle || existing?.assistantTitle } : {}),
    pinnedText: finalPinnedText,
  });
  if (!saved.ok) return { ok: false, error: `保存角色失败：${saved.error}` };

  // P0 原文完整保留（source-card.raw.md）与可审计报告落盘（audit.json）
  try {
    const pDir = join(root, 'personas', pid);
    mkdirSync(pDir, { recursive: true });
    const rawFile = join(pDir, 'source-card.raw.md');
    if (mode === 'merge' && existsSync(rawFile)) {
      appendFileSync(rawFile, `\n\n<!-- merged at ${new Date().toISOString()} -->\n\n${cardText}\n`, 'utf8');
    } else {
      writeFileSync(rawFile, `${cardText}\n`, 'utf8');
    }
    writeFileSync(join(pDir, 'audit.json'), JSON.stringify({ personaId: pid, name, mode, criticalAnchors, audit, diff }, null, 2) + '\n', 'utf8');
    writePersonaManifest(root, pid, manifest);
  } catch { /* 不阻塞主流程 */ }

  // overwrite/create 重写示范文件；merge 保留原有示范并追加
  const exPath = exemplarFileOf(root, pid);
  if (mode !== 'merge' && existsSync(exPath)) rmSync(exPath, { force: true });
  let exemplarsWritten = 0;
  for (const e of split.exemplars) {
    const r = appendExemplar(root, e, { personaId: pid });
    if (r.ok) exemplarsWritten += 1;
  }

  // overwrite 时将旧的 import-card:<pid> 节点通过只追加墓碑归档，避免旧拆卡残留
  if (mode === 'overwrite') {
    const lib = loadLibrary(root);
    const oldSource = `import-card:${pid}`;
    for (const it of lib.live || []) {
      if (it.source === oldSource) markDead(root, it.id, { reason: 'import-card:overwrite' });
    }
  }

  const ptag = personaTagOf(pid);
  let nodesWritten = 0;
  for (const n of split.nodes) {
    const tags = Array.isArray(n.tags) ? [...n.tags] : [];
    if (!tags.includes(ptag)) tags.unshift(ptag);
    const r = writeNode(root, {
      text: n.text,
      kind: n.kind,
      tags,
      source: `import-card:${pid}`,
      ...(mode === 'merge' ? {} : { force: true }),
    });
    if (r.ok) nodesWritten += 1;
  }

  return {
    ...result,
    exemplarsWritten,
    nodesWritten,
  };
}
