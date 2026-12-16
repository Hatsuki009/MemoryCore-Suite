// memorycore/src/config.mjs —— 配置层（M1b 第 1 步）
//
// 一条规则：**config.json 只覆盖，不发明**。
//   默认值全部来自各模块导出的 DEFAULTS_*，这里汇总成 DEFAULTS 一处；
//   config.example.json 是给人看的副本，靠 test/config.test.mjs 逐项比对防漂移；
//   纯函数层永远收「合并好的 cfg 对象」，不读文件、不知道磁盘存在。
//
// 三条「必须报错」而不是「静默忽略」的情况：
//   未知键（`minScorefull` 拼错 → 永远不生效，只有报错能救）
//   权重和不为 1（归一假设破了，分数不再可比）
//   枚举值非法（`embedding.mode: "true"` 这种字符串布尔）
// 宁可启动失败，也不要跑到第三次检索才发现调参没生效。

import { DEFAULT_RETRIEVE, DEFAULT_SCOPE_BOOST, HALF_LIFE_DAYS, DEFAULT_WEIGHT } from './score.mjs';
import { DEFAULT_BUDGET_TIERS, DEFAULT_QUOTA, DEFAULT_TAIL } from './inject.mjs';
import { GUARD_DEFAULTS } from './write-guard.mjs';
import { BM25_DEFAULTS } from './bm25.mjs';
import { DEFAULT_ENTITY_BRIDGE } from './entity-bridge.mjs';

export const DEFAULT_DEEP_RECALL = {
  enabled: true,
  autoOnWork: true,
  entityBridge: true,
  rawBackfill: true,
  maxRawHits: 2,
  maxRawChars: 360,
  budgetMultiplier: 1.5,
  llmFollowup: {
    enabled: false,
    endpoint: '',
    model: '',
    apiKeyEnv: '',
    timeoutMs: 3500,
    maxFollowups: 2,
  },
};

export class ConfigError extends Error {}

/**
 * 首轮注入（2026-11-29）。
 *
 * ── 为什么 default 是 `owner: 'bridge'` 而不是 'plugin' ──
 *
 *   这条新能力的**默认值必须让行为与加它之前逐字节一致**。现在首轮注入确实在跑 ——
 *   在桥接里（`buildOpeningPack` / `roleHintOnce`）。如果把 owner 默认成 'plugin'，
 *   那么所有还没改配置的人会在升级那一刻变成「桥接仍然注入 + 插件开始注入」= 双注入，
 *   而双注入不会报错、不会崩，只会每开一次会话白烧 800 字并让两套叙述在上下文里打架。
 *   所以默认是 'bridge'（保持现状），迁移是**由人显式改一行配置**完成的，不是自动发生的。
 *   这与 `inject.budgetTiers` 第一档必须是 0 是同一条纪律：默认路径不许被新功能改变。
 *
 * ── owner 的语义（用户特别要求写清）──
 *
 *   'plugin' —— 插件做首轮注入，桥接**应该**关掉自己的开工包。这是**迁移状态**。
 *               注意「应该」：插件管不了桥接，所以迁移期必须靠运行时检测兜底（见下）。
 *   'bridge' —— 桥接做，插件不做（**默认**，等于这个功能不存在）。
 *   'both'   —— 两边都做。**只用于对比测试**：同一次会话里会看到两份「开头」，
 *               800 字 × 2，且两套措辞不同会让模型不知道该信哪份。生产环境不要用。
 *
 * ── 为什么这组配置不能只靠它防重复 ──
 *
 *   配置是人的承诺，写错了不会报错（`owner: 'plugin'` 而桥接没关，是最可能的迁移第 1 步）。
 *   所以插件侧另有一层**运行时证据**：产出的块首行带固定标记，并且检查传进来的上下文里
 *   有没有桥接的【开工包】字符串。见到就跳过并写日志 —— 配置错了最多是"少注入一次"，
 *   不会是"双注入"。三层保险的其余两层在 `src/opening.mjs`（OPENING_MARK / BRIDGE_MARK）。
 */
export const DEFAULT_OPENING = {
  enabled: true,
  owner: 'bridge',
  maxChars: 800,
  // 标记保留天数：超龄记录在写入时顺手清掉，否则 work/opening.json 会无限长。
  // 7 天比任何真实会话的寿命都长（会话压缩/搬家会换 id），又短到文件撑得起来。
  keepDays: 7,
};

