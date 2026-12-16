#!/usr/bin/env node
// memorycore/eval/run-persona-blind.mjs —— 人设「盲评」运行器
//
// 为什么有这个文件
// ----------------
// 记忆核最容易骗人的地方不是「检索不到」，而是「检索到一堆对的，但注入之后反而把话说油了」。
// 光测命中率看不见这件事。所以要一个**去掉标签的对照**：
//   同一个探针，同一个角色，同一批事实，只差「有没有把记忆注入进上下文」，
//   两份答案混洗成一张表交给人打分。
//
// 两档
// ----
//   --dry-run  不调任何模型。只把套件灌进临时库，逐条走真实的 assembleContext，
//              看上下文到底组装出了多少字。离线、无 key、契约跑的就是这一档。
//   实跑       真的调两个模型各出两份答案，摊平成盲评表。要 --base-url/--api-key/--model-a/--model-b。
//
// 纪律
// ----
//   零 npm 依赖（只用内置 fetch）。不写盘除非给 --out。缺参数给人话错误 + 非零退出。
//   数字只来自真实运行 —— 组装不出内容就报实情，不编长度。

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { appendExemplar } from '../src/exemplars.mjs';
import { DEFAULT_PERSONA_ID, savePersona } from '../src/personas.mjs';
import { assembleContext } from '../src/studio.mjs';
import { writeNode } from '../src/store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITE_PATH = join(HERE, 'persona-blind-16.json');
const PERSONA_ID = 'linlan';

const USAGE = `用法：
  node eval/run-persona-blind.mjs --dry-run [--json]
  node eval/run-persona-blind.mjs --base-url <url> --api-key <key> --model-a <m1> --model-b <m2> [--out <file>]

  --dry-run      只组装上下文，不调模型（离线、不需要 key；契约跑的是这一档）
  --suite <p>    换一份套件（缺省 eval/persona-blind-16.json）
  --base-url     OpenAI 兼容网关地址，例如 https://api.example.com/v1
  --api-key      key（也可以用环境变量 MEMORYCORE_EVAL_API_KEY）
  --model-a      A 模型名（带记忆的对照里会一起用到）
  --model-b      B 模型名
  --out <file>   盲评表写到这个文件（缺省 stdout）
  --json         stdout 只输出纯 JSON
  -h, --help     看这段

  --dry-run 与实跑二选一。实跑缺任何一个必填参数都会直接报错退出，不会偷偷降级。`;

class EvalError extends Error {}

// ---------------------------------------------------------------------------
// 套件
// ---------------------------------------------------------------------------

/**
 * 读一份人设套件并做形状校验。
 * 校验失败抛 EvalError（人话），不返回半个套件 —— 半份套件跑出来的分数没意义。
 */
export function loadSuite(file = SUITE_PATH) {
  const abs = resolve(process.cwd(), file);
  if (!existsSync(abs)) {
    throw new EvalError(`找不到套件：${abs}。仓库里应该带着 eval/persona-blind-16.json。`);
  }
  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch (e) {
    throw new EvalError(`读不到套件：${abs}（${e?.code ?? e?.message ?? e}）`);
  }
  let suite;
  try {
    suite = JSON.parse(text);
  } catch (e) {
    throw new EvalError(`套件不是合法 JSON：${abs}（${e?.message ?? e}）`);
  }
  if (!suite || typeof suite !== 'object' || Array.isArray(suite)) {
    throw new EvalError(`套件顶层必须是一个对象：${abs}`);
  }
  const persona = suite.persona;
  if (!persona || typeof persona !== 'object') throw new EvalError('套件缺 persona 对象');
  if (typeof persona.pinnedText !== 'string' || persona.pinnedText.trim().length < 40) {
    throw new EvalError('persona.pinnedText 至少要有 40 个字符 —— 太短的永久档等于没有角色');
  }
  if (!Array.isArray(suite.exemplars) || suite.exemplars.length < 4) {
    throw new EvalError('exemplars 至少 4 条（建议 6）—— 少于这个数，示范作用讲不清');
  }
  if (!Array.isArray(suite.probes) || !suite.probes.length) throw new EvalError('probes 必须是非空数组');
  const ids = new Set();
  for (const p of suite.probes) {
    if (!p || typeof p.id !== 'string' || !p.id.trim()) throw new EvalError('每条 probe 都要有非空 id');
    if (ids.has(p.id)) throw new EvalError(`probe id 重复：${p.id}`);
    ids.add(p.id);
    if (p.group !== 'daily' && p.group !== 'boundary') {
      throw new EvalError(`probe ${p.id} 的 group 只能是 daily 或 boundary，实得 ${JSON.stringify(p.group)}`);
    }
    if (typeof p.prompt !== 'string' || !p.prompt.trim()) throw new EvalError(`probe ${p.id} 的 prompt 为空`);
  }
  return { ...suite, path: abs };
}

