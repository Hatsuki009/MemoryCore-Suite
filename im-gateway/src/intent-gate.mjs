// @ts-check
// im-gateway/src/intent-gate.mjs —— 0 Token 本地意图分流闸门（日常网页端 vs 工作台）
// 职责：
//   在不消耗任何云端 Token 的前提下，判定用户消息是否需要本地工作台能力（读写文件/终端/代码/运维）：
//   - 需要工作台能力 → route: 'workbench'
//   - 纯日常交流/问答/陪伴/文案 → route: 'webchat'

const EXPLICIT_WORK_RE = /^\/(?:work|codex|qoder|buddy|exec|run)(?:\s+([\s\S]*))?$/i;
const EXPLICIT_CHAT_RE = /^\/(?:chat|webchat|daily)(?:\s+([\s\S]*))?$/i;

const WORKBENCH_SIGNAL_RE = new RegExp([
  '[a-zA-Z]:\\\\[^\\s]+',
  '(?:src|test|bin|scripts|docs)\\/[\\w.-]+',
  '\\.(?:mjs|cjs|js|ts|py|json|ya?ml|html|css|ps1|sh)\\b',
  '(?:改代码|写代码|修\\s*bug|修复|重构|跑测|单测|单元测试|提交\\s*git|推送\\s*github|git\\s+(?:status|commit|push|diff)|npm\\s+(?:test|run|install)|重启服务|查日志|看日志|排查端口|建文件|改文件|删文件|执行命令|看下项目|查下代码|查一下代码|帮我改|帮我写个脚本|部署一下|同步仓库|进工作台|切工作态|工作模式)',
].join('|'), 'i');

/**
 * @param {string} rawText
 * @returns {{ route: 'workbench' | 'webchat', reason: string, cleanedText: string }}
 */
export function classifyIntentRoute(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { route: 'webchat', reason: 'empty', cleanedText: '' };

  const workMatch = text.match(EXPLICIT_WORK_RE);
  if (workMatch) {
    return {
      route: 'workbench',
      reason: 'explicit_work_command',
      cleanedText: String(workMatch[1] || '').trim() || text,
    };
  }

  const chatMatch = text.match(EXPLICIT_CHAT_RE);
  if (chatMatch) {
    return {
      route: 'webchat',
      reason: 'explicit_chat_command',
      cleanedText: String(chatMatch[1] || '').trim() || text,
    };
  }

  if (WORKBENCH_SIGNAL_RE.test(text)) {
    return {
      route: 'workbench',
      reason: 'workbench_signal',
      cleanedText: text,
    };
  }

  return {
    route: 'webchat',
    reason: 'default_daily_chat',
    cleanedText: text,
  };
}