/**
 * 记忆注入的归属（2026-11-30 加，修 99m 缺陷二）。
 *
 * ── 为什么需要它 ──
 *
 *   记忆注入有**两条独立的路**：桥接（qq-bridge 的 `turnMemoryBlock()`，把块拼进用户消息正文）
 *   与插件（本插件的 `buildInjection()`，写进 `systemPrompt.context`）。11-29 插件化之后
 *   两条路各注各的。硬证据：inject 日志里 12 条 `source:"dsh-plugin"` 的 query 是
 *   **永久档正文** —— 而永久档只有桥接会写进用户消息，所以插件确实在读桥接主导的会话。
 *
 * ── 为什么默认是 'auto' 而不是 99m 写的 'bridge' ──
 *
 *   99m 的建议是「默认 'bridge'，插件非 plugin/both 时整轮不注入」。照做会**静默**
 *   打坏一条路径：这台机器的会话入口有两个 —— QQ 桥接，和本地 DSH 窗口。
 *
 *     · QQ 那一路：桥接在注（用户消息里带【永久档】【想起】），插件该让路
 *     · 本地窗口：桥接**根本不参与**（它只拼 QQ 的消息），那一路全靠插件注
 *
 *   一个**全局**开关表达不了「同一个进程里，按会话分流」。默认写死 'bridge' 的结果是：
 *   本地窗口从此一个字记忆都没有，而且不报错、日志里看着都正常 —— 正是 99m §4
 *   自己列的那类「安静地不工作」。拿一个静默故障换另一个，不划算。
 *
 *   所以默认 'auto'：**按会话证据分流**（用户消息里有桥接的块就让路，没有就注）。
 *   这不是新机制，是 11-29 那版就在跑、有 10 条测试盯着的行为；
 *   这个键只是把"何时不许它这么做"交给人显式决定。
 *
 * ── 四档语义 ──
 *
 *   'auto'   —— 按证据分流（**默认**，= 加这个键之前的行为，逐字节一致）
 *   'bridge' —— 插件**整轮不注入**。不是注空块，是压根不走那条路径。
 *               用在"本地窗口不要记忆、只要 QQ 那一路"的机器上。
 *   'plugin' —— 插件照常注入（仍看证据：看见桥接的块就让路 —— 迁移期唯一的兜底）
 *   'both'   —— 两边都注，**不看证据**。只用于对比测试。
 *
 * ── 为什么与 opening.owner 分成两个键 ──
 *
 *   生命周期不同：opening 是会话开头一次（800 字），inject 是每一轮（≤1000 字）。
 *   分开两个键，才能各自回滚。但取值刻意照抄 plugin/bridge/both —— 同一个概念不造两套词。
 */
export const DEFAULT_MEMORY = {
  injectOwner: 'auto',
  /**
   * 常驻层（永久档）开不开。默认**开** —— 它与 injectOwner 是两件事：
   *   `pinned` 回答"这一层存不存在"
   *   `injectOwner` 回答"这一层归谁注"
   * 所以在 `injectOwner: 'bridge'` 时 pinned 仍然 true（桥接在注，插件让路），
   * 桥接退役之后把 injectOwner 改 'plugin' 即可，不用再动 pinned。
   *
   * 写在 memory 下而不是顶层，是为了跟桥接的 `config.memory.pinned` 同名同义 ——
   * 主人已经习惯那个名字，两处叫法一致才不至于"改了一边以为改了两边"。
   */
  pinned: true,
  /**
   * 永久档注入上限（**字**，不是字节）。1000 = 桥接的 PINNED_MAX_CHARS。
   *
   * 为什么按字不按字节：中文 3 字节/字，按字节算会把"984 字"读成"2243 字"，
   * 于是每次都以为超了一倍、每次都截断（而截断标记本身又要占字）。
   */
  pinnedMaxChars: 1000,
};

/**
 * 快照（2026-11-29 加，配合记忆整理中间层）。
 *
 * ── 为什么需要它 —— 回滚有两种，防的是两种不同的失败 ──
 *
 *   操作级回滚（applyDigest 的整批撤销）救的是**某一次**整理：这一批坏了，
 *   之前是好的，撤掉就行。前提是存在"坏掉的那一刻"。
 *   时间级回滚（快照）救的是**累积性损坏**：每天改一点点，每天的 doctor 和基线
 *   都"没变差"，三个月后库已经面目全非 —— 那时没有任何一个"变差的那一天"
 *   可以回滚到。能救的只有独立于操作、按时间排列的回滚点。
 *
 * ── 为什么 keepDays 和 keepWeekly 要同时有 ──
 *
 *   只按天留 N 天，回滚视野就是 N 天。缓慢漂移往往要一两个月才看得出来，
 *   那时最近 N 天**全都是被漂移过的**，一份能回去的都不剩。
 *   只按周留，粒度粗到可能丢掉"昨天还好好的"那个点。两档并存，各管一段距离。
 *
 * ── 为什么不许 turn off 掉（默认 enabled: true）──
 *
 *   快照占的空间是几百 KB/份、按这套策略稳定在"最近 30 天 + 每周一份"的量级。
 *   省它的收益远小于"库坏了没有退路"的代价，所以默认开着。
 *   真要关的人显式写 false（这个键存在就是为了让人能显式关掉，而不是去改代码）。
 */
export const DEFAULT_SNAPSHOT = {
  enabled: true,
  // 按天保留的天数（含今天）
  keepDays: 30,
  // 按周额外保留的份数（ISO 周，每周取最后一份）
  keepWeekly: 8,
  // 重复调用的闸：这么多小时内已有快照就直接跳过（三个触发路径都会撞在一起）
  minIntervalHours: 24,
};

