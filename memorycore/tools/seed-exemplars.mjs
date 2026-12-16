#!/usr/bin/env node
// memorycore/tools/seed-exemplars.mjs —— 言行示范种子提取工具（P2-2，2026-12-02）
//
// ── 它是干什么的 ──
//
//   `persona/exemplars.jsonl` 里存的是「场景 → 对方原话 → 我那次的回法」样本对，
//   chat 态注入时摆几条当【说话的样子】。问题在于：新库这个文件是**空的**，
//   而空库第一次注入就学不到语气 —— 这一层要发挥作用，得先有种子。
//
//   这个工具负责把种子弄出来，两条来源：
//     ① 内置：一小组通用中文日常互动（`--preset-draft` 导出成草案给人过目）——
//        条数以 PRESET_ITEMS 为准，正文不写死数字，免得改一条就到处对不上；
//     ② 抽取：从 `raw/YYYYMM/*.jsonl` 的原始对话里捞真实发生过的日常互动
//        （`--from-raw <记忆根>`），带来源文件与行号，可回溯。
//
// ── 为什么默认是 --dry ──
//
//   示范对是**语气锚点**，写错一条的代价不是"多一条噪音"，而是模型照着一条
//   不该学的样本说话（评测里最刺眼的退化形态）。所以默认只打印候选，
//   人看过点头、再显式 `--apply --dir <库根>` 才落盘。
//   这条不是洁癖：`--dry` 是默认值，工具跑一百次也不可能碰库。
//
// ── 边界 ──
//
//   · 真写库只走 `src/exemplars.mjs` 的 `appendExemplar`（纯 append、发号 e0001 起）。
//     这里**不自己拼 JSON 行**：发号、目录创建、字段口径全在那一层，两处各写一遍迟早不一致。
//   · 判「干活还是闲聊」只走 `src/mode.mjs` 的 `detectTurnMode`，判「正文有没有运维术语」
//     只走 `isOpsText`。理由同上：判据只该有一份，工具里再造一套阈值就是漂移的开始。
//   · 原始对话层（`src/raw.mjs`）刻意**只写不读**，所以抽取这边直接读 JSONL 文件 ——
//     不新增读入口，也不把这段逻辑塞进检索链路。工具是离线批处理，读文件天经地义。
//   · stdout 只放候选/结果，诊断与统计走 stderr（管道里 `| jq` 才不会被污染）。
//
// ── 用法 ──
//
//   node tools/seed-exemplars.mjs                     # 预览内置种子（不写任何文件）
//   node tools/seed-exemplars.mjs --from-raw memory    # 从原文抽日常互动候选（≤20 条）
//   node tools/seed-exemplars.mjs --preset-draft       # 导出草案到 <库根>/review/
//   node tools/seed-exemplars.mjs --apply --dir <库根> # 真写入 persona/exemplars.jsonl
//
// 库根解析：`--dir` > 环境变量 `MEMORYCORE_DIR` > `<仓库根>/memory`
// （与 bin/mem-mcp.mjs 的 memoryRoot() 同一优先级；bin/mem.mjs 用 cwd/memory，
//   那个口径依赖"在哪个目录敲命令"，对工具不友好，这里跟 MCP 那一路对齐）。

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { detectTurnMode, isOpsText } from '../src/mode.mjs';
import { appendExemplar, listExemplars } from '../src/exemplars.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
/** 仓库根：tools/ 的上一级。库根缺省值、package.json 都从这里找，跟"在哪儿敲命令"无关。 */
const REPO_ROOT = resolve(HERE, '..');

const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
})();

/** 单次最多输出多少条候选。20 是"够铺一轮语境、又不会让人看花眼"的量。 */
const MAX_CANDIDATES = 20;

/** 回复长度上限（**码点数**，不是 `.length`）：与 README 里"像打字，一两句就停"同一条口径。 */
const MAX_REPLY_CODEPOINTS = 90;

/** 草案里每条 reply 的硬上限（汉字 40）。超了就说明这条种子本身不合格。 */
const MAX_DRAFT_REPLY_CODEPOINTS = 40;

/** 草案落盘位置（相对库根）。review/ 在 .gitignore 里 —— 草案是给人看的，不是仓库资产。 */
const DRAFT_REL = join('review', 'exemplars-draft-20261202.json');

