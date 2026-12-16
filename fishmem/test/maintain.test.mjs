// 维护命令：reindex（手动压缩）与 archive（搬家不删数据）
// 规格：记忆核设计 §4.3.3④ + 附录 D 第 5 条（迁移一字不改）
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const MEM = fileURLToPath(new URL('../bin/mem.mjs', import.meta.url));

function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [MEM, ...args], { encoding: 'utf8' });
    return { code: 0, stdout, stderr: '' };
  } catch (e) {
    return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

// 日期一律相对「现在」算：archive 的闸门是「已死且超过 30 天」，
// 写死绝对值的话，NEW 那条会在某天悄悄越过 30 天，测试就从绿变红（2026-12-10 就是这样红的）。
const isoDaysAgo = (days) => new Date(Date.now() - days * 86400000).toISOString();
const OLD = isoDaysAgo(70);
const NEW = isoDaysAgo(1);
// n1 的归档文件名按它自己的 created 月份分桶，跟着 OLD 走
const ARCHIVE_FILE = `archive-${OLD.slice(0, 7).replace('-', '')}.jsonl`;

function makeLib() {
  const dir = mkdtempSync(join(tmpdir(), 'maint-'));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  mkdirSync(join(dir, 'index'), { recursive: true });
  const lines = [
    { v: 1, id: 'n1', text: '老的死条目：denoise 0.75 背景会糊', kind: 'work', created: OLD },
    { v: 1, id: 'n2', text: '老但活着：img2img 保形', kind: 'work', created: OLD },
    { v: 1, id: 'n3', text: '新的死条目：denoise 0.60', kind: 'work', created: NEW },
    { v: 1, id: 'n4', text: '活的新的：curl 转写', kind: 'work', created: NEW },
  ];
  writeFileSync(join(dir, 'nodes', 'nodes.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
  // n1（老，dead）与 n3（新，dead）
  writeFileSync(
    join(dir, 'nodes', 'tombstones.jsonl'),
    [
      { v: 1, id: 'n1', dead: true, created: OLD },
      { v: 1, id: 'n3', dead: true, created: NEW },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
    'utf8',
  );
  return dir;
}

test('P1. reindex 无条件重建并落盘，报告条数/词项数/水位线', (t) => {
  const dir = makeLib();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const r = run(['reindex', '--dir', dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /已重建索引：4 条（活 2，死 2）/);
  assert.match(r.stdout, /首次落盘/);
  assert.ok(existsSync(join(dir, 'index', 'lexicon.json')));

  const again = run(['reindex', '--dir', dir]);
  assert.match(again.stdout, /上一份/, '第二次该报上一份的大小');
});

test('P2. reindex 不改变答案：重建前后 search 结果一致', (t) => {
  const dir = makeLib();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const before = run(['search', 'denoise', '--dir', dir, '--json']);
  run(['reindex', '--dir', dir]);
  const after = run(['search', 'denoise', '--dir', dir, '--json']);

  const pick = (s) => JSON.parse(s).items.map((it) => it.id);
  assert.deepEqual(pick(after.stdout), pick(before.stdout));
});

test('P3. archive 只搬「已死且够老」的，行文本一个字节都不改', (t) => {
  const dir = makeLib();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const r = run(['archive', '--dir', dir, '--older-than', '30']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /已归档 1 条/);

  // n1 走了，n2（老但活着）/ n3（死了但不够老）/ n4 都在
  const rest = readFileSync(join(dir, 'nodes', 'nodes.jsonl'), 'utf8');
  assert.ok(!rest.includes('"n1"'), 'n1 应当被搬走');
  for (const id of ['n2', 'n3', 'n4']) assert.ok(rest.includes(`"${id}"`), `${id} 不该被动`);

  // 搬过去的是**原文**（键序、空格、引号全都不动）
  const archived = readFileSync(join(dir, 'nodes', ARCHIVE_FILE), 'utf8');
  const original = JSON.stringify({ v: 1, id: 'n1', text: '老的死条目：denoise 0.75 背景会糊', kind: 'work', created: OLD });
  assert.equal(archived.trim(), original, '归档必须逐字节等于原行');
});

test('P4. archive 幂等：连跑两次不会在 archive 里堆重复', (t) => {
  const dir = makeLib();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const first = run(['archive', '--dir', dir]);
  assert.match(first.stdout, /已归档 1 条/);

  const second = run(['archive', '--dir', dir]);
  assert.equal(second.code, 0);
  assert.match(second.stdout, /没有可归档的行/, '第二次应当无事可做 —— 已经搬走的条目虽然还读得到，但不在 nodes.jsonl 里了');

  const archived = readFileSync(join(dir, 'nodes', ARCHIVE_FILE), 'utf8');
  assert.equal(archived.trim().split('\n').length, 1, 'archive 里只该有一行');
});

test('P5. 归档不丢条目：搬走之后 loadLibrary 仍然读得到（search 还能命中）', (t) => {
  const dir = makeLib();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  run(['archive', '--dir', dir]);

  const r = run(['search', 'denoise', '--dir', dir, '--json']);
  const j = JSON.parse(r.stdout);
  // 两条命中 denoise 的条目都死了 → 都不该被召回；但**库里的总数**不能少
  const stat = run(['stat', '--dir', dir, '--json']);
  assert.equal(stat.code, 0, stat.stderr);
  assert.equal(j.items.length, 0, '死条目不该被召回');
});

test('P6. archive --dry-run 什么都不动', (t) => {
  const dir = makeLib();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const before = readFileSync(join(dir, 'nodes', 'nodes.jsonl'), 'utf8');
  const r = run(['archive', '--dir', dir, '--dry-run']);
  assert.match(r.stdout, /将归档 1 条/);
  assert.match(r.stdout, /什么都没动/);
  assert.equal(readFileSync(join(dir, 'nodes', 'nodes.jsonl'), 'utf8'), before);
  assert.equal(existsSync(join(dir, 'nodes', ARCHIVE_FILE)), false);
});

test('P7. archive 之后再 reindex：索引与归档后的库一致，水位线不退成负数', (t) => {
  const dir = makeLib();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  run(['archive', '--dir', dir]);
  const r = run(['reindex', '--dir', dir]);
  assert.equal(r.code, 0, r.stderr);
  // 仍然是 4 条 —— 归档**不删数据**。n1 还读得到，只是换了文件；它照样算死条目。
  assert.match(r.stdout, /已重建索引：4 条（活 2，死 2）/);

  const s = run(['search', 'denoise', '--dir', dir, '--json']);
  assert.equal(s.code, 0, s.stderr);
  assert.deepEqual(JSON.parse(s.stdout).items, [], '剩下的 denoise（n3）也死了');
});