/**
 * 整理日报（2026-11-29 加）。
 *
 * 这里的两个数字都是**安全阀**，不是调优旋钮：
 *   `top1Tolerance` —— 闸三的容差。0.5 个百分点的来历：这个库的自召回基线是
 *       1151 条案例，1 条 = 0.087 个点。0.5 点约等于"掉了 6 条"，
 *       低于这个数基本是噪声（一次标死本来就会让那一条自己的问题失效）。
 *   `maxOrphanItems` —— 一篇日报里最多列几条孤儿建议。一个 md 分册没了常带走
 *       上百条节点，按来源归组后仍可能有很多组；全列出来会把真正要看的东西淹掉，
 *       而一位数条/十几条仍然是可以逐个复核的量。
 */
export const DEFAULT_REVIEW = {
  top1Tolerance: 0.5,
  maxOrphanItems: 20,
};

/**
 * source 的判定根目录（2026-11-29 加，修 orphan 假阳性）。
 *
 * ── 为什么不能只用库根 ──
 *
 *   `source` 记的是**写入那一刻**的相对路径，而库里很大一批记忆是从另一个目录树里
 *   抽出来的（`qq-bridge/state/agents/memory`），那个树后来整体搬走了。
 *   只用库根判，源文件明明都在、只是不在库底下，就全被报成孤儿 ——
 *   实测 442 个里 438 个是假报警。假阳性多到这个程度，人会连真那 4 条一起无视，
 *   告警本身就没用了。语义：**依次在每个根下试，任一处找到就算存在**。
 *
 * ── 为什么相对路径以库根为基准、而不是 cwd ──
 *
 *   cwd 是会变的（`mem --dir` 从任何地方都能跑），库根不变。以 cwd 为基准等于
 *   同一个库在两台机器/两个目录里跑出不同的体检结论，那是最坏的一种不确定。
 *
 * ── 为什么第一个是 '.' ──
 *
 *   库内自带的 source（`work/notes.md` 这种）是绝大多数，也最快命中。
 *   顺序因此有意义：先近后远。
 *
 * ── 为什么默认只有 ['.'] ──
 *
 *   默认值必须是**任何机器都成立**的：库根自己。
 *   2026-11-29 改过一次：原先默认写了 `['.', '../../qq-bridge/state/agents/memory']`，
 *   那是这台机器（记忆源自 qq-bridge 的分册）的实情，别人 clone 下来绝对没有那个目录。
 *   它不会报错（多试一个不存在的根就退化成只判库根），但那样"默认值"就是一句假话。
 *
 *   所以：**默认 ['.']，本机需要多根就写进自己的 memory/config.json 覆盖。**
 *   这台机器的真实覆盖在 `memorycore/memory/config.json` 里，不在示例里。
 */
export const DEFAULT_SOURCE_ROOTS = ['.'];

/**
 * 自动采集（写通道）的参数（2026-12-01 加，配合插件内的采集编排）。
 *
 * ── 为什么这些值要进 config 而不是写死在插件里 ──
 *
 *   桥接那边这套阈值全写死在 `memory-extract.mjs` 里（MIN_WINDOW_MESSAGES=8 等），
 *   改一次要改代码、要重装插件。搬进插件时主人明确要求"阈值与依据写清楚"，
 *   那就得能调 —— 挪一个数字不需要重新发布。
 *
 * ── 每一个默认值的来历（照抄 collect.js 的 COLLECT_DEFAULTS，那边有完整推导）──
 *
 *   everyTurns=4      4 轮 ≈ 8 条消息 = 桥接的 MIN_WINDOW_MESSAGES；比"每轮一次"省 4 倍调用
 *   minChars=1200     8 条全是"在吗/嗯/好"时不该起调用（付钱抽噪声）
 *   minIntervalMs=2分 连续几个 turn/end 不会各起一次
 *   maxTokens=1200    24 条 × ≤300 字，正常输出 600–1000 token
 *   provider/model='' 空 = 用**这个会话自己那条路由**（见 collect.js 的 resolveModel）
 *
 * ⚠ provider/model 留空的理由：模型是主人的，插件不该替他挑。留空时走
 *   `session.requestHeader().config`（这个会话正在用的那条），换模型不用改配置。
 */
export const DEFAULT_EXTRACT = {
  enabled: true,
  everyTurns: 4,
  minMessages: 8,
  maxMessages: 60,
  minChars: 1200,
  minIntervalMs: 120000,
  maxTokens: 1200,
  maxItems: 24,
  temperature: 0.1,
  timeoutMs: 90000,
  maxBuffer: 200,
  provider: '',
  model: '',
  source: 'plugin:auto-extract',
};

/**
 * 会话级双开关的新会话默认策略（P3，2026-12-02）：
 *   defaultCollect —— 未显式配置的新会话默认是否允许采集（录入数据），默认 true
 *   defaultInject  —— 未显式配置的新会话默认是否允许注入（提取数据），默认 true
 * 设为 false/false 即「默认全关、按需开启」；单会话覆写始终优先于此默认值。
 */
