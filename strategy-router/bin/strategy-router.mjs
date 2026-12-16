#!/usr/bin/env node
// @ts-check

import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { createHandoffStore } from '../src/handoff.mjs';
import { createCliHand } from '../src/hands/cli-hand.mjs';
import { createConfiguredNativeAppHands } from '../src/hands/native-app-hand.mjs';
import { createOpenAIHand } from '../src/hands/openai-hand.mjs';
import { commitMemoryFeedback, recallMemoryContext } from '../src/memory-feedback.mjs';
import { createTaskPlanner } from '../src/planner.mjs';
import { createStrategyRouter } from '../src/router.mjs';
import { createRouterServer } from '../src/server.mjs';

/**
 * @typedef {import('../src/router.mjs').HandAdapter} HandAdapter
 */

/**
 * @param {string[]} argv
 */
export function parseArgs(argv) {
  const result = {
    port: 3742,
    host: process.env.ROUTER_HOST || '127.0.0.1',
    fastUrl: 'http://127.0.0.1:3740/v1',
    deepUrl: 'http://127.0.0.1:3740/v1',
    organUrl: 'http://127.0.0.1:3737',
    fastModel: 'chat-fast',
    deepModel: 'chat-pro',
    plannerModel: process.env.STRATEGY_ROUTER_PLANNER_MODEL || '',
    accessToken: process.env.ROUTER_ACCESS_TOKEN || '',
    allowFastToDeep: false,
    native: true,
    nativeTimeoutMs: 600_000,
    once: '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`${arg} 缺少参数`);
      index += 1;
      return value;
    };
    if (arg === '--port') result.port = Number(next());
    else if (arg === '--host') result.host = next();
    else if (arg === '--fast-url') result.fastUrl = next();
    else if (arg === '--deep-url') result.deepUrl = next();
    else if (arg === '--organ-url') result.organUrl = next();
    else if (arg === '--fast-model') result.fastModel = next();
    else if (arg === '--deep-model') result.deepModel = next();
    else if (arg === '--planner-model') result.plannerModel = next();
    else if (arg === '--access-token') result.accessToken = next();
    else if (arg === '--allow-fast-to-deep') result.allowFastToDeep = true;
    else if (arg === '--no-native') result.native = false;
    else if (arg === '--native-timeout') result.nativeTimeoutMs = Number(next());
    else if (arg === '--once') result.once = next();
    else if (arg === '--help' || arg === '-h') result.once = '';
    else throw new Error(`未知参数：${arg}`);
  }
  return result;
}

/**
 * @param {{ nativeTimeoutMs?: number, native?: boolean }} options
 */
export function createNativeCliHands(options) {
  const timeoutMs = Number(options.nativeTimeoutMs ?? 600_000);
  return [
    createCliHand({
      id: 'codex-cli',
      costTier: 'deep',
      capabilities: ['code', 'cli', 'native-agent', 'filesystem', 'commands'],
      command: process.env.STRATEGY_ROUTER_CODEX_BIN || 'codex',
      argsBuilder: (task, ctx) => [
        'exec',
        '--skip-git-repo-check',
        '-s',
        'workspace-write',
        '-C',
        (ctx && ctx.cwd) || process.cwd(),
        task.instruction,
      ],
      timeoutMs,
    }),
    createCliHand({
      id: 'qoder-cli',
      costTier: 'deep',
      capabilities: ['code', 'cli', 'native-agent', 'filesystem', 'commands'],
      command: process.env.STRATEGY_ROUTER_QODER_BIN || 'qodercli',
      argsBuilder: (task, ctx) => [
        '-p',
        '-w',
        (ctx && ctx.cwd) || process.cwd(),
        task.instruction,
      ],
      timeoutMs,
    }),
  ];
}

/**
 * 启动时按需探测原生手，不可用则跳过，绝不阻断服务启动。
 *
 * @param {HandAdapter[]} hands
 * @returns {Promise<HandAdapter[]>}
 */
