// @ts-check

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { readQqStatus } from './qq-status.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseImCommand } from './commands.mjs';
import { classifyIntentRoute } from './intent-gate.mjs';
import { createDshEngine } from './backends/dsh-engine.mjs';
import { createLocalAgentRunner } from './backends/local-agents.mjs';
import { formatImReply, redactOutboundText, splitImReplyChunks } from './redact.mjs';
import { createRoomEngine } from './room-engine.mjs';
import { createSessionController } from './session-controller.mjs';
import { createControlPlane } from './control-plane.mjs';
import { createWorkspaceApprovalProvider } from './workspace-approvals.mjs';
import { createMobileWizard } from './mobile-wizard.mjs';

const CONSOLE_HTML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'console.html');
const ROOM_HTML_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'room.html');
let cachedAgyModels = [];
let cachedAgyModelsAt = 0;

/**
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  writeFileSync(tmp, payload, 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, payload, 'utf8');
  }
}

/**
 * @param {string} url
 */
function trimSlash(url) {
  return String(url || '').replace(/\/+$/, '');
}

function isLoopbackAddress(raw) {
  let address = String(raw || '').trim().toLowerCase();
  if (address.startsWith('::ffff:')) address = address.slice(7);
  const zone = address.indexOf('%');
  if (zone >= 0) address = address.slice(0, zone);
  return address === '127.0.0.1' || address === '::1' || address.startsWith('127.');
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<Buffer>}
 */
function readRawBody(req) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('请求体超过 2MB 限制'));
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} data
 */
function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

/**
 * 创建多端 IM 薄网关核心实例。
 *
 * @param {{
 *   stateDir: string,
 *   configPath?: string,
 *   initialConfig?: Record<string, any>,
 *   onReconcileChannels?: (cfg: Record<string, any>) => Promise<void> | void,
 *   backendMode?: 'dsh' | 'codex' | 'workbuddy' | 'qoder' | 'openai-compat' | 'strategy-router',
 *   dshBaseUrl?: string,
 *   ownerPreset?: string,
 *   nonOwnerPreset?: string,
 *   workspaceCwd?: string,
 *   dshEngine?: ReturnType<typeof createDshEngine>,
 *   localAgents?: ReturnType<typeof createLocalAgentRunner>,
 *   approvalProviders?: Array<{source: string, list: () => any[], resolve: (input: any) => any}>,
 *   openaiBaseUrl?: string,
 *   model?: string,
 *   openaiApiKey?: string,
 *   routerUrl?: string,
 *   organUrl: string,
 *   routerAccessToken?: string,
 *   owners?: { qq?: string[], wechat?: string[] },
 *   allow?: { qq?: { users?: string[], groups?: string[] }, wechat?: { users?: string[] } },
 *   fetchFn?: typeof fetch,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>
 * }} opts
 */
