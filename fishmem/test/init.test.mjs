import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { initMemory, renderClientSnippets } from '../src/init.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const BIN = join(REPO, 'bin', 'mem.mjs');

function tmpRoot() {
  return mkdtempSync(join(tmpdir(), 'memory-core-init-'));
}

function run(args) {
  const result = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
  return {
    code: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

test('I1：幂等建库、环境检查与五客户端 MCP 片段完整', (t) => {
  const root = tmpRoot();
  const dir = join(root, 'memory');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const first = initMemory({ dir, client: 'all' });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.checks.writable, true);
  assert.equal(first.checks.node.ok, true);
  assert.equal(first.verify.timeoutSeconds, 3);
  assert.match(first.verify.hint, /npx memory-core demo/);

  for (const rel of [
    'config.json',
    'nodes/nodes.jsonl',
    'work/current-task.example.md',
    'life/README.md',
    '.gitignore',
    'raw',
    'index',
    'logs',
  ]) {
    assert.equal(existsSync(join(dir, rel)), true, `缺少 ${rel}`);
  }
  assert.equal(existsSync(join(dir, 'work/current-task.md')), false);

  const expectedClients = ['claude', 'cursor', 'codex', 'opencode', 'antigravity'];
  assert.deepEqual(Object.keys(first.clients).sort(), expectedClients.sort());
  for (const client of expectedClients) {
    const config = first.clients[client].config;
    const entry = config.mcpServers.memorycore;
    assert.equal(entry.command, process.execPath);
    assert.ok(entry.args.some((arg) => arg.endsWith('mem-mcp.mjs')));
    assert.ok(entry.args.includes(dir));
  }

  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, '{"owner":"custom"}\n', 'utf8');
  const second = initMemory({ dir, client: 'codex' });
  assert.equal(second.ok, true, second.error);
  assert.equal(readFileSync(configPath, 'utf8'), '{"owner":"custom"}\n');
  assert.ok(second.preserved.includes('config.json'));
  assert.deepEqual(Object.keys(second.clients), ['codex']);
});

test('I2：CLI --json 只输出可直接解析的一份 JSON', (t) => {
  const root = tmpRoot();
  const dir = join(root, 'memory');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = run(['init', '--dir', dir, '--client', 'codex', '--json']);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stderr, '');
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dir, dir);
  assert.deepEqual(Object.keys(parsed.clients), ['codex']);
  assert.ok(parsed.clients.codex.config.mcpServers.memorycore);
});

test('I3：非法客户端先失败，不产生目标目录', (t) => {
  const root = tmpRoot();
  const dir = join(root, 'memory');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = run(['init', '--dir', dir, '--client', 'unknown', '--json']);
  assert.equal(result.code, 1);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.match(parsed.error, /未知客户端/);
  assert.equal(existsSync(dir), false);
});

test('I4：目标路径是文件时明确报告不可写', (t) => {
  const root = tmpRoot();
  const file = join(root, 'not-a-dir');
  writeFileSync(file, 'occupied', 'utf8');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const result = run(['init', '--dir', file, '--json']);
  assert.notEqual(result.code, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.checks.writable, false);
  assert.match(parsed.error, /不可写/);
});

test('I5：公开片段渲染函数只返回选中的客户端', () => {
  const rendered = renderClientSnippets(process.cwd(), ['opencode']);
  assert.deepEqual(Object.keys(rendered), ['opencode']);
  assert.ok(rendered.opencode.config.mcpServers.memorycore);
});
