// test/python-organ-interop.test.mjs —— 异构语言（Python）外部器官可替代性端到端烟测
//
// 目的：在临时隔离端口与临时记忆库中拉起 MemoryCore Studio，使用零依赖 Python 客户端
// 仅通过 `/api/v1/organ/*` HTTP 协议完成写入、召回与物理隔离零串味验证，证明任意外部语言
// 重写的器官（如 Python 版 Channel-Organ）均可无缝替代并接入 MemoryCore-Suite。

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

import { createStudioServer } from '../memorycore/src/studio.mjs';

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(SUITE_ROOT, 'memorycore', 'bin', 'mem.mjs');
const PY_CLIENT = path.join(SUITE_ROOT, 'examples', 'python-organ-client.py');

function findPython() {
  for (const bin of ['python', 'python3']) {
    const r = spawnSync(bin, ['--version'], { stdio: 'pipe', encoding: 'utf8' });
    if (r.status === 0) return bin;
  }
  return null;
}

describe('跨语言（Python）纯 HTTP 外部器官协同烟测', () => {
  const tempDirs = [];
  const servers = [];

  after(async () => {
    for (const s of servers) {
      await s.stop();
    }
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('Python 客户端零接触 Node 内部源码，纯走 /api/v1/organ/* 跑通双向零泄漏隔离', async (t) => {
    const py = findPython();
    if (!py) {
      t.skip('当前环境未检测到 python/python3，跳过异构语言烟测');
      return;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-py-organ-'));
    tempDirs.push(tmpRoot);
    execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', tmpRoot], { stdio: 'pipe' });

    const srv = createStudioServer({ root: tmpRoot, port: 0, autoSync: false });
    servers.push(srv);
    const addr = await srv.start();
    const baseUrl = addr.url;

    const { stdout } = await execFileAsync(py, [PY_CLIENT, '--base-url', baseUrl], {
      encoding: 'utf8',
      timeout: 15000,
    });

    const parsed = JSON.parse(String(stdout || '').trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.globalHit, true);
    assert.equal(parsed.isolatedHit, true);
    assert.equal(parsed.bidirectionalZeroLeak, true);
  });
});
