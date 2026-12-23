// @ts-check

import { createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import { createIngressEnvelope } from '../envelope.mjs';

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';
const PROD_API_BASE = 'https://api.sgroup.qq.com';
const SANDBOX_API_BASE = 'https://sandbox.api.sgroup.qq.com';

// QQ 群聊与私聊事件 Intents: GROUP_AND_C2C_EVENT (1 << 25)
const GROUP_AND_C2C_INTENT = 1 << 25;

// 跨 Bot 共享的近期消息正文缓存（msg_id -> content，最多 1000 条），支持群内跨 Bot 引用回复还原原文
/** @type {Map<string, string>} */
const sharedMsgContentCache = new Map();

/**
 * @param {string} msgId
 * @param {string} content
 */
function rememberQqMessage(msgId, content) {
  const id = String(msgId || '').trim();
  const text = String(content || '').trim();
  if (!id || !text) return;
  sharedMsgContentCache.set(id, text.slice(0, 4000));
  if (sharedMsgContentCache.size > 1000) {
    const oldest = sharedMsgContentCache.keys().next().value;
    if (oldest !== undefined) sharedMsgContentCache.delete(oldest);
  }
}

function extractSceneExtValue(d, prefix) {
  const ext = d?.message_scene?.ext;
  if (!Array.isArray(ext)) return '';
  for (const item of ext) {
    const s = String(item || '').trim();
    if (s.startsWith(prefix)) return s.slice(prefix.length).trim();
  }
  return '';
}

function extractQuotedFromElements(d, refMsgIdx) {
  const els = Array.isArray(d?.msg_elements) ? d.msg_elements : [];
  if (els.length > 0) {
    const matched = refMsgIdx
      ? els.find((el) => String(el?.msg_idx || '').trim() === refMsgIdx && String(el?.content || '').trim())
      : null;
    const hit = matched || els.find((el) => String(el?.content || '').trim());
    if (hit && typeof hit.content === 'string' && hit.content.trim()) {
      return hit.content.trim();
    }
  }
  const nodes = Array.isArray(d?.parallel_message?.msg_nodes) ? d.parallel_message.msg_nodes : [];
  for (const n of nodes) {
    if (typeof n?.content === 'string' && n.content.trim()) {
      return n.content.trim();
    }
  }
  return '';
}

/**
 * 合并引用消息原文与当前用户输入，避免纯引用触发「无指令」。
 * @param {Record<string, any>} d
 * @param {string} rawText
 * @param {(refId: string) => string} [resolveRefContent]
 */
function mergeQuotedText(d, rawText, resolveRefContent) {
  const refMsgIdx = extractSceneExtValue(d, 'ref_msg_idx=');
  const refMsgId = String(
    d?.message_reference?.message_id
    || d?.referenced_message?.id
    || d?.msg_reference?.message_id
    || d?.quote?.id
    || refMsgIdx
    || '',
  ).trim();
  let refContent = String(
    extractQuotedFromElements(d, refMsgIdx)
    || d?.message_reference?.content
    || d?.referenced_message?.content
    || d?.quote?.content
    || '',
  ).replace(/^(?:<@!?\w+>\s*)+/, '').trim();
  if (!refContent && refMsgId) {
    refContent = String(
      resolveRefContent?.(refMsgId)
      || sharedMsgContentCache.get(refMsgId)
      || (refMsgIdx ? sharedMsgContentCache.get(refMsgIdx) : '')
      || '',
    ).trim();
  }
  if (refContent) {
    if (rawText) {
      return `【引用消息】\n${refContent}\n\n【当前回复】\n${rawText}`;
    }
    return `【引用消息】\n${refContent}\n\n请针对上述引用内容回应并继续推进。`;
  }
  if (!rawText) {
    if (refMsgId) {
      return '（用户引用了一条更早的历史消息，但 QQ 官方接口未附带原文；请简短礼貌地提示用户把要讨论的内容复制或补充说明一下）';
    }
    return '（用户刚才 @ 了你但没有附带文字内容；请简短回应“我在，请讲”）';
  }
  return rawText;
}

/**
 * 按 QQ 开放平台 API v2 规范从 clientSecret 派生 32 字节 Ed25519 密钥对。
 * @param {string} clientSecret
 */
export function deriveQqEd25519KeyPair(clientSecret) {
  let seedStr = String(clientSecret ?? '');
  if (!seedStr) throw new Error('QQ clientSecret 不能为空');
  while (Buffer.byteLength(seedStr, 'utf8') < 32) {
    seedStr += seedStr;
  }
  const seed = Buffer.from(seedStr, 'utf8').subarray(0, 32);
  const pkcs8Der = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
  const privateKey = createPrivateKey({ key: pkcs8Der, format: 'der', type: 'pkcs8' });
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKey };
}

