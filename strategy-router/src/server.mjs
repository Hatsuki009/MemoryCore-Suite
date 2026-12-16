// @ts-check

import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFsActions } from './fs-actions.mjs';
import { createHandoffStore } from './handoff.mjs';
import { createSessionStore } from './sessions.mjs';

const UI_HTML = readFileSync(new URL('./ui.html', import.meta.url), 'utf8');
const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SERVICE_VERSION = '0.4.0';

const THOUGHT_TAG = /<\s*(\/?)\s*(?:thinking|thought)\s*>/gi;
const THOUGHT_HEADER = /^\s*(?:thinking|thought|思考)\s*[:：]\s?(.*)$/i;
const CONTENT_HEADER = /^\s*(?:content|answer|final answer|正文|最终答复|最终回答)\s*[:：]\s?(.*)$/i;

/**
 * @typedef {{ kind: 'thought' | 'content', text: string }} StreamSegment
 */

/**
 * 找出缓冲区末尾可能是 thought 起始标签的片段位置，避免跨 chunk 标签被截断。
 *
 * @param {string} text
 */
function partialThoughtTagIndex(text) {
  const at = text.lastIndexOf('<');
  if (at === -1) return -1;
  const tail = text.slice(at);
  if (tail.length > 12 || !/^<\/?[A-Za-z]*$/.test(tail)) return -1;
  const name = tail.replace(/^<\/?/, '').toLowerCase();
  if (!name) return at;
  return 'thinking'.startsWith(name) || 'thought'.startsWith(name) ? at : -1;
}

/**
 * 流式把执行输出切成 thought / content 两类片段。
 * 支持 `<thinking>…</thinking>`、`<thought>…</thought>` 标签，
 * 以及 `思考：` / `Thinking:` 段落头（遇到空行结束）。
 */
export function createThoughtSplitter() {
  /** @type {'content' | 'tag' | 'header'} */
  let mode = 'content';
  let buffer = '';
  /** @type {StreamSegment[]} */
  let pending = [];

  /**
   * @param {'thought' | 'content'} kind
   * @param {string} text
   */
  function emit(kind, text) {
    if (text) pending.push({ kind, text });
  }

  /**
   * @param {string} line
   */
  function parseTags(line) {
    let last = 0;
    /** @type {RegExpExecArray | null} */
    let match;
    THOUGHT_TAG.lastIndex = 0;
    while ((match = THOUGHT_TAG.exec(line)) !== null) {
      const before = line.slice(last, match.index);
      if (before) emit(mode === 'tag' ? 'thought' : 'content', before);
      mode = match[1] === '/' ? 'content' : 'tag';
      last = match.index + match[0].length;
    }
    const tail = line.slice(last);
    if (tail) emit(mode === 'tag' ? 'thought' : 'content', tail);
  }

  /**
   * @param {string} rawLine
   */
  function parseLine(rawLine) {
    const suffix = rawLine.endsWith('\n') ? '\n' : '';
    const line = suffix ? rawLine.slice(0, -1).replace(/\r$/, '') : rawLine;
    const before = pending.length;
    if (/^\s*$/.test(line)) {
      if (mode === 'header') mode = 'content';
      emit(mode === 'tag' ? 'thought' : 'content', line);
    } else if (mode === 'header') {
      if (CONTENT_HEADER.test(line)) {
        mode = 'content';
        emit('content', line);
      } else {
        emit('thought', line);
      }
    } else if (mode === 'content') {
      const thoughtHeader = THOUGHT_HEADER.exec(line);
      if (thoughtHeader) {
        mode = 'header';
        emit('thought', thoughtHeader[1]);
      } else if (CONTENT_HEADER.test(line)) {
        emit('content', line);
      } else {
        parseTags(line);
      }
    } else {
      parseTags(line);
    }
    if (suffix) {
      if (pending.length > before) pending[pending.length - 1].text += suffix;
      else emit(mode === 'tag' ? 'thought' : 'content', suffix);
    }
  }

  return {
    /**
     * @param {unknown} text
     * @returns {StreamSegment[]}
     */
    feed(text) {
      pending = [];
      buffer += String(text ?? '');
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline + 1);
        buffer = buffer.slice(newline + 1);
        parseLine(line);
      }
      const cut = partialThoughtTagIndex(buffer);
      if (cut > 0) {
        const head = buffer.slice(0, cut);
        buffer = buffer.slice(cut);
        parseLine(head);
      } else if (cut === -1 && buffer) {
        const rest = buffer;
        buffer = '';
        parseLine(rest);
      }
      return pending;
    },

    /** @returns {StreamSegment[]} */
    flush() {
      pending = [];
      if (buffer) {
        const rest = buffer;
        buffer = '';
        parseLine(rest);
      }
      if (mode === 'header') mode = 'content';
      return pending;
    },
  };
}

