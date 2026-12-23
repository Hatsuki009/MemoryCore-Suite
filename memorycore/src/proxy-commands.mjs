// memory-core / src/proxy-commands.mjs —— 反代 0 Token 聊天斜杠指令解析与合成响应
//
// 职责：
//   从 proxy.mjs 剥离纯命令解析与合成响应（/persona、/model、/skill、/mark），
//   兼容桥接时间戳前缀（[12-06 20:25]）与【管理员】元数据标记，绝不误吞正常对话正文。

import { openMemoryOrgan } from './organ.mjs';
import { clearExternalOrgansCache, inspectExternalOrgans, notifyExternalOrgansWrite } from './organ-host.mjs';
import { personaTagOf } from './personas.mjs';
import { loadLibrary } from './store.mjs';

export const PERSONA_CMD_LINE = /^\/(?:persona|角色)(?:\s+(?:list|列表|\?|reset|重置|[^\r\n]+))?$/i;
export const MODEL_CMD_LINE = /^\/model(?:\s+(?:list(?:\s+\S+)?|status|\?|reset|default|clear|off|\S+))?$/i;
export const SKILL_CMD_LINE = /^\/skill(?:\s+(?:list|off|reset|\?|\S+))?$/i;
export const MARK_CMD_LINE = /^\/(?:mark|记住|m)(?:$|\s+[^\r\n]+)$/i;

const SALIENCE_ALIASES = new Map([
  ['core', 'core'],
  ['核心', 'core'],
  ['必记', 'core'],
  ['+2', 'core'],
  ['2', 'core'],
  ['important', 'important'],
  ['重要', 'important'],
  ['+1', 'important'],
  ['1', 'important'],
  ['normal', 'normal'],
  ['普通', 'normal'],
  ['默认', 'normal'],
  ['0', 'normal'],
  ['irrelevant', 'irrelevant'],
  ['忽略', 'irrelevant'],
  ['无关', 'irrelevant'],
  ['降噪', 'irrelevant'],
  ['-1', 'irrelevant'],
  ['error', 'error'],
  ['错误', 'error'],
  ['作废', 'error'],
  ['-2', 'error'],
]);

const SALIENCE_LABELS = {
  core: '核心 (+2，防归档+优先召回)',
  important: '重要 (+1，防归档+加权召回)',
  normal: '普通 (0)',
  irrelevant: '忽略 (-1，降权)',
  error: '错误 (-2，强降权)',
};

const NODE_ID_RE = /^n\d+$/i;
const LAST_ALIAS_RE = /^(?:last|prev|上一条|上句|刚才|刚才那句)$/i;

/** 桥接或客户端垫在行首的可选时间戳前缀，例如 `[12-06 20:25] `、`[2026-12-06 20:25:01] `、`【12/06 20:25】`。 */
export const TS_PREFIX_LINE = /^[【\[]\s*\d{2,4}[-/]\d{1,2}(?:[-/]\d{1,2})?\s+\d{1,2}:\d{2}(?::\d{2})?\s*[】\]]\s*/;

/** 桥接垫在用户消息前面的元数据标记，例如 `【管理员】/persona list` 或 `[12-06 20:25] 【管理员】/persona list`。 */
export const ADMIN_MARKER_LINE = /^(?:[【\[]\s*\d{2,4}[-/]\d{1,2}(?:[-/]\d{1,2})?\s+\d{1,2}:\d{2}(?::\d{2})?\s*[】\]]\s*)?[【\[]\s*管理员\s*[】\]]\s*/;

function extractCommandCandidate(text, lineRe) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  if (lineRe.test(raw)) return raw;

  const lines = raw.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = lines[i].match(ADMIN_MARKER_LINE);
    if (m) {
      const rest = lines[i].slice(m[0].length).trim();
      return lineRe.test(rest) ? rest : '';
    }
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const s = lines[i].trim().replace(TS_PREFIX_LINE, '').trim();
    if (!s) continue;
    return lineRe.test(s) ? s : '';
  }
  return '';
}