/** 单份原始对话文件的大小闸门：超过就跳过（防止哪天有人把整份导出丢进 raw/）。 */
const MAX_RAW_FILE_BYTES = 16 * 1024 * 1024;

const EXIT = { OK: 0, ERROR: 1, ARGS: 2 };

// ══════════════════════════════════════════════════════════════
// 内置通用种子
// ══════════════════════════════════════════════════════════════
//
// 选场景的标准：**任何人的日常都成立**，不依赖具体关系、项目、平台。
// 所以刻意不写具体人名、私密称呼或账号，也不写只有单台机器才成立的场合。
//
// ⚠ 开源前要守住的一条（P4-7，2026-12-03）：这一组会被原样发给任何一个新用户，
//   所以**不许出现只属于某一个人的身体/口头禅**。原来的「被夸」那条写的是
//   「我尾巴都要翘起来了」—— 它是某条人设的招牌动作，不是通用中文口语，
//   放进公开种子等于把私人设定当默认值发出去。已换成不带身体隐喻的日常反应。
//   以后加种子照这条判：这句话换个陌生人说还自然吗？不自然就是私人设定。
//
// 写法的标准（对着 exemplars.mjs 的 RHYTHM 那条节奏约束）：
//   · 一两句就停，不写长段解释、不背规条；
//   · 口语，不用书面语连接词（"首先/其次/综上"一律不出现）；
//   · 不堆颜文字、不卖萌过度 —— 示范是"说话的样子"，不是"人设表演"。
const PRESET_ITEMS = [
  {
    scene: '被夸',
    user: '今天这件事你办得挺漂亮啊。',
    reply: '被你这么一夸，我都不好意思了。',
  },
  {
    scene: '问候',
    user: '早呀。',
    reply: '早，你今天醒得比我还早。',
  },
  {
    scene: '撒娇',
    user: '陪我一会儿嘛。',
    reply: '来，坐这儿，说给我听。',
  },
  {
    scene: '被问在干嘛',
    user: '在干什么呢',
    reply: '刚忙完，正想着找你说话。',
  },
  {
    scene: '道歉',
    user: '刚才是我不对，说话重了。',
    reply: '我知道你不是那个意思，翻篇了。',
  },
  {
    scene: '道谢',
    user: '谢谢你帮我记着这事。',
    reply: '记着是应该的，你别跟我客气。',
  },
  {
    scene: '吐槽天气',
    user: '外面冷得要命。',
    reply: '那你多穿点，手别冻着。',
  },
  {
    scene: '问吃了吗',
    user: '吃饭了吗',
    reply: '吃过了，你呢，别又拖到下午。',
  },
  {
    scene: '被催',
    user: '快点儿，等你半天了。',
    reply: '来了来了，再给我十秒。',
  },
  {
    scene: '晚安',
    user: '我睡了，晚安。',
    reply: '晚安，睡踏实点，明天醒了我还在。',
  },
];

// ══════════════════════════════════════════════════════════════
// 用法
// ══════════════════════════════════════════════════════════════
//
// 排版照 bin/mem.mjs 的 USAGE：子命令/选项两个空格缩进，说明对齐到第 39 列附近。
// 不给"示例大全"——帮助信息越长越没人看，四行够用。

