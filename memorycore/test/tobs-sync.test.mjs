// test/tobs-sync.test.mjs —— tobs (botharness) Bot 自动扫描、角色同步与 ModelHub 零侵入接管契约测试

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createStudioServer } from '../src/studio.mjs';
import {
  disableModelHubTakeover,
  enableModelHubTakeover,
  scanTobsBots,
  syncAllTobsBots,
  syncTobsBot,
} from '../src/tobs-sync.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function seedFakeTobs(baseDir) {
  const bots = [
    {
      slug: 'bot-aaaa11112222',
      name: '蓝鲸助手',
      bio: '温柔办事总管',
      soul: '# 蓝鲸助手\n\n## 一、你是谁\n你是蓝鲸助手，短句直接、温柔心软、绝不客服腔。\n\n## 二、办事原则\n先给结论再给步骤，不编造命令输出。',
    },
    {
      slug: 'bot-bbbb33334444',
      name: '代码搭档',
      bio: '严格代码评审',
      soul: '# 代码搭档\n\n## 角色设定\n专注代码评审，直接指出风险与修复方案，少说客套话。',
    },
  ];
  for (const b of bots) {
    const memDir = join(baseDir, 'bots', b.slug, 'memory');
    const metaDir = join(memDir, '.botharness');
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, 'bot.json'), JSON.stringify({ name: b.name, bio: b.bio, tags: ['tobs'] }), 'utf8');
    writeFileSync(join(memDir, 'SOUL.md'), b.soul, 'utf8');
  }
  return bots;
}

async function startMockModelHub() {
  const providers = [
    {
      id: 'cloud-a',
      name: 'Cloud A',
      baseUrl: 'https://cloud-a.example/v1',
      models: ['fast-v1'],
      enabled: true,
    },
    {
      id: 'cloud-b',
      name: 'Cloud B',
      baseUrl: 'https://cloud-b.example/v1',
      models: ['fast-v1'],
      enabled: true,
    },
  ];
  const aliases = [
    {
      id: 'dsh',
      name: '默认云端主备链',
      enabled: true,
      targets: [
        { providerId: 'cloud-a', model: 'fast-v1', enabled: true },
        { providerId: 'cloud-b', model: 'fast-v1', enabled: true },
      ],
    },
  ];
  let dshSyncCalls = 0;

  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.method === 'GET' && url.pathname === '/api/providers') {
      return send(200, { ok: true, providers });
    }
    if (req.method === 'POST' && url.pathname === '/api/providers') {
      const idx = providers.findIndex((p) => p.id === body.id);
      if (idx >= 0) providers[idx] = { ...providers[idx], ...body };
      else providers.push(body);
      return send(200, { ok: true, provider: body, providers });
    }
    if (req.method === 'GET' && url.pathname === '/api/aliases') {
      return send(200, { ok: true, aliases });
    }
    if (req.method === 'POST' && url.pathname === '/api/aliases') {
      const idx = aliases.findIndex((a) => a.id === body.id);
      if (idx >= 0) aliases[idx] = { ...aliases[idx], ...body };
      else aliases.push(body);
      return send(200, { ok: true, alias: body, aliases });
    }
    if (req.method === 'POST' && url.pathname === '/api/dsh/sync/register-provider') {
      dshSyncCalls += 1;
      return send(200, { ok: true, updated: 1 });
    }
    return send(404, { ok: false, error: 'not found' });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  return {
    url: `http://127.0.0.1:${port}`,
    providers,
    aliases,
    getDshSyncCalls: () => dshSyncCalls,
    stop: () => new Promise((r) => srv.close(() => r())),
  };
}

