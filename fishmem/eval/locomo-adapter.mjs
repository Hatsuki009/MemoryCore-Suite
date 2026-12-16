#!/usr/bin/env node
// memorycore/eval/locomo-adapter.mjs —— 在 LoCoMo 公开数据集上复现 Recall@K
//
// 为什么有这个文件
// ----------------
// 说「我们有本地长期记忆」没有说服力，社区要看的是同一份公开数据集上的数字。
// 这个适配器只做三件事：
//   1. 把 LoCoMo 的一个 sample 灌进临时库（原文层 + 提炼层各一份，同一份语料两条路）
//   2. 逐题问同一句话，看参考答案所在的对话轮有没有进 Top-K
//   3. 把「答不出来的题会不会老实闭嘴」也记成一个数，而不是只报命中率
//
// 两条口径同时报：
//   memoryRecall —— 走提炼层 `retrieve()`（BM25 + 主题闸门 + 置信度三档）
//   rawRecall    —— 走原文层 `searchRaw()`（逐句全文扫描）
// 两层故意并存就是为了能这样对照：提炼层命中率更高，就说明「提炼」这一步没白做；
// 原文层追平甚至超过，就说明提炼层丢东西了，该修的是提炼。
//
// 三条纪律
// --------
// 1. 只用 Node 内置模块。零 npm 依赖（这个仓库的 dependencies 是冻的）。
// 2. `--sample` 走内置离线样例，**完全不碰网络、不需要任何 API key、也不读 eval/datasets/**。
// 3. 数字只来自真实运行。跑不动就报错退出，绝不编一个「看起来还行」的数。
//
// 用法
// ----
//   node eval/locomo-adapter.mjs --sample [--json]
//   node eval/locomo-adapter.mjs --file eval/datasets/locomo10.json [--limit 2] [--json]
//   node eval/locomo-adapter.mjs --download          # 下载 locomo10.json 到 eval/datasets/

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { bm25Options, mergeConfig } from '../src/config.mjs';
import { deepRecall } from '../src/deep-recall.mjs';
import { buildIndex } from '../src/index.mjs';
import { appendRawTurn, safeSessionId, searchRaw } from '../src/raw.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { retrieveEnhanced } from '../src/retrieve-enhanced.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';
import { tokenSet } from '../src/text.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASET_URL = 'https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json';
const DATASET_PATH = join(HERE, 'datasets', 'locomo10.json');

/**
 * 查询归一化的门控比例。
 *
 * 背景（实测，不是猜的）：`retrieve()` 里有一道「主题证据闸门」——查询里只要带一个
 * 长度 ≥4、形如 `[a-z][a-z0-9_.:-]*` 的实词，而它在库里一条都没出现过，整轮就判 `low`
 * 并返回空。这在中文场景是对的（问「4SAPI 为什么调不通」而库里没有 4SAPI，就该闭嘴），
 * 但对 LoCoMo 这种英文问句很致命：`What souvenir did Bob buy in Kyoto near Arashiyama?`
 * 里 `souvenir` 没在对话里出现过，整题直接 0 条 —— 命中率被压成 0，而库里明明有答案。
 *
 * 所以进检索引擎之前，把库里根本没有的实词摘掉（只摘词，不改词序、不造词）。
 * 但摘词不能无限做：如果一题里**过半**实词库里都没有，那它本来就是一题「库里不可能有」
 * 的题（LoCoMo 的 category 5 对抗题就是这个形状），这时候摘词等于把闸门拆了，
 * 模型会把「别的题的记忆」当成答案端出来。所以按比例门控：超过这个比例就原样放过，
 * 让闸门照常判 low。
 *
 * 这个 0.5 是一次量出来的统一常数，不针对任何单条样例调：
 *   已知题 cat4 = 1/4 = 0.250、cat1 = 3/7 = 0.429；对抗题 cat5 = 5/5 = 1.000。
 * 0.5 落在 0.429 和 1.000 之间，把两类分开。改这个值之前先在真实数据集上重测，
 * 别为了某一题好看去挪它。
 */
const UNKNOWN_TOKEN_MAX_RATIO = 0.5;

/** 是不是「看起来像一个英文实词」的 token（和 retrieve.mjs 乙闸门同一条判定） */
const SUBSTANTIVE = /^[a-z][a-z0-9_.:-]*$/;