/**
 * QQ Webhook 回调地址验证（op: 13）签名响应生成。
 * @param {{ plainToken: string, eventTs: string, clientSecret: string }} input
 */
export function signQqWebhookValidation(input) {
  const { privateKey } = deriveQqEd25519KeyPair(input.clientSecret);
  const msg = Buffer.from(`${String(input.eventTs ?? '')}${String(input.plainToken ?? '')}`, 'utf8');
  const signature = cryptoSign(null, msg, privateKey).toString('hex');
  return {
    plain_token: String(input.plainToken ?? ''),
    signature,
  };
}

/**
 * 校验 QQ 开放平台 API v2 Webhook 请求的 Ed25519 签名。
 * @param {{ rawBody: string | Buffer, timestamp: string, signatureHex: string, clientSecret: string }} input
 * @returns {boolean}
 */
export function verifyQqWebhookSignature(input) {
  try {
    const sigHex = String(input.signatureHex ?? '').trim();
    const ts = String(input.timestamp ?? '').trim();
    if (!sigHex || !ts || sigHex.length !== 128 || !/^[0-9a-f]+$/i.test(sigHex)) return false;
    const { publicKey } = deriveQqEd25519KeyPair(input.clientSecret);
    const bodyBuf = Buffer.isBuffer(input.rawBody) ? input.rawBody : Buffer.from(String(input.rawBody ?? ''), 'utf8');
    const msg = Buffer.concat([Buffer.from(ts, 'utf8'), bodyBuf]);
    return cryptoVerify(null, msg, publicKey, Buffer.from(sigHex, 'hex'));
  } catch {
    return false;
  }
}

/**
 * 将 QQ 官方 API v2 派发事件归一化为 IngressEnvelope。
 * 仅处理 GROUP_AT_MESSAGE_CREATE（群 @ 机器人）与 C2C_MESSAGE_CREATE（单聊）。
 *
 * @param {{ t?: string, d?: Record<string, any> }} event
 * @param {{ isOwner?: (senderId: string) => boolean }} [opts]
 */
export function normalizeQqDispatchEvent(event, opts = {}) {
  const eventType = String(event?.t || '');
  const d = event?.d;
  if (!d || typeof d !== 'object') return null;

  if (eventType === 'GROUP_AT_MESSAGE_CREATE') {
    const groupOpenId = String(d.group_openid || '').trim();
    const senderId = String(d.author?.member_openid || d.author?.id || '').trim();
    if (!groupOpenId || !senderId) return null;
    // 剥离开头 @机器人 标签并合并引用消息原文
    const rawText = String(d.content ?? '').replace(/^(?:<@!?\w+>\s*)+/, '').trim();
    const msgId = String(d.id || '').trim();
    const msgIdx = extractSceneExtValue(d, 'msg_idx=');
    if (msgId && rawText) rememberQqMessage(msgId, rawText);
    if (msgIdx && rawText) rememberQqMessage(msgIdx, rawText);
    const text = mergeQuotedText(d, rawText, opts.resolveRefContent);
    return createIngressEnvelope({
      platform: 'qq',
      adapter: 'qq-official',
      officialLevel: 'official',
      channelType: 'group',
      channelId: groupOpenId,
      senderId,
      botName: 'QQ 官方机器人',
      peerLabel: String(d.group_name || 'QQ 群聊'),
      isOwner: Boolean(opts.isOwner?.(senderId)),
      text,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyContext: {
        msgId,
        groupOpenId,
      },
      timestampMs: d.timestamp ? Date.parse(String(d.timestamp)) : Date.now(),
    });
  }

  if (eventType === 'C2C_MESSAGE_CREATE') {
    const senderId = String(d.author?.user_openid || d.author?.id || '').trim();
    if (!senderId) return null;
    const rawText = String(d.content ?? '').trim();
    const msgId = String(d.id || '').trim();
    if (msgId && rawText) rememberQqMessage(msgId, rawText);
    const text = mergeQuotedText(d, rawText, opts.resolveRefContent);
    return createIngressEnvelope({
      platform: 'qq',
      adapter: 'qq-official',
      officialLevel: 'official',
      channelType: 'dm',
      channelId: senderId,
      senderId,
      botName: 'QQ 官方机器人',
      peerLabel: String(d.author?.username || d.author?.nick || (opts.isOwner?.(senderId) ? '管理员私聊' : 'QQ 私聊好友')),
      isOwner: Boolean(opts.isOwner?.(senderId)),
      text,
      attachments: Array.isArray(d.attachments) ? d.attachments : [],
      replyContext: {
        msgId,
        userOpenId: senderId,
      },
      timestampMs: d.timestamp ? Date.parse(String(d.timestamp)) : Date.now(),
    });
  }

  return null;
}