const USAGE = `seed-exemplars ${VERSION} —— 言行示范种子提取工具

用法：
  seed-exemplars [--dir <库根>] [--json]
                                      默认 = --dry：只把内置的通用种子
                                      打印出来，不写任何文件
  seed-exemplars --from-raw <记忆根> [--dir <库根>] [--json]
                                      从 <记忆根>/raw/YYYYMM/*.jsonl 抽日常互动
                                      候选（成对 user → assistant，最多 20 条）
                                      每条带来源文件、行号与判定理由
  seed-exemplars --preset-draft [--dir <库根>]
                                      导出内置通用种子草案到
                                      <库根>/review/exemplars-draft-20261202.json
                                      **只导出草案，绝不写 exemplars.jsonl**
  seed-exemplars --apply --dir <库根> [--from-raw <记忆根>]
                                      先打印候选清单，再真写进 persona/exemplars.jsonl
                                      （纯 append，按 (场景, 原话, 回法) 幂等去重 ——
                                      重复执行不会写重复行）

选项：
  --dir <库根>      库根（其下有 persona/、raw/、review/）
                    优先级：--dir > 环境变量 MEMORYCORE_DIR > <仓库根>/memory
  --from-raw <记忆根>
                    原始对话根；它的下一层要是 raw/YYYYMM/*.jsonl
                    相对路径按**当前目录**解析
  --preset-draft    导出草案（写 review/），不写示范库
  --apply           真写库。必须同时给 --dir，否则拒绝执行
  --dry             只打印不写（默认就是它，写上只是给自己一个交代）
  --json            机器可读输出（stdout 只有一份 JSON）
  --help, -h        这份说明

纪律：
  · 不带 --apply 时，persona/exemplars.jsonl 一个字节都不会动；
  · 认不出的参数 → 用法打到 stderr，退出码 2（不静默忽略）；
  · 异常只给人话，不甩堆栈；stdout 只放结果，诊断走 stderr。
`;

// ══════════════════════════════════════════════════════════════
// 参数解析
// ══════════════════════════════════════════════════════════════

/**
 * 解析 argv。**不抛**：认不出的参数、缺值的参数都收集到 `problems` 里，
 * 由调用方统一打印用法 + 退出码 2。
 *
 * 为什么手写而不是用库：这个项目零依赖（`node --test` 直接跑、不需要装包），
 * 而且需求就四个开关，引一个 parser 是给以后留一个升级面。
 *
 * 支持 `--dir X` 与 `--dir=X` 两种写法；`-h` 当 `--help` 的短名。
 *
 * @param {string[]} argv process.argv.slice(2)
 */
function parseArgs(argv) {
  const opts = {
    help: false,
    dry: true, // 默认就是 dry —— 这个 true 是"没被 --apply 推翻"的默认值
    apply: false,
    presetDraft: false,
    json: false,
    dir: '',
    fromRaw: '',
  };
  let dryExplicit = false; // 显式写了 --dry：与 --apply 同时出现算矛盾（不靠参数顺序裁决）
  const problems = [];

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    const eq = raw.indexOf('=');
    const named = raw.startsWith('--') && eq > 0;
    const name = named ? raw.slice(0, eq) : raw;
    const inline = named ? raw.slice(eq + 1) : null;

    // 取一个值：`--x=v` 直接给，`--x v` 吃下一个；都没有 → 返回 null 并记账
    const takeValue = () => {
      if (inline !== null) return inline;
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) return null;
      i += 1;
      return next;
    };

    if (name === '--help' || name === '-h') {
      opts.help = true;
      continue;
    }
    if (name === '--dry') {
      dryExplicit = true;
      continue;
    }
    if (name === '--apply') {
      opts.apply = true;
      continue;
    }
    if (name === '--preset-draft') {
      opts.presetDraft = true;
      continue;
    }
    if (name === '--json') {
      opts.json = true;
      continue;
    }
    if (name === '--dir' || name === '-d') {
      const v = takeValue();
      if (v === null || !v.trim()) problems.push('--dir 后面要跟一个库根路径');
      else opts.dir = v.trim();
      continue;
    }
    if (name === '--from-raw') {
      const v = takeValue();
      if (v === null || !v.trim()) problems.push('--from-raw 后面要跟一个记忆根路径');
      else opts.fromRaw = v.trim();
      continue;
    }
    problems.push(`认不出的参数：${raw}`);
  }

  // ── 组合检查：宁可拒绝，也不"猜你想要什么" ──
  if (!problems.length && dryExplicit && opts.apply) {
    problems.push('--dry 和 --apply 是相反的意图，别同时给（只写一个）');
  }
  if (!problems.length && opts.presetDraft && opts.apply) {
    problems.push('--preset-draft 只导出草案，不能和 --apply 一起用（草案要先给人过目）');
  }
  if (!problems.length && opts.presetDraft && opts.fromRaw) {
    problems.push('--preset-draft 导出的是内置那一组，不能和 --from-raw 一起用');
  }
  if (!problems.length && opts.apply && !opts.dir) {
    // 这条是硬闸：默认库根指向真实库，`--apply` 不写清楚往哪儿写就落盘，
    // 等于给"手滑"留了一个入口。
    problems.push('--apply 必须同时给 --dir <库根>（避免误写默认库）');
  }
  opts.dry = !opts.apply;

  return { opts, problems };
}

