// @ts-check
// memory-core / src/proxy-http.mjs —— 反代无状态 HTTP / OpenAI 消息 / SSE 协议辅助模块
//
// 职责：
//   从 src/proxy.mjs 拆离纯协议编解码与安全头处理（路径作用域解析、上游 URL 归一、
//   消息文本提取与注入、请求/响应头过滤、SSE 旁路增量收集、请求体读取与原子写）。
//   零内部业务状态、零反向依赖，供 src/proxy.mjs 直接复用。

import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** 防双注守卫：上游链路里已经有注入方时，看到这两个标记就不再重复塞一遍。 */
const DUP_MARK_PINNED = '【永久档】';
const DUP_MARK_RECALL = '【想起】';

/** 逐跳头：不该由代理再转发出去（每跳都要重新协商）。 */
const HOP_BY_HOP = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** 回写客户端时不该照抄的响应头：正文已经是 fetch 解压后的明文，长度和编码都对不上了。 */
const RES_STRIP = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection']);

const SYSTEM_REMINDER_BLOCK_RE = /<system[-_]reminder\b[^>]*>[\s\S]*?<\/system[-_]reminder>/gi;

const INTERNAL_SYSTEM_TASK_RE =
  /^\s*(?:You are now acting as a compaction engine|Condense the conversation ABOVE into a structured checkpoint|Summarize the conversation above for context compaction)/i;

/**
 * 解析带角色/会话前缀的反代路径（URL 路径永远不会被中间代理剥离，彻底杜绝剥头静默串号）：
 *   - `/p/<personaId>/v1/...`
 *   - `/p/<personaId>/s/<sessionId>/v1/...`
 * 其余路径原样返回 `{ scoped: false, innerPath: pathname }`。
 * @param {string} pathname
 */
export function parseScopedPath(pathname) {
  const mFull = /^\/p\/([^/]+)\/s\/([^/]+)(\/v1(?:\/.*)?)$/.exec(pathname);
  if (mFull) {
    return {
      scoped: true,
      rawPersonaId: decodeURIComponent(mFull[1]),
      rawSessionId: decodeURIComponent(mFull[2]),
      innerPath: mFull[3],
    };
  }
  const mPersona = /^\/p\/([^/]+)(\/v1(?:\/.*)?)$/.exec(pathname);
  if (mPersona) {
    return {
      scoped: true,
      rawPersonaId: decodeURIComponent(mPersona[1]),
      rawSessionId: '',
      innerPath: mPersona[2],
    };
  }
  return { scoped: false, rawPersonaId: '', rawSessionId: '', innerPath: pathname };
}

/**
 * 去尾部斜杠。
 * @param {unknown} u
 */
export function trimSlash(u) {
  return String(u ?? '').trim().replace(/\/+$/, '');
}

/**
 * 算聊天补全的上游地址。
 *   - 已含 `/v1`（`http://127.0.0.1:3738/v1`）→ `.../v1/chat/completions`
 *   - 只有域名（`https://api.deepseek.com`）→ `.../v1/chat/completions`
 * @param {string} upstream
 * @returns {string}
 */
export function resolveUpstreamChatUrl(upstream) {
  const base = trimSlash(upstream);
  if (!base) return '';
  return /\/v1$/i.test(base) ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

/**
 * 上游的「站根」：去掉尾部的 `/v1`。
 * @param {string} upstream
 */
export function upstreamOrigin(upstream) {
  return trimSlash(upstream).replace(/\/v1$/i, '');
}

/**
 * 把 OpenAI 的 content 归一成纯文本（字符串 / 多模态数组两种形态）。
 * @param {any} content
 * @returns {string}
 */
export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * 判断一条 user 角色消息是不是宿主 harness（如 DSH）追加在末尾的内部元数据垫料。
 * @param {unknown} text
 */
export function isHarnessMetaMessage(text) {
  const s = String(text ?? '').trim();
  if (!s) return true;
  if (/^<system[-_]reminder\b[^>]*>[\s\S]*<\/system[-_]reminder>$/i.test(s)) return true;
  if (/^Time sampled while preparing turn\b/i.test(s)) return true;
  return false;
}

/**
 * 取本轮最后一条真正由用户发出的正文。
 * 在末尾连续的 user/system 消息段内跳过宿主垫料与上游代理（如 context-governor）后置注入的 system 块，
 * 一遇到 assistant/tool 等非 user/system 角色立刻停止，绝不回溯历史轮次。
 * @param {Array<Record<string, any>>} messages
 */
export function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m) break;
    if (m.role === 'system') continue;
    if (m.role !== 'user') break;
    const txt = contentToText(m.content);
    if (isHarnessMetaMessage(txt)) continue;
    const cleaned = txt.replace(SYSTEM_REMINDER_BLOCK_RE, '').trim();
    if (!cleaned || isHarnessMetaMessage(cleaned)) continue;
    return cleaned;
  }
  return '';
}