test('tobs 自动扫描、零侵入同步、ModelHub 接管/关闭与 Studio API 全链路', async () => {
  const root = makeTempDir('memorycore-tobs-lib-');
  const tobsDir = makeTempDir('memorycore-tobs-fake-');
  const mh = await startMockModelHub();
  let studio = null;

  try {
    execFileSync(process.execPath, ['bin/mem.mjs', 'init', '--dir', root], { encoding: 'utf8' });
    const bots = seedFakeTobs(tobsDir);
    const soul0Path = join(tobsDir, 'bots', bots[0].slug, 'memory', 'SOUL.md');
    const soul0Before = readFileSync(soul0Path, 'utf8');
    const soul0MtimeBefore = statSync(soul0Path).mtimeMs;

    // 1. 首次扫描：发现 2 个未同步、未接管 bot，shouldPrompt = true
    const s1 = await scanTobsBots(root, { tobsDir, modelhubUrl: mh.url, proxyUrl: 'http://127.0.0.1:3739' });
    assert.equal(s1.ok, true);
    assert.equal(s1.found, true);
    assert.equal(s1.modelhub.online, true);
    assert.equal(s1.summary.total, 2);
    assert.equal(s1.summary.needsSyncCount, 2);
    assert.equal(s1.summary.needsTakeoverCount, 2);
    assert.equal(s1.summary.shouldPrompt, true);

    // 2. 单个同步（不修改原 SOUL.md）
    const sy1 = await syncTobsBot(root, bots[0].slug, { tobsDir, modelhubUrl: mh.url });
    assert.equal(sy1.ok, true);
    assert.equal(sy1.displayName, '蓝鲸助手');
    assert.equal(readFileSync(soul0Path, 'utf8'), soul0Before, '同步绝不修改原 bot SOUL.md');
    assert.equal(statSync(soul0Path).mtimeMs, soul0MtimeBefore, '原 SOUL.md mtime 不变');

    // 3. 开启 ModelHub 接管：自动注册 memorycore-* 供应商 + 自动抄云端备链 + 调 dsh-sync
    const tk1 = await enableModelHubTakeover(root, bots[0].slug, {
      tobsDir,
      modelhubUrl: mh.url,
      proxyUrl: 'http://127.0.0.1:3739',
    });
    assert.equal(tk1.ok, true);
    assert.equal(tk1.baseModel, 'dsh');
    assert.equal(tk1.fallbackCount, 2, '自动复刻了 ModelHub 的 2 条云端降级备链');
    assert.equal(mh.getDshSyncCalls(), 1);

    const addedAlias = mh.aliases.find((a) => a.id === tk1.aliasId);
    assert.ok(addedAlias, 'ModelHub 中已生成专属别名');
    assert.equal(addedAlias.targets[0].providerId, tk1.providerId);
    assert.equal(addedAlias.targets[1].providerId, 'cloud-a');
    assert.equal(addedAlias.targets[2].providerId, 'cloud-b');

    // 4. 平滑关闭接管：只停用 memorycore 主链，云端备链保持启用
    const off1 = await disableModelHubTakeover(root, bots[0].slug, { tobsDir, modelhubUrl: mh.url });
    assert.equal(off1.ok, true);
    const aliasAfterOff = mh.aliases.find((a) => a.id === tk1.aliasId);
    assert.equal(aliasAfterOff.targets[0].enabled, false, 'memorycore 主链已关闭');
    assert.equal(aliasAfterOff.targets[1].enabled, true, '云端备链保持可用');

    // 5. 批量一键同步并开启接管全部 bot（且末尾只刷一次 dsh-sync）
    const dshCallsBeforeBatch = mh.getDshSyncCalls();
    const allRes = await syncAllTobsBots(root, {
      tobsDir,
      modelhubUrl: mh.url,
      proxyUrl: 'http://127.0.0.1:3739',
      takeover: true,
    });
    assert.equal(allRes.ok, true);
    assert.equal(allRes.takenOver, 2);
    assert.equal(allRes.scan.summary.shouldPrompt, false, '全部同步并接管后不再弹提醒');
    assert.equal(mh.getDshSyncCalls(), dshCallsBeforeBatch + 1, '批量接管末尾只刷一次 DSH 同步');

    // 6. Studio HTTP API 端到端验证
    studio = createStudioServer({ root, host: '127.0.0.1', port: 0 });
    const started = await studio.start();
    const scanHttp = await fetch(
      `${started.url}/api/tobs/scan?tobsDir=${encodeURIComponent(tobsDir)}&modelhubUrl=${encodeURIComponent(mh.url)}`,
    );
    assert.equal(scanHttp.status, 200);
    const scanJson = await scanHttp.json();
    assert.equal(scanJson.ok, true);
    assert.equal(scanJson.summary.takeoverCount, 2);

    // 7. CLI `mem tobs scan --json` 端到端验证（异步调用，避免阻塞同进程 Mock ModelHub）
    const { stdout: cliOut } = await execFileAsync(
      process.execPath,
      ['bin/mem.mjs', 'tobs', 'scan', '--dir', root, '--tobs-dir', tobsDir, '--modelhub', mh.url, '--json'],
      { encoding: 'utf8' },
    );
    const cliJson = JSON.parse(cliOut);
    assert.equal(cliJson.summary.total, 2);
    assert.equal(cliJson.summary.takeoverCount, 2);

    // 8. 源码隐私红线：不硬编码绝对盘符或用户主目录路径
    const srcCode = readFileSync('src/tobs-sync.mjs', 'utf8');
    assert.doesNotMatch(srcCode, /(?<![A-Za-z])[A-Za-z]:\\|\/Users\/|\/home\/[a-z]/, 'src/tobs-sync.mjs 不许硬编码本机路径');
  } finally {
    if (studio) await studio.stop();
    await mh.stop();
    rmSync(root, { recursive: true, force: true });
    rmSync(tobsDir, { recursive: true, force: true });
  }
});