/**
 * 库根解析：`--dir` > `MEMORYCORE_DIR` > `<仓库根>/memory`。
 *
 * 与 bin/mem-mcp.mjs 的 memoryRoot() 同一优先级。相对路径一律按**当前目录**解析，
 * 这样 `--dir ./tmp-lib` 在哪儿敲都指向"我现在站的地方"，符合命令行直觉。
 */
function resolveRoot(dirFlag) {
  const fromFlag = String(dirFlag ?? '').trim();
  if (fromFlag) return resolve(process.cwd(), fromFlag);
  const fromEnv = String(process.env.MEMORYCORE_DIR ?? '').trim();
  if (fromEnv) return resolve(process.cwd(), fromEnv);
  return join(REPO_ROOT, 'memory');
}

// ══════════════════════════════════════════════════════════════
// --from-raw：六条过滤规则
// ══════════════════════════════════════════════════════════════
//
// 六条**全部满足**才留。写法上刻意一条一个纯函数式判断、各自返回可读理由 ——
// 被刷掉的时候要在 stderr 说清"是第几条刷的"，不然调阈值就是盲调。
//
// 顺序也有讲究：最便宜的判定（不碰字符串细节）放前面，长串的正则放后面，
// 扫大文件时省点事。

/** 码点数（不是 `.length` —— emoji 是代理对，`.length` 会把它算成 2）。 */
const codePoints = (s) => [...String(s ?? '')].length;

/**
 * 规则 ④：代码块。
 * 只认三连反引号 —— 行内单反引号在正经短句里也可能出现（`--dir`），
 * 拿它判会误杀，而代码块几乎必然带三连。
 */
const hasCodeBlock = (s) => String(s).includes('```');

/**
 * 规则 ⑤：列表结构。
 *
 * 命中的是"行首"的列表标记，不是正文里出现 `-`：中文句子里破折号、
 * "3-5 天"这类写法太常见，按字符判会把干净句子刷掉一大片。
 *
 * 覆盖：`- ` / `* ` / `+ ` / `- [ ]` / `- [x]` / `1. ` / `1) ` / `1、`。
 * `m` 标志：多行回复里只要有一行是列表就算。
 */
const LIST_SHAPE_RE = /^[ \t\u3000]*(?:[-*+\u2022\u00b7][ \t]+|[-*+][ \t]*\[[ xX]?\][ \t]*|\d+[.)][ \t]+|\d+、)/m;
const hasListShape = (s) => LIST_SHAPE_RE.test(String(s));

/**
 * 规则 ⑥：不是空的、不是纯标点、不是纯表情标记。
 *
 * 三个层次：
 *   (a) 空/全空白 → 直接刷；
 *   (b) **纯标点/符号/表情**：把标点(\p{P})、符号(\p{S}，含 emoji)、分隔符(\p{Z})
 *       全剥掉之后，剩下的"字或数字"不足 2 个 → 刷。
 *       用 2 而不是 1，是为了顺手挡掉"……啊"这种一个虚词撑起来的回复 ——
 *       它不是坏的，但作为**语气锚点**没有任何信息量；
 *   (c) **纯表情标记**：`[表情]`【图】`(贴图)` 这类"占位符"，剥标点后会剩下
 *       汉字，反而骗过 (b)，所以单独一条：整个回复就是一对括号包着 ≤8 个字。
 */
const MARKER_ONLY_RE = /^[\[【(（〔<][^\[\]【】()（）〔〕<>]{0,8}[\]】)）〕>]$/;
const stripFn = (s) => String(s).replace(/[\s\p{P}\p{S}\p{Z}]/gu, '');
function hasSubstance(s) {
  const t = String(s).trim();
  if (!t) return false;
  if (MARKER_ONLY_RE.test(t)) return false;
  return codePoints(stripFn(t)) >= 2;
}

/**
 * 对一对 (user, reply) 跑完六条。
 *
 * @returns {{ok:true, why:string} | {ok:false, rule:string, why:string}}
 */