async function pickAvailableNativeHands(hands) {
  /** @type {HandAdapter[]} */
  const available = [];
  for (const hand of hands) {
    /** @type {{ ok: boolean, error?: string, executable?: string }} */
    let health;
    try {
      health = await hand.health();
    } catch (error) {
      health = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (health && health.ok === true) {
      console.log(`[strategy-router] 原生手 ${hand.id} 可用：${String(health.executable ?? '')}`);
      available.push(hand);
    } else {
      console.warn(`[strategy-router] 跳过原生手 ${hand.id}：${String(health?.error ?? '不可用')}`);
    }
  }
  return available;
}

/**
 * @param {ReturnType<typeof parseArgs>} options
 * @param {HandAdapter[]} [extraHands]
 */
function buildRouter(options, extraHands = []) {
  const fast = createOpenAIHand({
    id: 'fast-http',
    costTier: 'fast',
    capabilities: ['chat', 'summary'],
    baseUrl: options.fastUrl,
    model: options.fastModel,
    apiKey: process.env.STRATEGY_ROUTER_FAST_API_KEY || '',
  });
  const deep = createOpenAIHand({
    id: 'deep-http',
    costTier: 'deep',
    capabilities: ['chat', 'code', 'research', 'architecture'],
    baseUrl: options.deepUrl,
    model: options.deepModel,
    apiKey: process.env.STRATEGY_ROUTER_DEEP_API_KEY || '',
  });
  const planner = createTaskPlanner({
    baseUrl: options.deepUrl,
    model: options.plannerModel || options.deepModel,
    apiKey: process.env.STRATEGY_ROUTER_DEEP_API_KEY || '',
  });
  return createStrategyRouter({
    hands: [fast, deep, ...extraHands],
    allowFastFallbackToDeep: options.allowFastToDeep,
    executeTimeoutMs: Math.max(120_000, Number(options.nativeTimeoutMs ?? 600_000) + 60_000),
    planner,
    autoMemoryFeedback: true,
    memoryRecall: ({ query, task }) => recallMemoryContext({
      organUrl: options.organUrl,
      query,
      personaId: task.personaId,
      shareFacts: task.shareFacts,
    }),
    memoryFeedback: ({ suggestions, sessionId, task, output, artifacts, handId, planSummary }) => commitMemoryFeedback({
      organUrl: options.organUrl,
      suggestions,
      sessionId,
      personaId: task.personaId,
      shareFacts: task.shareFacts,
      sessionTag: task.sessionTag,
      taskId: task.taskId,
      instruction: task.instruction,
      output,
      artifacts,
      handId,
      planSummary,
    }),
  });
}

export async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }

  const handoffStore = createHandoffStore({ root: process.cwd() });
  const candidateNativeHands = options.native
    ? [...createNativeCliHands(options), ...createConfiguredNativeAppHands(process.env, { handoffStore })]
    : [];
  const nativeHands = options.native
    ? await pickAvailableNativeHands(candidateNativeHands)
    : [];
  const router = buildRouter(options, nativeHands);
  if (options.once) {
    const result = await router.dispatch({
      instruction: options.once,
      budgetTier: 'fast',
      preferredHand: 'auto',
    }, { handoffStore });
    if (result.ok) {
      process.stdout.write(`${result.output}\n`);
    } else {
      console.error(result.error || 'dispatch failed');
      process.exitCode = 1;
    }
    return;
  }

  const app = createRouterServer({
    router,
    port: options.port,
    host: options.host,
    accessToken: options.accessToken,
    handoffStore,
  });
  const address = await app.start();
  console.log(`strategy-router listening on ${address.url}`);
  if (options.accessToken) {
    console.log('[strategy-router] 已启用 Bearer Token 远程访问鉴权');
  }
  if (nativeHands.length > 0) {
    console.log(`[strategy-router] 已挂载原生手：${nativeHands.map((hand) => hand.id).join(', ')}`);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath && import.meta.url === invokedPath) {
  await main();
}
