// @ts-check

/**
 * @typedef {'fast' | 'balanced' | 'deep'} CostTier
 *
 * @typedef {object} TaskEnvelope
 * @property {string} taskId
 * @property {string} instruction
 * @property {string} sessionId
 * @property {string} scope
 * @property {string} preferredHand
 * @property {CostTier} budgetTier
 * @property {boolean} dryRun
 * @property {string} [personaId]
 * @property {boolean} [shareFacts]
 * @property {string} [sessionTag]
 * @property {string} [requesterId]
 * @property {string[]} [requireConfirmFor]
 * @property {boolean} [confirmApproved]
 *
 * @typedef {object} HandResult
 * @property {boolean} ok
 * @property {string} [output]
 * @property {unknown[]} [artifacts]
 * @property {Array<string | Record<string, any>>} [memorySuggestions]
 * @property {boolean} [degraded]
 * @property {boolean} [awaitingAck]
 * @property {string} [error]
 *
 * @typedef {object} HandAdapter
 * @property {string} id
 * @property {CostTier} costTier
 * @property {string[]} capabilities
 * @property {() => Promise<{ ok: boolean, error?: string, [key: string]: any }>} health
 * @property {(task: TaskEnvelope, ctx?: Record<string, any>) => Promise<HandResult>} execute
 *
 * @typedef {object} ResultEnvelope
 * @property {boolean} ok
 * @property {string} taskId
 * @property {string | null} handId
 * @property {string} routeReason
 * @property {boolean} degraded
 * @property {string[]} fallbackChain
 * @property {string} output
 * @property {unknown[]} artifacts
 * @property {{ attempted: number, written: number }} memoryFeedback
 * @property {number} latencyMs
 * @property {boolean} [awaitingAck]
 * @property {boolean} [awaitingConfirm]
 * @property {Record<string, any>} [pendingConfirm]
 * @property {Record<string, any>} [plan]
 * @property {Array<Record<string, any>>} [stepResults]
 * @property {string} [memoryContext]
 * @property {string} [error]
 */

const COST_ORDER = /** @type {const} */ ({ fast: 0, balanced: 1, deep: 2 });

const DEEP_PATTERNS = [
  /架构|系统设计|多文件|跨文件|深度推理|复杂重构|技术方案|根因分析|全局分析/i,
  /\b(architecture|multi[- ]?file|multiple files|codebase|deep reasoning|complex refactor|root cause|system design)\b/i,
];

/**
 * @param {unknown} value
 * @returns {value is CostTier}
 */
function isCostTier(value) {
  return value === 'fast' || value === 'balanced' || value === 'deep';
}

/**
 * @param {Partial<TaskEnvelope>} [input]
 * @returns {TaskEnvelope}
 */
export function normalizeTaskEnvelope(input = {}) {
  const instruction = String(input.instruction ?? '').trim();
  if (!instruction) throw new Error('instruction 必须是非空字符串');
  const budgetTier = isCostTier(input.budgetTier) ? input.budgetTier : 'fast';
  return {
    taskId: String(input.taskId ?? `tsk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`),
    instruction,
    sessionId: String(input.sessionId ?? 'default'),
    scope: String(input.scope ?? 'default'),
    preferredHand: String(input.preferredHand ?? 'auto').trim() || 'auto',
    budgetTier,
    dryRun: Boolean(input.dryRun),
    ...(typeof input.personaId === 'string' && input.personaId.trim() ? { personaId: input.personaId.trim() } : {}),
    ...(typeof input.shareFacts === 'boolean' ? { shareFacts: input.shareFacts } : {}),
    ...(typeof input.sessionTag === 'string' && input.sessionTag.trim() ? { sessionTag: input.sessionTag.trim() } : {}),
    ...(typeof input.requesterId === 'string' && input.requesterId.trim() ? { requesterId: input.requesterId.trim() } : {}),
    ...(Array.isArray(input.requireConfirmFor) ? { requireConfirmFor: input.requireConfirmFor.map((x) => String(x)) } : {}),
    ...(input.confirmApproved === true ? { confirmApproved: true } : {}),
  };
}

export const DEFAULT_REQUIRE_CONFIRM_FOR = Object.freeze([
  'delete_file',
  'shell_destructive',
  'git_push',
  'external_send',
  'overwrite_outside_workspace',
]);