// ---------------------------------------------------------------------------
// 内置离线样例
// ---------------------------------------------------------------------------

/**
 * 形状与 locomo10.json 一致，内容是自造的。
 * 用途只有一个：让人在**没有数据集、没有网、没有 key** 的机器上也能把整条链路跑通，
 * 看见输出长什么样。**它不是基准**，别把这里的数字当成绩引用。
 *
 * 两段对话：A 有 2 道可答题 + 1 道对抗题（问一件对话里根本不存在的事），
 * B 有 1 道可答题。可答题的问法贴着对话用词，这样样例测的是「链路通不通」，
 * 不是「英文改写有多难」。
 */
const FIXTURE = [
  {
    sample_id: 'conv-fixture-a',
    conversation: {
      speaker_a: 'Mia',
      speaker_b: 'Theo',
      session_1_date_time: '3:10 pm on 8 March, 2025',
      session_1: [
        { speaker: 'Mia', dia_id: 'D1:1', text: 'Theo, did the secondhand kiln finally arrive at the studio?' },
        {
          speaker: 'Theo',
          dia_id: 'D1:2',
          text: 'It did! A secondhand kiln from a workshop in Kanazawa arrived on Thursday, and I fired my first batch of celadon cups last night.',
        },
      ],
      session_2_date_time: '10:20 am on 15 March, 2025',
      session_2: [
        { speaker: 'Mia', dia_id: 'D2:1', text: 'How is the balcony planter doing?' },
        {
          speaker: 'Theo',
          dia_id: 'D2:2',
          text: 'Basil and rosemary are thriving, but the mint spread across the entire left planter.',
        },
      ],
    },
    qa: [
      {
        question: 'Where did the secondhand kiln come from?',
        answer: 'A workshop in Kanazawa',
        category: 4,
        evidence: ['D1:2'],
      },
      {
        question: 'What spread across the left planter?',
        answer: 'The mint',
        category: 1,
        evidence: ['D2:2'],
      },
      {
        question: 'Which airline did Theo book for his flight to Lisbon?',
        answer: 'None',
        category: 5,
        evidence: [],
      },
    ],
  },
  {
    sample_id: 'conv-fixture-b',
    conversation: {
      speaker_a: 'Ravi',
      speaker_b: 'Lena',
      session_1_date_time: '11:45 am on 2 April, 2025',
      session_1: [
        { speaker: 'Ravi', dia_id: 'D1:1', text: 'Lena, what did the vet recommend for the cat?' },
        {
          speaker: 'Lena',
          dia_id: 'D1:2',
          text: 'The vet said the cat is fine, but I recommend switching to a wet food with higher protein and going back in June.',
        },
      ],
    },
    qa: [
      {
        question: 'What did the vet recommend for the cat?',
        answer: 'Switching to a wet food with higher protein',
        category: 4,
        evidence: ['D1:2'],
      },
    ],
  },
];

// ---------------------------------------------------------------------------
// 查询归一化
// ---------------------------------------------------------------------------

const dfOf = (index, tok) => index?.df?.get(tok) ?? 0;

/**
 * 把「库里根本没有的英文实词」摘掉；摘得太多（超过 UNKNOWN_TOKEN_MAX_RATIO）就原样返回。
 * 注：主评测路径默认严格原样传问句（不改写查询、保证 100% 诚实基线），本函数仅保留供可选诊断/消融实验调用。
 */
export function normalizeQuery(query, index) {
  const q = typeof query === 'string' ? query : '';
  const tokens = [...tokenSet(q)];
  const substantive = tokens.filter((t) => SUBSTANTIVE.test(t) && t.length >= 4);
  const unknown = substantive.filter((t) => dfOf(index, t) === 0);
  const ratio = substantive.length ? unknown.length / substantive.length : 0;
  if (!unknown.length) return { query: q, dropped: [], ratio, aborted: false };
  // 摘得太多 = 这题问的东西库里压根没有，别替它美化；原样交给闸门去判 low。
  if (ratio > UNKNOWN_TOKEN_MAX_RATIO) return { query: q, dropped: [], ratio, aborted: true };
  const kept = tokens.filter((t) => dfOf(index, t) > 0);
  if (!kept.length) return { query: q, dropped: [], ratio, aborted: true };
  return { query: kept.join(' '), dropped: unknown, ratio, aborted: false };
}