export function createImGateway(opts) {
  const VALID_ENGINES = new Set(['dsh', 'agy', 'codex', 'workbuddy', 'qoder', 'openai-compat', 'strategy-router']);
  let backendMode = opts.backendMode && VALID_ENGINES.has(opts.backendMode)
    ? opts.backendMode
    : (VALID_ENGINES.has(opts.initialConfig?.backend?.mode)
      ? opts.initialConfig.backend.mode
      : (opts.routerUrl && !opts.openaiBaseUrl && !opts.dshBaseUrl && !opts.initialConfig ? 'strategy-router' : 'dsh'));
  let dshBaseUrl = trimSlash(opts.dshBaseUrl || opts.initialConfig?.backend?.dshBaseUrl || 'http://127.0.0.1:3080');
  let ownerPreset = String(opts.ownerPreset || opts.initialConfig?.backend?.ownerPreset || 'standard');
  let nonOwnerPreset = String(opts.nonOwnerPreset || opts.initialConfig?.backend?.nonOwnerPreset || 'qq-chat');
  let workspaceCwd = String(opts.workspaceCwd || opts.initialConfig?.backend?.workspaceCwd || '');
  let openaiBaseUrl = trimSlash(opts.openaiBaseUrl || opts.initialConfig?.backend?.openaiBaseUrl || 'http://127.0.0.1:3738/v1');
  let defaultModel = String(opts.model || opts.initialConfig?.backend?.model || 'chat-fast');
  const openaiApiKey = String(opts.openaiApiKey || process.env.IM_GATEWAY_API_KEY || '');
  let routerUrl = trimSlash(opts.routerUrl || opts.initialConfig?.backend?.routerUrl || 'http://127.0.0.1:3742');
  const organUrl = trimSlash(opts.organUrl || 'http://127.0.0.1:3737');
  const routerToken = String(opts.routerAccessToken || '');
  const fetchFn = opts.fetchFn ?? fetch;
  const logger = opts.logger ?? console;
  const configPath = opts.configPath ? path.resolve(opts.configPath) : '';
  /** @type {ReturnType<typeof createControlPlane> | null} */
  let controlPlane = null;

  const dshEngine = opts.dshEngine ?? createDshEngine({
    stateDir: opts.stateDir,
    baseUrl: dshBaseUrl,
    ownerPreset,
    nonOwnerPreset,
    fetchFn,
    onApprovalChange: (event) => controlPlane?.notifyApprovalEvent(event),
    logger,
  });

  const localAgents = opts.localAgents ?? createLocalAgentRunner({
    stateDir: opts.stateDir,
    ...(workspaceCwd ? { defaultCwd: workspaceCwd } : {}),
  });
  if (!workspaceCwd) workspaceCwd = localAgents.getDefaultCwd();

  const roomEngine = createRoomEngine({
    stateDir: opts.stateDir,
    openaiBaseUrl,
    organUrl,
    apiKey: openaiApiKey,
    localAgents,
    fetchFn,
  });

  /** @type {Record<string, any>} */
  let runtimeConfig = opts.initialConfig
    ? JSON.parse(JSON.stringify(opts.initialConfig))
    : {
      organUrl,
      backend: { mode: backendMode, dshBaseUrl, ownerPreset, nonOwnerPreset, openaiBaseUrl, model: defaultModel, routerUrl },
      owners: opts.owners || { qq: [], wechat: [] },
      allow: opts.allow || { qq: { users: [], groups: [] }, wechat: { users: [] } },
      channels: {
        qqOfficial: { enabled: false, officialLevel: 'official', mode: 'ws', sandbox: false, appId: '', clientSecret: '' },
        wechatIlink: { enabled: false, officialLevel: 'semi-official', acknowledgeRisk: false, baseUrl: 'https://ilinkai.weixin.qq.com', pollTimeoutMs: 35000 },
      },
    };

  const sessions = createSessionController({
    stateDir: opts.stateDir,
    owners: opts.owners,
    allow: opts.allow,
    accountPolicies: runtimeConfig.accountPolicies,
  });

  /** @type {Map<string, any>} */
  const adapters = new Map();
  /** @type {Map<string, number>} 刚在本地切换过角色、需在下一轮强制把新角色设定同步给网页端的会话键 */
  const pendingPersonaSync = new Map();
  /** @type {Map<string, { id: string, bindingKey: string, adapterId: string, platform: string, channelId: string, botName: string, peerLabel: string, engine: string, engineLabel: string, startedAt: number, preview: string }>} 正在执行中的实时任务 */
  const inFlightTasks = new Map();
  /** @type {Map<string, AbortController>} 在途任务中止控制器 */
  const inFlightControllers = new Map();
  /** @type {Map<string, { chunks: string[], replyId: string, savedAt: number, engineLabel: string }>} QQ 5 分钟 msg_id 过期后的待取回完整结果信箱 */
  const pendingDeliveries = new Map();
  /** @type {Map<string, { bindingKey: string, ok: boolean, replyId: string, completedAt: number, engineLabel: string, undelivered: boolean }>} 最近一次完成状态（供控制台显示直达链接） */
  const recentCompleted = new Map();
  const ENGINE_HUMAN_NAMES = {
    agy: '反重力',
    codex: 'Codex',
    dsh: 'DSH',
    workbuddy: 'WorkBuddy',
    qoder: 'Qoder',
    'openai-compat': '网页端/云端模型',
    'strategy-router': '本地工作台',
  };
  /**
   * 探活本地 strategy-router (3742)，未启动时自动后台拉起并短暂等待就绪。
   */
  async function ensureStrategyRouterReady() {
    try {
      const r = await fetchFn(`${routerUrl}/health`, { signal: AbortSignal.timeout(1200) });
      if (r.ok) return true;
    } catch { /* not running */ }
    try {
      const { spawn } = await import('node:child_process');
      const srBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'strategy-router', 'bin', 'strategy-router.mjs');
      if (!existsSync(srBin)) return false;
      const child = spawn(process.execPath, [srBin, '--port', '3742'], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.unref();
      for (let i = 0; i < 12; i += 1) {
        await new Promise((res) => setTimeout(res, 250));
        try {
          const r2 = await fetchFn(`${routerUrl}/health`, { signal: AbortSignal.timeout(800) });
          if (r2.ok) return true;
        } catch { /* wait */ }
      }
    } catch { /* ignore */ }
    return false;
  }

  function needsFallbackTo3742(resObj) {
    if (!resObj) return true;
    const text = String(resObj.content || resObj.error || '');
    if (!resObj.ok) return true;
    return /(?:需要登录|未登录|未检测到本机浏览器|未找到已打开的|无法连接浏览器|人机验证)/i.test(text);
  }

  const replyHistoryPath = opts.stateDir ? path.join(opts.stateDir, 'reply-history.jsonl') : '';
  /** @type {Map<string, { id: string, at: string, platform: string, botName: string, peerLabel: string, engine: string, model: string, roleId: string, prompt: string, text: string }>} 持久化会话记录（最多 200 条） */
  const fullReplyStore = new Map();
  if (replyHistoryPath && existsSync(replyHistoryPath)) {
    try {
      const lines = readFileSync(replyHistoryPath, 'utf8').split(/\r?\n/).filter(Boolean).slice(-200);
      for (const ln of lines) {
        const rec = JSON.parse(ln);
        if (rec?.id) fullReplyStore.set(rec.id, rec);
      }
    } catch { /* ignore corrupted history */ }
  }
  function saveFullReply(text, roleId, meta = {}) {
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const rec = {
      id,
      at: new Date().toISOString(),
      platform: String(meta.platform || ''),
      botName: String(meta.botName || ''),
      peerLabel: String(meta.peerLabel || ''),
      engine: String(meta.engine || ''),
      model: String(meta.model || ''),
      roleId: String(roleId || 'default'),
      prompt: String(meta.prompt || '').slice(0, 600),
      text: String(text || ''),
    };
    fullReplyStore.set(id, rec);
    while (fullReplyStore.size > 200) {
      const oldest = fullReplyStore.keys().next().value;
      if (oldest) fullReplyStore.delete(oldest);
      else break;
    }
    if (replyHistoryPath) {
      try {
        mkdirSync(path.dirname(replyHistoryPath), { recursive: true });
        writeFileSync(replyHistoryPath, [...fullReplyStore.values()].map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
      } catch { /* ignore */ }
    }
    return id;
  }
  /** @type {Map<string, string>} key = `${platform}:${channelId}` -> pending taskId */
  const pendingConfirmTasks = new Map();

  // Tobs 风格 2 分钟快速配对认主/收录白名单状态（支持按目标 Bot 账号与用途 owner / allow_user / allow_group 自动收录）
  /** @type {{ active: boolean, code: string, roleId: string, targetAccount: string, purpose: 'owner' | 'allow_user' | 'allow_group', expiresAt: number, paired: Array<{ platform: string, channelId: string, senderId: string, channelType: string, targetAccount: string, purpose: string, at: string }> }} */
  let pairingState = { active: false, code: '', roleId: 'default', targetAccount: '__global__', purpose: 'owner', expiresAt: 0, paired: [] };
  /** @type {Array<{ platform: string, channelType: 'dm' | 'group', channelId: string, senderId: string, textPreview: string, at: string }>} */
  const recentUnpaired = [];

  /**
   * 归一化多微信 Bot 配置列表（向后兼容旧版单 wechatIlink 配置）。
   * @param {Record<string, any> | undefined} channels
   */
  /**
   * 规范化 QQ 开放平台多 Bot 列表（兼容单实例 channels.qqOfficial）。
   * @param {Record<string, any> | undefined} channels
   */
  function normalizeQqBots(channels) {
    const rawList = Array.isArray(channels?.qqBots) ? channels.qqBots : null;
    const qq = channels?.qqOfficial || {};
    const envSecret = process.env[qq.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET'] || '';
    const envAppId = process.env[qq.appIdEnv || 'QQ_BOT_APP_ID'] || '';
    if (rawList && rawList.length > 0) {
      return rawList.map((b, idx) => {
        const id = String(b?.id || (idx === 0 ? 'default' : `qq-${idx + 1}`)).trim() || `qq-${idx + 1}`;
        const appId = String(b?.appId || (id === 'default' ? envAppId : '') || '').trim();
        const clientSecret = String(b?.clientSecret || (id === 'default' ? envSecret : '') || '').trim();
        return {
          id,
          name: String(b?.name || (idx === 0 ? 'QQ Bot #1' : `QQ Bot #${idx + 1}`)).trim(),
          enabled: Boolean(b?.enabled),
          officialLevel: 'official',
          mode: b?.mode === 'webhook' ? 'webhook' : 'ws',
          sandbox: Boolean(b?.sandbox),
          appId,
          clientSecret,
          hasClientSecret: Boolean(clientSecret),
        };
      });
    }
    const appId = String(qq.appId || envAppId || '').trim();
    const clientSecret = String(qq.clientSecret || envSecret || '').trim();
    return [{
      id: 'default',
      name: String(qq.name || 'QQ Bot #1'),
      enabled: Boolean(qq.enabled),
      officialLevel: 'official',
      mode: qq.mode === 'webhook' ? 'webhook' : 'ws',
      sandbox: Boolean(qq.sandbox),
      appId,
      clientSecret,
      hasClientSecret: Boolean(clientSecret),
    }];
  }

  function normalizeWechatBots(channels) {
    const rawList = Array.isArray(channels?.wechatBots) ? channels.wechatBots : null;
    if (rawList && rawList.length > 0) {
      return rawList.map((b, idx) => ({
        id: String(b?.id || (idx === 0 ? 'default' : `bot-${idx + 1}`)).trim() || `bot-${idx + 1}`,
        name: String(b?.name || (idx === 0 ? '微信 Bot #1' : `微信 Bot #${idx + 1}`)).trim(),
        enabled: Boolean(b?.enabled),
        officialLevel: 'semi-official',
        acknowledgeRisk: Boolean(b?.acknowledgeRisk),
        baseUrl: String(b?.baseUrl || 'https://ilinkai.weixin.qq.com'),
        pollTimeoutMs: Number(b?.pollTimeoutMs || 35000),
      }));
    }
    const wx = channels?.wechatIlink || {};
    return [{
      id: 'default',
      name: String(wx.name || '微信 Bot #1'),
      enabled: Boolean(wx.enabled),
      officialLevel: 'semi-official',
      acknowledgeRisk: Boolean(wx.acknowledgeRisk),
      baseUrl: String(wx.baseUrl || 'https://ilinkai.weixin.qq.com'),
      pollTimeoutMs: Number(wx.pollTimeoutMs || 35000),
    }];
  }

  function routerHeaders() {
    /** @type {Record<string, string>} */
    const h = { 'content-type': 'application/json' };
    if (routerToken) h.authorization = `Bearer ${routerToken}`;
    return h;
  }

  async function fetchPersonas() {
    const res = await fetchFn(`${organUrl}/api/v1/organ/personas`);
    if (!res.ok) throw new Error(`拉取角色列表失败：HTTP ${res.status}`);
    /** @type {Record<string, any>} */
    const body = await res.json();
    return Array.isArray(body?.items) ? body.items : [];
  }

  /**
   * 统一处理来自任意通道适配器的入站信封。
   *
   * @param {import('./envelope.mjs').IngressEnvelope} env
   * @param {(replyContext: import('./envelope.mjs').ReplyContext, text: string) => Promise<any>} sendReply
   */
  async function handleEnvelope(env, sendReply) {
    const adapterId = /** @type {any} */ (env).adapterId || '';
    const isOwner = env.isOwner || sessions.isOwner(env.platform, env.senderId, adapterId);
    const enriched = /** @type {any} */ ({ ...env, isOwner, ...(adapterId ? { adapterId } : {}) });

    // 优先检查 Tobs 风格快速配对码（支持「配对 1234」、「pair 1234」或直接发 4 位纯数字「1234」；已放行账号也可借此把群或特定账号加入专属列表）
    const pairMatch = /^(?:(?:配对|绑定|pair|bind)\s+)?#?(\d{4,6})$/i.exec(enriched.text.trim());
    if (!enriched.trustedRemote && pairingState.active && Date.now() <= pairingState.expiresAt && pairMatch && pairMatch[1] === pairingState.code) {
      const targetAcc = pairingState.targetAccount === '__auto__' ? adapterId : pairingState.targetAccount;
      if (!targetAcc || (targetAcc !== '__global__' && targetAcc !== adapterId)) {
        return { handled: true, paired: false, reason: 'account_mismatch' };
      }
      const purpose = pairingState.purpose || 'owner';
      const wl = sessions.getWhitelist();
      const targetId = purpose === 'allow_group' ? enriched.channelId : enriched.senderId;

      if (targetAcc !== '__global__') {
        const policies = sessions.getAccountPolicies();
        const cur = policies[targetAcc] || {
          owners: [],
          allowUsers: [],
          allowGroups: [],
          defaultRoleId: pairingState.roleId || 'default',
          defaultClientEngine: '',
          inheritGlobal: true,
        };
        if (purpose === 'owner') {
          if (!cur.owners.includes(targetId)) cur.owners.push(targetId);
        } else if (purpose === 'allow_group') {
          if (!cur.allowGroups.includes(targetId)) cur.allowGroups.push(targetId);
        } else {
          if (!cur.allowUsers.includes(targetId)) cur.allowUsers.push(targetId);
        }
        policies[targetAcc] = cur;
        sessions.updateWhitelist({ accountPolicies: policies });
        runtimeConfig.accountPolicies = sessions.getAccountPolicies();
      } else {
        if (purpose === 'owner') {
          if (enriched.platform === 'qq' && !wl.owners.qq.includes(targetId)) wl.owners.qq.push(targetId);
          if (enriched.platform === 'wechat' && !wl.owners.wechat.includes(targetId)) wl.owners.wechat.push(targetId);
          sessions.updateWhitelist({ owners: wl.owners });
          runtimeConfig.owners = sessions.getWhitelist().owners;
        } else if (purpose === 'allow_group') {
          if (enriched.platform === 'qq' && !wl.allow.qq.groups.includes(targetId)) wl.allow.qq.groups.push(targetId);
          sessions.updateWhitelist({ allow: wl.allow });
          runtimeConfig.allow = sessions.getWhitelist().allow;
        } else {
          if (enriched.platform === 'qq' && !wl.allow.qq.users.includes(targetId)) wl.allow.qq.users.push(targetId);
          if (enriched.platform === 'wechat' && !wl.allow.wechat.users.includes(targetId)) wl.allow.wechat.users.push(targetId);
          sessions.updateWhitelist({ allow: wl.allow });
          runtimeConfig.allow = sessions.getWhitelist().allow;
        }
      }
      if (configPath) writeJsonAtomic(configPath, runtimeConfig);
      const bound = sessions.switchRole({ ...enriched, isOwner: purpose === 'owner' || enriched.isOwner }, pairingState.roleId || 'default');
      pairingState.paired.push({
        platform: enriched.platform,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        channelType: enriched.channelType,
        targetAccount: targetAcc,
        purpose,
        at: new Date().toISOString(),
      });
      pairingState.active = false;
      const purposeLabel = purpose === 'owner' ? (targetAcc === '__global__' ? '管理员（Owner）' : '专属管理员') : (purpose === 'allow_group' ? '群聊白名单' : '私聊白名单');
      const scopeLabel = targetAcc === '__global__' ? '全局默认' : `账号 ${targetAcc}`;
      await sendReply(
        enriched.replyContext,
        `✅ 快速配对成功！\n已收录至【${scopeLabel}】的${purposeLabel}\n识别 ID：${targetId}\n绑定角色：${bound.activeRoleId}\n共享事实：${bound.shareFacts ? '开启' : '关闭'}`,
      );
      sessions.recordAudit({
        platform: enriched.platform,
        channelType: enriched.channelType,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        roleId: bound.activeRoleId,
        shareFacts: bound.shareFacts,
        action: `pair:${purpose}`,
        summary: `通过配对码收录至 ${scopeLabel}（${purposeLabel}）`,
      });
      return { handled: true, paired: true, binding: bound };
    }

    if (!enriched.trustedRemote && !sessions.isAllowed(enriched)) {
      // 记录最近被拦截的陌生入站 ID，便于用户在控制台一键认领
      const existIdx = recentUnpaired.findIndex((x) => x.platform === enriched.platform && x.senderId === enriched.senderId && x.channelId === enriched.channelId);
      if (existIdx >= 0) recentUnpaired.splice(existIdx, 1);
      recentUnpaired.unshift({
        platform: enriched.platform,
        channelType: enriched.channelType,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        textPreview: enriched.text.slice(0, 40),
        at: new Date().toISOString(),
      });
      if (recentUnpaired.length > 10) recentUnpaired.length = 10;

      sessions.recordAudit({
        platform: enriched.platform,
        channelType: enriched.channelType,
        channelId: enriched.channelId,
        senderId: enriched.senderId,
        roleId: '-',
        shareFacts: false,
        action: 'denied',
        summary: '未在白名单内，已拦截',
      });
      return { handled: false, reason: 'denied' };
    }

    const channelKey = JSON.stringify([enriched.platform, adapterId, enriched.channelType, enriched.channelId]);
    const cmd = enriched.trustedRemote ? null : parseImCommand(enriched.text);

    if (cmd) {
      if (cmd.kind === 'role') {
        try {
          const personas = await fetchPersonas();
          if (cmd.roleId === '__list__') {
            const cur = sessions.getBinding(enriched).activeRoleId || 'default';
            const lines = personas.map((/** @type {Record<string, any>} */ p) => `${p.id === cur ? '▶ ' : '  '}${p.name} (${p.id})`).join('\n');
            await sendReply(enriched.replyContext, `当前可用角色（发 /persona <代号或中文名> 切换）：\n${lines}`);
            return { handled: true, command: 'role', ok: true };
          }
          const q = String(cmd.roleId || '').trim();
          const qLow = q.toLowerCase();
          const exact = personas.find((/** @type {Record<string, any>} */ p) => String(p.id || '').toLowerCase() === qLow || String(p.name || '').trim().toLowerCase() === qLow);
          const fuzzy = !exact ? personas.filter((/** @type {Record<string, any>} */ p) => String(p.name || '').toLowerCase().includes(qLow)) : [];
          const target = exact || (fuzzy.length === 1 ? fuzzy[0] : null);
          if (!target) {
            const avail = personas.map((/** @type {Record<string, any>} */ p) => `${p.name}(${p.id})`).join('、') || 'default';
            await sendReply(enriched.replyContext, `未找到角色「${cmd.roleId}」。可用角色：${avail}`);
            return { handled: true, command: 'role', ok: false };
          }
          const next = sessions.switchRole(enriched, target.id, { defaultShareFacts: target.shareFacts });
          pendingPersonaSync.set(channelKey, next.epoch);
          const modeLabel = next.shareFacts ? '开启（共享全局事实）' : '关闭（严格隔离）';
          const reply = `✅ 已在本地切换角色：${target.name}（${target.id}）\n共享事实：${modeLabel}\n会话轮次已重置（epoch=${next.epoch}），下一句将自动把新角色设定同步给云端/网页端（指令本身未发往云端）。`;
          await sendReply(enriched.replyContext, reply);
          sessions.recordAudit({
            platform: enriched.platform,
            channelType: enriched.channelType,
            channelId: enriched.channelId,
            senderId: enriched.senderId,
            roleId: next.activeRoleId,
            shareFacts: next.shareFacts,
            action: 'cmd:role',
            summary: `切换至 ${target.id} (epoch=${next.epoch})`,
          });
          return { handled: true, command: 'role', ok: true, binding: next };
        } catch (err) {
          await sendReply(enriched.replyContext, `切换角色失败：${err instanceof Error ? err.message : String(err)}`);
          return { handled: true, command: 'role', ok: false };
        }
      }

      if (cmd.kind === 'facts') {
        if (!enriched.isOwner) {
          await sendReply(enriched.replyContext, '仅管理员（Owner）可调整共享事实开关。');
          return { handled: true, command: 'facts', ok: false };
        }
        const next = sessions.setShareFacts(enriched, cmd.enabled);
        const reply = `共享事实开关已${next.shareFacts ? '开启' : '关闭（严格隔离全局事实）'}，会话已重置（epoch=${next.epoch}）。`;
        await sendReply(enriched.replyContext, reply);
        sessions.recordAudit({
          platform: enriched.platform,
          channelType: enriched.channelType,
          channelId: enriched.channelId,
          senderId: enriched.senderId,
          roleId: next.activeRoleId,
          shareFacts: next.shareFacts,
          action: 'cmd:facts',
          summary: `shareFacts=${next.shareFacts}`,
        });
        return { handled: true, command: 'facts', ok: true, binding: next };
      }

      if (cmd.kind === 'reset') {
        const next = sessions.resetSession(enriched);
        await sendReply(enriched.replyContext, `已清空当前短期上下文窗口（角色：${next.activeRoleId}，epoch=${next.epoch}）。`);
        return { handled: true, command: 'reset', ok: true, binding: next };
      }

      if (cmd.kind === 'status') {
        const b = sessions.getBinding(enriched);
        const pendingId = pendingConfirmTasks.get(channelKey) || '无';
        await sendReply(
          enriched.replyContext,
          `当前通道：${enriched.platform}/${enriched.channelType}\n角色：${b.activeRoleId}\n共享事实：${b.shareFacts ? '开启' : '关闭'}\n会话 epoch：${b.epoch}\n待确认任务：${pendingId}`,
        );
        return { handled: true, command: 'status', ok: true };
      }

      if (cmd.kind === 'room') {
        try {
          const { room, consensus } = await roomEngine.runHeadlessForIm({
            topic: cmd.topic,
            maxTurns: 4,
          });
          const seatsText = room.seats.map((s) => `${s.name}(${s.model})`).join(' × ');
          const summaryChunks = splitImReplyChunks(
            `💬 多模型讨论室已完成（${room.turnCount} 轮 · ${seatsText}）\n\n${consensus}\n\n完整记录可在本地查看：http://127.0.0.1:3737/ext/im-gateway/room`,
            {
              chunkChars: 1800,
              maxChunks: 5,
              shareFacts: sessions.getBinding(enriched).shareFacts,
              channelType: enriched.channelType,
            },
          );
          for (const part of summaryChunks) {
            await sendReply(enriched.replyContext, part);
          }
          return { handled: true, command: 'room', ok: true, roomId: room.id };
        } catch (err) {
          await sendReply(enriched.replyContext, `多模型讨论室执行失败：${err instanceof Error ? err.message : String(err)}`);
          return { handled: true, command: 'room', ok: false };
        }
      }

      if (cmd.kind === 'stop') {
        const runningRooms = roomEngine.listRooms().filter((r) => r.status === 'running' || r.status === 'paused');
        for (const r of runningRooms) roomEngine.stopRoom(r.id);
        await sendReply(enriched.replyContext, runningRooms.length ? `已停止 ${runningRooms.length} 个进行中的多模型讨论室。` : '当前没有进行中的讨论室。');
        return { handled: true, command: 'stop', ok: true };
      }

      if (cmd.kind === 'engine') {
        if (!enriched.isOwner) {
          await sendReply(enriched.replyContext, '仅管理员（Owner）可切换当前会话接入的客户端引擎。');
          return { handled: true, command: 'engine', ok: false };
        }
        const next = sessions.setClientEngine(enriched, cmd.engine);
        const eff = next.clientEngine || backendMode;
        await sendReply(enriched.replyContext, `已将当前会话接入客户端切换为：${eff}（epoch=${next.epoch}，后续消息将持续复用该客户端的持久化会话与工具能力）。`);
        return { handled: true, command: 'engine', ok: true, binding: next };
      }

      if (cmd.kind === 'agent') {
        if (!enriched.isOwner || enriched.channelType !== 'dm') {
          await sendReply(enriched.replyContext, `安全守卫拦截：仅管理员（Owner）私聊允许远程调用本机 ${cmd.agentId}。`);
          return { handled: true, command: 'agent', ok: false };
        }
        try {
          const out = await localAgents.runAgent(cmd.agentId, {
            prompt: cmd.prompt,
            isOwner: true,
          });
          const agentChunks = splitImReplyChunks(
            `[${out.label} · ${Math.round(out.latencyMs / 100) / 10}s]\n${out.content}`,
            {
              chunkChars: 1800,
              maxChunks: 5,
              shareFacts: sessions.getBinding(enriched).shareFacts,
              channelType: enriched.channelType,
            },
          );
          for (const part of agentChunks) {
            await sendReply(enriched.replyContext, part);
          }
          const formatted = agentChunks.join('\n');
          sessions.recordAudit({
            platform: enriched.platform,
            channelType: enriched.channelType,
            channelId: enriched.channelId,
            senderId: enriched.senderId,
            roleId: sessions.getBinding(enriched).activeRoleId,
            shareFacts: sessions.getBinding(enriched).shareFacts,
            action: `agent:${cmd.agentId}`,
            summary: formatted.slice(0, 120),
          });
          return { handled: true, command: 'agent', ok: true, agentId: cmd.agentId };
        } catch (err) {
          await sendReply(enriched.replyContext, `调用 ${cmd.agentId} 失败：${err instanceof Error ? err.message : String(err)}`);
          return { handled: true, command: 'agent', ok: false };
        }
      }

      if (cmd.kind === 'confirm') {
        // 优先检查 DSH 工具审批挂起队列
        const dshApproval = dshEngine.resolveApproval({
          decision: cmd.decision,
          confirmCode: cmd.confirmCode,
          actorId: enriched.senderId,
        });
        if (dshApproval.matched) {
          if (dshApproval.ok) {
            await sendReply(
              enriched.replyContext,
              cmd.decision === 'approve'
                ? `已放行 DSH 工具调用「${dshApproval.toolName}」（#${cmd.confirmCode}）。`
                : `已拒绝 DSH 工具调用「${dshApproval.toolName}」（#${cmd.confirmCode}）。`,
            );
          } else {
            await sendReply(enriched.replyContext, `审批失败：${dshApproval.error}`);
          }
          return { handled: true, command: 'confirm', ok: Boolean(dshApproval.ok) };
        }

        const taskId = pendingConfirmTasks.get(channelKey);
        if (!taskId) {
          await sendReply(enriched.replyContext, `当前没有待确认的高危任务（#${cmd.confirmCode}）。`);
          return { handled: true, command: 'confirm', ok: false };
        }
        const res = await fetchFn(`${routerUrl}/api/v1/tasks/${encodeURIComponent(taskId)}/confirm`, {
          method: 'POST',
          headers: routerHeaders(),
          body: JSON.stringify({
            decision: cmd.decision,
            confirmCode: cmd.confirmCode,
            actorId: enriched.senderId,
          }),
        });
        /** @type {Record<string, any>} */
        const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
        if (body.ok) {
          pendingConfirmTasks.delete(channelKey);
          await sendReply(
            enriched.replyContext,
            cmd.decision === 'approve'
              ? `已确认放行高危任务（#${cmd.confirmCode}），后台继续执行。`
              : `已拒绝并终止高危任务（#${cmd.confirmCode}）。`,
          );
        } else {
          await sendReply(enriched.replyContext, `确认失败：${body.error || '未知错误'}`);
        }
        return { handled: true, command: 'confirm', ok: Boolean(body.ok) };
      }
    }

    // 常规消息：优先本地 0 Token 拦截 /结果 /取回 /继续 /下一页（秒取长任务结果或超 5 条续页）
    const scopedChEarly = adapterId
      ? [enriched.channelType, adapterId, enriched.channelId].map(encodeURIComponent).join(':')
      : enriched.channelId;
    const earlyBindingKey = `${enriched.platform}:${scopedChEarly}`;
    if (!enriched.trustedRemote && /^\/(?:结果|取回|result|继续|下一页|next)$/i.test(String(enriched.text || '').trim())) {
      const pendingBox = pendingDeliveries.get(earlyBindingKey);
      if (pendingBox && Array.isArray(pendingBox.chunks) && pendingBox.chunks.length) {
        const isQqOff = enriched.platform === 'qq' && enriched.adapter === 'qq-official';
        const batchSize = isQqOff ? 5 : 20;
        const batch = pendingBox.chunks.slice(0, batchSize);
        const rest = pendingBox.chunks.slice(batchSize);
        for (let i = 0; i < batch.length; i += 1) {
          const isLastInBatch = i === batch.length - 1;
          const partText = (isLastInBatch && rest.length > 0)
            ? `${batch[i]}\n\n…（还有剩余 ${rest.length} 段，发「/继续」查看下一页）`
            : batch[i];
          await sendReply(enriched.replyContext, partText);
        }
        if (rest.length > 0) {
          pendingDeliveries.set(earlyBindingKey, { ...pendingBox, chunks: rest });
        } else {
          pendingDeliveries.delete(earlyBindingKey);
          const rec = recentCompleted.get(earlyBindingKey);
          if (rec) rec.undelivered = false;
        }
        return { handled: true, command: 'result', ok: true };
      }
      const running = [...inFlightTasks.values()].find((t) => t.bindingKey === earlyBindingKey);
      if (running) {
        const sec = Math.max(1, Math.round((Date.now() - running.startedAt) / 1000));
        await sendReply(enriched.replyContext, `⏳ 当前仍有任务正在通过 ${running.engineLabel} 处理中（已运行 ${sec}s），完成后可再发「/结果」取回。`);
        return { handled: true, command: 'result', ok: true };
      }
      await sendReply(enriched.replyContext, '当前没有待取回或待续页的内容。');
      return { handled: true, command: 'result', ok: true };
    }

    // 常规消息：双轨路由（💬 日常轨 + 🛠️ 工作轨 + 0 Token 本地意图分流闸门），同时自动继承 bot-default 预设
    const { binding, sessionId, sessionTag } = sessions.resolveSessionCoords(enriched);
    const incomingBotName = String(/** @type {any} */ (enriched).botName || '').trim();
    if (incomingBotName && binding.botName !== incomingBotName) {
      sessions.setDisplayMeta(enriched, { botName: incomingBotName });
    }
    const botDefaultBinding = adapterId
      ? sessions.listBindings()[`${enriched.platform}:bot-default:${adapterId}`] || null
      : null;
    const hasExplicitRoute = Boolean(binding.clientEngine || binding.model);
    const effClientEngine = hasExplicitRoute
      ? (binding.clientEngine || '')
      : (botDefaultBinding?.clientEngine || '');
    const effChatModel = hasExplicitRoute
      ? (binding.model || '')
      : (botDefaultBinding?.model || '');
    const effWorkModel = binding.workModel || (!hasExplicitRoute ? (botDefaultBinding?.workModel || '') : '');
    const effPermissionMode = binding.permissionMode || botDefaultBinding?.permissionMode || '';
    const effMemoryMode = binding.memoryMode
      || (binding.memoryProxy === false ? 'bypass' : (binding.shareFacts === false ? 'isolated' : ''))
      || botDefaultBinding?.memoryMode
      || (botDefaultBinding?.memoryProxy === false ? 'bypass' : (botDefaultBinding?.shareFacts === false ? 'isolated' : 'shared'));
    const effMemoryProxy = effMemoryMode !== 'bypass';
    const effIsolatedMemory = effMemoryMode === 'isolated';
    const intent = classifyIntentRoute(enriched.text);
    const dispatchText = intent.cleanedText || enriched.text;
    const hasWorkTrack = Boolean(effClientEngine && effClientEngine !== 'none' && effClientEngine !== 'openai-compat' && VALID_ENGINES.has(effClientEngine));
    const hasChatTrack = Boolean(effChatModel && effChatModel !== 'none');

    let activeEngine;
    if (hasWorkTrack && hasChatTrack) {
      activeEngine = intent.route === 'workbench' ? effClientEngine : 'openai-compat';
    } else if (effClientEngine === 'none' || (!hasWorkTrack && hasChatTrack)) {
      activeEngine = 'openai-compat';
    } else {
      activeEngine = effClientEngine && VALID_ENGINES.has(effClientEngine) ? effClientEngine : backendMode;
    }
    const flightId = enriched.trustedRemote && enriched.flightId
      ? String(enriched.flightId)
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const scopedCh = adapterId
      ? [enriched.channelType, adapterId, enriched.channelId].map(encodeURIComponent).join(':')
      : enriched.channelId;
    const bindingKey = `${enriched.platform}:${scopedCh}`;
    const engineLabel = activeEngine === 'openai-compat'
      ? ((effChatModel || defaultModel || '').includes('gemini') ? 'Gemini 网页端'
        : ((effChatModel || defaultModel || '').includes('deepseek') ? 'DeepSeek 网页端'
          : ((effChatModel || defaultModel || '').includes('chatgpt') ? 'ChatGPT 网页端' : '云端模型')))
      : (ENGINE_HUMAN_NAMES[activeEngine] || activeEngine);
    /** @type {Array<{ at: number, kind: string, text: string }>} */
    const flightTrace = [{ at: Date.now(), kind: 'stage', text: `收到消息，已路由至 ${engineLabel}` }];
    const pushTrace = (/** @type {string} */ kind, /** @type {string} */ text) => {
      const clean = String(text || '').trim();
      if (!clean) return;
      const at = Date.now();
      const clipped = clean.slice(0, 1500);
      flightTrace.push({ at, kind, text: clipped });
      if (flightTrace.length > 60) flightTrace.shift();
      controlPlane?.taskTrace({ bindingKey, taskId: flightId, kind, text: clipped, at });
    };
    const flightAbort = new AbortController();
    inFlightControllers.set(flightId, flightAbort);
    inFlightTasks.set(flightId, {
      id: flightId,
      bindingKey,
      adapterId: adapterId || '',
      platform: enriched.platform,
      channelId: enriched.channelId,
      botName: binding.botName || incomingBotName || enriched.platform,
      peerLabel: binding.peerLabel || enriched.peerLabel || '',
      engine: activeEngine,
      engineLabel,
      startedAt: Date.now(),
      preview: String(enriched.text || '').replace(/\s+/g, ' ').trim().slice(0, 40),
      trace: flightTrace,
    });
    controlPlane?.taskStarted({
      bindingKey,
      taskId: flightId,
      engineLabel,
      preview: String(enriched.text || '').trim(),
      startedAt: Date.now(),
    });
    // 已取消 8 秒加载中提示（避免打断聊天连贯性并节省 QQ 被动回复条数配额）
    const slowAckSent = false;
    let longWarnSent = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    const slowAckTimer = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    const longWarnTimer = (!opts.fetchFn && enriched.platform === 'qq')
      ? setTimeout(() => {
        if (!inFlightTasks.has(flightId)) return;
        longWarnSent = true;
        Promise.resolve(sendReply(enriched.replyContext, `⏳ 深度任务已运行 4 分半仍在继续；若超过 5 分钟未自动弹出，稍后发一句「/结果」即可秒取完整回复。`)).catch(() => {});
      }, 270_000)
      : null;

    /** @type {Record<string, any>} */
    let result;
    let usedFallback3742 = false;
    let terminalState = 'failed';
    let terminalReply = '';
    let terminalError = '';
    try {

    if (activeEngine === 'agy') {
      pushTrace('stage', `正在提交给反重力工作台（${effWorkModel || '默认模型'}）…`);
      // 反重力工作台（通过 ModelHub agy://local 锁定独立持久化会话，直接驱动反重力执行并返回结果）
      const slotSlug = `${enriched.platform}-${String(enriched.channelId || 'default').replace(/[^a-zA-Z0-9_-]/g, '').slice(-10) || 'main'}`.toLowerCase();
      const agyModel = `agy-local/im-${slotSlug}`;
      if (effWorkModel) {
        const mhOrigin = String(openaiBaseUrl || 'http://127.0.0.1:3738/v1').replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
        try {
          await fetchFn(`${mhOrigin}/api/agy/slot`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ slot: agyModel, agyModel: effWorkModel }),
          });
        } catch { /* ignore slot preset failure */ }
      }
      const headers = {
        'content-type': 'application/json',
        'x-cg-session-id': encodeURIComponent(sessionId).replaceAll('%3A', ':'),
        'x-session-id': encodeURIComponent(sessionId).replaceAll('%3A', ':'),
        'x-memorycore-persona': binding.activeRoleId,
        'x-mh-governor': effMemoryProxy ? '1' : '0',
      };
      if (openaiApiKey) headers.authorization = `Bearer ${openaiApiKey}`;
      const chatRes = await fetchFn(`${openaiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: flightAbort.signal,
        body: JSON.stringify({
          model: agyModel,
          messages: [{ role: 'user', content: dispatchText }],
        }),
      });
      /** @type {Record<string, any>} */
      const chatBody = await chatRes.json().catch(() => ({}));
      const replyText = String(chatBody?.choices?.[0]?.message?.content ?? '').trim();
      if (chatRes.ok && replyText && pendingPersonaSync.get(channelKey) === binding.epoch) {
        pendingPersonaSync.delete(channelKey);
      }
      result = chatRes.ok && replyText
        ? { ok: true, content: replyText, artifacts: [] }
        : { ok: false, noReplay: chatRes.headers?.get?.('x-modelhub-no-replay') === '1' || chatRes.status === 400, error: chatBody?.error?.message || `反重力工作台返回 HTTP ${chatRes.status}` };
    } else if (activeEngine === 'codex' || activeEngine === 'workbuddy' || activeEngine === 'qoder') {
      const isOwnerDm = enriched.isOwner === true && enriched.channelType === 'dm';
      if (!isOwnerDm && activeEngine === 'qoder') {
        result = { ok: false, error: '安全守卫拦截：Qoder 客户端会话仅允许管理员（Owner）私聊使用，群聊请切换为 DSH 或 OpenAI 兼容模式。' };
      } else {
        // 仅当记忆反代开启时走 memory-core 公开 HTTP 召回角色作用域记忆
        let memorySnippet = '';
        if (effMemoryProxy) {
          try {
            const recRes = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                query: enriched.text,
                personaId: binding.activeRoleId,
                sessionTag,
                ...(effIsolatedMemory ? { isolated: true, shareFactsOverride: false } : (binding.shareFacts === false ? { shareFactsOverride: false } : {})),
                fidelity: 'essence',
                limit: 6,
              }),
            });
            if (recRes.ok) {
              /** @type {Record<string, any>} */
              const recBody = await recRes.json().catch(() => ({}));
              const items = Array.isArray(recBody?.items) ? recBody.items : [];
              if (items.length > 0) {
                memorySnippet = items.map((/** @type {Record<string, any>} */ it) => `- [${it.kind || 'work'}] ${it.text}`).join('\n');
              }
            }
          } catch {
            /* ignore */
          }
        }
        const promptWithMem = (effMemoryProxy && memorySnippet)
          ? `【角色：${binding.activeRoleId} | 相关记忆】\n${memorySnippet}\n\n${enriched.text}`
          : enriched.text;
        try {
          pushTrace('stage', `正在启动 ${activeEngine} 客户端会话${effWorkModel ? `（模型：${effWorkModel}）` : ''}…`);
          const out = await localAgents.sendSessionTurn(activeEngine, {
            imSessionId: sessionId,
            prompt: promptWithMem,
            cwd: workspaceCwd,
            isOwner: isOwnerDm || enriched.isOwner === true,
            signal: flightAbort.signal,
            ...(effWorkModel ? { model: effWorkModel } : {}),
            ...(effPermissionMode ? { permissionMode: effPermissionMode } : {}),
            onTrace: (ev) => pushTrace(ev.kind || 'thought', ev.text || ''),
          });
          result = { ok: true, content: out.content, artifacts: [] };
        } catch (err) {
          result = { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    } else if (activeEngine === 'dsh') {
      // 1. 仅当记忆反代开启时走 memory-core 公开 HTTP 召回角色作用域记忆
      let memorySnippet = '';
      if (effMemoryProxy) {
        try {
          const recRes = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: enriched.text,
              personaId: binding.activeRoleId,
              sessionTag,
              ...(binding.shareFacts === false ? { shareFactsOverride: false } : {}),
              fidelity: 'essence',
              limit: 6,
            }),
          });
          if (recRes.ok) {
            /** @type {Record<string, any>} */
            const recBody = await recRes.json().catch(() => ({}));
            const items = Array.isArray(recBody?.items) ? recBody.items : [];
            if (items.length > 0) {
              memorySnippet = items.map((/** @type {Record<string, any>} */ it) => `- [${it.kind || 'work'}] ${it.text}`).join('\n');
            }
          }
        } catch {
          /* 记忆服务不可达时静默降级 */
        }
      }

      try {
        const dshOut = await dshEngine.sendTurn({
          imSessionId: sessionId,
          platform: enriched.platform,
          channelId: enriched.channelId,
          senderId: enriched.senderId,
          roleId: binding.activeRoleId,
          isOwner: enriched.isOwner,
          channelType: enriched.channelType,
          text: enriched.text,
          approvalSessionKey: bindingKey,
          memoryContext: memorySnippet,
          onProgress: enriched.channelType === 'dm'
            ? async (message) => {
              pushTrace('thought', message);
              await sendReply(enriched.replyContext, message);
            }
            : async (message) => { pushTrace('thought', message); },
          onApprovalPrompt: async (prompt) => {
            await sendReply(enriched.replyContext, prompt);
          },
        });
        result = { ok: true, content: dshOut.content, artifacts: [] };
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    } else if (activeEngine === 'openai-compat') {
      // 1. 记忆反代开启时：召回 MemoryCore 角色记忆 + 注入角色卡；关闭时：纯净直通原生云端/网页端
      /** @type {Array<{ role: string, content: string }>} */
      const messages = [];
      if (effMemoryProxy) {
        let memorySnippet = '';
        try {
          const recRes = await fetchFn(`${organUrl}/api/v1/organ/recall`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              query: enriched.text,
              personaId: binding.activeRoleId,
              sessionTag,
              ...(binding.shareFacts === false ? { shareFactsOverride: false } : {}),
              fidelity: 'essence',
              limit: 6,
            }),
          });
          if (recRes.ok) {
            /** @type {Record<string, any>} */
            const recBody = await recRes.json().catch(() => ({}));
            const items = Array.isArray(recBody?.items) ? recBody.items : [];
            if (items.length > 0) {
              memorySnippet = items.map((/** @type {Record<string, any>} */ it) => `- [${it.kind || 'work'}] ${it.text}`).join('\n');
            }
          }
        } catch {
          /* 记忆服务不可达时静默降级 */
        }

        let personaIntro = '请直接自然简洁回复，不要输出多余模板。';
        try {
          const pRes = await fetchFn(`${organUrl}/api/personas`);
          if (pRes && pRes.ok) {
            const pData = await pRes.json().catch(() => ({}));
            const pList = Array.isArray(pData?.personas) ? pData.personas : [];
            const hit = pList.find((/** @type {any} */ x) => x?.id === binding.activeRoleId);
            if (hit) {
              const pName = String(hit.name || '').trim();
              const pText = String(hit.pinnedText || '').trim().slice(0, 1200);
              if (pText) {
                personaIntro = `${pName ? `你当前扮演的角色是「${pName}」。\n` : ''}${pText}\n\n请严格保持上述人设，直接自然简洁回复，不要输出多余模板。`;
              } else if (pName) {
                personaIntro = `你当前扮演的角色是「${pName}」。请直接自然简洁回复，不要输出多余模板。`;
              }
            }
          }
        } catch { /* 读取失败时优雅降级 */ }
        const sysParts = [personaIntro];
        if (memorySnippet) sysParts.push(`【相关记忆】\n${memorySnippet}`);
        messages.push({ role: 'system', content: sysParts.join('\n\n') });
      }
      const outboundAttachments = Array.isArray(enriched.attachments)
        ? enriched.attachments
          .map((a) => ({
            url: String(a?.url || '').trim(),
            filename: String(a?.filename || a?.name || '').trim(),
            contentType: String(a?.content_type || a?.contentType || '').trim(),
            size: Number(a?.size || 0) || 0,
          }))
          .filter((a) => /^https?:\/\//i.test(a.url))
          .slice(0, 4)
        : [];
      const finalUserText = String(dispatchText || '').trim()
        || (outboundAttachments.length ? '请查看我发送的图片或文件附件。' : '');
      messages.push({ role: 'user', content: finalUserText });

      const forceSyncPersona = effMemoryProxy && pendingPersonaSync.get(channelKey) === binding.epoch;

      /** @type {Record<string, string>} */
      const headers = {
        'content-type': 'application/json',
        'x-cg-session-id': encodeURIComponent(sessionId).replaceAll('%3A', ':'),
        'x-session-id': encodeURIComponent(sessionId).replaceAll('%3A', ':'),
        'x-memorycore-persona': binding.activeRoleId,
        'x-mh-governor': effMemoryProxy ? '1' : '0',
        ...(forceSyncPersona ? { 'x-webchat-force-system': '1' } : {}),
      };
      if (openaiApiKey) headers.authorization = `Bearer ${openaiApiKey}`;

      pushTrace('stage', `正在请求 ${engineLabel} 生成回复…${outboundAttachments.length ? `（含 ${outboundAttachments.length} 个附件）` : ''}`);
      const chatRes = await fetchFn(`${openaiBaseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        signal: flightAbort.signal,
        body: JSON.stringify({
          model: effChatModel || defaultModel,
          messages,
          ...(outboundAttachments.length ? { webchat_attachments: outboundAttachments } : {}),
        }),
      });
      /** @type {Record<string, any>} */
      const chatBody = await chatRes.json().catch(() => ({}));
      const replyText = String(chatBody?.choices?.[0]?.message?.content ?? '').trim();
      if (chatRes.ok && replyText && pendingPersonaSync.get(channelKey) === binding.epoch) {
        pendingPersonaSync.delete(channelKey);
      }
      result = chatRes.ok && replyText
        ? { ok: true, content: replyText, artifacts: [] }
        : { ok: false, noReplay: chatRes.headers?.get?.('x-modelhub-no-replay') === '1' || chatRes.status === 400, error: chatBody?.error?.message || `上游模型返回 HTTP ${chatRes.status}` };
    } else {
      const dispatchRes = await fetchFn(`${routerUrl}/api/v1/dispatch`, {
        method: 'POST',
        headers: routerHeaders(),
        body: JSON.stringify({
          instruction: enriched.text,
          sessionId,
          personaId: binding.activeRoleId,
          shareFacts: binding.shareFacts,
          sessionTag,
          requesterId: enriched.senderId,
        }),
      });
      result = await dispatchRes.json().catch(() => ({ ok: false, error: `router HTTP ${dispatchRes.status}` }));
    }

    // 默认优先指向客户端；客户端未启动或未登录时自动拉起并切换至本地 3742 工作台并明确提示
    if (sessions.resolveSessionCoords(enriched).sessionId !== sessionId) {
      terminalState = 'aborted';
      terminalError = '会话记忆模式或角色已变更，本轮任务已中止';
      return { handled: true, stale: true };
    }
    if (!result?.noReplay && activeEngine !== 'strategy-router' && !opts.fetchFn && needsFallbackTo3742(result)) {
      const srReady = await ensureStrategyRouterReady();
      if (srReady) {
        try {
          const fbRes = await fetchFn(`${routerUrl}/api/v1/dispatch`, {
            method: 'POST',
            headers: routerHeaders(),
            body: JSON.stringify({
              instruction: dispatchText,
              sessionId,
              personaId: binding.activeRoleId,
              shareFacts: binding.shareFacts,
              sessionTag,
              requesterId: enriched.senderId,
            }),
          });
          /** @type {Record<string, any>} */
          const fbBody = await fbRes.json().catch(() => ({}));
          if (fbRes.ok && fbBody?.ok !== false && String(fbBody?.content ?? fbBody?.reply ?? '').trim()) {
            usedFallback3742 = true;
            const reasonHint = result?.ok ? String(result.content || '').slice(0, 48) : String(result?.error || '客户端未就绪');
            result = {
              ok: true,
              content: `⚠️ 客户端（${activeEngine}）未启动或未登录（${reasonHint}），已自动切换至本地 3742 工作台处理：\n\n${String(fbBody?.content ?? fbBody?.reply ?? '').trim()}`,
              artifacts: Array.isArray(fbBody?.artifacts) ? fbBody.artifacts : [],
            };
          }
        } catch { /* 兜底失败时保留原错误 */ }
      }
    }

    if (sessions.resolveSessionCoords(enriched).sessionId !== sessionId) {
      terminalState = 'aborted';
      terminalError = '会话记忆模式或角色已变更，本轮任务已中止';
      return { handled: true, stale: true };
    }
    if (result?.pendingConfirm?.confirmCode && result?.taskId) {
      pendingConfirmTasks.set(channelKey, String(result.taskId));
      const prompt = redactOutboundText(
        `⚠️ 高危操作待确认：${result.pendingConfirm.confirmPrompt}\n回复「确认 #${result.pendingConfirm.confirmCode}」放行，或「取消 #${result.pendingConfirm.confirmCode}」终止。`,
        { shareFacts: binding.shareFacts, channelType: enriched.channelType },
      );
      await sendReply(enriched.replyContext, prompt);
      terminalState = 'waiting_approval';
      terminalError = '等待高危操作确认';
      return { handled: true, waitingConfirm: true, taskId: result.taskId };
    }

    const rawReply = result.ok
      ? String(result.content || result.output || '任务已完成。')
      : `执行失败：${result.error || '未知错误'}`;

    const cleanedFull = redactOutboundText(String(rawReply || '').trim(), {
      shareFacts: binding.shareFacts,
      channelType: enriched.channelType,
    });
    terminalState = result.ok ? 'completed' : 'failed';
    terminalReply = result.ok ? cleanedFull : '';
    terminalError = result.ok ? '' : String(result.error || rawReply || '任务执行失败').slice(0, 1000);
    const savedReplyId = saveFullReply(cleanedFull, binding.activeRoleId, {
      platform: enriched.platform,
      botName: binding.botName || incomingBotName || enriched.platform,
      peerLabel: binding.peerLabel || enriched.senderId,
      engine: usedFallback3742 ? 'strategy-router(fallback)' : activeEngine,
      model: activeEngine === 'openai-compat' ? (effChatModel || defaultModel) : activeEngine,
      prompt: enriched.text,
    });
    const replyViewUrl = usedFallback3742 || activeEngine === 'strategy-router'
      ? routerUrl
      : `${organUrl}/ext/im-gateway/reply/${savedReplyId}`;
    const usedAckCount = (slowAckSent ? 1 : 0) + (longWarnSent ? 1 : 0);
    const isQqOfficial = enriched.platform === 'qq' && enriched.adapter === 'qq-official';
    const pageLimit = isQqOfficial ? Math.max(1, 5 - usedAckCount) : 20;

    // 拆出网页端图片标记，按每条消息配额精确分页（避免 QQ 官方 5 条硬上限吞掉第 6+ 张图）
    const LOCAL_IMG_TOKEN_RE = /!\[[^\]]*\]\(http:\/\/127\.0\.0\.1:3738\/api\/webchat\/media\/[A-Za-z0-9._-]+\)/g;
    const rawStr = String(rawReply || '');
    const extractedImages = rawStr.match(LOCAL_IMG_TOKEN_RE) || [];
    const textWithoutImages = rawStr.replace(LOCAL_IMG_TOKEN_RE, '').replace(/\n{3,}/g, '\n\n').trim();

    /** @type {string[]} */
    let allChunks;
    if (extractedImages.length > 0 && isQqOfficial) {
      const textChunks = textWithoutImages
        ? splitImReplyChunks(textWithoutImages, {
          artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
          chunkChars: 2800,
          maxChunks: 40,
          dashboardUrl: replyViewUrl,
          shareFacts: binding.shareFacts,
          channelType: enriched.channelType,
        })
        : [];
      // 首张图与第一段正文合并为 1 条图文消息，其余每张图占 1 条（精准匹配 QQ 官方 msg_type: 7 配额）
      if (textChunks.length > 0) {
        allChunks = [`${textChunks[0]}\n\n${extractedImages[0]}`, ...textChunks.slice(1), ...extractedImages.slice(1)];
      } else {
        allChunks = [...extractedImages];
      }
    } else {
      allChunks = splitImReplyChunks(rawReply, {
        artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
        chunkChars: 2800,
        maxChunks: 40,
        dashboardUrl: replyViewUrl,
        shareFacts: binding.shareFacts,
        channelType: enriched.channelType,
      });
    }

    const replyChunks = allChunks.slice(0, pageLimit);
    const overflowChunks = allChunks.slice(pageLimit);
    if (overflowChunks.length > 0 && replyChunks.length > 0) {
      const overflowImgCount = overflowChunks.filter((c) => c.includes('/api/webchat/media/')).length;
      const hint = overflowImgCount > 0
        ? `（还有剩余 ${overflowChunks.length} 条/含 ${overflowImgCount} 张图，发「/继续」秒取剩余）`
        : `…（还有剩余 ${overflowChunks.length} 段，发「/继续」查看下一页）`;
      // 把提示附在第一条带文字的块里（避免附在纯图块里把文字拆丢）
      replyChunks[0] = `${replyChunks[0]}\n\n${hint}`;
    }
    let undelivered = false;
    try {
      for (const part of replyChunks) {
        await sendReply(enriched.replyContext, part);
      }
      if (overflowChunks.length > 0) {
        pendingDeliveries.set(bindingKey, {
          chunks: overflowChunks,
          replyId: savedReplyId,
          savedAt: Date.now(),
          engineLabel,
        });
      }
    } catch (sendErr) {
      // QQ 官方 msg_id 超过 5 分钟过期拒收时，自动转存完整结果至待取信箱（发 /结果 即可秒取）
      undelivered = true;
      pendingDeliveries.set(bindingKey, {
        chunks: allChunks,
        replyId: savedReplyId,
        savedAt: Date.now(),
        engineLabel,
      });
      logger.warn('[im-gateway] 回发失败（可能超过 5 分钟），已存入待取信箱：', sendErr instanceof Error ? sendErr.message : String(sendErr));
    }
    const formatted = replyChunks.join('\n');
    pushTrace('stage', result.ok ? (undelivered ? '任务已完成（已转存待取信箱）' : '任务已完成并回发') : `执行失败：${result.error || '未知错误'}`);
    recentCompleted.set(bindingKey, {
      bindingKey,
      ok: Boolean(result.ok),
      replyId: savedReplyId,
      completedAt: Date.now(),
      engineLabel,
      undelivered,
      preview: String(enriched.text || '').replace(/\s+/g, ' ').trim().slice(0, 60),
      reply: cleanedFull.slice(0, 4000),
      trace: flightTrace.slice(-60),
    });

    sessions.recordAudit({
      platform: enriched.platform,
      channelType: enriched.channelType,
      channelId: enriched.channelId,
      senderId: enriched.senderId,
      roleId: binding.activeRoleId,
      shareFacts: binding.shareFacts,
      action: result.ok ? (undelivered ? 'dispatch:mailbox' : 'dispatch:ok') : 'dispatch:fail',
      summary: formatted.slice(0, 120),
    });

    return { handled: true, ok: Boolean(result.ok), reply: formatted, undelivered };
    } finally {
      if (slowAckTimer) clearTimeout(slowAckTimer);
      if (longWarnTimer) clearTimeout(longWarnTimer);
      inFlightControllers.delete(flightId);
      inFlightTasks.delete(flightId);
      if (terminalState === 'failed' && /abort|中止/i.test(terminalError)) terminalState = 'aborted';
      controlPlane?.taskFinished({
        bindingKey,
        taskId: flightId,
        state: terminalState,
        ok: terminalState === 'completed',
        reply: terminalReply,
        error: terminalError || (terminalState === 'failed' ? '任务执行异常' : ''),
      });
    }
  }

  const mobileWizard = createMobileWizard();
  const workspaceApprovals = createWorkspaceApprovalProvider({
    source: 'codex',
    onEvent: (event) => controlPlane?.notifyApprovalEvent(event),
  });
  const approvalProviders = [workspaceApprovals];
  if (typeof dshEngine.listApprovals === 'function' && typeof dshEngine.resolveApprovalById === 'function') {
    approvalProviders.push({
      source: 'dsh',
      list: () => dshEngine.listApprovals(),
      resolve: (input) => dshEngine.resolveApprovalById(input),
    });
  }
  if (Array.isArray(opts.approvalProviders)) {
    approvalProviders.push(...opts.approvalProviders);
  }
  controlPlane = createControlPlane({
    sessions,
    approvalProviders,
    getInFlight: () => inFlightTasks,
    getControllers: () => inFlightControllers,
    getRecent: () => recentCompleted,
    getDefaultEngine: () => backendMode,
    runCommand: (env, sendReply) => handleEnvelope(/** @type {any} */ (env), sendReply),
    logger,
  });

  /**
   * @param {any} adapter
   */
  function registerAdapter(adapter) {
    adapters.set(adapter.id, adapter);
  }

  /**
   * 创建本地回环控制面 HTTP 服务（默认绑定 127.0.0.1:3743），供 strategy-router 面板消费。
   * @param {{ host?: string, port?: number }} [srvOpts]
   */
  function createControlServer(srvOpts = {}) {
    const host = srvOpts.host || '127.0.0.1';
    const port = Number(srvOpts.port ?? 3743);

    const server = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url || '/', `http://${host}:${port}`);

        if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
          if (existsSync(CONSOLE_HTML_PATH)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(readFileSync(CONSOLE_HTML_PATH, 'utf8'));
            return;
          }
        }

        if (req.method === 'GET' && (url.pathname === '/room' || url.pathname === '/room.html')) {
          if (existsSync(ROOM_HTML_PATH)) {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
            res.end(readFileSync(ROOM_HTML_PATH, 'utf8'));
            return;
          }
        }

        // === 多模型自主讨论室 HTTP / SSE 路由 ===
        if (req.method === 'GET' && url.pathname === '/api/v1/room/meta') {
          const [models, personas] = await Promise.all([
            roomEngine.listModels(),
            fetchPersonas().catch(() => [{ id: 'default', name: '默认角色', shareFacts: true }]),
          ]);
          sendJson(res, 200, { ok: true, templates: roomEngine.getAllTemplates(), models, personas });
          return;
        }

        if (url.pathname === '/api/v1/room/templates' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, templates: roomEngine.getAllTemplates() });
          return;
        }

        if (url.pathname === '/api/v1/room/templates' && req.method === 'POST') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const tpl = roomEngine.saveTemplate({
            id: body.id,
            label: body.label,
            desc: body.desc,
            mode: body.mode,
            maxTurns: body.maxTurns,
            seats: body.seats,
          });
          sendJson(res, 200, { ok: true, template: tpl, templates: roomEngine.getAllTemplates() });
          return;
        }

        const tplDelMatch = /^\/api\/v1\/room\/templates\/([^/]+)$/.exec(url.pathname);
        if (tplDelMatch && req.method === 'DELETE') {
          const tplId = decodeURIComponent(tplDelMatch[1]);
          sendJson(res, 200, roomEngine.deleteTemplate(tplId));
          return;
        }

        if (url.pathname === '/api/v1/rooms' && req.method === 'GET') {
          sendJson(res, 200, { ok: true, rooms: roomEngine.listRooms() });
          return;
        }

        if (url.pathname === '/api/v1/rooms' && req.method === 'POST') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const room = roomEngine.createRoom({
            title: body.title,
            topic: body.topic,
            templateId: body.templateId,
            mode: body.mode,
            maxTurns: body.maxTurns,
            seats: body.seats,
          });
          sendJson(res, 200, { ok: true, room });
          return;
        }

        const roomStreamMatch = /^\/api\/v1\/rooms\/([^/]+)\/stream$/.exec(url.pathname);
        if (roomStreamMatch && req.method === 'GET') {
          const roomId = decodeURIComponent(roomStreamMatch[1]);
          const room = roomEngine.getRoom(roomId);
          if (!room) {
            sendJson(res, 404, { ok: false, error: `讨论室不存在：${roomId}` });
            return;
          }
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
          });
          const writeEvt = (/** @type {string} */ type, /** @type {any} */ data) => {
            res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
          };
          writeEvt('room_state', room);
          const unsub = roomEngine.subscribe(roomId, (evt) => writeEvt(evt.type, evt.data));
          const hb = setInterval(() => res.write(': ping\n\n'), 15_000);
          req.on('close', () => {
            clearInterval(hb);
            unsub();
          });
          return;
        }

        const roomActionMatch = /^\/api\/v1\/rooms\/([^/]+)\/(start|pause|stop|interject|consensus|remember|export)$/.exec(url.pathname);
        if (roomActionMatch) {
          const roomId = decodeURIComponent(roomActionMatch[1]);
          const action = roomActionMatch[2];
          if (action === 'export' && req.method === 'GET') {
            const md = roomEngine.exportMarkdown(roomId);
            res.writeHead(200, {
              'content-type': 'text/markdown; charset=utf-8',
              'content-disposition': `attachment; filename="${roomId}.md"`,
            });
            res.end(md);
            return;
          }
          if (req.method === 'POST') {
            const raw = await readRawBody(req);
            /** @type {Record<string, any>} */
            const body = JSON.parse(raw.toString('utf8') || '{}');
            if (action === 'start') {
              const room = await roomEngine.startRoom(roomId, { additionalTurns: body.additionalTurns });
              sendJson(res, 200, { ok: true, room });
              return;
            }
            if (action === 'pause') {
              sendJson(res, 200, { ok: true, room: roomEngine.pauseRoom(roomId) });
              return;
            }
            if (action === 'stop') {
              sendJson(res, 200, { ok: true, room: roomEngine.stopRoom(roomId) });
              return;
            }
            if (action === 'interject') {
              const out = roomEngine.interject(roomId, { text: body.text, targetSeatId: body.targetSeatId });
              sendJson(res, 200, { ok: true, ...out });
              return;
            }
            if (action === 'consensus') {
              const out = await roomEngine.synthesizeConsensus(roomId, {
                writeToMemory: body.writeToMemory === true,
                model: body.model,
              });
              sendJson(res, 200, { ok: true, ...out });
              return;
            }
            if (action === 'remember') {
              const out = await roomEngine.rememberMessage(roomId, String(body.msgId || ''));
              sendJson(res, 200, out);
              return;
            }
          }
        }

        const roomItemMatch = /^\/api\/v1\/rooms\/([^/]+)$/.exec(url.pathname);
        if (roomItemMatch) {
          const roomId = decodeURIComponent(roomItemMatch[1]);
          if (req.method === 'GET') {
            const room = roomEngine.getRoom(roomId);
            if (!room) { sendJson(res, 404, { ok: false, error: `讨论室不存在：${roomId}` }); return; }
            sendJson(res, 200, { ok: true, room });
            return;
          }
          if (req.method === 'PATCH') {
            const raw = await readRawBody(req);
            /** @type {Record<string, any>} */
            const body = JSON.parse(raw.toString('utf8') || '{}');
            const room = roomEngine.updateRoom(roomId, body);
            sendJson(res, 200, { ok: true, room });
            return;
          }
          if (req.method === 'DELETE') {
            sendJson(res, 200, roomEngine.deleteRoom(roomId));
            return;
          }
        }

        if (req.method === 'GET' && url.pathname === '/health') {
          sendJson(res, 200, {
            ok: true,
            service: 'im-gateway',
            backendMode,
            adapters: [...adapters.values()].map((a) => a.getStatus()),
          });
          return;
        }

        // 手机远程接入 4 步向导（仅限本机回环管理台调用）
        if (url.pathname.startsWith('/api/v1/im/mobile-wizard')) {
          if (!isLoopbackAddress(req.socket.remoteAddress)) {
            sendJson(res, 403, { ok: false, error: 'loopback_only' });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/v1/im/mobile-wizard/status') {
            sendJson(res, 200, await mobileWizard.getStatus());
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/v1/im/mobile-wizard/tunnel/start') {
            const out = await mobileWizard.startTunnel();
            sendJson(res, out.status || 200, out);
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/v1/im/mobile-wizard/tunnel/stop') {
            const out = mobileWizard.stopTunnel();
            sendJson(res, out.status || 200, out);
            return;
          }
          if (req.method === 'POST' && (url.pathname === '/api/v1/im/mobile-wizard/apply' || url.pathname === '/api/v1/im/mobile-wizard/pairing')) {
            let body = {};
            try {
              const raw = await readRawBody(req);
              body = JSON.parse(raw.toString('utf8') || '{}');
            } catch {
              sendJson(res, 400, { ok: false, error: 'invalid_json' });
              return;
            }
            const out = url.pathname.endsWith('/apply')
              ? await mobileWizard.applyStudioConfig(body)
              : await mobileWizard.createPairing(body);
            sendJson(res, out.status || 200, out);
            return;
          }
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }

        if (url.pathname.startsWith('/api/v1/im/control')) {
          if (!isLoopbackAddress(req.socket.remoteAddress)) {
            sendJson(res, 403, { ok: false, error: 'loopback_only' });
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/v1/im/control/stream') {
            await controlPlane.stream(req, res);
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/v1/im/control/sessions') {
            sendJson(res, 200, await controlPlane.listSessions());
            return;
          }
          if (req.method === 'GET' && url.pathname === '/api/v1/im/control/approvals') {
            sendJson(res, 200, { ok: true, items: await controlPlane.listApprovals() });
            return;
          }
          if (req.method === 'POST' && url.pathname === '/api/v1/im/control/approvals/request') {
            let body = {};
            try {
              const raw = await readRawBody(req);
              body = JSON.parse(raw.toString('utf8') || '{}');
            } catch {
              sendJson(res, 400, { ok: false, error: 'invalid_json' });
              return;
            }
            const out = workspaceApprovals.request(body);
            sendJson(res, out.status, out.ok ? { ok: true, approval: out.approval } : { ok: false, error: out.error });
            return;
          }
          const sessionActionMatch = /^\/api\/v1\/im\/control\/sessions\/([^/]+)\/(command|abort|memory-mode)$/.exec(url.pathname);
          if (sessionActionMatch) {
            const sessionId = decodeURIComponent(sessionActionMatch[1]);
            const action = sessionActionMatch[2];
            const expectedMethod = action === 'memory-mode' ? 'PUT' : 'POST';
            if (req.method !== expectedMethod) {
              sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
              return;
            }
            let body = {};
            try {
              const raw = await readRawBody(req);
              body = JSON.parse(raw.toString('utf8') || '{}');
            } catch {
              sendJson(res, 400, { ok: false, error: 'invalid_json' });
              return;
            }
            const out = await (action === 'command'
              ? controlPlane.command(sessionId, body, req.headers['idempotency-key'])
              : (action === 'abort'
                ? controlPlane.abort(sessionId, body)
                : controlPlane.setMemoryMode(sessionId, body)));
            sendJson(res, out.status, out.body);
            return;
          }
          const approvalMatch = /^\/api\/v1\/im\/control\/approvals\/([^/]+)$/.exec(url.pathname);
          if (approvalMatch) {
            const approvalId = decodeURIComponent(approvalMatch[1]);
            if (req.method === 'GET') {
              const item = workspaceApprovals.get(approvalId);
              if (!item) {
                sendJson(res, 404, { ok: false, error: 'approval_not_found' });
                return;
              }
              sendJson(res, 200, { ok: true, approval: item });
              return;
            }
            if (req.method !== 'POST') {
              sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
              return;
            }
            let body = {};
            try {
              const raw = await readRawBody(req);
              body = JSON.parse(raw.toString('utf8') || '{}');
            } catch {
              sendJson(res, 400, { ok: false, error: 'invalid_json' });
              return;
            }
            const out = await controlPlane.resolveApproval(decodeURIComponent(approvalMatch[1]), body);
            sendJson(res, out.status, out.body);
            return;
          }
          sendJson(res, 404, { ok: false, error: 'not_found' });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/personas') {
          try {
            const pRes = await fetchFn(`${organUrl}/api/personas`).catch(() => null);
            if (pRes && pRes.ok) {
              const pBody = await pRes.json().catch(() => ({}));
              if (Array.isArray(pBody?.personas) && pBody.personas.length) {
                sendJson(res, 200, { ok: true, items: pBody.personas });
                return;
              }
            }
            const items = await fetchPersonas();
            sendJson(res, 200, { ok: true, items });
          } catch {
            sendJson(res, 200, { ok: true, items: [{ id: 'default', name: '默认角色', shareFacts: true }] });
          }
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/config') {
          const qq = runtimeConfig.channels?.qqOfficial || {};
          const ob = runtimeConfig.channels?.qqOneBot || {};
          const wx = runtimeConfig.channels?.wechatIlink || {};
          const envSecret = process.env[qq.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET'] || '';
          const envAppId = process.env[qq.appIdEnv || 'QQ_BOT_APP_ID'] || '';
          sendJson(res, 200, {
            ok: true,
            config: {
              organUrl,
              backend: { mode: backendMode, dshBaseUrl, ownerPreset, nonOwnerPreset, workspaceCwd, openaiBaseUrl, model: defaultModel, routerUrl },
              dshStatus: dshEngine.getStatus(),
              owners: sessions.getWhitelist().owners,
              allow: sessions.getWhitelist().allow,
              accountPolicies: sessions.getAccountPolicies(),
              channels: {
                qqOfficial: {
                  enabled: Boolean(qq.enabled),
                  officialLevel: 'official',
                  mode: qq.mode === 'webhook' ? 'webhook' : 'ws',
                  sandbox: Boolean(qq.sandbox),
                  appId: String(qq.appId || envAppId || ''),
                  hasClientSecret: Boolean(qq.clientSecret || envSecret),
                },
                qqOneBot: {
                  enabled: Boolean(ob.enabled),
                  officialLevel: 'unofficial',
                  acknowledgeRisk: Boolean(ob.acknowledgeRisk),
                  wsUrl: String(ob.wsUrl || 'ws://127.0.0.1:3001'),
                  httpUrl: String(ob.httpUrl || 'http://127.0.0.1:3000'),
                  webuiUrl: String(ob.webuiUrl || 'http://127.0.0.1:5099'),
                  hasAccessToken: Boolean(ob.accessToken),
                  groupRequireAt: ob.groupRequireAt !== false,
                  messageFormat: ob.messageFormat === 'string' ? 'string' : 'array',
                  reportSelfMessage: ob.reportSelfMessage === true,
                  reconnectMs: Number(ob.reconnectMs ?? 5000),
                  apiTimeoutMs: Number(ob.apiTimeoutMs ?? 15000),
                  heartbeatIntervalMs: Number(ob.heartbeatIntervalMs ?? 30000),
                },
                wechatIlink: {
                  enabled: Boolean(wx.enabled),
                  officialLevel: 'semi-official',
                  acknowledgeRisk: Boolean(wx.acknowledgeRisk),
                  baseUrl: String(wx.baseUrl || 'https://ilinkai.weixin.qq.com'),
                  pollTimeoutMs: Number(wx.pollTimeoutMs || 35000),
                },
                wechatBots: normalizeWechatBots(runtimeConfig.channels),
                qqBots: normalizeQqBots(runtimeConfig.channels).map(({ clientSecret: _sec, ...rest }) => rest),
              },
            },
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/config') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const patch = JSON.parse(raw.toString('utf8') || '{}');
          if (patch.backend && typeof patch.backend === 'object') {
            if (VALID_ENGINES.has(patch.backend.mode)) {
              backendMode = patch.backend.mode;
            }
            if (typeof patch.backend.dshBaseUrl === 'string' && patch.backend.dshBaseUrl.trim()) {
              dshBaseUrl = trimSlash(patch.backend.dshBaseUrl.trim());
            }
            if (typeof patch.backend.ownerPreset === 'string' && patch.backend.ownerPreset.trim()) {
              ownerPreset = patch.backend.ownerPreset.trim();
            }
            if (typeof patch.backend.nonOwnerPreset === 'string' && patch.backend.nonOwnerPreset.trim()) {
              nonOwnerPreset = patch.backend.nonOwnerPreset.trim();
            }
            if (typeof patch.backend.workspaceCwd === 'string' && patch.backend.workspaceCwd.trim()) {
              workspaceCwd = patch.backend.workspaceCwd.trim();
              localAgents.setDefaultCwd(workspaceCwd);
            }
            dshEngine.updateConfig({ baseUrl: dshBaseUrl, ownerPreset, nonOwnerPreset });
            if (typeof patch.backend.openaiBaseUrl === 'string' && patch.backend.openaiBaseUrl.trim()) {
              openaiBaseUrl = trimSlash(patch.backend.openaiBaseUrl.trim());
            }
            if (typeof patch.backend.model === 'string' && patch.backend.model.trim()) {
              defaultModel = patch.backend.model.trim();
            }
            if (typeof patch.backend.routerUrl === 'string' && patch.backend.routerUrl.trim()) {
              routerUrl = trimSlash(patch.backend.routerUrl.trim());
            }
            runtimeConfig.backend = { mode: backendMode, dshBaseUrl, ownerPreset, nonOwnerPreset, workspaceCwd, openaiBaseUrl, model: defaultModel, routerUrl };
          }
          if (patch.owners || patch.allow || patch.accountPolicies) {
            sessions.updateWhitelist({
              owners: patch.owners,
              allow: patch.allow,
              accountPolicies: patch.accountPolicies,
            });
            const wl = sessions.getWhitelist();
            runtimeConfig.owners = wl.owners;
            runtimeConfig.allow = wl.allow;
            runtimeConfig.accountPolicies = wl.accountPolicies;
          }
          if (patch.channels && typeof patch.channels === 'object') {
            runtimeConfig.channels = runtimeConfig.channels || {};
            if (Array.isArray(patch.channels.qqBots)) {
              const prevList = normalizeQqBots(runtimeConfig.channels);
              const prevMap = new Map(prevList.map((b) => [b.id, b]));
              const cleaned = patch.channels.qqBots
                .filter((/** @type {any} */ b) => b && typeof b === 'object')
                .map((/** @type {any} */ b, /** @type {number} */ idx) => {
                  const id = String(b.id || (idx === 0 ? 'default' : `qq-${idx + 1}`)).trim() || `qq-${idx + 1}`;
                  const prev = prevMap.get(id);
                  const nextSecret = String(b.clientSecret || '').trim() || prev?.clientSecret || '';
                  return {
                    id,
                    name: String(b.name || (idx === 0 ? 'QQ Bot #1' : `QQ Bot #${idx + 1}`)).trim(),
                    enabled: Boolean(b.enabled),
                    officialLevel: 'official',
                    mode: b.mode === 'webhook' ? 'webhook' : 'ws',
                    sandbox: Boolean(b.sandbox),
                    appId: String(b.appId || '').trim(),
                    clientSecret: nextSecret,
                  };
                });
              runtimeConfig.channels.qqBots = cleaned.length ? cleaned : normalizeQqBots({}).map(({ hasClientSecret: _h, ...rest }) => rest);
              const defQq = runtimeConfig.channels.qqBots.find((/** @type {any} */ b) => b.id === 'default') || runtimeConfig.channels.qqBots[0];
              if (defQq) {
                runtimeConfig.channels.qqOfficial = {
                  enabled: defQq.enabled,
                  officialLevel: 'official',
                  mode: defQq.mode,
                  sandbox: defQq.sandbox,
                  appId: defQq.appId,
                  clientSecret: defQq.clientSecret,
                };
              }
            }
            if (patch.channels.qqOfficial && typeof patch.channels.qqOfficial === 'object') {
              const prevQq = runtimeConfig.channels.qqOfficial || {};
              const nextQq = { ...prevQq, ...patch.channels.qqOfficial };
              // 留空 clientSecret 时保留已有密钥，不误清空
              if (!patch.channels.qqOfficial.clientSecret) {
                nextQq.clientSecret = prevQq.clientSecret || '';
              }
              runtimeConfig.channels.qqOfficial = nextQq;
            }
            if (patch.channels.qqOneBot && typeof patch.channels.qqOneBot === 'object') {
              const prevOb = runtimeConfig.channels.qqOneBot || {};
              const nextOb = { ...prevOb, ...patch.channels.qqOneBot };
              if (!patch.channels.qqOneBot.accessToken) {
                nextOb.accessToken = prevOb.accessToken || '';
              }
              runtimeConfig.channels.qqOneBot = nextOb;
            }
            if (patch.channels.wechatIlink && typeof patch.channels.wechatIlink === 'object') {
              const prevWx = runtimeConfig.channels.wechatIlink || {};
              runtimeConfig.channels.wechatIlink = { ...prevWx, ...patch.channels.wechatIlink };
              if (Array.isArray(runtimeConfig.channels.wechatBots)) {
                const def = runtimeConfig.channels.wechatBots.find((/** @type {any} */ b) => b.id === 'default');
                if (def) Object.assign(def, patch.channels.wechatIlink);
              }
            }
            if (Array.isArray(patch.channels.wechatBots)) {
              const cleaned = patch.channels.wechatBots
                .filter((/** @type {any} */ b) => b && typeof b === 'object')
                .map((/** @type {any} */ b, /** @type {number} */ idx) => ({
                  id: String(b.id || (idx === 0 ? 'default' : `bot-${idx + 1}`)).trim().replace(/[^a-zA-Z0-9_-]/g, '') || `bot-${idx + 1}`,
                  name: String(b.name || `微信 Bot #${idx + 1}`).trim() || `微信 Bot #${idx + 1}`,
                  enabled: Boolean(b.enabled),
                  officialLevel: 'semi-official',
                  acknowledgeRisk: Boolean(b.acknowledgeRisk),
                  baseUrl: String(b.baseUrl || 'https://ilinkai.weixin.qq.com'),
                  pollTimeoutMs: Number(b.pollTimeoutMs || 35000),
                }));
              runtimeConfig.channels.wechatBots = cleaned.length ? cleaned : normalizeWechatBots({});
              const def = runtimeConfig.channels.wechatBots.find((/** @type {any} */ b) => b.id === 'default') || runtimeConfig.channels.wechatBots[0];
              if (def) {
                runtimeConfig.channels.wechatIlink = {
                  enabled: def.enabled,
                  officialLevel: 'semi-official',
                  acknowledgeRisk: def.acknowledgeRisk,
                  baseUrl: def.baseUrl,
                  pollTimeoutMs: def.pollTimeoutMs,
                };
              }
            }
          }
          if (configPath) {
            writeJsonAtomic(configPath, runtimeConfig);
          }
          if (typeof opts.onReconcileChannels === 'function') {
            await Promise.resolve(opts.onReconcileChannels(runtimeConfig));
          }
          sendJson(res, 200, {
            ok: true,
            backendMode,
            channels: [...adapters.values()].map((a) => a.getStatus()),
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/agents/probe') {
          sendJson(res, 200, { ok: true, agents: localAgents.probe() });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/dsh/probe') {
          const info = await dshEngine.probeAndListPresets();
          if (info.online && info.baseUrl && info.baseUrl !== dshBaseUrl) {
            dshBaseUrl = info.baseUrl;
            runtimeConfig.backend = { ...(runtimeConfig.backend || {}), dshBaseUrl };
            if (configPath) writeJsonAtomic(configPath, runtimeConfig);
          }
          sendJson(res, 200, { ok: true, ...info });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/onebot/test') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const obCfg = runtimeConfig.channels?.qqOneBot || {};
          const httpUrl = trimSlash(String(body.httpUrl || obCfg.httpUrl || 'http://127.0.0.1:3000'));
          const token = String(body.accessToken || obCfg.accessToken || '').trim();
          try {
            /** @type {Record<string, string>} */
            const h = { 'content-type': 'application/json' };
            if (token) h.authorization = `Bearer ${token}`;
            const r = await fetchFn(`${httpUrl}/get_login_info`, {
              method: 'POST',
              headers: h,
              body: '{}',
              signal: AbortSignal.timeout(3000),
            });
            /** @type {Record<string, any>} */
            const data = await r.json().catch(() => ({}));
            const d = data?.data || data;
            if (r.ok && d?.user_id) {
              sendJson(res, 200, { ok: true, userId: String(d.user_id), nickname: String(d.nickname || '') });
            } else {
              sendJson(res, 400, { ok: false, error: `OneBot HTTP 返回异常（HTTP ${r.status}）` });
            }
          } catch (err) {
            sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/qq/test') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const qqBots = normalizeQqBots(runtimeConfig.channels);
          const targetQq = body.botId ? qqBots.find((b) => b.id === String(body.botId)) : qqBots[0];
          const qqCfg = targetQq || runtimeConfig.channels?.qqOfficial || {};
          const appId = String(body.appId || qqCfg.appId || process.env[qqCfg.appIdEnv || 'QQ_BOT_APP_ID'] || '').trim();
          const clientSecret = String(body.clientSecret || qqCfg.clientSecret || process.env[qqCfg.clientSecretEnv || 'QQ_BOT_CLIENT_SECRET'] || '').trim();
          if (!appId || !clientSecret) {
            sendJson(res, 400, { ok: false, error: '请先填写 QQ 开放平台 AppID 与 ClientSecret' });
            return;
          }
          try {
            const r = await fetchFn('https://bots.qq.com/app/getAppAccessToken', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ appId, clientSecret }),
            });
            /** @type {Record<string, any>} */
            const data = await r.json().catch(() => ({}));
            if (r.ok && data?.access_token) {
              sendJson(res, 200, { ok: true, expiresIn: Number(data.expires_in || 7200) });
            } else {
              sendJson(res, 400, { ok: false, error: data?.message || `鉴权失败（HTTP ${r.status}）` });
            }
          } catch (err) {
            sendJson(res, 502, { ok: false, error: err instanceof Error ? err.message : String(err) });
          }
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/pair/start') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const code = String(Math.floor(1000 + Math.random() * 9000));
          const ttlMs = Math.max(30_000, Math.min(600_000, Number(body.ttlMs ?? 120_000)));
          const purpose = body.purpose ?? 'owner';
          const targetAccount = String(body.targetAccount || '__global__').trim() || '__global__';
          if (!['owner', 'allow_user', 'allow_group'].includes(purpose) ||
              (!['__global__', '__auto__'].includes(targetAccount) && !adapters.has(targetAccount))) {
            return sendJson(res, 400, { ok: false, error: '配对用途或 Bot 账号无效，请重新选择。' });
          }
          pairingState = {
            active: true,
            code,
            roleId: String(body.roleId || 'default').trim() || 'default',
            targetAccount,
            purpose,
            expiresAt: Date.now() + ttlMs,
            paired: [],
          };
          sendJson(res, 200, {
            ok: true,
            code,
            roleId: pairingState.roleId,
            targetAccount,
            purpose,
            expiresAt: new Date(pairingState.expiresAt).toISOString(),
          });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/replies') {
          const items = [...fullReplyStore.values()].reverse();
          sendJson(res, 200, { ok: true, total: items.length, items });
          return;
        }
        if (req.method === 'GET' && (url.pathname === '/replies' || url.pathname === '/replies/')) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>本地会话记录 · channel-organ</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:1040px;margin:0 auto;padding:20px 16px;background:#faf8f4;color:#1e293b}header{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:14px}a.back{text-decoration:none;color:#1e293b;background:#fff;border:1px solid #cbd5e1;padding:6px 12px;border-radius:8px;font-size:13px}.filters{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:14px}select,input,button{padding:6px 10px;border:1px solid #cbd5e1;border-radius:8px;background:#fff;font-size:13px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px 16px;margin-bottom:10px}.meta{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px;color:#64748b;margin-bottom:6px}.pill{padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:#e0f2fe;color:#0369a1}.pill-agy{background:#ede9fe;color:#6d28d9}.pill-web{background:#dcfce7;color:#15803d}.q{font-weight:600;margin-bottom:8px;font-size:14px}pre{white-space:pre-wrap;word-break:break-word;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;padding:12px;font-size:13px;line-height:1.65;max-height:420px;overflow:auto;margin:6px 0 0}</style></head><body><header><div style="display:flex;align-items:center;gap:10px;"><a class="back" href="./">← 返回 Bot 通道中心</a><strong>📜 本地完整会话与长回复记录</strong><span id="cnt" style="font-size:12px;color:#64748b"></span></div><button onclick="load()">↻ 刷新</button></header><div class="filters"><select id="fBot" onchange="render()"><option value="">全部 Bot</option></select><select id="fEng" onchange="render()"><option value="">全部引擎</option></select><input id="fQ" placeholder="搜索提问或回复内容…" oninput="render()" style="flex:1;min-width:200px"></div><div id="list">加载中…</div><script>let all=[];const esc=s=>String(s||'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');async function load(){const r=await fetch('./api/v1/im/replies').then(x=>x.json());all=r.items||[];const bots=[...new Set(all.map(x=>x.botName).filter(Boolean))];const engs=[...new Set(all.map(x=>x.engine).filter(Boolean))];const sb=document.getElementById('fBot'),se=document.getElementById('fEng');const vb=sb.value,ve=se.value;sb.innerHTML='<option value="">全部 Bot</option>'+bots.map(b=>'<option>'+esc(b)+'</option>').join('');se.innerHTML='<option value="">全部引擎</option>'+engs.map(e=>'<option>'+esc(e)+'</option>').join('');sb.value=vb;se.value=ve;render();}function render(){const b=document.getElementById('fBot').value,e=document.getElementById('fEng').value,q=document.getElementById('fQ').value.trim().toLowerCase();const rows=all.filter(x=>(!b||x.botName===b)&&(!e||x.engine===e)&&(!q||(x.prompt+x.text+x.botName+x.peerLabel).toLowerCase().includes(q)));document.getElementById('cnt').textContent='共 '+rows.length+' / '+all.length+' 条';document.getElementById('list').innerHTML=rows.length?rows.map(x=>{const cls=x.engine==='agy'?'pill pill-agy':(x.model&&x.model.includes('webchat')?'pill pill-web':'pill');const t=new Date(x.at).toLocaleString('zh-CN',{hour12:false});return '<div class="card"><div class="meta"><span>'+esc(t)+'</span><span class="pill">🤖 '+esc(x.botName||x.platform)+' → '+esc(x.peerLabel)+'</span><span class="'+cls+'">'+esc(x.engine+(x.model&&x.model!==x.engine?' · '+x.model:''))+'</span><span>角色: '+esc(x.roleId)+'</span><a href="./reply/'+encodeURIComponent(x.id)+'" target="_blank" style="margin-left:auto;color:#2563eb;text-decoration:none">独立全文页 ↗</a></div><div class="q">问：'+esc(x.prompt||'（无）')+'</div><details '+(rows.length<=3?'open':'')+'><summary style="cursor:pointer;font-size:12px;color:#2563eb">展开/收起完整回复（'+x.text.length+' 字）</summary><pre>'+esc(x.text)+'</pre></details></div>';}).join(''):'<div class="card" style="color:#64748b">暂无符合条件的本地会话记录，发一条 QQ/微信消息后会自动落盘并展示在这里。</div>';}load();</script></body></html>`);
          return;
        }
        if (req.method === 'GET' && url.pathname.startsWith('/reply/')) {
          const rid = decodeURIComponent(url.pathname.slice('/reply/'.length)).trim();
          const item = fullReplyStore.get(rid);
          if (!item) {
            res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
            res.end('<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:24px;"><h3>未找到该条完整回复（可能已过期或服务已重启）</h3><p><a href="../">← 返回 Bot 通道中心</a></p></body>');
            return;
          }
          const escHtml = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
          res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>完整回复 · ${escHtml(item.id)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;background:#faf8f4;color:#1e293b;line-height:1.7}header{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;flex-wrap:wrap}button{padding:6px 12px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;cursor:pointer}pre{white-space:pre-wrap;word-break:break-word;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px;font-size:14px;line-height:1.75}</style></head><body><header><div><strong>📄 完整回复正文</strong> <span style="color:#64748b;font-size:12px;">角色：${escHtml(item.roleId)} · ${escHtml(new Date(item.at).toLocaleString('zh-CN', { hour12: false }))}</span></div><div style="display:flex;gap:8px;"><button onclick="navigator.clipboard.writeText(document.getElementById('full').innerText).then(()=>this.textContent='已复制')">📋 复制全文</button><a href="../" style="text-decoration:none;color:#2563eb;font-size:13px;align-self:center;">← 返回通道中心</a></div></header><pre id="full">${escHtml(item.text)}</pre></body></html>`);
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/im/webchat/status') {
          const cdpUrl = (process.env.WEBCHAT_CDP_URL || 'http://127.0.0.1:9222').replace(/\/+$/, '');
          try {
            const r = await fetchFn(`${cdpUrl}/json/list`, { signal: AbortSignal.timeout(2000) });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const tabs = await r.json();
            const list = Array.isArray(tabs) ? tabs : [];
            const found = {
              gemini: list.some((t) => t?.type === 'page' && String(t?.url || '').includes('gemini.google.com')),
              chatgpt: list.some((t) => t?.type === 'page' && String(t?.url || '').includes('chatgpt.com')),
              deepseek: list.some((t) => t?.type === 'page' && String(t?.url || '').includes('chat.deepseek.com')),
            };
            sendJson(res, 200, { ok: true, cdpReady: true, cdpUrl, found });
          } catch {
            sendJson(res, 200, { ok: true, cdpReady: false, cdpUrl, found: { gemini: false, chatgpt: false, deepseek: false } });
          }
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/v1/im/webchat/launch') {
          const raw = await readRawBody(req);
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const site = String(body.site || 'gemini').toLowerCase();
          const urlMap = {
            gemini: 'https://gemini.google.com/app',
            chatgpt: 'https://chatgpt.com/',
            deepseek: 'https://chat.deepseek.com/',
          };
          const targetUrl = urlMap[site] || urlMap.gemini;
          const { spawn } = await import('node:child_process');
          const { existsSync } = await import('node:fs');
          const { join } = await import('node:path');
          const candidates = [
            'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
            'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
          ];
          const exe = candidates.find((p) => existsSync(p));
          if (!exe) {
            sendJson(res, 404, { ok: false, error: '未找到本机 Edge 或 Chrome 浏览器' });
            return;
          }
          const profileDir = join(process.env.LOCALAPPDATA || process.cwd(), 'EdgeWebChatProfile');
          const child = spawn(exe, [
            '--remote-debugging-port=9222',
            `--user-data-dir=${profileDir}`,
            targetUrl,
          ], { detached: true, stdio: 'ignore' });
          child.unref();
          sendJson(res, 200, { ok: true, site, targetUrl, cdpUrl: 'http://127.0.0.1:9222' });
          return;
        }
        if (req.method === 'GET' && url.pathname === '/api/v1/im/qq-status') {
          res.setHeader('cache-control', 'no-store');
          if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) {
            return sendJson(res, 403, { ok: false });
          }
          return sendJson(res, 200, await readQqStatus());
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/inflight/abort') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const key = String(body.key || '').trim();
          const id = String(body.id || '').trim();
          let aborted = 0;
          for (const [fid, task] of inFlightTasks.entries()) {
            if ((id && fid === id) || (key && task.bindingKey === key)) {
              if (Array.isArray(task.trace)) {
                task.trace.push({ at: Date.now(), kind: 'stage', text: '⏹ 已收到手动中止指令，正在停止任务…' });
              }
              const ctrl = inFlightControllers.get(fid);
              if (ctrl) {
                try { ctrl.abort(); } catch { /* ignore */ }
                aborted += 1;
              }
            }
          }
          sendJson(res, 200, { ok: true, aborted });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/inflight/trace') {
          res.setHeader('cache-control', 'no-store');
          const key = String(url.searchParams.get('key') || '').trim();
          const nowMs = Date.now();
          const active = [...inFlightTasks.values()].find((t) => t.bindingKey === key);
          if (active) {
            sendJson(res, 200, {
              ok: true,
              running: true,
              botName: active.botName,
              peerLabel: active.peerLabel,
              engineLabel: active.engineLabel,
              elapsedSec: Math.max(0, Math.round((nowMs - active.startedAt) / 1000)),
              preview: active.preview,
              trace: active.trace || [],
            });
            return;
          }
          const done = recentCompleted.get(key);
          if (done) {
            sendJson(res, 200, {
              ok: true,
              running: false,
              okResult: done.ok,
              replyId: done.replyId,
              undelivered: done.undelivered,
              engineLabel: done.engineLabel,
              agoSec: Math.max(0, Math.round((nowMs - done.completedAt) / 1000)),
              preview: done.preview || '',
              trace: done.trace || [],
            });
            return;
          }
          sendJson(res, 200, { ok: true, running: false, trace: [] });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/inflight') {
          res.setHeader('cache-control', 'no-store');
          const nowMs = Date.now();
          const items = [...inFlightTasks.values()].map((t) => ({
            ...t,
            elapsedSec: Math.max(0, Math.round((nowMs - t.startedAt) / 1000)),
          }));
          const completed = [...recentCompleted.values()]
            .filter((c) => nowMs - c.completedAt <= 900_000)
            .map((c) => ({
              ...c,
              agoSec: Math.max(0, Math.round((nowMs - c.completedAt) / 1000)),
            }));
          sendJson(res, 200, { ok: true, items, completed, now: nowMs });
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/status') {
          const pairActive = pairingState.active && Date.now() <= pairingState.expiresAt;
          if (!pairActive) pairingState.active = false;
          const nowMs = Date.now();
          sendJson(res, 200, {
            ok: true,
            backendMode,
            channels: [...adapters.values()].map((a) => a.getStatus()),
            bindings: sessions.listBindings(),
            inFlight: [...inFlightTasks.values()].map((t) => ({
              ...t,
              elapsedSec: Math.max(0, Math.round((nowMs - t.startedAt) / 1000)),
            })),
            whitelist: sessions.getWhitelist(),
            audit: sessions.listAudit(),
            pairing: {
              accountIds: [...adapters.keys()],
              active: pairActive,
              code: pairActive ? pairingState.code : '',
              roleId: pairingState.roleId,
              targetAccount: pairingState.targetAccount,
              purpose: pairingState.purpose,
              expiresAt: pairActive ? new Date(pairingState.expiresAt).toISOString() : '',
              paired: pairingState.paired,
            },
            recentUnpaired,
          });
          return;
        }

        if (req.method === 'DELETE' && url.pathname === '/api/v1/im/bindings') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const platform = String(body.platform || url.searchParams.get('platform') || '').trim();
          const channelId = String(body.channelId || url.searchParams.get('channelId') || '').trim();
          if (!platform || !channelId) {
            sendJson(res, 400, { ok: false, error: '缺少必填字段 platform 与 channelId' });
            return;
          }
          const deleted = sessions.deleteBinding(platform, channelId);
          sendJson(res, 200, { ok: true, deleted });
          return;
        }
        if (req.method === 'POST' && url.pathname === '/api/v1/im/bindings') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const platform = String(body.platform || '').trim();
          const channelId = String(body.channelId || '').trim();
          if (!platform || !channelId) {
            sendJson(res, 400, { ok: false, error: '缺少必填字段 platform 与 channelId' });
            return;
          }
          const envStub = {
            platform,
            channelType: /** @type {'dm' | 'group'} */ (body.channelType === 'group' ? 'group' : 'dm'),
            channelId,
            isOwner: true,
          };
          let updated = sessions.getBinding(envStub);
          if (typeof body.activeRoleId === 'string' && body.activeRoleId.trim()) {
            updated = sessions.switchRole(envStub, body.activeRoleId.trim());
          }
          if (typeof body.shareFacts === 'boolean') {
            updated = sessions.setShareFacts(envStub, body.shareFacts);
          }
          if (typeof body.peerLabel === 'string' || typeof body.botName === 'string') {
            updated = sessions.setDisplayMeta(envStub, {
              botName: body.botName,
              peerLabel: body.peerLabel,
            });
          }
          if (typeof body.clientEngine === 'string') {
            updated = sessions.setClientEngine(envStub, body.clientEngine);
          }
          if (typeof body.model === 'string') {
            updated = sessions.setModel(envStub, body.model);
          }
          if (typeof body.workModel === 'string') {
            updated = sessions.setWorkModel(envStub, body.workModel);
          }
          if (typeof body.permissionMode === 'string') {
            updated = sessions.setPermissionMode(envStub, body.permissionMode);
          }
          if (typeof body.memoryProxy === 'boolean') {
            updated = sessions.setMemoryProxy(envStub, body.memoryProxy);
          }
          if (typeof body.memoryMode === 'string' && body.memoryMode.trim()) {
            updated = sessions.setMemoryMode(envStub, /** @type {any} */ (body.memoryMode.trim()));
          }
          sendJson(res, 200, { ok: true, binding: updated });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/personas/isolated') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const name = String(body.name || '').trim();
          const rawId = String(body.id || '').trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^-+|-+$/g, '');
          const id = rawId || `iso-${Date.now().toString(36).slice(-5)}`;
          const pinnedText = String(body.pinnedText || '').trim();
          if (!name) {
            sendJson(res, 400, { ok: false, error: '请填写隔离角色名称' });
            return;
          }
          const r = await fetchFn(`${organUrl}/api/personas`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ id, name, pinnedText, isolated: true, shareFacts: false }),
          });
          const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
          sendJson(res, r.ok ? 200 : 400, data);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/personas/clear-memory') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const personaId = String(body.personaId || '').trim();
          if (!personaId || personaId === 'default') {
            sendJson(res, 400, { ok: false, error: '只能清空非默认角色的独立隔离记忆空间' });
            return;
          }
          const r = await fetchFn(`${organUrl}/api/personas/${encodeURIComponent(personaId)}/clear-memory`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({}),
          });
          const data = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
          sendJson(res, r.ok ? 200 : 400, data);
          return;
        }

        if (req.method === 'GET' && url.pathname === '/api/v1/im/desktop-sync') {
          const refresh = url.searchParams.get('refresh') === '1';
          const mhBase = String(openaiBaseUrl || 'http://127.0.0.1:3738/v1').replace(/\/v1\/?$/i, '').replace(/\/+$/, '');
          const safeJson = async (u, timeoutMs = 3500) => {
            try {
              const r = await fetchFn(u, { signal: AbortSignal.timeout(timeoutMs) });
              if (!r || !r.ok) return null;
              return await r.json().catch(() => null);
            } catch {
              return null;
            }
          };
          const [provRes, agyRes, webRes] = await Promise.all([
            safeJson(`${mhBase}/api/providers`),
            safeJson(`${mhBase}/api/agy/status?slotsOnly=1`),
            safeJson(`${mhBase}/api/webchat/sessions${refresh ? '?refresh=1' : ''}`),
          ]);
          if (refresh || !cachedAgyModels.length || Date.now() - cachedAgyModelsAt > 600_000) {
            const fullAgy = await safeJson(`${mhBase}/api/agy/status`, 10000);
            if (Array.isArray(fullAgy?.models) && fullAgy.models.length) {
              cachedAgyModels = fullAgy.models;
              cachedAgyModelsAt = Date.now();
            }
          }
          const providers = Array.isArray(provRes?.providers)
            ? provRes.providers.map((p) => ({
              id: p.id,
              name: p.name || p.id,
              protocol: p.protocol || '',
              baseUrl: p.baseUrl || '',
              enabled: p.enabled !== false,
              models: Array.isArray(p.models) ? p.models : [],
            }))
            : [];
          let codexModels = [];
          try {
            const catPath = path.join(os.homedir(), '.codex', 'magpie-models.json');
            if (existsSync(catPath)) {
              const cat = JSON.parse(readFileSync(catPath, 'utf8'));
              if (Array.isArray(cat?.models)) {
                codexModels = cat.models
                  .map((m) => ({
                    id: String(m?.slug || '').trim(),
                    label: String(m?.display_name || m?.slug || '').trim(),
                  }))
                  .filter((m) => m.id && !/^(?:memorycore-|auto\/)/i.test(m.id));
              }
            }
          } catch { /* ignore codex catalog error */ }
          sendJson(res, 200, {
            ok: true,
            modelhubOrigin: mhBase,
            providers,
            agySlots: agyRes?.slots || {},
            agyModels: cachedAgyModels,
            codexModels,
            localAgentSessions: localAgents.listSessions(),
            webchatSessions: Array.isArray(webRes?.sessions) ? webRes.sessions : [],
            webchatOpenTabs: Array.isArray(webRes?.openTabs) ? webRes.openTabs : [],
            updatedAt: new Date().toISOString(),
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/wechat/qr') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const botId = String(body.botId || 'default').trim() || 'default';
          const adapterKey = botId === 'default' ? 'wechat-ilink' : `wechat-ilink:${botId}`;
          let wx = adapters.get(adapterKey);
          if (!wx) {
            const bots = normalizeWechatBots(runtimeConfig.channels);
            let target = bots.find((b) => b.id === botId);
            const ack = body.acknowledgeRisk === true || target?.acknowledgeRisk === true || (botId === 'default' && runtimeConfig.channels?.wechatIlink?.acknowledgeRisk === true);
            if (!ack) {
              sendJson(res, 400, { ok: false, error: '请先勾选“我已明确了解半官方风险并同意启用”，再获取扫码二维码' });
              return;
            }
            if (!target) {
              target = {
                id: botId,
                name: String(body.botName || `微信 Bot (${botId})`),
                enabled: true,
                officialLevel: 'semi-official',
                acknowledgeRisk: true,
                baseUrl: 'https://ilinkai.weixin.qq.com',
                pollTimeoutMs: 35000,
              };
              bots.push(target);
            } else {
              target.enabled = true;
              target.acknowledgeRisk = true;
            }
            runtimeConfig.channels = runtimeConfig.channels || {};
            runtimeConfig.channels.wechatBots = bots;
            if (botId === 'default') {
              runtimeConfig.channels.wechatIlink = {
                ...(runtimeConfig.channels.wechatIlink || {}),
                enabled: true,
                officialLevel: 'semi-official',
                acknowledgeRisk: true,
              };
            }
            if (configPath) writeJsonAtomic(configPath, runtimeConfig);
            if (typeof opts.onReconcileChannels === 'function') {
              await Promise.resolve(opts.onReconcileChannels(runtimeConfig));
            }
            wx = adapters.get(adapterKey);
          }
          if (!wx) {
            sendJson(res, 500, { ok: false, error: `${adapterKey} 适配器初始化失败` });
            return;
          }
          const qr = await wx.requestQrCode();
          sendJson(res, 200, { ok: true, botId, adapter: adapterKey, qr });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/api/v1/im/wechat/qr/status') {
          const raw = await readRawBody(req);
          /** @type {Record<string, any>} */
          const body = JSON.parse(raw.toString('utf8') || '{}');
          const botId = String(body.botId || 'default').trim() || 'default';
          const adapterKey = botId === 'default' ? 'wechat-ilink' : `wechat-ilink:${botId}`;
          const wx = adapters.get(adapterKey);
          if (!wx) {
            sendJson(res, 404, { ok: false, error: `${adapterKey} 适配器未启用` });
            return;
          }
          const status = await wx.pollQrStatus(String(body.qrcode || ''));
          if (status?.bot_token) {
            wx.start();
          }
          sendJson(res, 200, { ok: true, botId, status });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/webhooks/qq') {
          const qq = adapters.get('qq-official');
          if (!qq) {
            sendJson(res, 404, { ok: false, error: 'qq-official 适配器未启用' });
            return;
          }
          const rawBody = await readRawBody(req);
          const out = await qq.handleWebhookRequest({ rawBody, headers: req.headers });
          sendJson(res, out.status, out.body);
          return;
        }

        sendJson(res, 404, { ok: false, error: 'not found' });
      } catch (err) {
        logger.error('[im-gateway] control server error:', err instanceof Error ? err.message : String(err));
        sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    });

    return {
      server,
      async start() {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, host, () => {
            server.off('error', reject);
            resolve(undefined);
          });
        });
        const addr = server.address();
        const actualPort = typeof addr === 'object' && addr ? addr.port : port;
        return { host, port: actualPort, url: `http://${host}:${actualPort}` };
      },
      async stop() {
        if (!server.listening) return;
        await new Promise((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve(undefined)));
        });
      },
    };
  }

  return {
    sessions,
    adapters,
    roomEngine,
    pendingConfirmTasks,
    controlPlane: /** @type {ReturnType<typeof createControlPlane>} */ (controlPlane),
    registerAdapter,
    handleEnvelope,
    createControlServer,
  };
}
