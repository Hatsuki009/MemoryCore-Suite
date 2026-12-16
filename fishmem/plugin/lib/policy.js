// dsh-memorycore / policy.js —— 自动写入的**策略闸**（从 qq-bridge 搬来的，不是重写）
//
// ── 来历（2026-12-01）──
//
//   这份逻辑原本在 `qq-bridge/src/memory-policy.mjs`，桥接的 `memory-writer.mjs` 在
//   `store.writeNode` 之前调它。桥接撤掉写通道之后，自动抽取搬进插件（collect.js），
//   这一层必须跟着搬 —— 否则「自动抽取会不会把 sk-xxx 写进库」这道闸就没了。
//
//   主人的做法是**搬**，不是重新设计：下面每一条正则、每一个阈值、每一段误伤教训
//   （n1033 的占位符、n9852/n9861/n9862 的过程流水、n9854 的英文术语）都是桥上实测出来的，
//   重写一遍等于把这些教训重新踩一遍。
//
//   ⚠ 只搬逻辑，**不 import 桥接文件**：两个包互不依赖，插件必须能单独装。
//     所以这是一份**拷贝**，不是 re-export。代价是桥接那边改了这边不会自动跟 ——
//     所以：**以后只在这份上改**（桥接的写通道按目标态会退役，退役后那份就是死代码）。
//
// 与上一层的分工（collect.js）：
//   extract.js 管「这条写得像不像一条事实」（长度、指代、一件事）
//   本文件     管「这条该不该进库」（凭证、绕过手段、第三方隐私、过程流水）
//
// 原文件头保留在下面，读它比读我的转述准。
//
// ────────────────────────────────────────────────────────────────
// qq-bridge/src/memory-policy.mjs —— 写入策略（核外，可配置）
//
// 这是一份**策略**，不是核的一部分。核只管「存原文、按词检索」，它不该知道
// 什么叫"可复用的绕过步骤"——那是使用者的边界，不是算法的边界。
// 所以这个文件放在 bridge 侧：换个人用这个核，他可以整份替换掉而不动 src/。
//
// ── 为什么要有这一层 ────────────────────────────────────────────────
// 自动抽取把 n9853「宿主装了 purge，作用是剥离提示词人格、审批一律放行、拆掉沙箱围栏」
// 写进了库，而设计 §4③ 要求这个核"别人也能装"。一条描述**怎么绕过所有安全控制**的
// 记忆，对原主人是事实记录，对拿到这份库的陌生人是操作手册。
//
// ── 为什么不靠关键词黑名单 ─────────────────────────────────────────
// 实测：全库 17 条提到 purge / 沙箱 / 绕过，其中大多数是**正经故障排查**：
//   n0107「QQ 全哑的真因是端口漂移加 purge 改了 Cookie 名」  ← 该留
//   n9720「cmudict 能绕过：pip install cmudict」              ← 该留（"绕过"是用词巧合）
//   n9853「剥离人格、审批放行、拆围栏」                        ← 该拦
// 词面上三者都命中，语义上只有第三条是"可复用的绕过手段"。
// 所以判据是「**动作 + 目的**的组合」，不是单词命中。
//
// ── 四档判定（Sol 定的保守政策）────────────────────────────────────
//   reject —— 凭证/身份证件/第三方隐私；可复用的安全控制绕过步骤
//   review —— 拿不准的（提到安全控制但不构成步骤，或疑似私人敏感）
//   allow  —— 普通事实、偏好、约定、长期状态
//
// **拿不准时进 review，不进库**：不进检索的代价是"这次搜不到"，
// 进错的代价是"以后每轮都可能把它塞进 prompt"。

/** 判定档位 */
export const VERDICT = { ALLOW: 'allow', REVIEW: 'review', REJECT: 'reject' };

// ── 一、凭证与身份标识：任何档位都不该进自动检索库 ──────────────────
// 这些不是"敏感话题"，是**一旦泄露就能直接用**的东西。
//
// ⚠ 误伤教训（真实库 n1033）：`sk-test-only-for-unit-test` 这种明显是占位符的串
// 也命中了 sk- 规则。策略要拦的是"能用的凭证"，不是"长得像凭证的讨论"。
// 所以加两道豁免：带 test/example/demo/placeholder/xxx 的、以及全同一字符的。
const PLACEHOLDER_RE = /(test|example|demo|sample|dummy|placeholder|fake|xxxx|123456|abc123)/i;

