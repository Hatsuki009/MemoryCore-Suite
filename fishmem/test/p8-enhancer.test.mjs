// test/p8-enhancer.test.mjs —— P8 标准化 A+B 检索增强（扩词 / 纯文件向量 / 精排 / 降级熔断）契约测试

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { ConfigError, mergeConfig } from '../src/config.mjs';
import { checkEnhancer, embedTexts } from '../src/enhancer.mjs';
import { createMemoryProxy } from '../src/proxy.mjs';
import { retrieve } from '../src/retrieve.mjs';
import { retrieveEnhanced } from '../src/retrieve-enhanced.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';
import { loadVectors, syncVectors } from '../src/vectors.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MEM_BIN = resolve(HERE, '..', 'bin', 'mem.mjs');

/** 简易确定性语义向量器：按领域关键词投射到 4 维正交语义空间，方便精确验证余弦召回。 */
function fakeSemanticVec(text) {
  const s = String(text || '').toLowerCase();
  const v = [0.05, 0.05, 0.05, 0.05];
  if (/画图|太糊|模糊|comfyui|denoise|降噪/.test(s)) v[0] += 1.0;
  if (/星露谷|蓝莓|种田|农场/.test(s)) v[1] += 1.0;
  if (/端口|3739|反代|proxy/.test(s)) v[2] += 1.0;
  if (/晚餐|番茄|炒蛋|做饭/.test(s)) v[3] += 1.0;
  return v;
}

