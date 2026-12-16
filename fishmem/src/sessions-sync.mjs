// memorycore/src/sessions-sync.mjs —— 多源会话自动发现 + 后台增量同步 + 跨会话近期记忆
//
// 三大能力（全部零外部依赖，严守 collect / inject 会话双开关）：
//   ① 自动发现与解析：扫描本机 ~/.dsh/sessions（zstd JSONL）及任意自定义 JSONL 目录，
//      过滤掉宿主系统注入/角色卡/工具噪声，按需读取干净对话供可视化预览或抽取。
//   ② 增量同步（syncWatchedSessions）：按文件 mtime + 行号游标增量把「采集=开」的会话
//      新消息补入 raw/ 原文层；「采集=关」的会话一个字都不读、不落盘。
//   ③ 跨会话近期记忆（recallRecentCrossSession）：在 A 会话聊天时，从最近几小时内
//      其他「采集=开」的活跃会话里捞出极简摘要（≤320字），补齐跨会话短期工作记忆。

import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

import { appendRawTurn, safeSessionId } from './raw.mjs';
import { collectAllowed, normalizeSessionId, readSession } from './session-flags.mjs';
import { localIso } from './time.mjs';

/** 系统注入开头特征（与 tools/cif-from-dsh.mjs 同口径，绝不把宿主注入当对话读进来）。 */
const INJECT_HEAD = [
  /^Current runtime context/i,
  /^Time sampled while preparing turn/i,
  /^<system-reminder/i,
  /^【(角色|永久档|想起|当前任务|对话要求|开工包|说话的样子|刚聊过)】/,
  /^【当前时间】/,
  /^【表情】/,
  /^# 永久档/,
  /^(The approval policy|Agent [0-9a-f-]{8,}|Background subagent)/i,
  /^<goal_(round|complete)>/,
];

const INJECT_BODY = [
  /Current DeepSeek Harness implementation checkout/,
  /approval policy:\s*(never|on-request)/,
  /^## 零、身份与两种状态/m,
  /^## MCP 服务器/m,
];

const HOST_SOURCE_KINDS = new Set([
  'runtime-context',
  'skill-catalog',
  'time-context',
  'tool-jobs',
  'compact-checkpoint',
]);

function isInjectedText(t) {
  const s = String(t ?? '').trim();
  if (!s) return true;
  if (INJECT_HEAD.some((re) => re.test(s))) return true;
  const head = s.slice(0, 400);
  if (INJECT_BODY.some((re) => re.test(head))) return true;
  return false;
}

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => {
      if (typeof b === 'string') return b;
      if (b && b.type === 'text' && typeof b.text === 'string') return b.text;
      return '';
    })
    .filter(Boolean)
    .join('\n')
    .trim();
}

function toIsoTime(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const d = new Date(v);
    if (!Number.isNaN(d.getTime())) return localIso(d);
  }
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return localIso(new Date(t));
    return v.trim();
  }
  return localIso();
}

/** 把外部会话目录里的 `--D-Workspace-memorycore--` 清洗成可读工作区短名。 */
function prettyWorkspace(name) {
  const raw = String(name ?? '').replace(/^--|--$/g, '');
  if (!raw) return '默认工作区';
  const parts = raw.split('-').filter(Boolean);
  return parts.length <= 3 ? raw : parts.slice(-3).join('/');
}

function clipText(s, max) {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  const cs = [...t];
  return cs.length <= max ? t : `${cs.slice(0, max - 1).join('')}…`;
}

/** 默认监控目录：本机存在 `~/.dsh/sessions` 时自动纳入。 */
export function defaultWatchDirs() {
  const dirs = [];
  try {
    const dsh = join(homedir(), '.dsh', 'sessions');
    if (existsSync(dsh)) dirs.push(dsh);
  } catch { /* ignore */ }
  return dirs;
}