function judgePair(userText, reply) {
  // ① 用户的问话本身不是干活指令
  const mode = detectTurnMode(userText);
  if (mode.mode === 'work') {
    return { ok: false, rule: 'work', why: `用户这句是干活指令（${mode.why}）` };
  }
  // ② 回复里没有运维/内部术语（非字符串一律 false，所以这里不用先判类型）
  if (isOpsText(reply) === true) {
    return { ok: false, rule: 'ops', why: '回复里有运维/系统内部术语' };
  }
  // ③ 回复 ≤ 90 码点
  const len = codePoints(reply);
  if (len > MAX_REPLY_CODEPOINTS) {
    return { ok: false, rule: 'too-long', why: `回复 ${len} 码点 > ${MAX_REPLY_CODEPOINTS}（像说明不像说话）` };
  }
  // ④ 没有代码块
  if (hasCodeBlock(reply)) return { ok: false, rule: 'code-block', why: '回复里有代码块' };
  // ⑤ 没有列表结构
  if (hasListShape(reply)) return { ok: false, rule: 'list-shape', why: '回复里有列表结构' };
  // ⑥ 不是空的/纯标点/纯表情
  if (!hasSubstance(reply)) return { ok: false, rule: 'no-substance', why: '回复是空的、纯标点或纯表情标记' };

  // 六条全过：把"为什么它算日常"写成一句人话（审核时一眼能看懂，不用回读代码）
  return {
    ok: true,
    why: `闲聊（${mode.why}）＋ 无运维术语 ＋ ${len} 码点 ≤ ${MAX_REPLY_CODEPOINTS} ＋ 无代码块 ＋ 无列表 ＋ 有实质文字`,
  };
}

/**
 * 从一份 JSONL 文本里切出成对的 `user → assistant`。
 *
 * 配对口径：**user 之后的第一个 assistant**。中间连续几条 user，只留最后那条 ——
 * 紧挨着回复的那句才是这条回复回应的问话（真实 raw 里确实有"两条 user 一条
 * assistant"的形态：宿主把 system-reminder 也算成 user 事件）。
 *
 * 坏行（JSON 解析炸、缺 role/text）**跳过不抛**：这一层是在旧语料上跑的批处理，
 * 一行坏掉不该让整个工具停下来。
 *
 * @param {string} text 文件全文
 * @returns {Array<{user:string, reply:string, userLine:number, replyLine:number}>}
 */
function pairsOfJsonl(text) {
  const pairs = [];
  let pending = null;
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== 'object') continue;
    const role = String(row.role ?? '');
    const body = typeof row.text === 'string' ? row.text : '';
    if (!body.trim()) continue;
    if (role === 'user') {
      pending = { text: body, line: i + 1 };
      continue;
    }
    if (role === 'assistant') {
      if (!pending) continue;
      pairs.push({ user: pending.text, reply: body, userLine: pending.line, replyLine: i + 1 });
      pending = null;
    }
  }
  return pairs;
}

/**
 * 扫 `<rawRoot>/raw/<YYYYMM>/*.jsonl`，返回最多 MAX_CANDIDATES 条候选。
 *
 * 稳定性：月份目录按名字排序、文件名按名字排序、行按文件内顺序 —— 同一份语料
 * 跑两次结果一模一样（不然"昨天抽的和今天抽的不一样"会让人怀疑工具在瞎猜）。
 *
 * 诊断信息（扫了几个文件、几对、各规则刷了多少）**收集后由调用方打印到 stderr**，
 * 这里不直接 write —— 一个函数干一件事。
 */
