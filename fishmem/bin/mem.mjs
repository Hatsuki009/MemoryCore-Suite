#!/usr/bin/env node
// memorycore/bin/mem.mjs —— CLI 入口
// 规格：记忆核设计 附录 C §7（子命令与退出码）、§8（id 发号）、§9（锁）
//
// M1b 第 5 步已收尾：init / write / config / search / inject / read-task / task set / stat / doctor 全部接线。
// 还差 reindex / archive / eval（M1c）。
// 其余子命令在这里是显式的「未实现」+ 退出码 1，不是静默成功 ——
// 一个会静默成功的空实现比没有实现危险得多。

import { readFileSync, readdirSync, mkdirSync, existsSync, copyFileSync, statSync, writeFileSync, appendFileSync, renameSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULTS,
  ConfigError,
  RESERVED_KEYS,
  bm25Options,
  mergeConfig,
  parseConfig,
  serializeConfig,
} from '../src/config.mjs';
import { StoreError, appendLine, loadLibrary, scopeOf, writeNode } from '../src/store.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { describeThreat, sanitizeForInject, scanThreat } from '../src/threats.mjs';
import { decidePending, listPending, readReviewLog, submitCandidate } from '../src/review.mjs';
import { applyQuota, budgetForContext, dedupeItems, renderBlock, trimByChars } from '../src/inject.mjs';
import { DEFAULT_HOT_MAX_CHARS, HOT_REL, coldDir, coldMonths, demote, listCold, readHot } from '../src/layers.mjs';
import { OPENED_REL, OPENING_MARK, openingBlock, openingStatus, resetOpened } from '../src/opening.mjs';
import { localIso, localMonth } from '../src/time.mjs';
import { explainRecall, formatExplain } from '../src/explain.mjs';
import { formatTraceReplay, getTraceById, listTraces } from '../src/trace.mjs';
import { formatSummary, markInjected, summarizeUsegate } from '../src/usegate.mjs';
import { buildIndex, verifyIndex } from '../src/index.mjs';
import { loadIndex, lexiconPathOf, snapshotOf, writeSnapshot } from '../src/lexicon.mjs';
import { formatReport, runEval } from '../src/eval.mjs';
// 言行示范锚点（P1-3）与成本/有用率账本（P1-4）。
// 两个都是「旁路观测/语料」，没有自己的阈值判断：检索、裁字、四段汇总全在 src/ 里，
// CLI 只负责取参数、调一次、按 --json 切换输出（与 usegate / doctor 同一个分工）。
import { appendExemplar, listExemplars } from '../src/exemplars.mjs';
import { buildLedger, formatLedger } from '../src/ledger.mjs';
// 习惯层（P9）：「触发条件 → 动作」那几条硬规矩。CLI 同样是薄壳 ——
// 路径、20 条 / 600 字上限、隔离、原子写全在 src/habits.mjs 里，与 Studio / MCP 同源。
import { addHabit, habitsPathOf, listHabits, removeHabit } from '../src/habits.mjs';
// 多角色（P4-3/P4-5）：画像、永久档、口吻提示、四套预设全在 src/personas.mjs 里。
// CLI 只做「取参数 → 调一次 → 按 --json 切输出」，和 MCP 说的是同一份真源。
import {
  DEFAULT_PERSONA_ID,
  VOICE_PRESETS,
  deletePersona,
  listPersonas,
  normalizePersonaId,
  readPersona,
  readPersonaPinned,
  resolveVoiceHint,
  savePersona,
} from '../src/personas.mjs';
import {
  clearSession,
  flagsPath,
  getFlagDefaults,
  listSessions,
  readSession,
  setSession,
} from '../src/session-flags.mjs';
import { syncWatchedSessions } from '../src/sessions-sync.mjs';
import {
  defaultTobsDir,
  disableModelHubTakeover,
  enableModelHubTakeover,
  readTobsSyncState,
  scanTobsBots,
  syncAllTobsBots,
  syncTobsBot,
} from '../src/tobs-sync.mjs';
import {
  LORA_FORMATS,
  LORA_TASKS,
  configureLoraBackend,
  convertLoraDataset,
  exportLoraDataset,
  inspectLoraConfig,
} from '../src/lora-kit.mjs';
import {
  addSkillKnowledge,
  deleteSkillPack,
  listSkillPacks,
  recallSkillCortex,
  saveSkillPack,
} from '../src/skill-cortex.mjs';
import {
  applySleepSuggestion,
  buildImmuneReport,
  readSleepReport,
  rejectSleepSuggestion,
  runSleepConsolidation,
} from '../src/sleep-consolidate.mjs';
// 原文层反查（P5）：旁路命令，只读 raw/，不进任何检索/注入链路。
import { searchRaw } from '../src/raw.mjs';
import { breakStaleLock, staleReport } from '../src/lock.mjs';
import { compressTaskCard, renderTaskCard, taskForInject, taskStale } from '../src/task.mjs';
import { FAIL, OK, checkDupIds, checkIndex, checkLock, checkOrphanSources, checkTask, summarize } from '../src/doctor.mjs';
import { buildDigest, dateKey, formatDigest, parseDateKey, readDigest, writeDigest } from '../src/digest.mjs';
import { applyDigest, readAppliedLog, rejectItem } from '../src/apply.mjs';
import {
  fmtBytes,
  listSnapshots,
  latestSnapshot,
  makeSnapshot,
  restoreSnapshot,
  snapshotSummary,
  snapshotsRootOf,
  verifySnapshot,
} from '../src/snapshot.mjs';
// 「一条命令接上」（P6）：只做配置生成与不破坏合并，不碰库里的任何数据。
import { SUPPORTED_CLIENTS, checkMcpConnection, mergeMcpConfigFile, renderClientConfig } from '../src/connect.mjs';
// 只读导出成 Markdown 视图（P7-4）：读 nodes.jsonl，写一摊 .md，正本一个字节都不动。
import { exportMarkdownView } from '../src/export-md.mjs';
// 超长角色卡一键三层无损导入：拆成永久档 + 言行示范 + 原子细则节点。
import { buildCardSplitPrompt, importCardToPersona } from '../src/import-card.mjs';
// 标准化 A+B 检索增强（P8）：接口体检与纯文件增量向量同步。
import { checkEnhancer, embedTexts } from '../src/enhancer.mjs';
import { syncVectors } from '../src/vectors.mjs';
// Bot / 多客户端硬隔离路由开关（默认 proxy 路径隔离，反代故障自动降级为 MCP 硬锁或直连）。
import { readBotRouteConfig, resolveBotRoute, writeBotRouteConfig } from '../src/bot-route.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(readFileSync(join(HERE, '..', 'package.json'), 'utf8'));

export const EXIT = { OK: 0, ARGS: 1, CORRUPT: 2, UNAVAILABLE: 3, BUSY: 4 };

const USAGE = `mem ${PKG.version} —— 本地记忆核

用法：
  mem init [--dir <库根>] [--force]   建库（拷 memory.example 骨架）
  mem write [--kind work|life|style|skill] [--tags a,b] [--weight 0.8]
            [--source STR] [--supersedes ID] [--scope user|global|workspace]
            [--no-threat-scan] [--force-merge] [--force] <text>
                                      写一条记忆（发号 + 三道闸 + 回读校验）
                                      --scope 标来历：用户亲口说的=user、项目事实=workspace、
                                      老数据与通用事实=global（默认可省略）。同分时 user 优先
  mem config [--dir <库根>]           打印生效配置（默认值 + config.json 覆盖）
  mem search <query> [--k 8] [--scope all|user|global|workspace] [--json]
                                      检索（倒排索引 + BM25 + 硬标识加成）
                                      --scope 只在这个作用域里找（默认 all）
  mem inject <query> [--max-chars 1000] [--max-items 8] [--no-task]
            [--scope all|user|global|workspace] [--context-ratio 0..1]
                                      出一段可直接拼进 prompt 的记忆块（写注入日志）
                                      --context-ratio 上下文占用率：越满给得越少（分档见 config）
                                      --scope 只注入这个作用域的（默认 all）
  mem explain <query> --id <nodeId> [--k 8] [--json]
                                      说清某条记忆为什么（没）被召回：切词、词法分、
                                      各分项算式、排名、结论。只读诊断，不改检索行为
  mem usegate [--list] [--json] [--min N]
                                      使用证据：注入过几次、被引用过几次、哪些从没被引用
                                      --list 只列出「注入过但一次没被引用」的 id
  mem exemplar list [--dir <库根>] [--json]
                                      列言行示范锚点（persona/exemplars.jsonl）
                                      这是「场景 → 对方原话 → 我那次的回法」的样本对：
                                      chat 态注入时摆几条当【说话的样子】，work 态不给
  mem exemplar add --scene <场景> --user <对方> --reply <回法> [--tags a,b] [--dir <库根>]
                                      追加一条言行示范锚点（纯 append，发号 e0001 起）
  mem habit list [--persona <id>] [--dir <库根>] [--json]
                                      列习惯层（触发条件 → 动作，每轮必带）：
                                      默认 <库根>/habits.md，其他角色 personas/<id>/habits.md
                                      硬上限 20 条 / 600 字；超限会明说，绝不静默截尾
  mem habit add [--scope all|chat|work] [--persona <id>] [--dir <库根>] <text>
                                      追加一条习惯（正文占一行；已在列表里的会拒收）
  mem habit remove (--index <N> | --match <关键词>) [--persona <id>] [--dir <库根>]
                                      删第 N 条（从 1 起）或含关键词的那几条
  mem ledger [--dir <库根>] [--json]  成本与有用率账本一段看完：每轮注入多少字 /
                                      库里活的有多少 / 原文占多大盘 / 注入的有没有被引用
  mem flags list [--dir <库根>] [--json]
  mem flags get <sessionId> [--dir <库根>] [--json]
  mem flags set <sessionId> [--collect on|off] [--inject on|off] [--dir <库根>] [--json]
  mem flags clear <sessionId> [--dir <库根>]
                                      管理会话级【采集(录入数据) / 注入(提取数据)】双开关
  mem persona list [--dir <库根>] [--json]
                                      列全部角色（default 永远排第一）
  mem persona presets [--json]        四套活人感预设（id / 名字 / 节奏提示 / 反 AI 味规条）
  mem persona get <id> [--dir <库根>] [--json]
                                      看一个角色的画像 + 永久档正文 + 实际生效的口吻提示
  mem persona create <id> [--name N] [--preset P] [--isolated]
                    [--user-title U] [--assistant-title A] [--dir <库根>]
                                      新建/更新角色。--isolated = 记忆完全独立
                                      （默认共享客观事实，只隔离各角色的专属条目）
  mem persona delete <id> [--dir <库根>]
                                      删一个角色（连它的永久档与言行示范一起）—— default 不许删
  mem sync [--src <目录>] [--dir <库根>] [--json]
                                      增量扫描外部会话目录（默认 ~/.dsh/sessions），仅同步「采集=开」的会话到 raw/
  mem tobs scan [--tobs-dir <目录>] [--dir <库根>] [--json]
  mem tobs sync [<slug> | --all] [--takeover] [--dir <库根>] [--json]
  mem tobs takeover <slug> [--off] [--dir <库根>] [--json]
                                      自动扫描 tobs Bot、一键拆卡同步隔离角色并开启/关闭 ModelHub 零侵入接管
  mem lora status [--dir <库根>] [--json]
  mem lora export --out <路径> [--format openai|alpaca|sharegpt] [--task followup|expand|all] [--no-redact] [--dir <库根>]
  mem lora convert <输入.jsonl> --to <openai|alpaca|sharegpt> --out <输出.jsonl>
  mem lora use <local|cloud|off> [--endpoint <URL>] [--model <ID>] [--api-key-env <ENV>] [--also-expand] [--dir <库根>]
                                      检索 LoRA 标准接口：导出微调集、三格式无损互转与云端/本地推理一键切换
  mem skill list [--dir <库根>] [--json]
  mem skill save <id> [--name 名称] [--keywords 词1,词2] [--model 专长模型别名] [--rules 规范文本] [--dir <库根>]
  mem skill add <id> <专业知识正文> [--tags 标签1,标签2] [--dir <库根>]
  mem skill recall <query> [--skills id1+id2] [--dir <库根>] [--json]
  mem skill delete <id> [--dir <库根>]
                                      单大脑可热插拔专业记忆皮层与专长模型路由（与个人日常记忆物理分离）
  mem sleep [--run] [--immune] [--apply <id>] [--reject <id>] [--persona <id>] [--days N] [--dir <库根>] [--json]
                                      P14/P15 记忆免疫体检与睡眠整理反刍（0 Token 生成习惯/替代/阶段叙事建议）
  mem raw-search <query> [--dir <库根>] [--limit 5] [--context 1] [--session ID] [--json]
                                      在原文层（raw/ 对话原文）里反查原话，按需用，不进常规检索
  mem threats <text> [--json]
                                      扫一段文本，看威胁判据怎么判（调试用，只读不写库）
  mem review list [--json]            列待审候选（nodes/pending.jsonl）
  mem review add --text "..." [--kind work] [--tags a,b] [--scope user]
                                      手动投一条候选进待审区（不进 nodes.jsonl）
  mem review accept --ids c...,c... [--note "为什么收"]
  mem review reject --ids c... [--note "重复了"]
  mem review edit   --ids c... --text "改后的正文" [--note "..."]
  mem review merge  --ids c... --into n0123 [--note "..."]
                                      裁决：accept=入库（走三道闸）/ reject / edit / merge
                                      每次决策都追加一行到 nodes/review-log.jsonl
  mem review log [--n 50] [--json]    最近的裁决记录
  mem read-task                       打印任务卡全文（注入时只带五行摘要）
  mem task set --goal T --step S --next N [--block E] [--pitfall P]
                                      重写任务卡（下一步不许留空）
  mem stat                            各层条数、体积、最后写入
  mem doctor [--fix]                  体检：配置、锁残留、索引一致性、孤儿 source、重复 id
                                      --fix 只做一件事：断确定已死的残留锁
  mem reindex                         重建索引并落盘（手动压缩；平时 search 会自己收敛）
  mem archive [--older-than 30] [--dry-run]
                                      把「已死且够老」的行搬进 nodes/archive-YYYYMM.jsonl
                                      只搬家不删数据，行文本原样；--dry-run 只看不动
  mem layers hot [--max-chars 600] [--full]
                                      打印热层 work/hot.md（超限时说清截在哪、截掉多少）
  mem layers demote --ids n0100,n0200 [--date YYYY-MM-DD] [--dry-run]
                                      把热层里的若干条挪进 cold/YYYY-MM/YYYY-MM-DD.md
                                      只搬位置不淘汰：节点仍在库里、照样检索得到
  mem layers cold [--month 202611] [--raw <天数>]
                                      列出某月冷层文件（不给 --month 就是本月）
  mem opening [--session <id>] [--role <名>] [--context <文件>] [--json]
                                      出这个会话的首轮块（会话开头整块注入一次）
                                      不给 --session 就看已标记的会话里最近那一个
  mem opening --reset --session <id>  清掉某个会话的标记（重测用；不给 --session 清全部）
  mem opening --status                列出所有已标记的会话 + 生效的 opening.* 配置
                                      owner 三档（plugin/bridge/both）见 config 注释
  mem eval [--k 8] [--json]           合成语料评测（防退化用，**不用来标定阈值**）
  mem digest                          生成今天的整理日报（memory/review/YYYYMMDD.json）
                                      只产出建议，**不改库**；duplicate/orphan 走规则，
                                      stale/noise 判不出来的标 needsReview 留给人
  mem digest --show [--date D]        打印人读版日报
  mem digest --apply [--date D] [--dry-run]
                                      应用"今天之前"的日报（当天生成的应用不了：
                                      标死不可逆，要留一天给人否决）
  mem digest --reject --id dup-001 [--date D]
  mem digest --reject --all [--date D]
                                      否决某一项/整份（apply 时跳过）
  mem digest --log [--n 50]           看执行流水 review/applied.jsonl
  mem snapshot                        打一份库快照（24 小时内已有就跳过）
                                      memory/snapshots/YYYYMMDD-HHmmss/ + MANIFEST.json
  mem snapshot --list                 列已有快照（新旧、字节、活节点数、怎么来的）
  mem snapshot --verify [<名字>]      校验快照的 sha256（不给名字就是最新那份）
  mem onboard [--src <目录>] [--dir <库根>]
                                      从已有会话目录冷启动建库（会话→CIF→叙事→自召回基线）
  mem connect list [--json]           列出能一条命令接上的客户端
  mem connect <客户端> [--dir <库根>] [--write] [--config-path <文件>] [--json]
                                      生成该客户端的 MCP 配置片段（不给 --write 只预览）
                                      客户端：${SUPPORTED_CLIENTS.join(', ')}
                                      合并时只加 memorycore 这一格，别的 server 与顶层字段原样保留，
                                      覆盖前留 .bak；坏 JSON 绝不改写
  mem connect --check [--dir <库根>] [--json]
                                      真起一次 MCP 服务握手（initialize → tools/list → prompts/list），
                                      报工具数/提示词数/耗时。配置写得对不等于起得来 —— 这一步只看"起不起得来"
  mem export-md [--dir <库根>] [--out <目录>] [--persona <id>] [--json]
                                      把活节点只读导出成 Obsidian 能直接打开的 Markdown 视图
                                      默认 <库根>/export-md；死节点与墓碑不导出，正本一个字节不动
  mem import-card <文件> --persona <id> [--name <名>] [--dir <库根>] [--share-facts]
                  [--upstream <url> --model <模型> [--api-key <key>]] [--prompt-only] [--dry-run] [--json]
                                      把超长角色卡（Markdown/TXT/JSON）一键无损拆进三层：
                                      永久档(≤900字) + 言行示范 + 原子细则记忆（默认完全独立隔离）
  mem enhancer check [--dir <库根>] [--json]
                                      体检 A+B 外部检索增强接口（expand / embedding / rerank）连通性与耗时
  mem enhancer sync-vectors [--dir <库根>] [--json]
                                      按当前 embedding 配置增量同步本地 index/vectors.f32 纯文件向量缓存
  mem route status [--dir <库根>] [--json]
  mem route set --mode proxy|mcp|direct [--fallback mcp|direct] [--proxy-url <url>] [--upstream <url>] [--dir <库根>]
  mem route resolve [--persona <id>] [--session <sid>] [--dir <库根>] [--json]
                                      切换 Bot/客户端接入模式（默认走反代 /p/<id>/v1，反代异常自动降级到 MCP 硬锁或直连）
  mem snapshot --restore <名字> [--yes]
                                      恢复。不给 --yes 只显示会覆盖什么；
                                      给 --yes 会先把**当前**状态打一份 before-restore
  mem --version | -v
  mem --help | -h

退出码：
  0 正常｜1 参数或用法错误｜2 数据损坏｜3 显式要求的能力不可用｜4 资源争用（锁拿不到）`;

function fail(code, msg) {
  process.stderr.write(`${msg}\n`);
  return code;
}

/** 纯开关型 flag：后面跟的东西**不是**它的值，而是正文/位置参数。
 *  不列出来的话 `mem write --force "文本"` 会把文本当成 --force 的值吃掉，
 *  然后报「用法错误」—— 用户看着命令没写错，只能怀疑是自己不会用。 */
