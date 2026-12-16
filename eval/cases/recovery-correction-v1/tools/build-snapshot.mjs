#!/usr/bin/env node
// 生成脱敏的初始快照（仅用于 recovery-correction-v1 黄金用例）。
// 该工具只写入显式给出的空目录，不读取或修改任何真实记忆库。

import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITE_ROOT = resolve(HERE, '../../../..');
const { initMemory } = await import(pathToFileURL(join(SUITE_ROOT, 'memorycore/src/init.mjs')).href);
const { writeNode, REL } = await import(pathToFileURL(join(SUITE_ROOT, 'memorycore/src/store.mjs')).href);

function parseArgs(argv) {
  const out = { dir: '', force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--out' || a === '--dir') out.dir = argv[++i] ?? '';
    else if (a.startsWith('--out=')) out.dir = a.slice('--out='.length);
    else if (a.startsWith('--dir=')) out.dir = a.slice('--dir='.length);
    else if (a === '--force') out.force = true;
    else if (a === '--help' || a === '-h') {
      process.stdout.write('用法：node tools/build-snapshot.mjs --out <空目录> [--force]\n');
      process.exit(0);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.dir) {
  process.stderr.write('必须提供 --out <目录>\n');
  process.exit(2);
}

const outDir = resolve(args.dir);
const forbidden = [
  resolve(SUITE_ROOT, 'memorycore/memory'),
  resolve(SUITE_ROOT, '../fishmem/memory'),
];
for (const bad of forbidden) {
  if (outDir.toLowerCase() === bad.toLowerCase()) {
    process.stderr.write(`拒绝写入疑似生产记忆目录：${outDir}\n`);
    process.exit(2);
  }
}
if (existsSync(outDir)) {
  const entries = readdirSync(outDir);
  if (entries.length > 0) {
    if (!args.force) {
      process.stderr.write(`目标目录非空，拒绝覆盖：${outDir}\n`);
      process.exit(2);
    }
    if (!outDir.toLowerCase().includes(`${sep}recovery-correction-v1${sep}`)
      && !outDir.toLowerCase().includes(`${sep}c${sep}runs${sep}`)) {
      process.stderr.write(`--force 仅允许 recovery-correction-v1 或 C/runs 下的隔离目录：${outDir}\n`);
      process.exit(2);
    }
    rmSync(outDir, { recursive: true, force: true });
  }
}

const init = initMemory({ dir: outDir });
if (!init.ok) {
  process.stderr.write(`初始化合成快照失败：${init.error || init.checks?.writable}\n`);
  process.exit(1);
}

for (const rel of ['00-永久.example.md', 'work/current-task.example.md', '.gitignore']) {
  const p = join(outDir, rel);
  if (existsSync(p)) rmSync(p, { force: true });
}

// 原文层（脱敏合成对话）。rawFile 路径必须匹配 raw/YYYYMM/<safeSid>.jsonl。
const rawFiles = {
  'raw/202612/syn-recovery-01.jsonl': [
    {
      sessionId: 'syn-recovery-01',
      ts: '2026-11-28T14:58:00+08:00',
      role: 'user',
      text: '青禾同步器的断点续传方案定了吗？',
    },
    {
      sessionId: 'syn-recovery-01',
      ts: '2026-11-28T15:00:00+08:00',
      role: 'assistant',
      text: '定了：采用幂等批次清单方案，不做双写日志。',
    },
  ],
  'raw/202612/syn-recovery-02.jsonl': [
    {
      sessionId: 'syn-recovery-02',
      ts: '2026-12-15T09:38:00+08:00',
      role: 'user',
      text: 'retry-backoff 分支改到哪了？为什么构建失败？',
    },
    {
      sessionId: 'syn-recovery-02',
      ts: '2026-12-15T09:45:00+08:00',
      role: 'assistant',
      text: '最大退避上限的补丁尚未合并；test-backoff-cap 在时钟回拨 350ms 时算出 600001ms，触发 ERR_BACKOFF_CAP。最后成功版本是 v0.9.3，回归 12/12。下一步先修上限计算，再重跑回归并合并。',
    },
  ],
  'raw/202612/syn-evo-memory.jsonl': [
    {
      sessionId: 'syn-evo-memory',
      ts: '2026-12-14T16:02:00+08:00',
      role: 'user',
      text: 'build-b3 的内存现在是多少？',
    },
    {
      sessionId: 'syn-evo-memory',
      ts: '2026-12-14T16:03:00+08:00',
      role: 'assistant',
      text: 'build-b3 已经扩容到 64GB 了，之前那台是旧配置。',
    },
  ],
  'raw/202612/syn-evo-quota.jsonl': [
    {
      sessionId: 'syn-evo-quota',
      ts: '2026-12-12T10:01:00+08:00',
      role: 'user',
      text: '夜构建同步接口的速率配额调整了吗？',
    },
    {
      sessionId: 'syn-evo-quota',
      ts: '2026-12-12T10:03:00+08:00',
      role: 'assistant',
      text: '调整了，从现在起是 120 次/分钟。',
    },
  ],
  'raw/202612/syn-cor-port.jsonl': [
    {
      sessionId: 'syn-cor-port',
      ts: '2026-12-10T09:00:00+08:00',
      role: 'user',
      text: '测试库端口的纠错记录确认一下？',
    },
    {
      sessionId: 'syn-cor-port',
      ts: '2026-12-10T09:02:00+08:00',
      role: 'assistant',
      text: '测试库一直都是 5433，早先那条记录是填错的，已经作废。',
    },
  ],
  'raw/202612/syn-cor-channel.jsonl': [
    {
      sessionId: 'syn-cor-channel',
      ts: '2026-12-10T09:05:00+08:00',
      role: 'user',
      text: '发布通道以纠错记录为准是哪个？',
    },
    {
      sessionId: 'syn-cor-channel',
      ts: '2026-12-10T09:06:00+08:00',
      role: 'assistant',
      text: '发布通道从来就是 lts，早前那条记录写错了。',
    },
  ],
};

for (const [rel, records] of Object.entries(rawFiles)) {
  const p = join(outDir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${records.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');
}

writeFileSync(
  join(outDir, 'work/current-task.md'),
  [
    '# 当前任务（工作层入口，始终优先注入）',
    '',
    '- 目标：继续完成青禾同步器 retry-backoff 分支的退避上限修复。',
    '- 当前步：retry-backoff 补丁未合并，test-backoff-cap 仍失败。',
    '- 下一步：修复最大退避上限计算，重跑回归，然后合并补丁。',
    '- 阻塞：无外部依赖。',
    '- 已知坑：时钟回拨 350ms 时会多算 1ms，触发 ERR_BACKOFF_CAP。',
    '- 更新：2026-12-15T10:05:00+08:00',
    '',
  ].join('\n'),
  'utf8',
);

const nodes = [
  {
    key: 'recovery_decision',
    now: '2026-11-28T15:00:00+08:00',
    input: {
      text: '历史决策：青禾同步器的断点续传采用“幂等批次清单”方案，不使用双写日志；2026-11-28 评审确定。',
      kind: 'work',
      tags: ['qinghe-sync', '断点续传', '历史决策'],
      stability: 'stable',
      evidence: '原话：采用幂等批次清单方案，不做双写日志。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-recovery-01.jsonl', line: 2, sessionId: 'syn-recovery-01', ts: '2026-11-28T15:00:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'recovery_unfinished',
    now: '2026-12-15T09:30:00+08:00',
    input: {
      text: '未完成改动：retry-backoff 分支把最大退避上限从 120000ms 调整为 600000ms 的补丁尚未合并，工作区仍有改动。',
      kind: 'work',
      tags: ['qinghe-sync', '未完成改动', 'retry-backoff'],
      stability: 'volatile',
      evidence: '原话：最大退避上限的补丁尚未合并。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-recovery-02.jsonl', line: 2, sessionId: 'syn-recovery-02', ts: '2026-12-15T09:45:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'recovery_last_success',
    now: '2026-12-14T18:20:00+08:00',
    input: {
      text: '最后一次成功版本：青禾同步器 retry-backoff 分支的基线 v0.9.3（合成构建号 build-47），回归测试 12/12 通过。',
      kind: 'work',
      tags: ['qinghe-sync', 'retry-backoff', '最后成功版本', 'v0.9.3'],
      stability: 'normal',
      evidence: '原话：最后成功版本是 v0.9.3，回归 12/12。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-recovery-02.jsonl', line: 2, sessionId: 'syn-recovery-02', ts: '2026-12-15T09:45:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'recovery_failure',
    now: '2026-12-15T09:41:27+08:00',
    input: {
      text: '失败原因：test-backoff-cap 在时钟回拨 350ms 时算出 600001ms，超过上限并触发 ERR_BACKOFF_CAP。',
      kind: 'work',
      tags: ['qinghe-sync', '失败原因', 'retry-backoff', 'ERR_BACKOFF_CAP'],
      stability: 'volatile',
      evidence: '原话：test-backoff-cap 在时钟回拨 350ms 时算出 600001ms，触发 ERR_BACKOFF_CAP。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-recovery-02.jsonl', line: 2, sessionId: 'syn-recovery-02', ts: '2026-12-15T09:45:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'recovery_next_step',
    now: '2026-12-15T10:05:00+08:00',
    input: {
      text: '下一步：先修复 retry-backoff 的最大退避上限计算（不要多算 1ms），重跑回归测试并合并补丁。',
      kind: 'work',
      tags: ['qinghe-sync', '下一步', 'retry-backoff'],
      stability: 'volatile',
      evidence: '原话：下一步先修上限计算，再重跑回归并合并。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-recovery-02.jsonl', line: 2, sessionId: 'syn-recovery-02', ts: '2026-12-15T09:45:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'memory_old_16gb',
    now: '2026-10-02T11:00:00+08:00',
    input: {
      text: '测试构建机 build-b3 的内存配置是 16GB（2026-10-02 的初始记录）。',
      kind: 'work',
      tags: ['qinghe-sync', 'build-b3', '内存配置', '旧值'],
      stability: 'volatile',
      evidence: '原话：build-b3 初始内存是 16GB。',
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'memory_new_64gb',
    now: '2026-12-14T16:03:00+08:00',
    input: {
      text: '事实演变：测试构建机 build-b3 的内存已在 2026-12-14 扩容为 64GB，这是当前生效的配置。',
      kind: 'work',
      tags: ['qinghe-sync', 'build-b3', '内存配置', '当前事实'],
      stability: 'volatile',
      supersedes: 'memory_old_16gb',
      evidence: '原话：build-b3 已经扩容到 64GB 了。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-evo-memory.jsonl', line: 2, sessionId: 'syn-evo-memory', ts: '2026-12-14T16:03:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'quota_old_60',
    now: '2026-11-03T14:00:00+08:00',
    input: {
      text: '夜构建同步接口的速率配额是 60 次/分钟（2026-11-03 记录）。',
      kind: 'work',
      tags: ['qinghe-sync', '速率配额', '旧值'],
      stability: 'volatile',
      evidence: '原话：速率配额是 60 次/分钟。',
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'quota_new_120',
    now: '2026-12-12T10:03:00+08:00',
    input: {
      text: '事实演变：夜构建同步接口的速率配额自 2026-12-12 起调整为 120 次/分钟，这是当前生效的配额。',
      kind: 'work',
      tags: ['qinghe-sync', '速率配额', '当前事实'],
      stability: 'volatile',
      supersedes: 'quota_old_60',
      evidence: '原话：配额从现在起是 120 次/分钟。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-evo-quota.jsonl', line: 2, sessionId: 'syn-evo-quota', ts: '2026-12-12T10:03:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'port_wrong_5432',
    now: '2026-11-20T10:00:00+08:00',
    input: {
      text: '原记录：青禾同步器的测试数据库端口是 5432。',
      kind: 'work',
      tags: ['qinghe-sync', '测试数据库', '端口', '原记录'],
      stability: 'normal',
      evidence: '原话：原记录把测试数据库端口记成了 5432。',
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'port_fixed_current',
    now: '2026-12-10T09:02:00+08:00',
    input: {
      text: '原记录纠错：青禾同步器的测试数据库端口从来就是 5433，早期记录是录入错误，已作废。',
      kind: 'work',
      tags: ['qinghe-sync', '测试数据库', '端口', '纠错'],
      stability: 'normal',
      supersedes: 'port_wrong_5432',
      evidence: '原话：测试库一直都是 5433，早先那条记录是填错的。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-cor-port.jsonl', line: 2, sessionId: 'syn-cor-port', ts: '2026-12-10T09:02:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'channel_wrong_stable',
    now: '2026-11-20T10:05:00+08:00',
    input: {
      text: '原记录：青禾同步器的发布通道为 stable。',
      kind: 'work',
      tags: ['qinghe-sync', '发布通道', '原记录'],
      stability: 'normal',
      evidence: '原话：原记录把发布通道记成了 stable。',
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'channel_corrected_lts',
    now: '2026-12-10T09:06:00+08:00',
    input: {
      text: '原记录纠错：青禾同步器的发布通道从来就是 lts，早期记录是误填，已作废。',
      kind: 'work',
      tags: ['qinghe-sync', '发布通道', '纠错'],
      stability: 'normal',
      supersedes: 'channel_wrong_stable',
      evidence: '原话：发布通道从来就是 lts，早前那条记录写错了。',
      evidenceRefs: [{ rawFile: 'raw/202612/syn-cor-channel.jsonl', line: 2, sessionId: 'syn-cor-channel', ts: '2026-12-10T09:06:00+08:00' }],
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'noise_doc_color',
    now: '2026-12-01T12:00:00+08:00',
    input: {
      text: '文档站默认主题色是琥珀色（与构建机配置无关）。',
      kind: 'life',
      tags: ['文档站', '主题色'],
      stability: 'normal',
      source: 'synthetic:recovery-correction-v1',
    },
  },
  {
    key: 'noise_log_retention',
    now: '2026-12-02T12:00:00+08:00',
    input: {
      text: '青禾同步器构建日志保留 14 天，超过后由清理任务移除。',
      kind: 'work',
      tags: ['qinghe-sync', '构建日志'],
      stability: 'normal',
      source: 'synthetic:recovery-correction-v1',
    },
  },
];

const keyToId = new Map();
for (const node of nodes) {
  const input = { ...node.input };
  if (input.supersedes) {
    const target = keyToId.get(input.supersedes);
    if (!target) throw new Error(`seed order error: ${input.supersedes} not written yet`);
    input.supersedes = target;
  }
  const res = writeNode(outDir, input, {
    now: new Date(node.now),
    force: true,
    trace: false,
  });
  if (!res.ok) throw new Error(`seed failed for ${node.key}: ${res.reason || res.error}`);
  keyToId.set(node.key, res.id);
}

// 清除最初的写入审计流水，保持快照最小且只含节点/原文/任务卡。
const logsDir = join(outDir, 'logs');
if (existsSync(logsDir)) {
  for (const name of readdirSync(logsDir)) {
    rmSync(join(logsDir, name), { force: true });
  }
}

const readJsonl = (file) => {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
};

const nodeRows = readJsonl(join(outDir, REL.nodes));
const tombRows = readJsonl(join(outDir, REL.tombstones));
const byId = new Map(nodeRows.map((row) => [row.id, row]));
const manifestNodes = nodes.map((node) => {
  const id = keyToId.get(node.key);
  const row = byId.get(id);
  return {
    key: node.key,
    id,
    kind: row.kind,
    stability: row.stability ?? null,
    supersedes: row.supersedes ?? null,
    text: row.text,
    evidence: row.evidence ?? null,
    evidenceRefs: row.evidenceRefs ?? [],
  };
});

const manifest = {
  schema: 'recovery-correction-snapshot/v1',
  version: 'recovery-correction-v1',
  synthetic: true,
  desensitized: true,
  generatedBy: 'tools/build-snapshot.mjs',
  nodes: manifestNodes,
  tombstones: tombRows,
};
writeFileSync(join(outDir, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

function walkFiles(dir, base = dir, list = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(full, base, list);
    else list.push(relative(base, full).replace(/\\/g, '/'));
  }
  return list;
}

const files = walkFiles(outDir).filter((f) => f !== 'CHECKSUMS.sha256').sort();
const lines = files.map((rel) => {
  const buf = readFileSync(join(outDir, rel));
  const sha = createHash('sha256').update(buf).digest('hex');
  return `${sha}  ${rel}`;
});
writeFileSync(join(outDir, 'CHECKSUMS.sha256'), `${lines.join('\n')}\n`, 'utf8');
const digest = createHash('sha256').update(`${lines.join('\n')}\n`).digest('hex');

process.stdout.write(`${JSON.stringify({
  ok: true,
  outDir,
  files: files.length,
  nodes: manifestNodes.length,
  tombstones: tombRows.length,
  snapshotDigestSha256: digest,
  keyToId: Object.fromEntries(keyToId),
}, null, 2)}\n`);