/**
 * @param {string} text
 * @returns {{ thought: string, content: string }}
 */
export function parseAgentText(text) {
  const splitter = createThoughtSplitter();
  const events = [...splitter.feed(text), ...splitter.flush()];
  let thought = '';
  let content = '';
  for (const event of events) {
    if (event.kind === 'thought') thought += event.text;
    else content += event.text;
  }
  return { thought: thought.trim(), content: content.trim() };
}

/**
 * 常量时间比对 Bearer Token，防止时序侧信道泄露。
 *
 * @param {string} expected
 * @param {string | undefined} authHeader
 */
export function verifyBearerToken(expected, authHeader) {
  if (!expected) return true;
  const raw = String(authHeader ?? '').trim();
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  if (!match) return false;
  const provided = match[1].trim();
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 */
function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(text));
  res.end(text);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {string} html
 */
function sendHtml(res, html) {
  res.statusCode = 200;
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.setHeader('content-length', Buffer.byteLength(html));
  res.end(html);
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [limit]
 * @returns {Promise<Record<string, any>>}
 */
async function readJson(req, limit = 1_000_000) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('请求体过大');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  return /** @type {Record<string, any>} */ (JSON.parse(Buffer.concat(chunks).toString('utf8')));
}

/**
 * @param {unknown} body
 */
function extractCwd(body) {
  if (!body || typeof body !== 'object') return '';
  const value = /** @type {Record<string, any>} */ (body).cwd;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} body
 */
function extractPath(body) {
  if (!body || typeof body !== 'object') return '';
  const value = /** @type {Record<string, any>} */ (body).path;
  return typeof value === 'string' ? value.trim() : '';
}

/**
 * @param {unknown} value
 */
function errorText(value) {
  return value instanceof Error ? value.message : String(value);
}

/**
 * @param {{
 *   router: {
 *     dispatch: (task: Record<string, any>, ctx?: Record<string, any>) => Promise<Record<string, any>>,
 *     listHands: () => Array<Record<string, any>>
 *   },
 *   port?: number,
 *   host?: string,
 *   accessToken?: string,
 *   stateRoot?: string,
 *   sessions?: ReturnType<typeof createSessionStore>,
 *   handoffStore?: ReturnType<typeof createHandoffStore>,
 *   fsActions?: ReturnType<typeof createFsActions>,
 *   imGatewayUrl?: string,
 *   organUrl?: string,
 *   fetchFn?: typeof fetch
 * }} input
 */
