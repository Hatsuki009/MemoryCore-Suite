// mem onboard —— 从你自己的会话建立的私有记忆库（2026-11-28）
//
// 主人定的方向（原话）：
//   「留空，让使用者或者使用者的agent可以直接选择他们自己的会话进行私有库的编写整理」
//
// 所以这里不预置任何编造的数据。流程是：
//   ① 扫会话 → 转成 CIF（中间格式，见 docs/CIF-会话中间格式.md）
//   ② 建库骨架
//   ③ 从会话生成**叙事**（不需要模型：按会话切段 + 抽关键句）
//   ④ 建自召回基线（验证库建对了）
//
// **抽"事实"这一步需要模型**，这里不做 —— 留成可选（用 mem write 或自己的 agent 跑）。
// 理由：每个人的 key、模型、预算都不同，不该替他们决定。README 会写清怎么接。
//
// 用法：
//   node bin/mem.mjs onboard --src <会话目录> [--dir <库根>] [--days 30]
//
// 注意：这是 SDK 层的实现，bin/mem.mjs 里只做参数转发。

import fs from 'node:fs';
import path from 'node:path';
import { readCif, groupBySession, inspectCif } from './cif.mjs';
import { buildIndex, scoreFromIndex } from './index.mjs';
import { mergeConfig, bm25Options } from './config.mjs';
import { discoverExternalSessions, readExternalSessionMessages } from './sessions-sync.mjs';

/**
 * 从一段对话里抽出"这次做了什么"的叙事（不用模型）。
 *
 * ⚠️ 2026-11-28 实测：这版**质量只是及格线**，别期待它能替代模型抽取。
 *   三个已知缺陷（第一次跑就全暴露了）：
 *     ① 时间倒挂 —— 会话跨天时，结束时间会比开始早（14:53–14:15）
 *     ② 混进机器内容 —— B站机器人的 `[Bot Inbox] ...`、工具返回的 `[{"content":...}]`
 *     ③ "结论"只是"最长那条"，不等于结论（有时最长的是报错堆栈）
 *
 *   所以 onboard 产出的叙事**只用来让用户看到"我的库长什么样"**，
 *   真正的叙事质量还得靠模型（见 README 的接法）。
 *   但这一步不能省：没有它，用户 clone 下来是个空库，感受不到任何东西。
 */
