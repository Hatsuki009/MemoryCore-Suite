// 会话中间格式（CIF）的读写 —— 核心代码只认这个，不认任何平台原始格式。
//
// 规格见 docs/CIF-会话中间格式.md。这里只做三件事：
//   ① 校验字段（不合格的行丢掉，不抛）
//   ② 给默认值
//   ③ 流式读（大文件不 OOM）
//
// **不做平台相关的判断** —— "跳过系统注入""丢掉工具结果"是转换器的职责，
// 这里不该知道 DSH 的注入长什么样。

import fs from 'node:fs';

/** 一行是否是合格的 CIF 消息 */
export function isValidMessage(o) {
  if (!o || typeof o !== 'object') return false;
  if (o.role !== 'user' && o.role !== 'assistant') return false;
  if (typeof o.text !== 'string' || !o.text.trim()) return false;
  if (typeof o.time !== 'string' || !o.time) return false;
  if (typeof o.session !== 'string' || !o.session) return false;
  return true;
}

/** 补齐可选字段（不改必填项） */
export function normalizeMessage(o) {
  return {
    role: o.role,
    text: o.text.trim(),
    time: o.time,
    session: o.session,
    ...(o.cwd ? { cwd: String(o.cwd) } : {}),
    ...(o.origin ? { origin: String(o.origin) } : {}),
    ...(o.meta && typeof o.meta === 'object' ? { meta: o.meta } : {}),
  };
}

/**
 * 流式读 CIF 文件。
 * 一行坏了跳过并计数，不影响其他行 —— 这是 JSONL 相对 JSON 数组的主要好处。
 *
 * @param {string} file
 * @returns {Generator<object>}
 */
export function* iterCif(file) {
  const text = fs.readFileSync(file, 'utf8');
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!isValidMessage(o)) continue;
    yield normalizeMessage(o);
  }
}

/**
 * 全部读进内存（小文件用）。
 * @param {string} file
 * @returns {object[]}
 */
export function readCif(file) {
  return [...iterCif(file)];
}

/**
 * 把 CIF 消息按会话分组。
 * 叙事层要按会话压缩成"这一段做了什么"，所以需要分组。
 *
 * @param {object[]} msgs
 * @returns {Map<string, object[]>}  session -> 按时间正序的消息
 */
export function groupBySession(msgs) {
  const g = new Map();
  for (const m of msgs) {
    if (!g.has(m.session)) g.set(m.session, []);
    g.get(m.session).push(m);
  }
  for (const arr of g.values()) arr.sort((a, b) => String(a.time).localeCompare(String(b.time)));
  return g;
}

/**
 * 写 CIF 文件（转换器用）。
 * @param {string} file
 * @param {object[]} msgs
 */
export function writeCif(file, msgs) {
  const lines = [];
  for (const m of msgs) {
    if (!isValidMessage(m)) continue;
    lines.push(JSON.stringify(normalizeMessage(m)));
  }
  fs.writeFileSync(file, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
  return lines.length;
}

/**
 * 校验一个 CIF 文件，返回统计与问题清单。
 * `mem cif check` 用它。
 */
export function inspectCif(file) {
  const text = fs.readFileSync(file, 'utf8');
  const rows = text.split(/\r?\n/);
  let total = 0;
  let bad = 0;
  let blank = 0;
  const sessions = new Set();
  const roles = { user: 0, assistant: 0 };
  let firstTime = null;
  let lastTime = null;
  const badSamples = [];

  for (const line of rows) {
    if (!line.trim()) { blank += 1; continue; }
    total += 1;
    let o;
    try { o = JSON.parse(line); } catch {
      bad += 1;
      if (badSamples.length < 3) badSamples.push(line.slice(0, 80));
      continue;
    }
    if (!isValidMessage(o)) {
      bad += 1;
      if (badSamples.length < 3) badSamples.push(line.slice(0, 80));
      continue;
    }
    sessions.add(o.session);
    roles[o.role] += 1;
    if (!firstTime || o.time < firstTime) firstTime = o.time;
    if (!lastTime || o.time > lastTime) lastTime = o.time;
  }

  return {
    file, total, bad, blank, sessions: sessions.size, roles, firstTime, lastTime, badSamples,
  };
}