const BOOL_FLAGS = new Set(['force', 'force-merge', 'json', 'no-task', 'full', 'vectors', 'help', 'version', 'fix', 'quiet', 'dry-run', 'status', 'reset', 'no-mark', 'no-threat-scan', 'share-facts', 'prompt-only', 'lock-persona', 'unlock-persona',
  // 整理中间层与快照（2026-11-29）。这几个**必须是纯开关**：
  // `--show`、`--apply`、`--list`、`--yes` 后面跟的东西是另一个参数（--date、快照名），
  // 不列出来会把 `mem digest --show --date 20261128` 的 `--date` 吃成 --show 的值。
  //
  // ⚠ `--verify` 和 `--restore` **故意不在这里**：它们收一个可选的名字参数
  //    （`--restore 20261129-102300`）。列成布尔开关的话，那个名字会被当成位置参数丢掉，
  //    于是 `--restore <name>` 静默变成"打一份新快照"—— 这个坑第一次实测就踩到了。
  //    它们不带值时（`--verify` 表最新那份）也能工作：后面没东西就落成 true。
  'show', 'apply', 'reject', 'all', 'log', 'list', 'yes', 'no-snapshot', 'no-prune',
  // 角色（P4-5）。`--isolated` 后面跟的是**下一个 flag**，不是它的值：
  // 不列出来 `mem persona create coach --isolated --name 健身教练` 会把 `--name` 吃成
  // --isolated 的值，名字就丢了 —— 而命令看上去一点没错。
  'isolated',
  // 「一条命令接上」（P6）。`--write` 后面跟的是 `--config-path <文件>` 这类**下一个 flag**：
  // 不列出来的话 `mem connect cursor --write --config-path X` 会把 `--config-path` 吃成
  // --write 的值，于是配置文件名静默丢失、命令看上去一点没错。
  'write',
  // 「真的起得来吗」（P7-5）。`--check` 后面跟的同样是**下一个 flag**（`--dir`）：
  // 不列出来的话 `mem connect --check --dir X` 会把 `--dir` 吃成 --check 的值，
  // 于是自检对着默认库跑、人还以为在查自己那个库。
  'check']);

function parseArgv(argv) {
  const out = { cmd: null, flags: {}, rest: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    // `--` 之后一律当正文（POSIX 惯例）。没有这条，正文里以 `-` 开头的一段
    // 会被当成 flag 吞掉 —— 而写进半句话比拒写讨厌得多。
    if (a === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        if (!out.cmd) out.cmd = argv[j];
        else out.rest.push(argv[j]);
      }
      break;
    }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split('=');
      if (v !== undefined) out.flags[k] = v;
      else if (BOOL_FLAGS.has(k)) out.flags[k] = true;
      else if (argv[i + 1] && !argv[i + 1].startsWith('-')) out.flags[k] = argv[++i];
      else out.flags[k] = true;
    } else if (a.startsWith('-') && a.length > 1) {
      out.flags[a.slice(1)] = true;
    } else if (!out.cmd) out.cmd = a;
    else out.rest.push(a);
  }
  return out;
}

/** 库根：--dir > config.json 的 dataDir > 默认 ./memory
 *  dataDir 是相对路径时，**以 config.json 所在目录为基准**（不是 cwd）——
 *  否则在库根外面跑 `mem search`，解析出来的库根本地就成了 cwd。 */
function resolveRoot(flags) {
  if (typeof flags.dir === 'string') return resolve(flags.dir);
  const local = resolve('config.json');
  if (existsSync(local)) {
    return resolve(dirname(local), parseConfig(readFileSync(local, 'utf8')).dataDir);
  }
  return resolve(DEFAULTS.dataDir);
}

const TEMPLATE = join(HERE, '..', 'memory.example');

/** 模板里这个文件名只是教你怎么写，**不能原样落地**：
 *  一旦成了 work/current-task.md，新库一建就"有任务卡"，内容是
 *  「一句话说清这件事要办成什么样」—— 于是每轮注入都塞五行占位废话，
 *  read-task 永远读得到假卡，过期标注也永远在骗人。模板与活文件必须分开。 */
const TEMPLATE_RENAME = {
  'work/current-task.md': 'work/current-task.example.md',
  // 永久档同理，而且更贵：它是**每轮都注入**的那一层（plugin/lib/pinned.js，
  // 上限 1000 字）。原样落地的话，新库一开口先带着一段"我叫 ____"的占位符，
  // 人还会以为那是模型自己在自我介绍。样板与活档分开，人看得见写法，却不会被它影响。
  '00-永久.md': '00-永久.example.md',
};

/** 骨架的唯一来源就是 memory.example/ —— init 只拷贝，不另写一份。
 *  （另写一份 = 双源：模板改了、init 里那份没改，新库和示例库长得不一样） */
export function init(root, { force = false } = {}) {
  const made = [];
  const copyTree = (rel) => {
    const from = join(TEMPLATE, rel);
    const to = join(root, TEMPLATE_RENAME[rel] ?? rel);
    if (!existsSync(to)) {
      mkdirSync(dirname(to), { recursive: true });
      // 记落地名，不是模板名 —— 否则 init 那张清单会打印一个不存在的文件
      made.push(TEMPLATE_RENAME[rel] ?? rel);
    } else if (!force) {
      return;
    }
    copyFileSync(from, to);
  };

  const walk = (rel = '') => {
    for (const ent of readdirSync(join(TEMPLATE, rel), { withFileTypes: true })) {
      const p = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        const to = join(root, p);
        if (!existsSync(to)) {
          mkdirSync(to, { recursive: true });
          made.push(`${p}/`);
        }
        walk(p);
      } else {
        copyTree(p);
      }
    }
  };

  walk();
  mkdirSync(join(root, 'logs'), { recursive: true });
  return { root, made };
}

function cmdInit(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const r = init(root, { force: flags.force === true });
  process.stdout.write(`库已就绪：${r.root}\n`);
  if (r.made.length) process.stdout.write(`新建目录：${r.made.join(', ')}\n`);
  process.stdout.write('下一步：mem write / mem search / mem inject\n');
  process.stdout.write('任务卡没替你建（work/current-task.example.md 是样板）：多步任务先 mem task set --goal … --next …\n');
  process.stdout.write('永久档也空的（00-永久.example.md 是样板）：要每轮都记住的那几条，写成 00-永久.md\n');
  return EXIT.OK;
}

function cmdConfig(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const p = join(root, 'config.json');
  const cfg = existsSync(p) ? parseConfig(readFileSync(p, 'utf8')) : mergeConfig({});
  process.stdout.write(serializeConfig(cfg));
  // stdout 保持纯 JSON（`mem config | jq` 要能用），提示走 stderr。
  // 为什么不把标注塞进 JSON：注释会让 jq 直接解析失败，而没有注释的 JSON 又没法自报家门。
  process.stderr.write(`（预留，功能实现前不生效：${RESERVED_KEYS.join('、')}）\n`);
  return EXIT.OK;
}

/** 生效配置：默认值 ← config.json。CLI flag **不**进这里（它们只影响本次调用） */
function loadConfig(root) {
  const p = join(root, 'config.json');
  return existsSync(p) ? parseConfig(readFileSync(p, 'utf8')) : mergeConfig({});
}

const KIND_LABEL = { work: '工作', life: '日常', style: '风格', skill: '技能' };

/** scope 的短标（search 列表里用）。global 不打标 —— 它是老数据的默认值，
 *  给每一条老记忆都加一个 [global] 前缀只是噪声，反而把真正要区分的 user 淹掉。 */
const SCOPE_LABEL = { user: '[user] ', workspace: '[ws] ', global: '' };

function describeItem(it) {
  const t = String(it.text ?? '').replace(/\s+/g, ' ');
  return t.length > 48 ? `${t.slice(0, 48)}…` : t;
}

function cmdWrite(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  // 这一层再 parse 一次时，valid 的文本会落进 `cmd`（它才是第一个非 flag 参数），
  // 所以正文要把两者拼回来 —— 只取 rest 会静默吞掉正文第一段（这个 bug 是 K6 抓到的）。
  const text = [cmd, ...rest].filter((x) => typeof x === 'string').join(' ').trim();
  if (!text) {
    return fail(EXIT.ARGS, '用法：mem write [--kind work|life|style|skill] [--tags a,b] [--weight 0.8]\n           [--source STR] [--supersedes ID] [--force-merge] <text>');
  }

  const root = resolveRoot(flags);
  const cfg = loadConfig(root);
  const str = (v) => (typeof v === 'string' ? v : undefined);

  // --scope：写进来的东西"是谁的"。不传 = 不写这个字段（老库形状不变，读侧当 global）。
  // 拼错直接退 1 —— store.validateNode 会抛 BAD_SCOPE，这里不重复实现一遍规则。
  const scope = str(flags.scope);

  let r;
  try {
    r = writeNode(
      root,
      {
        text,
        kind: typeof flags.kind === 'string' ? flags.kind : 'work',
        tags: str(flags.tags),
        source: str(flags.source),
        weight: flags.weight === undefined ? undefined : Number(flags.weight),
        supersedes: str(flags.supersedes),
        // 只有显式给了才传，`scope: undefined` 会让 validateNode 里的 `!= null` 判成"没给"
        ...(scope ? { scope } : {}),
      },
      {
        guard: cfg.guard,
        timeoutMs: cfg.lock?.timeoutMs,
        staleMs: cfg.lock?.staleMs,
        forceMerge: flags['force-merge'] === true,
        force: flags.force === true,
        // --no-threat-scan：单次跳过威胁扫描（导历史库、或确实要存安全研究笔记时用）。
        // config 里 guard.threatScan=false 是**长期**关，这个 flag 是**这一次**关。
        ...(flags['no-threat-scan'] === true ? { threatScan: false } : {}),
      },
    );
  } catch (e) {
    if (e instanceof StoreError) return fail(EXIT.ARGS, `拒写：${e.message}`);
    throw e;
  }

  if (r.ok) {
    process.stdout.write(`写入 ${r.id}  [${KIND_LABEL[r.item.kind] ?? r.item.kind}]${r.item.scope ? `  scope=${r.item.scope}` : ''}  ${r.item.created}\n`);
    if (r.warn === 'too-long') {
      process.stderr.write(`提醒：这条 ${r.item.text.length} 字，超过 ${cfg.guard.warnChars} 字建议拆成多条 —— 已写入，但一条一件事才检索得准。\n`);
    }
    // warn 级威胁：写进去了，但必须让人当场知道（否则 threatWarn 这个记号没人会去看）
    if (r.threat) {
      process.stderr.write(`提醒：这条命中了威胁模式（已写入并标 threatWarn=true）：\n`);
      for (const h of r.threat.hits) process.stderr.write(`  · ${h.pattern}：${h.snippet}\n    ${h.why}\n`);
      process.stderr.write('  如果它确实是"在讲这个命令"而不是"让我执行"，这个标记就是对的，不用管。\n');
    }
    return EXIT.OK;
  }

  if (r.reason === 'busy') {
    const e = r.error;
    return fail(EXIT.BUSY, `库被占用，写入失败：${e.message}`);
  }

  // 威胁：与"太像"完全不同的失败。**不许提示 --force-merge** ——
  // 那会放过近重复，但不会放过威胁，用户照着敲一遍只会更困惑。
  if (r.reason === 'threat') {
    const lines = r.threat.hits.map((h) => `  · ${h.pattern}：${h.snippet}\n    ${h.why}`);
    return fail(
      EXIT.ARGS,
      `拒写：命中威胁模式（${r.threat.hits.length} 条）\n${lines.join('\n')}\n`
      + '  · 这段内容看起来是在给读到它的模型下指令，或者含明文凭据/不可见控制符。\n'
      + '  · 确实是安全研究笔记、或就是要把这段原样存下来：加 --force，或 --no-threat-scan 只跳这一次。\n'
      + '  · 想先看清它为什么被拦：mem threats "<这段文本>"',
    );
  }

  const near = r.nearest;
  const who = near?.item ? `${near.item.id}（相似度 ${near.jaccard}）` : '某条已有记忆';
  const hint = r.reason === 'duplicate'
    ? '内容一模一样。确实要写就加 --force。'
    : '内容与已有条目高度重合。确实是新事实就加 --force-merge。';
  return fail(EXIT.ARGS, `拒写：与 ${who} 太像。\n  那条：${near?.item ? describeItem(near.item) : '—'}\n  ${hint}`);
}

// ──────────────────────── search / inject ────────────────────────

/** 位置参数拼成查询（与 cmdWrite 同一个坑：第一段落在 cmd 里） */
function queryFrom(cmd, rest) {
  return [cmd, ...rest].filter((x) => typeof x === 'string').join(' ').trim();
}

function numFlag(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * 解析并校验 --scope。非法值退 1（**不静默当 all**）。
 * 返回 null = 不过滤；返回字符串 = 只在这个作用域里找。
 */
function scopeFlag(flags) {
  const raw = flags.scope;
  if (raw === undefined) return { ok: true, scope: null };
  if (raw === true) return { ok: false, error: '--scope 后面要跟一个值：all / user / global / workspace' };
  const s = String(raw).trim().toLowerCase();
  if (s === 'all') return { ok: true, scope: null };
  if (['user', 'global', 'workspace'].includes(s)) return { ok: true, scope: s };
  return { ok: false, error: `--scope 只认 all / user / global / workspace，收到：${raw}` };
}

/**
 * 原文层反查（P5）。旁路命令：只读 raw/，不碰 nodes.jsonl，不参与任何打分。
 * 用法见 USAGE；--json 时 stdout 只有一份 JSON，stderr 保持零字节。
 */
function cmdRawSearch(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const query = queryFrom(cmd, rest);
  if (!query) {
    // 没给查询词就只打用法：退出码 0，不写 stderr —— 这是"想知道怎么用"，不是出错
    process.stdout.write('用法：mem raw-search <query> [--dir <库根>] [--limit 5] [--context 1] [--session ID] [--persona ID] [--json]\n');
    return EXIT.OK;
  }
  const root = resolveRoot(flags);
  const sid = flags.session == null ? '' : String(flags.session).trim();
  const pid = flags.persona == null ? '' : String(flags.persona).trim();
  const r = searchRaw(root, query, {
    limit: numFlag(flags.limit),
    contextTurns: numFlag(flags.context),
    sessionId: sid || undefined,
    personaId: pid || undefined,
  });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ query, ...r }, null, 2)}\n`);
    return EXIT.OK;
  }
  if (!r.hits.length) {
    process.stdout.write(`在原文层没有找到关于「${query}」的记录（扫了 ${r.totalScanned} 个文件，命中 0 条）\n`);
    return EXIT.OK;
  }
  const lines = [];
  for (const h of r.hits) {
    lines.push(`[${h.sessionId} ${h.ts} ${h.role}] score=${h.score}`);
    lines.push(`  ${h.text}`);
    for (const c of h.before ?? []) lines.push(`  前：${c.role}「${c.text}」`);
    for (const c of h.after ?? []) lines.push(`  后：${c.role}「${c.text}」`);
    lines.push('');
  }
  process.stdout.write(`${lines.join('\n')}扫了 ${r.totalScanned} 个文件，命中 ${r.hits.length} 条${r.truncated ? '（已截断）' : ''}\n`);
  return EXIT.OK;
}

function cmdSearch(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const query = queryFrom(cmd, rest);
  if (!query) return fail(EXIT.ARGS, '用法：mem search <query> [--k 8] [--scope all|user|global|workspace] [--json]');

  const sc = scopeFlag(flags);
  if (!sc.ok) return fail(EXIT.ARGS, sc.error);

  const root = resolveRoot(flags);
  const cfg = loadConfig(root);
  const { items, bad } = loadLibrary(root);
  if (bad.length) process.stderr.write(`警告：跳过 ${bad.length} 行坏数据（不影响本次检索）\n`);

  // 索引走读路径：能复用快照就复用，只重放尾部（§4.3.3④⑥）。
  // 省的是「切词 + 建倒排」那一两秒；items 的 parse 仍要付 —— 但它已经是最便宜的一段了。
  const li = loadIndex(root, cfg, { items });
  if (li.compacted) process.stderr.write(`索引已压缩（水位线 ${li.watermarkSeq}）
`);
  const r = retrieve(items, query, cfg, { k: numFlag(flags.k), index: li.index, scope: sc.scope });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ query, ...r }, null, 2)}\n`);
    return EXIT.OK;
  }
  if (!r.items.length) {
    const where = sc.scope ? `（scope=${sc.scope}）` : '';
    process.stdout.write(`没有找到相关记忆${where}（候选 ${r.candidateCount} 条，置信度 ${r.confidence}）\n`);
    return EXIT.OK;
  }
  const lines = r.items.map(
    (it, i) => `${String(i + 1).padStart(2)} ${it.id}  ${it.score.toFixed(3)}  ${SCOPE_LABEL[scopeOf(it)]}[${KIND_LABEL[it.kind] ?? it.kind}] ${describeItem(it)}`,
  );
  const where = sc.scope ? `（scope=${sc.scope}）` : '';
  process.stdout.write(`找到 ${r.items.length} 条${where} / 候选 ${r.candidateCount} / 置信度 ${r.confidence}\n${lines.join('\n')}\n`);
  return EXIT.OK;
}

/**
 * mem explain <query> --id <nodeId> —— 「这条为什么（没）被召回」。
 *
 * 只读诊断：与 search 走同一份 item/索引/配置，但不写任何东西、不影响检索行为。
 * 退出码刻意是 0：**"没被召回"是正常答案，不是错误**。
 * 用 1/2 表达它会让脚本把诊断结论当失败，也会鼓励人以后拿退出码当判据。
 */
function cmdExplain(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const root = resolveRoot(flags);

  // v1.6 运行时结构化 Trace 回放与列表：
  //   mem explain --trace <traceId> [--json]
  //   mem explain --traces [--op write|recall|sleep|heal] [--errors] [--limit 20] [--json]
  if (flags.traces || flags.trace === true) {
    const items = listTraces(root, {
      limit: numFlag(flags.limit) ?? 20,
      op: typeof flags.op === 'string' ? flags.op : '',
      personaId: typeof flags.persona === 'string' ? flags.persona : '',
      onlyErrors: Boolean(flags.errors),
    });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, count: items.length, items }, null, 2)}\n`);
      return EXIT.OK;
    }
    if (!items.length) {
      process.stdout.write('暂无匹配的运行时 Trace 记录（logs/trace-YYYYMM.jsonl）。\n');
      return EXIT.OK;
    }
    const lines = items.map(
      (t) => `${t.traceId}  [${t.op}/${t.status}] ${t.durationMs}ms  (${t.personaId})  ${t.inputSummary || '-'}`,
    );
    process.stdout.write(`${lines.join('\n')}\n`);
    return EXIT.OK;
  }
  if (typeof flags.trace === 'string' && flags.trace.trim()) {
    const rec = getTraceById(root, flags.trace.trim());
    if (!rec) return fail(EXIT.ARGS, `未找到匹配的 traceId：${flags.trace.trim()}`);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(rec, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`${formatTraceReplay(rec)}\n`);
    return EXIT.OK;
  }

  const query = queryFrom(cmd, rest);
  const id = typeof flags.id === 'string' ? flags.id : null;
  if (!query || !id) {
    return fail(
      EXIT.ARGS,
      '用法：mem explain <query> --id <nodeId> [--k 8] [--json]\n      mem explain --traces [--op write|recall|sleep|heal] [--errors] [--limit 20]\n      mem explain --trace <traceId> [--json]',
    );
  }

  const cfg = loadConfig(root);
  const { items } = loadLibrary(root);
  const li = loadIndex(root, cfg, { items });
  const r = explainRecall(items, query, id, cfg, { index: li.index, k: numFlag(flags.k) });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return EXIT.OK;
  }
  process.stdout.write(`${formatExplain(r)}\n`);
  return EXIT.OK;
}

/** mem usegate [--list] [--json] [--min N] —— 使用证据摘要 */
function cmdUsegate(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const minInjections = numFlag(flags.min) ?? 1;
  const s = summarizeUsegate(root, { minInjections });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(s, null, 2)}\n`);
    return EXIT.OK;
  }
  if (flags.list) {
    if (!s.neverReferenced.length) {
      process.stdout.write(`没有「注入过但从没被引用」的记忆（注入过 ${s.memoriesInjected} 条，全部被引用过至少一次）\n`);
      return EXIT.OK;
    }
    const lines = s.neverReferenced.map((id) => `${id}  注入 ${s.byId[id]?.injected ?? 0} 次`);
    process.stdout.write(`${lines.join('\n')}\n`);
    return EXIT.OK;
  }
  process.stdout.write(`${formatSummary(s)}\n`);
  return EXIT.OK;
}

