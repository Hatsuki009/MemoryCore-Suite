// @ts-check
// memorycore/src/session-flags.mjs —— 会话级双开关（采集 collect / 注入 inject）内核实现
//
// ── 为什么下沉进 src/（P3：彻底脱离 qq-bridge，一核多端共用）──
//
//   原来这份逻辑只写在 plugin/lib/session-flags.js（DSH 插件半边），
//   导致 MCP Server（bin/mem-mcp.mjs）、CLI（bin/mem.mjs）与独立本地工作台（mem-ui）
//   看不到也管不了会话开关。下沉进 src/ 后，四端读写同一份 `<库根>/session-flags.json`：
//     · collect  这个会话的内容能不能录入记忆核（原文层 + 自动抽取 + 手动记住）
//     · inject   这个会话能不能从记忆核提取上下文（永久档 + 言行示范 + 任务卡 + 想起 + 那时候）
//
// ── 默认策略可配（默认双开，也可在 config.json 改为按需开启）──
//
//   读 `<库根>/config.json` 的 `sessionFlags.defaultCollect / defaultInject`；
//   没写或配置坏了 → 退回 `{ collect: true, inject: true }`（不静默改变老行为）。
//   每个会话可独立覆写，互不牵连。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** 全局兜底缺省值：两个都开（可通过 config.json 的 sessionFlags 覆盖）。 */
export const FLAG_DEFAULTS = Object.freeze({ collect: true, inject: true });

/** 状态文件路径：固定落在 `<库根>/session-flags.json`。 */
export function flagsPath(root) {
  return join(root, 'session-flags.json');
}

/**
 * 会话 id 归一化。认不出的 id 一律返回空串，绝不写入 `"?"` 垃圾键。
 * @param {unknown} sessionId
 * @returns {string}
 */
export function normalizeSessionId(sessionId) {
  if (typeof sessionId !== 'string') return '';
  const sid = sessionId.trim();
  if (!sid || sid === '?') return '';
  if (sid.length > 200) return '';
  return sid;
}

/**
 * 读取这个库的新会话默认开关策略。
 * 优先级：`<库根>/config.json` 的 `sessionFlags` > `FLAG_DEFAULTS`。
 * 绝不抛：配置文件不存在或损坏时退回 `FLAG_DEFAULTS`。
 *
 * @param {string} root
 * @returns {{collect: boolean, inject: boolean}}
 */
export function getFlagDefaults(root) {
  try {
    const p = join(root, 'config.json');
    if (!existsSync(p)) return { ...FLAG_DEFAULTS };
    const parsed = JSON.parse(readFileSync(p, 'utf8'));
    const sf = parsed && typeof parsed === 'object' ? parsed.sessionFlags : null;
    if (!sf || typeof sf !== 'object') return { ...FLAG_DEFAULTS };
    return {
      collect: typeof sf.defaultCollect === 'boolean' ? sf.defaultCollect : FLAG_DEFAULTS.collect,
      inject: typeof sf.defaultInject === 'boolean' ? sf.defaultInject : FLAG_DEFAULTS.inject,
    };
  } catch {
    return { ...FLAG_DEFAULTS };
  }
}

/**
 * 读整份表。**绝不抛**。文件不存在 / 损坏 / 不是对象 → 返回 {}。
 * @param {string} root
 * @returns {Record<string, {collect?: boolean, inject?: boolean, updatedAt?: string}>}
 */