/** @type {Array<{ type: string, label: string, pattern: RegExp }>} */
const HIGH_RISK_RULES = [
  {
    type: 'delete_file',
    label: '删除/清空文件或目录',
    pattern: /(?:\brm\s+-[a-z]*r[a-z]*f|\bremove-item\b[^\n]*-recurse|\bdel\s+\/s\b|\bdrop\s+table\b|(?:彻底|批量|强制)?(?:删除|清空)(?:整个)?(?:目录|文件夹|文件|缓存|数据库))/i,
  },
  {
    type: 'git_push',
    label: 'Git 推送或公开发版',
    pattern: /(?:\bgit\s+push\b|\bnpm\s+publish\b|强制推送|推送到远程|公开发版)/i,
  },
  {
    type: 'shell_destructive',
    label: '高危系统/进程控制命令',
    pattern: /(?:\bstop-process\b|\btaskkill\s+\/f\b|\bshutdown\b|\brestart-computer\b|\breg\s+delete\b|\bformat\s+[a-z]:)/i,
  },
  {
    type: 'external_send',
    label: '对外群发或发送外部消息',
    pattern: /(?:群发消息|群发邮件|外发给|公开推送到)/i,
  },
  {
    type: 'overwrite_outside_workspace',
    label: '覆写受保护或工作区外文件',
    pattern: /(?:(?:修改|覆写|覆盖|清空)\s*SOUL\.md|(?:覆盖|覆写)\s*C:\\)/i,
  },
];

/**
 * 识别高危动作指令，命中 requireConfirmFor 时返回确认提示元数据。
 *
 * @param {string} instruction
 * @param {string[]} [requireConfirmFor]
 * @returns {{ matched: boolean, actionType?: string, confirmPrompt?: string }}
 */
export function detectHighRiskAction(instruction, requireConfirmFor) {
  const text = String(instruction ?? '').trim();
  if (!text) return { matched: false };
  const enabled = new Set(
    Array.isArray(requireConfirmFor) && requireConfirmFor.length > 0
      ? requireConfirmFor
      : DEFAULT_REQUIRE_CONFIRM_FOR,
  );
  for (const rule of HIGH_RISK_RULES) {
    if (!enabled.has(rule.type)) continue;
    if (rule.pattern.test(text)) {
      const preview = text.length > 80 ? `${text.slice(0, 79)}…` : text;
      return {
        matched: true,
        actionType: rule.type,
        confirmPrompt: `检测到高危操作（${rule.label}）：「${preview}」，是否放行？`,
      };
    }
  }
  return { matched: false };
}

/**
 * @param {string} instruction
 * @param {CostTier} [budgetTier]
 */
export function inferRoute(instruction, budgetTier = 'fast') {
  if (budgetTier === 'deep') {
    return { tier: /** @type {CostTier} */ ('deep'), reason: 'budget-deep' };
  }
  if (DEEP_PATTERNS.some((pattern) => pattern.test(instruction))) {
    return { tier: /** @type {CostTier} */ ('deep'), reason: 'task-complexity-deep' };
  }
  if (budgetTier === 'balanced') {
    return { tier: /** @type {CostTier} */ ('balanced'), reason: 'budget-balanced' };
  }
  return { tier: /** @type {CostTier} */ ('fast'), reason: 'default-fast-path' };
}

/**
 * @param {unknown} error
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/**
 * @template T
 * @param {Promise<T>} promise
 * @param {number} timeoutMs
 * @param {string} label
 * @returns {Promise<T>}
 */
