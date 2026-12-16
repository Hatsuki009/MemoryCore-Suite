import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { appendExemplar } from '../src/exemplars.mjs';
import { onboard } from '../src/onboard.mjs';
import { appendRawTurn, searchRaw } from '../src/raw.mjs';
import { readSyncConfig } from '../src/sessions-sync.mjs';

const BIN_MEM = fileURLToPath(new URL('../bin/mem.mjs', import.meta.url));

function makeTempDir(prefix = 'memorycore-qa-fix-') {
  return mkdtempSync(join(tmpdir(), prefix));
}

test('P0-1：mem onboard 不依赖缺失 tools/cif-from-dsh.mjs，可离线独立完成建库', () => {
  const srcDir = makeTempDir('memorycore-onboard-src-');
  const outDir = makeTempDir('memorycore-onboard-out-');
  try {
    const sessFile = join(srcDir, 'demo-session.jsonl');
    writeFileSync(
      sessFile,
      [
        JSON.stringify({ role: 'user', text: '帮我记一下：项目部署端口改成了 8090', ts: '2026-12-07T10:00:00+08:00' }),
        JSON.stringify({ role: 'assistant', text: '好的，已经记下部署端口是 8090。', ts: '2026-12-07T10:00:05+08:00' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const logs = [];
    onboard({ src: srcDir, dir: outDir, log: (s) => logs.push(s) });
    assert.equal(existsSync(join(outDir, 'cif', 'conversations.jsonl')), true);
    assert.equal(existsSync(join(outDir, 'nodes', 'nodes.jsonl')), true);
    assert.equal(existsSync(join(outDir, 'narrative', 'nodes-narrative.jsonl')), true);
    assert.ok(logs.some((l) => l.includes('2 条消息')));
  } finally {
    rmSync(srcDir, { recursive: true, force: true });
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('P0-2：readSyncConfig 默认 autoSync=false 且 includeSubagents=false，不静默吸入本机私聊', () => {
  const root = makeTempDir('memorycore-sync-def-');
  try {
    const cfg = readSyncConfig(root);
    assert.equal(cfg.autoSync, false);
    assert.equal(cfg.includeSubagents, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P2-1 & P2-2：mem exemplar list --persona 可见角色示范；searchRaw 硬标识不误命中无关会话', () => {
  const root = makeTempDir('memorycore-p2-');
  try {
    appendExemplar(root, { scene: '打招呼', user: '早安', reply: '早安呀', tags: ['日常'] }, { personaId: 'cardtest' });
    const out = execFileSync(process.execPath, [BIN_MEM, 'exemplar', 'list', '--persona', 'cardtest', '--dir', root, '--json'], {
      encoding: 'utf8',
    });
    const rows = JSON.parse(out);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].scene, '打招呼');

    // P2-2：唯一硬标识 ALICE-ISOLATION-7Q 绝不误命中只含普通词 Alice 的无关会话
    appendRawTurn(root, { sessionId: 'other-chat', role: 'user', text: 'Alice 今天去买咖啡了', ts: '2026-12-07T09:00:00+08:00' });
    appendRawTurn(root, { sessionId: 'target-chat', role: 'user', text: '暗号是 ALICE-ISOLATION-7Q 请核对', ts: '2026-12-07T09:05:00+08:00' });

    const sr = searchRaw(root, 'ALICE-ISOLATION-7Q');
    assert.equal(sr.hits.length, 1);
    assert.equal(sr.hits[0].sessionId, 'target-chat');

    // 查不存在的硬标识应返回 0 条（绝不因含 Alice 误捞 other-chat）
    const srMiss = searchRaw(root, 'ALICE-NONEXISTENT-9Z');
    assert.equal(srMiss.hits.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-1：bin/*.mjs 全部使用 LF 换行符（兼容 Windows pnpm pack）', () => {
  for (const name of ['mem.mjs', 'mem-mcp.mjs', 'mem-ui.mjs', 'mem-proxy.mjs', 'memory-core.mjs']) {
    const p = fileURLToPath(new URL(`../bin/${name}`, import.meta.url));
    const head = readFileSync(p, 'utf8').slice(0, 80);
    assert.equal(head.includes('\r\n'), false, `bin/${name} 包含 CRLF`);
  }
});