export function readAll(root) {
  try {
    const p = flagsPath(root);
    if (!existsSync(p)) return {};
    const raw = readFileSync(p, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out = {};
    for (const [key, value] of Object.entries(parsed)) {
      const sid = normalizeSessionId(key);
      if (!sid) continue;
      if (!value || typeof value !== 'object') continue;
      const row = {};
      if (typeof value.collect === 'boolean') row.collect = value.collect;
      if (typeof value.inject === 'boolean') row.inject = value.inject;
      if (typeof value.updatedAt === 'string') row.updatedAt = value.updatedAt;
      out[sid] = row;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 读单个会话的生效开关。未登记的会话走 `getFlagDefaults(root)`。
 * @param {string} root
 * @param {unknown} sessionId
 * @returns {{collect: boolean, inject: boolean, updatedAt?: string, known: boolean}}
 */
export function readSession(root, sessionId) {
  const defs = getFlagDefaults(root);
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { ...defs, known: false };
  const row = readAll(root)[sid];
  if (!row) return { ...defs, known: false };
  return {
    collect: typeof row.collect === 'boolean' ? row.collect : defs.collect,
    inject: typeof row.inject === 'boolean' ? row.inject : defs.inject,
    ...(row.updatedAt ? { updatedAt: row.updatedAt } : {}),
    known: true,
  };
}

/**
 * 列出所有已显式登记过开关的会话（按 updatedAt 倒序）。
 * @param {string} root
 * @returns {Array<{sessionId: string, collect: boolean, inject: boolean, updatedAt: string}>}
 */
export function listSessions(root) {
  const defs = getFlagDefaults(root);
  const all = readAll(root);
  return Object.entries(all)
    .map(([sessionId, row]) => ({
      sessionId,
      collect: typeof row.collect === 'boolean' ? row.collect : defs.collect,
      inject: typeof row.inject === 'boolean' ? row.inject : defs.inject,
      updatedAt: row.updatedAt ?? '',
    }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/** 本机时区 ISO 时间串（与日志统一口径）。 */
function localIsoNow(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const hh = pad(Math.floor(Math.abs(off) / 60));
  const mm = pad(Math.abs(off) % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${hh}:${mm}`
  );
}

/**
 * 写一个会话的开关（部分更新，原子写 `.tmp-<pid>` 再 rename）。
 * @param {string} root
 * @param {unknown} sessionId
 * @param {{collect?: boolean, inject?: boolean}} patch
 * @returns {{ok: true, state: object} | {ok: false, error: string}}
 */
export function setSession(root, sessionId, patch = {}) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { ok: false, error: 'sessionId 认不出来（没有会话 id，开关无法落在会话上）' };
  const wants = {};
  for (const key of ['collect', 'inject']) {
    if (patch && typeof patch[key] === 'boolean') wants[key] = patch[key];
  }
  if (!Object.keys(wants).length) return { ok: false, error: 'collect / inject 至少要给一个布尔值' };

  const defs = getFlagDefaults(root);
  const table = readAll(root);
  const prev = table[sid] ?? {};
  table[sid] = {
    collect: typeof wants.collect === 'boolean' ? wants.collect : (prev.collect ?? defs.collect),
    inject: typeof wants.inject === 'boolean' ? wants.inject : (prev.inject ?? defs.inject),
    updatedAt: localIsoNow(),
  };
  const state = { ...table[sid], known: true };

  const p = flagsPath(root);
  const tmp = `${p}.tmp-${process.pid}`;
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(table, null, 2)}\n`, 'utf8');
    renameSync(tmp, p);
    return { ok: true, state };
  } catch (e) {
    try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    return { ok: false, error: `写不进 ${p}：${e?.message ?? e}` };
  }
}

/** 清掉一个会话的显式记录（恢复成库的默认策略）。 */
export function clearSession(root, sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return { ok: false, error: 'sessionId 认不出来' };
  const defs = getFlagDefaults(root);
  const table = readAll(root);
  if (!table[sid]) return { ok: true, removed: false, state: { ...defs, known: false } };
  delete table[sid];
  const p = flagsPath(root);
  const tmp = `${p}.tmp-${process.pid}`;
  try {
    writeFileSync(tmp, `${JSON.stringify(table, null, 2)}\n`, 'utf8');
    renameSync(tmp, p);
    return { ok: true, removed: true, state: { ...defs, known: false } };
  } catch (e) {
    return { ok: false, error: `写不进 ${p}：${e?.message ?? e}` };
  }
}

/**
 * T1：这个会话的内容能不能进库（录入数据）。
 * 认不出会话 id 时退回库默认策略（不私自反转）。
 * @param {string} root
 * @param {unknown} sessionId
 * @returns {boolean}
 */
export function collectAllowed(root, sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return getFlagDefaults(root).collect !== false;
  return readSession(root, sid).collect !== false;
}

/**
 * T2：这个会话能不能注入回忆（提取数据）。
 * 认不出会话 id 时退回库默认策略。
 * @param {string} root
 * @param {unknown} sessionId
 * @returns {boolean}
 */
export function injectAllowed(root, sessionId) {
  const sid = normalizeSessionId(sessionId);
  if (!sid) return getFlagDefaults(root).inject !== false;
  return readSession(root, sid).inject !== false;
}

/** 从宿主 session 对象里取 id。 */
export function sessionIdOf(session) {
  try {
    return normalizeSessionId(String(session?.id ?? session?.sessionId ?? ''));
  } catch {
    return '';
  }
}