/**
 * 创建 QQ 机器人开放平台 API v2 适配器（100% 官方接口）。
 *
 * @param {{
 *   appId: string,
 *   clientSecret: string,
 *   sandbox?: boolean,
 *   mode?: 'ws' | 'webhook',
 *   onEnvelope: (env: import('../envelope.mjs').IngressEnvelope) => Promise<void> | void,
 *   isOwner?: (senderId: string) => boolean,
 *   fetchFn?: typeof fetch,
 *   WebSocketCtor?: typeof WebSocket,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>
 * }} opts
 */
export function createQqOfficialAdapter(opts) {
  const adapterId = String(opts.adapterId || 'qq-official');
  const apiBase = opts.sandbox ? SANDBOX_API_BASE : PROD_API_BASE;
  const fetchFn = opts.fetchFn ?? fetch;
  const WebSocketCtor = opts.WebSocketCtor ?? globalThis.WebSocket;
  const logger = opts.logger ?? console;

  let accessToken = '';
  let tokenExpiresAt = 0;
  let running = false;
  let status = 'idle';
  let lastHeartbeatAt = '';
  /** @type {WebSocket | null} */
  let ws = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeatTimer = null;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let reconnectTimer = null;
  let lastSeq = null;
  let backoffMs = 2000;
  /** @type {Map<string, number>} */
  const msgSeqMap = new Map();

  async function getAccessToken() {
    const now = Date.now();
    if (accessToken && now < tokenExpiresAt - 120_000) {
      return accessToken;
    }
    const res = await fetchFn(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ appId: opts.appId, clientSecret: opts.clientSecret }),
    });
    if (!res.ok) {
      throw new Error(`QQ getAppAccessToken 失败：HTTP ${res.status}`);
    }
    /** @type {Record<string, any>} */
    const body = await res.json();
    if (!body?.access_token) {
      throw new Error(`QQ getAppAccessToken 返回异常：${JSON.stringify(body)}`);
    }
    accessToken = String(body.access_token);
    const ttlSec = Math.max(180, Number(body.expires_in || 7200));
    tokenExpiresAt = now + ttlSec * 1000;
    return accessToken;
  }

  /**
   * @param {import('../envelope.mjs').ReplyContext} replyContext
   * @param {string} content
   */
  async function sendReply(replyContext, content) {
    const token = await getAccessToken();
    const msgId = String(replyContext.msgId || '');
    const nextSeq = () => {
      const s = (msgSeqMap.get(msgId) || 0) + 1;
      if (msgId) {
        msgSeqMap.set(msgId, s);
        if (msgSeqMap.size > 500) {
          const firstKey = msgSeqMap.keys().next().value;
          if (firstKey !== undefined) msgSeqMap.delete(firstKey);
        }
      }
      return s;
    };

    const baseTarget = replyContext.groupOpenId
      ? `${apiBase}/v2/groups/${encodeURIComponent(replyContext.groupOpenId)}`
      : `${apiBase}/v2/users/${encodeURIComponent(String(replyContext.userOpenId || ''))}`;
    const endpoint = `${baseTarget}/messages`;
    const filesEndpoint = `${baseTarget}/files`;

    // 识别本机 ModelHub 抓取的网页端图片标记 ![...](http://127.0.0.1:3738/api/webchat/media/<id>)
    const rawText = String(content || '');
    const LOCAL_IMG_RE = /!\[[^\]]*\]\((http:\/\/127\.0\.0\.1:3738\/api\/webchat\/media\/[A-Za-z0-9._-]+)\)/g;
    /** @type {string[]} */
    const imageUrls = [];
    const textOnly = rawText.replace(LOCAL_IMG_RE, (_, u) => {
      imageUrls.push(u);
      return '';
    }).replace(/\n{3,}/g, '\n\n').trim();

    const postMsg = async (payload, logText = '') => {
      const seq = nextSeq();
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `QQBot ${token}`,
        },
        body: JSON.stringify({
          ...payload,
          ...(msgId ? { msg_id: msgId, msg_seq: seq } : {}),
        }),
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`QQ sendReply 失败：HTTP ${res.status} ${errText.slice(0, 160)}`);
      }
      const respData = await res.json().catch(() => ({ ok: true }));
      if (logText) {
        if (respData?.id) rememberQqMessage(String(respData.id), logText);
        if (respData?.msg_idx) rememberQqMessage(String(respData.msg_idx), logText);
      }
      return respData;
    };

    /** @type {any} */
    let lastResp = { ok: true };
    if (imageUrls.length === 0) {
      return postMsg({ content: textOnly || rawText, msg_type: 0 }, textOnly || rawText);
    }

    // 并行上传所有图片换取 file_info，首张与正文合并为同一条 msg_type: 7 消息发出，避免拆条慢发
    const uploadResults = await Promise.all(
      imageUrls.map(async (imgUrl) => {
        try {
          const imgRes = await fetchFn(imgUrl);
          if (!imgRes.ok) return { imgUrl, fileInfo: '' };
          const arrBuf = await imgRes.arrayBuffer();
          const b64 = Buffer.from(arrBuf).toString('base64');
          const upRes = await fetchFn(filesEndpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `QQBot ${token}`,
            },
            body: JSON.stringify({
              file_type: 1,
              file_data: b64,
              srv_send_msg: false,
            }),
          });
          if (!upRes.ok) return { imgUrl, fileInfo: '' };
          const upJson = await upRes.json().catch(() => ({}));
          return { imgUrl, fileInfo: String(upJson?.file_info || '') };
        } catch {
          return { imgUrl, fileInfo: '' };
        }
      }),
    );

    const readyMedia = uploadResults.filter((x) => x.fileInfo);
    const failedUrls = uploadResults.filter((x) => !x.fileInfo).map((x) => x.imgUrl);

    if (readyMedia.length > 0) {
      // 第一张图片与正文合并为一条图文富媒体消息发出（既省条数又不分裂）
      const firstCaption = [
        textOnly,
        failedUrls.length ? `🖼️ 另有 ${failedUrls.length} 张图未直传，可本机查看：\n${failedUrls.join('\n')}` : '',
      ].filter(Boolean).join('\n\n');
      lastResp = await postMsg({
        content: firstCaption || ' ',
        msg_type: 7,
        media: { file_info: readyMedia[0].fileInfo },
      }, firstCaption);

      // 其余已并行上传好的图片紧随其后连发（QQ 官方 msg_type: 7 每条仅承载单个 file_info）
      for (let i = 1; i < readyMedia.length; i += 1) {
        lastResp = await postMsg({
          content: ' ',
          msg_type: 7,
          media: { file_info: readyMedia[i].fileInfo },
        });
      }
      return lastResp;
    }

    // 全部图片均未能直传时，把正文和所有本机原图链接合并为 1 条消息一次发完
    const fallbackText = [
      textOnly,
      `🖼️ 已抓取到 ${failedUrls.length} 张网页端图片（QQ 官方接口未放行直传，可本机查看原图）：\n${failedUrls.join('\n')}`,
    ].filter(Boolean).join('\n\n');
    return postMsg({ content: fallbackText, msg_type: 0 }, fallbackText);
  }

  /**
   * 处理 Webhook HTTP POST 负载（含 Ed25519 签名校验与 op: 13 回调验证）。
   *
   * @param {{ rawBody: string | Buffer, headers: Record<string, string | string[] | undefined> }} req
   * @returns {Promise<{ status: number, body: Record<string, any> }>}
   */
  async function handleWebhookRequest(req) {
    const sig = String(req.headers['x-signature-ed25519'] ?? '');
    const ts = String(req.headers['x-signature-timestamp'] ?? '');
    if (!verifyQqWebhookSignature({ rawBody: req.rawBody, timestamp: ts, signatureHex: sig, clientSecret: opts.clientSecret })) {
      return { status: 401, body: { ok: false, error: 'Ed25519 签名校验失败' } };
    }
    /** @type {Record<string, any>} */
    const payload = JSON.parse(Buffer.isBuffer(req.rawBody) ? req.rawBody.toString('utf8') : String(req.rawBody));
    if (payload.op === 13) {
      return {
        status: 200,
        body: signQqWebhookValidation({
          plainToken: payload.d?.plain_token,
          eventTs: payload.d?.event_ts,
          clientSecret: opts.clientSecret,
        }),
      };
    }
    if (payload.op === 0) {
      const env = normalizeQqDispatchEvent(payload, { isOwner: opts.isOwner });
      if (env) {
        Promise.resolve(opts.onEnvelope(env)).catch((err) => {
          logger.error('[qq-official] onEnvelope 处理异常：', err?.message || err);
        });
      }
    }
    return { status: 200, body: { op: 12, d: 0 } };
  }

  function clearTimers() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleReconnect() {
    if (!running) return;
    clearTimers();
    status = 'reconnecting';
    const delay = backoffMs;
    backoffMs = Math.min(60_000, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      connectWs().catch((err) => {
        logger.warn('[qq-official] WS 重连失败：', err?.message || err);
        scheduleReconnect();
      });
    }, delay);
  }

  async function connectWs() {
    if (!running) return;
    const token = await getAccessToken();
    const gwRes = await fetchFn(`${apiBase}/gateway/bot`, {
      headers: { authorization: `QQBot ${token}` },
    });
    if (!gwRes.ok) {
      throw new Error(`QQ /gateway/bot 获取失败：HTTP ${gwRes.status}`);
    }
    /** @type {Record<string, any>} */
    const gw = await gwRes.json();
    if (!gw?.url) throw new Error('QQ /gateway/bot 未返回 url');

    ws = new WebSocketCtor(gw.url);
    ws.addEventListener('open', () => {
      backoffMs = 2000;
      status = 'connecting';
    });
    ws.addEventListener('message', (evt) => {
      try {
        const payload = JSON.parse(String(evt.data));
        if (typeof payload.s === 'number') lastSeq = payload.s;
        if (payload.op === 10) {
          // Hello: 发送 Identify + 启动心跳
          const interval = Math.max(10_000, Number(payload.d?.heartbeat_interval || 30_000));
          ws?.send(JSON.stringify({
            op: 2,
            d: {
              token: `QQBot ${token}`,
              intents: GROUP_AND_C2C_INTENT,
              shard: [0, 1],
            },
          }));
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          heartbeatTimer = setInterval(() => {
            if (ws && ws.readyState === 1) {
              ws.send(JSON.stringify({ op: 1, d: lastSeq }));
              lastHeartbeatAt = new Date().toISOString();
            }
          }, interval);
        } else if (payload.op === 0) {
          if (payload.t === 'READY') {
            status = 'online';
            lastHeartbeatAt = new Date().toISOString();
            logger.info('[qq-official] 官方 WS Gateway 已就绪');
            return;
          }
          const env = normalizeQqDispatchEvent(payload, { isOwner: opts.isOwner });
          if (env) {
            Promise.resolve(opts.onEnvelope(env)).catch((err) => {
              logger.error('[qq-official] onEnvelope 处理异常：', err?.message || err);
            });
          }
        } else if (payload.op === 11) {
          lastHeartbeatAt = new Date().toISOString();
        } else if (payload.op === 7 || payload.op === 9) {
          ws?.close();
        }
      } catch (err) {
        logger.warn('[qq-official] 解析 WS 消息异常：', err instanceof Error ? err.message : String(err));
      }
    });
    ws.addEventListener('close', () => {
      if (running) scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      if (running) scheduleReconnect();
    });
  }

  return {
    id: adapterId,
    platform: /** @type {'qq'} */ ('qq'),
    officialLevel: /** @type {'official'} */ ('official'),
    riskNotice: '',
    async start() {
      running = true;
      if (opts.mode === 'webhook') {
        status = 'online';
        return;
      }
      await connectWs();
    },
    stop() {
      running = false;
      clearTimers();
      if (ws) {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        ws = null;
      }
      status = 'stopped';
    },
    sendReply,
    handleWebhookRequest,
    getStatus: () => ({
      adapter: adapterId,
      platform: 'qq',
      officialLevel: 'official',
      mode: opts.mode || 'ws',
      status,
      lastHeartbeatAt,
    }),
  };
}
