// 取用闸：这一轮到底该不该动记忆（2026-11-28）
//
// 主人指出的问题（原话）：
//   「我想要的本地整理记忆不联网，需要用到的内容再本地上传，这样不用的时候缓存用量是 0，
//     也符合未来发展成为记忆大模型的愿景，同时也更接近现在大模型发展为 agent 专家团队的趋势」
//
// 现状的浪费：recall() 每轮无条件调用。1125 次注入里 385 次是空的（32.5%）——
// 三分之一的轮次白跑检索、白改前缀。而前缀一动，整段历史的缓存就失效，
// 缓存命中 $0.003/百万 vs 未命中 $0.15/百万（差 50 倍）。
//
// 所以要有闸：**不需要记忆的轮次，一次检索都不跑，一个字都不注入。**
//
// 设计要点（为什么这么判）：
//   · 闸必须**极便宜** —— 它要比检索快一个数量级，否则省下的还不够它花的。
//     所以这里只做字符串判断，不查库、不分词、不调模型。
//   · 闸必须**宁可多开** —— 漏掉的代价（该给没给）比多给的代价（几个 token）大得多。
//     主人的原则：「给了没用的成本是几个 token，该给没给的成本是他重新解释一遍」。
//   · 闸必须**可标定** —— 阈值不许拍脑袋，用 calibrate.mjs 按真实数据自动选。
//     （今天手动调 cooccurBoost 扫四档那种做法，就是反面教材。）

/**
 * 这一轮要记忆的迹象。
 * 命中任意一条 → 取用。
 */
const NEED_PATTERNS = [
  // ① 指代过去（最典型的"需要想起来"）
  /上次|上回|之前|以前|那次|那天|当时|刚才|前面说|刚才说|之前说|上一条|刚说/,
  // ② 承接任务（"继续""做到哪了"）
  /继续|接着|做到哪|进行到|下一步|上次做到|刚才那个|没做完|还剩/,
  // ③ 追问具体事实（含技术对象的问句）
  /怎么|如何|哪个|哪些|多少|为什么|能不能|有没有|是不是|要不要|在哪|是啥|是什么/,
  // ④ 技术对象（出现这些词，多半要查参数/路径）
  /\b[A-Za-z][A-Za-z0-9_.\-]{2,}\b|端口|参数|路径|配置|脚本|插件|模型|额度|报错|日志|权重|缓存|会话|上下文|安装|部署|接口|版本|依赖|目录|文件/,
  // ⑤ 让干活的祈使（"帮我看下""改一下"）
  /帮我|给我|看一下|查一下|查下|改一下|试一下|跑一下|修一下|看看/,
];

/**
 * 明确不需要记忆的迹象（闲聊、应声、纯情绪）。
 * **优先级低于 NEED**：同时命中时按需要处理。
 *
 * ⚠ 2026-11-28 第一版用 `^…$` 严格锚定，`嗯嗯好的`（连写）漏网被判成"需要"。
 *   改成"整句只由应声词/标点组成"，用字符集而不是固定串 —— 人能连说几句应声。
 */
const SKIP_PATTERNS = [
  // 整句只有应声字（嗯哦啊好行可以对是的知道了解明白收到）和标点
  /^[嗯哦啊好行可以对是的知道了解明白收到了谢辛苦厉牛棒不错真太晚早午在吗干嘛呢我回来走睡出下班]{1,10}[，。！？~～\s]*$/,
  // 整句只有笑声
  /^[哈嘿嘻呵嗯]{2,}[\s哈嘿嘻呵！？~～]*$/,
  // 天气/吃饭这类纯寒暄（有主语但无信息需求）
  /^(今天|明天|昨天)?(天气|下雨|下雪|好冷|好热|吃了吗|吃了没)/,
  // 纯情绪感叹
  /^(哇+|啊这|绝了|离谱|我服了|无语)[！。？~～\s]*$/,
];

/** 极短的消息（少于这个字数）一律不取用，除非命中 NEED */
const SHORT_LEN = 4;

/**
 * 判断这一轮要不要取用记忆。
 *
 * @param {string} text 用户这一轮说的话
 * @param {object} [opts]
 * @param {number} [opts.minLen] 短消息门槛，默认 SHORT_LEN
 * @param {boolean} [opts.force] 强制取用（调试/验收用）
 * @returns {{need: boolean, why: string}}
 */
export function shouldRecall(text, opts = {}) {
  if (opts.force) return { need: true, why: 'force' };
  const s = String(text ?? '').trim();
  if (!s) return { need: false, why: 'empty' };

  // ① 先看要不要 —— 命中就要（宁可多开）
  for (let i = 0; i < NEED_PATTERNS.length; i++) {
    if (NEED_PATTERNS[i].test(s)) return { need: true, why: `need#${i + 1}` };
  }

  // ② 再看要不要跳过
  for (let i = 0; i < SKIP_PATTERNS.length; i++) {
    if (SKIP_PATTERNS[i].test(s)) return { need: false, why: `skip#${i + 1}` };
  }

  // ③ 极短且不是问句 → 不取用
  const minLen = opts.minLen ?? SHORT_LEN;
  if ([...s].length < minLen) return { need: false, why: 'too-short' };

  // ④ 默认取用（宁可多开）
  return { need: true, why: 'default' };
}

/**
 * 给一个查询算「需要程度」0~1，供自动标定用。
 * 不是给运行时用的（运行时只用 shouldRecall 的布尔），
 * 是给 calibrate.mjs 找阈值用的连续分数。
 */
export function needScore(text) {
  const s = String(text ?? '').trim();
  if (!s) return 0;
  let score = 0;
  for (let i = 0; i < NEED_PATTERNS.length; i++) {
    if (NEED_PATTERNS[i].test(s)) score += 0.15 + i * 0.02;
  }
  for (const re of SKIP_PATTERNS) if (re.test(s)) score -= 0.5;
  if ([...s].length < SHORT_LEN) score -= 0.2;
  if ([...s].length > 40) score += 0.1;
  return Math.max(0, Math.min(1, score));
}

/** 诊断：说明为什么这么判 */
export function explainGate(text, opts = {}) {
  const r = shouldRecall(text, opts);
  return { text: String(text ?? '').slice(0, 60), ...r, score: Number(needScore(text).toFixed(3)) };
}