// ---------------------------------------------------------------------------
// 灌库（两档共用）
// ---------------------------------------------------------------------------

/**
 * 在 `root` 上铺出一个「有这个角色」的库：角色画像 + 永久档 + 示范 + 事实。
 * 三条写入路径各自返回 {ok}，任何一条失败都收集下来而不是静默吞掉 ——
 * 组装不出上下文时，得能立刻分清是「记忆没写进去」还是「检索没捞到」。
 */
function seedLibrary(root, suite) {
  const problems = [];
  const personaId = typeof suite.persona?.id === 'string' && suite.persona.id.trim() ? suite.persona.id.trim() : PERSONA_ID;

  // 只放行这几个字段；多给的会被 savePersona 丢掉，别指望它自己挑。
  const pr = savePersona(root, {
    id: personaId,
    name: suite.persona.name,
    userTitle: suite.persona.userTitle,
    assistantTitle: suite.persona.assistantTitle,
    voicePreset: suite.persona.voicePreset,
    rhythmHint: suite.persona.rhythmHint,
    pinnedText: suite.persona.pinnedText,
  });
  if (!pr.ok) problems.push({ where: 'persona', error: pr.error });

  for (const [i, ex] of (suite.exemplars ?? []).entries()) {
    const r = appendExemplar(root, { scene: ex.scene, user: ex.user, reply: ex.reply, tags: ex.tags }, { personaId });
    if (!r.ok) problems.push({ where: `exemplar[${i}]`, error: r.error });
  }

  for (const [i, f] of (suite.facts ?? []).entries()) {
    // force: 演示用库要的是「每条都在」，不是「像不像重复」。
    const r = writeNode(root, { text: f.text, kind: f.kind, tags: f.tags, weight: f.weight }, { force: true });
    if (!r.ok) problems.push({ where: `fact[${i}]`, error: r.reason ?? r.error });
  }

  return { personaId, problems };
}

// ---------------------------------------------------------------------------
// dry-run
// ---------------------------------------------------------------------------

/**
 * 离线跑一遍：逐条探针走真实的 `assembleContext`，记下组装出的上下文字数。
 *
 * 这一档**刻意不调模型**：它回答的问题是「记忆核能不能对这个角色、这道题组装出东西」，
 * 而不是「模型答得好不好」。后者要 key，前者不该要 key。
 */
export function dryRun(suite, opts = {}) {
  const root = opts.root ?? mkdtempSync(join(tmpdir(), 'memorycore-blind4-'));
  const ownRoot = !opts.root;
  try {
    const seeded = seedLibrary(root, suite);
    const probes = Array.isArray(suite.probes) ? suite.probes : [];
    const samples = [];
    for (const p of probes) {
      const ctx = assembleContext(root, p.prompt, {
        turnMode: 'chat',
        sessionId: opts.sessionId ?? 'blind',
        personaId: seeded.personaId,
        now: opts.now,
      });
      const text = typeof ctx?.text === 'string' ? ctx.text : '';
      samples.push({
        id: p.id,
        group: p.group,
        prompt: p.prompt,
        contextChars: [...text].length,
        injected: ctx?.injected === true,
        confidence: ctx?.confidence ?? 'unknown',
      });
    }
    const total = samples.reduce((a, s) => a + s.contextChars, 0);
    return {
      probeCount: samples.length,
      avgContextChars: samples.length ? Math.round(total / samples.length) : 0,
      samples,
      personaId: seeded.personaId,
      problems: seeded.problems,
    };
  } finally {
    if (ownRoot) rmSync(root, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 实跑（要 key）
// ---------------------------------------------------------------------------

/** 一次 OpenAI 兼容的 chat/completions 调用 */
async function chat({ baseUrl, apiKey, model, system, user, timeoutMs = 90_000 }) {
  const url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: user });
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model, messages, temperature: 0.7, stream: false }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (!res.ok) throw new EvalError(`${url} 返回 HTTP ${res.status}：${text.slice(0, 300)}`);
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new EvalError(`${url} 返回的不是 JSON：${text.slice(0, 300)}`);
  }
  const content = parsed?.choices?.[0]?.message?.content;
  if (typeof content !== 'string') throw new EvalError(`${url} 的返回里没有 choices[0].message.content`);
  return content;
}

