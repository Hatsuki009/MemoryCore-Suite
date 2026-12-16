// test/vector-lexical-parity.test.mjs —— 实债 ①：向量通道未启用时严格等价于纯词法检索

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { retrieve } from '../src/retrieve.mjs';
import { retrieveEnhanced } from '../src/retrieve-enhanced.mjs';
import { assembleContext, assembleContextAsync } from '../src/context.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';
import { DEFAULTS } from '../src/config.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

function makeTempRoot(prefix = 'mc-parity-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

describe('向量通道未启用时与纯词法检索严格等价', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('retrieveEnhanced 在 lexical 模式或未配置 endpoint 时与 retrieve() 逐条等价且零网络请求', async () => {
    const root = makeTempRoot();
    dirs.push(root);

    const samples = [
      { text: 'denoise 降噪参数实测调到 0.35 最稳', kind: 'work', tags: ['参数', 'denoise'] },
      { text: 'ModelHub 本地网关默认监听 127.0.0.1:3738', kind: 'work', tags: ['网关', '端口'] },
      { text: '喜欢喝冰美式，不加糖不加奶', kind: 'life', tags: ['偏好'] },
      { text: '排查报错码 ERR_PNPM_BIN_CRLF 需要把 bin/*.mjs 强制设为 LF', kind: 'work', tags: ['报错'] },
      { text: '每晚十一点后不要推送长篇报告', kind: 'style', tags: ['习惯'] },
    ];
    for (const s of samples) writeNode(root, s, { trace: false });

    const { items } = loadLibrary(root);
    let fetchCalls = 0;
    const failIfCalledFetch = async () => {
      fetchCalls += 1;
      throw new Error('未启用向量与增强器时不应发起任何网络请求');
    };

    const queries = [
      'denoise 参数调多少',
      'ModelHub 监听哪个端口',
      'ERR_PNPM_BIN_CRLF 怎么修',
      '喝咖啡什么偏好',
      '一个完全不存在的随机查询 XYZ-9988',
    ];

    const lexicalCfg = {
      ...DEFAULTS,
      retrieve: { ...DEFAULTS.retrieve, mode: 'lexical' },
      embedding: { ...(DEFAULTS.embedding || {}), mode: 'lexical', endpoint: '' },
      enhancer: { ...(DEFAULTS.enhancer || {}), enabled: false },
    };

    const fixedNow = new Date('2026-12-08T11:00:00+08:00');
    for (const q of queries) {
      const pure = retrieve(items, q, lexicalCfg, { now: fixedNow });
      const enhanced = await retrieveEnhanced(root, items, q, lexicalCfg, { now: fixedNow, fetchFn: failIfCalledFetch });

      assert.equal(enhanced.confidence, pure.confidence, `query="${q}" confidence 不一致`);
      assert.deepEqual(
        enhanced.items.map((x) => ({ id: x.id, score: x.score })),
        pure.items.map((x) => ({ id: x.id, score: x.score })),
        `query="${q}" 排序与分数未严格等价于纯词法`,
      );
    }

    assert.equal(fetchCalls, 0, '纯词法/未启用向量时绝不许调用 fetchFn');
  });

  it('assembleContextAsync 在未启用向量/增强/深回忆时与同步 assembleContext 严格一致', async () => {
    const root = makeTempRoot();
    dirs.push(root);

    writeNode(root, { text: 'Studio 控制台默认端口为 3737，伴随反代为 3739', kind: 'work' }, { trace: false });
    writeNode(root, { text: '回复风格偏好精炼直接、结论先行', kind: 'style' }, { trace: false });

    const q = 'Studio 默认端口是多少';
    const syncRes = assembleContext(root, q, { turnMode: 'work', trace: false });
    const asyncRes = await assembleContextAsync(root, q, { turnMode: 'work', deep: false, trace: false });

    assert.equal(asyncRes.injected, syncRes.injected);
    assert.equal(asyncRes.confidence, syncRes.confidence);
    assert.equal(asyncRes.text, syncRes.text);
    assert.deepEqual(
      asyncRes.picked.map((p) => ({ id: p.id, kind: p.kind, text: p.text })),
      syncRes.picked.map((p) => ({ id: p.id, kind: p.kind, text: p.text })),
    );
    for (let i = 0; i < syncRes.picked.length; i += 1) {
      assert.ok(Math.abs(asyncRes.picked[i].score - syncRes.picked[i].score) < 1e-6);
    }
  });
});
