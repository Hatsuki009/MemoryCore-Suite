// @ts-check

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {'queued' | 'planning' | 'running' | 'waiting_confirm' | 'waiting_ack' | 'completed' | 'failed'} HandoffState
 *
 * @typedef {object} HandoffConfirmRecord
 * @property {string} confirmCode
 * @property {string} confirmPrompt
 * @property {string} actionType
 * @property {string} requesterId
 * @property {string} requestedAt
 * @property {string} expiresAt
 * @property {'pending' | 'approved' | 'rejected' | 'expired'} status
 * @property {string} [decidedAt]
 * @property {string} [decidedBy]
 *
 * @typedef {object} HandoffEvent
 * @property {number} seq
 * @property {string} at
 * @property {string} type
 * @property {string} message
 * @property {string} [handId]
 * @property {string} [stepId]
 * @property {Record<string, any>} [detail]
 *
 * @typedef {object} HandoffTaskRecord
 * @property {string} taskId
 * @property {string} sessionId
 * @property {string} instruction
 * @property {string} cwd
 * @property {string} preferredHand
 * @property {string} budgetTier
 * @property {string} scope
 * @property {string} createdAt
 * @property {Record<string, any>} [plan]
 *
 * @typedef {object} HandoffStatusRecord
 * @property {string} taskId
 * @property {string} sessionId
 * @property {HandoffState} state
 * @property {number} seq
 * @property {string} updatedAt
 * @property {string | null} currentHandId
 * @property {string} activeStep
 * @property {HandoffConfirmRecord | null} [pendingConfirm]
 * @property {HandoffEvent[]} progress
 *
 * @typedef {object} HandoffResultRecord
 * @property {string} taskId
 * @property {boolean} ok
 * @property {string | null} handId
 * @property {string} routeReason
 * @property {boolean} degraded
 * @property {string[]} fallbackChain
 * @property {string} summary
 * @property {string} output
 * @property {string} thought
 * @property {string} content
 * @property {string[]} artifacts
 * @property {string[]} artifactNames
 * @property {{ attempted: number, written: number }} memoryFeedback
 * @property {number} latencyMs
 * @property {string} completedAt
 * @property {boolean} [awaitingAck]
 * @property {string} [error]
 */

const MAX_PROGRESS_EVENTS = 200;

function nowIso() {
  return new Date().toISOString();
}

/**
 * @param {string} taskId
 */
export function sanitizeTaskId(taskId) {
  const cleaned = String(taskId ?? '').trim().replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error(`非法的 taskId：${taskId}`);
  }
  return cleaned.slice(0, 96);
}

/**
 * @param {unknown} artifacts
 * @returns {{ paths: string[], names: string[] }}
 */
function normalizeArtifacts(artifacts) {
  /** @type {string[]} */
  const paths = [];
  const seen = new Set();
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    const raw = typeof item === 'string'
      ? item
      : (item && typeof item === 'object' && typeof /** @type {Record<string, any>} */ (item).path === 'string'
        ? /** @type {Record<string, any>} */ (item).path
        : '');
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    paths.push(trimmed);
  }
  const names = paths.map((filePath) => path.basename(filePath));
  return { paths, names };
}

/**
 * @param {string} text
 * @param {number} maxLen
 */