export function createRouterServer(input) {
  if (!input?.router) throw new Error('createRouterServer 需要 router');
  const requestedPort = Number(input.port ?? 3742);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error('port 必须是 0..65535 的整数');
  }
  const bindHost = String(input.host || '127.0.0.1');
  const accessToken = String(
    input.accessToken !== undefined ? input.accessToken : (process.env.ROUTER_ACCESS_TOKEN ?? ''),
  ).trim();
  const stateRoot = input.stateRoot ? path.resolve(input.stateRoot) : PROJECT_ROOT;
  const sessions = input.sessions ?? createSessionStore({ root: stateRoot });
  const handoffStore = input.handoffStore ?? createHandoffStore({ root: stateRoot });
  const fsActions = input.fsActions ?? createFsActions();
  const imGatewayUrl = String(input.imGatewayUrl || process.env.IM_GATEWAY_URL || 'http://127.0.0.1:3743').replace(/\/+$/, '');
  const organUrl = String(input.organUrl || process.env.ORGAN_URL || 'http://127.0.0.1:3737').replace(/\/+$/, '');
  const fetchFn = input.fetchFn ?? fetch;

  /**
   * @param {string} targetUrl
   * @param {RequestInit} [init]
   * @param {number} [timeoutMs]
   * @returns {Promise<{ ok: boolean, status: number, data: any }>}
   */
  async function fetchJsonSafe(targetUrl, init = {}, timeoutMs = 1500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const r = await fetchFn(targetUrl, { ...init, signal: controller.signal });
      /** @type {any} */
      let data = null;
      try {
        data = await r.json();
      } catch {
        data = null;
      }
      return { ok: r.ok, status: r.status, data };
    } catch {
      return { ok: false, status: 0, data: null };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {import('node:http').ServerResponse} res
   * @param {Record<string, any>} [extra]
   */
  function sendSessionSnapshot(res, extra) {
    const snapshot = sessions.snapshot();
    sendJson(res, 200, {
      ok: true,
      activeId: snapshot.activeId,
      sessions: snapshot.sessions,
      ...extra,
    });
  }

  /**
   * @param {Record<string, any>} result
   * @param {string} cwd
   * @returns {Promise<string[]>}
   */
  async function collectArtifactsFor(result, cwd) {
    /** @type {string[]} */
    const merged = [];
    const seen = new Set();
    const push = (/** @type {unknown} */ item) => {
      if (typeof item === 'string') {
        const text = item.trim();
        if (!text || seen.has(text)) return;
        seen.add(text);
        merged.push(text);
        return;
      }
      if (item && typeof item === 'object' && typeof /** @type {Record<string, any>} */ (item).path === 'string') {
        push(/** @type {Record<string, any>} */ (item).path);
      }
    };
    for (const item of Array.isArray(result.artifacts) ? result.artifacts : []) push(item);
    try {
      const scanned = await fsActions.collectArtifacts(cwd || process.cwd());
      for (const item of scanned) push(item);
    } catch {
      // 采集失败不影响 dispatch 结果
    }
    return merged;
  }

  /**
   * @param {Record<string, any>} body
   */
  function resolveTaskId(body) {
    const raw = typeof body.taskId === 'string' ? body.taskId.trim() : '';
    return raw || `tsk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  /**
   * @param {string} sessionId
   */
  function loadSessionHistory(sessionId) {
    if (!sessionId) return [];
    const session = sessions.get(sessionId);
    return session && Array.isArray(session.messages) ? session.messages.slice(-6) : [];
  }

  const server = http.createServer(async (req, res) => {
    try {
      const host = req.headers.host || '127.0.0.1';
      const url = new URL(req.url || '/', `http://${host}`);

      if (req.method === 'GET' && url.pathname === '/') {
        sendHtml(res, UI_HTML);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'strategy-router',
          version: SERVICE_VERSION,
          hands: input.router.listHands().length,
          sessions: sessions.snapshot().sessions.length,
          authRequired: Boolean(accessToken),
          cwd: PROJECT_ROOT,
        });
        return;
      }

      // 可选 Bearer Token 鉴权中间件（仅在配置了 ROUTER_ACCESS_TOKEN 时对 /api/* 生效）
      if (url.pathname.startsWith('/api/') && accessToken) {
        if (!verifyBearerToken(accessToken, req.headers.authorization)) {
          res.setHeader('www-authenticate', 'Bearer realm="strategy-router"');
          sendJson(res, 401, { ok: false, error: '未授权：缺少或无效的 Bearer Token' });
          return;
        }
      }

      if (req.method === 'GET' && url.pathname === '/api/v1/hands') {
        sendJson(res, 200, { ok: true, hands: input.router.listHands() });
        return;
      }

      // IM 通道与权限聚合控制面（同源代理 im-gateway + memory-core personas + 待确认高危任务）
      if (url.pathname === '/api/v1/im/overview' && req.method === 'GET') {
        const [imRes, personasRes] = await Promise.all([
          fetchJsonSafe(`${imGatewayUrl}/api/v1/im/status`),
          fetchJsonSafe(`${organUrl}/api/v1/organ/personas`),
        ]);
        const pendingConfirms = handoffStore
          .listTasks({ limit: 30 })
          .filter((t) => t.state === 'waiting_confirm' && t.pendingConfirm);
        const imData = imRes.ok && imRes.data && typeof imRes.data === 'object' ? imRes.data : null;
        const personas = personasRes.ok && Array.isArray(personasRes.data?.items)
          ? personasRes.data.items
          : [{ id: 'default', name: '默认角色', shareFacts: true }];
        sendJson(res, 200, {
          ok: true,
          imReachable: Boolean(imData),
          imGatewayUrl,
          channels: Array.isArray(imData?.channels) ? imData.channels : [],
          bindings: imData?.bindings && typeof imData.bindings === 'object' ? imData.bindings : {},
          whitelist: imData?.whitelist && typeof imData.whitelist === 'object' ? imData.whitelist : {},
          audit: Array.isArray(imData?.audit) ? imData.audit : [],
          personas,
          pendingConfirms,
        });
        return;
      }

      if (url.pathname === '/api/v1/im/bindings' && req.method === 'POST') {
        let body = {};
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }
        const proxied = await fetchJsonSafe(
          `${imGatewayUrl}/api/v1/im/bindings`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
          2000,
        );
        if (!proxied.ok) {
          sendJson(res, proxied.status || 502, proxied.data || { ok: false, error: 'im-gateway 不可达' });
          return;
        }
        sendJson(res, 200, proxied.data);
        return;
      }

      if ((url.pathname === '/api/v1/im/wechat/qr' || url.pathname === '/api/v1/im/wechat/qr/status') && req.method === 'POST') {
        let body = {};
        try {
          body = await readJson(req);
        } catch {
          body = {};
        }
        const proxied = await fetchJsonSafe(
          `${imGatewayUrl}${url.pathname}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          },
          4000,
        );
        if (!proxied.ok) {
          sendJson(res, proxied.status || 502, proxied.data || { ok: false, error: 'im-gateway 不可达' });
          return;
        }
        sendJson(res, 200, proxied.data);
        return;
      }

      // 跨端持久化任务信箱查询与回执接口（兼容鸿蒙/安卓/iOS 弱网断线重连）
      if (url.pathname === '/api/v1/tasks' && req.method === 'GET') {
        const id = url.searchParams.get('id');
        if (id) {
          const afterSeq = Number(url.searchParams.get('afterSeq') || 0);
          const snapshot = handoffStore.getTask(id, { afterSeq });
          if (!snapshot) {
            sendJson(res, 404, { ok: false, error: `任务不存在：${id}` });
            return;
          }
          sendJson(res, 200, { ok: true, ...snapshot });
          return;
        }
        const sessionId = url.searchParams.get('sessionId') || '';
        const limit = Number(url.searchParams.get('limit') || 30);
        sendJson(res, 200, {
          ok: true,
          tasks: handoffStore.listTasks({ sessionId, limit }),
        });
        return;
      }

      const taskConfirmMatch = /^\/api\/v1\/tasks\/([^/]+)\/confirm$/.exec(url.pathname);
      if (taskConfirmMatch && req.method === 'POST') {
        /** @type {Record<string, any>} */
        let body = {};
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }
        const taskId = decodeURIComponent(taskConfirmMatch[1]);
        const out = handoffStore.confirmTask(taskId, {
          decision: body.decision,
          confirmCode: body.confirmCode,
          actorId: body.actorId,
          bypassActorCheck: body.bypassActorCheck === true,
        });
        const statusCode = out.ok
          ? 200
          : (out.code === 'NOT_FOUND' ? 404 : (out.code === 'FORBIDDEN_ACTOR' ? 403 : 400));
        if (out.ok && out.decision === 'approve' && body.resume !== false) {
          const snap = handoffStore.getTask(taskId);
          const storedTask = snap?.task;
          if (storedTask?.instruction) {
            void input.router.dispatch(
              {
                taskId,
                instruction: storedTask.instruction,
                sessionId: storedTask.sessionId,
                scope: storedTask.scope,
                preferredHand: storedTask.preferredHand,
                budgetTier: storedTask.budgetTier,
                confirmApproved: true,
              },
              { cwd: storedTask.cwd, handoffStore, sessionHistory: loadSessionHistory(storedTask.sessionId) },
            ).then((resumed) => {
              try {
                handoffStore.completeTask(taskId, resumed);
              } catch {
                /* ignore */
              }
            }).catch((err) => {
              try {
                handoffStore.completeTask(taskId, { ok: false, error: errorText(err) });
              } catch {
                /* ignore */
              }
            });
          }
        }
        sendJson(res, statusCode, out);
        return;
      }

      const taskAckMatch = /^\/api\/v1\/tasks\/([^/]+)\/ack$/.exec(url.pathname);
      if (taskAckMatch && req.method === 'POST') {
        let body = {};
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }
        try {
          const taskId = decodeURIComponent(taskAckMatch[1]);
          const result = handoffStore.ackTask(taskId, body);
          sendJson(res, 200, { ok: true, result });
        } catch (error) {
          sendJson(res, 404, { ok: false, error: errorText(error) });
        }
        return;
      }

      const taskDetailMatch = /^\/api\/v1\/tasks\/([^/]+)$/.exec(url.pathname);
      if (taskDetailMatch && req.method === 'GET') {
        const taskId = decodeURIComponent(taskDetailMatch[1]);
        const afterSeq = Number(url.searchParams.get('afterSeq') || 0);
        const snapshot = handoffStore.getTask(taskId, { afterSeq });
        if (!snapshot) {
          sendJson(res, 404, { ok: false, error: `任务不存在：${taskId}` });
          return;
        }
        sendJson(res, 200, { ok: true, ...snapshot });
        return;
      }

      if (url.pathname === '/api/v1/sessions') {
        if (req.method === 'GET') {
          const id = url.searchParams.get('id');
          if (!id) {
            sendSessionSnapshot(res);
            return;
          }
          const session = sessions.get(id);
          if (!session) {
            sendJson(res, 404, { ok: false, error: `会话不存在：${id}` });
            return;
          }
          sendSessionSnapshot(res, { session });
          return;
        }
        if (req.method === 'POST') {
          let body;
          try {
            body = await readJson(req);
          } catch (error) {
            sendJson(res, 400, { ok: false, error: errorText(error) });
            return;
          }
          const action = typeof body.action === 'string' ? body.action : 'create';
          try {
            if (action === 'create') {
              const session = sessions.create({ title: body.title, cwd: body.cwd });
              sendSessionSnapshot(res, { session });
              return;
            }
            if (action === 'activate') {
              const session = sessions.setActive(String(body.id ?? ''));
              sendSessionSnapshot(res, { session });
              return;
            }
            if (action === 'rename') {
              const session = sessions.rename(String(body.id ?? ''), String(body.title ?? ''));
              sendSessionSnapshot(res, { session });
              return;
            }
            if (action === 'update') {
              const session = sessions.update(String(body.id ?? ''), {
                cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
                title: typeof body.title === 'string' ? body.title : undefined,
              });
              sendSessionSnapshot(res, { session });
              return;
            }
            if (action === 'append') {
              const activeId = sessions.snapshot().activeId;
              const id = String(body.id ?? activeId);
              if (!id) throw new Error('没有活动会话');
              const session = sessions.append(id, body.message);
              sendSessionSnapshot(res, { session });
              return;
            }
            sendJson(res, 400, { ok: false, error: `未知 action：${action}` });
          } catch (error) {
            sendJson(res, 400, { ok: false, error: errorText(error) });
          }
          return;
        }
        if (req.method === 'DELETE') {
          /** @type {Record<string, any>} */
          let body = {};
          if (req.headers['content-length'] && Number(req.headers['content-length']) > 0) {
            try {
              body = await readJson(req);
            } catch (error) {
              sendJson(res, 400, { ok: false, error: errorText(error) });
              return;
            }
          }
          const id = url.searchParams.get('id') || String(body.id ?? '');
          try {
            sessions.remove(id);
            sendSessionSnapshot(res);
          } catch (error) {
            sendJson(res, 400, { ok: false, error: errorText(error) });
          }
          return;
        }
        sendJson(res, 405, { ok: false, error: 'method not allowed' });
        return;
      }

      if (req.method === 'POST' && (url.pathname === '/api/v1/fs/open' || url.pathname === '/api/v1/fs/reveal')) {
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }
        const result = url.pathname.endsWith('/open')
          ? fsActions.openPath(extractPath(body))
          : fsActions.revealPath(extractPath(body));
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/fs/pick') {
        /** @type {Record<string, any>} */
        let body = {};
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }
        const result = await fsActions.pickLocalFiles({ multiple: body?.multiple !== false });
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/dispatch/stream') {
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }

        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache, no-transform');
        res.setHeader('connection', 'keep-alive');
        res.setHeader('x-accel-buffering', 'no');
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        let closed = false;
        res.on('close', () => {
          closed = true;
        });
        const writeEvent = (/** @type {string} */ event, /** @type {unknown} */ data) => {
          if (closed || res.writableEnded) return;
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        const heartbeat = setInterval(() => {
          if (closed || res.writableEnded) return;
          res.write(': ping\n\n');
        }, 15_000);
        if (typeof heartbeat.unref === 'function') heartbeat.unref();

        const cwd = extractCwd(body);
        const taskId = resolveTaskId(body);
        const sessionId = String(body.sessionId ?? 'default');
        const taskBody = { ...body, taskId };
        if (typeof body.instruction === 'string' && body.instruction.trim()) {
          try {
            handoffStore.createTask({
              taskId,
              sessionId,
              instruction: body.instruction,
              cwd,
              preferredHand: String(body.preferredHand ?? 'auto'),
              budgetTier: String(body.budgetTier ?? 'fast'),
              scope: String(body.scope ?? 'default'),
            });
          } catch {
            // 信箱写入失败不影响主流式执行
          }
        }

        const splitter = createThoughtSplitter();
        let thought = '';
        let content = '';
        const emitSegments = (/** @type {StreamSegment[]} */ segments) => {
          for (const segment of segments) {
            if (segment.kind === 'thought') {
              thought += segment.text;
              writeEvent('thought', { text: segment.text });
            } else {
              content += segment.text;
              writeEvent('content', { text: segment.text });
            }
          }
        };

        try {
          const result = await input.router.dispatch(taskBody, {
            cwd,
            handoffStore,
            sessionHistory: loadSessionHistory(sessionId),
            onProgress: (/** @type {Record<string, any>} */ evt) => {
              let seq = 0;
              try {
                if (evt.plan) handoffStore.setPlan(taskId, evt.plan);
                const appended = handoffStore.appendEvent(taskId, {
                  state: evt.type === 'planning' ? 'planning' : 'running',
                  type: String(evt.type || 'progress'),
                  handId: evt.handId,
                  stepId: evt.stepId,
                  message: String(evt.message || ''),
                });
                seq = appended.event.seq;
              } catch {
                // 忽略信箱进度写入失败
              }
              writeEvent('status', {
                taskId,
                seq,
                type: String(evt.type || 'progress'),
                handId: evt.handId || null,
                message: String(evt.message || ''),
                ...(evt.plan ? { plan: evt.plan } : {}),
              });
            },
            onChunk: (/** @type {string} */ text) => emitSegments(splitter.feed(text)),
          });
          emitSegments(splitter.flush());
          const output = String(result.output ?? '');
          let finalThought = thought.trim();
          let finalContent = content.trim();
          if (!finalThought && !finalContent) {
            const parsed = parseAgentText(output);
            finalThought = parsed.thought;
            finalContent = parsed.content || output.trim();
          } else if (!finalContent) {
            finalContent = output.trim();
          }
          const artifacts = await collectArtifactsFor(result, cwd);
          const artifactNames = artifacts.map((filePath) => path.basename(filePath));
          try {
            handoffStore.completeTask(taskId, {
              ...result,
              output,
              thought: finalThought,
              content: finalContent,
              artifacts,
            });
          } catch {
            // 忽略信箱落盘异常
          }
          writeEvent('done', {
            ...result,
            taskId: result.taskId || taskId,
            output,
            thought: finalThought,
            content: finalContent,
            artifacts,
            artifactNames,
          });
        } catch (error) {
          const errText = errorText(error);
          try {
            handoffStore.completeTask(taskId, {
              ok: false,
              handId: null,
              routeReason: 'stream-error',
              degraded: false,
              fallbackChain: [],
              output: '',
              thought: '',
              content: '',
              artifacts: [],
              error: errText,
            });
          } catch {
            // 忽略信箱落盘异常
          }
          writeEvent('done', {
            ok: false,
            taskId,
            handId: null,
            routeReason: 'stream-error',
            degraded: false,
            fallbackChain: [],
            output: '',
            thought: '',
            content: '',
            artifacts: [],
            artifactNames: [],
            memoryFeedback: { attempted: 0, written: 0 },
            latencyMs: 0,
            error: errText,
          });
        } finally {
          clearInterval(heartbeat);
          if (!closed) res.end();
        }
        return;
      }

      if (req.method === 'POST' && url.pathname === '/api/v1/dispatch') {
        let body;
        try {
          body = await readJson(req);
        } catch (error) {
          sendJson(res, 400, { ok: false, error: errorText(error) });
          return;
        }
        const cwd = extractCwd(body);
        const taskId = resolveTaskId(body);
        const sessionId = String(body.sessionId ?? 'default');
        const taskBody = { ...body, taskId };
        if (typeof body.instruction === 'string' && body.instruction.trim()) {
          try {
            handoffStore.createTask({
              taskId,
              sessionId,
              instruction: body.instruction,
              cwd,
              preferredHand: String(body.preferredHand ?? 'auto'),
              budgetTier: String(body.budgetTier ?? 'fast'),
              scope: String(body.scope ?? 'default'),
            });
          } catch {
            // 忽略信箱写入异常
          }
        }
        const result = await input.router.dispatch(taskBody, {
          cwd,
          handoffStore,
          sessionHistory: loadSessionHistory(sessionId),
          onProgress: (/** @type {Record<string, any>} */ evt) => {
            try {
              if (evt.plan) handoffStore.setPlan(taskId, evt.plan);
              handoffStore.appendEvent(taskId, {
                state: evt.type === 'planning' ? 'planning' : 'running',
                type: String(evt.type || 'progress'),
                handId: evt.handId,
                stepId: evt.stepId,
                message: String(evt.message || ''),
              });
            } catch {
              // 忽略进度写入异常
            }
          },
        });
        if (result.awaitingConfirm === true) {
          sendJson(res, 200, { ...result, artifacts: [] });
          return;
        }
        const artifacts = cwd
          ? await collectArtifactsFor(result, cwd)
          : (Array.isArray(result.artifacts) ? result.artifacts : []);
        try {
          handoffStore.completeTask(result.taskId || taskId, {
            ...result,
            artifacts,
          });
        } catch {
          // 忽略信箱落盘异常
        }
        sendJson(res, result.ok ? 200 : 400, { ...result, artifacts });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not found' });
    } catch (error) {
      sendJson(res, 500, { ok: false, error: errorText(error) });
    }
  });

  return {
    server,
    sessions,
    handoffStore,
    fsActions,
    stateRoot,
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedPort, bindHost, () => {
          server.off('error', reject);
          resolve(undefined);
        });
      });
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : requestedPort;
      return { host: bindHost, port, url: `http://${bindHost}:${port}` };
    },
    async stop() {
      if (!server.listening) return;
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve(undefined)));
      });
    },
  };
}
