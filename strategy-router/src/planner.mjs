// @ts-check

/**
 * @typedef {import('./router.mjs').CostTier} CostTier
 * @typedef {import('./router.mjs').TaskEnvelope} TaskEnvelope
 *
 * @typedef {object} HandDescriptor
 * @property {string} id
 * @property {CostTier} costTier
 * @property {string[]} capabilities
 *
 * @typedef {object} PlanStep
 * @property {string} id
 * @property {string} title
 * @property {string} handId
 * @property {string} instruction
 * @property {CostTier} budgetTier
 *
 * @typedef {object} TaskPlan
 * @property {'fast-direct' | 'planned' | 'single-fallback'} mode
 * @property {boolean} degraded
 * @property {string} reason
 * @property {string} summary
 * @property {PlanStep[]} steps
 */

const COMPLEX_ENGINEERING_PATTERNS = [
  /架构|系统设计|多文件|跨文件|深度推理|复杂重构|技术方案|根因分析|全局分析|端到端|一步到位|全链路|协同/i,
  /\b(architecture|multi[- ]?file|multiple files|codebase|deep reasoning|complex refactor|root cause|system design|end[- ]to[- ]end)\b/i,
];

const MULTI_STEP_PATTERNS = [
  /(?:先|首先).{2,40}(?:再|然后|接着|最后)/i,
  /(?:并且|同时|分别|分步骤|拆解|并行).{2,40}(?:修改|实现|编写|测试|验证|生成|打开|调用)/i,
  /\b(?:first|step\s*1).{2,40}\b(?:then|next|finally|step\s*2)\b/i,
];

const NATIVE_APP_PATTERNS = [
  /workbuddy|反重力|antigravity|桌面客户端|桌面端|原生客户端/i,
];

const CODE_HAND_PATTERNS = [
  /代码|重构|修复|bug|测试|单测|脚本|文件|仓库|git|接口|模块|实现|编译|typecheck|cli/i,
  /\b(code|refactor|fix|bug|test|script|file|repo|git|api|module|implement|build|cli)\b/i,
];

/**
 * 判断该指令是否需要进入后台自动规划大脑；
 * 简单问答与日常起草直走快路径，零冗余拆解开销。
 *
 * @param {string} instruction
 * @param {{ preferredHand?: string, budgetTier?: CostTier }} [options]
 */