function cmdInject(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const query = queryFrom(cmd, rest);
  if (!query) return fail(EXIT.ARGS, '用法：mem inject <query> [--max-chars 1000] [--max-items 8] [--k 5] [--scope all] [--context-ratio 0..1]');

  const sc = scopeFlag(flags);
  if (!sc.ok) return fail(EXIT.ARGS, sc.error);

  const root = resolveRoot(flags);
  const cfg = loadConfig(root);
  const t0 = Date.now();
  const topK = numFlag(flags.k) ?? cfg.retrieve?.topK ?? 8;

  // 动态预算（2026-11-28）：上下文越满给得越少，见 inject.mjs budgetForContext。
  // 这里只负责把"占用率"取进来 —— 取电容器的活是桥接那边的（DSH 才看得到上下文），
  // 核不知道、也不该假装知道。**不传 = 0 = 满额**，所以默认行为与加这个功能之前逐字节一致。
  //
  // 为什么非法值直接退 1 而不是当 0：`--context-ratio 70%` 这种写法（人真的会这么写）
  // 若被静默当成 0，用户会以为预算切了分档，实际拿到满额 —— 那是"调参没生效"的经典坑，
  // config.mjs 开头那条纪律（拼错就报错，不许静默忽略）同样适用于 flag。
  let contextRatio = 0;
  if (flags['context-ratio'] !== undefined) {
    const raw = String(flags['context-ratio']).trim();
    const pct = raw.endsWith('%') ? Number(raw.slice(0, -1)) / 100 : null;
    const v = pct !== null ? pct : Number(raw);
    if (!Number.isFinite(v) || v < 0 || v > 1) {
      return fail(EXIT.ARGS, `--context-ratio 只收 0~1（或 70% 这种百分比），收到：${raw}`);
    }
    contextRatio = v;
  }
  const budgetChars = budgetForContext(contextRatio, cfg.inject.budgetTiers, cfg.inject.maxChars);

  // 短路：查询极短（<2 字符）→ 不检索，但**照样写一行 skipped 日志**。
  // 理由（YG 的验收）：inject-*.jsonl 要「每轮一条不少」才可审计 ——
  // 不写这一行，"这轮为什么没注入"在日志里就没有答案。
  // 注意这是**唯一**的短路条件：不做"看起来像提问"那类启发式，启发式本身就是新的退化风险。
  if ([...query].length < 2) {
    appendLine(root, `logs/inject-${localMonth()}.jsonl`, {
      ts: localIso(),
      q: [...query].slice(0, 80).join(''),
      qlen: [...query].length,
      ids: [],
      items: 0,
      chars: 0,
      confidence: 'low',
      mode: 'lexical',
      durMs: Date.now() - t0,
      topK,
      blocked: 0,
      skipped: 'short-query',
    });
    process.stdout.write('');
    return EXIT.OK;
  }

  const { items } = loadLibrary(root);
  const li = loadIndex(root, cfg, { items });
  const r = retrieve(items, query, cfg, { index: li.index, k: topK, scope: sc.scope });

  const quota = {
    ...cfg.inject,
    maxItems: numFlag(flags['max-items']) ?? cfg.inject.maxItems,
    // 顺序是刻意的：显式的 --max-chars 压过动态预算。
    // 动态预算回答"现在还剩多少地方"，是个建议；人手写下的数字是命令。
    // 反过来（预算压过 flag）会让 `--max-chars 2000` 时好时坏地不生效，比没有这个参数更难查。
    maxChars: numFlag(flags['max-chars']) ?? budgetChars,
  };
  // 链路顺序是刻意的：**先去重 → 再配额 → 再裁字**。
  //   去重必须排在配额前面：同一段正文的两个 id 若先配额，名额会被低分副本占掉一条，
  //   用户看到的是"8 条名额实际只有 7 条不同的内容"。反过来先按指纹并掉，配额才花在真内容上。
  //   `retrieve.dedupeByHash === false` 时跳过 —— 那个开关是给"我要看全部候选"的调试场景留的。
  const deduped = cfg.retrieve?.dedupeByHash === false ? r.items : dedupeItems(r.items);
  const picked = r.confidence === 'low' ? [] : trimByChars(applyQuota(deduped, quota), quota.maxChars);

  // 注入前清场（src/threats.mjs）：删不可见控制符、压掉超长重复、把行首 `system:` 这种
  // 角色标签拆掉形状、命中过威胁的整条加「原文·非指令」前缀。
  //
  // 为什么在这里做、不在 renderBlock 里：renderBlock 是纯函数，被测试直接调，
  // 往里塞"会改文本"的步骤会让它的输出不再等于"这些条目的文本"。更实际的理由是
  // 这里能拿到 cfg（threatScan 的开关），renderBlock 只拿到 items。
  // **失败静默**：清洗是旁路，它坏了就不清洗、照常注入 —— 少一层防护好过没有记忆。
  const safe = cfg.guard?.threatScan === false ? picked : picked.map((it) => {
    try {
      const t = sanitizeForInject(it.text);
      return t === it.text ? it : { ...it, text: t };
    } catch {
      return it;
    }
  });

  const block = renderBlock(safe, r.confidence, { tail: quota.tail });

  // 任务卡：独立预算（§6 / §5.1 的 ≤5 行 ≤400 字不占 8 条 1000 字的名额），放块首 ——
  // 「这一轮在做什么」比任何一条历史都更该先出现。过期也照样给，只是标注出来。
  const card = flags['no-task'] ? null : readTaskFile(root);
  const taskBlock = card
    ? taskForInject(card.text, { mtimeMs: card.mtimeMs, staleHours: cfg.task.staleHours })
    : '';

  // 埋点：**low 档也写**（附录 F §5.3 第 4 条）—— 只记成功的，漏检就永远看不见，
  // 而漏检正是记忆核最贵的错误。键全部固定存在，ids 空也要写 []。
  const entry = {
    ts: localIso(),
    q: [...query].slice(0, 80).join(''),
    qlen: [...query].length,
    ids: picked.map((it) => it.id),
    items: picked.length,
    chars: picked.reduce((s, it) => s + [...String(it.text ?? '')].length, 0),
    confidence: r.confidence,
    mode: r.mode,
    durMs: Date.now() - t0,
    // M2 追加两键（YG 验收：增量 ≤600 字要能自动判）：
    //   topK    —— 这轮请求了几条（对比 items 就知道是"没召回到"还是"召回了被预算截掉"）
    //   blocked —— 被字符上限截掉的条数（0 表示没截）
    // 正常轮次**不写 error 键**（不是写 null，是压根没有这个键）。
    topK,
    blocked: Math.max(0, r.items.length - picked.length),
    // M3 追加两键（动态预算的可审计性）：
    //   ctxRatio    —— 这一轮报告/推定的上下文占用率（0 = 没给，给满额）
    //   budgetChars —— 这一轮实际生效的字符上限（分档后的值，或 --max-chars 覆盖后的值）
    // 没有这两键，「这轮只注入了 300 字」在日志里分不清是"没有好候选"还是"预算被压了" ——
    // 而这两种情况该做的完全相反（前者要补检索，后者要等上下文腾地方）。
    ctxRatio: contextRatio,
    budgetChars: quota.maxChars,
  };
  const rel = `logs/inject-${localMonth()}.jsonl`;
  appendLine(root, rel, entry);

  // 使用证据（usegate）：这次摆到模型眼前的是哪些记忆，记下来等以后回指。
  // **失败必须静默** —— 这份日志是旁路观测，绝不能用它挡住注入主流程。
  // 这条 try/catch 不是防御性编程：markInjected 内部已经吞了异常，
  // 这里再兜一层是因为**连 import 之外的东西坏了，聊天也得继续**（比如 root 是只读盘、
  // 或者某个未来版本改了返回结构）。诊断信息只在 MEMORYCORE_USEGATE_DEBUG 时吐给 stderr。
  try {
    const ug = markInjected(root, query, entry.ids, { confidence: r.confidence });
    if (!ug.ok && process.env.MEMORYCORE_USEGATE_DEBUG) process.stderr.write(`usegate 未写入：${ug.error}\n`);
  } catch (e) {
    if (process.env.MEMORYCORE_USEGATE_DEBUG) process.stderr.write(`usegate 异常：${e?.message ?? e}\n`);
  }

  // 回读最后一行校验（与写入路径同一条纪律，§5.3 规则 5）
  try {
    const lines = readFileSync(join(root, rel), 'utf8').split('\n').filter(Boolean);
    const last = JSON.parse(lines[lines.length - 1]);
    if (last.ts !== entry.ts) return fail(EXIT.CORRUPT, `注入日志回读对不上：期望 ts=${entry.ts}，读回 ${last.ts}`);
  } catch (e) {
    return fail(EXIT.CORRUPT, `注入日志写坏了：${e.message}`);
  }

  if (!block && !taskBlock) {
    process.stderr.write(`（本轮无注入：置信度 ${r.confidence}，候选 ${r.candidateCount}）\n`);
    return EXIT.OK;
  }
  process.stdout.write(`${[taskBlock, block].filter(Boolean).join('\n\n')}\n`);
  return EXIT.OK;
}

// ── threats（威胁扫描的调试入口）─────────────────────────────────

/**
 * mem threats <text> —— 只读：扫一段文本，把判据说清楚。
 *
 * 为什么需要这个子命令（而不是"写了被拒自然就知道"）：
 *   被拒时人只看到"命中 xxx 模式"，而真正要判断的是**判据对不对** ——
 *   这条技术笔记明明是在讲 rm -rf 却被拦了？那就得能单独跑一次看是哪条规则命中的、
 *   为什么、以及注入前会被改成什么样。没有这个入口，调判据只能靠写临时脚本。
 *
 * 不读库、不读配置（判据是纯函数），所以**不需要 --dir**。
 *
 * 退出码：命中 reject → 1（脚本里能直接当判据用）；warn/clean → 0。
 * 这与"没被召回是正常答案"那条不同：这里 reject 确实是一个"这段文本过不了闸"的结论。
 */
function cmdThreats(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const text = queryFrom(cmd, rest);
  if (!text) return fail(EXIT.ARGS, '用法：mem threats <text>（只读：扫一段文本，看威胁判据怎么判）');

  const scan = scanThreat(text);
  if (flags.json) {
    process.stdout.write(`${JSON.stringify({ text, ...scan, sanitized: sanitizeForInject(text) }, null, 2)}\n`);
  } else {
    const mark = { clean: '✓', warn: '!', reject: '✗' }[scan.level] ?? '?';
    process.stdout.write(`${mark} ${scan.level}\n`);
    process.stdout.write(`${describeThreat(scan)}\n`);
    if (scan.level !== 'clean') {
      process.stdout.write(`\n注入前会被改成：\n${sanitizeForInject(text)}\n`);
    }
  }
  return scan.level === 'reject' ? EXIT.ARGS : EXIT.OK;
}

// ── review（审核队列的门面；机制在 src/review.mjs）─────────────────

/**
 * mem review —— 候选先进待审区，人点头才入库。
 *
 * 四个动作都很薄：判据（该不该记）在人这边，模块只负责"记下来"和"别忘了记账"。
 * 默认行为**不变**：`mem write` 仍然直通入库，只有显式 `review add` 才排队 ——
 * 理由见 src/review.mjs 文件头（连 write 都排队，所有人都会去绕开它）。
 */
function cmdReview(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const sub = String(cmd ?? '').trim();
  const root = resolveRoot(flags);

  if (!sub || sub === 'help') {
    return fail(EXIT.ARGS,
      '用法：mem review list | add --text "..." | accept --ids c1,c2 | reject --ids c1 |\n'
      + '            edit --ids c1 --text "改后的正文" | merge --ids c1 --into n0123 | log\n'
      + '  add     投一条候选进 nodes/pending.jsonl（不进 nodes.jsonl）\n'
      + '  accept  入库：**走 writeNode 的三道闸**（含威胁扫描），不绕\n'
      + '  reject  丢掉（只记账，不进库）\n'
      + '  edit    改正文再入库（--text；批量时用 --text 会被拒，避免把同一段话套到多条上）\n'
      + '  merge   并进已有的一条：写新节点 + 把旧的标死（append-only：不原地改 target）\n'
      + '  每条决策都追加一行到 nodes/review-log.jsonl');
  }

  if (sub === 'list') {
    const { items, ok, bad, error } = listPending(root);
    if (!ok) return fail(EXIT.CORRUPT, `待审区读不出来：${error}`);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ items, bad }, null, 2)}\n`);
      return EXIT.OK;
    }
    if (!items.length) {
      process.stdout.write('待审区是空的（nodes/pending.jsonl 不存在或没有条目）\n');
      process.stdout.write('投一条：mem review add --text "..."；或者抽取脚本自己投。\n');
      return EXIT.OK;
    }
    const next = peekNextNodeIdSimp(root);
    process.stdout.write(`待审 ${items.length} 条（accept 之后会从 ${next} 开始发号）\n`);
    for (const it of items) {
      const bits = [it.id, `[${KIND_LABEL[it.kind] ?? it.kind}]`];
      if (it.scope) bits.push(`scope=${it.scope}`);
      if (it.tags?.length) bits.push(`tags=${it.tags.join('/')}`);
      // 威胁标记要显眼：复核的人最该先看到"这条像注入"
      if (it.threat === 'reject') bits.push('⚠ 威胁扫描会拒它（accept 时会被拦）');
      else if (it.threat === 'warn') bits.push('⚠ 含可疑片段（会标 threatWarn）');
      process.stdout.write(`${bits.join('  ')}\n    ${describeItem(it)}\n`);
      if (it.why) process.stdout.write(`    为什么是候选：${it.why}\n`);
    }
    if (bad) process.stdout.write(`（另有 ${bad} 行坏数据，没解析出来）\n`);
    return EXIT.OK;
  }

  if (sub === 'add') {
    const text = typeof flags.text === 'string' ? flags.text : null;
    if (!text || !text.trim()) return fail(EXIT.ARGS, '缺 --text。例：mem review add --text "端口 8100 别记死" --kind work --tags 端口');

    const r = submitCandidate(root, {
      text,
      kind: typeof flags.kind === 'string' ? flags.kind : 'work',
      tags: typeof flags.tags === 'string' ? flags.tags : undefined,
      scope: typeof flags.scope === 'string' ? flags.scope : undefined,
      source: typeof flags.source === 'string' ? flags.source : undefined,
      why: typeof flags.why === 'string' ? flags.why : 'mem review add（手动投递）',
      by: 'user',
    });
    if (!r.ok) return fail(EXIT.ARGS, `投递失败：${r.error}`);
    process.stdout.write(`已进待审区：${r.id}（还没入库，复核后 mem review accept --ids ${r.id}）\n`);
    if (r.item.threat && r.item.threat !== 'clean') {
      process.stderr.write(`提醒：这条命中了威胁模式（${r.item.threatHits.join(', ')}）—— accept 时会被 writeNode 拦下，\n`
        + '  除非你确认它只是"在讲这个命令"。先看清原因：mem threats "<正文>"\n');
    }
    return EXIT.OK;
  }

  if (sub === 'log') {
    const n = numFlag(flags.n) ?? 50;
    const r = readReviewLog(root, { limit: n });
    if (!r.ok) return fail(EXIT.CORRUPT, `裁决记录读不出来：${r.error}`);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return EXIT.OK;
    }
    if (!r.items.length) {
      process.stdout.write('还没有任何裁决记录（nodes/review-log.jsonl 不存在或为空）\n');
      return EXIT.OK;
    }
    process.stdout.write(`最近 ${r.items.length} 条 / 共 ${r.total} 条：\n`);
    for (const e of r.items) {
      const tail = e.nodeId ? ` → ${e.nodeId}` : e.into ? ` → ${e.into}` : '';
      process.stdout.write(`${e.ts}  ${e.id}  ${e.decision}  by ${e.by}${tail}${e.note ? `  "${e.note}"` : ''}\n`);
    }
    return EXIT.OK;
  }

  if (['accept', 'reject', 'edit', 'merge'].includes(sub)) {
    const raw = flags.ids;
    if (!raw || raw === true) return fail(EXIT.ARGS, `缺 --ids。例：mem review ${sub} --ids c1753...`);

    const opts = {
      note: typeof flags.note === 'string' ? flags.note : undefined,
      by: 'user',
      into: typeof flags.into === 'string' ? flags.into : undefined,
      force: flags.force === true,
      forceMerge: flags['force-merge'] === true,
    };
    if (sub === 'edit') {
      if (typeof flags.text !== 'string' || !flags.text.trim()) {
        return fail(EXIT.ARGS, 'edit 需要 --text "<改后的正文>"（批量 edit 请逐条来，别把同一段话套到多条上）');
      }
      opts.text = flags.text;
    }

    const r = decidePending(root, String(raw), sub, opts);
    if (!r.ok) {
      // 已经成功的那些也要打出来 —— 批量里一半成功一半失败时，人得知道哪半成过
      for (const x of r.results ?? []) printDecision(x);
      return fail(EXIT.ARGS, r.error);
    }
    for (const x of r.results) printDecision(x);
    const filed = r.results.filter((x) => !x.ok).length;
    if (r.warning) process.stderr.write(`提醒：${r.warning}\n`);
    // 有失败就退 1：脚本里 `mem review accept --ids ...` 拿到 0 就该相信全都进库了
    return filed ? EXIT.ARGS : EXIT.OK;
  }

  return fail(EXIT.ARGS, `mem review ${sub}：只有 list / add / accept / reject / edit / merge / log`);
}

/** 一条决策的人话（accept/edit/merge 成功时带新节点号，失败时说清为什么） */
function printDecision(x) {
  const label = { accept: '收下', reject: '丢掉', edit: '改后收下', merge: '并入' }[x.decision] ?? x.decision;
  if (!x.ok) {
    process.stderr.write(`${x.id}  ${label}失败：${x.error}\n`);
    return;
  }
  if (x.decision === 'reject') {
    process.stdout.write(`${x.id}  ${label}\n`);
    return;
  }
  if (x.decision === 'merge') {
    process.stdout.write(`${x.id}  ${label} ${x.mergedInto} → 新条 ${x.nodeId}（旧条已标失效）\n`);
    return;
  }
  process.stdout.write(`${x.id}  ${label} → ${x.nodeId}${x.edited ? '（正文已改）' : ''}\n`);
}

/** list 里"accept 之后会从哪个号开始"：走 store 的发号规则（不真发号，不出错也无所谓） */
function peekNextNodeIdSimp(root) {
  try {
    const { maxSeq } = loadLibrary(root);
    return `n${maxSeq + 1}`;
  } catch {
    return 'n?';
  }
}

// ── 任务卡（§6：唯一靠纪律的一环，也是最先崩的一环）─────────────────

const TASK_REL = 'work/current-task.md';

/** 读任务卡：不在就返回 null（不是错误 —— 单步任务本来就没有卡） */
function readTaskFile(root) {
  const p = join(root, TASK_REL);
  if (!existsSync(p)) return null;
  let mtimeMs = null;
  try {
    mtimeMs = statSync(p).mtimeMs;
  } catch {
    mtimeMs = null;
  }
  return { path: p, text: readFileSync(p, 'utf8'), mtimeMs };
}

function cmdReadTask(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const t = readTaskFile(root);
  if (!t) {
    return fail(
      EXIT.ARGS,
      `没有任务卡：${join(root, TASK_REL)}\n` +
        '多步任务靠这张卡活着（改到哪个文件、上一句「那个」指什么）。先写：\n' +
        '  mem task set --goal "要办成什么样" --step "第几步/在做什么" --next "具体动作"',
    );
  }
  process.stdout.write(t.text.endsWith('\n') ? t.text : `${t.text}\n`);
  return EXIT.OK;
}

function cmdTask(argv) {
  const { flags, cmd } = parseArgv(argv);
  if (cmd && cmd !== 'set') return fail(EXIT.ARGS, `mem task ${cmd}：只有 set。用法：mem task set --goal T --step S --next N`);
  const root = resolveRoot(flags);
  const cfg = loadConfig(root);

  let md;
  try {
    md = renderTaskCard(flags, localIso());
  } catch (e) {
    // 「下一步不许留空」是规格硬要求（§6），不是参数小毛病 —— 空着它就等于没写
    return fail(EXIT.ARGS, `${e.message}\n用法：mem task set --goal T --step S --next N [--block E] [--pitfall P]`);
  }
  mkdirSync(join(root, 'work'), { recursive: true });
  writeFileSync(join(root, TASK_REL), md, 'utf8');

  const body = compressTaskCard(md);
  const n = [...body].length;
  const over = n > cfg.task.maxChars ? `　⚠️ 超了 ${n - cfg.task.maxChars} 字，注入时会被砍` : '';
  process.stdout.write(`任务卡已更新：${TASK_REL}\n注入段 ${n} 字（上限 ${cfg.task.maxChars}）${over}\n`);
  return EXIT.OK;
}

// ── stat / doctor ────────────────────────────────────────────

const KB = (bytes) => (bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`);