export const DEFAULT_SESSION_FLAGS = {
  defaultCollect: true,
  defaultInject: true,
};

/**
 * 标准化 A+B 检索增强配置（P8，2026-12-04）：
 *   全部缺省关闭（enabled: false），保证零依赖开源版默认行为逐字节不变；
 *   接入本地 llama-server（支持 --lora / --embedding / --reranking）或兼容 API 时按需开启，
 *   任意一路超时/离线自动静默降级回原生 BM25。
 */
export const DEFAULT_EMBEDDING = {
  mode: 'auto',
  model: null,
  dim: 512,
  endpoint: '',
  apiKeyEnv: '',
  timeoutMs: 2500,
  batchSize: 32,
};

export const DEFAULT_ENHANCER = {
  enabled: false,
  expand: {
    enabled: false,
    endpoint: '',
    model: '',
    apiKeyEnv: '',
    timeoutMs: 300,
    maxTerms: 6,
  },
  rerank: {
    enabled: false,
    endpoint: '',
    model: '',
    apiKeyEnv: '',
    timeoutMs: 400,
    topN: 24,
    blendWeight: 0.65,
  },
};

/** 全部默认值，唯一来源 */
export const DEFAULTS = {
  schema: 1,
  dataDir: './memory',
  // 顶层键（不在 retrieve 下）：它判的是"文件在不在"，与检索行为无关，
  // 塞进 retrieve 会让人以为调它会影响排序。
  sourceRoots: [...DEFAULT_SOURCE_ROOTS],
  retrieve: {
    ...DEFAULT_RETRIEVE,
    halfLifeDays: { ...HALF_LIFE_DAYS },
    defaultWeight: DEFAULT_WEIGHT,
    scopeBoost: { ...DEFAULT_SCOPE_BOOST },
    entityBridge: { ...DEFAULT_ENTITY_BRIDGE },
    deepRecall: {
      ...DEFAULT_DEEP_RECALL,
      llmFollowup: { ...DEFAULT_DEEP_RECALL.llmFollowup },
    },
  },
  guard: { ...GUARD_DEFAULTS },
  inject: { ...DEFAULT_QUOTA, tail: DEFAULT_TAIL, budgetTiers: DEFAULT_BUDGET_TIERS.map((t) => ({ ...t })) },
  task: { maxChars: 400, staleHours: 24 },
  opening: { ...DEFAULT_OPENING },
  memory: { ...DEFAULT_MEMORY },
  extract: { ...DEFAULT_EXTRACT },
  sessionFlags: { ...DEFAULT_SESSION_FLAGS },
  snapshot: { ...DEFAULT_SNAPSHOT },
  review: { ...DEFAULT_REVIEW },
  embedding: { ...DEFAULT_EMBEDDING },
  enhancer: {
    enabled: DEFAULT_ENHANCER.enabled,
    expand: { ...DEFAULT_ENHANCER.expand },
    rerank: { ...DEFAULT_ENHANCER.rerank },
  },
  raw: { autoExport: false, exportDir: './raw' },
  lock: { timeoutMs: 5000, staleMs: 60000 },
};

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function clone(v) {
  // 数组也要逐项克隆：`inject.budgetTiers` 是 DEFAULTS 里第一个数组型配置，
  // 而 clone 原来只处理普通对象、数组原样返回（= 共享同一个引用）。
  // 那样 `mergeConfig({}).inject.budgetTiers.push(...)` 会改到 DEFAULTS 本体，
  // C6 那条「改返回值不许污染默认值」的纪律就悄悄破了个口子。
  if (Array.isArray(v)) return v.map(clone);
  return isPlainObject(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v;
}

function walkUnknown(user, base, path) {
  const bad = [];
  for (const [k, v] of Object.entries(user)) {
    const where = path ? `${path}.${k}` : k;
    if (!(k in base)) {
      bad.push(where);
      continue;
    }
    if (isPlainObject(v) && isPlainObject(base[k])) bad.push(...walkUnknown(v, base[k], where));
  }
  return bad;
}

function deepMerge(base, user) {
  const out = clone(base);
  for (const [k, v] of Object.entries(user)) {
    out[k] = isPlainObject(v) && isPlainObject(base[k]) ? deepMerge(base[k], v) : clone(v);
  }
  return out;
}

function sumWeights(w) {
  return Object.values(w ?? {}).reduce((s, x) => s + (Number.isFinite(x) ? x : 0), 0);
}

/**
 * 注入预算分档表的校验。
 *
 * 为什么值得单独一段、并且报错这么严：这张表是**唯一**能把"记忆注入"变成
 * "上下文越紧塞得越多"的地方，而那种错误不会报错、不会崩，只会让账单变贵、
 * 让模型悄悄压缩历史 —— 只能靠配置层拦住。
 *
 * 三条硬要求：
 *   ① atRatio 严格递增 —— 同值两档谁生效取决于排序稳定性，等于不确定行为
 *   ② maxChars 单调不增 —— 越紧的档不许给得更多（抄 token 单位数字时最容易犯）
 *   ③ 第一档 atRatio 必须是 0 —— 否则「不知道占用率」没有兜底档，
 *      默认路径的预算就不再等于 inject.maxChars，加这个功能会静默改变现有行为
 */
function validateBudgetTiers(tiers) {
  const where = 'inject.budgetTiers';
  if (!Array.isArray(tiers) || tiers.length === 0) {
    throw new ConfigError(`${where} 必须是非空数组，形如 [{atRatio:0,maxChars:1000},{atRatio:0.65,maxChars:500}]`);
  }
  let prev = null;
  for (let i = 0; i < tiers.length; i++) {
    const t = tiers[i];
    if (!isPlainObject(t)) throw new ConfigError(`${where}[${i}] 必须是对象`);
    if (!Number.isFinite(t.atRatio) || t.atRatio < 0 || t.atRatio > 1) {
      throw new ConfigError(`${where}[${i}].atRatio 必须在 [0,1]，实际 ${JSON.stringify(t.atRatio)}`);
    }
    if (!Number.isFinite(t.maxChars) || t.maxChars <= 0) {
      throw new ConfigError(`${where}[${i}].maxChars 必须 > 0，实际 ${JSON.stringify(t.maxChars)}`);
    }
    if (i === 0 && t.atRatio !== 0) {
      throw new ConfigError(`${where}[0].atRatio 必须是 0（不知道上下文占用率时要回落到满额档）`);
    }
    if (prev) {
      if (t.atRatio <= prev.atRatio) {
        throw new ConfigError(`${where} 的 atRatio 必须严格递增（第 ${i} 档 ${t.atRatio} ≤ 上一档 ${prev.atRatio}）`);
      }
      if (t.maxChars > prev.maxChars) {
        throw new ConfigError(
          `${where} 的 maxChars 必须单调不增（第 ${i} 档 ${t.maxChars} > 上一档 ${prev.maxChars}）——`
          + '上下文越紧反而塞得越多，等于加速压缩。注意单位是**字**不是 token。',
        );
      }
    }
    prev = t;
  }
}

function validate(cfg) {
  const r = cfg.retrieve;

  for (const mode of ['weightsFull', 'weightsLexical']) {
    const s = sumWeights(r[mode]);
    if (Math.abs(s - 1) > 1e-9) {
      throw new ConfigError(`retrieve.${mode} 权重和必须为 1，实际 ${s}`);
    }
  }
  if (!(r.minScoreLexical < r.strongScore)) {
    throw new ConfigError('retrieve.minScoreLexical 必须小于 strongScore，否则 medium 档永远到不了');
  }
  if (!(r.minScoreFull <= r.minScoreLexical + 1)) {
    throw new ConfigError('retrieve.minScoreFull 与 minScoreLexical 差得太远（>1），多半是单位写错');
  }
  // high 档的覆盖面门限（2026-12-11）：0 或正整数。写错成 1.5 / "2" 会静默改变档位判据，
  // 所以这里直接拒 —— 这类阈值错一个字全库的措辞都跟着变，且在结果里看不出来。
  if (r.highCoverageMin !== undefined) {
    const n = r.highCoverageMin;
    if (!Number.isInteger(n) || n < 0) {
      throw new ConfigError('retrieve.highCoverageMin 必须是 >=0 的整数（0 = 关掉覆盖面门限）');
    }
  }
  if (!(r.bm25K1 > 0) || !(r.bm25B >= 0 && r.bm25B <= 1)) {
    throw new ConfigError('retrieve.bm25K1 必须 > 0，bm25B 必须在 [0,1]');
  }
  if (!['off', 'auto', 'on'].includes(cfg.embedding.mode)) {
    throw new ConfigError(`embedding.mode 只能是 off/auto/on，实际 ${JSON.stringify(cfg.embedding.mode)}`);
  }
  // opening.owner 是这次迁移的**总闸**，写错（'bridg'、'Plugin'、true）必须报错：
  // 它写成非法值时，插件侧会按 'plugin' 兜底、桥接侧读不懂就按自己的默认走 ——
  // 于是两边都以为对方没做，都没做；或者都做了。这种"看配置看不出来"的状态
  // 正是 config.mjs 开头那条纪律（拼错就报错，不许静默忽略）要拦的东西。
  if (!['plugin', 'bridge', 'both'].includes(cfg.opening.owner)) {
    throw new ConfigError(`opening.owner 只能是 plugin/bridge/both，实际 ${JSON.stringify(cfg.opening.owner)}`);
  }
  if (typeof cfg.opening.enabled !== 'boolean') {
    throw new ConfigError(`opening.enabled 必须是布尔（字符串 "false" 会被当成真），实际 ${JSON.stringify(cfg.opening.enabled)}`);
  }
  if (!Number.isInteger(cfg.opening.maxChars) || cfg.opening.maxChars < 1) {
    throw new ConfigError(`opening.maxChars 必须是正整数，实际 ${JSON.stringify(cfg.opening.maxChars)}`);
  }
  if (!Number.isInteger(cfg.opening.keepDays) || cfg.opening.keepDays < 0) {
    throw new ConfigError(`opening.keepDays 必须是非负整数（0 = 每次都清），实际 ${JSON.stringify(cfg.opening.keepDays)}`);
  }
  if (!Number.isInteger(cfg.inject.maxItems) || cfg.inject.maxItems < 1) {
    throw new ConfigError('inject.maxItems 必须是正整数');
  }
  validateBudgetTiers(cfg.inject.budgetTiers);
  if (!(cfg.guard.jaccardThreshold > 0 && cfg.guard.jaccardThreshold <= 1)) {
    throw new ConfigError('guard.jaccardThreshold 必须在 (0,1]');
  }
  // memory.injectOwner 是**双注入闸**，写错必须报错 —— 理由与 opening.owner 同一条：
  // 写成 'bridg' 时，插件侧会按"不认识"处理（要么兜底放行、要么兜底让路），
  // 两种兜底里必有一种是错的，而且都不会报错。宁可启动失败。
  if (!['auto', 'plugin', 'bridge', 'both'].includes(cfg.memory.injectOwner)) {
    throw new ConfigError(`memory.injectOwner 只能是 auto/plugin/bridge/both，实际 ${JSON.stringify(cfg.memory.injectOwner)}`);
  }
  // memory.pinned / pinnedMaxChars（2026-12-01 加）—— 常驻层（永久档）的两道配置闸。
  // 为什么要显式校验类型：`"pinned": "false"` 是字符串，`!== false` 判定会把它当成"开" ——
  // 一个想关掉的人写错了引号，结果每轮照旧注入，而且没有任何报错。
  if (typeof cfg.memory.pinned !== 'boolean') {
    throw new ConfigError(`memory.pinned 必须是布尔（字符串 "false" 会被当成真），实际 ${JSON.stringify(cfg.memory.pinned)}`);
  }
  if (!Number.isInteger(cfg.memory.pinnedMaxChars) || cfg.memory.pinnedMaxChars < 1) {
    throw new ConfigError(`memory.pinnedMaxChars 必须是正整数（单位是字，不是字节），实际 ${JSON.stringify(cfg.memory.pinnedMaxChars)}`);
  }
  // extract（2026-12-01 加）—— 自动采集的参数。
  // 这里**一个键一个键地校验**，不搞"只要是对象就放行"：采集会在后台调模型（花钱），
  // 一个 `"everyTurns": "4"` 之类的字符串会让比较变成 `"4" < 4 === false`，
  // 结果是"永远不触发"，而现象只是"记忆库不再增长"—— 没人会注意到。
  if (typeof cfg.extract.enabled !== 'boolean') {
    throw new ConfigError(`extract.enabled 必须是布尔，实际 ${JSON.stringify(cfg.extract.enabled)}`);
  }
  for (const k of ['everyTurns', 'minMessages', 'maxMessages', 'minChars', 'minIntervalMs', 'maxTokens', 'maxItems', 'timeoutMs', 'maxBuffer']) {
    if (!Number.isInteger(cfg.extract[k]) || cfg.extract[k] < 1) {
      throw new ConfigError(`extract.${k} 必须是正整数，实际 ${JSON.stringify(cfg.extract[k])}`);
    }
  }
  if (!(Number.isFinite(cfg.extract.temperature) && cfg.extract.temperature >= 0 && cfg.extract.temperature <= 2)) {
    throw new ConfigError(`extract.temperature 必须在 [0,2]，实际 ${JSON.stringify(cfg.extract.temperature)}`);
  }
  if (cfg.extract.minMessages > cfg.extract.maxMessages) {
    throw new ConfigError(
      `extract.minMessages(${cfg.extract.minMessages}) 不能大于 maxMessages(${cfg.extract.maxMessages}) ——`
      + '否则 takeWindow 永远返回 null，采集一次都不会发生',
    );
  }
  for (const k of ['provider', 'model', 'source']) {
    if (typeof cfg.extract[k] !== 'string') {
      throw new ConfigError(`extract.${k} 必须是字符串（provider/model 留空 = 用会话自己的路由），实际 ${JSON.stringify(cfg.extract[k])}`);
    }
  }
  for (const [k, v] of Object.entries(cfg.retrieve.halfLifeDays)) {
    if (!(v > 0)) throw new ConfigError(`retrieve.halfLifeDays.${k} 必须 > 0`);
  }
  // scopeBoost：三个键必须齐、且都是 [0,1] 的小数。
  // 上界 1 不是为了别的 —— 权重一旦大过 0.1，它就从"同分裁决"变成"独立信号"，
  // 那时它该叫权重项、进 weightsFull 一起归一，而不是偷偷加在排序上。
  const sb = cfg.retrieve.scopeBoost;
  for (const k of Object.keys(DEFAULT_SCOPE_BOOST)) {
    if (!Number.isFinite(sb?.[k]) || sb[k] < 0 || sb[k] > 1) {
      throw new ConfigError(`retrieve.scopeBoost.${k} 必须是 [0,1] 的数，实际 ${JSON.stringify(sb?.[k])}`);
    }
  }
  if (!(sb.user >= sb.workspace && sb.workspace >= sb.global)) {
    throw new ConfigError('retrieve.scopeBoost 必须满足 user ≥ workspace ≥ global（否则"user 优先"这条承诺是假的）');
  }

  // ── sourceRoots：既要管形状，也要管"空数组" ──
  //
  // 为什么空数组必须报错：空 = 一个根都没试 = **每一条 source 都判成孤儿**。
  // 那不会崩、不会写坏数据，只会让 doctor 永远显示"442 个来源都没了"，
  // 于是所有人学会无视这一项 —— 与"配错了就该启动失败"是同一条纪律（见文件头）。
  //
  // 为什么还要拦空字符串：`['']` 是个合法数组，但 `join(root,'')` 就是库根本身，
  // 看起来在工作、实际混进一个没意义的根，属于同一个坑的变种。
  if (!Array.isArray(cfg.sourceRoots) || cfg.sourceRoots.length === 0) {
    throw new ConfigError(
      'sourceRoots 必须是非空字符串数组（空数组 = 所有 source 都判成孤儿），'
      + `实际 ${JSON.stringify(cfg.sourceRoots)}`,
    );
  }
  for (let i = 0; i < cfg.sourceRoots.length; i++) {
    const r = cfg.sourceRoots[i];
    if (typeof r !== 'string' || !r.trim()) {
      throw new ConfigError(`sourceRoots[${i}] 必须是非空字符串，实际 ${JSON.stringify(r)}`);
    }
  }

  // ── snapshot：保留策略的三个数字 ──
  // 为什么要严到报错：这三个数是**会删文件**的。写成字符串 "30" 之后
  // `ageDays < keepDays` 在 JS 里会隐式转换、看起来能用，但 `keepDays ?? 30`
  // 之类的兜底一旦失效就是"按 0 天保留 = 删光"。宁可启动失败。
  const sn = cfg.snapshot;
  if (typeof sn.enabled !== 'boolean') {
    throw new ConfigError(`snapshot.enabled 必须是布尔（字符串 "false" 会被当成真），实际 ${JSON.stringify(sn.enabled)}`);
  }
  if (!Number.isInteger(sn.keepDays) || sn.keepDays < 1) {
    throw new ConfigError(
      `snapshot.keepDays 必须是 ≥1 的整数（0 会让"按天保留"一条都不留），实际 ${JSON.stringify(sn.keepDays)}`,
    );
  }
  if (!Number.isInteger(sn.keepWeekly) || sn.keepWeekly < 1) {
    throw new ConfigError(
      `snapshot.keepWeekly 必须是 ≥1 的整数（0 会让"每周一份"这条保险消失），实际 ${JSON.stringify(sn.keepWeekly)}`,
    );
  }
  if (!Number.isFinite(sn.minIntervalHours) || sn.minIntervalHours < 0) {
    throw new ConfigError(`snapshot.minIntervalHours 必须是非负数（0 = 每次都打），实际 ${JSON.stringify(sn.minIntervalHours)}`);
  }

  // ── review（整理日报的闸）──
  const rv = cfg.review;
  if (!Number.isFinite(rv.top1Tolerance) || rv.top1Tolerance < 0) {
    throw new ConfigError(`review.top1Tolerance 必须是非负数（单位是百分点），实际 ${JSON.stringify(rv.top1Tolerance)}`);
  }
  if (!Number.isInteger(rv.maxOrphanItems) || rv.maxOrphanItems < 1) {
    throw new ConfigError(`review.maxOrphanItems 必须是正整数，实际 ${JSON.stringify(rv.maxOrphanItems)}`);
  }

  // ── sessionFlags（新会话默认采集/注入策略，必须严格布尔）──
  const sf = cfg.sessionFlags;
  if (typeof sf.defaultCollect !== 'boolean') {
    throw new ConfigError(`sessionFlags.defaultCollect 必须是布尔，实际 ${JSON.stringify(sf.defaultCollect)}`);
  }
  if (typeof sf.defaultInject !== 'boolean') {
    throw new ConfigError(`sessionFlags.defaultInject 必须是布尔，实际 ${JSON.stringify(sf.defaultInject)}`);
  }

  // ── embedding（B 路向量标准化连接校验）──
  const emb = cfg.embedding;
  if (typeof emb.endpoint !== 'string') {
    throw new ConfigError(`embedding.endpoint 必须是字符串，实际 ${JSON.stringify(emb.endpoint)}`);
  }
  if (typeof emb.apiKeyEnv !== 'string') {
    throw new ConfigError(`embedding.apiKeyEnv 必须是字符串，实际 ${JSON.stringify(emb.apiKeyEnv)}`);
  }
  if (!Number.isInteger(emb.timeoutMs) || emb.timeoutMs < 50) {
    throw new ConfigError(`embedding.timeoutMs 必须是 ≥50 的整数，实际 ${JSON.stringify(emb.timeoutMs)}`);
  }
  if (!Number.isInteger(emb.batchSize) || emb.batchSize < 1 || emb.batchSize > 512) {
    throw new ConfigError(`embedding.batchSize 必须是 [1,512] 的整数，实际 ${JSON.stringify(emb.batchSize)}`);
  }

  // ── enhancer（A 路扩词 + 精排标准化配置校验）──
  const enh = cfg.enhancer;
  if (typeof enh.enabled !== 'boolean') {
    throw new ConfigError(`enhancer.enabled 必须是布尔，实际 ${JSON.stringify(enh.enabled)}`);
  }
  const ex = enh.expand;
  if (typeof ex.enabled !== 'boolean') {
    throw new ConfigError(`enhancer.expand.enabled 必须是布尔，实际 ${JSON.stringify(ex.enabled)}`);
  }
  for (const k of ['endpoint', 'model', 'apiKeyEnv']) {
    if (typeof ex[k] !== 'string') {
      throw new ConfigError(`enhancer.expand.${k} 必须是字符串，实际 ${JSON.stringify(ex[k])}`);
    }
  }
  if (!Number.isInteger(ex.timeoutMs) || ex.timeoutMs < 20) {
    throw new ConfigError(`enhancer.expand.timeoutMs 必须是 ≥20 的整数，实际 ${JSON.stringify(ex.timeoutMs)}`);
  }
  if (!Number.isInteger(ex.maxTerms) || ex.maxTerms < 1 || ex.maxTerms > 32) {
    throw new ConfigError(`enhancer.expand.maxTerms 必须是 [1,32] 的整数，实际 ${JSON.stringify(ex.maxTerms)}`);
  }
  const rr = enh.rerank;
  if (typeof rr.enabled !== 'boolean') {
    throw new ConfigError(`enhancer.rerank.enabled 必须是布尔，实际 ${JSON.stringify(rr.enabled)}`);
  }
  for (const k of ['endpoint', 'model', 'apiKeyEnv']) {
    if (typeof rr[k] !== 'string') {
      throw new ConfigError(`enhancer.rerank.${k} 必须是字符串，实际 ${JSON.stringify(rr[k])}`);
    }
  }
  if (!Number.isInteger(rr.timeoutMs) || rr.timeoutMs < 20) {
    throw new ConfigError(`enhancer.rerank.timeoutMs 必须是 ≥20 的整数，实际 ${JSON.stringify(rr.timeoutMs)}`);
  }
  if (!Number.isInteger(rr.topN) || rr.topN < 1 || rr.topN > 200) {
    throw new ConfigError(`enhancer.rerank.topN 必须是 [1,200] 的整数，实际 ${JSON.stringify(rr.topN)}`);
  }
  if (!Number.isFinite(rr.blendWeight) || rr.blendWeight < 0 || rr.blendWeight > 1) {
    throw new ConfigError(`enhancer.rerank.blendWeight 必须在 [0,1]，实际 ${JSON.stringify(rr.blendWeight)}`);
  }
  return cfg;
}

/**
 * 预留键：所属功能还没到里程碑，所以代码里暂时没有读者。
 */
export const RESERVED_KEYS = ['raw.autoExport', 'raw.exportDir'];

/**
 * 合并用户配置到默认值上。未知键直接报错（连路径一起报）。
 * @param {object} user config.json 解析出来的对象
 * @returns {typeof DEFAULTS}
 */
export function mergeConfig(user = {}) {
  if (!isPlainObject(user)) throw new ConfigError('config 顶层必须是对象');
  const bad = walkUnknown(user, DEFAULTS, '');
  if (bad.length) {
    throw new ConfigError(`未知配置键（拼错了就不会生效，所以直接报错）：${bad.join(', ')}`);
  }
  return validate(deepMerge(DEFAULTS, user));
}

/** 从 JSON 文本解析；错误里带上原文片段便于定位 */
export function parseConfig(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new ConfigError(`config.json 不是合法 JSON：${e.message}`);
  }
  return mergeConfig(parsed);
}

/** 把生效值写回去（`mem doctor --config` 和 config.example.json 的生成都走它） */
export function serializeConfig(cfg) {
  return `${JSON.stringify(cfg, null, 2)}\n`;
}

/** BM25 参数从 config 取，供索引层调用 */
export function bm25Options(cfg) {
  const r = cfg?.retrieve ?? DEFAULTS.retrieve;
  return {
    k1: r.bm25K1 ?? BM25_DEFAULTS.k1,
    b: r.bm25B ?? BM25_DEFAULTS.b,
    tagTfWeight: r.tagTfWeight ?? BM25_DEFAULTS.tagTfWeight,
  };
}