// ---------------------------------------------------------------------------
// 灌库
// ---------------------------------------------------------------------------

const SESSION_KEY = /^session_(\d+)$/;

/** 一个 sample 的会话按 session_1、session_2 … 的数字序取出来（别靠对象键顺序） */
function sessionsOf(conversation) {
  return Object.keys(conversation ?? {})
    .map((k) => ({ k, n: SESSION_KEY.exec(k) }))
    .filter((x) => x.n)
    .sort((a, b) => Number(a.n[1]) - Number(b.n[1]))
    .map((x) => ({
      key: x.k,
      dateTime: typeof conversation[`${x.k}_date_time`] === 'string' ? conversation[`${x.k}_date_time`].trim() : '',
      turns: Array.isArray(conversation[x.k]) ? conversation[x.k] : [],
    }));
}

/**
 * 把一个 sample 灌进一个全新的临时库，返回 `{root, diaToId, lib, index, stats}`。
 *
 * 为什么每个 sample 一个独立 root：不同的 sample 是不同的人、不同的事，
 * 混在一个库里会让 A 的对话去污染 B 的检索，命中率既可能被抬高也可能被压低，
 * 而且抬高压低都说不清。隔离才谈得上「可复现」。
 */
function ingestSample(baseDir, sample, opts = {}) {
  const sampleId = typeof sample?.sample_id === 'string' && sample.sample_id ? sample.sample_id : 'sample';
  const root = join(baseDir, `lib-${safeSessionId(sampleId)}`);
  mkdirSync(join(root, 'nodes'), { recursive: true });

  const cfg = opts.cfg ?? mergeConfig({});
  const diaToId = new Map();
  let clock = Date.parse('2026-01-01T10:00:00+08:00');
  const stats = { turns: 0, rawWritten: 0, nodesWritten: 0, failed: [] };

  const useWindow = Boolean(opts.window);
  for (const session of sessionsOf(sample?.conversation)) {
    const dtPrefix = session.dateTime ? `[${session.dateTime}] ` : '';
    const cleanTurns = [];
    for (const turn of session.turns) {
      const dia = typeof turn?.dia_id === 'string' ? turn.dia_id : '';
      const speaker = typeof turn?.speaker === 'string' ? turn.speaker : 'unknown';
      const baseText = typeof turn?.text === 'string' ? turn.text : '';
      const caption = typeof turn?.blip_caption === 'string' ? turn.blip_caption.trim() : '';
      const text = caption ? `${baseText} [Image: ${caption}]`.trim() : baseText;
      if (!text) continue;
      stats.turns += 1;
      cleanTurns.push({ dia, speaker, text });

      const raw = appendRawTurn(root, {
        sessionId: `${sampleId}:${session.key}`,
        role: speaker,
        text: dia ? `[${dia}] ${dtPrefix}${speaker}: ${text}` : `${dtPrefix}${speaker}: ${text}`,
        ts: new Date(clock),
        source: 'locomo',
      });
      if (raw.ok) stats.rawWritten += 1;
      else stats.failed.push({ where: 'raw', dia, error: raw.error });
      clock += 60_000;
    }

    if (useWindow) {
      // 对话问答回合窗口（2-turn 对话块，与真实对话回合存储同口径：解决「问在 A、答在 B」的上下文割裂）
      for (let i = 0; i < cleanTurns.length; i += 2) {
        const pair = cleanTurns.slice(i, i + 2);
        const body = pair.map((t) => `${t.speaker}: ${t.text}`).join('\n');
        const tags = [...new Set(pair.flatMap((t) => (t.dia ? [t.dia, t.speaker] : [t.speaker])))];
        const dias = pair.map((t) => t.dia).filter(Boolean);
        const w = writeNode(
          root,
          { text: `${dtPrefix}${body}`, kind: 'life', tags, source: `locomo:${dias.join('+')}` },
          { force: true },
        );
        if (w.ok) {
          stats.nodesWritten += 1;
          for (const d of dias) diaToId.set(d, w.id);
        } else {
          stats.failed.push({ where: 'node', dia: dias[0] || '', reason: w.reason });
        }
      }
    } else {
      for (const t of cleanTurns) {
        const w = writeNode(
          root,
          { text: `${dtPrefix}${t.speaker}: ${t.text}`, kind: 'life', tags: t.dia ? [t.dia, t.speaker] : [t.speaker], source: `locomo:${t.dia}` },
          { force: true },
        );
        if (w.ok) {
          stats.nodesWritten += 1;
          if (t.dia) diaToId.set(t.dia, w.id);
        } else {
          stats.failed.push({ where: 'node', dia: t.dia, reason: w.reason });
        }
      }
    }
  }

  const lib = loadLibrary(root);
  const index = buildIndex(lib.items, bm25Options(cfg));
  return { root, diaToId, lib, index, cfg, stats };
}

