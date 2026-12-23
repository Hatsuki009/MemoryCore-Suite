// @ts-check
import { randomUUID } from 'node:crypto';

const SESSION_PREFIX = 's1_';
const EVENT_LIMIT = 256;
const IDEMPOTENCY_TTL_MS = 10 * 60 * 1000;

function cleanText(value, limit = 20_000) {
  return String(value ?? '').trim().slice(0, limit);
}

function sessionIdFromRoute(route) {
  const tuple = [route.platform, route.channelType, route.channelId, route.adapterId || ''];
  return `${SESSION_PREFIX}${Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url')}`;
}

function routeFromSessionId(sessionId) {
  const value = String(sessionId || '');
  if (!value.startsWith(SESSION_PREFIX)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value.slice(SESSION_PREFIX.length), 'base64url').toString('utf8'));
    if (!Array.isArray(parsed) || parsed.length !== 4) return null;
    const [platform, channelType, channelId, adapterId] = parsed.map((item) => String(item || ''));
    if (!platform || !channelId || (channelType !== 'dm' && channelType !== 'group')) return null;
    return { platform, channelType, channelId, ...(adapterId ? { adapterId } : {}) };
  } catch {
    return null;
  }
}

function routeFromBindingKey(bindingKey, binding = {}) {
  const raw = String(bindingKey || '');
  const split = raw.indexOf(':');
  if (split <= 0) return null;
  const platform = raw.slice(0, split);
  const scoped = raw.slice(split + 1);
  const pieces = scoped.split(':');
  if (pieces.length === 3) {
    try {
      const channelType = decodeURIComponent(pieces[0]);
      if (channelType === 'dm' || channelType === 'group') {
        return {
          platform,
          channelType,
          adapterId: decodeURIComponent(pieces[1]),
          channelId: decodeURIComponent(pieces[2]),
        };
      }
    } catch {}
  }
  if (!scoped) return null;
  return {
    platform,
    channelType: binding.channelType === 'group' ? 'group' : 'dm',
    channelId: scoped,
  };
}

function bindingKeyFromRoute(route) {
  if (!route.adapterId) return `${route.platform}:${route.channelId}`;
  return `${route.platform}:${[route.channelType, route.adapterId, route.channelId].map(encodeURIComponent).join(':')}`;
}

function memoryModeOf(binding) {
  if (binding.memoryMode === 'shared' || binding.memoryMode === 'isolated' || binding.memoryMode === 'bypass') {
    return binding.memoryMode;
  }
  if (binding.memoryProxy === false) return 'bypass';
  return binding.shareFacts === false ? 'isolated' : 'shared';
}

function approvalStatusLabel(value) {
  const clean = String(value || '').toLowerCase();
  if (clean === 'allow' || clean === 'approve' || clean === 'approved') return 'approved';
  if (clean === 'deny' || clean === 'reject' || clean === 'rejected') return 'rejected';
  if (clean === 'expired') return 'expired';
  return clean || 'pending';
}

/**
 * @param {{
 *   sessions: any,
 *   approvalProviders?: Array<{source: string, list: () => any[], resolve: (input: any) => any}>,
 *   getInFlight: () => Map<string, any>,
 *   getControllers: () => Map<string, AbortController>,
 *   getRecent: () => Map<string, any>,
 *   getDefaultEngine: () => string,
 *   runCommand: (env: Record<string, any>, sendReply: (context: any, text: string) => Promise<any>) => Promise<any>,
 *   now?: () => number,
 *   logger?: Pick<Console, 'warn' | 'error'>,
 * }} opts
 */