/** 解析聊天框里的 `/persona` 热切指令（0 Token）。 */
export function parsePersonaCommand(text) {
  const s = extractCommandCandidate(text, PERSONA_CMD_LINE);
  if (!s) return null;
  if (/^\/(?:persona|角色)(?:\s+(?:list|列表|\?))?$/i.test(s)) return { action: 'list' };
  if (/^\/(?:persona|角色)\s+(?:reset|重置)$/i.test(s)) return { action: 'reset' };
  const m = s.match(/^\/(?:persona|角色)\s+([^\r\n]+)$/i);
  if (m) return { action: 'set', rawId: m[1].trim() };
  return null;
}

/** 解析聊天框里的 `/model` 会话级模型热切指令（0 Token）。 */
export function parseModelCommand(text) {
  const s = extractCommandCandidate(text, MODEL_CMD_LINE);
  if (!s) return null;
  if (/^\/model(?:\s+(?:status|\?))?$/i.test(s)) return { action: 'status' };
  const mList = s.match(/^\/model\s+list(?:\s+(\S+))?$/i);
  if (mList) return { action: 'list', filter: (mList[1] || '').trim() };
  if (/^\/model\s+(?:reset|default|clear|off)$/i.test(s)) return { action: 'reset' };
  const mSet = s.match(/^\/model\s+(\S+)$/i);
  if (mSet) return { action: 'set', rawModel: mSet[1].trim() };
  return null;
}

/** 解析聊天框里的 `/skill` 专业皮层热挂载/卸载指令（0 Token）。 */
export function parseSkillCommand(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  let matched = '';
  if (SKILL_CMD_LINE.test(raw)) matched = raw;
  else {
    for (const rawLine of raw.split(/\r?\n/)) {
      const l = rawLine.trim();
      if (!l) continue;
      if (SKILL_CMD_LINE.test(l)) { matched = l; break; }
      const stripped = l.replace(ADMIN_MARKER_LINE, '').replace(TS_PREFIX_LINE, '').trim();
      if (stripped !== l && SKILL_CMD_LINE.test(stripped)) { matched = stripped; break; }
    }
  }
  if (!matched) return null;
  const arg = (matched.split(/\s+/)[1] || '').trim().toLowerCase();
  if (!arg || arg === 'list' || arg === '?') return { action: 'list' };
  if (arg === 'off' || arg === 'reset') return { action: 'off' };
  return { action: 'set', raw: arg };
}

// 通用行首元数据外壳（不写死「管理员」或特定时间格式）：支持任意桥接垫上的括号标签、短发送者前缀与群聊 @提及
const GENERIC_BRACKET_TAGS_RE = /^(?:(?:\[[^\]\r\n]{1,36}\]|【[^】\r\n]{1,36}】|\([^)\r\n]{1,36}\)|（[^）\r\n]{1,36}）)\s*)+/;
const GENERIC_SPEAKER_PREFIX_RE = /^[^\s/\\:：]{1,16}\s*[:：]\s*/;
const GENERIC_AT_PREFIX_RE = /^(?:@[^\s/\\]{1,24}\s+)+/;

/**
 * 解析聊天框里的 `/mark`（超短别名 `/m`、中文别名 `/记住`）0 Token 主动标识指令。
 * 通用适配 + 防误识别守卫：
 *   1. 不写死「管理员」或固定时间戳格式，支持桥接垫入的任意前置说明行、成对括号标签（[...]/【...】/(...)/（...））、短发送者前缀与 @提及；
 *   2. 仅检查最后一个非空行，且命令名后必须跟空白或行尾（不误吞 `/mnt/...`、`/model`、`/me`）；
 *   3. 含 Markdown 代码块（```）或普通对话里的「记住」「重要」绝不触发。
 */