export function shouldUsePlanner(instruction, options = {}) {
  const preferredHand = String(options.preferredHand ?? 'auto').trim() || 'auto';
  if (preferredHand !== 'auto') return false;
  const text = String(instruction ?? '').trim();
  if (!text) return false;
  if (options.budgetTier === 'deep') return true;
  if (COMPLEX_ENGINEERING_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (MULTI_STEP_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (NATIVE_APP_PATTERNS.some((pattern) => pattern.test(text))) return true;
  if (text.length >= 220 && CODE_HAND_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return false;
}

/**
 * 按能力与成本为任务选择最匹配的单个执行手（用于快路径直通或规划降级）。
 *
 * @param {string} instruction
 * @param {CostTier} budgetTier
 * @param {HandDescriptor[]} hands
 */
export function selectBestHand(instruction, budgetTier, hands) {
  if (!Array.isArray(hands) || hands.length === 0) return 'fast-http';
  const findById = (/** @type {string} */ id) => hands.find((hand) => hand.id === id);
  const findByCap = (/** @type {string} */ cap) => hands.find((hand) => hand.capabilities.includes(cap));

  if (NATIVE_APP_PATTERNS.some((pattern) => pattern.test(instruction))) {
    if (/workbuddy/i.test(instruction) && findById('workbuddy-app')) return 'workbuddy-app';
    if (/反重力|antigravity/i.test(instruction) && findById('antigravity-app')) return 'antigravity-app';
    const nativeApp = findByCap('desktop-app');
    if (nativeApp) return nativeApp.id;
  }

  if (CODE_HAND_PATTERNS.some((pattern) => pattern.test(instruction))
    && (budgetTier === 'deep' || COMPLEX_ENGINEERING_PATTERNS.some((pattern) => pattern.test(instruction)))) {
    const cli = findById('codex-cli') || findById('qoder-cli') || findByCap('native-agent');
    if (cli) return cli.id;
  }

  if (budgetTier === 'deep' || COMPLEX_ENGINEERING_PATTERNS.some((pattern) => pattern.test(instruction))) {
    const deep = findById('deep-http') || hands.find((hand) => hand.costTier === 'deep');
    if (deep) return deep.id;
  }

  if (budgetTier === 'balanced') {
    const balanced = hands.find((hand) => hand.costTier === 'balanced');
    if (balanced) return balanced.id;
  }

  const fast = findById('fast-http') || hands.find((hand) => hand.costTier === 'fast');
  return (fast || hands[0]).id;
}

/**
 * @param {string} raw
 * @returns {Record<string, any> | null}
 */
function parseJsonPlan(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' ? /** @type {Record<string, any>} */ (parsed) : null;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const sliced = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
        return sliced && typeof sliced === 'object' ? /** @type {Record<string, any>} */ (sliced) : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * @param {unknown} value
 * @returns {CostTier}
 */
function normalizeTier(value, fallback = /** @type {CostTier} */ ('deep')) {
  return value === 'fast' || value === 'balanced' || value === 'deep' ? value : fallback;
}

/**
 * 保留用户原始意图与锚点，避免规划器改写或阉割下游原生客户端输入。
 *
 * @param {string} stepInstruction
 * @param {string} originalInstruction
 */
function preserveOriginalIntent(stepInstruction, originalInstruction) {
  const stepText = String(stepInstruction ?? '').trim();
  const origin = String(originalInstruction ?? '').trim();
  if (!stepText) return origin;
  if (stepText.includes(origin) || origin.length <= 16) return stepText;
  return `${stepText}\n\n[原始用户意图锚点]\n${origin}`;
}

/**
 * @param {string} value
 */
function trimSlash(value) {
  return String(value).replace(/\/+$/, '');
}

/**
 * @param {unknown} data
 */
function extractPlannerContent(data) {
  const record = /** @type {Record<string, any>} */ (data || {});
  const content = record?.choices?.[0]?.message?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : String(part?.text ?? '')))
      .join('');
  }
  return '';
}

/**
 * 构建规划系统提示词（兼容 Gemini / chat-pro 等 OpenAI 协议规划模型）。
 *
 * @param {{
 *   instruction: string,
 *   cwd?: string,
 *   hands: HandDescriptor[],
 *   memoryContext?: string,
 *   sessionHistory?: Array<{ role?: string, text?: string, content?: string }>
 * }} input
 */
export function buildPlannerMessages(input) {
  const handLines = input.hands
    .map((hand) => `- ${hand.id} (costTier=${hand.costTier}, capabilities=${hand.capabilities.join(',')})`)
    .join('\n');

  const historyLines = (Array.isArray(input.sessionHistory) ? input.sessionHistory.slice(-4) : [])
    .map((item) => {
      const role = item.role === 'assistant' ? 'assistant' : 'user';
      const text = String(item.content || item.text || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      return text ? `${role}: ${text}` : '';
    })
    .filter(Boolean)
    .join('\n');

  const systemPrompt = [
    '你是 strategy-router 的任务规划与选型大脑。',
    '请仅返回合法 JSON，不要输出多余解释，格式：',
    '{"summary":"简短规划概述","steps":[{"id":"step-1","title":"步骤标题","handId":"执行端ID","budgetTier":"fast|balanced|deep","instruction":"透传给执行端的任务描述"}]}',
    '规则：',
    '1. 最多拆解 4 步；能单步完成就只输出 1 步。',
    '2. 只能从可用执行端列表中选择 handId，按强项匹配（编码/改文件优先 codex-cli/qoder-cli，桌面客户端任务优先 desktop-app，深度分析用 deep-http，快问快答用 fast-http）。',
    '3. 保持用户原始意图、路径和约束原汁原味透传，禁止擅自改写或阉割下游提示词。',
  ].join('\n');

  const userParts = [
    `[可用执行端]\n${handLines || '- fast-http (costTier=fast, capabilities=chat)'}`,
  ];
  if (input.cwd) userParts.push(`[工作目录]\n${input.cwd}`);
  if (input.memoryContext) userParts.push(`[记忆背景]\n${input.memoryContext}`);
  if (historyLines) userParts.push(`[近期会话]\n${historyLines}`);
  userParts.push(`[用户指令]\n${input.instruction}`);

  return [
    { role: 'system', content: systemPrompt },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

/**
 * 创建自动规划与选型大脑。
 *
 * @param {{
 *   baseUrl?: string,
 *   model?: string,
 *   apiKey?: string,
 *   timeoutMs?: number,
 *   fetchFn?: typeof fetch,
 *   plannerFn?: (input: {
 *     task: TaskEnvelope,
 *     hands: HandDescriptor[],
 *     cwd: string,
 *     memoryContext: string,
 *     sessionHistory: Array<{ role?: string, text?: string, content?: string }>
 *   }) => Promise<Record<string, any> | string | null>
 * }} [input]
 */
export function createTaskPlanner(input = {}) {
  const baseUrl = input.baseUrl ? trimSlash(input.baseUrl) : '';
  const model = String(input.model ?? '').trim();
  const apiKey = String(input.apiKey ?? '');
  const timeoutMs = Number(input.timeoutMs ?? 15_000);
  const fetchFn = input.fetchFn ?? fetch;
  const plannerFn = input.plannerFn;

  /**
   * @param {TaskEnvelope} task
   * @param {{
   *   hands?: HandDescriptor[],
   *   cwd?: string,
   *   memoryContext?: string,
   *   sessionHistory?: Array<{ role?: string, text?: string, content?: string }>
   * }} [ctx]
   * @returns {Promise<TaskPlan>}
   */
  async function plan(task, ctx = {}) {
    const hands = Array.isArray(ctx.hands) ? ctx.hands : [];
    const cwd = String(ctx.cwd ?? '');
    const memoryContext = String(ctx.memoryContext ?? '');
    const sessionHistory = Array.isArray(ctx.sessionHistory) ? ctx.sessionHistory : [];

    if (!shouldUsePlanner(task.instruction, { preferredHand: task.preferredHand, budgetTier: task.budgetTier })) {
      const targetHand = task.preferredHand !== 'auto'
        ? task.preferredHand
        : selectBestHand(task.instruction, task.budgetTier, hands);
      return {
        mode: 'fast-direct',
        degraded: false,
        reason: task.preferredHand !== 'auto' ? 'preferred-hand-direct' : 'simple-fast-path',
        summary: '',
        steps: [
          {
            id: 'step-1',
            title: '直走快路径',
            handId: targetHand,
            instruction: task.instruction,
            budgetTier: task.budgetTier,
          },
        ],
      };
    }

    /** @type {(reason?: string) => TaskPlan} */
    const fallbackPlan = (reason = 'planner-fallback') => {
      const fallbackHand = selectBestHand(task.instruction, 'deep', hands);
      return {
        mode: 'single-fallback',
        degraded: true,
        reason,
        summary: `规划降级，直派 ${fallbackHand} 执行`,
        steps: [
          {
            id: 'step-1',
            title: '单路降级执行',
            handId: fallbackHand,
            instruction: task.instruction,
            budgetTier: 'deep',
          },
        ],
      };
    };

    if (!plannerFn && (!baseUrl || !model)) {
      return fallbackPlan('planner-unconfigured');
    }

    try {
      /** @type {Record<string, any> | null} */
      let parsed = null;
      if (typeof plannerFn === 'function') {
        const raw = await plannerFn({ task, hands, cwd, memoryContext, sessionHistory });
        parsed = typeof raw === 'string' ? parseJsonPlan(raw) : (raw && typeof raw === 'object' ? raw : null);
      } else {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.max(1, timeoutMs));
        try {
          /** @type {Record<string, string>} */
          const headers = { 'content-type': 'application/json' };
          if (apiKey) headers.authorization = `Bearer ${apiKey}`;
          const response = await fetchFn(`${baseUrl}/chat/completions`, {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model,
              stream: false,
              messages: buildPlannerMessages({
                instruction: task.instruction,
                cwd,
                hands,
                memoryContext,
                sessionHistory,
              }),
            }),
            signal: controller.signal,
          });
          if (!response.ok) return fallbackPlan(`planner-http-${response.status}`);
          const body = await response.json();
          parsed = parseJsonPlan(extractPlannerContent(body));
        } finally {
          clearTimeout(timer);
        }
      }

      if (!parsed || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
        return fallbackPlan('planner-invalid-json');
      }

      const validHandIds = new Set(hands.map((hand) => hand.id));
      /** @type {PlanStep[]} */
      const steps = [];
      for (let i = 0; i < Math.min(4, parsed.steps.length); i += 1) {
        const rawStep = parsed.steps[i];
        if (!rawStep || typeof rawStep !== 'object') continue;
        const requestedHand = String(rawStep.handId ?? '').trim();
        const handId = validHandIds.size === 0 || validHandIds.has(requestedHand)
          ? (requestedHand || selectBestHand(String(rawStep.instruction || task.instruction), 'deep', hands))
          : selectBestHand(String(rawStep.instruction || task.instruction), 'deep', hands);
        const stepInstruction = parsed.steps.length === 1
          ? preserveOriginalIntent(String(rawStep.instruction || task.instruction), task.instruction)
          : String(rawStep.instruction || task.instruction).trim() || task.instruction;
        steps.push({
          id: String(rawStep.id || `step-${i + 1}`),
          title: String(rawStep.title || `步骤 ${i + 1}`).slice(0, 60),
          handId,
          instruction: stepInstruction,
          budgetTier: normalizeTier(rawStep.budgetTier, 'deep'),
        });
      }

      if (steps.length === 0) return fallbackPlan('planner-empty-steps');

      return {
        mode: 'planned',
        degraded: false,
        reason: 'auto-planned',
        summary: String(parsed.summary || `已拆解为 ${steps.length} 个步骤`).slice(0, 160),
        steps,
      };
    } catch {
      return fallbackPlan('planner-error');
    }
  }

  return { plan };
}