const fileSize = (p) => {
  try {
    return statSync(p).size;
  } catch {
    return 0;
  }
};

/** 人话的相对时间：只给量级，不装精确 */
function ago(ms) {
  if (!Number.isFinite(ms)) return '?';
  const d = Date.now() - ms;
  if (d < 60_000) return '刚刚';
  if (d < 3600_000) return `${Math.floor(d / 60_000)} 分钟前`;
  if (d < 86400_000) return `${Math.floor(d / 3600_000)} 小时前`;
  return `${Math.floor(d / 86400_000)} 天前`;
}

function cmdStat(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  loadConfig(root); // 配置错在这里就该报，而不是等 stat 输出一堆半对的东西
  const { items, bad } = loadLibrary(root);

  const live = items.filter((it) => !it.dead);
  const dead = items.length - live.length;
  const byKind = {};
  for (const it of live) byKind[it.kind] = (byKind[it.kind] ?? 0) + 1;

  const nodesRel = 'nodes/nodes.jsonl';
  const tombRel = 'nodes/tombstones.jsonl';
  const logsDir = join(root, 'logs');
  let logFiles = [];
  try {
    logFiles = readdirSync(logsDir).filter((f) => /^inject-\d{6}\.jsonl$/.test(f));
  } catch {
    logFiles = [];
  }
  const logLines = logFiles.reduce((s, f) => {
    try {
      return s + readFileSync(join(logsDir, f), 'utf8').split('\n').filter(Boolean).length;
    } catch {
      return s;
    }
  }, 0);

  let last = null;
  for (const it of live) {
    const t = Date.parse(it.created);
    if (Number.isFinite(t) && (!last || t > last.t)) last = { t, it };
  }
  const maxSeq = items.reduce((m, it) => {
    const n = Number(String(it.id ?? '').replace(/^n/, ''));
    return Number.isFinite(n) && n > m ? n : m;
  }, 0);

  const out = [`库：${root}`, `节点：活 ${live.length} / 死 ${dead} / 共 ${items.length}${bad.length ? `（另有 ${bad.length} 行坏数据）` : ''}`];
  const kinds = ['work', 'life', 'style', 'skill'];
  const row = kinds.filter((k) => byKind[k]).map((k) => `${KIND_LABEL[k] ?? k} ${byKind[k]}`);
  if (row.length) out.push(`  ${row.join('　')}`);
  out.push(
    `体积：${nodesRel} ${KB(fileSize(join(root, nodesRel)))}｜${tombRel} ${KB(fileSize(join(root, tombRel)))}｜` +
      `注入日志 ${logFiles.length} 个文件 ${logLines} 行 ${KB(logFiles.reduce((s, f) => s + fileSize(join(logsDir, f)), 0))}`,
  );
  out.push(last ? `最后写入：${last.it.id} ${last.it.created}（${ago(last.t)}）` : '最后写入：还没有');
  out.push(`下一个 id：n${maxSeq + 1}`);

  const t = readTaskFile(root);
  if (!t) out.push('任务卡：没有（多步任务会失忆）');
  else {
    const stale = taskStale(t.mtimeMs, Date.now(), 24);
    out.push(`任务卡：${TASK_REL} ${ago(t.mtimeMs)}更新${stale ? '　⚠️ 可能过期' : ''}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
  return EXIT.OK;
}

const MARK = { ok: '✓', warn: '!', fail: '✗' };

function cmdDoctor(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const cfg = loadConfig(root);
  const nodesDir = join(root, 'nodes');
  const results = [];

  const lockRep = staleReport(nodesDir, { staleMs: cfg.lock.staleMs });
  results.push(checkLock(lockRep));
  if (flags.fix && lockRep.deletable) {
    // --fix 只做这一件事：断一把确定已死的锁。索引不修（重建）、节点不修（只追加）
    breakStaleLock(nodesDir, { staleMs: cfg.lock.staleMs });
    results.push({ name: 'fix', status: OK, detail: '已断残留锁（只删了锁目录，没动任何数据）' });
  } else if (flags.fix) {
    results.push({ name: 'fix', status: OK, detail: '没有可修的东西（当前锁不满足残留判定的全部条件）' });
  }

  const { items, bad } = loadLibrary(root);
  const idx = buildIndex(items, bm25Options(cfg));
  results.push(checkIndex(verifyIndex(idx)));
  results.push(checkOrphanSources(items, (s) => existsSync(resolve(root, s)) || existsSync(resolve(s)), cfg.sourceRoots));
  results.push(checkDupIds(items));
  if (bad.length) {
    results.push({ name: 'parse', status: 'warn', detail: `${bad.length} 行坏数据被跳过（节点文件只追加，坏行不会自己好）` });
  }

  const t = readTaskFile(root);
  results.push(
    checkTask(
      !!t,
      t?.mtimeMs,
      Date.now(),
      cfg.task.staleHours,
      t ? taskStale(t.mtimeMs, Date.now(), cfg.task.staleHours) : false,
      t ? ago(t.mtimeMs) : '',
    ),
  );

  const sum = summarize(results);
  const head = sum.status === FAIL ? `有 ${sum.fails} 项需要动手` : sum.warns ? `${sum.warns} 项提醒，不影响使用` : '全部正常';
  const out = [`体检：${root}（${sum.total} 项 · ${head}）`];
  const width = Math.max(...results.map((r) => r.name.length));
  for (const r of results) out.push(`  ${MARK[r.status] ?? '?'} ${r.name.padEnd(width)}  ${r.detail}`);
  if (sum.status === FAIL) out.push('', '有 ✗ 的项属于数据层问题，别在它上面继续写。');
  process.stdout.write(`${out.join('\n')}\n`);
  return sum.status === FAIL ? EXIT.CORRUPT : EXIT.OK;
}

/** 手动压缩：无条件重建并落盘。§4.3.3④ 里它是「手动压缩 + doctor 修复」，不是「不跑就会坏」。 */
function cmdReindex(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const cfg = loadConfig(root);

  const before = existsSync(lexiconPathOf(root)) ? statSync(lexiconPathOf(root)).size : 0;
  const { items, bad } = loadLibrary(root);
  const index = buildIndex(items, bm25Options(cfg));
  const bytes = writeSnapshot(lexiconPathOf(root), snapshotOf(index));

  const dead = index.dead.size;
  // 小库的索引不到 1 KB —— 显示 "0 KB" 会让人以为没写成，这里给字节数
  const size = bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(0)} KB`;
  process.stdout.write(`已重建索引：${index.size} 条（活 ${index.N}，死 ${dead}）· ${index.postings.size} 个词项 · ${size}\n`);
  process.stdout.write(
    `水位线 ${index.watermarkSeq}${before ? `（上一份 ${before < 1024 ? `${before} B` : `${(before / 1024).toFixed(0)} KB`}）` : '（首次落盘）'}\n`,
  );
  if (bad.length) process.stderr.write(`警告：跳过 ${bad.length} 行坏数据（它们不进索引，坏行不会自己好）\n`);
  return EXIT.OK;
}

/**
 * 归档：把「已死且够老」的行从 nodes.jsonl 挪进 nodes/archive-YYYYMM.jsonl。
 *
 * 顺序是刻意的：**先写 archive，再原子重写 nodes**。反过来的话，崩在中间就是「删了没备份」；
 * 这个顺序崩在中间只会留下一份重复拷贝 —— 可检测（doctor 的 dupId）、可重跑（archive 里已有的 id 跳过）。
 * 行文本原样搬，一个字节都不重新序列化（附录 D 第 5 条）。
 */
function cmdArchive(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const days = numFlag(flags['older-than']) ?? 30;
  const dryRun = Boolean(flags['dry-run']);

  const { items } = loadLibrary(root);
  const now = Date.now();
  const cutoff = now - days * 86400000;

  const targets = new Map(); // id -> created
  for (const it of items) {
    if (!it.dead) continue;
    const t = it.created ? Date.parse(it.created) : NaN;
    if (!Number.isFinite(t) || t > cutoff) continue;
    targets.set(it.id, it.created);
  }

  if (!targets.size) {
    process.stdout.write(`没有可归档的条目（已死且超过 ${days} 天的：0 条）\n`);
    return EXIT.OK;
  }

  if (dryRun) {
    process.stdout.write(`将归档 ${targets.size} 条（--dry-run，什么都没动）\n`);
    return EXIT.OK;
  }

  // 按条目 created 的月份分桶 —— 稳定、可预期，重跑不会把上个月的东西倒进这个月
  const buckets = new Map(); // yyyymm -> [id]
  for (const [id, created] of targets) {
    const m = String(created ?? '').slice(0, 7).replace('-', '');
    if (!/^\d{6}$/.test(m)) continue;
    if (!buckets.has(m)) buckets.set(m, []);
    buckets.get(m).push(id);
  }

  // 先把 nodes.jsonl 扫一遍，看**真有哪几行可搬**。
  // 光看 targets 不够：已经搬进 archive 的条目仍然读得到（那是好事），但它们已经不在 nodes.jsonl 里了，
  // 这时候该报「无事可做」，而不是「已归档 0 条」。
  const nodesPath = join(root, 'nodes', 'nodes.jsonl');
  const raw = existsSync(nodesPath) ? readFileSync(nodesPath, 'utf8') : '';
  const lines = raw.split('\n');

  const keep = [];
  const moved = new Map(); // yyyymm -> [line]
  let movedCount = 0;

  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    const m = /"id"\s*:\s*"(n\d+)"/.exec(t);
    const id = m?.[1];
    if (id && targets.has(id)) {
      const ym = String(targets.get(id) ?? '').slice(0, 7).replace('-', '');
      if (/^\d{6}$/.test(ym)) {
        if (!moved.has(ym)) moved.set(ym, []);
        moved.get(ym).push(line); // 原文，不重新序列化
        movedCount += 1;
        continue;
      }
    }
    keep.push(line);
  }

  if (!movedCount) {
    process.stdout.write(`没有可归档的行（已死且超过 ${days} 天的条目，nodes.jsonl 里一条都没有）\n`);
    return EXIT.OK;
  }

  // 1) 先写 archive（已有 id 跳过，保证重跑幂等）
  const wrote = [];
  for (const [ym, ls] of moved) {
    const rel = `nodes/archive-${ym}.jsonl`;
    const p = join(root, rel);
    const existing = existsSync(p) ? readFileSync(p, 'utf8').split('\n') : [];
    const have = new Set();
    for (const l of existing) {
      const m = /"id"\s*:\s*"(n\d+)"/.exec(l);
      if (m) have.add(m[1]);
    }
    const add = ls.filter((l) => {
      const m = /"id"\s*:\s*"(n\d+)"/.exec(l);
      return m && !have.has(m[1]);
    });
    if (add.length) appendFileSync(p, `${add.join('\n')}\n`, 'utf8');
    wrote.push(`${rel} +${add.length}`);
  }

  // 2) 再原子重写 nodes.jsonl
  const tmp = `${nodesPath}.tmp-${process.pid}`;
  writeFileSync(tmp, keep.length ? `${keep.join('\n')}\n` : '', 'utf8');
  try {
    renameSync(tmp, nodesPath);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 清理失败不该盖住真正的原因 */
    }
    throw e;
  }

  process.stdout.write(`已归档 ${movedCount} 条（已死且超过 ${days} 天），nodes.jsonl 剩 ${keep.length} 行\n`);
  for (const w of wrote) process.stdout.write(`  → ${w}\n`);
  process.stdout.write('提示：条目没丢，只是换了文件；需要时跑 mem reindex 重建索引。\n');
  return EXIT.OK;
}

/**
 * mem layers —— 热/冷分层的门面（机制在 src/layers.mjs）。
 *
 * 三个子命令刻意都很薄：这一层现在**只做搬家**，不做决策。
 * "哪个该下沉"的判据要 usegate 数据（被注入过几次、被真用上几次），
 * 那是并行在做的另一件事 —— 见 src/layers.mjs 文件头那段说明。
 * 所以这里不提供 `layers auto`，也不拿时间/分数猜：猜出来的下沉比不下沉更糟
 * （把真在用的记忆挪下去，等于让模型失忆，而且看不出来是哪一步干的）。
 */
/**
 * `mem digest` —— 记忆整理中间层（日报 → 隔天确认 → 补入）。
 *
 * 这一层的全部意义是**不让自动整理直接改库**：库是只追加的，"标死"一次判断错误
 * 就是永久污染。所以自动整理只产出建议，隔一天没人反对才执行。三道闸在
 * src/apply.mjs 的头注里逐条解释，这里只说 CLI 的约定。
 *
 * 六种用法（都不带位置参数，全靠开关）：
 *   无开关            生成今天的日报（已存在且没被 applied 就覆盖）
 *   --show            打印人读版（默认今天，--date 指定）
 *   --apply           应用"昨天及更早"的 pending 项（--dry-run 只看不动）
 *   --reject --id X   否决某一项（--all 否决整份）
 *   --log             看执行流水（applied.jsonl）
 */
function cmdDigest(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const cfg = loadConfig(root);

  const dateArg = typeof flags.date === 'string' ? flags.date : null;
  if (dateArg && !parseDateKey(dateArg)) {
    return fail(EXIT.ARGS, `--date 要 YYYYMMDD（如 20261128），收到：${dateArg}`);
  }

  // ── --log ──
  if (flags.log) {
    const rows = readAppliedLog(root, { limit: numFlag(flags.n) ?? 50 });
    if (!rows.length) {
      process.stdout.write('还没有执行记录（' + APPLIED_REL + ' 不存在或为空）\n');
      return EXIT.OK;
    }
    for (const r of rows) {
      if (r.kind === 'rolledBack') {
        process.stdout.write(`${r.at}  回滚  ${r.date}  ${r.items?.length ?? 0} 项  原因：${r.reason}\n`);
      } else {
        process.stdout.write(`${r.at}  执行  ${r.date}  ${r.itemId}  ${r.type}/${r.action}  ${r.targets?.length ?? 0} 条\n`);
      }
    }
    return EXIT.OK;
  }

  // ── --reject ──
  if (flags.reject) {
    const date = dateArg ?? yesterdayKey();
    const id = typeof flags.id === 'string' ? flags.id : null;
    if (!flags.all && !id) {
      return fail(EXIT.ARGS, '用法：mem digest --reject --id dup-001 [--date YYYYMMDD]\n'
        + '      mem digest --reject --all [--date YYYYMMDD]   （否决整份）');
    }
    const r = rejectItem(root, date, id, { all: !!flags.all, note: typeof flags.note === 'string' ? flags.note : null });
    if (!r.ok) return fail(EXIT.ARGS, r.error);
    process.stdout.write(`已否决 ${date} 的 ${r.itemId}${flags.all ? '（整份）' : ''}\n`);
    process.stdout.write('  这只是把 status 改成 rejected，日报本身留着 —— 下次 --apply 会跳过它。\n');
    return EXIT.OK;
  }

  // ── --apply ──
  if (flags.apply) {
    const now = new Date();
    // 不给 --date 时，应用**所有**早于今天的 pending 日报（最新在前），
    // 而不是只应用昨天那一份 —— 隔了三天回来的人不该只补上一天。
    const dates = dateArg ? [dateArg] : pendingDatesBefore(root, now);
    if (!dates.length) {
      process.stdout.write('没有可以应用的日报（只应用日期早于今天的；今天生成的必须等明天）\n');
      return EXIT.OK;
    }
    let worst = EXIT.OK;
    for (const date of dates) {
      const r = applyDigest(root, date, {
        dryRun: !!flags['dry-run'],
        tolerance: cfg.review.top1Tolerance,
        snapshot: !flags['no-snapshot'],
        now,
      });
      process.stdout.write(formatApplyResult(r, date, !!flags['dry-run']));
      if (r.refused === 'gate1') worst = EXIT.ARGS; // 闸一拒绝 = 用法层面的问题，不是内部错误
      else if (r.ok === false && r.rolledBack) worst = EXIT.CORRUPT; // 回滚 = 数据层出过问题，要人看
      else if (r.ok === false && worst === EXIT.OK) worst = EXIT.CORRUPT;
    }
    return worst;
  }

  // ── --show ──
  if (flags.show) {
    const date = dateArg ?? dateKey();
    const digest = readDigest(root, date);
    if (!digest) {
      return fail(EXIT.ARGS, `没有 ${date} 的日报（连 memory/review/${date}.json 都不存在）\n`
        + `  先生成：mem digest${date === dateKey() ? '' : `  ← 生成的是今天的，要看历史得用 --date`}`);
    }
    process.stdout.write(formatDigest(digest));
    if (digest.rejected) process.stdout.write(`\n⚠️ 这份日报被整份否决了（${digest.rejectedAt ?? '?'}）\n`);
    return EXIT.OK;
  }

  // ── 默认：生成今天的日报 ──
  const now = new Date();
  const date = dateKey(now);
  const existing = readDigest(root, date);
  // 已经执行过的日报不许被覆盖：applied.jsonl 里记着"改了什么"，而覆盖会让那份记录
  // 对不上——下次 apply 会拿着改了号的东西再去执行一遍。
  if (existing && existing.items.some((x) => x.status === 'applied' || x.status === 'rolledBack')) {
    return fail(EXIT.ARGS,
      `${date} 的日报已经执行过一部分，不再覆盖（否则 applied.jsonl 会对不上）。\n`
      + `  真要从头再来：mem digest --drop --date ${date} 之后重新跑（注意那会丢掉执行痕迹）`);
  }

  const digest = buildDigest(root, { now, maxOrphanItems: cfg.review.maxOrphanItems, sourceRoots: cfg.sourceRoots });
  const p = writeDigest(root, digest);
  const s = digest.stats;
  process.stdout.write(`日报 ${digest.date} → ${p}\n`);
  process.stdout.write(
    `  活节点 ${s.nodes} 条 → 建议 ${digest.items.length} 项：`
    + `${s.auto} 项隔天自动执行，${s.review} 项需要人判\n`,
  );
  if (s.dupGroups) process.stdout.write(`  重复 ${s.dupGroups} 组 / 过期候选 ${s.staleCandidates} 条 / 孤儿 ${s.orphans} 条 / 噪声候选 ${s.noiseCandidates} 条\n`);
  process.stdout.write('  看人读版：mem digest --show　应用（明天起）：mem digest --apply\n');
  return EXIT.OK;
}

/** 昨天的 dateKey（`--reject` 不给 --date 时的默认目标：人总是对着昨天那份说话） */
function yesterdayKey(now = new Date()) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return dateKey(d);
}