export function parseMarkCommand(text) {
  const raw = String(text ?? '').trim();
  if (!raw || /```/.test(raw)) return null;

  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!lines.length) return null;
  const last = lines[lines.length - 1];

  let cmdLine = '';
  if (MARK_CMD_LINE.test(last)) {
    cmdLine = last;
  } else {
    const noBrackets = last.replace(GENERIC_BRACKET_TAGS_RE, '').trim();
    if (noBrackets !== last && MARK_CMD_LINE.test(noBrackets)) {
      cmdLine = noBrackets;
    } else {
      const noSpeaker = noBrackets.replace(GENERIC_SPEAKER_PREFIX_RE, '').trim();
      if (noSpeaker !== noBrackets && MARK_CMD_LINE.test(noSpeaker)) {
        cmdLine = noSpeaker;
      } else {
        const noAt = noSpeaker.replace(GENERIC_AT_PREFIX_RE, '').trim();
        if (noAt !== noSpeaker && MARK_CMD_LINE.test(noAt)) {
          cmdLine = noAt;
        }
      }
    }
  }
  if (!cmdLine) return null;

  const rest = cmdLine.replace(/^\/(?:mark|记住|m)\s*/i, '').trim();
  if (!rest || /^(?:status|\?|help|list)$/i.test(rest)) {
    return { action: 'status' };
  }

  const tokens = rest.split(/\s+/);
  const first = tokens[0];
  const firstLower = first.toLowerCase();
  const second = tokens[1] || '';
  const secondLower = second.toLowerCase();

  // /m last [级别] 或 /m 上一条 [级别]
  if (LAST_ALIAS_RE.test(first)) {
    const sal = SALIENCE_ALIASES.get(secondLower) || 'core';
    return { action: 'mark-last', salience: sal };
  }

  // /m n42 [级别]
  if (NODE_ID_RE.test(first) && tokens.length <= 2) {
    const sal = second ? (SALIENCE_ALIASES.get(secondLower) || 'core') : 'core';
    return { action: 'mark-id', id: first.toLowerCase(), salience: sal };
  }

  // /m core n42（先级别后 ID）
  if (SALIENCE_ALIASES.has(firstLower) && tokens.length === 2 && NODE_ID_RE.test(second)) {
    return { action: 'mark-id', id: second.toLowerCase(), salience: SALIENCE_ALIASES.get(firstLower) };
  }

  // /m <级别> <记忆内容>
  if (SALIENCE_ALIASES.has(firstLower) && tokens.length >= 2) {
    const content = rest.slice(first.length).trim();
    if (content) {
      return { action: 'write', salience: SALIENCE_ALIASES.get(firstLower), text: content };
    }
  }

  // /m <记忆内容>（默认 core）
  return { action: 'write', salience: 'core', text: rest };
}

/**
 * 执行 `/mark` 0 Token 主动标识指令，返回可直接合成回复给用户的简体中文文本。
 */
export async function executeMarkCommand(root, cmd, { personaId = 'default', lastUserText = '' } = {}) {
  const organ = openMemoryOrgan(root);
  const labelOf = (sal) => SALIENCE_LABELS[sal] || String(sal);

  const recentItems = (limit = 5) => {
    const lib = loadLibrary(root);
    const items = Array.isArray(lib?.items) ? [...lib.items] : [];
    const pTag = personaId && personaId !== 'default' ? personaTagOf(personaId) : '';
    const filtered = pTag
      ? items.filter((it) => Array.isArray(it.tags) && it.tags.includes(pTag))
      : items;
    return filtered
      .sort((a, b) => Date.parse(b.created || '') - Date.parse(a.created || ''))
      .slice(0, limit);
  };

  if (cmd.action === 'status') {
    const recent = recentItems(5);
    // 显式状态查询 = 用户在问「现在到底挂了什么」：先丢缓存再读盘，
    // 免得 organs.json 改动被 mtime 同秒/保留时间戳的写法掩盖、或器官模块改过而配置没动时看到旧清单。
    clearExternalOrgansCache(root);
    const ext = await inspectExternalOrgans(root, personaId);
    const lines = ['📌 **重要记忆主动标识（0 Token）与外部器官状态**', ''];
    if (ext.organs.length) {
      lines.push(`**已挂载外部器官（${ext.organs.length}）**：`);
      for (const o of ext.organs) {
        lines.push(`- \`${o.id}\`${o.prompt ? `：${o.prompt.replace(/\r?\n/g, ' ')}` : '（已就绪）'}`);
      }
      lines.push('');
    } else {
      lines.push('**已挂载外部器官**：暂无（可在记忆库目录放置 `organs.json` 动态挂载）', '');
    }
    if (recent.length) {
      lines.push('**最近 5 条记忆（可直接 `/m <id> 核心|重要|忽略` 标注）**：');
      for (const it of recent) {
        const salTag = typeof it.salience === 'number' && it.salience !== 0 ? ` [salience=${it.salience > 0 ? `+${it.salience}` : it.salience}]` : '';
        const preview = String(it.text || '').replace(/\s+/g, ' ').slice(0, 48);
        lines.push(`- \`${it.id}\`${salTag} ${preview}`);
      }
      lines.push('');
    }
    lines.push(
      '**快捷用法（行首 `/` 触发，绝不误识别日常聊天）**：',
      '- `/m 以后提醒我每周五开例会`（或 `/记住 ...`）→ 直接记为 **核心记忆 (+2)**',
      '- `/m last`（或 `/m 上一条`）→ 把上一轮刚说的话直接标为 **核心记忆 (+2)**',
      '- `/m n42 重要` / `/m n42 忽略` → 给已有记忆改显著性（支持 `核心/重要/普通/忽略/错误`）',
    );
    return lines.join('\n');
  }

  if (cmd.action === 'mark-id') {
    try {
      const r = organ.setSalience(cmd.id, cmd.salience, {
        organ: 'user-mark',
        note: '用户聊天框主动标识',
      });
      return `✅ 已主动标识记忆 \`${r.id}\` 为 **${labelOf(cmd.salience)}**（0 Token）。`;
    } catch (err) {
      return `⚠️ 标识失败：${err instanceof Error ? err.message : String(err)}`;
    }
  }

  if (cmd.action === 'mark-last') {
    const prev = String(lastUserText || '').trim();
    if (prev.length >= 2) {
      return await executeMarkCommand(root, { action: 'write', salience: cmd.salience, text: prev }, { personaId });
    }
    const recent = recentItems(1);
    if (recent.length) {
      return await executeMarkCommand(root, { action: 'mark-id', id: recent[0].id, salience: cmd.salience }, { personaId });
    }
    return '⚠️ 当前会话还没有可标记的上一句对话或最近记忆，请直接用 `/m <内容>` 写入。';
  }

  if (cmd.action === 'write') {
    const tags = ['user-marked'];
    if (personaId && personaId !== 'default') {
      tags.push(personaTagOf(personaId));
    }
    const w = organ.remember({
      text: cmd.text,
      kind: 'life',
      tags,
      personaId,
      source: 'proxy:user-mark',
    });
    const targetId = w.id || w.existingId;
    if (!targetId) {
      return `⚠️ 未能写入记忆（原因：${w.reason || '被写入守卫拦截'}）。`;
    }
    try {
      organ.setSalience(targetId, cmd.salience, {
        organ: 'user-mark',
        note: '用户聊天框主动标识',
      });
    } catch {
      /* 写回失败不阻断提示 */
    }
    await notifyExternalOrgansWrite(root, {
      id: targetId,
      personaId,
      kind: 'life',
      text: cmd.text,
      tags,
      source: 'proxy:user-mark',
    });
    const dupNote = w.status === 'written' ? '已写入并标识' : '命中已有相近记忆并更新标识';
    return `✅ ${dupNote} \`${targetId}\` → **${labelOf(cmd.salience)}**（0 Token）\n> ${cmd.text.slice(0, 120)}`;
  }

  return '⚠️ 未识别的 `/mark` 指令，发送 `/m status` 查看用法。';
}

/**
 * 原地合成一个标准 OpenAI 聊天响应（0 上游请求、0 Token），兼容非流式与 SSE 流式。
 */
export function sendSyntheticCompletion(res, { model, content, stream, sessionId, personaId, command }) {
  if (res.writableEnded) return;
  const id = `chatcmpl-memorycore-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  const modelName = String(model || 'memorycore-proxy');
  const commonHeaders = {
    'x-memorycore-injected': '0',
    'x-memorycore-session': sessionId,
    'x-memorycore-persona': personaId,
    ...(command ? { 'x-memorycore-command': command } : {}),
  };

  if (stream) {
    const c1 = JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: modelName,
      choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
    });
    const c2 = JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model: modelName,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    });
    const payload = `data: ${c1}\n\ndata: ${c2}\n\ndata: [DONE]\n\n`;
    res.writeHead(200, {
      ...commonHeaders,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    });
    res.end(payload);
    return;
  }

  const body = JSON.stringify({
    id,
    object: 'chat.completion',
    created,
    model: modelName,
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  });
  res.writeHead(200, {
    ...commonHeaders,
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}