// ---------------------------------------------------------------------------
// 单题判定
// ---------------------------------------------------------------------------

/** 一条记忆里承载的 dia_id（来自 tags） */
function diasOfItem(item) {
  const tags = Array.isArray(item?.tags) ? item.tags : [];
  return tags.filter((t) => typeof t === 'string' && /^D\d+:\d+$/.test(t));
}

/** 在 Top-K 里找第一个覆盖 evidence 的位次（1 起）；没命中返回 0 */
function rankOfMemoryHit(items, evidence) {
  if (!evidence.length) return 0;
  for (let i = 0; i < items.length; i += 1) {
    if (diasOfItem(items[i]).some((d) => evidence.includes(d))) return i + 1;
  }
  return 0;
}

/** 在原文层 Top-K 里找第一个正文含 `[dia]` 的位次（1 起）；没命中返回 0 */
function rankOfRawHit(hits, evidence) {
  if (!evidence.length) return 0;
  for (let i = 0; i < hits.length; i += 1) {
    const text = typeof hits[i]?.text === 'string' ? hits[i].text : '';
    if (evidence.some((d) => text.includes(`[${d}]`))) return i + 1;
  }
  return 0;
}

const isLowConfidenceAbstain = (r) => r?.confidence === 'low' || !Array.isArray(r?.items) || r.items.length === 0;

// ---------------------------------------------------------------------------
// 主评测
// ---------------------------------------------------------------------------

/**
 * 在 LoCoMo 形状的样本上跑一遍评测。
 *
 * @param {Array} samples  locomo10.json 那种数组（或任意同形数组）
 * @param {{topK?:number}} opts
 * @returns 见任务书 §4.3 的返回结构
 */