function syncConfigPath(root) {
  return join(root, 'studio', 'sync-config.json');
}

function syncStatePath(root) {
  return join(root, 'studio', 'sync-state.json');
}

function safeReadJson(p, fallback) {
  try {
    if (!existsSync(p)) return fallback;
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return fallback;
  }
}

function atomicWriteJson(p, obj) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  renameSync(tmp, p);
}

/**
 * 读取同步配置（监控目录、后台自动同步开关、跨会话近期记忆开关）。
 * @param {string} root
 */
/** 纯 UUID 目录/文件名通常是宿主生成的子代理临时会话，默认不静默吸入。 */
const BARE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function readSyncConfig(root) {
  const saved = safeReadJson(syncConfigPath(root), null);
  const watchDirs = Array.isArray(saved?.watchDirs)
    ? saved.watchDirs.map((d) => String(d ?? '').trim()).filter(Boolean)
    : defaultWatchDirs();
  return {
    watchDirs,
    autoSync: saved?.autoSync === true,
    includeSubagents: saved?.includeSubagents === true,
    intervalSec: Number.isInteger(saved?.intervalSec) && saved.intervalSec >= 15 ? saved.intervalSec : 120,
    crossSessionEnabled: saved?.crossSessionEnabled !== false,
    crossSessionHours: Number.isFinite(Number(saved?.crossSessionHours)) && Number(saved.crossSessionHours) > 0
      ? Number(saved.crossSessionHours)
      : 6,
    crossSessionMaxChars: Number.isInteger(saved?.crossSessionMaxChars) && saved.crossSessionMaxChars >= 80
      ? saved.crossSessionMaxChars
      : 320,
  };
}

/** 保存同步配置。 */
export function writeSyncConfig(root, patch = {}) {
  const cur = readSyncConfig(root);
  const next = {
    watchDirs: Array.isArray(patch.watchDirs)
      ? Array.from(new Set(patch.watchDirs.map((d) => String(d ?? '').trim()).filter(Boolean)))
      : cur.watchDirs,
    autoSync: typeof patch.autoSync === 'boolean' ? patch.autoSync : cur.autoSync,
    includeSubagents: typeof patch.includeSubagents === 'boolean' ? patch.includeSubagents : cur.includeSubagents,
    intervalSec: Number.isInteger(Number(patch.intervalSec)) && Number(patch.intervalSec) >= 15
      ? Number(patch.intervalSec)
      : cur.intervalSec,
    crossSessionEnabled: typeof patch.crossSessionEnabled === 'boolean'
      ? patch.crossSessionEnabled
      : cur.crossSessionEnabled,
    crossSessionHours: Number.isFinite(Number(patch.crossSessionHours)) && Number(patch.crossSessionHours) > 0
      ? Number(patch.crossSessionHours)
      : cur.crossSessionHours,
    crossSessionMaxChars: Number.isInteger(Number(patch.crossSessionMaxChars)) && Number(patch.crossSessionMaxChars) >= 80
      ? Number(patch.crossSessionMaxChars)
      : cur.crossSessionMaxChars,
  };
  atomicWriteJson(syncConfigPath(root), next);
  return next;
}

/** 读原始文件内容（自动识别 `.zstd` 与纯文本 `.jsonl`）。 */
function readRawSessionText(filePath) {
  const buf = readFileSync(filePath);
  if (filePath.endsWith('.zstd')) {
    return zstdDecompressSync(buf).toString('utf8');
  }
  return buf.toString('utf8');
}

/**
 * 解析单行会话记录 → `{ role: 'user'|'assistant', text, ts }` 或 `null`。
 * 兼容：
 *   - DSH v4 JSONL (`type: 'user/message' | 'assistant/message'`)
 *   - 通用 JSONL / Claude Code / Studio 导出 (`role: 'user'|'assistant'` 或 `type: 'user'|'assistant'`)
 */