/**
 * 已有的 system 里是不是已经有两个注入标记（说明上游链路上已经有别的注入方）。
 * @param {unknown} text
 */
export function alreadyInjected(text) {
  const s = typeof text === 'string' ? text : '';
  return s.includes(DUP_MARK_PINNED) && s.includes(DUP_MARK_RECALL);
}

/**
 * 把记忆块塞进 messages。
 *   - 已有首条 system → 追加到末尾，用 `\n\n` 接；
 *   - 没有 system → 在最前面插一条；
 *   - 防双注守卫命中 → 一条不动。
 * @param {Array<Record<string, any>>} messages
 * @param {string} memText
 * @returns {{ messages: Array<Record<string, any>>, injected: boolean, reason: string }}
 */
export function injectIntoMessages(messages, memText) {
  const list = Array.isArray(messages) ? messages.slice() : [];
  const idx = list.findIndex((m) => m && m.role === 'system');

  if (idx < 0) {
    return { messages: [{ role: 'system', content: memText }, ...list], injected: true, reason: 'inserted' };
  }

  const existing = contentToText(list[idx].content);
  if (alreadyInjected(existing)) {
    return { messages: list, injected: false, reason: 'already-injected' };
  }
  list[idx] = { ...list[idx], content: existing ? `${existing}\n\n${memText}` : memText };
  return { messages: list, injected: true, reason: 'appended' };
}

/**
 * 透传用的请求头：去掉逐跳头与 accept-encoding，其余原样搬（Authorization 仅透传不解析）。
 * @param {Record<string, any>} reqHeaders
 */
export function forwardHeaders(reqHeaders) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(reqHeaders || {})) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (key === 'accept-encoding') continue;
    if (v !== undefined) out[key] = v;
  }
  return out;
}

/**
 * 回写给客户端的响应头：去掉长度/编码相关，其余照抄（含上游的 content-type）。
 * @param {Headers} upstreamHeaders
 */
export function responseHeaders(upstreamHeaders) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of upstreamHeaders.entries()) {
    const key = k.toLowerCase();
    if (RES_STRIP.has(key)) continue;
    out[key] = v;
  }
  return out;
}

/**
 * 识别宿主 Agent 发出的内部上下文压缩（Compaction）系统任务。
 * @param {unknown} text
 */
export function isInternalSystemTask(text) {
  return INTERNAL_SYSTEM_TASK_RE.test(String(text ?? '').slice(0, 260));
}

/**
 * 读完整请求体，超上限就抛带 `code: 'BODY_TOO_LARGE'` 的错误（由调用方转成 413）。
 * @param {AsyncIterable<Buffer | Uint8Array | string>} req
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
export async function readBody(req, limit) {
  /** @type {Buffer[]} */
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    size += buf.length;
    if (size > limit) {
      /** @type {Error & { code?: string }} */
      const e = new Error('请求体过大');
      e.code = 'BODY_TOO_LARGE';
      throw e;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * SSE 旁路解析器：把流式增量拼成完整回复正文（不参与发送，零阻塞）。
 */
export function createSseCollector() {
  const decoder = new TextDecoder('utf-8');
  /** @type {string[]} */
  const parts = [];
  let buf = '';

  /**
   * @param {string} rawLine
   */
  function consumeLine(rawLine) {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line.startsWith('data:')) return;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(payload);
    } catch {
      return;
    }
    const choice = json?.choices?.[0];
    if (!choice) return;
    if (choice.delta && typeof choice.delta.content === 'string') {
      parts.push(choice.delta.content);
    } else if (choice.delta === undefined && choice.message && typeof choice.message.content === 'string') {
      parts.push(choice.message.content);
    }
  }

  return {
    /**
     * @param {Buffer | Uint8Array | string} chunk
     */
    feed(chunk) {
      buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
      for (;;) {
        const i = buf.indexOf('\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        consumeLine(line);
      }
    },
    finish() {
      buf += decoder.decode();
      if (buf.trim()) {
        consumeLine(buf);
        buf = '';
      }
      return parts.join('');
    },
  };
}

/**
 * 发一个 JSON 响应（错误路径用）。
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} obj
 */
export function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 原子写文本文件（旁路用，失败静默返回 false）。
 * @param {string} filePath
 * @param {string} content
 */
export function writeFileAtomicQuiet(filePath, content) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, filePath);
    return true;
  } catch {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    return false;
  }
}
