// @ts-check
import { randomUUID } from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const MAX_RECORDS = 128;

/**
 * 通用工作台 / Codex CLI 高危操作审批源（写文件、高危命令等）。
 * 完全复用远程控制台通用审批结构：approvalId / source / title / detail / status。
 *
 * @param {{
 *   source?: string,
 *   timeoutMs?: number,
 *   now?: () => number,
 *   onEvent?: (event: { type: 'approval.requested' | 'approval.resolved', approval: Record<string, any> }) => void,
 * }} [opts]
 */
export function createWorkspaceApprovalProvider(opts = {}) {
  const defaultSource = String(opts.source || 'codex').trim() || 'codex';
  const defaultTimeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const now = opts.now || Date.now;
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};

  /** @type {Map<string, { record: Record<string, any>, timer: ReturnType<typeof setTimeout> | null }>} */
  const records = new Map();

  function prune() {
    if (records.size <= MAX_RECORDS) return;
    for (const [id, entry] of records) {
      if (entry.record.status !== 'pending') {
        if (entry.timer) clearTimeout(entry.timer);
        records.delete(id);
        if (records.size <= MAX_RECORDS) break;
      }
    }
  }

  function snapshot(record) {
    return { ...record };
  }

  function expire(approvalId) {
    const entry = records.get(approvalId);
    if (!entry || entry.record.status !== 'pending') return;
    entry.timer = null;
    entry.record.status = 'expired';
    entry.record.resolvedAt = now();
    onEvent({ type: 'approval.resolved', approval: snapshot(entry.record) });
  }

  /**
   * 发起一条新的工作台/Codex 审批请求。
   * @param {{ title?: string, detail?: string, source?: string, sessionId?: string, timeoutMs?: number }} input
   */
  function request(input = {}) {
    const title = String(input.title || '').trim().slice(0, 200);
    if (!title) return { ok: false, status: 400, error: 'approval_title_required' };
    const approvalId = `ws_${randomUUID()}`;
    const createdAt = now();
    const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.min(Number(input.timeoutMs), 30 * 60 * 1000)
      : defaultTimeoutMs;
    const record = {
      approvalId,
      source: String(input.source || defaultSource).trim().slice(0, 40) || defaultSource,
      sessionId: String(input.sessionId || '').trim().slice(0, 160),
      title,
      detail: String(input.detail || '').trim().slice(0, 2000),
      status: 'pending',
      createdAt,
      expiresAt: createdAt + timeoutMs,
      resolvedAt: null,
      actorId: '',
    };
    const timer = setTimeout(() => expire(approvalId), timeoutMs);
    timer.unref?.();
    records.set(approvalId, { record, timer });
    prune();
    onEvent({ type: 'approval.requested', approval: snapshot(record) });
    return { ok: true, status: 201, approval: snapshot(record) };
  }

  function list() {
    const out = [];
    for (const entry of records.values()) out.push(snapshot(entry.record));
    return out;
  }

  function get(approvalId) {
    const entry = records.get(String(approvalId || ''));
    return entry ? snapshot(entry.record) : null;
  }

  function resolve(input = {}) {
    const id = String(input.approvalId || '').trim();
    const entry = records.get(id);
    if (!entry) return { ok: false, status: 404, error: 'approval_not_found' };
    if (entry.record.status !== 'pending') {
      return { ok: false, status: 409, error: 'approval_already_resolved', approval: snapshot(entry.record) };
    }
    const raw = String(input.decision || '').toLowerCase();
    const status = (raw === 'approve' || raw === 'allow' || raw === 'approved')
      ? 'approved'
      : ((raw === 'reject' || raw === 'deny' || raw === 'rejected') ? 'rejected' : '');
    if (!status) return { ok: false, status: 400, error: 'invalid_decision' };
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.record.status = status;
    entry.record.resolvedAt = now();
    entry.record.actorId = String(input.actorId || '').slice(0, 120);
    onEvent({ type: 'approval.resolved', approval: snapshot(entry.record) });
    return { ok: true, status: 200, decision: status, approval: snapshot(entry.record) };
  }

  function dispose() {
    for (const entry of records.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    records.clear();
  }

  return {
    source: defaultSource,
    request,
    list,
    get,
    resolve,
    dispose,
  };
}