function parseSessionLine(line, fallbackTs) {
  const s = line.trim();
  if (!s) return null;
  let o;
  try { o = JSON.parse(s); } catch { return null; }
  if (!o || typeof o !== 'object') return null;

  // DSH 格式
  if (o.type === 'user/message') {
    const sk = o.data?.source?.kind;
    if (typeof sk === 'string' && HOST_SOURCE_KINDS.has(sk)) return null;
    const text = extractText(o.data?.content ?? o.data?.text);
    if (!text || isInjectedText(text)) return null;
    return { role: 'user', text, ts: toIsoTime(o.time ?? o.ts ?? fallbackTs) };
  }
  if (o.type === 'assistant/message') {
    const text = extractText(o.data?.message?.content ?? o.data?.content ?? o.data?.text);
    if (!text || isInjectedText(text)) return null;
    return { role: 'assistant', text, ts: toIsoTime(o.time ?? o.ts ?? fallbackTs) };
  }

  // 通用 JSONL（含 Claude Code `type: 'user'|'assistant'`, `message.content` 或直出 `role/content`）
  const roleRaw = o.role || o.message?.role || (o.type === 'user' || o.type === 'assistant' ? o.type : '');
  if (roleRaw === 'user' || roleRaw === 'assistant') {
    const text = extractText(o.content ?? o.text ?? o.message?.content);
    if (!text || isInjectedText(text)) return null;
    return { role: roleRaw, text, ts: toIsoTime(o.ts ?? o.timestamp ?? o.time ?? fallbackTs) };
  }

  return null;
}

/**
 * 读取外部会话文件的全部干净对话消息。
 * @param {string} filePath
 * @param {{limit?: number}} [opts]
 * @returns {{sessionId: string, messages: Array<{role:string, text:string, ts:string}>, totalLines: number, cwd: string}}
 */
export function readExternalSessionMessages(filePath, opts = {}) {
  const resolved = resolve(String(filePath ?? ''));
  const st = statSync(resolved);
  const raw = readRawSessionText(resolved);
  const lines = raw.split('\n');
  let sid = '';
  let cwd = '';
  const messages = [];
  const fallbackTs = st.mtimeMs;

  for (const line of lines) {
    if (!line.trim()) continue;
    let head = null;
    try { head = JSON.parse(line); } catch { head = null; }
    if (head && head.type === 'session') {
      if (head.id) sid = String(head.id);
      if (head.cwd) cwd = String(head.cwd);
      continue;
    }
    if (head && !sid && typeof head.sessionId === 'string') sid = head.sessionId;
    const msg = parseSessionLine(line, fallbackTs);
    if (msg) messages.push(msg);
  }

  if (!sid) {
    const bn = basename(resolved);
    sid = bn.startsWith('session.') ? basename(dirname(resolved)) : bn.replace(/\.(jsonl\.zstd|zstd|jsonl)$/i, '');
  }

  const limit = Number(opts.limit);
  const outMsgs = Number.isInteger(limit) && limit > 0 && messages.length > limit
    ? messages.slice(-limit)
    : messages;
  return {
    sessionId: normalizeSessionId(sid) || sid,
    cwd,
    totalLines: lines.length,
    messages: outMsgs,
  };
}