/** 启动本地三合一 Mock 增强服务端（模拟 llama-server 的 /v1/chat/completions、/v1/embeddings、/v1/rerank）。 */
async function startMockEnhancerServer(opts = {}) {
  const stats = { expandCalls: 0, embedCalls: 0, rerankCalls: 0 };
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

    if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
    if (opts.failStatus) {
      res.writeHead(opts.failStatus, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'mock failure' }));
      return;
    }

    if (req.url === '/v1/chat/completions') {
      stats.expandCalls += 1;
      const q = body.messages?.[body.messages.length - 1]?.content || '';
      const terms = /画图|太糊/.test(q) ? ['ComfyUI', 'denoise', '0.6'] : ['通用词'];
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ terms }) } }] }));
      return;
    }

    if (req.url === '/v1/embeddings') {
      stats.embedCalls += 1;
      const inputs = Array.isArray(body.input) ? body.input : [String(body.input || '')];
      const data = inputs.map((t, index) => ({ index, embedding: fakeSemanticVec(t) }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data }));
      return;
    }

    if (req.url === '/v1/rerank') {
      stats.rerankCalls += 1;
      const docs = Array.isArray(body.documents) ? body.documents : [];
      const results = docs.map((d, index) => ({
        index,
        relevance_score: /ComfyUI|denoise/.test(d) ? 0.96 : 0.12,
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ results }));
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1`,
    stats,
    close: () => new Promise((ok) => server.close(ok)),
  };
}

test('P8-1. 配置校验：enhancer 与 embedding 新字段强校验且默认全关', () => {
  const def = mergeConfig({});
  assert.equal(def.enhancer.enabled, false);
  assert.equal(def.enhancer.expand.enabled, false);
  assert.equal(def.enhancer.rerank.enabled, false);
  assert.equal(def.embedding.endpoint, '');

  assert.throws(() => mergeConfig({ enhancer: { rerank: { blendWeight: 1.5 } } }), ConfigError);
  assert.throws(() => mergeConfig({ enhancer: { expand: { timeoutMs: 5 } } }), ConfigError);
  assert.throws(() => mergeConfig({ embedding: { batchSize: 0 } }), ConfigError);
});

test('P8-2. 纯文件增量向量层：首次全算 → 二次零调用复用 → 新增增量算 1 条 → 换模型全重算', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p8-vec-'));
  const mock = await startMockEnhancerServer();
  try {
    writeNode(root, { text: 'ComfyUI 出图把 denoise 从 0.8 降到 0.6 更清晰', kind: 'work', tags: ['ComfyUI', 'denoise'] });
    writeNode(root, { text: '星露谷夏天最适合种蓝莓收果解压', kind: 'life', tags: ['星露谷', '蓝莓'] });
    const embCfg = { endpoint: mock.url, model: 'bge-m3-v1', timeoutMs: 2000, batchSize: 16 };

    // 1. 首次全算
    const lib1 = loadLibrary(root);
    const s1 = await syncVectors(root, lib1.items, (t) => embedTexts(t, embCfg), { model: 'bge-m3-v1' });
    assert.equal(s1.ok, true);
    assert.equal(s1.computed, 2);
    assert.equal(s1.reused, 0);
    assert.equal(s1.dim, 4);
    assert.equal(existsSync(join(root, 'index', 'vectors.f32')), true);

    // 2. 二次同步完全复用，零网络请求
    const callsBefore = mock.stats.embedCalls;
    const s2 = await syncVectors(root, lib1.items, (t) => embedTexts(t, embCfg), { model: 'bge-m3-v1' });
    assert.equal(s2.ok, true);
    assert.equal(s2.computed, 0);
    assert.equal(s2.reused, 2);
    assert.equal(mock.stats.embedCalls, callsBefore);

    // 3. 新增 1 条，只增量计算 1 条
    writeNode(root, { text: 'memorycore 反代默认监听 3739 端口', kind: 'work', tags: ['proxy', '3739'] });
    const lib2 = loadLibrary(root);
    const s3 = await syncVectors(root, lib2.items, (t) => embedTexts(t, embCfg), { model: 'bge-m3-v1' });
    assert.equal(s3.ok, true);
    assert.equal(s3.reused, 2);
    assert.equal(s3.computed, 1);

    // 4. 切换新模型（如换了 LoRA 权重），自动整库重算 3 条
    const s4 = await syncVectors(root, lib2.items, (t) => embedTexts(t, embCfg), { model: 'bge-m3-lora-v2' });
    assert.equal(s4.ok, true);
    assert.equal(s4.reused, 0);
    assert.equal(s4.computed, 3);
    assert.equal(loadVectors(root).model, 'bge-m3-lora-v2');
  } finally {
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P8-3 & P8-4. A+B 全开穿透 BM25 零字面重合死穴，精排置顶，并可体检', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p8-ab-'));
  const mock = await startMockEnhancerServer();
  try {
    writeNode(root, { text: 'ComfyUI 参数调整：denoise 改成 0.6 后画面清晰很多', kind: 'work', tags: ['ComfyUI', 'denoise'] });
    writeNode(root, { text: '星露谷夏天种蓝莓收获噼里啪啦超解压', kind: 'life', tags: ['星露谷'] });
    writeNode(root, { text: '今天中午做了番茄炒蛋配米饭', kind: 'life', tags: ['做饭'] });
    writeNode(root, { text: 'memorycore 透明反代绑定 127.0.0.1:3739 端口', kind: 'work', tags: ['proxy'] });

    const lib = loadLibrary(root);
    const query = '上次画图太糊了怎么调'; // 与库内 "ComfyUI / denoise" 几乎零字面重合！

    // 纯 BM25 对照：字面不重合，召回为空
    const baseCfg = mergeConfig({});
    const baseRes = retrieve(lib.items, query, baseCfg);
    assert.equal(baseRes.items.length, 0, '纯 BM25 在零字面重合时应捞不到目标');

    // A + B 全开：Expand 扩出 ComfyUI/denoise + Embedding full 模式 + Rerank 精排置顶
    const fullCfg = mergeConfig({
      embedding: { mode: 'auto', model: 'bge-m3-mock', dim: 4, endpoint: mock.url, timeoutMs: 2000 },
      enhancer: {
        enabled: true,
        expand: { enabled: true, endpoint: mock.url, model: 'qwen-lora', timeoutMs: 1000, maxTerms: 4 },
        rerank: { enabled: true, endpoint: mock.url, model: 'bge-reranker', timeoutMs: 1000, topN: 10, blendWeight: 0.65 },
      },
    });
    const enhRes = await retrieveEnhanced(root, lib.items, query, fullCfg);
    assert.equal(enhRes.enhanced, true);
    assert.equal(enhRes.mode, 'full');
    assert.equal(enhRes.trace.expand.status, 'ok');
    assert.equal(enhRes.trace.embedding.status, 'ok');
    assert.equal(enhRes.trace.rerank.status, 'ok');
    assert.ok(enhRes.items.length >= 1);
    assert.match(enhRes.items[0].text, /ComfyUI.*denoise 改成 0\.6/);

    // checkEnhancer 三路体检全绿
    const health = await checkEnhancer(fullCfg);
    assert.equal(health.expand.ok, true);
    assert.equal(health.embedding.ok, true);
    assert.equal(health.rerank.ok, true);
  } finally {
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P8-5. 超时与 503 故障自动无感降级回原生 BM25，绝不报错卡死', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p8-fallback-'));
  const slowMock = await startMockEnhancerServer({ delayMs: 220 });
  try {
    writeNode(root, { text: 'memorycore 反代默认端口是 3739 仅绑本机回环', kind: 'work', tags: ['memorycore', '3739'] });
    const lib = loadLibrary(root);
    const cfg = mergeConfig({
      embedding: { endpoint: slowMock.url, model: 'm', timeoutMs: 60 },
      enhancer: {
        enabled: true,
        expand: { enabled: true, endpoint: slowMock.url, model: 'm', timeoutMs: 50 },
        rerank: { enabled: true, endpoint: slowMock.url, model: 'm', timeoutMs: 50 },
      },
    });

    const r = await retrieveEnhanced(root, lib.items, 'memorycore 端口 3739', cfg);
    assert.equal(r.trace.expand.status, 'timeout');
    assert.equal(r.trace.rerank.status, 'timeout');
    assert.ok(r.items.length >= 1, '全部外部增强超时后应自动退回 BM25 命中');
    assert.match(r.items[0].text, /3739/);
  } finally {
    await slowMock.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('P8-6. CLI mem enhancer check/sync-vectors 与 mem-proxy 增强透传端到端', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p8-e2e-'));
  const mock = await startMockEnhancerServer();
  try {
    writeNode(root, { text: 'ComfyUI 出图糊时把 denoise 调到 0.6', kind: 'work', tags: ['ComfyUI', 'denoise'] });
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        embedding: { endpoint: mock.url, model: 'bge-mock', dim: 4, timeoutMs: 2000 },
        enhancer: {
          enabled: true,
          expand: { enabled: true, endpoint: mock.url, model: 'qwen-lora', timeoutMs: 1000 },
          rerank: { enabled: true, endpoint: mock.url, model: 'rerank-mock', timeoutMs: 1000 },
        },
      }),
      'utf8',
    );

    const { stdout: checkOut } = await execFileAsync(
      process.execPath,
      [MEM_BIN, 'enhancer', 'check', '--dir', root, '--json'],
      { encoding: 'utf8' },
    );
    const checkJson = JSON.parse(checkOut);
    assert.equal(checkJson.expand.ok, true);
    assert.equal(checkJson.embedding.ok, true);
    assert.equal(checkJson.rerank.ok, true);

    const { stdout: syncOut } = await execFileAsync(
      process.execPath,
      [MEM_BIN, 'enhancer', 'sync-vectors', '--dir', root, '--json'],
      { encoding: 'utf8' },
    );
    const syncJson = JSON.parse(syncOut);
    assert.equal(syncJson.ok, true);
    assert.equal(syncJson.computed, 1);

    // 透明反代自动走 A+B 增强注入
    let seenSys = '';
    const proxy = createMemoryProxy({
      root,
      upstream: 'http://mock-llm.local/v1',
      port: 0,
      autoExtract: false,
      fetchFn: async (_url, init) => {
        const b = JSON.parse(String(init.body));
        seenSys = b.messages.find((m) => m.role === 'system')?.content || '';
        return new Response(
          JSON.stringify({ choices: [{ message: { role: 'assistant', content: '调到 0.6 就好了' } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      },
    });
    try {
      const info = await proxy.start();
      const res = await fetch(`${info.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '帮我查下上次画图太糊怎么调参数' }] }),
      });
      assert.equal(res.status, 200);
      assert.match(seenSys, /ComfyUI.*denoise 调到 0\.6/);
    } finally {
      await proxy.stop();
    }
  } finally {
    await mock.close();
    rmSync(root, { recursive: true, force: true });
  }
});
