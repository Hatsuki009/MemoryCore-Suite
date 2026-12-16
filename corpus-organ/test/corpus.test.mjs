// test/corpus.test.mjs —— 隔离临时目录中的资料库引擎、适配器与 MCP 闭环测试

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCorpus } from '../src/corpus.mjs';
import { createCorpusOrgan } from '../src/organ-adapter.mjs';

const MCP_ENTRY = fileURLToPath(new URL('../bin/corpus-mcp.mjs', import.meta.url));
const cleanupDirs = [];

after(() => {
  for (const dir of cleanupDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // 清理失败不影响测试结论。
    }
  }
});

function makeTmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corpus-organ-test-'));
  cleanupDirs.push(dir);
  return dir;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const NOTE = [
  '# 潮汐能选址笔记',
  '',
  '潮汐能电站选址需要同时评估潮差、地形与生态影响。本文记录第一轮调研结论，用于跨文档核对。',
  '初步筛选标准包括平均潮差大于三米、海底地质稳定、并网距离不超过二十公里。',
  '',
  '## 生态约束',
  '',
  '红树林与候鸟栖息地必须避开。关键结论：核心保护区禁止布置涡轮机组。',
  '缓冲区内的施工窗口应避开候鸟迁徙季，并保留连续的浅滩通道。',
  '',
  '## 数据缺口',
  '',
  '现有测站只覆盖北侧三段岸线，南侧缺少连续十二个月的潮位序列。',
].join('\n');