/** 扫描指定目录下的所有会话候选文件（最多下钻 3 层，防止扫进无关深目录）。 */
function collectCandidateFiles(watchDirs) {
  const files = [];
  for (const rootDir of watchDirs) {
    if (!rootDir || !existsSync(rootDir)) continue;
    const stack = [{ dir: resolve(rootDir), depth: 0 }];
    while (stack.length) {
      const { dir, depth } = stack.pop();
      let ents;
      try { ents = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const e of ents) {
        const full = join(dir, e.name);
        if (e.isDirectory()) {
          if (depth < 3 && e.name !== 'node_modules' && !e.name.startsWith('.git')) {
            stack.push({ dir: full, depth: depth + 1 });
          }
        } else if (e.name.endsWith('.jsonl.zstd') || e.name.endsWith('.jsonl')) {
          try {
            const st = statSync(full);
            if (st.size < 16) continue;
            files.push({
              filePath: full,
              watchRoot: resolve(rootDir),
              mtimeMs: st.mtimeMs,
              size: st.size,
              source: e.name.endsWith('.zstd') ? 'dsh' : 'jsonl',
            });
          } catch { /* ignore */ }
        }
      }
    }
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files;
}

/** 进程内元数据缓存：`filePath -> { mtimeMs, meta }`，避免频繁重复解压大文件。 */
const metaCache = new Map();

function inspectCandidate(c) {
  const cached = metaCache.get(c.filePath);
  if (cached && cached.mtimeMs === c.mtimeMs) return cached.meta;

  const bn = basename(c.filePath);
  const parentName = basename(dirname(c.filePath));
  const grandName = basename(dirname(dirname(c.filePath)));
  const fallbackSid = bn.startsWith('session.')
    ? parentName
    : bn.replace(/\.(jsonl\.zstd|zstd|jsonl)$/i, '');
  const workspace = bn.startsWith('session.') ? prettyWorkspace(grandName) : prettyWorkspace(parentName);

  let sessionId = fallbackSid;
  let title = '';
  let preview = '';
  let messageCount = 0;
  let cwd = '';

  try {
    const parsed = readExternalSessionMessages(c.filePath);
    sessionId = parsed.sessionId || fallbackSid;
    cwd = parsed.cwd || '';
    messageCount = parsed.messages.length;
    const firstUser = parsed.messages.find((m) => m.role === 'user');
    const lastMsg = parsed.messages[parsed.messages.length - 1];
    title = firstUser ? clipText(firstUser.text, 28) : (lastMsg ? clipText(lastMsg.text, 28) : sessionId);
    preview = lastMsg ? clipText(lastMsg.text, 44) : '';
  } catch {
    title = fallbackSid;
  }

  const meta = {
    sessionId,
    source: c.source,
    workspace,
    cwd,
    filePath: c.filePath,
    size: c.size,
    mtimeMs: c.mtimeMs,
    updatedAt: localIso(new Date(c.mtimeMs)),
    title,
    preview,
    messageCount,
  };
  metaCache.set(c.filePath, { mtimeMs: c.mtimeMs, meta });
  return meta;
}

/**
 * 自动发现本机监控目录中的外部会话（默认取最近 40 个活跃会话，按时间倒序）。
 *
 * @param {string} root memorycore 库根（用于合并 session-flags 开关状态）
 * @param {{watchDirs?: string[], limit?: number}} [opts]
 */
export function discoverExternalSessions(root, opts = {}) {
  const cfg = readSyncConfig(root);
  const dirs = Array.isArray(opts.watchDirs) ? opts.watchDirs : cfg.watchDirs;
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : 40;
  const includeSubagents = typeof opts.includeSubagents === 'boolean' ? opts.includeSubagents : cfg.includeSubagents;
  const candidates = collectCandidateFiles(dirs);

  const out = [];
  const seenSid = new Set();
  for (const c of candidates) {
    if (out.length >= limit) break;
    const meta = inspectCandidate(c);
    if (!meta.sessionId || seenSid.has(meta.sessionId)) continue;
    if (!includeSubagents && c.source === 'dsh' && BARE_UUID_RE.test(meta.sessionId)) continue;
    // 跳过非对话型 .jsonl 配置文件（如 outfits.jsonl、persona-probes.jsonl 等 0 条对话的文件）
    if (c.source === 'jsonl' && meta.messageCount === 0) continue;
    seenSid.add(meta.sessionId);
    const flags = readSession(root, meta.sessionId);
    out.push({
      ...meta,
      collect: flags.collect,
      inject: flags.inject,
      flagsKnown: flags.known,
    });
  }
  return out;
}

/**
 * 兜底：从 `<root>/raw/YYYYMM/` 中按 sessionId 读取已落盘的原文对话。
 * 当外部目录未配置或源文件已归档时，Studio 依然能查看该会话的具体对话内容。
 *
 * @param {string} root
 * @param {string} sessionId
 * @param {{limit?: number}} [opts]
 * @returns {{sessionId: string, messages: Array<{role:string, text:string, ts:string}>, files: string[]}}
 */
export function readRawSessionMessages(root, sessionId, opts = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { sessionId: '', messages: [], files: [] };
  const rawRoot = join(root, 'raw');
  if (!existsSync(rawRoot)) return { sessionId: sid, messages: [], files: [] };

  const safeName = `${safeSessionId(sid)}.jsonl`;
  const months = readdirSync(rawRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const messages = [];
  const files = [];
  for (const m of months) {
    const fp = join(rawRoot, m, safeName);
    if (!existsSync(fp)) continue;
    files.push(fp);
    try {
      const lines = readFileSync(fp, 'utf8').split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;
        let j;
        try { j = JSON.parse(line); } catch { continue; }
        if (normalizeSessionId(j.sessionId) !== sid) continue;
        if (j.role !== 'user' && j.role !== 'assistant') continue;
        const text = String(j.text ?? '').trim();
        if (!text) continue;
        messages.push({ role: j.role, text, ts: String(j.ts ?? '') });
      }
    } catch { /* ignore */ }
  }
  const limit = Number(opts.limit);
  const out = Number.isInteger(limit) && limit > 0 && messages.length > limit
    ? messages.slice(-limit)
    : messages;
  return { sessionId: sid, messages: out, files };
}

/**
 * 增量同步监控目录中的外部会话 → 写入 `<root>/raw/` 原文层。
 * 严格遵循 `collectAllowed(root, sid)`：采集关闭的会话不读取、不落盘！
 *
 * @param {string} root
 * @param {{watchDirs?: string[], maxSessions?: number}} [opts]
 */
export function syncWatchedSessions(root, opts = {}) {
  const t0 = Date.now();
  const cfg = readSyncConfig(root);
  const dirs = Array.isArray(opts.watchDirs) ? opts.watchDirs : cfg.watchDirs;
  const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : 40;
  const state = safeReadJson(syncStatePath(root), { files: {}, lastSyncAt: '' });
  if (!state.files || typeof state.files !== 'object') state.files = {};

  const candidates = collectCandidateFiles(dirs).slice(0, maxSessions);
  const summary = {
    at: localIso(),
    watchDirs: dirs,
    scanned: candidates.length,
    unchanged: 0,
    skippedCollectOff: 0,
    syncedSessions: 0,
    appendedTurns: 0,
    errors: 0,
    durMs: 0,
  };

  for (const c of candidates) {
    const prev = state.files[c.filePath];
    if (prev && prev.mtimeMs === c.mtimeMs && prev.size === c.size) {
      summary.unchanged += 1;
      continue;
    }

    try {
      // 先快速拿到 sessionId（优先从路径/缓存拿，若采集关闭则根本不落盘）
      const bn = basename(c.filePath);
      const roughSid = bn.startsWith('session.')
        ? basename(dirname(c.filePath))
        : bn.replace(/\.(jsonl\.zstd|zstd|jsonl)$/i, '');

      if (roughSid && !collectAllowed(root, roughSid)) {
        summary.skippedCollectOff += 1;
        continue;
      }

      const raw = readRawSessionText(c.filePath);
      const lines = raw.split('\n');
      let sid = roughSid;
      for (const l of lines.slice(0, 8)) {
        try {
          const j = JSON.parse(l);
          if (j?.type === 'session' && j.id) { sid = String(j.id); break; }
          if (typeof j?.sessionId === 'string' && j.sessionId) { sid = j.sessionId; break; }
        } catch { /* ignore */ }
      }
      sid = normalizeSessionId(sid) || roughSid;
      if (sid && !collectAllowed(root, sid)) {
        summary.skippedCollectOff += 1;
        continue;
      }

      const startLine = prev && Number.isInteger(prev.lineCount) && prev.lineCount <= lines.length
        ? prev.lineCount
        : 0;
      let added = 0;
      for (let i = startLine; i < lines.length; i++) {
        const msg = parseSessionLine(lines[i], c.mtimeMs);
        if (!msg) continue;
        const r = appendRawTurn(root, {
          sessionId: sid,
          role: msg.role,
          text: msg.text,
          ts: msg.ts,
          source: `sync:${c.source}`,
        });
        if (r?.ok) added += 1;
      }

      state.files[c.filePath] = {
        sessionId: sid,
        mtimeMs: c.mtimeMs,
        size: c.size,
        lineCount: lines.length,
        lastSyncAt: summary.at,
      };
      if (added > 0) {
        summary.syncedSessions += 1;
        summary.appendedTurns += added;
      }
    } catch {
      summary.errors += 1;
    }
  }

  state.lastSyncAt = summary.at;
  state.lastSummary = summary;
  try { atomicWriteJson(syncStatePath(root), state); } catch { /* ignore */ }
  summary.durMs = Date.now() - t0;
  return summary;
}

/**
 * 跨会话近期记忆联动：从最近 N 小时内**其他开启了「采集」的会话**捞出极简摘要块。
 *
 * 纪律：
 *   ① 排除 currentSessionId（避免重复喂本会话自己的上下文）
 *   ② 严格校验 `collectAllowed(root, sid)`（关采集的会话绝不跨会话泄露）
 *   ③ 严格字数预算（默认 ≤ 320 字），短平快不挤占长期记忆配额
 *
 * @param {string} root
 * @param {{currentSessionId?: string, windowHours?: number, maxChars?: number, maxSessions?: number, nowMs?: number}} [opts]
 * @returns {{block: string, sessions: Array<{sessionId: string, text: string, ts: string}>, chars: number}}
 */
export function recallRecentCrossSession(root, opts = {}) {
  const cfg = readSyncConfig(root);
  if (opts.enabled === false || (opts.enabled !== true && !cfg.crossSessionEnabled)) {
    return { block: '', sessions: [], chars: 0 };
  }

  const curSid = normalizeSessionId(opts.currentSessionId);
  const hours = Number.isFinite(Number(opts.windowHours)) ? Number(opts.windowHours) : cfg.crossSessionHours;
  const maxChars = Number.isInteger(opts.maxChars) && opts.maxChars > 0 ? opts.maxChars : cfg.crossSessionMaxChars;
  const maxSessions = Number.isInteger(opts.maxSessions) && opts.maxSessions > 0 ? opts.maxSessions : 3;
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const cutoffMs = nowMs - hours * 3600_000;

  /** sid -> { sessionId, tsMs, ts, userText, asstText } */
  const bucket = new Map();

  // 来源 1：<root>/raw/YYYYMM/*.jsonl（含 DSH 插件、Studio、后台同步落盘的原文）
  const rawRoot = join(root, 'raw');
  if (existsSync(rawRoot)) {
    const months = readdirSync(rawRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort()
      .slice(-2); // 只需最近 2 个月目录
    for (const m of months) {
      const mDir = join(rawRoot, m);
      let ents;
      try { ents = readdirSync(mDir); } catch { continue; }
      for (const name of ents) {
        if (!name.endsWith('.jsonl')) continue;
        const fp = join(mDir, name);
        let st;
        try { st = statSync(fp); } catch { continue; }
        if (st.mtimeMs < cutoffMs) continue;
        try {
          const lines = readFileSync(fp, 'utf8').trim().split('\n').filter(Boolean).slice(-12);
          for (const line of lines) {
            let j;
            try { j = JSON.parse(line); } catch { continue; }
            const sid = normalizeSessionId(j.sessionId);
            if (!sid || sid === curSid) continue;
            if (!collectAllowed(root, sid)) continue;
            const tsMs = Date.parse(j.ts) || st.mtimeMs;
            if (tsMs < cutoffMs) continue;
            const txt = String(j.text ?? '').trim();
            if (!txt || isInjectedText(txt)) continue;
            const rec = bucket.get(sid) || { sessionId: sid, tsMs: 0, ts: '', userText: '', asstText: '' };
            if (tsMs >= rec.tsMs) {
              rec.tsMs = tsMs;
              rec.ts = j.ts || localIso(new Date(tsMs));
            }
            if (j.role === 'user') rec.userText = txt;
            else if (j.role === 'assistant') rec.asstText = txt;
            bucket.set(sid, rec);
          }
        } catch { /* ignore */ }
      }
    }
  }

  // 来源 2：<root>/studio/sessions/*.json（兜底：即使刚聊完还没落 raw 的 Studio 会话）
  const stDir = join(root, 'studio', 'sessions');
  if (existsSync(stDir)) {
    let ents;
    try { ents = readdirSync(stDir); } catch { ents = []; }
    for (const name of ents) {
      if (!name.endsWith('.json')) continue;
      const fp = join(stDir, name);
      let st;
      try { st = statSync(fp); } catch { continue; }
      if (st.mtimeMs < cutoffMs) continue;
      const sess = safeReadJson(fp, null);
      if (!sess || !sess.id || sess.id === curSid) continue;
      if (!collectAllowed(root, sess.id)) continue;
      const msgs = Array.isArray(sess.messages) ? sess.messages : [];
      if (!msgs.length) continue;
      const lastUser = [...msgs].reverse().find((m) => m.role === 'user' && String(m.content || '').trim());
      const lastAsst = [...msgs].reverse().find((m) => m.role === 'assistant' && String(m.content || '').trim());
      if (!lastUser && !lastAsst) continue;
      const tsMs = Date.parse(sess.updatedAt) || st.mtimeMs;
      if (tsMs < cutoffMs) continue;
      const prev = bucket.get(sess.id);
      if (!prev || tsMs > prev.tsMs) {
        bucket.set(sess.id, {
          sessionId: sess.id,
          tsMs,
          ts: sess.updatedAt || localIso(new Date(tsMs)),
          userText: lastUser ? String(lastUser.content) : '',
          asstText: lastAsst ? String(lastAsst.content) : '',
        });
      }
    }
  }

  const ranked = [...bucket.values()]
    .filter((r) => r.userText || r.asstText)
    .sort((a, b) => b.tsMs - a.tsMs)
    .slice(0, maxSessions);

  if (!ranked.length) return { block: '', sessions: [], chars: 0 };

  const header = '【刚聊过·跨会话】';
  const lines = [header];
  const kept = [];
  let used = [...header].length;

  for (const r of ranked) {
    const hhmm = typeof r.ts === 'string' && r.ts.length >= 16 ? r.ts.slice(11, 16) : '';
    const u = r.userText ? `问「${clipText(r.userText, 42)}」` : '';
    const a = r.asstText ? `答「${clipText(r.asstText, 46)}」` : '';
    const body = [u, a].filter(Boolean).join(' → ');
    const line = `- ${hhmm ? `[${hhmm}] ` : ''}${body}`;
    const addLen = [...line].length + 1;
    if (used + addLen > maxChars && kept.length > 0) break;
    lines.push(line);
    used += addLen;
    kept.push({ sessionId: r.sessionId, text: body, ts: r.ts });
  }

  if (!kept.length) return { block: '', sessions: [], chars: 0 };
  const block = lines.join('\n');
  return { block, sessions: kept, chars: [...block].length };
}