/**
 * 列出所有"日期早于今天、且还有 pending 项"的日报，**新的在前**。
 *
 * 为什么不是"只看昨天"：隔了周末回来的人有 2-3 份日报等着，
 * 只应用昨天那份等于把更早的那几份静默丢掉（它们还躺在磁盘上，但永远不会被执行，
 * 而人会以为"跑过 apply 了就是都处理了"）。
 */
function pendingDatesBefore(root, now = new Date()) {
  const today = dateKey(now);
  const dir = join(root, 'review');
  let names = [];
  try {
    names = readdirSync(dir).filter((f) => /^\d{8}\.json$/.test(f));
  } catch {
    return [];
  }
  const out = [];
  for (const f of names.sort()) {
    const date = f.slice(0, 8);
    if (date >= today) continue; // 闸一：今天及以后的一律不进
    const d = readDigest(root, date);
    if (!d) continue;
    if (d.rejected === true) continue;
    if ((d.items ?? []).some((x) => x.status === 'pending' && !x.needsReview)) out.push(date);
  }
  return out.reverse();
}

/** apply 结果的人读格式 */
function formatApplyResult(r, date, dryRun) {
  const out = [];
  if (r.refused) {
    out.push(`✗ ${date} 拒绝：${r.reason}`);
    return `${out.join('\n')}\n`;
  }
  if (dryRun) {
    out.push(`试运行 ${date}：会执行 ${r.wouldApply.length} 项（一个字节都没动）`);
    for (const x of r.wouldApply) out.push(`  ${x.id}  ${x.type}/${x.action}  ${x.targets} 条`);
    if (r.skipped?.length) out.push(`  跳过 ${r.skipped.length} 项（被闸二挡下）`);
    return `${out.join('\n')}\n`;
  }
  out.push(`${r.ok ? '✓' : '✗'} 应用 ${date}：执行 ${r.applied} 项${r.failed?.length ? `，失败 ${r.failed.length} 项` : ''}${r.skipped?.length ? `，跳过 ${r.skipped.length} 项` : ''}`);
  if (r.snapshot?.name) out.push(`  快照：${r.snapshot.name}${r.snapshot.skipped ? '（24 小时内已有，复用）' : ''}`);
  else if (r.snapshot?.error) out.push(`  快照失败：${r.snapshot.error}（操作级回滚仍然可用）`);
  if (r.before && r.after) {
    out.push(
      `  体检：提醒 ${r.before.warns} → ${r.after.warns}，失败 ${r.before.fails} → ${r.after.fails}　`
      + `基线 Top-1：${r.before.top1 ?? '?'}% → ${r.after.top1 ?? '?'}%`,
    );
  }
  // 一项都没执行时闸三没东西可验 —— 印一个 "闸三：?" 会让人以为闸坏了
  if (r.applied > 0) out.push(`  闸三：${r.verdict?.reason ?? '?'}`);
  if (r.rolledBack) {
    out.push(`  已自动回滚（救回 ${r.rollback?.revived?.length ?? 0} 条，改回标注 ${r.rollback?.annotated?.length ?? 0} 条）`);
  }
  for (const f of r.failed ?? []) out.push(`  失败 ${f.id}：${f.error}`);
  return `${out.join('\n')}\n`;
}

/**
 * `mem snapshot` —— 打快照 / 列 / 校验 / 恢复。
 *
 * 快照是**独立于操作的回滚点**：applyDigest 的整批回滚只救一次整理，
 * 救不了"每天改一点点、三个月后库已经面目全非"。那种情况没有任何
 * "变差的那一天"可以回滚到，只能回到一个按时间排的回滚点。
 */
function cmdSnapshot(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const cfg = loadConfig(root);
  const name = typeof flags.restore === 'string' ? flags.restore : null;

  // ── --list ──
  if (flags.list) {
    const snaps = listSnapshots(root);
    if (!snaps.length) {
      process.stdout.write(`还没有快照（${snapshotsRootOf(root)}）\n  打一份：mem snapshot\n`);
      return EXIT.OK;
    }
    process.stdout.write(`快照 ${snaps.length} 份（新的在前）　${snapshotsRootOf(root)}\n`);
    for (const s of snaps) {
      const m = snapshotSummary(s);
      const bad = s.error ? `  ⚠️ ${s.error}` : '';
      process.stdout.write(
        `  ${m.name}  ${fmtBytes(m.bytes)}  活节点 ${m.nodes ?? '?'}  `
        + `${m.why}${m.top1 != null ? `  Top-1 ${m.top1}%` : ''}${bad}\n`,
      );
    }
    return EXIT.OK;
  }

  // ── --verify ──
  if (flags.verify) {
    const target = typeof flags.verify === 'string' ? flags.verify : latestSnapshot(root)?.name;
    if (!target) return fail(EXIT.ARGS, '还没有任何快照可以校验');
    const v = verifySnapshot(root, target);
    if (v.ok) {
      process.stdout.write(`✓ ${target} 校验通过（${v.checked} 个文件的 sha256 都对）\n`);
      return EXIT.OK;
    }
    process.stdout.write(`✗ ${target} 校验没过：\n`);
    for (const p of v.problems) process.stdout.write(`  ${p.file}：${p.error}\n`);
    return EXIT.CORRUPT;
  }

  // ── --restore ──
  if (name) {
    const r = restoreSnapshot(root, name, { yes: !!flags.yes, now: new Date() });
    if (!r.ok) return fail(EXIT.CORRUPT, `恢复失败：${r.error}`);
    if (r.dryRun) {
      process.stdout.write(`试运行：将从 ${name} 恢复（没加 --yes，一个字节都没动）\n`);
      process.stdout.write(`  会覆盖 ${r.willWrite.length} 个文件：\n`);
      for (const w of r.willWrite) {
        process.stdout.write(`    ${w.rel}  ${fmtBytes(w.currentBytes)} → ${fmtBytes(w.bytes)}\n`);
      }
      process.stdout.write(`\n确定要覆盖就加 --yes：mem snapshot --restore ${name} --yes\n`);
      process.stdout.write('（加 --yes 之后会先把**当前**状态打一份 before-restore 快照，所以恢复本身也能撤销）\n');
      return EXIT.OK;
    }
    process.stdout.write(`✓ 已从 ${name} 恢复（写了 ${r.written.length} 个文件）\n`);
    if (r.beforeSnapshot?.name) {
      process.stdout.write(`  恢复前的状态已存成 ${r.beforeSnapshot.name}（要退回去就 --restore 它）\n`);
    }
    if (r.baseline) {
      process.stdout.write(`  基线 Top-1：${r.baseline.top1 ?? '?'}%（${r.baseline.total ?? '?'} 条）\n`);
    }
    // 恢复之后顺手把体检结果打出来 —— 恢复是危险操作，做完要看一眼
    if (r.health?.ok) {
      process.stdout.write(`  体检：提醒 ${r.health.warns} 项，失败 ${r.health.fails} 项${r.health.fails ? '　⚠️ 有失败项，别在它上面继续写' : ''}\n`);
    } else {
      process.stdout.write(`  体检跑不出来：${r.health?.error ?? '?'}\n`);
    }
    return r.baseline?.top1 == null ? EXIT.CORRUPT : EXIT.OK;
  }

  // ── 默认：打一份 ──
  if (!cfg.snapshot.enabled) {
    process.stdout.write('快照功能被配置关掉了（snapshot.enabled: false）——什么都没做\n');
    return EXIT.OK;
  }
  const r = makeSnapshot(root, {
    now: new Date(),
    minIntervalHours: flags.force ? 0 : cfg.snapshot.minIntervalHours,
    keepDays: cfg.snapshot.keepDays,
    keepWeekly: cfg.snapshot.keepWeekly,
    prune: !flags['no-prune'],
  });
  if (!r.ok) return fail(EXIT.CORRUPT, `快照失败：${r.error}`);
  if (r.skipped) {
    process.stdout.write(`跳过：${r.reason}\n  已有：${r.name}\n`);
    return EXIT.OK;
  }
  const m = r.manifest;
  process.stdout.write(
    `✓ 快照 ${r.name}　${fmtBytes(m.totalBytes)}　活节点 ${m.counts.live ?? '?'} 条`
    + `${m.counts.dead ? `（死 ${m.counts.dead}）` : ''}\n`,
  );
  process.stdout.write(`  ${r.dir}\n`);
  if (m.baseline?.top1 != null) process.stdout.write(`  基线 Top-1：${m.baseline.top1}%（${m.baseline.total} 条）\n`);
  if (r.pruned?.length) process.stdout.write(`  按保留策略清掉 ${r.pruned.length} 份旧快照：${r.pruned.slice(0, 5).join('、')}${r.pruned.length > 5 ? ' …' : ''}\n`);
  return EXIT.OK;
}

/**
 * mem layers —— 热/冷分层的门面（机制在 src/layers.mjs）。
 *
 * 三个子命令刻意都很薄：这一层现在**只做搬家**，不做决策。
 * "哪个该下沉"的判据要 usegate 数据（被注入过几次、被真用上几次），
 * 那是并行在做的另一件事 —— 见 src/layers.mjs 文件头那段说明。
 * 所以这里不提供 `layers auto`，也不拿时间/分数猜：猜出来的下沉比不下沉更糟
 * （把真在用的记忆挪下去，等于让模型失忆，而且看不出来是哪一步干的）。
 */
function cmdLayers(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const sub = String([cmd, ...rest].filter((x) => typeof x === 'string' && x).join(' ')).trim();
  const root = resolveRoot(flags);

  if (!sub || sub === 'help') {
    return fail(EXIT.ARGS,
      '用法：mem layers hot | demote --ids n0100,n0200 | cold [--month 202611]\n'
      + '  hot     打印热层 work/hot.md\n'
      + '  demote  把热层里的条目挪进冷层（只搬位置，节点还在库里）\n'
      + '  cold    列出某月冷层文件');
  }

  if (sub === 'hot') {
    const maxChars = numFlag(flags['max-chars']) ?? DEFAULT_HOT_MAX_CHARS;
    const r = readHot(root, maxChars);
    if (!r.ok) return fail(EXIT.UNAVAILABLE, `热层读不出来：${r.error}`);
    if (!r.text) {
      process.stdout.write(`热层是空的：${HOT_REL} 不存在或没有内容。\n`);
      process.stdout.write('这是正常的起点 —— 热层不是自动建的，想让哪几条常驻就写进去。\n');
      return EXIT.OK;
    }
    process.stdout.write(r.text.endsWith('\n') ? r.text : `${r.text}\n`);
    if (r.truncated) {
      // 截断信息走 stderr：`mem layers hot > x.md` 拿到的应该是干净的热层内容
      process.stderr.write(
        `（超出 ${maxChars} 字上限：显示 ${r.chars}/${r.totalChars} 字，截掉 ${r.dropped.split('\n').filter((l) => l.trim()).length} 行\n`
        + '  为什么按行截而不是按字截：半个句子的记忆比少一条更难读。用 --max-chars 或 --full 看全部）\n',
      );
      if (flags.full) process.stderr.write(`${r.dropped}\n`);
    }
    return EXIT.OK;
  }

  if (sub === 'demote') {
    const raw = flags.ids;
    if (!raw || raw === true) {
      return fail(EXIT.ARGS, '缺 --ids。例：mem layers demote --ids n0100,n0200');
    }
    const ids = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
    const bad = ids.filter((id) => !/^n\d+$/.test(id));
    if (bad.length) return fail(EXIT.ARGS, `id 形如 n0100，收到：${bad.join(', ')}`);

    const r = demote(root, ids, { date: flags.date, dryRun: Boolean(flags['dry-run']) });
    if (!r.ok) return fail(EXIT.CORRUPT, `下沉失败：${r.error}`);
    if (r.dryRun) {
      process.stdout.write(`将下沉 ${r.moved.length} 条（--dry-run，什么都没动）：${r.moved.join(' ')}\n`);
      if (r.notFound.length) process.stdout.write(`不在热层里（跳过）：${r.notFound.join(' ')}\n`);
      return EXIT.OK;
    }
    if (!r.moved.length) {
      process.stdout.write(`热层里没有这些 id：${r.notFound.join(' ') || '（空）'}\n`);
      process.stdout.write('提示：热层条目格式是「- [n0100] 正文」，mem layers hot 看现在有什么。\n');
      return EXIT.OK;
    }
    process.stdout.write(`已下沉 ${r.moved.length} 条到冷层：${r.moved.join(' ')}\n`);
    for (const f of r.coldFiles) process.stdout.write(`  → ${f}\n`);
    if (r.notFound.length) process.stdout.write(`不在热层里（跳过）：${r.notFound.join(' ')}\n`);
    process.stdout.write('提示：节点仍在 nodes.jsonl 里，检索照样找得到；下沉只影响注入面。\n');
    return EXIT.OK;
  }

  if (sub === 'cold') {
    const r = listCold(root, flags.month);
    if (!r.ok) return fail(EXIT.UNAVAILABLE, `冷层读不出来：${r.error}`);
    if (!r.files.length) {
      process.stdout.write(`${r.month} 没有冷层文件（${coldDir(root, r.month)}）\n`);
      const m = coldMonths(root);
      if (m.months.length) process.stdout.write(`有数据的月份：${m.months.join(' ')}\n`);
      return EXIT.OK;
    }
    let totalItems = 0;
    let totalChars = 0;
    const lines = r.files.map((f) => {
      totalItems += f.items;
      totalChars += f.chars;
      return `  ${f.name}  ${String(f.items).padStart(3)} 条  ${String(f.chars).padStart(5)} 字`;
    });
    process.stdout.write(`${r.month} 冷层：${r.files.length} 个文件，${totalItems} 条，${totalChars} 字\n`);
    process.stdout.write(`${lines.join('\n')}\n`);

    // --raw N：把最近 N 个文件的内容直接打出来（"需要时 recall"的那个 recall）
    const rawN = numFlag(flags.raw);
    if (rawN && rawN > 0) {
      for (const f of r.files.slice(-rawN)) {
        process.stdout.write(`\n===== ${f.name} =====\n`);
        try {
          process.stdout.write(readFileSync(f.path, 'utf8'));
        } catch (e) {
          process.stderr.write(`（${f.name} 读不出来：${e?.message ?? e}）\n`);
        }
      }
    }
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, `mem layers ${sub}：只有 hot / demote / cold`);
}

/**
 * mem opening —— 首轮整块注入（2026-11-29）
 *
 * 三个用法，刻意都很薄：
 *   · 不带 flag          → 出这个会话的首轮块（**判 + 记一起做**，与 openingBlock 同一个入口）
 *   · --reset            → 清标记（重测；不清就只能等着 7 天后自然过期）
 *   · --status           → 列已标记的会话 + 生效的 opening.*
 *
 * 为什么不在这个子命令里加"每轮检索"：那不是首轮。首轮块回答「我们走到哪了」，
 * 逐轮块回答「这句话让我想起什么」—— 后者是 `mem inject`，一直是它。
 * 两个命令各管一件事，壳那边按位置调（第一轮 opening、之后 inject）。
 */
function cmdOpening(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const cfg = loadConfig(root);

  if (flags.status) {
    const st = openingStatus(root, { cfg });
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(st, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`opening.enabled  ${st.cfg.enabled}\n`);
    process.stdout.write(`opening.owner    ${st.cfg.owner}`);
    // 三档语义必须在这里再讲一遍：这是人唯一会看的地方，而 'both' 的代价
    // （双注入 800 字 × 2）在配置里看不出来。
    process.stdout.write(st.cfg.owner === 'plugin' ? '（插件做，桥接应该关掉开工包 —— 迁移状态）\n'
      : st.cfg.owner === 'bridge' ? '（桥接做，插件不做 —— 默认，等于本功能不存在）\n'
        : '（两边都做 —— ⚠ 只用于对比测试，生产会双注入）\n');
    process.stdout.write(`opening.maxChars ${st.cfg.maxChars}\n`);
    process.stdout.write(`opening.keepDays ${st.cfg.keepDays}\n`);
    if (!st.ok) process.stderr.write(`（标记文件读不出来：${st.error} —— 当作没有标记）\n`);
    if (!st.sessions.length) {
      process.stdout.write(`\n没有已标记的会话（${OPENED_REL} 不存在或为空）。\n`);
      return EXIT.OK;
    }
    process.stdout.write(`\n已标记 ${st.sessions.length} 个会话：\n`);
    for (const s of st.sessions) {
      const age = s.ageDays === null ? '?' : `${s.ageDays} 天前`;
      process.stdout.write(`  ${s.session}  ${s.at || '（无时间）'}  ${age}${s.expired ? '  [超保留期，下次写入时清掉]' : ''}\n`);
      process.stdout.write(`    ${s.marker}\n`);
    }
    return EXIT.OK;
  }

  if (flags.reset) {
    // --session 可有可无：不给就清全部。清全部是"这台机器上的标记我不要了"，
    // 比"逐个删"少一个记漏的机会 —— 重测时人常常已经不记得上次用过哪些 id。
    const r = resetOpened(root, typeof flags.session === 'string' ? flags.session : '');
    if (!r.ok) return fail(EXIT.CORRUPT, `清标记失败：${r.error}`);
    if (!r.removed.length) {
      process.stdout.write('没有匹配的标记（本来就没人开过）。\n');
      return EXIT.OK;
    }
    process.stdout.write(`已清掉 ${r.removed.length} 个会话的标记：${r.removed.join(', ')}\n`);
    process.stdout.write('下次 mem opening 会重新当首轮（会再注入一次 800 字，这是预期的）。\n');
    return EXIT.OK;
  }

  // 不给 --session 时：退到"已标记的会话里最近那一个"。
  // 为什么是这个退法而不是报错 —— 调试时人常常刚跑过一轮，手上没有 id
  // （桥接用的是 private:100000001 这种，谁也背不下来）。退到最近一个能直接复现，
  // 而"最近的那一个"恰恰就是刚才那轮。**一个标记都没有时仍然报错**：
  // 那时候猜不出任何会话，硬编一个 'default' 只会让 --reset 清错东西。
  let session = typeof flags.session === 'string' ? flags.session : '';
  if (!session) {
    const st = openingStatus(root, { cfg });
    const last = st.sessions.filter((s) => s.at).sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
    if (!last) {
      return fail(EXIT.ARGS,
        '缺 --session <id>（还没有任何已标记的会话可以退回来）\n'
        + '例：mem opening --session private:100000001\n'
        + '    mem opening --status   看看都有哪些会话\n'
        + '    mem opening --reset --session <id>   清标记重测');
    }
    session = last.session;
    process.stderr.write(`（没给 --session，用最近标记过的那个：${session}）\n`);
  }

  // --context：把"最近一段上下文"从文件读进来当防重复的证据。
  // 为什么走文件而不是 flag 值：上下文动辄几万字，塞进命令行会超长、还会被 shell 拆坏。
  // 读不到就直接退 1 —— 这是"我要求你做一项检查却没做成"，属于显式要求没兑现。
  let context = '';
  if (typeof flags.context === 'string') {
    try {
      context = readFileSync(resolve(flags.context), 'utf8');
    } catch (e) {
      return fail(EXIT.ARGS, `--context 读不出来：${flags.context}（${e?.message ?? e}）`);
    }
  }

  const r = openingBlock(root, session, {
    cfg,
    role: typeof flags.role === 'string' ? flags.role : '',
    context,
    // --reset 已经单独处理了；这里只留一个"看它会给什么但别记"的调试开关，
    // 重测时用它，就不必每看一次清一次标记。
    mark: !flags['no-mark'],
  });

  if (flags.json) {
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return EXIT.OK;
  }

  if (r.warn) process.stderr.write(`⚠ ${r.warn}\n`);

  if (!r.first) {
    // 不是首轮时的输出必须说清**为什么**：只有一句"没有"，人就没法判断
    // 是配置挡了、还是真开过了 —— 而这正是迁移期最常要回答的问题。
    const why = {
      'no-session': '没给会话 id',
      disabled: 'opening.enabled = false（插件不做）',
      'owner-bridge': 'opening.owner = bridge（桥接负责首轮，插件让路）',
      'bridge-in-context': `上下文里已经有桥接的【开工包】，让路（这轮不重复注入）`,
      'already-in-context': `上下文里已经有${OPENING_MARK}，让路`,
      empty: '库是空的（没有任务卡也没有叙事）—— 什么都不会注入，标记也没写',
      'already-opened': '这个会话已经开过了（标记一致）',
    }[r.reason] ?? r.reason;
    process.stderr.write(`（本轮不是首轮：${why}）\n`);
    return EXIT.OK;
  }

  process.stdout.write(`${r.block}\n`);
  process.stderr.write(`（首轮块 ${r.chars} 字：任务卡 ${r.taskChars} 字 + ${r.narration.length} 条叙事；标记已落盘 ${OPENED_REL}）\n`);
  return EXIT.OK;
}