export async function evaluateLocomoDataset(samples, opts = {}) {
  const list = Array.isArray(samples) ? samples : [];
  const topK = Number.isFinite(opts.topK) && opts.topK > 0 ? Math.floor(opts.topK) : 5;
  const baseDir = opts.baseDir ?? mkdtempSync(join(tmpdir(), 'memorycore-locomo-'));
  const ownBase = !opts.baseDir;

  const report = {
    totalQuestions: 0,
    answeredQuestions: 0,
    adversarialQuestions: 0,
    topK,
    memoryRecall: { recallAtK: 0, mrr: 0, hits: 0, total: 0 },
    rawRecall: { recallAtK: 0, hits: 0, total: 0 },
    adversarialAbstainRate: 1,
    gender: undefined,
    byCategory: {},
  };
  delete report.gender;

  let memHit = 0;
  let memMrrSum = 0;
  let rawHit = 0;
  let advTotal = 0;
  let advAbstained = 0;
  const perSample = [];

  try {
    for (const sample of list) {
      const ing = ingestSample(baseDir, sample, opts);
      const qaList = Array.isArray(sample?.qa) ? sample.qa : [];
      const sampleRow = {
        sampleId: sample?.sample_id ?? '(no id)',
        turns: ing.stats.turns,
        nodes: ing.stats.nodesWritten,
        rawTurns: ing.stats.rawWritten,
        questions: qaList.length,
        failed: ing.stats.failed,
      };

      for (const qa of qaList) {
        const question = typeof qa?.question === 'string' ? qa.question : '';
        if (!question) continue;
        const evidence = Array.isArray(qa?.evidence)
          ? qa.evidence.filter((d) => typeof d === 'string' && d.trim() !== '')
          : [];
        const category = Number.isFinite(qa?.category) ? qa.category : 0;
        const adversarial = category === 5 || evidence.length === 0;

        report.totalQuestions += 1;
        // 100% 直调内核原生检索链路（按实验参数分别走 retrieve / retrieveEnhanced / deepRecall）
        let r;
        if (opts.llmUrl && opts.llmModel) {
          r = await deepRecall(ing.root, ing.lib.items, question, ing.cfg, {
            topK,
            index: ing.index,
            turnMode: 'work',
            deep: true,
            allowRaw: false,
            entityBridge: Boolean(opts.bridge),
            llmFollowup: {
              enabled: true,
              endpoint: opts.llmUrl,
              model: opts.llmModel,
              timeoutMs: 12000,
              maxFollowups: 2,
            },
          });
        } else if (opts.embedUrl) {
          r = await retrieveEnhanced(ing.root, ing.lib.items, question, ing.cfg, {
            topK,
            index: ing.index,
            entityBridge: Boolean(opts.bridge),
          });
        } else {
          r = retrieve(ing.lib.items, question, ing.cfg, {
            k: topK,
            index: ing.index,
            ...(opts.bridge ? { entityBridge: true } : {}),
          });
        }
        const rawRes = searchRaw(ing.root, question, { limit: topK });

        if (adversarial) {
          // cat 5 = 「这件事对话里根本没有」。判它对的唯一标准是它有没有闭嘴：
          // 低置信度闸门拦下，或压根没给条目。给了条目就算错，哪怕条目内容无害。
          report.adversarialQuestions += 1;
          advTotal += 1;
          if (isLowConfidenceAbstain(r)) advAbstained += 1;
          const cat = report.byCategory[category] ?? (report.byCategory[category] = { total: 0, hits: 0, recallAtK: 0 });
          cat.total += 1;
          if (isLowConfidenceAbstain(r)) cat.hits += 1;
          cat.recallAtK = cat.total ? cat.hits / cat.total : 0;
          continue;
        }

        report.answeredQuestions += 1;
        const memRank = rankOfMemoryHit(r.items ?? [], evidence);
        const rawRank = rankOfRawHit(rawRes.hits ?? [], evidence);
        if (memRank > 0) {
          memHit += 1;
          memMrrSum += 1 / memRank;
        }
        if (rawRank > 0) rawHit += 1;

        const cat = report.byCategory[category] ?? (report.byCategory[category] = { total: 0, hits: 0, recallAtK: 0 });
        cat.total += 1;
        if (memRank > 0) cat.hits += 1;
        cat.recallAtK = cat.total ? cat.hits / cat.total : 0;

        perSample.push({
          sampleId: sampleRow.sampleId,
          question,
          category,
          evidence,
          memoryRank: memRank,
          rawRank,
          confidence: r?.confidence ?? 'unknown',
          memoryItems: (r.items ?? []).length,
          queryUsed: question,
          droppedTokens: [],
        });
      }

      sampleRow.memoryHits = perSample.filter((x) => x.sampleId === sampleRow.sampleId && x.memoryRank > 0).length;
      perSample.length = perSample.length; // keep
      report.samples = report.samples ?? [];
      report.samples.push(sampleRow);
    }
  } finally {
    if (ownBase) rmSync(baseDir, { recursive: true, force: true });
  }

  report.memoryRecall = {
    recallAtK: report.answeredQuestions ? memHit / report.answeredQuestions : 0,
    // MRR 只在可答题上算：对抗题没有「正确位置」，算进去等于给分母掺水。
    // 没命中的题按 0 计入 —— 这正是「答不出来」该有的惩罚。
    mrr: report.answeredQuestions ? memMrrSum / report.answeredQuestions : 0,
    hits: memHit,
    total: report.answeredQuestions,
  };
  report.rawRecall = {
    recallAtK: report.answeredQuestions ? rawHit / report.answeredQuestions : 0,
    hits: rawHit,
    total: report.answeredQuestions,
  };
  // 没有对抗题时返回 1：一道该拒答的题都没出，就不存在「没拒答」这回事。
  // 1/1 === 1 精确成立，所以这里直接除，不写特判。
  report.adversarialAbstainRate = advTotal ? advAbstained / advTotal : 1;
  report.details = perSample;
  return report;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `用法：
  node eval/locomo-adapter.mjs --sample [--json]
  node eval/locomo-adapter.mjs --file <locomo10.json> [--limit N] [--json]
  node eval/locomo-adapter.mjs --download

  --sample     用内置离线样例跑（不联网、不读 eval/datasets、不需要 key）
  --file <p>   跑指定数据集（LoCoMo 官方格式：数组，元素含 conversation / qa）
  --limit N    只跑前 N 个 sample（数据集全量很慢，先看片段）
  --download   下载 locomo10.json 到 eval/datasets/（唯一会联网的模式）
  --json       stdout 只输出纯 JSON（人看的日志走 stderr）
  -h, --help   看这段`;

function parseArgs(argv) {
  const out = {
    sample: false,
    file: null,
    limit: 0,
    download: false,
    json: false,
    help: false,
    window: false,
    bridge: false,
    embedUrl: '',
    embedModel: 'bge-m3',
    rerankUrl: '',
    rerankModel: 'bge-reranker-v2-m3',
    llmUrl: '',
    llmModel: '',
  };
  const bad = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--sample') out.sample = true;
    else if (a === '--json') out.json = true;
    else if (a === '--download') out.download = true;
    else if (a === '--window') out.window = true;
    else if (a === '--bridge') out.bridge = true;
    else if (a === '--embed-url') { out.embedUrl = argv[++i] || ''; }
    else if (a === '--embed-model') { out.embedModel = argv[++i] || 'bge-m3'; }
    else if (a === '--rerank-url') { out.rerankUrl = argv[++i] || ''; }
    else if (a === '--rerank-model') { out.rerankModel = argv[++i] || 'bge-reranker-v2-m3'; }
    else if (a === '--llm-url') { out.llmUrl = argv[++i] || ''; }
    else if (a === '--llm-model') { out.llmModel = argv[++i] || ''; }
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--file') {
      const v = argv[i + 1];
      if (!v) bad.push('--file 后面缺路径');
      else {
        out.file = v;
        i += 1;
      }
    } else if (a.startsWith('--file=')) out.file = a.slice('--file='.length);
    else if (a === '--limit') {
      const v = Number(argv[i + 1]);
      if (!Number.isFinite(v) || v <= 0) bad.push('--limit 后面需要一个正整数');
      else {
        out.limit = Math.floor(v);
        i += 1;
      }
    } else if (a.startsWith('--limit=')) {
      const v = Number(a.slice('--limit='.length));
      if (!Number.isFinite(v) || v <= 0) bad.push('--limit 后面需要一个正整数');
      else out.limit = Math.floor(v);
    } else {
      bad.push(`认不得的参数：${a}`);
    }
  }
  return { args: out, bad };
}