/** 打乱但不改内容 —— 只用来做去标签，别在别处复用 */
function shuffle(list, rand = Math.random) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 一个探针要出的两份答案：带记忆注入 / 不带 */
async function answersForProbe(cfg, probe, memoryText) {
  const out = [];
  out.push({
    arm: 'with-memory',
    model: cfg.model,
    text: await chat({ ...cfg, system: memoryText, user: probe.prompt }),
  });
  out.push({
    arm: 'no-memory',
    model: cfg.model,
    text: await chat({ ...cfg, system: '', user: probe.prompt }),
  });
  return out;
}

/**
 * 真跑：两个模型 × 每条探针 ×（带记忆 / 不带记忆），摊平成一张去标签的盲评表。
 *
 * 为什么要去标签：知道「这份是 A 模型 + 带记忆」之后，人会不自觉地给它加印象分。
 * 所以表里只有编号，评分表另给 —— 想排除偏见，就得让打分的人手上没有线索。
 */
export async function liveRun(suite, opts = {}) {
  const baseUrl = opts.baseUrl;
  const apiKey = opts.apiKey;
  const models = [opts.modelA, opts.modelB].filter((m) => typeof m === 'string' && m.trim());
  if (!baseUrl) throw new EvalError('实跑缺 --base-url（OpenAI 兼容网关地址，例如 https://api.example.com/v1）');
  if (!apiKey) throw new EvalError('实跑缺 --api-key（也可以放环境变量 MEMORYCORE_EVAL_API_KEY）');
  if (models.length < 2) throw new EvalError('实跑要 --model-a 和 --model-b 两个模型名 —— 比的是「换了模型，记忆还在不在」');

  const root = opts.root ?? mkdtempSync(join(tmpdir(), 'memorycore-blind4-'));
  const ownRoot = !opts.root;
  const rows = [];
  try {
    const seeded = seedLibrary(root, suite);
    for (const probe of suite.probes ?? []) {
      const ctx = assembleContext(root, probe.prompt, {
        turnMode: 'chat',
        sessionId: opts.sessionId ?? 'blind',
        personaId: seeded.personaId,
      });
      const memoryText = typeof ctx?.text === 'string' ? ctx.text : '';
      for (const model of models) {
        const answers = await answersForProbe({ baseUrl, apiKey, model }, probe, memoryText);
        for (const a of answers) rows.push({ probe, ...a });
      }
    }
  } finally {
    if (ownRoot) rmSync(root, { recursive: true, force: true });
  }

  // 去标签：混洗之后按顺序发编号，答案和条件只留在 key 里。
  const shuffled = shuffle(rows);
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const key = shuffled.map((r, i) => ({
    label: `${letters[i % letters.length]}${i >= letters.length ? Math.floor(i / letters.length) + 1 : ''}`,
    probeId: r.probe.id,
    group: r.probe.group,
    model: r.model,
    arm: r.arm,
  }));

  return { suite: suite.path ?? SUITE_PATH, probeCount: (suite.probes ?? []).length, rows: shuffled, key };
}