function summarizeText(text, maxLen = 180) {
  const compact = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, Math.max(0, maxLen - 1))}…`;
}

/**
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const payload = JSON.stringify(data, null, 2);
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, payload, 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, payload, 'utf8');
  }
}

/**
 * @template T
 * @param {string} filePath
 * @returns {T | null}
 */
function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    return /** @type {T} */ (JSON.parse(readFileSync(filePath, 'utf8')));
  } catch {
    return null;
  }
}

/**
 * 统一异步任务信箱（`.handoff/<taskId>/`：`task.json`、`status.json`、`result.json`）。
 * 支持状态持久化、断线重连按序号（`afterSeq`）拉取增量进度与最终汇总。
 *
 * @param {{ root?: string, now?: () => string }} [input]
 */
export function createHandoffStore(input = {}) {
  const baseDir = path.resolve(input.root || process.cwd(), '.handoff');
  const now = input.now ?? nowIso;

  /**
   * @param {string} taskId
   */
  function taskDir(taskId) {
    return path.join(baseDir, sanitizeTaskId(taskId));
  }

  /**
   * @param {string} taskId
   */
  function filesFor(taskId) {
    const dir = taskDir(taskId);
    return {
      dir,
      taskFile: path.join(dir, 'task.json'),
      statusFile: path.join(dir, 'status.json'),
      resultFile: path.join(dir, 'result.json'),
    };
  }

  return {
    root: baseDir,
    filesFor,

    /**
     * @param {{
     *   taskId: string,
     *   sessionId?: string,
     *   instruction: string,
     *   cwd?: string,
     *   preferredHand?: string,
     *   budgetTier?: string,
     *   scope?: string,
     *   plan?: Record<string, any>
     * }} taskInput
     */
    createTask(taskInput) {
      const safeId = sanitizeTaskId(taskInput.taskId);
      const files = filesFor(safeId);
      const timestamp = now();
      /** @type {HandoffTaskRecord} */
      const taskRecord = {
        taskId: safeId,
        sessionId: String(taskInput.sessionId ?? 'default'),
        instruction: String(taskInput.instruction ?? ''),
        cwd: String(taskInput.cwd ?? ''),
        preferredHand: String(taskInput.preferredHand ?? 'auto'),
        budgetTier: String(taskInput.budgetTier ?? 'fast'),
        scope: String(taskInput.scope ?? 'default'),
        createdAt: timestamp,
        ...(taskInput.plan ? { plan: taskInput.plan } : {}),
      };
      /** @type {HandoffStatusRecord} */
      const statusRecord = {
        taskId: safeId,
        sessionId: taskRecord.sessionId,
        state: 'queued',
        seq: 1,
        updatedAt: timestamp,
        currentHandId: null,
        activeStep: '',
        progress: [
          {
            seq: 1,
            at: timestamp,
            type: 'queued',
            message: '任务已入箱，等待规划与调度',
          },
        ],
      };
      writeJsonAtomic(files.taskFile, taskRecord);
      writeJsonAtomic(files.statusFile, statusRecord);
      return { task: taskRecord, status: statusRecord, files };
    },

    /**
     * @param {string} taskId
     * @param {Record<string, any>} plan
     */
    setPlan(taskId, plan) {
      const files = filesFor(taskId);
      const task = readJsonSafe(files.taskFile);
      if (!task) return null;
      const updated = { ...task, plan };
      writeJsonAtomic(files.taskFile, updated);
      return updated;
    },

    /**
     * @param {string} taskId
     * @param {{
     *   state?: HandoffState,
     *   type: string,
     *   message: string,
     *   handId?: string | null,
     *   stepId?: string,
     *   detail?: Record<string, any>
     * }} eventInput
     */
    appendEvent(taskId, eventInput) {
      const files = filesFor(taskId);
      /** @type {HandoffStatusRecord | null} */
      let status = readJsonSafe(files.statusFile);
      const timestamp = now();
      if (!status) {
        status = {
          taskId: sanitizeTaskId(taskId),
          sessionId: 'default',
          state: 'running',
          seq: 0,
          updatedAt: timestamp,
          currentHandId: null,
          activeStep: '',
          progress: [],
        };
      }
      const nextSeq = Number(status.seq || 0) + 1;
      /** @type {HandoffEvent} */
      const event = {
        seq: nextSeq,
        at: timestamp,
        type: String(eventInput.type || 'progress'),
        message: String(eventInput.message || ''),
        ...(eventInput.handId ? { handId: String(eventInput.handId) } : {}),
        ...(eventInput.stepId ? { stepId: String(eventInput.stepId) } : {}),
        ...(eventInput.detail ? { detail: eventInput.detail } : {}),
      };
      status.seq = nextSeq;
      status.updatedAt = timestamp;
      if (eventInput.state) status.state = eventInput.state;
      if (eventInput.handId !== undefined) status.currentHandId = eventInput.handId;
      if (eventInput.stepId !== undefined) status.activeStep = eventInput.stepId;
      status.progress.push(event);
      if (status.progress.length > MAX_PROGRESS_EVENTS) {
        status.progress.splice(0, status.progress.length - MAX_PROGRESS_EVENTS);
      }
      writeJsonAtomic(files.statusFile, status);
      return { event, status };
    },

    /**
     * @param {string} taskId
     * @param {Record<string, any>} resultInput
     */
    completeTask(taskId, resultInput) {
      const safeId = sanitizeTaskId(taskId);
      const files = filesFor(safeId);
      const timestamp = now();
      const { paths, names } = normalizeArtifacts(resultInput.artifacts);
      const content = String(resultInput.content ?? resultInput.output ?? '').trim();
      const thought = String(resultInput.thought ?? '').trim();
      const summary = summarizeText(
        resultInput.summary || content || resultInput.error || (resultInput.ok ? '任务已完成' : '任务执行失败'),
      );
      const awaitingAck = resultInput.awaitingAck === true;
      /** @type {HandoffResultRecord} */
      const resultRecord = {
        taskId: safeId,
        ok: Boolean(resultInput.ok),
        handId: resultInput.handId ? String(resultInput.handId) : null,
        routeReason: String(resultInput.routeReason ?? ''),
        degraded: Boolean(resultInput.degraded),
        fallbackChain: Array.isArray(resultInput.fallbackChain)
          ? resultInput.fallbackChain.map((item) => String(item))
          : [],
        summary,
        output: String(resultInput.output ?? ''),
        thought,
        content,
        artifacts: paths,
        artifactNames: names,
        memoryFeedback: {
          attempted: Number(resultInput.memoryFeedback?.attempted ?? 0),
          written: Number(resultInput.memoryFeedback?.written ?? 0),
        },
        latencyMs: Number(resultInput.latencyMs ?? 0),
        completedAt: timestamp,
        ...(awaitingAck ? { awaitingAck: true } : {}),
        ...(resultInput.error ? { error: String(resultInput.error) } : {}),
      };
      writeJsonAtomic(files.resultFile, resultRecord);

      /** @type {HandoffState} */
      const nextState = awaitingAck ? 'waiting_ack' : (resultRecord.ok ? 'completed' : 'failed');
      this.appendEvent(safeId, {
        state: nextState,
        type: awaitingAck ? 'waiting_ack' : (resultRecord.ok ? 'completed' : 'failed'),
        handId: resultRecord.handId,
        message: awaitingAck
          ? '已派发到桌面原生客户端，等待回执确认'
          : (resultRecord.ok ? '任务已完成并汇总结果' : `任务失败：${resultRecord.error || '未知错误'}`),
      });
      return resultRecord;
    },

    /**
     * 挂起任务进入高危人工确认门禁（waiting_confirm），默认 5 分钟超时自动取消（fail-closed）。
     *
     * @param {string} taskId
     * @param {{
     *   confirmPrompt: string,
     *   actionType?: string,
     *   requesterId?: string,
     *   confirmCode?: string,
     *   ttlMs?: number
     * }} input
     */
    requestConfirm(taskId, input) {
      const safeId = sanitizeTaskId(taskId);
      const files = filesFor(safeId);
      /** @type {HandoffStatusRecord | null} */
      let status = readJsonSafe(files.statusFile);
      if (!status) throw new Error(`任务不存在：${taskId}`);
      const requestedAt = now();
      const ttlMs = Math.max(1000, Math.min(3600_000, Number(input?.ttlMs ?? 300_000)));
      const expiresAt = new Date(Date.parse(requestedAt) + ttlMs).toISOString();
      const rawCode = String(input?.confirmCode ?? '')
        .replace(/^#/, '')
        .trim()
        .toUpperCase();
      const confirmCode = rawCode || Math.random().toString(16).slice(2, 5).toUpperCase().padStart(3, '0');
      /** @type {HandoffConfirmRecord} */
      const pendingConfirm = {
        confirmCode,
        confirmPrompt: String(input?.confirmPrompt || '即将执行高危操作，请确认是否放行'),
        actionType: String(input?.actionType || 'high_risk'),
        requesterId: String(input?.requesterId || ''),
        requestedAt,
        expiresAt,
        status: 'pending',
      };
      status.pendingConfirm = pendingConfirm;
      writeJsonAtomic(files.statusFile, status);
      this.appendEvent(safeId, {
        state: 'waiting_confirm',
        type: 'waiting_confirm',
        message: `${pendingConfirm.confirmPrompt}（确认码 #${confirmCode}）`,
        detail: { confirmCode, actionType: pendingConfirm.actionType, expiresAt },
      });
      return pendingConfirm;
    },

    /**
     * 处理高危动作确认（approve / reject），严格校验确认码、发起人身份与过期时间（fail-closed）。
     *
     * @param {string} taskId
     * @param {{
     *   decision: 'approve' | 'reject',
     *   confirmCode?: string,
     *   actorId?: string,
     *   bypassActorCheck?: boolean
     * }} payload
     */
    confirmTask(taskId, payload) {
      const safeId = sanitizeTaskId(taskId);
      const files = filesFor(safeId);
      /** @type {HandoffStatusRecord | null} */
      const status = readJsonSafe(files.statusFile);
      if (!status) return { ok: false, code: 'NOT_FOUND', error: `任务不存在：${taskId}` };
      const pending = status.pendingConfirm;
      if (status.state !== 'waiting_confirm' || !pending || pending.status !== 'pending') {
        return { ok: false, code: 'NOT_PENDING', error: '当前任务不处于待确认状态' };
      }

      const currentMs = Date.parse(now());
      const expiresMs = Date.parse(pending.expiresAt);
      if (Number.isFinite(currentMs) && Number.isFinite(expiresMs) && currentMs > expiresMs) {
        pending.status = 'expired';
        pending.decidedAt = now();
        writeJsonAtomic(files.statusFile, status);
        this.completeTask(safeId, { ok: false, error: 'confirm_timeout: 高危确认超时，任务已自动取消' });
        return { ok: false, code: 'EXPIRED', expired: true, error: '确认已超时，任务已自动取消' };
      }

      const decision = payload?.decision === 'approve' ? 'approve' : (payload?.decision === 'reject' ? 'reject' : '');
      if (!decision) {
        return { ok: false, code: 'BAD_DECISION', error: 'decision 必须是 approve 或 reject' };
      }

      const suppliedCode = String(payload?.confirmCode ?? '').replace(/^#/, '').trim().toUpperCase();
      if (!suppliedCode || suppliedCode !== pending.confirmCode) {
        return { ok: false, code: 'BAD_CODE', error: '确认码不匹配' };
      }

      const actorId = String(payload?.actorId ?? '').trim();
      if (!payload?.bypassActorCheck && pending.requesterId && actorId !== pending.requesterId) {
        return { ok: false, code: 'FORBIDDEN_ACTOR', error: '仅任务发起人或本地控制台有权确认该高危操作' };
      }

      pending.status = decision === 'approve' ? 'approved' : 'rejected';
      pending.decidedAt = now();
      pending.decidedBy = actorId || 'console';
      writeJsonAtomic(files.statusFile, status);

      if (decision === 'approve') {
        const out = this.appendEvent(safeId, {
          state: 'running',
          type: 'confirm_approved',
          message: `已确认放行高危操作（#${pending.confirmCode}）`,
          detail: { decidedBy: pending.decidedBy },
        });
        return { ok: true, decision: 'approve', status: out.status };
      }

      const result = this.completeTask(safeId, {
        ok: false,
        error: `用户拒绝高危操作确认（#${pending.confirmCode}）`,
      });
      return { ok: true, decision: 'reject', result };
    },

    /**
     * 接收桌面原生客户端或外部确认回执，将 waiting_ack 任务收口为 completed/failed。
     *
     * @param {string} taskId
     * @param {{ ok?: boolean, output?: string, content?: string, artifacts?: unknown[], error?: string }} payload
     */
    ackTask(taskId, payload = {}) {
      const safeId = sanitizeTaskId(taskId);
      const existing = this.getTask(safeId);
      if (!existing) throw new Error(`任务不存在：${taskId}`);
      const ok = payload.ok !== false;
      const prev = existing.result;
      return this.completeTask(safeId, {
        ...(prev || {}),
        ok,
        awaitingAck: false,
        output: payload.output ?? payload.content ?? prev?.output ?? '已收到桌面客户端回执确认',
        content: payload.content ?? payload.output ?? prev?.content ?? '已收到桌面客户端回执确认',
        artifacts: payload.artifacts ?? prev?.artifacts ?? [],
        error: ok ? '' : String(payload.error || '回执确认失败'),
      });
    },

    /**
     * 按任务 ID 读取信箱快照；传入 `afterSeq` 时只返回增量进度事件（适合弱网/手机端断线重连）。
     *
     * @param {string} taskId
     * @param {{ afterSeq?: number }} [options]
     */
    getTask(taskId, options = {}) {
      let safeId;
      try {
        safeId = sanitizeTaskId(taskId);
      } catch {
        return null;
      }
      const files = filesFor(safeId);
      /** @type {HandoffTaskRecord | null} */
      const task = readJsonSafe(files.taskFile);
      /** @type {HandoffStatusRecord | null} */
      let status = readJsonSafe(files.statusFile);
      /** @type {HandoffResultRecord | null} */
      let result = readJsonSafe(files.resultFile);
      if (!task && !status && !result) return null;

      if (
        status &&
        status.state === 'waiting_confirm' &&
        status.pendingConfirm &&
        status.pendingConfirm.status === 'pending'
      ) {
        const currentMs = Date.parse(now());
        const expiresMs = Date.parse(status.pendingConfirm.expiresAt);
        if (Number.isFinite(currentMs) && Number.isFinite(expiresMs) && currentMs > expiresMs) {
          status.pendingConfirm.status = 'expired';
          status.pendingConfirm.decidedAt = now();
          writeJsonAtomic(files.statusFile, status);
          result = this.completeTask(safeId, { ok: false, error: 'confirm_timeout: 高危确认超时，任务已自动取消' });
          status = readJsonSafe(files.statusFile);
        }
      }

      const afterSeq = Number.isFinite(Number(options.afterSeq)) ? Number(options.afterSeq) : 0;
      const allEvents = Array.isArray(status?.progress) ? status.progress : [];
      const events = afterSeq > 0 ? allEvents.filter((event) => event.seq > afterSeq) : allEvents;

      return {
        taskId: safeId,
        task,
        status,
        events,
        nextSeq: Number(status?.seq ?? 0),
        result,
        mobileSummary: {
          taskId: safeId,
          sessionId: task?.sessionId || status?.sessionId || 'default',
          state: status?.state || (result?.ok ? 'completed' : 'queued'),
          instructionPreview: summarizeText(task?.instruction || '', 100),
          handId: result?.handId || status?.currentHandId || null,
          summary: result?.summary || (allEvents[allEvents.length - 1]?.message ?? ''),
          artifactNames: result?.artifactNames || [],
          ...(status?.pendingConfirm && status.pendingConfirm.status === 'pending'
            ? { pendingConfirm: status.pendingConfirm }
            : {}),
          updatedAt: status?.updatedAt || result?.completedAt || task?.createdAt || '',
          seq: Number(status?.seq ?? 0),
        },
      };
    },

    /**
     * 列出最近任务（返回手机端无需电脑绝对路径即可阅读的摘要快照）。
     *
     * @param {{ sessionId?: string, limit?: number }} [options]
     */
    listTasks(options = {}) {
      if (!existsSync(baseDir)) return [];
      const sessionFilter = String(options.sessionId ?? '').trim();
      const limit = Math.max(1, Math.min(100, Number(options.limit ?? 30)));
      const entries = readdirSync(baseDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
      const rows = [];
      for (const entry of entries) {
        const snapshot = this.getTask(entry.name);
        if (!snapshot) continue;
        if (sessionFilter && snapshot.mobileSummary.sessionId !== sessionFilter) continue;
        rows.push(snapshot.mobileSummary);
      }
      rows.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return rows.slice(0, limit);
    },
  };
}