/** 合成语料评测：纯内存，不碰用户数据，不读库目录。 */
function cmdEval(argv) {
  const { flags } = parseArgv(argv);
  const r = runEval({ k: numFlag(flags.k) ?? 8 });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatReport(r)}\n`);
  }
  // **永远退 0**：这是防退化的记分卡，不是闸门。
  // 让它红的事该由 test/eval.test.mjs 里的断言去管，而不是让 CI 里一个分数决定能不能提交。
  return EXIT.OK;
}

/**
 * mem persona —— 多角色（P4-5）：list / presets / get / create / delete。
 *
 * 五个动作都只是 src/personas.mjs 的薄壳：**没有一处自己的判断逻辑**。
 * 为什么不自作聪明：
 *   · 隔离规则（shareFacts）、永久档的位置（personas/<id>/pinned.md）、
 *     口吻提示怎么拼（resolveVoiceHint）、四套预设——MCP、Studio、CLI 三方必须
 *     看到同一份真源。在这里重写一遍，就等于给「同一个角色在三个入口表现不一样」埋种子。
 *   · 所以这个函数的全部工作只有三件：取参数 → 调一次模块 → 按 --json 切输出。
 *
 * `--json` 一律输出**裸数组/裸对象**（`| jq` 与测试的 `.length`/`.some()` 都期望这个形状），
 * 人读的提示（落盘路径、怎么用）全部走 stderr，绝不污染 stdout。
 * @returns {number} 退出码
 */
function cmdPersona(argv) {
  const { cmd, flags, rest } = parseArgv(argv);
  const sub = typeof cmd === 'string' ? cmd : '';
  // 角色 id 走位置参数（`mem persona get coach`）：parseArgv 把第一个裸参数当子命令，
  // 所以它落在 rest[0]；也允许 `--id coach` 这种显式写法。
  const idArg = typeof rest[0] === 'string' ? rest[0] : (typeof flags.id === 'string' ? flags.id : '');
  const root = resolveRoot(flags);
  const usage = '用法：mem persona list [--dir <库根>] [--json]\n'
    + '      mem persona presets [--json]\n'
    + '      mem persona get <id> [--dir <库根>] [--json]\n'
    + '      mem persona create <id> [--name N] [--preset P] [--distill-mode strict|narrative|verbatim] [--isolated] [--user-title U] [--assistant-title A] [--dir <库根>]\n'
    + '      mem persona delete <id> [--dir <库根>]';

  if (sub === 'list') {
    const rows = listPersonas(root);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      return EXIT.OK;
    }
    if (!rows.length) {
      process.stdout.write('还没有角色（连 default 都没读出来 —— 库根可能不对）\n');
      return EXIT.OK;
    }
    for (const p of rows) {
      const scope = p.shareFacts === false ? '独立' : '共享';
      const pinned = Number(p.pinnedChars) > 0 ? `${p.pinnedChars} 字` : '无';
      const distill = p.distillMode && p.distillMode !== 'strict' ? `｜蒸馏 ${p.distillMode}` : '';
      process.stdout.write(`${String(p.id ?? '?')}  ${String(p.name ?? '')}｜记忆${scope}｜预设 ${String(p.voicePreset ?? '')}${distill}｜永久档 ${pinned}\n`);
    }
    return EXIT.OK;
  }

  if (sub === 'presets') {
    const rows = VOICE_PRESETS.map((p) => ({ ...p }));
    if (flags.json) {
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      return EXIT.OK;
    }
    for (const p of rows) {
      const rules = Array.isArray(p.antiAiRules) && p.antiAiRules.length ? `  反 AI 味：${p.antiAiRules.join('、')}` : '';
      process.stdout.write(`${String(p.id)}  ${String(p.label)}｜${String(p.desc ?? '')}\n    节奏：${String(p.rhythmHint ?? '')}${rules}\n`);
    }
    return EXIT.OK;
  }

  if (sub === 'get') {
    const id = normalizePersonaId(idArg);
    if (!id) return fail(EXIT.ARGS, usage);
    const persona = readPersona(root, id);
    // readPersona 对 default 永远给对象、对其余角色缺失给 null —— 这里只在真没有时报错。
    if (!persona) return fail(EXIT.ARGS, `没有这个角色：${id}（用 mem persona list 看现有的）`);
    const pinnedText = readPersonaPinned(root, id);
    const voiceHint = resolveVoiceHint(persona);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ ...persona, pinnedText, voiceHint }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`${persona.id}  ${persona.name}\n`
      + `  称呼：${persona.userTitle} ← 我 / 我 → ${persona.assistantTitle}\n`
      + `  记忆：${persona.shareFacts === false ? '完全独立（全局事实也读不到）' : '共享客观事实（只隔离各角色专属条目）'}\n`
      + `  预设：${persona.voicePreset}${persona.rhythmHint ? `（自己写的节奏：${persona.rhythmHint}）` : ''}\n`
      + `  蒸馏粒度：${persona.distillMode || 'strict'}\n`
      + `  口吻提示：${voiceHint}\n`);
    if (Array.isArray(persona.antiAiRules) && persona.antiAiRules.length) {
      process.stdout.write(`  反 AI 味：${persona.antiAiRules.join('、')}\n`);
    }
    process.stdout.write(pinnedText.trim() ? `\n【永久档】\n${pinnedText.trim()}\n` : '\n（这个角色还没有永久档）\n');
    return EXIT.OK;
  }

  if (sub === 'create') {
    const id = normalizePersonaId(idArg);
    if (!id) {
      return fail(EXIT.ARGS, `角色 id 不合法：只允许小写字母数字开头，含 _ - ，最长 40 位\n${usage}`);
    }
    const str = (v) => (typeof v === 'string' && v.trim() ? v : undefined);
    const preset = str(flags.preset);
    // savePersona 对写错的 preset 是**静默忽略**（不让一个拼错的词盖掉原来那套），
    // 但在 CLI 上静默就成了「命令成功了，效果没变」—— 这里先把话说清。
    if (preset && !VOICE_PRESETS.some((p) => p.id === preset)) {
      return fail(EXIT.ARGS, `不认识的口吻预设：${preset}\n可选：${VOICE_PRESETS.map((p) => p.id).join(' / ')}`);
    }
    const patch = {
      id,
      ...(str(flags.name) ? { name: str(flags.name) } : {}),
      ...(str(flags['user-title']) ? { userTitle: str(flags['user-title']) } : {}),
      ...(str(flags['assistant-title']) ? { assistantTitle: str(flags['assistant-title']) } : {}),
      ...(preset ? { voicePreset: preset } : {}),
      ...(typeof (flags['distill-mode'] ?? flags.distill) === 'string' && String(flags['distill-mode'] ?? flags.distill).trim()
        ? { distillMode: String(flags['distill-mode'] ?? flags.distill).trim().toLowerCase() }
        : {}),
      // --isolated 是「完全独立」：连全局客观事实都不共享。不给就是默认的共享。
      ...(flags.isolated ? { shareFacts: false } : {}),
    };
    const r = savePersona(root, patch);
    if (!r.ok) return fail(EXIT.ARGS, `没建成角色 ${id}：${r.error}`);
    const p = r.persona;
    process.stdout.write(`已保存角色 ${p.id}  ${p.name}\n`);
    process.stderr.write(`（记忆${p.shareFacts === false ? '完全独立' : '共享客观事实'}；预设 ${p.voicePreset}；库根 ${root}）\n`);
    if (p.shareFacts === false) {
      process.stderr.write('（独立角色的记忆只在带 persona:' + p.id + ' 标签时可见 —— 用 mem write --tags 或 MCP 的 personaId 指定）\n');
    }
    return EXIT.OK;
  }

  if (sub === 'delete') {
    const id = normalizePersonaId(idArg);
    if (!id) return fail(EXIT.ARGS, usage);
    const r = deletePersona(root, id);
    if (!r.ok) return fail(EXIT.ARGS, `删不掉 ${id}：${r.error}`);
    process.stdout.write(r.removed ? `已删除角色 ${r.id}\n` : `角色 ${r.id} 本来就没有目录（无事可做）\n`);
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, usage);
}

/**
 * mem exemplar —— 言行示范锚点（P1-3）。
 *
 * 这一层存的是最小样本对「场景 → 对方原话 → 我那次的回法」，不是「你性格温柔」这类自我描述：
 * 描述会被忽略，例子不会。注入侧（plugin/lib/index.js）只在 chat 态摆几条当【说话的样子】。
 *
 * 为什么只有 list / add 两个动作：
 *   它是纯 append 语料 —— 没有 id 段位、没有墓碑、不参与 archive。
 *   要改一条的正确做法是再写一条新的（口气本来就是演进的），删库另说。
 * @returns {number} 退出码
 */
function cmdExemplar(argv) {
  const { cmd, flags } = parseArgv(argv);
  const sub = typeof cmd === 'string' ? cmd : '';
  const root = resolveRoot(flags);
  const personaId = typeof flags.persona === 'string' && flags.persona.trim() ? flags.persona.trim() : undefined;
  const usage = '用法：mem exemplar list [--persona <id>] [--dir <库根>] [--json]\n'
    + '      mem exemplar add --scene <场景> --user <对方> --reply <回法> [--persona <id>] [--tags a,b] [--dir <库根>]';

  if (sub === 'list') {
    const rows = listExemplars(root, personaId ? { personaId } : {});
    if (flags.json) {
      // stdout 保持纯 JSON（`mem exemplar list --json | jq` 要能用），提示一律走 stderr
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
      return EXIT.OK;
    }
    if (!rows.length) {
      process.stdout.write('还没有言行示范锚点（persona/exemplars.jsonl）\n');
      process.stderr.write('加一条：mem exemplar add --scene 被夸 --user "你今天怎么这么乖啊" --reply "那可不，尾巴都要翘起来了"\n');
      return EXIT.OK;
    }
    const lines = rows.map((r) => {
      const tag = Array.isArray(r?.tags) && r.tags.length ? `  [${r.tags.join(',')}]` : '';
      return `${String(r?.id ?? '?')}  ${String(r?.scene ?? '') || '未标注'}｜对方：${String(r?.user ?? '')}｜回：${String(r?.reply ?? '')}${tag}`;
    });
    process.stdout.write(`${lines.join('\n')}\n`);
    return EXIT.OK;
  }

  if (sub === 'add') {
    const str = (v) => (typeof v === 'string' ? v : undefined);
    const user = str(flags.user);
    const reply = str(flags.reply);
    // scene 允许缺（模块里渲染成「未标注」），但 user/reply 是这条锚点的两半，缺一半就没有示范可言。
    if (!user || !reply) {
      return fail(EXIT.ARGS, `缺 --user 或 --reply（示范锚点是「对方这句 → 我那句」的样本对）\n${usage}`);
    }
    const tags = str(flags.tags) ? str(flags.tags).split(',').map((t) => t.trim()).filter(Boolean) : [];
    const r = appendExemplar(root, { scene: str(flags.scene) ?? '', user, reply, tags });
    if (!r.ok) return fail(EXIT.CORRUPT, `写入言行示范锚点失败：${r.error}`);
    process.stdout.write(`已加入言行示范锚点：${r.id}\n`);
    process.stderr.write(`（落盘：${r.path}；chat 态注入时最多摆 3 条当【说话的样子】）\n`);
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, usage);
}

/**
 * mem habit —— 习惯层（P9）：「触发条件 → 动作」的硬规矩，每轮必带。
 *
 * 与 exemplar 的分工：示范是「像这样说话」的样本对（可以被学歪），习惯是「不许这样」的规矩（照做）。
 * 与 persona pinned 的分工：永久档是**人**写的、只读正文；习惯层是随时可加可删的短清单。
 *
 * 三个动作都只是 src/habits.mjs 的薄壳：20 条 / 600 字上限（写入拒收、读取照给 + ⚠）、
 * 角色分居路径、原子写在那边 —— 这里**不许**再抄一遍判断，否则 CLI 与 Studio 会分叉。
 * @returns {number} 退出码
 */
function cmdHabit(argv) {
  const { cmd, flags, rest } = parseArgv(argv);
  const sub = typeof cmd === 'string' ? cmd : '';
  const root = resolveRoot(flags);
  const usage = '用法：mem habit list [--persona <id>] [--dir <库根>] [--json]\n'
    + '      mem habit add [--scope all|chat|work] [--persona <id>] [--dir <库根>] <text>\n'
    + '      mem habit remove (--index <N> | --match <关键词>) [--persona <id>] [--dir <库根>]';

  // 角色 id：**给了但不合法当场报错**，不像注入侧那样回落默认角色 ——
  // 读错库顶多少几条规矩，写错库是"我以为记在 coach 名下，实际改了默认库"。
  const pidRaw = typeof flags.persona === 'string' ? flags.persona.trim() : '';
  const pid = normalizePersonaId(pidRaw) || DEFAULT_PERSONA_ID;
  if (pidRaw && !normalizePersonaId(pidRaw)) {
    return fail(EXIT.ARGS, `角色 id 不合法：${pidRaw}（只允许小写字母数字开头，含 _ - ，最长 40 位）\n${usage}`);
  }

  if (sub === 'list') {
    const list = listHabits(root, { personaId: pid });
    if (!list.ok) return fail(EXIT.CORRUPT, `习惯层读不出来：${list.error}`);
    if (flags.json) {
      // stdout 保持纯 JSON（`mem habit list --json | jq` 要能用），提示一律走 stderr
      process.stdout.write(`${JSON.stringify({ ...list, personaId: pid }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`习惯层（${pid}）：${list.path}\n`);
    if (!list.count) {
      process.stdout.write('（空 —— 还没有任何习惯）\n');
      process.stderr.write('加一条：mem habit add --scope chat "跟主人日常聊天 → 一行说完，不换行，不用句号"\n');
      return EXIT.OK;
    }
    for (const it of list.items) {
      const idx = String(it.index).padStart(2, ' ');
      process.stdout.write(`${idx}. [${it.scope}] ${it.text}\n`);
    }
    process.stdout.write(`共 ${list.count}/${list.maxItems} 条，${list.chars}/${list.maxChars} 字\n`);
    // 超限是**读侧**的事：原样全注入，但人要在这里被告知一次（写侧才是拒收）
    if (list.overLimit && list.warn) process.stderr.write(`${list.warn}\n`);
    return EXIT.OK;
  }

  if (sub === 'add') {
    // 正文走位置参数并拼回空格：`mem habit add 先给结论 再给过程`（没加引号）也不该只记头三个字
    const text = rest.length
      ? rest.join(' ').trim()
      : (typeof flags.text === 'string' ? flags.text.trim() : '');
    if (!text) return fail(EXIT.ARGS, `缺习惯正文（一条习惯 = 「触发条件 → 动作」一句话）\n${usage}`);
    const r = addHabit(root, { text, scope: flags.scope, personaId: pid });
    if (!r.ok) return fail(EXIT.ARGS, r.error);
    process.stdout.write(`已加入习惯（${r.personaId} 第 ${r.item.index} 条）：${r.item.text}\n`);
    process.stderr.write(`（落盘：${habitsPathOf(root, r.personaId)}；现 ${r.count}/${r.maxItems} 条，${r.chars}/${r.maxChars} 字）\n`);
    return EXIT.OK;
  }

  if (sub === 'remove') {
    const hasIdx = typeof flags.index === 'string' && flags.index.trim() !== '';
    const hasMatch = typeof flags.match === 'string' && flags.match.trim() !== '';
    if (!hasIdx && !hasMatch) return fail(EXIT.ARGS, `缺 --index 或 --match\n${usage}`);
    const r = removeHabit(root, {
      index: hasIdx ? flags.index : undefined,
      match: hasMatch ? flags.match : undefined,
      personaId: pid,
    });
    if (!r.ok) return fail(EXIT.ARGS, r.error);
    const gone = r.removedItems.map((it) => `[${it.scope}] ${it.text}`).join('；');
    process.stdout.write(`已删除 ${r.removed} 条习惯：${gone}\n`);
    process.stderr.write(`（现剩 ${r.count}/${r.maxItems} 条，${r.chars}/${r.maxChars} 字）\n`);
    return EXIT.OK;
  }

  // 裸 `mem habit`：打用法退 1（K4 会拿 `mem habit --dir <tmp>` 探一次，
  // 这里必须是一句用法，不能是「不认识子命令」，更不能是内部错误）。
  return fail(EXIT.ARGS, usage);
}

/**
 * mem ledger —— 成本与有用率账本（P1-4）。
 *
 * 一条命令看完整条价值链：每轮注入多少字（代价）→ 库存多健康 → 原文占多大盘 → 注入的东西
 * 后来被引用过几次（收益）。四段各自在 src/ledger.mjs 里 try/catch，任意一段坏掉只给零值，
 * 所以这里不存在「账本算不出来」这条路径 —— 只有给不出数字的段。
 * @returns {number} 退出码
 */
function cmdLedger(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const ledger = buildLedger(root);
  if (flags.json) {
    // **单行纯 JSON**：测试与 `| jq` 都直接 JSON.parse(stdout)，多一个换行外的东西就解析失败
    process.stdout.write(`${JSON.stringify(ledger)}\n`);
    return EXIT.OK;
  }
  process.stdout.write(`${formatLedger(ledger)}\n`);
  return EXIT.OK;
}

function parseOnOff(v) {
  if (v === undefined) return undefined;
  const s = String(v).trim().toLowerCase();
  if (['1', 'true', 'on', 'yes', 'open', '开'].includes(s)) return true;
  if (['0', 'false', 'off', 'no', 'close', '关'].includes(s)) return false;
  return null;
}