export function createControlPlane(opts) {
  const now = opts.now || Date.now;
  const logger = opts.logger || console;
  /** @type {Array<Record<string, any>>} */
  const events = [];
  /** @type {Set<{write: (value: string) => void, end: () => void}>} */
  const subscribers = new Set();
  /** @type {Map<string, {expiresAt: number, result: Record<string, any>}>} */
  const idempotency = new Map();
  let sequence = 0;

  function publish(type, data = {}, sessionId = '') {
    const event = {
      v: 1,
      id: String(++sequence),
      type,
      sessionId: String(sessionId || ''),
      ts: now(),
      data,
    };
    events.push(event);
    if (events.length > EVENT_LIMIT) events.splice(0, events.length - EVENT_LIMIT);
    const frame = `id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const client of subscribers) {
      try {
        client.write(frame);
      } catch {
        subscribers.delete(client);
      }
    }
    return event;
  }

  function approvalProviders() {
    return Array.isArray(opts.approvalProviders) ? opts.approvalProviders : [];
  }

  function normalizeApproval(raw, providerSource = '') {
    const approvalId = cleanText(raw?.approvalId || raw?.id, 160);
    if (!approvalId) return null;
    const source = cleanText(raw?.source || providerSource || 'unknown', 60);
    const contextId = cleanText(raw?.contextId || '', 500);
    const contextRoute = contextId ? routeFromBindingKey(contextId) : null;
    return {
      approvalId,
      source,
      title: cleanText(raw?.title || raw?.toolName || '待审批操作', 240),
      detail: cleanText(raw?.detail || raw?.reason || '', 4000),
      status: approvalStatusLabel(raw?.status),
      createdAt: Number(raw?.createdAt || now()),
      expiresAt: Number(raw?.expiresAt || 0) || undefined,
      ...(contextRoute ? { sessionId: sessionIdFromRoute(contextRoute) } : {}),
    };
  }

  async function listApprovals() {
    const items = [];
    for (const provider of approvalProviders()) {
      try {
        const rows = await provider.list();
        for (const row of Array.isArray(rows) ? rows : []) {
          const normalized = normalizeApproval(row, provider.source);
          if (normalized) items.push(normalized);
        }
      } catch (error) {
        logger.warn('[control-plane] 审批源读取失败：', error instanceof Error ? error.message : String(error));
      }
    }
    return items;
  }

  function sessionIdForKey(bindingKey) {
    const route = routeFromBindingKey(bindingKey);
    return route ? sessionIdFromRoute(route) : '';
  }

  function sessionView(sessionId, bindingKey, binding, approvals, inFlight, recent) {
    const route = routeFromSessionId(sessionId) || routeFromBindingKey(bindingKey, binding);
    if (!route) return null;
    const active = [...inFlight.values()].find((task) => task.bindingKey === bindingKey);
    const last = recent.get(bindingKey);
    const pending = approvals.filter((item) => item.status === 'pending' && item.sessionId === sessionId);
    let status = active ? 'running' : 'idle';
    if (pending.length) status = 'approval';
    if (!active && last && last.ok === false && !pending.length) status = 'failed';
    const updatedAt = binding.updatedAt
      || (last?.completedAt ? new Date(last.completedAt).toISOString() : '')
      || (active?.startedAt ? new Date(active.startedAt).toISOString() : '')
      || '';
    return {
      id: sessionId,
      kind: 'bot-agent',
      platform: route.platform,
      channelType: route.channelType,
      channelId: route.channelId,
      adapterId: route.adapterId || '',
      botName: binding.botName || active?.botName || (route.platform === 'qq' ? 'QQ Bot' : (route.platform === 'wechat' ? '微信 Bot' : 'Agent')),
      title: binding.peerLabel || active?.peerLabel || route.channelId,
      peerLabel: binding.peerLabel || active?.peerLabel || '',
      engine: active?.engine || binding.clientEngine || opts.getDefaultEngine(),
      engineLabel: active?.engineLabel || last?.engineLabel || binding.clientEngine || opts.getDefaultEngine(),
      status,
      memoryMode: memoryModeOf(binding),
      memoryProxy: binding.memoryProxy !== false && memoryModeOf(binding) !== 'bypass',
      shareFacts: memoryModeOf(binding) === 'shared',
      updatedAt,
      activeTask: active ? {
        id: active.id,
        preview: active.preview || '',
        startedAt: active.startedAt,
        trace: Array.isArray(active.trace) ? active.trace.slice(-80) : [],
      } : null,
      lastMessage: last?.reply ? { text: last.reply, at: last.completedAt } : null,
      approvalCount: pending.length,
    };
  }

  async function listSessions() {
    const bindings = opts.sessions.listBindings();
    const inFlight = opts.getInFlight();
    const recent = opts.getRecent();
    const approvals = await listApprovals();
    const keys = new Set([
      ...Object.keys(bindings),
      ...[...inFlight.values()].map((task) => String(task.bindingKey || '')).filter(Boolean),
      ...[...recent.values()].map((task) => String(task.bindingKey || '')).filter(Boolean),
    ]);
    const items = [];
    for (const key of keys) {
      const binding = bindings[key] || {};
      const route = routeFromBindingKey(key, binding);
      if (!route) continue;
      const sessionId = sessionIdFromRoute(route);
      const view = sessionView(sessionId, key, binding, approvals, inFlight, recent);
      if (view) items.push(view);
    }
    const priority = { approval: 3, running: 2, idle: 1, failed: 0 };
    items.sort((left, right) => (priority[right.status] || 0) - (priority[left.status] || 0)
      || String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
    return { ok: true, items, now: now() };
  }

  async function getSession(sessionId) {
    const snapshot = await listSessions();
    return snapshot.items.find((item) => item.id === sessionId) || null;
  }

  function knownRoute(sessionId) {
    const route = routeFromSessionId(sessionId);
    if (!route) return null;
    const key = bindingKeyFromRoute(route);
    const bindings = opts.sessions.listBindings();
    if (bindings[key]) return { route, binding: bindings[key], key };
    const active = [...opts.getInFlight().values()].some((task) => task.bindingKey === key);
    const recent = [...opts.getRecent().values()].some((task) => task.bindingKey === key);
    return active || recent ? { route, binding: {}, key } : null;
  }

  function audit(route, binding, deviceId, action, summary) {
    try {
      opts.sessions.recordAudit({
        platform: route.platform,
        channelType: route.channelType,
        channelId: route.channelId,
        senderId: `mobile:${deviceId || 'unknown'}`,
        roleId: binding.activeRoleId || 'default',
        shareFacts: memoryModeOf(binding) === 'shared',
        action,
        summary: cleanText(summary, 160),
      });
    } catch {
      return undefined;
    }
  }

  function publishSession(sessionId) {
    void getSession(sessionId).then((session) => {
      if (session) publish('session.updated', { session }, sessionId);
    }).catch(() => {});
  }

  function command(sessionId, body, requestId = '') {
    const known = knownRoute(sessionId);
    if (!known) return { status: 404, body: { ok: false, error: 'session_not_found' } };
    const text = cleanText(body?.text);
    if (!text) return { status: 400, body: { ok: false, error: 'command_text_required' } };
    const key = `${sessionId}:${cleanText(requestId || body?.requestId || randomUUID(), 180)}`;
    const current = now();
    for (const [id, entry] of idempotency) {
      if (entry.expiresAt <= current) idempotency.delete(id);
    }
    const cached = idempotency.get(key);
    if (cached) return { status: 202, body: cached.result };

    const taskId = `cmd_${randomUUID()}`;
    const result = { ok: true, accepted: true, taskId, sessionId };
    idempotency.set(key, { expiresAt: current + IDEMPOTENCY_TTL_MS, result });
    publish('command.accepted', { taskId, requestId }, sessionId);
    const env = {
      envelopeId: `remote_${taskId}`,
      platform: known.route.platform,
      adapter: known.route.adapterId || 'mobile-remote',
      adapterId: known.route.adapterId || '',
      officialLevel: 'official',
      channelType: known.route.channelType,
      channelId: known.route.channelId,
      senderId: `mobile:${body?.deviceId || 'unknown'}`,
      botName: known.binding.botName || '',
      peerLabel: known.binding.peerLabel || '',
      isOwner: true,
      trustedRemote: true,
      flightId: taskId,
      text,
      attachments: [],
      replyContext: { msgId: taskId },
      timestampMs: now(),
    };
    setImmediate(() => {
      Promise.resolve(opts.runCommand(env, async () => undefined)).catch((error) => {
        logger.warn('[control-plane] 远程指令执行异常：', error instanceof Error ? error.message : String(error));
        taskFinished({
          bindingKey: known.key,
          taskId,
          state: 'failed',
          error: error instanceof Error ? error.message : String(error),
        });
      });
    });
    audit(known.route, known.binding, body?.deviceId, 'remote:command', text.slice(0, 100));
    return { status: 202, body: result };
  }

  function abort(sessionId, body = {}) {
    const known = knownRoute(sessionId);
    if (!known) return { status: 404, body: { ok: false, error: 'session_not_found' } };
    const requestedTaskId = cleanText(body?.taskId, 180);
    let aborted = 0;
    for (const [taskId, task] of opts.getInFlight()) {
      if (task.bindingKey !== known.key || (requestedTaskId && taskId !== requestedTaskId)) continue;
      const controller = opts.getControllers().get(taskId);
      if (!controller) continue;
      try {
        controller.abort();
        aborted += 1;
        if (Array.isArray(task.trace)) task.trace.push({ at: now(), kind: 'stage', text: '移动端已发送中止指令' });
        publish('thought.delta', { taskId, kind: 'stage', text: '移动端已发送中止指令', at: now() }, sessionId);
      } catch {
        continue;
      }
    }
    audit(known.route, known.binding, body?.deviceId, 'remote:abort', `aborted=${aborted}`);
    return { status: 200, body: { ok: true, aborted } };
  }

  async function setMemoryMode(sessionId, body = {}) {
    const known = knownRoute(sessionId);
    if (!known) return { status: 404, body: { ok: false, error: 'session_not_found' } };
    const mode = cleanText(body?.mode, 20).toLowerCase();
    if (!['shared', 'isolated', 'bypass'].includes(mode)) {
      return { status: 400, body: { ok: false, error: 'invalid_memory_mode' } };
    }
    const updated = opts.sessions.setMemoryMode({
      ...known.route,
      isOwner: true,
    }, mode);
    audit(known.route, updated, body?.deviceId, 'remote:memory-mode', mode);
    const session = await getSession(sessionId);
    if (session) publish('session.updated', { session }, sessionId);
    return { status: 200, body: { ok: true, mode, session } };
  }

  async function resolveApproval(approvalId, body = {}) {
    const id = cleanText(approvalId, 160);
    if (!id) return { status: 400, body: { ok: false, error: 'approval_id_required' } };
    const decision = approvalStatusLabel(body?.decision);
    if (decision !== 'approved' && decision !== 'rejected') {
      return { status: 400, body: { ok: false, error: 'decision_must_be_allow_or_deny' } };
    }
    const source = cleanText(body?.source, 60);
    const providers = approvalProviders().filter((provider) => !source || provider.source === source);
    let matched = null;
    for (const provider of providers) {
      try {
        const rows = await provider.list();
        const row = (Array.isArray(rows) ? rows : []).find((item) => String(item?.approvalId || item?.id || '') === id);
        if (row) {
          matched = { provider, row };
          break;
        }
      } catch {
        continue;
      }
    }
    if (!matched) return { status: 404, body: { ok: false, error: 'approval_not_found' } };
    const outcome = await matched.provider.resolve({
      approvalId: id,
      decision: decision === 'approved' ? 'approve' : 'reject',
      actorId: `mobile:${body?.deviceId || 'unknown'}`,
    });
    if (!outcome?.ok) {
      return { status: outcome?.status || 409, body: { ok: false, error: outcome?.error || 'approval_already_resolved' } };
    }
    const approval = normalizeApproval({
      ...matched.row,
      status: decision,
    }, matched.provider.source);
    publish('approval.resolved', { approval }, approval?.sessionId || '');
    return { status: 200, body: { ok: true, status: decision, approval } };
  }

  function notifyApprovalEvent(event) {
    if (!event || !event.approval) return;
    const approval = normalizeApproval(event.approval, event.approval.source);
    if (!approval) return;
    const type = event.type === 'approval.resolved' ? 'approval.resolved' : 'approval.requested';
    publish(type, { approval }, approval.sessionId || '');
  }

  function taskStarted(input) {
    const sessionId = sessionIdForKey(input.bindingKey);
    if (!sessionId) return;
    publish('task.started', {
      taskId: input.taskId,
      engineLabel: input.engineLabel || '',
      preview: input.preview || '',
      text: input.preview || '',
      startedAt: input.startedAt || now(),
    }, sessionId);
    publishSession(sessionId);
  }

  function taskTrace(input) {
    const sessionId = sessionIdForKey(input.bindingKey);
    if (!sessionId) return;
    publish('thought.delta', {
      taskId: input.taskId,
      kind: input.kind || 'thought',
      text: cleanText(input.text, 4000),
      at: input.at || now(),
    }, sessionId);
  }

  function taskFinished(input) {
    const sessionId = sessionIdForKey(input.bindingKey);
    if (!sessionId) return;
    if (input.reply) {
      publish('assistant.message', {
        taskId: input.taskId,
        text: cleanText(input.reply, 20_000),
        at: now(),
      }, sessionId);
    }
    const state = input.state || (input.ok ? 'completed' : 'failed');
    const eventType = state === 'completed'
      ? 'task.completed'
      : (state === 'aborted'
        ? 'task.aborted'
        : (state === 'waiting_approval' ? 'task.waiting' : 'task.failed'));
    publish(eventType, {
      taskId: input.taskId,
      ok: state === 'completed',
      error: cleanText(input.error || '', 1000),
    }, sessionId);
    publishSession(sessionId);
  }

  async function stream(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    res.flushHeaders?.();
    const writeEvent = (event) => res.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`);
    const lastEventId = Number(req.headers['last-event-id'] || 0);
    const oldest = events[0] ? Number(events[0].id) : 0;
    const replay = Number.isFinite(lastEventId) && lastEventId > 0 && oldest > 0 && lastEventId >= oldest - 1;
    if (replay) {
      for (const event of events) {
        if (Number(event.id) > lastEventId) writeEvent(event);
      }
    } else {
      const snapshot = {
        v: 1,
        id: String(sequence),
        type: 'snapshot',
        sessionId: '',
        ts: now(),
        data: {
          sessions: (await listSessions()).items,
          approvals: await listApprovals(),
        },
      };
      res.write(`id: ${snapshot.id}\ndata: ${JSON.stringify(snapshot)}\n\n`);
    }
    const client = {
      write: (frame) => res.write(frame),
      end: () => res.end(),
    };
    subscribers.add(client);
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 15_000);
    heartbeat.unref?.();
    res.on('close', () => {
      clearInterval(heartbeat);
      subscribers.delete(client);
    });
  }

  return {
    listSessions,
    listApprovals,
    command,
    abort,
    setMemoryMode,
    resolveApproval,
    notifyApprovalEvent,
    taskStarted,
    taskTrace,
    taskFinished,
    stream,
    publish,
  };
}