describe('corpus 引擎：增量入库、哈希幂等与变更更新', () => {
  it('首次入库建立清单与切块，同哈希跳过，内容变更后原地更新且 docId 稳定', () => {
    const tmp = makeTmp();
    const corpusDir = path.join(tmp, 'corpus');
    const docsDir = path.join(tmp, 'docs');
    fs.mkdirSync(docsDir, { recursive: true });
    const notePath = path.join(docsDir, 'tide.md');
    fs.writeFileSync(notePath, NOTE, 'utf8');

    const corpus = createCorpus({ corpusDir });
    const first = corpus.ingest(notePath, { scope: 'paper', mode: 'summary' });
    assert.equal(first.ok, true);
    assert.equal(first.ingested, 1);
    assert.equal(first.skipped, 0);
    const docId = first.docs[0].docId;
    assert.match(docId, /^doc-[0-9a-f]{10}$/);

    const manifestPath = path.join(corpusDir, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.docs.length, 1);
    assert.equal(manifest.docs[0].docId, docId);
    assert.equal(manifest.docs[0].sourcePath, notePath.split(path.sep).join('/'));
    assert.equal(manifest.docs[0].mode, 'summary');
    assert.equal(manifest.docs[0].scope, 'paper');
    assert.match(manifest.docs[0].hash, /^[0-9a-f]{64}$/);
    assert.equal(typeof manifest.docs[0].updatedAt, 'string');
    assert.ok(manifest.docs[0].chunkCount >= 2);

    const chunks = readJsonl(path.join(corpusDir, 'chunks.jsonl'));
    assert.equal(chunks.length, manifest.docs[0].chunkCount);
    assert.equal(new Set(chunks.map((c) => c.chunkId)).size, chunks.length);
    for (const chunk of chunks) {
      assert.equal(chunk.docId, docId);
      assert.match(chunk.lineRange, /^L\d+-L\d+$/);
      assert.match(chunk.hash, /^[0-9a-f]{64}$/);
      assert.equal(typeof chunk.summaryText, 'string');
      assert.equal(typeof chunk.fullText, 'string');
    }

    const mtimeBefore = fs.statSync(manifestPath).mtimeMs;
    const second = corpus.ingest(notePath, { scope: 'paper', mode: 'summary' });
    assert.equal(second.ok, true);
    assert.equal(second.skipped, 1);
    assert.equal(second.ingested, 0);
    assert.equal(second.docs[0].docId, docId);
    assert.equal(fs.statSync(manifestPath).mtimeMs, mtimeBefore, '未变更时不得重写清单');

    fs.appendFileSync(
      notePath,
      '\n\n## 补充结论\n\n第二轮复核确认：南侧补测完成后应优先复核生态缓冲区边界。\n',
      'utf8',
    );
    // 内容变更时即使传入 mode，也必须保留清单中的既有粒度。
    const third = corpus.ingest(notePath, { scope: 'paper', mode: 'full' });
    assert.equal(third.ok, true);
    assert.equal(third.skipped, 0);
    assert.equal(third.docs[0].docId, docId);
    assert.equal(third.docs[0].updated, true);
    assert.equal(third.docs[0].mode, 'summary');

    const changedManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.notEqual(changedManifest.docs[0].hash, manifest.docs[0].hash);
    assert.equal(changedManifest.docs[0].chunkCount, third.docs[0].chunks);
    assert.equal(changedManifest.docs[0].mode, 'summary');
    const changedChunks = readJsonl(path.join(corpusDir, 'chunks.jsonl'));
    assert.equal(changedChunks.length, third.docs[0].chunks, '旧切块必须被替换而非累积');
    assert.equal(new Set(changedChunks.map((c) => c.chunkId)).size, changedChunks.length);
    for (const chunk of changedChunks) assert.match(chunk.lineRange, /^L\d+-L\d+$/);
    assert.ok(changedChunks.some((c) => c.fullText.includes('南侧补测完成后')));

    const setFull = corpus.setMode(docId, 'full');
    assert.equal(setFull.ok, true);
    fs.appendFileSync(notePath, '\n\n## 二次补充\n\n第三轮确认：补测完成后复核缓冲区边界即可定稿。\n', 'utf8');
    const fourth = corpus.ingest(notePath);
    assert.equal(fourth.ok, true);
    assert.equal(fourth.skipped, 0);
    assert.equal(fourth.docs[0].mode, 'full', 'setMode 后的粒度不得被重新入库覆盖');
    const fourthManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(fourthManifest.docs[0].mode, 'full');
    assert.notEqual(fourthManifest.docs[0].hash, changedManifest.docs[0].hash);
  });

  it('目录递归入库只收 .md/.txt，异常路径返回结构化失败而不抛异常', () => {
    const tmp = makeTmp();
    const corpusDir = path.join(tmp, 'corpus');
    const docsDir = path.join(tmp, 'docs');
    fs.mkdirSync(path.join(docsDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(docsDir, 'a.md'), '# A\n\n甲资料正文。', 'utf8');
    fs.writeFileSync(path.join(docsDir, 'sub', 'b.txt'), '乙资料正文。\n第二行。', 'utf8');
    fs.writeFileSync(path.join(docsDir, 'ignore.json'), '{"x":1}', 'utf8');

    const corpus = createCorpus({ corpusDir });
    const result = corpus.ingest(docsDir, { scope: 'lab', mode: 'summary' });
    assert.equal(result.ok, true);
    assert.equal(result.scanned, 2);
    assert.equal(corpus.listDocs().docs.length, 2);

    let missing = null;
    assert.doesNotThrow(() => {
      missing = corpus.ingest(path.join(tmp, 'not-found.md'));
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.error, 'SOURCE_NOT_FOUND');

    const empty = corpus.search('不存在的关键词组合', { scope: 'lab' });
    assert.equal(empty.ok, true);
    assert.equal(empty.items.length, 0);
  });
});

describe('corpus 引擎：三档粒度与引用行号', () => {
  it('summary 只输出摘要文本，full 输出原文片段，exclude 严格屏蔽', () => {
    const tmp = makeTmp();
    const corpusDir = path.join(tmp, 'corpus');
    const notePath = path.join(tmp, 'note.md');
    fs.writeFileSync(notePath, NOTE, 'utf8');

    const corpus = createCorpus({ corpusDir });
    const ingested = corpus.ingest(notePath, { scope: 'paper', mode: 'summary' });
    assert.equal(ingested.ok, true);
    const docId = ingested.docs[0].docId;
    const lines = NOTE.split('\n');
    const targetLine = lines.findIndex((line) => line.includes('核心保护区禁止布置涡轮机组')) + 1;
    assert.ok(targetLine > 0);

    const summaryHit = corpus.search('核心保护区 涡轮机组', { scope: 'paper', maxChars: 1200 });
    assert.equal(summaryHit.ok, true);
    assert.ok(summaryHit.items.length >= 1);
    const summaryItem = summaryHit.items[0];
    assert.equal(summaryItem.mode, 'summary');
    assert.equal(summaryItem.docId, docId);
    assert.match(summaryItem.citation, new RegExp(`^\\[${docId} \\| summary \\| L\\d+-L\\d+\\]$`));
    const range = /^L(\d+)-L(\d+)$/.exec(summaryItem.lineRange);
    assert.ok(range, `lineRange 必须是 Lx-Ly 字符串，实际=${summaryItem.lineRange}`);
    assert.ok(Number(range[1]) <= targetLine && targetLine <= Number(range[2]));
    assert.ok(summaryItem.text.includes('核心保护区'));
    assert.ok(summaryItem.text.length <= 280, '摘要必须是受控的摘要级文本');

    const allChunks = readJsonl(path.join(corpusDir, 'chunks.jsonl'));
    const hitChunk = allChunks.find((c) => c.chunkId === summaryItem.chunkId);
    assert.ok(hitChunk);
    assert.notEqual(summaryItem.text, hitChunk.fullText, 'summary 模式不得把整段原文注入');
    assert.ok(hitChunk.fullText.includes('缓冲区内'));

    const fullMode = corpus.setMode(docId, 'full');
    assert.equal(fullMode.ok, true);
    assert.equal(fullMode.changed, true);
    const fullHit = corpus.search('核心保护区 涡轮机组', { scope: 'paper', maxChars: 2800 });
    assert.ok(fullHit.items.length >= 1);
    const fullItem = fullHit.items[0];
    assert.equal(fullItem.mode, 'full');
    assert.match(fullItem.citation, new RegExp(`\\| full \\| L\\d+-L\\d+\\]$`));
    assert.ok(fullItem.text.includes('缓冲区内'), 'full 模式必须输出高保真原文');
    assert.ok(fullItem.text.length > summaryItem.text.length);

    const excluded = corpus.setMode(docId, 'exclude');
    assert.equal(excluded.ok, true);
    const blocked = corpus.search('核心保护区 涡轮机组', { scope: 'paper' });
    assert.equal(blocked.ok, true);
    assert.equal(blocked.items.length, 0, 'exclude 文档必须从检索中彻底消失');

    assert.throws(() => corpus.setMode(docId, 'everything'), /mode/);
    const missingDoc = corpus.setMode('doc-0000000000', 'summary');
    assert.equal(missingDoc.ok, false);
    assert.equal(missingDoc.error, 'DOC_NOT_FOUND');
  });

  it('scope 过滤、topK 与总字符预算生效，引用标识完整', () => {
    const tmp = makeTmp();
    const corpusDir = path.join(tmp, 'corpus');
    fs.writeFileSync(path.join(tmp, 'paper.md'), NOTE, 'utf8');
    fs.writeFileSync(
      path.join(tmp, 'life.md'),
      '# 生活备忘\n\n潮汐能选址只是一个比喻，这里的关键结论完全不同。',
      'utf8',
    );

    const corpus = createCorpus({ corpusDir });
    corpus.ingest(path.join(tmp, 'paper.md'), { scope: 'paper', mode: 'summary' });
    corpus.ingest(path.join(tmp, 'life.md'), { scope: 'life', mode: 'summary' });

    const scoped = corpus.search('潮汐能 关键结论', { scope: 'paper', topK: 10 });
    assert.ok(scoped.items.length >= 1);
    assert.ok(scoped.items.every((item) => item.scope === 'paper'));

    const limited = corpus.search('潮汐能 关键结论', { scope: 'paper', topK: 1 });
    assert.equal(limited.items.length, 1);

    const budgeted = corpus.search('潮汐能 关键结论', { scope: 'paper', topK: 10, maxChars: 90 });
    assert.ok(budgeted.totalChars <= 90, `totalChars=${budgeted.totalChars} 应不超过 90`);
    assert.ok(budgeted.items.length >= 1);
    for (const item of budgeted.items) {
      assert.match(item.citation, /^\[doc-[0-9a-f]{10} \| (summary|full) \| L\d+-L\d+\]$/);
    }

    const summaryDefault = corpus.search('潮汐能 关键结论', { scope: 'paper' });
    assert.equal(summaryDefault.maxChars, 1200, '纯 summary 作用域默认预算应为 1200');

    const longNote = [
      '# 长文资料',
      '',
      ...Array.from({ length: 60 }, (_, i) => `第 ${i + 1} 段：长文检索需要评估潮汐能选址、生态约束、施工窗口与并网距离。`),
    ].join('\n');
    fs.writeFileSync(path.join(tmp, 'long.md'), longNote, 'utf8');
    corpus.ingest(path.join(tmp, 'long.md'), { scope: 'long', mode: 'full' });
    const fullDefault = corpus.search('长文检索', { scope: 'long' });
    assert.equal(fullDefault.maxChars, 2800, '含 full 资料的默认预算应放宽到 2800');
    assert.ok(fullDefault.items.length >= 2);
    assert.ok(fullDefault.totalChars > 1200, `full 模式应能突破 1200，实际=${fullDefault.totalChars}`);
    assert.ok(fullDefault.totalChars <= 2800, `full 模式不得超过 2800，实际=${fullDefault.totalChars}`);
  });
});

describe('organ 适配器：默认休眠、作用域激活、/ref 与静默降级', () => {
  it('未激活 scope 且无 /ref 时 0 注入；激活 scope 后受字符预算约束', () => {
    const tmp = makeTmp();
    const corpusDir = path.join(tmp, 'corpus');
    const notePath = path.join(tmp, 'note.md');
    fs.writeFileSync(notePath, NOTE, 'utf8');
    createCorpus({ corpusDir }).ingest(notePath, { scope: 'paper', mode: 'summary' });

    const organ = createCorpusOrgan({ corpusDir, scopes: ['paper'], maxChars: 260 });
    assert.equal(organ.id, 'corpus-organ');

    const idle = organ.buildContext({ scope: 'daily', message: '今天晚饭吃什么' });
    assert.equal(idle.activated, false);
    assert.equal(idle.text, '');
    assert.equal(idle.chars, 0);
    assert.equal(idle.items.length, 0);
    assert.equal(idle.reason, 'inactive');

    const active = organ.buildContext({ scope: 'paper', message: '帮我核对生态红线' });
    assert.equal(active.activated, true);
    assert.ok(active.text.startsWith('【关联资料参考（scope: paper）】'));
    assert.match(active.text, /\[doc-[0-9a-f]{10} \| summary \| L\d+-L\d+\]/);
    assert.ok(active.chars > 0 && active.chars <= 260);
    assert.ok(active.items.length >= 1);

    const refOnly = organ.buildContext({ message: '/ref 核心保护区' });
    assert.equal(refOnly.activated, true, '显式 /ref 应绕过 scope 激活要求');
    assert.ok(refOnly.items.length >= 1);

    const tight = organ.buildContext({ scope: 'paper', message: '生态', maxChars: 60 });
    assert.ok(tight.chars <= 60, `chars=${tight.chars} 应不超过 60`);
  });

  it('目录缺失、清单损坏与检索异常时返回安全空结果，不抛异常', () => {
    const tmp = makeTmp();
    const missingDir = path.join(tmp, 'missing-corpus');
    const organ = createCorpusOrgan({ corpusDir: missingDir, scopes: ['paper'] });

    let context = null;
    assert.doesNotThrow(() => {
      context = organ.buildContext({ scope: 'paper', message: '查一下资料' });
    });
    assert.equal(context.activated, false);
    assert.equal(context.text, '');
    assert.equal(context.items.length, 0);

    assert.equal(organ.search('任意关键词').items.length, 0);
    assert.equal(organ.ingest(path.join(tmp, 'nope.md')).ok, false);
    assert.equal(organ.setMode('doc-0000000000', 'full').ok, false);
    assert.equal(organ.getStatus().configured, true);

    const brokenDir = path.join(tmp, 'broken-corpus');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(path.join(brokenDir, 'manifest.json'), '{ not-json', 'utf8');
    fs.writeFileSync(path.join(brokenDir, 'chunks.jsonl'), 'broken line\n{"bad":true}\n', 'utf8');
    const broken = createCorpusOrgan({ corpusDir: brokenDir, scopes: ['paper'] });
    let brokenContext = null;
    assert.doesNotThrow(() => {
      brokenContext = broken.buildContext({ scope: 'paper', message: '潮汐能' });
    });
    assert.equal(brokenContext.activated, false);
    assert.equal(brokenContext.reason, 'no_match');
  });
});

describe('MCP stdio JSON-RPC 三个工具真实调用闭环', () => {
  it('initialize / tools/list / ingest / set_mode / search 全链路可调用', async () => {
    const tmp = makeTmp();
    const corpusDir = path.join(tmp, 'corpus');
    const notePath = path.join(tmp, 'note.md');
    fs.writeFileSync(notePath, NOTE, 'utf8');

    const child = spawn(process.execPath, [MCP_ENTRY, '--dir', corpusDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    cleanupDirs.push(tmp);

    let buffer = '';
    let nextId = 1;
    const pending = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (;;) {
        const idx = buffer.indexOf('\n');
        if (idx === -1) break;
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.id !== undefined && pending.has(msg.id)) {
          const { resolve, reject } = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error) reject(new Error(`${msg.error.code}: ${msg.error.message}`));
          else resolve(msg.result);
        }
      }
    });

    const request = (method, params) => new Promise((resolve, reject) => {
      const id = nextId;
      nextId += 1;
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`MCP 请求超时：${method}`));
        }
      }, 8000).unref();
    });

    try {
      const init = await request('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'corpus-test', version: '0.0.0' },
      });
      assert.equal(init.serverInfo.name, 'corpus-organ-mcp');
      assert.equal(init.protocolVersion, '2024-11-05');
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      const listed = await request('tools/list', {});
      assert.deepEqual(
        listed.tools.map((t) => t.name).sort(),
        ['corpus_ingest', 'corpus_search', 'corpus_set_mode'],
      );

      const ingestResult = await request('tools/call', {
        name: 'corpus_ingest',
        arguments: { path: notePath, scope: 'paper', mode: 'summary' },
      });
      assert.equal(ingestResult.isError, false);
      const ingested = JSON.parse(ingestResult.content[0].text);
      assert.equal(ingested.ok, true);
      const docId = ingested.docs[0].docId;

      const searchResult = await request('tools/call', {
        name: 'corpus_search',
        arguments: { query: '核心保护区 涡轮机组', scope: 'paper', maxChars: 800 },
      });
      assert.equal(searchResult.isError, false);
      const found = JSON.parse(searchResult.content[0].text);
      assert.ok(found.items.length >= 1);
      assert.equal(found.items[0].docId, docId);
      assert.match(found.items[0].citation, /\| summary \| L\d+-L\d+\]$/);

      const modeResult = await request('tools/call', {
        name: 'corpus_set_mode',
        arguments: { docId, mode: 'exclude' },
      });
      assert.equal(modeResult.isError, false);
      const modePayload = JSON.parse(modeResult.content[0].text);
      assert.equal(modePayload.ok, true);
      assert.equal(modePayload.doc.mode, 'exclude');

      const blocked = await request('tools/call', {
        name: 'corpus_search',
        arguments: { query: '核心保护区 涡轮机组', scope: 'paper' },
      });
      assert.equal(JSON.parse(blocked.content[0].text).items.length, 0);

      await request('tools/call', {
        name: 'corpus_set_mode',
        arguments: { docId, mode: 'full' },
      });
      const full = await request('tools/call', {
        name: 'corpus_search',
        arguments: { query: '核心保护区 涡轮机组', scope: 'paper', maxChars: 2800 },
      });
      const fullPayload = JSON.parse(full.content[0].text);
      assert.equal(fullPayload.items[0].mode, 'full');
      assert.ok(fullPayload.items[0].text.includes('缓冲区内'));

      const invalidMode = await request('tools/call', {
        name: 'corpus_set_mode',
        arguments: { docId, mode: 'everything' },
      });
      assert.equal(invalidMode.isError, true);
      assert.equal(JSON.parse(invalidMode.content[0].text).ok, false);

      const bad = await request('tools/call', {
        name: 'corpus_search',
        arguments: {},
      });
      assert.equal(bad.isError, true);
    } finally {
      child.kill();
    }
  }, { timeout: 30000 });
});