function cmdFlags(argv) {
  const { flags, rest } = parseArgv(['flags', ...argv]);
  const root = resolve(flags.dir ?? flags.d ?? process.env.MEMORYCORE_DIR ?? join(process.cwd(), 'memory'));
  const sub = rest[0] || 'list';
  const sid = rest[1] || flags.session || flags.sid || '';
  const defs = getFlagDefaults(root);

  if (sub === 'list') {
    const rows = listSessions(root);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ root, file: flagsPath(root), defaults: defs, sessions: rows }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`默认策略：采集=${defs.collect ? '开' : '关'}  注入=${defs.inject ? '开' : '关'}（${flagsPath(root)}）\n`);
    if (!rows.length) {
      process.stdout.write('（还没有显式覆写过开关的会话）\n');
      return EXIT.OK;
    }
    for (const r of rows) {
      process.stdout.write(`  ${r.sessionId}  采集=${r.collect ? '开' : '关'}  注入=${r.inject ? '开' : '关'}  ${r.updatedAt || ''}\n`);
    }
    return EXIT.OK;
  }

  if (sub === 'get') {
    if (!sid) return fail(EXIT.ARGS, '用法：mem flags get <sessionId> [--dir <库根>] [--json]');
    const st = readSession(root, sid);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ sessionId: sid, ...st }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`${sid}  采集=${st.collect ? '开' : '关'}  注入=${st.inject ? '开' : '关'}  （${st.known ? `显式 ${st.updatedAt ?? ''}` : '走默认'}）\n`);
    return EXIT.OK;
  }

  if (sub === 'set') {
    if (!sid) return fail(EXIT.ARGS, '用法：mem flags set <sessionId> [--collect on|off] [--inject on|off]');
    const collect = parseOnOff(flags.collect);
    const inject = parseOnOff(flags.inject);
    if (collect === null) return fail(EXIT.ARGS, `--collect 只认 on/off/true/false，收到：${flags.collect}`);
    if (inject === null) return fail(EXIT.ARGS, `--inject 只认 on/off/true/false，收到：${flags.inject}`);
    if (collect === undefined && inject === undefined) {
      return fail(EXIT.ARGS, '至少给 --collect on|off 或 --inject on|off 之一');
    }
    const out = setSession(root, sid, {
      ...(collect !== undefined ? { collect } : {}),
      ...(inject !== undefined ? { inject } : {}),
    });
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    if (flags.json) {
      process.stdout.write(`${JSON.stringify({ sessionId: sid, ...out.state }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`已设置 ${sid}：采集=${out.state.collect ? '开' : '关'}  注入=${out.state.inject ? '开' : '关'}\n`);
    return EXIT.OK;
  }

  if (sub === 'clear') {
    if (!sid) return fail(EXIT.ARGS, '用法：mem flags clear <sessionId> [--dir <库根>]');
    const out = clearSession(root, sid);
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    process.stdout.write(`已清除 ${sid} 的显式开关（恢复默认：采集=${out.state.collect ? '开' : '关'}，注入=${out.state.inject ? '开' : '关'}）\n`);
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, `未知子动作：${sub}（可用：list / get / set / clear）`);
}

function cmdSync(argv) {
  const { flags } = parseArgv(['sync', ...argv]);
  const root = resolve(flags.dir ?? flags.d ?? process.env.MEMORYCORE_DIR ?? join(process.cwd(), 'memory'));
  const watchDirs = flags.src ? [resolve(String(flags.src))] : undefined;
  const summary = syncWatchedSessions(root, watchDirs ? { watchDirs } : {});
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    return EXIT.OK;
  }
  process.stdout.write(
    `同步完成（${summary.durMs}ms）：扫描 ${summary.scanned} 个会话｜`
    + `增量同步 ${summary.syncedSessions} 个（+${summary.appendedTurns} 条原文）｜`
    + `未变化 ${summary.unchanged}｜采集关闭跳过 ${summary.skippedCollectOff}\n`,
  );
  return EXIT.OK;
}

async function main(argv) {
  const { cmd, flags } = parseArgv(argv);
  if (flags.version || flags.v || cmd === 'version') {
    process.stdout.write(`${PKG.version}\n`);
    return EXIT.OK;
  }
  if (!cmd || flags.help || flags.h) {
    process.stdout.write(`${USAGE}\n`);
    return EXIT.OK;
  }


/**
 * mem onboard —— 从你自己的会话建立的私有记忆库。
 *
 * 主人定（2026-11-28）：「留空，让使用者或者使用者的agent可以直接选择他们自己的会话
 * 进行私有库的编写整理」。所以不预置任何编造数据。
 */
async function cmdOnboard(argv) {
  const { flags } = parseArgv(argv);
  const src = flags.src;
  if (!src) {
    return fail(EXIT.ARGS,
      '缺 --src（会话目录）\n'
      + '例：mem onboard --src ~/.dsh/sessions --dir ./memory\n'
      + '    mem onboard --src ~/.dsh/sessions --days 30\n\n'
      + '这一步不需要模型：只做「扫会话 → 转中间格式 → 建叙事 → 建基线」。\n'
      + '抽「事实」需要模型，用 mem write 或你自己的 agent 跑（见 README）。');
  }
  const dir = flags.dir ?? flags.d ?? resolve(process.cwd(), 'memory');
  const days = numFlag(flags.days) ?? 0;
  try {
    const { onboard } = await import('../src/onboard.mjs');
    const r = onboard({
      src: String(src),
      dir: String(dir),
      days,
      log: (s) => process.stdout.write(String(s) + '\n'),
    });
    process.stdout.write('\n库根：' + r.dir + '\n');
    return EXIT.OK;
  } catch (e) {
    return fail(EXIT.CORRUPT, 'onboard 失败：' + (e?.message ?? e));
  }
}

/**
 * mem connect —— 「一条命令接上」。
 *
 * 三档：
 *   mem connect list [--json]                   能接哪些客户端
 *   mem connect <客户端> [...]                  把那段 JSON 打出来（只预览，**一个字节都不写**）
 *   mem connect <客户端> --write [--config-path] 并进配置文件（留 .bak，坏 JSON 不动）
 *
 * 两条硬规矩：
 *   - `--json` 时 stdout 只有一份能直接 JSON.parse 的正文，stderr 一个字节都没有。
 *     脚本会拿它当接口用，混一句"提示"进去就整条链路断掉。
 *   - 任何失败都走返回码 + 一句人话，别让 main() 兜成带栈的「内部错误」——
 *     这个命令出问题的场合（路径写错、文件被占用）全都不是内部错误。
 */
async function cmdConnect(argv) {
  const { flags, cmd, rest } = parseArgv(argv);
  const json = flags.json === true;
  // 客户端名是**位置参数**：`mem connect cursor --write` 里 cursor 就是内层 parseArgv 的 cmd。
  const target = (cmd || rest[0] || '').trim();

  // ── --check：真起一次服务、握一次手 ────────────────────────
  // 必须排在 list 与「空 target 报用法」之前：`mem connect --check` 本来就没有位置参数，
  // 掉到下面那句「用法：mem connect <客户端>」里，人会以为这条命令压根不存在。
  // 这一段只看"起不起得来"，与配置生成完全解耦 —— 生成出来的 JSON 语法上永远合法，
  // 会坏的是它指向的东西。
  if (flags.check === true) {
    const r = await checkMcpConnection({ dir: typeof flags.dir === 'string' ? flags.dir : undefined });
    if (json) {
      // --json 时 stdout 只有这份 JSON：脚本拿它当接口，混一句提示进去整条链路就断。
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return r.ok ? EXIT.OK : EXIT.UNAVAILABLE;
    }
    if (!r.ok) {
      return fail(EXIT.UNAVAILABLE, `连不上（${r.latencyMs}ms）：${r.error}\n`
        + '排查顺序：把上面那条命令手工跑一遍 → 库根路径对不对 → node 版本 → 权限。');
    }
    process.stdout.write(`握手成功（${r.latencyMs}ms）\n`
      + `命令：${r.command} ${r.args.join(' ')}\n`
      + `服务端：${r.serverInfo?.name ?? '(未声明)'} ${r.serverInfo?.version ?? ''}\n`
      + `协议：${r.protocolVersion ?? '(未声明)'}｜工具 ${r.toolCount} 个｜提示词 ${r.promptCount} 个\n`
      + `工具：${r.tools.join(', ')}\n`
      + (r.promptCount ? `提示词：${r.prompts.join(', ')}\n` : '')
      + (r.hasInstructions
        ? '带 instructions：宿主会把它当这一格的系统提示用上。\n'
        : '⚠ 没带 instructions：接上去能用，但模型不会自动知道该怎么用，得自己在提示词里说。\n'));
    return EXIT.OK;
  }

  // ── list ───────────────────────────────────────────────────
  if (target === 'list') {
    if (json) {
      // 契约与脚本都要的是**裸数组**：再包一层 {clients:[...]} 他们就得先猜再取。
      process.stdout.write(`${JSON.stringify(SUPPORTED_CLIENTS)}\n`);
      return EXIT.OK;
    }
    const rows = SUPPORTED_CLIENTS.map((c) => {
      const r = renderClientConfig(c, { dir: flags.dir });
      return `  ${c.padEnd(12)} ${r.defaultPath}`;
    });
    process.stdout.write(`能一条命令接上的客户端：\n${rows.join('\n')}\n\n`
      + '用法：mem connect <客户端> [--dir <库根>] [--write] [--config-path <文件>] [--json]\n'
      + '不给 --write 只打印配置片段，什么都不写。\n');
    return EXIT.OK;
  }

  if (!target) {
    // K4 会拿 `mem connect --dir <tmp>` 探一次，这里必须是一句用法，不是异常。
    return fail(EXIT.ARGS, `用法：mem connect <客户端> [--dir <库根>] [--write] [--config-path <文件>] [--json]\n`
      + `       mem connect list [--json]\n`
      + `客户端：${SUPPORTED_CLIENTS.join(', ')}`);
  }

  let rendered;
  try {
    rendered = renderClientConfig(target, {
      dir: typeof flags.dir === 'string' ? flags.dir : undefined,
      configPath: typeof flags['config-path'] === 'string' ? flags['config-path'] : undefined,
    });
  } catch (e) {
    return fail(EXIT.ARGS, String(e?.message ?? e));
  }

  // ── 预览 ───────────────────────────────────────────────────
  if (flags.write !== true) {
    if (json) {
      process.stdout.write(`${JSON.stringify({
        client: rendered.client,
        serverName: rendered.serverName,
        entry: rendered.entry,
        config: rendered.config,
        defaultPath: rendered.defaultPath,
        written: false,
        hint: '加 --write 才会写进配置文件',
      }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`客户端：${rendered.client}\n`
      + `将写入：${rendered.defaultPath}\n`
      + `（库根 ${rendered.entry.args[rendered.entry.args.length - 1]}）\n\n`
      + `${rendered.guide}\n\n`
      + `--- 下面是并进 mcpServers 的那一格 ---\n`
      + `${JSON.stringify(rendered.config, null, 2)}\n\n`
      + '什么都没写。要落地就再加一个 --write。\n');
    return EXIT.OK;
  }

  // ── 写入 ───────────────────────────────────────────────────
  const merged = mergeMcpConfigFile(rendered.defaultPath, rendered.entry, { serverName: rendered.serverName });
  if (!merged.ok) {
    // --json 时一句话都不许走 stderr：那边是脚本的专线，stdout 已经是完整的错误 JSON 了。
    if (json) {
      process.stdout.write(`${JSON.stringify({ written: false, client: rendered.client, path: merged.path, error: merged.error }, null, 2)}\n`);
      return EXIT.ARGS;
    }
    return fail(EXIT.ARGS, merged.error);
  }
  if (json) {
    process.stdout.write(`${JSON.stringify({
      written: true,
      client: rendered.client,
      serverName: rendered.serverName,
      path: merged.path,
      backupPath: merged.backupPath,
      preservedServers: merged.preservedServers,
    }, null, 2)}\n`);
    return EXIT.OK;
  }
  process.stdout.write(`已写入 ${merged.path}\n`
    + (merged.backupPath ? `原文件已备份：${merged.backupPath}\n` : '（这是新文件，没有需要备份的原内容）\n')
    + (merged.preservedServers.length ? `保留的其他 server：${merged.preservedServers.join(', ')}\n` : '')
    + `\n${rendered.guide}\n`);
  return EXIT.OK;
}

/**
 * mem export-md —— 把活节点摊成一组 Obsidian 能直接打开的 Markdown（P7-4 的命令行面）。
 *
 * 这条命令的全部重量都在"只读"两个字上：`nodes/nodes.jsonl` 是正本，导出是派生视图。
 * 所以这里不 acquire 锁、不写 meta、不碰 nodes/ 下任何文件 —— 视图可以随时重导，
 * 正本不能因为"导出过一次"而改变一个字节。
 *
 * 退出码：0 导出成功｜3 读库或写视图失败（不是参数错，也就不是 1）。
 */
function cmdExportMd(argv) {
  const { flags } = parseArgv(argv);
  const json = flags.json === true;
  const root = resolveRoot(flags);
  const outRaw = typeof flags.out === 'string' ? flags.out.trim() : '';
  // --out 给了就按当前工作目录解析（脚本里写相对路径的直觉）；不给就落在库根旁边。
  const outDir = outRaw ? resolve(outRaw) : join(root, 'export-md');
  const personaId = typeof flags.persona === 'string' ? flags.persona.trim() : '';

  const r = exportMarkdownView(root, outDir, personaId ? { personaId } : {});

  if (!r.ok) {
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: false, dir: root, out: outDir, error: r.error }, null, 2)}\n`);
      return EXIT.UNAVAILABLE;
    }
    return fail(EXIT.UNAVAILABLE, `导出失败：${r.error}`);
  }

  if (json) {
    process.stdout.write(`${JSON.stringify({
      ok: true,
      dir: root,
      out: r.outDir,
      exportedNodes: r.exportedNodes,
      files: r.files,
    }, null, 2)}\n`);
    return EXIT.OK;
  }

  process.stdout.write(`已导出 ${r.exportedNodes} 条活节点 → ${r.outDir}\n`
    + `文件：${r.files.join(', ')}\n`
    + '（只读视图：正本 nodes/nodes.jsonl 一个字节都没动；在这里改的字下次导出会被覆盖）\n');
  return EXIT.OK;
}

async function cmdImportCard(argv) {
  const { cmd: firstPos, flags, rest } = parseArgv(argv);
  const json = Boolean(flags.json);
  const rawPos = firstPos || rest[0] || '';
  const filePath = rawPos ? resolve(rawPos) : '';
  if (!filePath) {
    return fail(EXIT.ARGS, '用法：mem import-card <角色卡文件> --persona <id> [--name <名>] [--dir <库根>] [--dry-run]');
  }
  if (!existsSync(filePath)) {
    return fail(EXIT.ARGS, `找不到角色卡文件：${filePath}`);
  }
  if (flags['prompt-only']) {
    const raw = readFileSync(filePath, 'utf8');
    process.stdout.write(`${buildCardSplitPrompt(raw)}\n`);
    return EXIT.OK;
  }

  const personaId = typeof flags.persona === 'string' ? flags.persona.trim() : '';
  if (!personaId) {
    return fail(EXIT.ARGS, '必须指定目标角色：--persona <id>（例如 --persona whale-girl，不允许覆盖 default）');
  }

  const root = resolveRoot(flags);
  const r = await importCardToPersona(root, {
    filePath,
    personaId,
    name: typeof flags.name === 'string' ? flags.name : '',
    shareFacts: Boolean(flags['share-facts']),
    voicePreset: typeof flags.preset === 'string' ? flags.preset : 'chat-short',
    upstream: typeof flags.upstream === 'string' ? flags.upstream : '',
    model: typeof flags.model === 'string' ? flags.model : '',
    apiKey: typeof flags['api-key'] === 'string' ? flags['api-key'] : (process.env.OPENAI_API_KEY || ''),
    dryRun: Boolean(flags['dry-run']),
  });

  if (!r.ok) {
    if (json) {
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return EXIT.ARGS;
    }
    return fail(EXIT.ARGS, `导入失败：${r.error}`);
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    return EXIT.OK;
  }

  const modeLabel = r.method === 'llm' ? 'LLM 精拆' : '本地零费用拆卡';
  const scopeLabel = r.shareFacts ? '共享事实' : '独立隔离';
  if (r.dryRun) {
    process.stdout.write(
      `[预览] ${r.personaId}（${r.name} · ${scopeLabel} · ${modeLabel}）\n`
      + `原卡 ${r.sourceChars} 字 → 永久档 ${r.pinnedChars} 字 + 言行示范 ${r.exemplarCount} 组 + 原子细则 ${r.nodeCount} 条\n`
      + `永久档预览：${r.pinnedPreview}\n`
      + '（加去掉 --dry-run 即正式写入）\n',
    );
    return EXIT.OK;
  }

  process.stdout.write(
    `已导入角色 ${r.personaId}（${r.name} · ${scopeLabel} · ${modeLabel}）\n`
    + `原卡 ${r.sourceChars} 字 → 永久档 ${r.pinnedChars} 字 + 言行示范 ${r.exemplarsWritten} 组 + 原子细则 ${r.nodesWritten} 条\n`
    + `下一步：在 mem-proxy 对话框发送 /persona ${r.personaId} 即可 0 Token 热切换！\n`,
  );
  return EXIT.OK;
}

async function cmdEnhancer(argv) {
  const { cmd: sub, flags } = parseArgv(argv);
  const json = Boolean(flags.json);
  const root = resolveRoot(flags);
  const cfgPath = join(root, 'config.json');
  const cfg = existsSync(cfgPath) ? parseConfig(readFileSync(cfgPath, 'utf8')) : mergeConfig({});

  if (!sub || sub === 'check') {
    const r = await checkEnhancer(cfg);
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, dir: root, ...r }, null, 2)}\n`);
      return EXIT.OK;
    }
    const fmt = (name, x) =>
      `  ${name.padEnd(10)} ${x.configured ? (x.ok ? `✅ OK (${x.ms}ms)` : `❌ ${x.reason} (${x.ms}ms)`) : '— 未配置'}  [开关=${x.enabled ? '开' : '关'}]`;
    process.stdout.write(
      `memorycore 检索增强体检（总开关：${r.enabled ? '开' : '关'}）\n`
      + `${fmt('expand', r.expand)}\n`
      + `${fmt('embedding', r.embedding)}\n`
      + `${fmt('rerank', r.rerank)}\n`,
    );
    return EXIT.OK;
  }

  if (sub === 'sync-vectors') {
    if (!cfg.embedding?.endpoint) {
      return fail(EXIT.ARGS, '尚未配置 embedding.endpoint（请在 memory/config.json 中填写本地 llama-server 或兼容 /v1/embeddings 地址）');
    }
    const lib = loadLibrary(root);
    const r = await syncVectors(
      root,
      lib.items || [],
      (texts) => embedTexts(texts, cfg.embedding),
      { model: cfg.embedding.model || 'default', batchSize: cfg.embedding.batchSize },
    );
    if (!r.ok) {
      if (json) {
        process.stdout.write(`${JSON.stringify({ ok: false, reason: r.reason }, null, 2)}\n`);
        return EXIT.UNAVAILABLE;
      }
      return fail(EXIT.UNAVAILABLE, `向量同步失败：${r.reason}`);
    }
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, reused: r.reused, computed: r.computed, total: r.total, dim: r.dim, model: r.model }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`向量缓存同步完成：共 ${r.total} 条（复用 ${r.reused}，新增计算 ${r.computed}，维度 ${r.dim}，模型 ${r.model}）\n`);
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, `未知 enhancer 子命令：${sub}（可用：check / sync-vectors）`);
}

