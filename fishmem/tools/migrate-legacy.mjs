#!/usr/bin/env node
// memorycore/tools/migrate-legacy.mjs —— 把 M0 的「邻域索引」搬进 memorycore 的节点格式
//
// 为什么需要它：桥上那套 20e 邻域索引（state/agents/memory/nodes/NN.jsonl，807 条）
// 字段是 {id,text,tags,refs,src}，memorycore 的节点契约是
// {v,id,text,kind,tags,source,created,weight,dead,supersededBy}。
// 少了 kind/created/v/source，检索侧的配额（work floor）、时间衰减全都不成立；
// 也不该让检索跑在一份「格式不对但碰巧能读」的数据上。
//
// 铁律（99d §12）：
//   1. **迁移不允许改原文一个字** —— text 原样抄，一个字都不动。
//   2. 保留原 id（只做大小写归一：N7019 → n7019，好让 store 的 n<digits> 快筛认得出）。
//   3. 源目录只读，一个字节都不写；产物写进目标根（默认 memorycore/memory）。
//
// 用法：
//   node tools/migrate-legacy.mjs                       # 默认从 qq-bridge 的库搬进 memorycore/memory
//   node tools/migrate-legacy.mjs --from <dir> --to <root> --dry
//
// 产物：<root>/nodes/nodes.jsonl（全量重写）+ <root>/logs/migrate-legacy-<日期>.json（对账）

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('../', import.meta.url)); // memorycore/

// 册号 → kind。99d §12 点名的三条（95→work、45→life、40→style）照抄，
// 其余按「这册讲的是什么」判：桥接/机器/计费/史实/待办都是工作事实；
// 表情与踩坑、本地 TTS 三条路是可复用的操作知识（skill）。
const KIND_BY_BOOK = {
  '00': 'work',  // 开工须知
  '10': 'work',  // 机器与 DSH
  '20': 'work',  // 桥接大事记
  '20b': 'work',
  '30': 'skill', // 表情与踩坑
  '40': 'style', // 约定与说话风格
  '40b': 'style',
  '45': 'life',  // 场景记忆
  '50': 'work',  // 计费与档位
  '70': 'work',  // 待办与史实
  '95': 'work',
  '97': 'skill', // 本地 TTS 三条路
};

const DEFAULT_FROM = path.join(HERE, '..', 'qq-bridge', 'state', 'agents', 'memory', 'nodes');
const DEFAULT_TO = path.join(HERE, 'memory');

function parseArgs(argv) {
  const out = { from: null, to: null, dry: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry') out.dry = true;
    else if (a === '--from') out.from = argv[++i];
    else if (a === '--to') out.to = argv[++i];
    else if (a === '--help' || a === '-h') out.help = true;
  }
  return out;
}

/** 册号 → 该册 md 的 mtime（当 created 用；旧节点没有 created，只能这样近似）*/
function bookMtimeMs(corpusRoot, book) {
  try {
    const files = fs.readdirSync(corpusRoot).filter((f) => f.endsWith('.md'));
    const hit = files.find((f) => f.startsWith(`${book}-`)) ?? files.find((f) => f.startsWith(book));
    if (!hit) return null;
    return fs.statSync(path.join(corpusRoot, hit)).mtimeMs;
  } catch {
    return null;
  }
}

const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write('用法：migrate-legacy.mjs [--from <nodesDir>] [--to <root>] [--dry]\n');
    return 0;
  }
  const fromDir = args.from ?? DEFAULT_FROM;
  const toRoot = args.to ?? DEFAULT_TO;
  const corpusRoot = path.dirname(fromDir); // nodes/ 的上一级 = 记忆库根（分册 md 在这儿）

  if (!fs.existsSync(fromDir)) {
    process.stderr.write(`源目录不存在：${fromDir}\n`);
    return 2;
  }

  const files = fs.readdirSync(fromDir).filter((f) => f.endsWith('.jsonl')).sort();
  const used = new Map();       // id → 出处
  const out = [];
  const skipped = [];
  const kindCount = {};

  for (const file of files) {
    const book = file.replace(/\.jsonl$/, '');
    const kind = KIND_BY_BOOK[book] ?? 'work';
    const createdMs = bookMtimeMs(corpusRoot, book) ?? Date.now();
    const raw = fs.readFileSync(path.join(fromDir, file), 'utf8');
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      let o;
      try {
        o = JSON.parse(line);
      } catch (e) {
        skipped.push({ file, no: i + 1, why: `坏行：${e.message}` });
        continue;
      }
      const id = String(o.id ?? '').toLowerCase();
      const text = typeof o.text === 'string' ? o.text : '';
      if (!id || !text) {
        skipped.push({ file, no: i + 1, why: '缺 id 或 text' });
        continue;
      }
      if (used.has(id)) {
        skipped.push({ file, no: i + 1, why: `id 撞车：${id} 已在 ${used.get(id)}` });
        continue;
      }
      used.set(id, `${file}:${i + 1}`);
      kindCount[kind] = (kindCount[kind] ?? 0) + 1;
      out.push({
        v: 1,
        id,
        text,                                    // ← 原文照抄，不 trim 不改写
        kind,
        created: iso(createdMs),
        source: String(o.src ?? `${file}:${i + 1}`),
        tags: Array.isArray(o.tags) ? o.tags : [],
        refs: Array.isArray(o.refs) ? o.refs : [], // 旧字段，留着当证据（检索不读）
        weight: 0.5,
        dead: false,
        supersededBy: null,
      });
    }
  }

  out.sort((a, b) => a.id.localeCompare(b.id, 'en'));

  const summary = {
    at: new Date().toISOString(),
    from: fromDir,
    to: toRoot,
    files: files.length,
    nodes: out.length,
    kinds: kindCount,
    skipped,
  };

  if (args.dry) {
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n（--dry：没有写任何文件）\n`);
    return 0;
  }

  fs.mkdirSync(path.join(toRoot, 'nodes'), { recursive: true });
  fs.mkdirSync(path.join(toRoot, 'logs'), { recursive: true });
  const target = path.join(toRoot, 'nodes', 'nodes.jsonl');
  const body = out.map((o) => JSON.stringify(o)).join('\n') + (out.length ? '\n' : '');
  fs.writeFileSync(target, body, 'utf8');

  const report = path.join(toRoot, 'logs', `migrate-legacy-${iso(Date.now()).slice(0, 10).replace(/-/g, '')}.json`);
  fs.writeFileSync(report, JSON.stringify(summary, null, 2) + '\n', 'utf8');

  process.stdout.write(
    `迁移完成：${out.length} 条 → ${target}\n`
    + `分布：${JSON.stringify(kindCount)}\n`
    + `跳过：${skipped.length} 条${skipped.length ? `（前三条：${skipped.slice(0, 3).map((s) => s.why).join(' / ')}）` : ''}\n`
    + `对账：${report}\n`,
  );
  return 0;
}

process.exit(main());