export function narrateSession(msgs) {
  if (!msgs.length) return [];

  /** 这条像不像机器产生的（不是人说的话） */
  const isMachine = (t) => {
    const s = String(t).trim();
    if (/^\[(Bot Inbox|Human DM|External mentions?)\]/.test(s)) return true;
    if (/^\[?(?:\{|\[)\s*["']/.test(s)) return true;        // 工具返回的 JSON（含 [] {} 开头）
    if (/^###\s/.test(s)) return true;                      // markdown 小标题
    // 自动化任务的固定话术（2026-11-28 实测漏网的）
    if (/没有可提取的黑话|No extractable slang/.test(s)) return true;
    if (/^(这一轮|本轮)(刷完|不用|已)/.test(s)) return true;
    if (/推荐流里挑了|判重表|已推送/.test(s)) return true;
    return false;
  };

  const users = msgs.filter((m) => m.role === 'user' && !isMachine(m.text));
  const asst = msgs.filter((m) => m.role === 'assistant' && !isMachine(m.text));
  if (!users.length && !asst.length) return [];

  const first = users[0] ?? asst[0];
  const lastMsg = msgs[msgs.length - 1];
  const day = String(first.time).slice(0, 10);
  const start = String(first.time).slice(11, 16);
  const end = String(lastMsg.time).slice(11, 16);
  // 修时间倒挂：结束早于开始时，只写开始时间（跨天的会话没法用一句表达）
  const span = end >= start ? `${start}–${end}` : start;

  const intent = (users[0]?.text ?? asst[0]?.text ?? '').replace(/\s+/g, ' ').slice(0, 70);

  // 结论：优先取"包含结论性词"的助手消息，其次取最长
  const CONCL = /(已|完成|结论|修好|搞定|可以了|通了|确认|结果是|最终)/;
  const scored = asst
    .map((m) => ({ m, score: (CONCL.test(m.text) ? 100 : 0) + Math.min(60, m.text.length / 10) }))
    .sort((a, b) => b.score - a.score);
  const conclusion = scored[0]?.m.text.replace(/\s+/g, ' ').slice(0, 120) ?? '';

  const lines = [`${day.slice(5)} ${span}，这轮在弄：${intent}`];
  if (conclusion) lines.push(`结论：${conclusion}`);
  const text = lines.join('。');

  return [{
    text,
    kind: 'work',
    tags: ['叙事', day.slice(5), '未精炼'],
    created: `${day}T${start}:00+08:00`,
    source: `onboard:${first.session}`,
  }];
}

/**
 * 跑一次 onboard。
 * @param {object} opts
 * @param {string} opts.src     会话目录（DSH 的 sessions 目录或其他，取决于转换器）
 * @param {string} opts.dir     库根
 * @param {number} [opts.days]  只处理最近 N 天
 * @param {boolean} [opts.keepCif] 保留中间 CIF 文件（默认保留，放库根下 cif/）
 * @param {(s:string)=>void} [opts.log]
 */
export function onboard(opts) {
  const log = opts.log ?? ((s) => console.log(s));
  const { src, dir } = opts;
  if (!src) throw new Error('缺 --src（会话目录）');
  if (!dir) throw new Error('缺 --dir（库根）');

  const days = Number(opts.days ?? 0) || 0;
  const cutoffMs = days > 0 ? Date.now() - days * 86400_000 : 0;

  // ---- ① 转 CIF（内置扫描器，支持 DSH .jsonl.zstd 与通用 .jsonl，不依赖外部 tools/）----
  const cifDir = path.join(dir, 'cif');
  fs.mkdirSync(cifDir, { recursive: true });
  const cifFile = path.join(cifDir, 'conversations.jsonl');
  log('[1/4] 扫会话 → CIF');

  if (!fs.existsSync(src)) {
    throw new Error(`找不到源会话目录：${src}`);
  }
  const found = discoverExternalSessions(dir, { watchDirs: [src], limit: 2000, includeSubagents: true });
  const cifLines = [];
  for (const s of found) {
    if (!s.filePath) continue;
    let parsed;
    try {
      parsed = readExternalSessionMessages(s.filePath);
    } catch {
      continue;
    }
    for (const m of parsed.messages || []) {
      const tsStr = String(m.ts || s.updatedAt || new Date().toISOString());
      const ms = Date.parse(tsStr);
      if (cutoffMs && Number.isFinite(ms) && ms < cutoffMs) continue;
      if (!m.text || !String(m.text).trim()) continue;
      cifLines.push(JSON.stringify({
        session: parsed.sessionId || s.sessionId,
        ts: tsStr,
        role: m.role === 'assistant' ? 'assistant' : 'user',
        text: String(m.text),
        origin: s.source || 'jsonl',
      }));
    }
  }
  fs.writeFileSync(cifFile, cifLines.join('\n') + (cifLines.length ? '\n' : ''), 'utf8');
  const info = inspectCif(cifFile);
  log(`       ${info.total} 条消息 / ${info.sessions} 个会话 / ${info.firstTime?.slice(0, 10) || '-'} ~ ${info.lastTime?.slice(0, 10) || '-'}`);

  // ---- ② 建库骨架 ----
  log('[2/4] 建库骨架');
  const nodesDir = path.join(dir, 'nodes');
  fs.mkdirSync(nodesDir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'index'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'raw'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'work'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'narrative'), { recursive: true });
  const nodesFile = path.join(nodesDir, 'nodes.jsonl');
  if (!fs.existsSync(nodesFile)) fs.writeFileSync(nodesFile, '', 'utf8');
  const cfgFile = path.join(dir, 'config.json');
  if (!fs.existsSync(cfgFile)) fs.writeFileSync(cfgFile, '{}\n', 'utf8');

  // ---- ③ 生成叙事 ----
  log('[3/4] 从会话生成叙事');
  const msgs = readCif(cifFile);
  const bySession = groupBySession(msgs);
  const narrative = [];
  let skippedAuto = 0;
  for (const [, arr] of bySession) {
    // 跳过自动化会话（2026-11-28 加）：
    //   实测「B站机器人的 Inbox 消息」「群聊黑话抽取器」也产出了叙事，
    //   内容全是「本轮不用再回复」「[] 这里没有可提取的黑话」—— 那不是"我们做了什么"。
    //   判据用 origin/预设，以及内容特征（都是英文指令式或纯 JSON）。
    const firstMsg = arr[0] ?? {};
    const origin = String(firstMsg.origin ?? '');
    const preset = String(firstMsg.meta?.preset ?? '');
    const isAuto = origin === 'bot'
      || /(deepseekbot|bili|slang|duty|scroll)/i.test(preset)
      || arr.every((m) => /^(\[\]|\s*)$/.test(String(m.text).trim()));
    if (isAuto) { skippedAuto += 1; continue; }
    const items = narrateSession(arr);
    for (const it of items) narrative.push(it);
  }
  if (skippedAuto) log(`       跳过 ${skippedAuto} 个自动化会话（机器人/黑话抽取等）`);
  // id 用 n9xxxx 段（与事实库的 n1xxxx 避开；索引要求 n+数字，否则 N=0）
  narrative.sort((a, b) => String(a.created).localeCompare(String(b.created)));
  narrative.forEach((it, i) => { it.id = `n${90001 + i}`; });

  const narrFile = path.join(dir, 'narrative', 'nodes-narrative.jsonl');
  fs.writeFileSync(narrFile, narrative.map((n) => JSON.stringify(n)).join('\n') + (narrative.length ? '\n' : ''), 'utf8');
  log(`       生成 ${narrative.length} 条叙事（${bySession.size} 个会话）`);

  // ---- ④ 建自召回基线 ----
  log('[4/4] 建自召回基线');
  const cfg = mergeConfig(JSON.parse(fs.readFileSync(cfgFile, 'utf8')));
  const index = buildIndex(narrative, bm25Options(cfg));
  let hit1 = 0;
  let hit5 = 0;
  let judged = 0;
  for (const n of narrative) {
    // ⚠️ 别拿正文前 30 字当 query —— 词面必然重合，会得到 100% 的假基线（第一版就是这样）。
    // 改用**日期 + 该会话里提到的第一个中文名词**，更像人会问的样子：
    //   「11-14 群消息」而不是「11-14 11:29 群管理员说在群里 @ 了Assistant却没反应」
    const m = String(n.text).match(/^(\d{2}-\d{2})\s/);
    const day = m ? m[1] : '';
    const nouns = [...String(n.text).matchAll(/[\u4e00-\u9fff]{2,4}/g)]
      .map((x) => x[0])
      .filter((w) => !/^(这轮|在弄|结论|那轮|一个|什么|怎么|因为|所以|但是|如果|然后|当天|上午|下午|晚上|开始|之后)/.test(w))
      .slice(0, 2);
    if (!nouns.length) continue;
    const q = `${day} ${nouns.join(' ')}`.trim();
    if (!q) continue;
    judged += 1;
    const scores = scoreFromIndex(index, q, bm25Options(cfg));
    const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([seq]) => `n${seq}`);
    const rank = ranked.indexOf(n.id);
    if (rank === 0) hit1 += 1;
    if (rank >= 0) hit5 += 1;
  }
  const total = judged || 1;
  fs.writeFileSync(path.join(dir, 'baseline-onboard.json'), JSON.stringify({
    madeAt: new Date().toISOString(),
    note: '入职自检基线：query = 「日期 + 会话里提到的头两个中文名词」，期望召回那条叙事。'
      + '刻意不用正文前 30 字（那样词面重合，会得出 100% 的假基线）。',
    judged, narrative: narrative.length,
    hit1, hit5,
    hit1Rate: Number((hit1 / total).toFixed(4)),
    hit5Rate: Number((hit5 / total).toFixed(4)),
  }, null, 2), 'utf8');

  log(`       可判 ${judged}/${narrative.length} 条：Top-1 ${hit1} (${((hit1 / total) * 100).toFixed(1)}%)，Top-5 ${hit5} (${((hit5 / total) * 100).toFixed(1)}%)`);
  log('');
  log('完成。下一步（可选，需要模型）：');
  log(`  mem write --dir "${dir}" "一条事实" --tags 标签`);
  log('  或者让你的 agent 读 cif/conversations.jsonl，按 memory-extract 的 prompt 抽事实。');

  return { dir, cifFile, narrFile, messages: info.total, sessions: info.sessions, narrative: narrative.length, hit1, hit5 };
}