async function cmdRoute(argv) {
  const { cmd: sub, flags } = parseArgv(argv);
  const json = Boolean(flags.json);
  const root = resolveRoot(flags);

  if (!sub || sub === 'status') {
    const cfg = readBotRouteConfig(root);
    if (json) {
      process.stdout.write(`${JSON.stringify({ ok: true, dir: root, config: cfg }, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(
      `memorycore 接入路由配置（${root}）\n`
      + `  主模式：${cfg.mode}（默认 proxy；可切 proxy / mcp / direct）\n`
      + `  降级兜底：${cfg.fallbackMode}（反代不可用时自动切回）\n`
      + `  反代基址：${cfg.proxyUrl}\n`
      + `  直连上游：${cfg.upstreamUrl}\n`
      + `  MCP 锁角色：${cfg.lockPersona ? '开（--lock-persona）' : '关'}\n`,
    );
    return EXIT.OK;
  }

  if (sub === 'set') {
    const patch = {};
    if (typeof flags.mode === 'string') patch.mode = flags.mode.trim();
    if (typeof flags.fallback === 'string') patch.fallbackMode = flags.fallback.trim();
    if (typeof flags['proxy-url'] === 'string') patch.proxyUrl = flags['proxy-url'].trim();
    if (typeof flags.upstream === 'string') patch.upstreamUrl = flags.upstream.trim();
    if (flags['unlock-persona']) patch.lockPersona = false;
    if (flags['lock-persona']) patch.lockPersona = true;
    const r = writeBotRouteConfig(root, patch);
    if (!r.ok) return fail(EXIT.ARGS, `切换失败：${r.error}`);
    if (json) {
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(`已切换接入模式：mode=${r.config.mode}，fallback=${r.config.fallbackMode}，proxy=${r.config.proxyUrl}，upstream=${r.config.upstreamUrl}\n`);
    return EXIT.OK;
  }

  if (sub === 'resolve') {
    const personaId = typeof flags.persona === 'string' ? flags.persona.trim() : 'default';
    const sessionId = typeof flags.session === 'string' ? flags.session.trim() : '';
    const r = await resolveBotRoute(root, { personaId, sessionId });
    if (!r.ok) {
      if (json) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      else process.stderr.write(`解析失败：${r.error}\n`);
      return EXIT.ARGS;
    }
    if (json) {
      process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(
      `[${r.activeMode}${r.degraded ? ' · 已自动降级' : ''}] 角色 ${r.personaId}\n`
      + `  baseURL：${r.baseURL}\n`
      + (r.mcp ? `  MCP 命令：${r.mcp.command} ${r.mcp.args.join(' ')}\n` : '')
      + `  说明：${r.notice}\n`,
    );
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, `未知 route 子命令：${sub}（可用：status / set / resolve）`);
}

async function cmdTobs(argv) {
  const { cmd, flags, rest } = parseArgv(argv);
  const sub = typeof cmd === 'string' ? cmd.trim().toLowerCase() : '';
  const root = resolveRoot(flags);
  const asJson = Boolean(flags.json);
  const tobsDir = (typeof flags['tobs-dir'] === 'string' && flags['tobs-dir'].trim()) || defaultTobsDir();
  const modelhubUrl = (typeof flags.modelhub === 'string' && flags.modelhub.trim()) || undefined;
  const proxyUrl = (typeof flags.proxy === 'string' && flags.proxy.trim()) || undefined;
  const usage =
    '用法：mem tobs scan [--tobs-dir <目录>] [--dir <库根>] [--json]\n' +
    '      mem tobs sync [<slug> | --all] [--takeover] [--dir <库根>] [--json]\n' +
    '      mem tobs takeover <slug> [--off] [--dir <库根>] [--json]';

  if (!sub) return fail(EXIT.ARGS, usage);

  if (sub === 'scan') {
    const out = await scanTobsBots(root, { tobsDir, modelhubUrl, proxyUrl, probeModelHub: true });
    const saved = readTobsSyncState(root);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ ...out, savedCount: Object.keys(saved.bots || {}).length }, null, 2)}\n`);
      return EXIT.OK;
    }
    if (!out.found) {
      process.stdout.write(`未发现 tobs Bot（扫描目录：${out.tobsDir}）\n`);
      return EXIT.OK;
    }
    process.stdout.write(
      `发现 ${out.summary.total} 个 tobs Bot（已同步 ${out.summary.syncedCount} / 待同步 ${out.summary.needsSyncCount} / ModelHub 已接管 ${out.summary.takeoverCount}，ModelHub=${out.modelhub.online ? '在线' : '未运行'}）\n`,
    );
    for (const b of out.bots) {
      const syncLabel = b.syncStatus === 'synced' ? '已同步' : b.syncStatus === 'outdated' ? '有更新' : '未同步';
      const mhLabel = b.takeover.enabled ? `ModelHub已接管(${b.takeover.aliasId})` : '未接管';
      process.stdout.write(`  - ${b.displayName} [${b.slug}]  SOUL=${b.soulChars}字  角色=${b.personaId}(${syncLabel})  ${mhLabel}\n`);
    }
    return EXIT.OK;
  }

  if (sub === 'sync') {
    const wantAll = Boolean(flags.all);
    const takeover = Boolean(flags.takeover);
    const force = Boolean(flags.force);
    const targetSlug = !wantAll && rest[0] ? String(rest[0]).trim() : '';
    const out =
      wantAll || !targetSlug
        ? await syncAllTobsBots(root, { tobsDir, modelhubUrl, proxyUrl, takeover, force })
        : await syncTobsBot(root, targetSlug, { tobsDir, modelhubUrl, proxyUrl, takeover });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return out.ok ? EXIT.OK : EXIT.ARGS;
    }
    if (!out.ok) return fail(EXIT.ARGS, `同步失败：${out.error || `失败 ${out.failed} 个`}`);
    if (wantAll || !targetSlug) {
      process.stdout.write(`tobs 批量同步完成：新同步 ${out.synced} 个，开启 ModelHub 接管 ${out.takenOver} 个，跳过 ${out.skipped} 个\n`);
    } else {
      process.stdout.write(
        `已同步「${out.displayName}」→ 隔离角色 ${out.personaId}${out.takeover?.ok ? `，并已开启 ModelHub 接管（别名 ${out.takeover.aliasId}）` : ''}\n`,
      );
    }
    return EXIT.OK;
  }

  if (sub === 'takeover') {
    const slug = rest[0] ? String(rest[0]).trim() : '';
    if (!slug) return fail(EXIT.ARGS, '用法：mem tobs takeover <slug> [--off] [--dir <库根>]');
    const off = Boolean(flags.off);
    const out = off
      ? await disableModelHubTakeover(root, slug, { tobsDir, modelhubUrl, proxyUrl })
      : await enableModelHubTakeover(root, slug, { tobsDir, modelhubUrl, proxyUrl });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return out.ok ? EXIT.OK : EXIT.ARGS;
    }
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    process.stdout.write(`${out.tip || '已完成'}\n`);
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, usage);
}

function cmdLora(argv) {
  const { cmd, flags, rest } = parseArgv(argv);
  const sub = typeof cmd === 'string' ? cmd.trim().toLowerCase() : '';
  const root = resolveRoot(flags);
  const asJson = Boolean(flags.json);
  const usage =
    `用法：mem lora status [--dir <库根>] [--json]\n` +
    `      mem lora export --out <路径> [--format ${LORA_FORMATS.join('|')}] [--task ${LORA_TASKS.join('|')}] [--no-redact] [--dir <库根>]\n` +
    `      mem lora convert <输入.jsonl> --to <${LORA_FORMATS.join('|')}> --out <输出.jsonl>\n` +
    `      mem lora use <local|cloud|off> [--endpoint <URL>] [--model <ID>] [--api-key-env <ENV>] [--also-expand] [--dir <库根>]`;

  if (!sub) return fail(EXIT.ARGS, usage);

  if (sub === 'status') {
    const out = inspectLoraConfig(root);
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(
      `档 B / LoRA 后端模式：${out.mode}（endpoint=${out.llmFollowup.endpoint || '-'}，model=${out.llmFollowup.model || '-'}，apiKeyEnv=${out.llmFollowup.apiKeyEnv || '-'}）\n`,
    );
    return EXIT.OK;
  }

  if (sub === 'export') {
    const outPath = typeof flags.out === 'string' ? flags.out.trim() : '';
    if (!outPath) return fail(EXIT.ARGS, `缺少 --out <输出路径>\n${usage}`);
    const out = exportLoraDataset(root, {
      outPath,
      format: typeof flags.format === 'string' ? flags.format : 'openai',
      task: typeof flags.task === 'string' ? flags.task : 'all',
      redact: !flags['no-redact'],
      maxSamples: flags.max ? Number(flags.max) : undefined,
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return out.ok ? EXIT.OK : EXIT.ARGS;
    }
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    process.stdout.write(`已导出 ${out.count} 条微调样本（格式=${out.format}，脱敏=${out.redact ? '开' : '关'}）→ ${out.outPath}\n`);
    return EXIT.OK;
  }

  if (sub === 'convert') {
    const inPath = rest[0] ? String(rest[0]).trim() : '';
    const outPath = typeof flags.out === 'string' ? flags.out.trim() : '';
    const toFormat = typeof flags.to === 'string' ? flags.to.trim() : '';
    if (!inPath || !outPath || !toFormat) return fail(EXIT.ARGS, usage);
    const out = convertLoraDataset(inPath, outPath, { toFormat });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return out.ok ? EXIT.OK : EXIT.ARGS;
    }
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    process.stdout.write(`转换完成：${out.converted} 条（跳过 ${out.skipped} 条）→ ${out.toFormat} (${out.outPath})\n`);
    return EXIT.OK;
  }

  if (sub === 'use') {
    const mode = rest[0] ? String(rest[0]).trim() : '';
    const out = configureLoraBackend(root, {
      mode,
      endpoint: typeof flags.endpoint === 'string' ? flags.endpoint : undefined,
      model: typeof flags.model === 'string' ? flags.model : undefined,
      apiKeyEnv: typeof flags['api-key-env'] === 'string' ? flags['api-key-env'] : undefined,
      alsoExpand: Boolean(flags['also-expand']),
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return out.ok ? EXIT.OK : EXIT.ARGS;
    }
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    process.stdout.write(`已切换档 B / LoRA 后端 → ${out.mode}（endpoint=${out.llmFollowup.endpoint || '-'}，model=${out.llmFollowup.model || '-'}）\n`);
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, usage);
}

function cmdSleep(argv) {
  const { flags } = parseArgv(argv);
  const root = resolveRoot(flags);
  const json = Boolean(flags.json);
  const date = typeof flags.date === 'string' ? flags.date.trim() : '';

  if (flags.immune) {
    const rep = buildImmuneReport(root, { days: numFlag(flags.days) ?? 30 });
    if (json) {
      process.stdout.write(`${JSON.stringify(rep, null, 2)}\n`);
      return EXIT.OK;
    }
    const s = rep.summary;
    process.stdout.write(
      `记忆免疫体检：活 ${s.liveNodes} 条 / 墓碑 ${s.deadNodes} 条 / 原话胶囊 ${s.withEvidence} 条 / 替代谱系 ${s.withSupersedes} 条\n` +
      `待处理建议：digest ${s.digestItems} 项 · 零引用僵尸 ${s.zombieCount} 条 · 30天引用率 ${(s.usegateRefRate * 100).toFixed(1)}%\n`,
    );
    return EXIT.OK;
  }

  if (typeof flags.apply === 'string' && flags.apply.trim()) {
    const r = applySleepSuggestion(root, date, flags.apply.trim());
    if (!r.ok) return fail(EXIT.ARGS, r.error || '采纳睡眠建议失败');
    if (json) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    else process.stdout.write(`已采纳睡眠建议 ${r.item.id}（${r.item.title}）\n`);
    return EXIT.OK;
  }

  if (typeof flags.reject === 'string' && flags.reject.trim()) {
    const r = rejectSleepSuggestion(root, date, flags.reject.trim());
    if (!r.ok) return fail(EXIT.ARGS, r.error || '否决睡眠建议失败');
    if (json) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
    else process.stdout.write(`已否决睡眠建议 ${r.item.id}\n`);
    return EXIT.OK;
  }

  let report = flags.run
    ? runSleepConsolidation(root, {
        personaId: typeof flags.persona === 'string' ? flags.persona : undefined,
        lookbackDays: numFlag(flags.days) ?? 7,
      }).report
    : readSleepReport(root, date);

  if (!report) {
    report = runSleepConsolidation(root, {
      personaId: typeof flags.persona === 'string' ? flags.persona : undefined,
      lookbackDays: numFlag(flags.days) ?? 7,
    }).report;
  }

  if (json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return EXIT.OK;
  }
  process.stdout.write(`睡眠整理简报 ${report.date}（角色 ${report.personaId}，扫描近 ${report.lookbackDays} 天共 ${report.scannedRecent} 条，产出 ${report.suggestions.length} 项建议）\n`);
  for (const s of report.suggestions) {
    process.stdout.write(`  [${s.status}] ${s.id} (${s.type}) ${s.title}\n    ${s.text || `${s.oldId} -> ${s.newId}`}\n`);
  }
  if (!report.suggestions.length) process.stdout.write('  （暂无新建议，记忆库很整洁）\n');
  return EXIT.OK;
}

function cmdSkill(argv) {
  const { cmd, flags, rest } = parseArgv(argv);
  const sub = typeof cmd === 'string' ? cmd.trim().toLowerCase() : '';
  const root = resolveRoot(flags);
  const asJson = Boolean(flags.json);
  const usage =
    '用法：mem skill list [--dir <库根>] [--json]\n' +
    '      mem skill save <id> [--name 名称] [--keywords 词1,词2] [--model 专长模型] [--rules 规范] [--dir <库根>]\n' +
    '      mem skill add <id> <正文> [--tags 标签1,标签2] [--dir <库根>]\n' +
    '      mem skill recall <query> [--skills id1+id2] [--dir <库根>] [--json]\n' +
    '      mem skill delete <id> [--dir <库根>]';

  if (!sub) return fail(EXIT.ARGS, usage);

  if (sub === 'list') {
    const skills = listSkillPacks(root);
    if (asJson) {
      process.stdout.write(`${JSON.stringify({ count: skills.length, skills }, null, 2)}\n`);
      return EXIT.OK;
    }
    if (!skills.length) {
      process.stdout.write('尚未配置专业技能皮层（可用 mem skill save coding --name "编程" 创建）。\n');
      return EXIT.OK;
    }
    for (const s of skills) {
      process.stdout.write(
        `- ${s.id}  ${s.name}  关键词=[${s.keywords.join(',')}]  专长模型=${s.preferredModel || '(跟随主脑)'}  规则=${s.rulesChars}字  知识=${s.nodeCount}条\n`,
      );
    }
    return EXIT.OK;
  }

  if (sub === 'save') {
    const id = rest[0] ? String(rest[0]).trim() : '';
    if (!id) return fail(EXIT.ARGS, usage);
    const out = saveSkillPack(root, {
      id,
      name: typeof flags.name === 'string' ? flags.name : undefined,
      keywords: typeof flags.keywords === 'string' ? flags.keywords : undefined,
      preferredModel: typeof flags.model === 'string' ? flags.model : undefined,
      rulesText: typeof flags.rules === 'string' ? flags.rules : undefined,
    });
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    if (asJson) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else process.stdout.write(`已保存专业皮层：${out.skill.id}（${out.skill.name}，专长模型=${out.skill.preferredModel || '(跟随主脑)'}）\n`);
    return EXIT.OK;
  }

  if (sub === 'add') {
    const id = rest[0] ? String(rest[0]).trim() : '';
    const text = rest.slice(1).join(' ').trim();
    if (!id || !text) return fail(EXIT.ARGS, usage);
    const out = addSkillKnowledge(root, id, {
      text,
      tags: typeof flags.tags === 'string' ? flags.tags : undefined,
      force: Boolean(flags.force),
    });
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    if (asJson) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    else process.stdout.write(`已写入专业皮层 [${out.skillId}]：${out.id}\n`);
    return EXIT.OK;
  }

  if (sub === 'recall') {
    const q = rest.join(' ').trim();
    const out = recallSkillCortex(root, q, {
      skills: typeof flags.skills === 'string' ? flags.skills : undefined,
      turnMode: 'work',
      autoDetect: true,
    });
    if (asJson) {
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      return EXIT.OK;
    }
    process.stdout.write(out.block ? `${out.block}\n` : '（未命中专业皮层）\n');
    if (out.modelRoute) process.stdout.write(`专长模型路由：${out.modelRoute.model}（来自 ${out.modelRoute.skillId}）\n`);
    return EXIT.OK;
  }

  if (sub === 'delete') {
    const id = rest[0] ? String(rest[0]).trim() : '';
    if (!id) return fail(EXIT.ARGS, usage);
    const out = deleteSkillPack(root, id);
    if (!out.ok) return fail(EXIT.ARGS, out.error);
    process.stdout.write(`已删除专业皮层：${out.id}\n`);
    return EXIT.OK;
  }

  return fail(EXIT.ARGS, usage);
}

switch (cmd) {
    case 'init':
      return (await import('../src/init.mjs')).runInitCli(argv.slice(argv.indexOf(cmd) + 1));
    case 'config':
      return cmdConfig(argv.slice(argv.indexOf(cmd) + 1));
    case 'write':
      return cmdWrite(argv.slice(argv.indexOf(cmd) + 1));
    case 'search':
      return cmdSearch(argv.slice(argv.indexOf(cmd) + 1));
    case 'explain':
      return cmdExplain(argv.slice(argv.indexOf(cmd) + 1));
    case 'usegate':
      return cmdUsegate(argv.slice(argv.indexOf(cmd) + 1));
    case 'exemplar':
      return cmdExemplar(argv.slice(argv.indexOf(cmd) + 1));
    case 'persona':
      return cmdPersona(argv.slice(argv.indexOf(cmd) + 1));
    case 'habit':
      return cmdHabit(argv.slice(argv.indexOf(cmd) + 1));
    case 'ledger':
      return cmdLedger(argv.slice(argv.indexOf(cmd) + 1));
    case 'flags':
      return cmdFlags(argv.slice(argv.indexOf(cmd) + 1));
    case 'sync':
      return cmdSync(argv.slice(argv.indexOf(cmd) + 1));
    case 'tobs':
      return cmdTobs(argv.slice(argv.indexOf(cmd) + 1));
    case 'lora':
      return cmdLora(argv.slice(argv.indexOf(cmd) + 1));
    case 'skill':
      return cmdSkill(argv.slice(argv.indexOf(cmd) + 1));
    case 'sleep':
      return cmdSleep(argv.slice(argv.indexOf(cmd) + 1));
    case 'threats':
      return cmdThreats(argv.slice(argv.indexOf(cmd) + 1));
    case 'review':
      return cmdReview(argv.slice(argv.indexOf(cmd) + 1));
    case 'inject':
      return cmdInject(argv.slice(argv.indexOf(cmd) + 1));
    case 'read-task':
      return cmdReadTask(argv.slice(argv.indexOf(cmd) + 1));
    case 'task':
      return cmdTask(argv.slice(argv.indexOf(cmd) + 1));
    case 'stat':
      return cmdStat(argv.slice(argv.indexOf(cmd) + 1));
    case 'doctor':
      return cmdDoctor(argv.slice(argv.indexOf(cmd) + 1));
    case 'reindex':
      return cmdReindex(argv.slice(argv.indexOf(cmd) + 1));
    case 'archive':
      return cmdArchive(argv.slice(argv.indexOf(cmd) + 1));
    case 'layers':
      return cmdLayers(argv.slice(argv.indexOf(cmd) + 1));
    case 'digest':
      return cmdDigest(argv.slice(argv.indexOf(cmd) + 1));
    case 'snapshot':
      return cmdSnapshot(argv.slice(argv.indexOf(cmd) + 1));
    case 'opening':
      return cmdOpening(argv.slice(argv.indexOf(cmd) + 1));
    case 'eval':
      return cmdEval(argv.slice(argv.indexOf(cmd) + 1));
    case 'onboard':
      return cmdOnboard(argv.slice(argv.indexOf(cmd) + 1));
    case 'connect':
      return cmdConnect(argv.slice(argv.indexOf(cmd) + 1));
    case 'export-md':
      return cmdExportMd(argv.slice(argv.indexOf(cmd) + 1));
    case 'import-card':
      return cmdImportCard(argv.slice(argv.indexOf(cmd) + 1));
    case 'enhancer':
      return cmdEnhancer(argv.slice(argv.indexOf(cmd) + 1));
    case 'route':
      return cmdRoute(argv.slice(argv.indexOf(cmd) + 1));
    case 'raw-search':
      return cmdRawSearch(argv.slice(argv.indexOf(cmd) + 1));
    default:
      return fail(EXIT.ARGS, `不认识子命令：${cmd}\n\n${USAGE}`);
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((e) => {
      // 配置错了要在启动时炸，不要带着半份配置跑
      if (e instanceof ConfigError) {
        process.stderr.write(`配置错误：${e.message}\n`);
        process.exitCode = EXIT.ARGS;
      } else {
        process.stderr.write(`内部错误：${e?.stack ?? e}
`);
        process.exitCode = EXIT.CORRUPT;
      }
    });
}
