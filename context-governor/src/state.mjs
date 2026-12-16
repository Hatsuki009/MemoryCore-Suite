// @ts-check
// context-governor / src/state.mjs —— 会话窗口覆盖、工作记忆卡与 MCP 状态持久化
//
// 设计约束：
//   1. 每个 sessionId 独立 JSON 状态文件，原子写落盘，重启不丢；
//   2. 绝不落盘、绝不记录任何 API Key 或对话正文。

import fs from 'node:fs';
import path from 'node:path';

/**
 * 安全的会话文件名。
 * @param {string} sessionId
 */
export function safeSessionId(sessionId) {
  const s = String(sessionId || 'default').trim().replace(/[^a-zA-Z0-9._-]/g, '_');
  return s.slice(0, 80) || 'default';
}

// Scan once at startup. Only move recognized, inactive sessions. The active
// file always wins if a writer creates a new revision during the scan.
export function archiveInactiveSessions(stateDir, now = Date.now()) {
  if (!fs.existsSync(stateDir)) return 0;
  const entries = [];
  for (const entry of fs.readdirSync(stateDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const file = path.join(stateDir, entry.name);
    try {
      entries.push({ file, name: entry.name, mtime: fs.statSync(file).mtimeMs });
    } catch { /* another process moved the session */ }
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  let moved = 0;
  const archive = path.join(stateDir, 'archive');
  for (const { file, name, mtime } of entries.slice(100)) {
    if (name === 'default.json' || now - mtime < 7 * 86400000) continue;
    try {
      const session = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!session?.sessionId || name !== safeSessionId(session.sessionId) + '.json'
        || !session.updatedAt || session.checkpoint || session.mcpStats || session.keepTurnsOverride != null) continue;
      fs.mkdirSync(archive, { recursive: true });
      if (fs.statSync(file).mtimeMs !== mtime) continue;
      fs.renameSync(file, path.join(archive, name));
      moved++;
    } catch { /* unreadable or busy files stay in place */ }
  }
  return moved;
}

/**
 * 创建工作记忆状态管理器。
 * @param {{ stateDir: string }} opts
 */
export function createSessionStore(opts) {
  const stateDir = path.resolve(opts.stateDir);
  try { archiveInactiveSessions(stateDir); } catch { /* cleanup cannot block startup */ }

  /**
   * @param {string} sessionId
   */
  function fileOf(sessionId) {
    return path.join(stateDir, `${safeSessionId(sessionId)}.json`);
  }

  /**
   * 读取会话状态（不存在返回初始空态）。
   * @param {string} sessionId
   */
  function get(sessionId) {
    const active = fileOf(sessionId);
    const archived = path.join(stateDir, 'archive', path.basename(active));
    try {
      let raw;
      try {
        raw = fs.readFileSync(active, 'utf8');
      } catch (err) {
        if (err.code !== 'ENOENT') throw err;
        raw = fs.readFileSync(archived, 'utf8');
      }
      const parsed = JSON.parse(raw);
      return {
        sessionId: safeSessionId(sessionId),
        clientId: typeof parsed?.clientId === 'string' && parsed.clientId.trim() ? parsed.clientId.trim() : 'default',
        label: typeof parsed?.label === 'string' ? parsed.label : '',
        keepTurnsOverride: Number.isInteger(parsed?.keepTurnsOverride) ? parsed.keepTurnsOverride : null,
        rollingSummary: typeof parsed?.rollingSummary === 'string' ? parsed.rollingSummary : '',
        summarizedCount: Number.isFinite(parsed?.summarizedCount) ? parsed.summarizedCount : 0,
        updatedAt: parsed?.updatedAt || null,
        checkpoint: parsed?.checkpoint && typeof parsed.checkpoint === 'object' ? parsed.checkpoint : null,
        mcpStats: parsed?.mcpStats && typeof parsed.mcpStats === 'object' ? parsed.mcpStats : null,
      };
    } catch {
      return {
        sessionId: safeSessionId(sessionId),
        clientId: 'default',
        label: '',
        keepTurnsOverride: null,
        rollingSummary: '',
        summarizedCount: 0,
        updatedAt: null,
        checkpoint: null,
        mcpStats: null,
      };
    }
  }

  /**
   * 原子写入会话状态。
   * @param {string} sessionId
   * @param {Record<string, any>} patch
   */
  function save(sessionId, patch) {
    const cur = get(sessionId);
    const next = {
      ...cur,
      ...patch,
      sessionId: safeSessionId(sessionId),
      updatedAt: new Date().toISOString(),
    };
    const p = fileOf(sessionId);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, p);
    return next;
  }

  /**
   * 重置某会话的滚动摘要（不影响 memory-core 长期记忆）。
   * @param {string} sessionId
   */
  function reset(sessionId) {
    return save(sessionId, {
      rollingSummary: '',
      summarizedCount: 0,
      keepTurnsOverride: null,
    });
  }

  return {
    get,
    save,
    reset,
  };
}