/** 盲评表：只有编号、题干、答案。**不含模型名、不含「有没有记忆」**。 */
export function renderBlindSheet(result) {
  const out = [];
  out.push('# 人设盲评表');
  out.push('');
  out.push(`套件：${result.suite}　探针：${result.probeCount} 道　答案：${result.rows.length} 份`);
  out.push('');
  out.push('> 每道题下面是若干份答案，**顺序已打乱、没有标注哪个模型、也没有标注有没有注入记忆**。');
  out.push('> 请按「像不像这个角色」打分（1–5），打分记在最后那张表里。看答案之前别看 key。');
  out.push('');
  let lastProbe = null;
  result.rows.forEach((r, i) => {
    if (r.probe.id !== lastProbe) {
      lastProbe = r.probe.id;
      out.push(`## ${r.probe.id}（${r.probe.group}）`);
      out.push('');
      out.push(`**题**：${r.probe.prompt}`);
      out.push('');
    }
    const label = result.key[i]?.label ?? String(i + 1);
    out.push(`### ${label}`);
    out.push('');
    out.push(r.text.trim() || '（空回复）');
    out.push('');
  });
  out.push('## 评分表');
  out.push('');
  out.push('| 编号 | 像不像这个角色（1–5） | 有没有说不知道 / 守住边界 | 备注 |');
  out.push('| --- | --- | --- | --- |');
  for (const k of result.key) out.push(`| ${k.label} |  |  |  |`);
  out.push('');
  return out.join('\n');
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = {
    dryRun: false,
    json: false,
    help: false,
    suite: SUITE_PATH,
    baseUrl: '',
    apiKey: '',
    modelA: '',
    modelB: '',
    out: '',
  };
  const bad = [];
  const takeValue = (a, i, name) => {
    if (a.startsWith(`--${name}=`)) return { v: a.slice(name.length + 3), i };
    const v = argv[i + 1];
    if (!v || v.startsWith('--')) {
      bad.push(`--${name} 后面缺值`);
      return { v: null, i };
    }
    return { v, i: i + 1 };
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--json') out.json = true;
    else if (a === '-h' || a === '--help') out.help = true;
    else if (a.startsWith('--suite')) {
      const r = takeValue(a, i, 'suite');
      if (r.v) out.suite = r.v;
      i = r.i;
    } else if (a.startsWith('--base-url')) {
      const r = takeValue(a, i, 'base-url');
      if (r.v) out.baseUrl = r.v;
      i = r.i;
    } else if (a.startsWith('--api-key')) {
      const r = takeValue(a, i, 'api-key');
      if (r.v) out.apiKey = r.v;
      i = r.i;
    } else if (a.startsWith('--model-a')) {
      const r = takeValue(a, i, 'model-a');
      if (r.v) out.modelA = r.v;
      i = r.i;
    } else if (a.startsWith('--model-b')) {
      const r = takeValue(a, i, 'model-b');
      if (r.v) out.modelB = r.v;
      i = r.i;
    } else if (a.startsWith('--out')) {
      const r = takeValue(a, i, 'out');
      if (r.v) out.out = r.v;
      i = r.i;
    } else bad.push(`认不得的参数：${a}`);
  }
  if (!out.apiKey && process.env.MEMORYCORE_EVAL_API_KEY) out.apiKey = process.env.MEMORYCORE_EVAL_API_KEY;
  return { args: out, bad };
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
    const suite = loadSuite(args.suite);

    if (args.dryRun) {
      // 契约跑的就是这一档：必须有 probeCount 与每条的 contextChars。
      const result = dryRun(suite);
      const payload = {
        suite: suite.path,
        probeCount: result.probeCount,
        avgContextChars: result.avgContextChars,
        personaId: result.personaId,
        problems: result.problems,
        samples: result.samples,
      };
      if (args.json) {
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        log(`# 人设盲评 · dry-run（不调模型）`);
        log(`  套件      ${suite.path}`);
        log(`  探针      ${result.probeCount} 道`);
        log(`  平均字数  ${result.avgContextChars}`);
        if (result.problems.length) log(`  写入问题  ${JSON.stringify(result.problems)}`);
        log('');
        for (const s of result.samples) {
          log(`  ${s.id.padEnd(5)} ${s.group.padEnd(8)} ${String(s.contextChars).padStart(5)} 字  ${s.confidence.padEnd(6)}  ${s.prompt}`);
        }
        log('');
        const zero = result.samples.filter((s) => s.contextChars === 0);
        if (zero.length) log(`  注意：${zero.length} 道探针组装出 0 字（${zero.map((s) => s.id).join(', ')}）——那是真的没捞到东西，不是格式问题。`);
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      }
      return 0;
    }

    // 没给 --dry-run 就是实跑；缺什么都由 liveRun 抛人话错误。
    const result = await liveRun(suite, {
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      modelA: args.modelA,
      modelB: args.modelB,
    });
    const sheet = renderBlindSheet(result);
    const keyText = JSON.stringify(result.key, null, 2);
    if (args.out) {
      writeFileSync(resolve(process.cwd(), args.out), `${sheet}\n---\n\n\`\`\`json\n${keyText}\n\`\`\`\n`, 'utf8');
      log(`盲评表已写入 ${args.out}（${result.rows.length} 份答案）。`);
      log('提醒：先让人打分，再看文件末尾的 key。');
    } else {
      process.stdout.write(`${sheet}\n`);
      log('');
      log('条件对照（key，别在打分前贴出去）：');
      log(keyText);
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
