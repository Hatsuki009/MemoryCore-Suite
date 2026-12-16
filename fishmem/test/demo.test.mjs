// test/demo.test.mjs —— v1.8.1 3 秒零 Key「防幻觉实锤」演示命令回归测试

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ENTRY_BIN = path.join(REPO_ROOT, 'bin', 'memory-core.mjs');

describe('npx memory-core demo 3 秒防幻觉实锤演示', () => {
  it('中文默认模式正常输出 4 幕实锤对比、显著性提权与 Trace 回放', () => {
    const out = execFileSync(process.execPath, [ENTRY_BIN, 'demo'], { encoding: 'utf8' });
    assert.match(out, /防幻觉实锤/);
    assert.match(out, /\[VERIFIED\].*#L1/);
    assert.match(out, /\[UNGROUNDED\].*NO RAW EVIDENCE FOUND/);
    assert.match(out, /睡眠自检自动隔离了 1 条/);
    assert.match(out, /salience=\+2/);
    assert.match(out, /\[Trace tr-/);
  });

  it('--en 英文模式正常输出完整 4 幕演示（供海外开发者直接截图/复现）', () => {
    const out = execFileSync(process.execPath, [ENTRY_BIN, 'demo', '--en'], { encoding: 'utf8' });
    assert.match(out, /3-Second Anti-Hallucination Demo/);
    assert.match(out, /\[VERIFIED\].*#L1/);
    assert.match(out, /\[UNGROUNDED\].*NO RAW EVIDENCE FOUND/);
    assert.match(out, /isolated 1 ungrounded/);
    assert.match(out, /\[Trace tr-/);
  });
});