async function withTimeout(promise, timeoutMs, label) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} 超时（${timeoutMs}ms）`)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * @param {HandAdapter} hand
 * @param {CostTier} tier
 */
function tierDistance(hand, tier) {
  return Math.abs(COST_ORDER[hand.costTier] - COST_ORDER[tier]);
}

/**
 * @param {HandAdapter[]} hands
 * @param {HandAdapter} first
 * @param {boolean} allowFastFallbackToDeep
 */
function makeFallbackChain(hands, first, allowFastFallbackToDeep) {
  const candidates = first.costTier === 'fast' && !allowFastFallbackToDeep
    ? hands.filter((hand) => hand.costTier !== 'deep')
    : hands;
  return [
    first,
    ...candidates
      .filter((hand) => hand.id !== first.id)
      .sort((a, b) => tierDistance(a, first.costTier) - tierDistance(b, first.costTier)),
  ];
}

/**
 * @param {Set<string>} seen
 * @param {string} id
 */
function isDuplicateHandId(seen, id) {
  if (seen.has(id)) return true;
  seen.add(id);
  return false;
}

/**
 * @param {string | null} taskId
 * @param {string} output
 * @param {string} routeReason
 * @param {string[]} fallbackChain
 * @param {string} error
 * @param {number} startedAt
 * @returns {ResultEnvelope}
 */
function failureResult(taskId, output, routeReason, fallbackChain, error, startedAt) {
  return {
    ok: false,
    taskId: taskId ?? '',
    handId: null,
    routeReason,
    degraded: false,
    fallbackChain,
    output,
    artifacts: [],
    memoryFeedback: { attempted: 0, written: 0 },
    latencyMs: Math.round(performance.now() - startedAt),
    error,
  };
}

/**
 * @param {{
 *   hands: HandAdapter[],
 *   allowFastFallbackToDeep?: boolean,
 *   healthTimeoutMs?: number,
 *   executeTimeoutMs?: number,
 *   planner?: { plan: (task: TaskEnvelope, ctx?: Record<string, any>) => Promise<import('./planner.mjs').TaskPlan> } | null,
 *   memoryRecall?: ((input: {
 *     query: string,
 *     sessionId: string,
 *     task: TaskEnvelope
 *   }) => Promise<{ ok?: boolean, summary?: string, items?: Array<Record<string, any>> }>) | null,
 *   autoMemoryFeedback?: boolean,
 *   memoryFeedback?: ((input: {
 *     suggestions: Array<string | Record<string, any>>,
 *     sessionId: string,
 *     task: TaskEnvelope,
 *     output?: string,
 *     artifacts?: unknown[],
 *     handId?: string | null,
 *     planSummary?: string
 *   }) => Promise<{ attempted?: number, written?: number }>) | null
 * }} input
 */
export function createStrategyRouter(input) {
  if (!input || !Array.isArray(input.hands) || input.hands.length === 0) {
    throw new Error('hands 必须是非空数组');
  }
  const hands = input.hands.slice();
  const seen = new Set();
  for (const hand of hands) {
    if (!hand || !hand.id || isDuplicateHandId(seen, hand.id)) {
      throw new Error(`hand id 非法或重复：${hand?.id ?? ''}`);
    }
    if (!isCostTier(hand.costTier)) throw new Error(`hand ${hand.id} 的 costTier 非法`);
    if (typeof hand.health !== 'function' || typeof hand.execute !== 'function') {
      throw new Error(`hand ${hand.id} 缺少 health() 或 execute()`);
    }
  }
  const allowFastFallbackToDeep = input.allowFastFallbackToDeep === true;
  const healthTimeoutMs = Number(input.healthTimeoutMs ?? 500);
  const executeTimeoutMs = Number(input.executeTimeoutMs ?? 120_000);
  const memoryFeedback = input.memoryFeedback ?? null;
  const memoryRecall = input.memoryRecall ?? null;
  const autoMemoryFeedback = input.autoMemoryFeedback === true;
  const planner = input.planner ?? null;

  function listHands() {
    return hands.map((hand) => ({
      id: hand.id,
      costTier: hand.costTier,
      capabilities: hand.capabilities.slice(),
    }));
  }

  /**
   * @param {TaskEnvelope} task
   * @param {HandAdapter} first
   * @param {string} routeReason
   * @param {Record<string, any>} ctx
   */
  async function executeWithFallback(task, first, routeReason, ctx) {
    const chain = makeFallbackChain(hands, first, allowFastFallbackToDeep);
    /** @type {string[]} */
    const attempted = [];
    /** @type {string[]} */
    const failures = [];

    for (let index = 0; index < chain.length; index += 1) {
      const hand = chain[index];
      attempted.push(hand.id);
      if (typeof ctx.onProgress === 'function') {
        try {
          ctx.onProgress({
            type: 'hand-selected',
            handId: hand.id,
            message: index === 0 ? `已派发至 ${hand.id}` : `降级切换至 ${hand.id}`,
          });
        } catch {
          // 进度回调异常不影响执行
        }
      }
      let health;
      try {
        health = await withTimeout(Promise.resolve(hand.health()), healthTimeoutMs, `${hand.id} health`);
      } catch (error) {
        failures.push(`${hand.id}: ${errorMessage(error)}`);
        continue;
      }
      if (!health || health.ok !== true) {
        failures.push(`${hand.id}: ${health?.error ? String(health.error) : 'health 未通过'}`);
        continue;
      }

      let result;
      try {
        result = await withTimeout(
          Promise.resolve(hand.execute(task, { ...ctx, routeReason, fallbackIndex: index })),
          executeTimeoutMs,
          `${hand.id} execute`,
        );
      } catch (error) {
        failures.push(`${hand.id}: ${errorMessage(error)}`);
        continue;
      }
      if (!result || result.ok !== true) {
        failures.push(`${hand.id}: ${result?.error ? String(result.error) : 'execute 返回失败'}`);
        if (result?.noReplay) break;
        continue;
      }

      return {
        ok: true,
        handId: hand.id,
        degraded: index > 0 || result.degraded === true,
        awaitingAck: result.awaitingAck === true,
        attempted,
        output: String(result.output ?? ''),
        artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
        memorySuggestions: Array.isArray(result.memorySuggestions) ? result.memorySuggestions : [],
      };
    }

    return {
      ok: false,
      handId: /** @type {string | null} */ (null),
      degraded: attempted.length > 1,
      awaitingAck: false,
      attempted,
      output: '',
      artifacts: /** @type {unknown[]} */ ([]),
      memorySuggestions: /** @type {Array<string | Record<string, any>>} */ ([]),
      error: failures.length ? failures.join('; ') : '没有可用的 hand',
    };
  }

  /**
   * @param {Partial<TaskEnvelope>} rawTask
   * @param {Record<string, any>} [ctx]
   * @returns {Promise<ResultEnvelope>}
   */
  async function dispatch(rawTask, ctx = {}) {
    const startedAt = performance.now();
    /** @type {TaskEnvelope} */
    let task;
    try {
      task = normalizeTaskEnvelope(rawTask);
    } catch (error) {
      return failureResult(null, '', 'invalid-task', [], errorMessage(error), startedAt);
    }

    const emitProgress = (/** @type {Record<string, any>} */ event) => {
      if (typeof ctx.onProgress !== 'function') return;
      try {
        ctx.onProgress(event);
      } catch {
        // 进度回调异常不影响调度
      }
    };

    // 高危动作自动拦截门禁（IM 远程会话默认强制开启，也可通过 requireConfirmFor / enforceConfirmGate 显式开启）
    const shouldCheckRisk =
      task.confirmApproved !== true &&
      (ctx.enforceConfirmGate === true ||
        (Array.isArray(task.requireConfirmFor) && task.requireConfirmFor.length > 0) ||
        task.sessionId.startsWith('im:'));
    if (shouldCheckRisk) {
      const risk = detectHighRiskAction(task.instruction, task.requireConfirmFor);
      if (risk.matched) {
        /** @type {Record<string, any>} */
        let pendingConfirm = {
          confirmCode: Math.random().toString(16).slice(2, 5).toUpperCase().padStart(3, '0'),
          confirmPrompt: risk.confirmPrompt || '即将执行高危操作，是否放行？',
          actionType: risk.actionType || 'high_risk',
          requesterId: task.requesterId || '',
          status: 'pending',
        };
        if (ctx.handoffStore && typeof ctx.handoffStore.requestConfirm === 'function') {
          try {
            pendingConfirm = ctx.handoffStore.requestConfirm(task.taskId, {
              confirmPrompt: pendingConfirm.confirmPrompt,
              actionType: pendingConfirm.actionType,
              requesterId: task.requesterId || '',
            });
          } catch {
            // 若信箱尚未建任务，保留内存待确认对象
          }
        }
        return {
          ok: true,
          taskId: task.taskId,
          handId: null,
          routeReason: 'high-risk-confirm-gate',
          degraded: false,
          fallbackChain: [],
          output: pendingConfirm.confirmPrompt,
          artifacts: [],
          memoryFeedback: { attempted: 0, written: 0 },
          latencyMs: Math.round(performance.now() - startedAt),
          awaitingConfirm: true,
          pendingConfirm,
        };
      }
    }

    let memoryContext = String(ctx.memoryContext ?? '');
    if (memoryRecall && !memoryContext) {
      try {
        const recalled = await memoryRecall({
          query: task.instruction,
          sessionId: task.sessionId,
          task,
        });
        if (recalled && recalled.summary) {
          memoryContext = String(recalled.summary);
          emitProgress({
            type: 'memory-recalled',
            message: `已静默召回 ${Array.isArray(recalled.items) ? recalled.items.length : 1} 条相关记忆背景`,
          });
        }
      } catch {
        // 记忆召回失败静默降级
      }
    }

    const preferred = task.preferredHand !== 'auto'
      ? hands.find((hand) => hand.id === task.preferredHand)
      : null;
    if (task.preferredHand !== 'auto' && !preferred) {
      return failureResult(
        task.taskId,
        '',
        'preferred-hand-not-found',
        [],
        `未找到 preferredHand：${task.preferredHand}`,
        startedAt,
      );
    }

    /** @type {import('./planner.mjs').TaskPlan | null} */
    let activePlan = null;
    if (planner && !preferred) {
      emitProgress({ type: 'planning', message: '正在分析任务复杂度与最佳执行端…' });
      try {
        activePlan = await planner.plan(task, {
          hands: listHands(),
          cwd: ctx.cwd,
          memoryContext,
          sessionHistory: ctx.sessionHistory,
        });
        emitProgress({
          type: 'planned',
          message: activePlan.summary || `规划完成（${activePlan.mode}）`,
          plan: activePlan,
        });
      } catch {
        activePlan = null;
      }
    }

    // 多步骤自动协同执行分支
    if (activePlan && activePlan.steps.length > 1) {
      /** @type {Array<Record<string, any>>} */
      const stepResults = [];
      /** @type {string[]} */
      const allAttempted = [];
      /** @type {unknown[]} */
      const allArtifacts = [];
      /** @type {Array<string | Record<string, any>>} */
      const allSuggestions = [];
      let anyDegraded = Boolean(activePlan.degraded);
      let anyAwaitingAck = false;
      /** @type {string | null} */
      let lastHandId = null;

      for (let i = 0; i < activePlan.steps.length; i += 1) {
        const step = activePlan.steps[i];
        emitProgress({
          type: 'step-start',
          stepId: step.id,
          handId: step.handId,
          message: `执行步骤 ${i + 1}/${activePlan.steps.length}：${step.title}（${step.handId}）`,
        });
        const first = hands.find((hand) => hand.id === step.handId)
          ?? hands.find((hand) => hand.costTier === step.budgetTier)
          ?? hands[0];
        const prevContext = stepResults.length > 0
          ? `\n\n[上一步执行摘要]\n${String(stepResults[stepResults.length - 1].output || '').slice(0, 800)}`
          : '';
        const stepTask = {
          ...task,
          taskId: `${task.taskId}-${step.id}`,
          instruction: `${step.instruction}${prevContext}`,
          budgetTier: step.budgetTier,
        };
        const exec = await executeWithFallback(stepTask, first, activePlan.reason, {
          ...ctx,
          memoryContext,
          stepId: step.id,
        });
        allAttempted.push(...exec.attempted);
        if (exec.degraded) anyDegraded = true;
        if (exec.awaitingAck) anyAwaitingAck = true;
        if (!exec.ok) {
          return {
            ...failureResult(
              task.taskId,
              '',
              activePlan.reason,
              allAttempted,
              `步骤 ${step.id} 失败：${exec.error || '未知错误'}`,
              startedAt,
            ),
            degraded: true,
            plan: activePlan,
            stepResults,
            ...(memoryContext ? { memoryContext } : {}),
          };
        }
        lastHandId = exec.handId;
        allArtifacts.push(...exec.artifacts);
        allSuggestions.push(...exec.memorySuggestions);
        stepResults.push({
          id: step.id,
          title: step.title,
          handId: exec.handId,
          degraded: exec.degraded,
          awaitingAck: exec.awaitingAck,
          output: exec.output,
        });
      }

      const combinedOutput = stepResults
        .map((row, idx) => `### ${idx + 1}. ${row.title}（${row.handId}）\n${row.output}`)
        .join('\n\n');

      let feedback = { attempted: 0, written: 0 };
      if (memoryFeedback && (allSuggestions.length > 0 || (autoMemoryFeedback && (combinedOutput || allArtifacts.length > 0)))) {
        try {
          const committed = await memoryFeedback({
            suggestions: allSuggestions,
            sessionId: task.sessionId,
            task,
            output: combinedOutput,
            artifacts: allArtifacts,
            handId: lastHandId,
            planSummary: activePlan.summary,
          });
          feedback = {
            attempted: Number(committed?.attempted ?? 0),
            written: Number(committed?.written ?? 0),
          };
        } catch {
          feedback = { attempted: allSuggestions.length, written: 0 };
        }
      }

      return {
        ok: true,
        taskId: task.taskId,
        handId: lastHandId,
        routeReason: activePlan.reason,
        degraded: anyDegraded,
        awaitingAck: anyAwaitingAck || undefined,
        fallbackChain: allAttempted,
        output: combinedOutput,
        artifacts: allArtifacts,
        memoryFeedback: feedback,
        latencyMs: Math.round(performance.now() - startedAt),
        plan: activePlan,
        stepResults,
        ...(memoryContext ? { memoryContext } : {}),
      };
    }

    // 单步直通 / 规划单步 / 经典规则路由分支
    const inferred = inferRoute(task.instruction, task.budgetTier);
    const plannedStep = activePlan?.steps?.[0] ?? null;
    const first = preferred
      ?? (plannedStep ? hands.find((hand) => hand.id === plannedStep.handId) : null)
      ?? hands.find((hand) => hand.costTier === inferred.tier)
      ?? hands[0];
    const routeReason = preferred
      ? 'preferred-hand'
      : (activePlan
        ? (activePlan.mode === 'fast-direct' ? inferred.reason : activePlan.reason)
        : inferred.reason);
    const effectiveTask = plannedStep && plannedStep.instruction !== task.instruction
      ? { ...task, instruction: plannedStep.instruction }
      : task;

    const exec = await executeWithFallback(effectiveTask, first, routeReason, {
      ...ctx,
      memoryContext,
    });
    if (!exec.ok) {
      return {
        ...failureResult(
          task.taskId,
          '',
          routeReason,
          exec.attempted,
          exec.error || '没有可用的 hand',
          startedAt,
        ),
        degraded: exec.degraded || Boolean(activePlan?.degraded),
        ...(activePlan ? { plan: activePlan } : {}),
        ...(memoryContext ? { memoryContext } : {}),
      };
    }

    let feedback = { attempted: 0, written: 0 };
    const suggestions = exec.memorySuggestions;
    if (memoryFeedback && (suggestions.length > 0 || (autoMemoryFeedback && (exec.output || exec.artifacts.length > 0)))) {
      try {
        const committed = await memoryFeedback({
          suggestions,
          sessionId: task.sessionId,
          task,
          output: exec.output,
          artifacts: exec.artifacts,
          handId: exec.handId,
          planSummary: activePlan?.summary || '',
        });
        feedback = {
          attempted: Number(committed?.attempted ?? 0),
          written: Number(committed?.written ?? 0),
        };
      } catch {
        feedback = { attempted: suggestions.length, written: 0 };
      }
    }

    return {
      ok: true,
      taskId: task.taskId,
      handId: exec.handId,
      routeReason,
      degraded: exec.degraded || Boolean(activePlan?.degraded),
      ...(exec.awaitingAck ? { awaitingAck: true } : {}),
      fallbackChain: exec.attempted.slice(),
      output: exec.output,
      artifacts: exec.artifacts,
      memoryFeedback: feedback,
      latencyMs: Math.round(performance.now() - startedAt),
      ...(activePlan ? { plan: activePlan } : {}),
      ...(memoryContext ? { memoryContext } : {}),
    };
  }

  return {
    dispatch,
    listHands,
  };
}