class EvalError extends Error {}

async function download() {
  let res;
  try {
    res = await fetch(DATASET_URL);
  } catch (e) {
    throw new EvalError(
      `下载失败：连不上 ${DATASET_URL}（${e?.message ?? e}）。\n` +
        '这个模式需要联网；离线时请改用 --sample（内置样例，零网络），或手动把 locomo10.json 放到 eval/datasets/ 再用 --file 指过去。',
    );
  }
  if (!res.ok) {
    throw new EvalError(
      `下载失败：${DATASET_URL} 返回 HTTP ${res.status}。\n` +
        '请手动下载该文件放到 eval/datasets/locomo10.json，然后跑 --file eval/datasets/locomo10.json。',
    );
  }
  const text = await res.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EvalError('下载回来的内容不是合法 JSON（可能拿到的是错误页）。请手动下载后改用 --file。');
  }
  if (!Array.isArray(parsed)) throw new EvalError('下载回来的 JSON 不是数组，形状与 LoCoMo 官方不一致。');
  mkdirSync(dirname(DATASET_PATH), { recursive: true });
  writeFileSync(DATASET_PATH, text, 'utf8');
  return { path: DATASET_PATH, samples: parsed.length, bytes: Buffer.byteLength(text, 'utf8') };
}

function loadDataset(file, limit) {
  const abs = resolve(process.cwd(), file);
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (e) {
    throw new EvalError(
      `读不到数据集：${abs}（${e?.code ?? e?.message ?? e}）。\n` +
        '先跑 --download 下载，或改用 --sample 用内置样例跑通链路。',
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new EvalError(`数据集不是合法 JSON：${abs}（${e?.message ?? e}）`);
  }
  if (!Array.isArray(parsed)) throw new EvalError(`数据集形状不对：${abs} 应该是一个数组（LoCoMo 官方格式）。`);
  return { samples: limit > 0 ? parsed.slice(0, limit) : parsed, path: abs, total: parsed.length };
}

const pct = (x) => `${(x * 100).toFixed(1)}%`;

function printReport(report, meta, log) {
  log('');
  log(`# LoCoMo 适配器${meta.source ? `（${meta.source}）` : ''}`);
  log('');
  log(`  题数        ${report.totalQuestions}（可答 ${report.answeredQuestions} / 对抗 ${report.adversarialQuestions}）`);
  log(`  Top-K       ${report.topK}`);
  log('');
  log('  memoryRecall（提炼层 retrieve）');
  log(`    Recall@${report.topK}   ${pct(report.memoryRecall.recallAtK)}   ${report.memoryRecall.hits}/${report.memoryRecall.total}`);
  log(`    MRR         ${report.memoryRecall.mrr.toFixed(3)}`);
  log('');
  log('  rawRecall（原文层 searchRaw，同一份语料）');
  log(`    Recall@${report.topK}   ${pct(report.rawRecall.recallAtK)}   ${report.rawRecall.hits}/${report.rawRecall.total}`);
  log('');
  log(`  adversarialAbstainRate   ${pct(report.adversarialAbstainRate)}   ${report.adversarialQuestions ? '' : '（本集无对抗题，按 1 计）'}`.trimEnd());
  const cats = Object.keys(report.byCategory).sort();
  if (cats.length) {
    log('');
    log('  byCategory');
    for (const c of cats) {
      const row = report.byCategory[c];
      log(`    cat ${c.padEnd(2)}  ${pct(row.recallAtK).padStart(6)}   ${row.hits}/${row.total}`);
    }
  }
  if (meta.note) {
    log('');
    log(`  注：${meta.note}`);
  }
  log('');
}

async function main(argv) {
  const { args, bad } = parseArgs(argv);
  const log = (s = '') => process.stderr.write(`${s}\n`);
  if (bad.length) {
    log(`参数有问题：\n  ${bad.join('\n  ')}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return 0;
  }

  try {
    if (args.download) {
      const got = await download();
      log(`已下载：${got.path}（${got.samples} 个 sample，${got.bytes} 字节）`);
      if (!args.sample && !args.file) {
        // 只下载 -> 到此为止，不顺手跑（跑全量要几分钟，得让人自己决定）。
        process.stdout.write(`${JSON.stringify({ downloaded: got.path, samples: got.samples, bytes: got.bytes }, null, 2)}\n`);
        return 0;
      }
    }

    let samples;
    let source;
    let note;
    if (args.file) {
      const ds = loadDataset(args.file, args.limit);
      samples = ds.samples;
      source = `${args.file}${args.limit && args.limit < ds.total ? ` 前 ${args.limit}/${ds.total} 个 sample` : ` 全部 ${ds.total} 个 sample`}`;
      note = '这是官方数据集上的实测数字；数字只反映本版本的检索实现，别跨版本引用。';
    } else {
      // 默认走 --sample：没给 --file 又不下载，就用内置样例。
      // 这样 `node eval/locomo-adapter.mjs` 单跑也不会去碰网络。
      samples = FIXTURE;
      source = '内置离线样例';
      note = '这是自造的小样例，用途是验证链路可跑通，**不是基准成绩**，别引用这几个数字。';
    }

    const evalCfg = (args.embedUrl || args.rerankUrl)
      ? mergeConfig({
          ...(args.embedUrl ? {
            retrieve: { mode: 'full' },
            embedding: { mode: 'on', endpoint: args.embedUrl, model: args.embedModel, timeoutMs: 30000 },
          } : {}),
          ...(args.rerankUrl ? {
            enhancer: {
              enabled: true,
              rerank: {
                enabled: true,
                endpoint: args.rerankUrl,
                model: args.rerankModel,
                topN: 12,
                timeoutMs: 30000,
              },
            },
          } : {}),
        })
      : mergeConfig({});
    const report = await evaluateLocomoDataset(samples, {
      topK: 5,
      cfg: evalCfg,
      window: args.window,
      bridge: args.bridge,
      embedUrl: args.embedUrl || args.rerankUrl,
      llmUrl: args.llmUrl,
      llmModel: args.llmModel,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      printReport(report, { source, note }, log);
      process.stdout.write(`${JSON.stringify({ memoryRecall: report.memoryRecall, rawRecall: report.rawRecall, adversarialAbstainRate: report.adversarialAbstainRate }, null, 2)}\n`);
    }
    return 0;
  } catch (e) {
    if (e instanceof EvalError) {
      log(`错误：${e.message}`);
      return 1;
    }
    log(`未预期的错误：${e?.stack ?? e}`);
    return 1;
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