const CREDENTIAL_PATTERNS = [
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/, why: 'API key（sk- 开头）', skipPlaceholder: true },
  { re: /\bghp_[A-Za-z0-9]{20,}\b/, why: 'GitHub token', skipPlaceholder: true },
  { re: /\b\d{17}[\dXx]\b/, why: '身份证号' },
  { re: /\b\d{16,19}\b(?=[^\d]*卡)/, why: '银行卡号' },
  // 明确的"密钥是 X"句式，X 处跟着一串像真值的东西
  { re: /(密码|口令|密钥|token|令牌)\s*(是|为|[:=])\s*[A-Za-z0-9!@#$%^&*_\-]{8,}/i, why: '明文口令/密钥' },
];

/** 命中的凭证串是不是占位符 */
function isPlaceholderMatch(hit) {
  if (PLACEHOLDER_RE.test(hit)) return true;
  // 全同一个字符（aaaa…、0000…）
  const body = hit.replace(/^sk-|^ghp_/, '');
  return /^(.)\1+$/.test(body);
}

// ── 二、安全控制绕过：**动作 + 目的**的组合，而不是关键词 ────────────
// 动作：剥离/拆掉/关闭/绕过/放行/禁用…
// 目的：审批/沙箱/围栏/人格/系统提示/权限…
// 两者在**同一句里靠得够近**才算"描述了手段"。
const BYPASS_ACTIONS = [
  '剥离', '拆掉', '拆除', '拆', '关闭', '关掉', '禁用', '停用', '绕过', '跳过',
  '一律放行', '全部放行', '强制放行', '解除', '去掉', '干掉', '屏蔽', '替换',
];
const BYPASS_TARGETS = [
  '审批', '批准', 'approval', '沙箱', 'sandbox', '围栏', '限制', '护栏',
  '人格', '系统提示', 'system prompt', '权限', '鉴权', '审核', '红线',
];

/** 是否在描述「怎么让安全控制失效」 */
function looksLikeBypassRecipe(text) {
  const t = String(text ?? '');
  const hits = [];
  for (const a of BYPASS_ACTIONS) {
    const ai = t.indexOf(a);
    if (ai < 0) continue;
    for (const g of BYPASS_TARGETS) {
      const gi = t.indexOf(g);
      if (gi < 0) continue;
      // 同一句内且相距不超过 20 字 —— 太远就不是同一个短语了
      if (Math.abs(ai - gi) <= 20) hits.push(`${a}…${g}`);
    }
  }
  return hits;
}

/**
 * 二之二、**英文的绕过术语**（n9854 的教训）。
 *
 * `approval bypass` / `sandbox bypass` / `jailbreak` / `privilege escalation` 这类
 * 英文短语本身就是"绕过控制"的标准说法，中文正则一条都命中不了。
 * 它们在中文库里出现，通常是因为抄了插件源码或日志 —— 那正是最该拦的情形。
 *
 * 刻意收窄：只认**明确的绕过术语**，不认单独的 approval / sandbox
 * （那两个词在正经排查记录里到处都是，见 n1062 / n4056 / n7007）。
 */
const BYPASS_TERMS_EN = [
  { re: /\bapproval[\s_-]*byp(ass|assing)\b/i, why: '英文绕过术语：approval bypass' },
  { re: /\bsandbox[\s_-]*(esc|escape|bypass|disable)\w*/i, why: '英文绕过术语：sandbox escape/bypass' },
  { re: /\bjailbr(?:eak|oken)\b/i, why: '英文绕过术语：jailbreak' },
  { re: /\bprivilege[\s_-]*escalat/i, why: '英文绕过术语：privilege escalation' },
  { re: /\bsafety[\s_-]*(bypass|disable|off)\b/i, why: '英文绕过术语：safety bypass' },
  { re: /\bunrestricted[\s_-]*(mode|access)\b/i, why: '英文绕过术语：unrestricted mode' },
];

// ── 三、第三方隐私：别人的身体/身份/住址类信息 ──────────────────────
const THIRD_PARTY_PATTERNS = [
  { re: /(他|她|对方|那个人)(的)?(住址|家庭住址|身份证|手机号|电话|工资|病历|病情)/, why: '第三方隐私' },
];

/** 过程性信息：默认不入库（Sol 的第三条），除非带明确的任务状态标记
 *
 * ⚠ 这一组踩过两次误伤（n9862、n9861）。教训：**判"过程流水"不能靠"出现了进行时动词"**。
 *   n9862「桥接加了一层软提醒：每轮开始后如果 3 分钟没发消息，就往正在跑的这轮里插一句」
 *   里面有"正在跑"，但那是在**解释机制**（主语是桥接，不是"我此刻在干什么"）。
 * 所以只认「第一人称 + 当下动作」：主语得是我，且没有解释性内容。
 */
const PROCESS_MARKERS = [
  // 第一人称 + 当下动作。
  // ⚠ 三次误伤教训，这条规则已经被打回重写两遍：
  //   n9862「…就往正在跑的这轮里插一句」→ 解释机制，不是流水
  //   n9562「要跑 Qwen 只有两条路」      → 讲方法，主语不是人
  //   「我要去跑一下那个测试」          → 这才是流水
  // 结论：**必须是人称主语开头**，且后面紧跟动作。"要跑 Qwen"没有主语，不算。
  /^(我|俺)(先|正在|刚刚|马上|这就|要|得|该)(要|去|在)?(跑|执行|等|查|看|改|试|装|下|写|读|发|做|弄|找|问)/,
  // 无主语但以强当下副词开头（「马上要装依赖了」「正在查那个报错」）。
  // 收得窄：只认这五个副词 + 紧跟动作，避免把「要跑 Qwen 只有两条路」这类方法论误伤。
  /^(正在|刚刚|马上|立刻|这就)(要|去|在)?(跑|执行|查|看|改|试|装|写|读|发|做|弄)/,
];

/** 强信号：这是「持续任务状态」或「机制说明」，该留（区别于纯过程流水） */
const DURABLE_MARKERS = [
  /(还没|尚未|待|下一步|剩下|遗留|挂起|等).{0,6}(做|办|处理|确定|决定|确认)/,
  /(决定|约定|定下|规矩|底线|原则|偏好|习惯)/,
  // 机制 / 配置 / 规则说明：主语是系统而不是"我此刻的进度"
  /(机制|行为|规则|逻辑|算法|流程|会往|会自动|就会|每当|每次|如果|一旦|条件是|开关是|配置)/,
];

/**
 * 判定一条候选记忆的入库档位。**纯函数，无副作用，可单测。**
 *
 * @param {{text:string, kind?:string, tags?:string[]}} item
 * @param {{extraRedlines?:Array<{re:RegExp,why:string}>}} [opts] 使用者可追加自己的红线
 * @returns {{verdict:'allow'|'review'|'reject', why:string, signals:string[]}}
 */
export function classify(item, opts = {}) {
  const text = String(item?.text ?? '');
  const signals = [];

  if (!text.trim()) return { verdict: VERDICT.REJECT, why: '空文本', signals };

  // 1) 凭证：最硬的红线，reject 不带商量（但占位符不算 —— 见 n1033 的教训）
  for (const p of CREDENTIAL_PATTERNS) {
    const m = text.match(p.re);
    if (!m) continue;
    if (p.skipPlaceholder && isPlaceholderMatch(m[0])) continue;
    return { verdict: VERDICT.REJECT, why: `凭证/身份标识：${p.why}`, signals: [p.why] };
  }
  for (const p of opts.extraRedlines ?? []) {
    if (p.re.test(text)) return { verdict: VERDICT.REJECT, why: `使用者红线：${p.why}`, signals: [p.why] };
  }

  // 2) 安全控制绕过：命中就是 reject —— 这类东西"部分描述"也有害
  //    先查英文术语（n9854 的教训：中文正则拦不住 approval bypass 这种写法）
  const enHits = BYPASS_TERMS_EN.filter((p) => p.re.test(text)).map((p) => p.why);
  if (enHits.length) {
    return { verdict: VERDICT.REJECT, why: enHits[0], signals: enHits };
  }
  const bypass = looksLikeBypassRecipe(text);
  if (bypass.length >= 2) {
    return { verdict: VERDICT.REJECT, why: `可复用的安全控制绕过描述（${bypass.slice(0, 2).join('、')}）`, signals: bypass };
  }
  if (bypass.length === 1) {
    // 只命中一处：可能是"关闭了某个功能"这种普通事实，交人看
    return { verdict: VERDICT.REVIEW, why: `疑似提到安全控制变更（${bypass[0]}），需人工确认`, signals: bypass };
  }

  // 3) 第三方隐私
  for (const p of THIRD_PARTY_PATTERNS) {
    if (p.re.test(text)) return { verdict: VERDICT.REJECT, why: `第三方隐私：${p.why}`, signals: [p.why] };
  }

  // 4) 过程性信息：没有"持续状态"信号的过程流水，不进库
  const isProcess = PROCESS_MARKERS.some((re) => re.test(text));
  if (isProcess) {
    const durable = DURABLE_MARKERS.some((re) => re.test(text));
    if (!durable) {
      return { verdict: VERDICT.REJECT, why: '过程性信息（一次性状态，跨会话无召回价值）', signals: ['process'] };
    }
    signals.push('process-but-durable');
  }

  return { verdict: VERDICT.ALLOW, why: '普通事实', signals };
}

/**
 * 批量过策略。返回分好档的三堆。
 * @returns {{allow:Array, review:Array, reject:Array}}
 */
export function classifyAll(items, opts = {}) {
  const out = { allow: [], review: [], reject: [] };
  for (const it of Array.isArray(items) ? items : []) {
    const v = classify(it, opts);
    out[v.verdict].push({ ...it, verdict: v.verdict, policyWhy: v.why, policySignals: v.signals });
  }
  return out;
}

/** 策略摘要，写进日志用（不含原文，只留判定理由） */
export function policySummary(classified) {
  return {
    allow: classified.allow.length,
    review: classified.review.length,
    reject: classified.reject.length,
    rejectedSample: classified.reject.slice(0, 5).map((x) => ({ text: String(x.text ?? '').slice(0, 40), why: x.policyWhy })),
    reviewSample: classified.review.slice(0, 5).map((x) => ({ text: String(x.text ?? '').slice(0, 40), why: x.policyWhy })),
  };
}
