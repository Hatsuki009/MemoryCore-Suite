// @ts-check

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const STATE_VERSION = 1;
const MAX_MESSAGES = 300;
const MAX_ARTIFACTS = 100;
const DEFAULT_TITLE = '新会话';

/**
 * @typedef {object} SessionMessage
 * @property {string} id
 * @property {'user' | 'assistant'} role
 * @property {string} at
 * @property {string} text
 * @property {string} [thought]
 * @property {string} [content]
 * @property {string[]} attachments
 * @property {string[]} artifacts
 * @property {string} [taskId]
 * @property {string} [planSummary]
 * @property {string} [handId]
 * @property {string} [routeReason]
 * @property {string} [error]
 * @property {number} [latencyMs]
 * @property {boolean} [degraded]
 *
 * @typedef {object} SessionRecord
 * @property {string} id
 * @property {string} title
 * @property {string} cwd
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {SessionMessage[]} messages
 *
 * @typedef {object} SessionSummary
 * @property {string} id
 * @property {string} title
 * @property {string} cwd
 * @property {string} createdAt
 * @property {string} updatedAt
 * @property {number} messageCount
 * @property {string} preview
 * @property {string[]} artifactNames
 */

function nowIso() {
  return new Date().toISOString();
}

function createId() {
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * @param {unknown} value
 * @param {string} [fallback]
 */
function asString(value, fallback = '') {
  return typeof value === 'string' ? value : fallback;
}

/**
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string[]}
 */
function asStringList(value, limit = MAX_ARTIFACTS) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const result = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

/**
 * @param {string} text
 */
function deriveTitle(text) {
  const compact = text.replace(/\s+/g, ' ').trim();
  return compact ? compact.slice(0, 24) : DEFAULT_TITLE;
}

/**
 * @param {unknown} input
 * @returns {SessionMessage | null}
 */
function normalizeMessage(input) {
  if (!input || typeof input !== 'object') return null;
  const row = /** @type {Record<string, any>} */ (input);
  const role = row.role === 'assistant' ? 'assistant' : 'user';
  const text = asString(row.text);
  const thought = asString(row.thought).trim();
  const content = asString(row.content).trim();
  if (!text && !thought && !content && !row.error) return null;
  /** @type {SessionMessage} */
  const message = {
    id: asString(row.id) || `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role,
    at: asString(row.at) || nowIso(),
    text,
    attachments: asStringList(row.attachments),
    artifacts: asStringList(row.artifacts),
  };
  if (thought) message.thought = thought;
  if (content) message.content = content;
  if (typeof row.taskId === 'string' && row.taskId) message.taskId = row.taskId;
  if (typeof row.planSummary === 'string' && row.planSummary) message.planSummary = row.planSummary;
  if (typeof row.handId === 'string' && row.handId) message.handId = row.handId;
  if (typeof row.routeReason === 'string' && row.routeReason) message.routeReason = row.routeReason;
  if (typeof row.error === 'string' && row.error) message.error = row.error;
  if (Number.isFinite(Number(row.latencyMs))) message.latencyMs = Number(row.latencyMs);
  if (row.degraded === true) message.degraded = true;
  return message;
}

/**
 * @param {unknown} input
 * @returns {SessionRecord | null}
 */
function normalizeSession(input) {
  if (!input || typeof input !== 'object') return null;
  const row = /** @type {Record<string, any>} */ (input);
  const id = asString(row.id).trim();
  if (!id) return null;
  const rawMessages = Array.isArray(row.messages) ? row.messages : [];
  /** @type {SessionMessage[]} */
  const messages = [];
  for (const item of rawMessages) {
    const normalized = normalizeMessage(item);
    if (normalized) messages.push(normalized);
  }
  const createdAt = asString(row.createdAt) || nowIso();
  return {
    id,
    title: asString(row.title).trim() || DEFAULT_TITLE,
    cwd: asString(row.cwd).trim(),
    createdAt,
    updatedAt: asString(row.updatedAt) || createdAt,
    messages: messages.slice(-MAX_MESSAGES),
  };
}

/**
 * @param {string} filePath
 * @returns {{ version: number, activeId: string, sessions: SessionRecord[] }}
 */
function readState(filePath) {
  let text;
  try {
    text = readFileSync(filePath, 'utf8');
  } catch {
    return { version: STATE_VERSION, activeId: '', sessions: [] };
  }
  try {
    const parsed = JSON.parse(text);
    /** @type {SessionRecord[]} */
    const sessions = [];
    for (const item of Array.isArray(parsed?.sessions) ? parsed.sessions : []) {
      const normalized = normalizeSession(item);
      if (normalized) sessions.push(normalized);
    }
    const activeId = asString(parsed?.activeId);
    return {
      version: STATE_VERSION,
      activeId: sessions.some((session) => session.id === activeId) ? activeId : '',
      sessions,
    };
  } catch {
    try {
      renameSync(filePath, `${filePath}.corrupt-${Date.now()}`);
    } catch {
      // 损坏文件改名失败时保持原样，下次写入会覆盖
    }
    return { version: STATE_VERSION, activeId: '', sessions: [] };
  }
}

/**
 * @param {SessionRecord} session
 * @returns {SessionSummary}
 */
function summarize(session) {
  const last = session.messages[session.messages.length - 1];
  const preview = last
    ? (last.content || last.text || last.thought || '').replace(/\s+/g, ' ').slice(0, 80)
    : '';
  const seenNames = new Set();
  /** @type {string[]} */
  const artifactNames = [];
  for (const msg of session.messages) {
    for (const filePath of msg.artifacts) {
      const name = path.basename(filePath);
      if (name && !seenNames.has(name)) {
        seenNames.add(name);
        artifactNames.push(name);
      }
    }
  }
  return {
    id: session.id,
    title: session.title,
    cwd: session.cwd,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    preview,
    artifactNames: artifactNames.slice(-12),
  };
}

/**
 * @template T
 * @param {T} value
 * @returns {T}
 */
function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * 轻量 JSON 会话存储。所有方法同步执行，避免本机单进程下的写入竞争。
 *
 * @param {{ root?: string, file?: string, now?: () => string }} [input]
 */
export function createSessionStore(input = {}) {
  const filePath = path.resolve(
    input.file ?? path.join(input.root || process.cwd(), 'state', 'ui-sessions.json'),
  );
  const now = input.now ?? nowIso;
  let state = readState(filePath);

  function persist() {
    mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = JSON.stringify({
      version: STATE_VERSION,
      activeId: state.activeId,
      sessions: state.sessions,
    }, null, 2);
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, payload, 'utf8');
    renameSync(tmp, filePath);
  }

  /**
   * @param {string} id
   * @returns {SessionRecord | null}
   */
  function find(id) {
    const key = String(id ?? '');
    return state.sessions.find((session) => session.id === key) ?? null;
  }

  /**
   * @param {string} id
   * @returns {SessionRecord}
   */
  function requireSession(id) {
    const session = find(id);
    if (!session) throw new Error(`会话不存在：${id}`);
    return session;
  }

  function ensureActive() {
    if (state.activeId && find(state.activeId)) return state.activeId;
    state.activeId = state.sessions[state.sessions.length - 1]?.id ?? '';
    return state.activeId;
  }

  return {
    file: filePath,

    /** @returns {{ activeId: string, sessions: SessionSummary[] }} */
    snapshot() {
      return {
        activeId: ensureActive(),
        sessions: state.sessions.map(summarize),
      };
    },

    /**
     * @param {string} id
     * @returns {SessionRecord | null}
     */
    get(id) {
      const session = find(id);
      return session ? clone(session) : null;
    },

    /** @returns {SessionRecord | null} */
    active() {
      const id = ensureActive();
      const session = find(id);
      return session ? clone(session) : null;
    },

    /**
     * @param {{ title?: string, cwd?: string }} [options]
     * @returns {SessionRecord}
     */
    create(options = {}) {
      const timestamp = now();
      /** @type {SessionRecord} */
      const session = {
        id: createId(),
        title: asString(options.title).trim() || DEFAULT_TITLE,
        cwd: asString(options.cwd).trim(),
        createdAt: timestamp,
        updatedAt: timestamp,
        messages: [],
      };
      state.sessions.push(session);
      state.activeId = session.id;
      persist();
      return clone(session);
    },

    /**
     * @param {string} id
     * @returns {SessionRecord}
     */
    setActive(id) {
      const session = requireSession(id);
      state.activeId = session.id;
      persist();
      return clone(session);
    },

    /**
     * @param {string} id
     * @param {string} title
     * @returns {SessionRecord}
     */
    rename(id, title) {
      const session = requireSession(id);
      const nextTitle = asString(title).trim();
      if (!nextTitle) throw new Error('标题不能为空');
      session.title = nextTitle.slice(0, 60);
      session.updatedAt = now();
      persist();
      return clone(session);
    },

    /**
     * @param {string} id
     * @param {{ cwd?: string, title?: string }} patch
     * @returns {SessionRecord}
     */
    update(id, patch) {
      const session = requireSession(id);
      if (typeof patch.cwd === 'string') session.cwd = patch.cwd.trim();
      if (typeof patch.title === 'string') {
        const title = patch.title.trim();
        if (title) session.title = title.slice(0, 60);
      }
      session.updatedAt = now();
      persist();
      return clone(session);
    },

    /**
     * @param {string} id
     * @param {unknown} inputMessage
     * @returns {SessionRecord}
     */
    append(id, inputMessage) {
      const session = requireSession(id);
      const message = normalizeMessage(inputMessage);
      if (!message) throw new Error('消息内容为空');
      message.at = now();
      session.messages.push(message);
      if (session.messages.length > MAX_MESSAGES) {
        session.messages.splice(0, session.messages.length - MAX_MESSAGES);
      }
      if (session.title === DEFAULT_TITLE && message.role === 'user') {
        session.title = deriveTitle(message.text);
      }
      session.updatedAt = message.at;
      persist();
      return clone(session);
    },

    /**
     * @param {string} id
     */
    remove(id) {
      const session = requireSession(id);
      state.sessions = state.sessions.filter((row) => row.id !== session.id);
      if (state.activeId === session.id) state.activeId = '';
      ensureActive();
      persist();
      return { removed: session.id, activeId: state.activeId };
    },
  };
}