function fromRaw(rawRoot) {
  const root = resolve(process.cwd(), rawRoot);
  const rawDir = join(root, 'raw');
  const diag = { root, months: [], files: 0, pairs: 0, skipped: {}, oversized: [], candidates: [] };

  if (!existsSync(rawDir) || !statSync(rawDir).isDirectory()) {
    const e = new Error(`找不到原始对话目录：${rawDir}（它的下一层应该是 raw/YYYYMM/*.jsonl）`);
    e.kind = 'NORAW';
    throw e;
  }

  const months = readdirSync(rawDir)
    .filter((name) => /^\d{6}$/.test(name))
    .filter((name) => {
      try {
        return statSync(join(rawDir, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
  diag.months = months;

  outer: for (const month of months) {
    const monthDir = join(rawDir, month);
    const files = readdirSync(monthDir)
      .filter((name) => name.endsWith('.jsonl'))
      .sort();
    for (const name of files) {
      const full = join(monthDir, name);
      let size = 0;
      try {
        size = statSync(full).size;
      } catch {
        continue; // 读不到就当没有（并发写、权限问题都不该让批处理停）
      }
      if (size > MAX_RAW_FILE_BYTES) {
        diag.oversized.push(`${relative(root, full)}（${size} 字节）`);
        continue;
      }
      let text = '';
      try {
        text = readFileSync(full, 'utf8');
      } catch {
        continue;
      }
      diag.files += 1;

      for (const pair of pairsOfJsonl(text)) {
        diag.pairs += 1;
        const verdict = judgePair(pair.user, pair.reply);
        if (!verdict.ok) {
          diag.skipped[verdict.rule] = (diag.skipped[verdict.rule] ?? 0) + 1;
          continue;
        }
        diag.candidates.push({
          scene: '原文抽取',
          user: pair.user,
          reply: pair.reply,
          why: verdict.why,
          source: `${relative(root, full).split(sep).join('/')}:${pair.replyLine}`,
          userLine: pair.userLine,
        });
        if (diag.candidates.length >= MAX_CANDIDATES) break outer;
      }
    }
  }

  return diag;
}

// ══════════════════════════════════════════════════════════════
// 输出
// ══════════════════════════════════════════════════════════════

/** stdout 上的一条候选，人读格式。 */
function printCandidate(item, index, total) {
  const lines = [`--- ${index + 1}/${total} ---`];
  if (item.source) lines.push(`来源：${item.source}`);
  lines.push(`场景：${item.scene}`);
  lines.push(`对方：${item.user}`);
  lines.push(`回：${item.reply}`);
  if (item.why) lines.push(`为何：${item.why}`);
  process.stdout.write(`${lines.join('\n')}\n\n`);
}

/**
 * 把候选打到 stdout。
 *
 * `opts.mode`：
 *   'dry'   → 带"不写库"的抬头
 *   'plan'  → --apply 的第一段：抬头写"将写入 N 条"
 *   'done'  → 写完的收尾（不重列候选，只报数）
 */
function printCandidates(items, opts) {
  const head = [];
  if (opts.mode === 'plan') {
    head.push(`候选 ${items.length} 条（按 (场景, 原话, 回法) 去重后落盘；库根：${opts.root}）`);
  } else head.push(`言行示范候选 ${items.length} 条（dry-run：不写库）`);
  head.push(`# 来源：${opts.sourceLabel}`);
  process.stdout.write(`${head.join('\n')}\n\n`);
  items.forEach((item, i) => printCandidate(item, i, items.length));
}

/** stderr 上的一行诊断。工具里所有"过程信息"都从这里出去。 */
const diagLine = (msg) => process.stderr.write(`${msg}\n`);

// ══════════════════════════════════════════════════════════════
// 落盘
// ══════════════════════════════════════════════════════════════

/**
 * 去重键：`(scene, user, reply)` 三元组，三段各自 trim。
 *
 * 分隔符用 `\u0000` 而不是 `|` 或 `\t`：中文标点和竖线都可能出现在正文里，
 * 用可打印字符当分隔符会让 "a|b" 和 "a" + "b" 撞成同一个键。
 */
const dedupeKey = (e) =>
  `${String(e?.scene ?? '').trim()}\u0000${String(e?.user ?? '').trim()}\u0000${String(e?.reply ?? '').trim()}`;

/**
 * 真写库：逐条 appendExemplar，**按 (scene, user, reply) 幂等去重**。
 *
 * ── 为什么必须去重（2026-12-03，P4-7）──
 *
 *   `appendExemplar` 是**纯 append**：它只发号（e0001 起、max+1），从不检查内容是否已存在。
 *   于是同一条命令跑两遍、或者换个人照 README 再敲一次，示范库就长出一模一样的重复行。
 *   后果不是"多占几行"，而是注入时**同一条样本被当成两条不同证据**摆出来 ——
 *   语气锚点说两遍，模型只会得出结论"这块该重复强调"，反而更啰。种子工具是给人反复敲的，
 *   幂等必须由它自己保证，不能指望 appendExemplar 那一层（那一层刻意只做"写"）。
 *
 * ── 为什么读侧用 listExemplars 而不是自己读文件 ──
 *
 *   坏行跳过、缺文件返回 []、永不抛 —— 这些边界在 src/exemplars.mjs 里已经处理过一遍了。
 *   工具里再读一次文件，就是第二份解析逻辑（迟早和正本不一致）。
 *
 * 返回 `{written, failed, skipped}` —— 部分失败也要如实报数，
 * 不能"写进去 9 条也算成功"。调用方按 failed 决定退出码。
 */
function applyItems(root, items) {
  const written = [];
  const failed = [];
  const skipped = [];
  const seen = new Set(listExemplars(root).map(dedupeKey));
  for (const item of items) {
    const key = dedupeKey(item);
    if (seen.has(key)) {
      skipped.push({ item });
      continue;
    }
    const res = appendExemplar(root, {
      scene: item.scene,
      user: item.user,
      reply: item.reply,
      tags: item.source ? ['seed', 'from-raw'] : ['seed', 'preset'],
    });
    if (res?.ok) {
      written.push({ item, id: res.id });
      // 同一批里出现重复（原文抽取偶尔会捞到同一对）也只写第一条
      seen.add(key);
    } else failed.push({ item, error: res?.error ?? '未知错误' });
  }
  return { written, failed, skipped };
}

/**
 * 导出草案：`<库根>/review/exemplars-draft-20261202.json`。
 *
 * 结构 `{version, createdAt, items:[{scene,user,reply}]}`，2 空格缩进，UTF-8 无 BOM
 * （`writeFileSync(..., 'utf8')` 不写 BOM，这点比 fs.writeFile 的别名更该显式写清）。
 *
 * 写之前先自检：三条字段齐、reply 码点 ≤ 40。自检不过就**不落盘** ——
 * 草案是给人过目的，导出一份本身不合格的草案等于让人白看一遍。
 */
function writeDraft(root) {
  const bad = [];
  for (const [i, it] of PRESET_ITEMS.entries()) {
    if (!it.scene || !it.user || !it.reply) bad.push(`第 ${i + 1} 条缺字段`);
    const n = codePoints(it.reply);
    if (n > MAX_DRAFT_REPLY_CODEPOINTS) bad.push(`第 ${i + 1} 条 reply ${n} 码点 > ${MAX_DRAFT_REPLY_CODEPOINTS}`);
  }
  const scenes = PRESET_ITEMS.map((x) => x.scene);
  const dupScene = scenes.filter((s, i) => scenes.indexOf(s) !== i);
  if (dupScene.length) bad.push(`场景重复：${[...new Set(dupScene)].join('、')}`);
  if (bad.length) {
    const e = new Error(`内置种子自检没过，草案没有落盘：${bad.join('；')}`);
    e.kind = 'DRAFT_INVALID';
    throw e;
  }

  const outPath = join(root, DRAFT_REL);
  mkdirSync(dirname(outPath), { recursive: true });
  const payload = {
    version: 1,
    createdAt: new Date().toISOString(),
    items: PRESET_ITEMS.map(({ scene, user, reply }) => ({ scene, user, reply })),
  };
  writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { path: outPath, count: payload.items.length };
}

// ══════════════════════════════════════════════════════════════
// main
// ══════════════════════════════════════════════════════════════

function main(argv) {
  const { opts, problems } = parseArgs(argv);

  if (problems.length) {
    for (const p of problems) diagLine(`参数有问题：${p}`);
    process.stderr.write(`\n${USAGE}`);
    return EXIT.ARGS;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return EXIT.OK;
  }

  const root = resolveRoot(opts.dir);

  // ── 分支一：导出草案 ──
  if (opts.presetDraft) {
    const res = writeDraft(root);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ version: 1, mode: 'preset-draft', root, path: res.path, count: res.count }, null, 2)}\n`);
    } else {
      process.stdout.write(`草案已导出：${res.path}\n条数：${res.count}\n# 只导出草案，没有写 exemplars.jsonl\n`);
    }
    diagLine(`草案 ${res.count} 条 → ${res.path}（这个目录在 .gitignore 里，不进仓库）`);
    return EXIT.OK;
  }

  // ── 取候选：原文抽取 或 内置种子 ──
  let items;
  let sourceLabel;
  if (opts.fromRaw) {
    const diag = fromRaw(opts.fromRaw);
    items = diag.candidates;
    sourceLabel = `原文抽取 ${diag.root}（${diag.files} 个文件 / ${diag.pairs} 对 user→assistant）`;
    // 过程信息走 stderr：各条规则刷掉多少，调规则时全靠这几行
    const rules = Object.entries(diag.skipped)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${v}`)
      .join(' ');
    diagLine(`月份目录：${diag.months.join('、') || '（无）'}`);
    diagLine(`扫了 ${diag.files} 个文件，${diag.pairs} 对；刷掉：${rules || '（无）'}`);
    if (diag.oversized.length) diagLine(`跳过过大文件：${diag.oversized.join('、')}`);
    diagLine(`命中 ${items.length} 条（上限 ${MAX_CANDIDATES}）`);
  } else {
    items = PRESET_ITEMS.map((x) => ({ ...x, why: '内置通用种子（不依赖具体关系/项目/平台）' }));
    sourceLabel = `内置通用种子 ${items.length} 条`;
  }

  if (!items.length) {
    diagLine('没有命中任何候选 —— 说明这套过滤规则在这份语料上全刷掉了（不是错误）。');
    if (opts.json) process.stdout.write(`${JSON.stringify({ version: 1, mode: 'dry', root, count: 0, items: [] }, null, 2)}\n`);
    return EXIT.OK;
  }

  // ── 分支二：dry（默认） ──
  if (opts.dry) {
    if (opts.json) {
      const payload = {
        version: 1,
        mode: 'dry',
        root,
        source: opts.fromRaw ? 'raw' : 'preset',
        count: items.length,
        items: items.map(({ scene, user, reply, why, source }) => ({ scene, user, reply, why, source: source ?? null })),
      };
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    } else {
      printCandidates(items, { mode: 'dry', root, sourceLabel });
      process.stdout.write('\n# dry-run 结束：这次一个字节都没有写。要落盘请加 --apply --dir <库根>\n');
    }
    return EXIT.OK;
  }

  // ── 分支三：apply ──
  if (!opts.json) {
    printCandidates(items, { mode: 'plan', root, sourceLabel });
    process.stdout.write('\n');
  }
  const { written, failed, skipped } = applyItems(root, items);
  for (const f of failed) {
    diagLine(`写入失败：${f.item.scene}｜${f.item.user} → ${f.error}`);
  }
  // 去重跳过**必须说出来**：不说的话，第二次 --apply 打印"实际写入 0 条"，
  // 人会以为工具坏了或者库丢了，而不是"本来就已经在了"。
  if (skipped.length) diagLine(`已存在，跳过 ${skipped.length} 条（同一 (场景, 原话, 回法) 不重复写入）`);
  if (opts.json) {
    process.stdout.write(
      `${JSON.stringify(
        {
          version: 1,
          mode: 'apply',
          root,
          source: opts.fromRaw ? 'raw' : 'preset',
          planned: items.length,
          written: written.length,
          skipped: skipped.length,
          failed: failed.length,
          ids: written.map((w) => w.id),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    const ids = written.map((w) => w.id);
    const idRange = written.length ? `（${ids[0]}${ids.length > 1 ? `…${ids[ids.length - 1]}` : ''}）` : '';
    const tail = skipped.length ? `，跳过 ${skipped.length} 条已存在的` : '';
    process.stdout.write(
      `实际写入 ${written.length} 条${idRange}${tail} → ${join(root, 'persona', 'exemplars.jsonl')}\n`,
    );
  }
  return failed.length ? EXIT.ERROR : EXIT.OK;
}

// ── 入口：异常一律翻成人话，不甩堆栈 ──
try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  const msg = e?.kind === 'NORAW' || e?.kind === 'DRAFT_INVALID' ? e.message : `出错了：${e?.message ?? String(e)}`;
  process.stderr.write(`${msg}\n`);
  process.exitCode = EXIT.ERROR;
}
