// 热/冷分层：路径约定、冷层追加、热层截断、下沉搬家（2026-11-28）
//
// 这一层**不做自动决策**（哪条该下沉要 usegate 数据），所以测试也只测机制：
// 路径对不对、崩在中间能不能重跑、下沉会不会误删热层里别的东西。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  DEFAULT_HOT_MAX_CHARS,
  HOT_REL,
  appendCold,
  coldDir,
  coldMonths,
  coldPath,
  demote,
  hotPath,
  listCold,
  parseHot,
  readHot,
} from '../src/layers.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'memorycore-layers-'));
const writeHot = (root, text) => {
  mkdirSync(join(root, 'work'), { recursive: true });
  writeFileSync(hotPath(root), text, 'utf8');
};

test('L1. 路径约定：hot 在 work/，cold 按 YYYY-MM 分目录、按天分文件', () => {
  const root = '/lib';
  assert.equal(hotPath(root), join('/', 'lib', 'work', 'hot.md'));
  assert.ok(HOT_REL.startsWith('work/'));
  assert.equal(coldDir(root, '202611'), join('/', 'lib', 'cold', '202611'));
  // 月份目录带横杠是错的（dsh-memory-layers 的写法是 cold/YYYY-MM/，不是 YYYY-MM 字面量）
  assert.equal(coldPath(root, '2026-11-28'), join('/', 'lib', 'cold', '202611', '2026-11-28.md'));
});

test('L2. 冷层是给人看的 markdown：一条一行 `- [id] 正文`，正文原样不改写', () => {
  const root = tmp();
  try {
    const r = appendCold(root, { id: 'n0100', text: 'denoise 取 0.60，cfg 7.5' }, { date: '2026-11-28' });
    assert.equal(r.ok, true, r.error);
    const body = readFileSync(r.path, 'utf8');
    assert.match(body, /^# 2026-11-28$/m, '新文件要有日期标题，人打开就知道是哪天的');
    assert.match(body, /^- \[n0100\] denoise 取 0\.60，cfg 7\.5$/m, '格式必须是 - [id] 正文');
    // 能 grep 得动 = 不许 URL 编码/转义正文
    assert.ok(body.includes('0.60'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L3. 冷层按天追加，同一天同一 id 不写第二行（崩在中间可重跑）', () => {
  const root = tmp();
  try {
    const d = { date: '2026-11-28' };
    assert.equal(appendCold(root, { id: 'n1', text: '甲' }, d).ok, true);
    assert.equal(appendCold(root, { id: 'n2', text: '乙' }, d).ok, true);
    const again = appendCold(root, { id: 'n1', text: '甲' }, d);
    assert.equal(again.ok, true);
    assert.equal(again.skipped, 'already-there', '重跑不该写出重复行');

    const lines = readFileSync(coldPath(root, '2026-11-28'), 'utf8')
      .split('\n').filter((l) => l.startsWith('- ['))
      .map((l) => l.slice(3, l.indexOf(']')));
    assert.deepEqual(lines, ['n1', 'n2']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L4. 冷层写入不抛：空 id/空正文/根不存在都给 {ok:false}', () => {
  const root = tmp();
  try {
    assert.equal(appendCold(root, { id: '', text: 'x' }).ok, false);
    assert.equal(appendCold(root, { id: 'n1', text: '   ' }).ok, false);
    assert.equal(appendCold(root, null).ok, false);
    // 根路径里塞一个非法字符（Windows 下 \0 一定失败）
    assert.doesNotThrow(() => appendCold('\0bad', { id: 'n1', text: 'x' }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L5. 热层超限按整行截断，并说清截掉多少（不砍半个句子）', () => {
  const root = tmp();
  try {
    const long = '字'.repeat(100);
    writeHot(root, `# 热层\n\n- [n1] ${long}\n- [n2] ${long}\n- [n3] ${long}\n`);
    const r = readHot(root, 250);
    assert.equal(r.ok, true);
    assert.equal(r.truncated, true);
    assert.ok(r.chars <= 250, `截断后还是超了：${r.chars}`);
    // 关键：保留下来的每个非空行都必须是完整的
    for (const line of r.text.split('\n')) {
      if (line.startsWith('- [')) assert.match(line, /^- \[n\d\] /, `砍出了半行：${line}`);
    }
    assert.ok(r.dropped.includes('[n3]') || r.dropped.includes('[n2]'), '被截掉的内容要说清');
    assert.ok(r.totalChars > r.chars);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L6. 热层不超限就原样返回；文件不存在不是错误', () => {
  const root = tmp();
  try {
    assert.deepEqual(readHot(root, 600), { ok: true, text: '', chars: 0, truncated: false, dropped: '', totalChars: 0 });

    const text = '# 热层\n\n- [n1] 短\n';
    writeHot(root, text);
    const r = readHot(root, 600);
    assert.equal(r.text, text, '没超限就该逐字节相同');
    assert.equal(r.truncated, false);
    assert.equal(r.chars, [...text].length, '按字符（码点）算，不按字节');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L7. 热层默认上限与 dsh-memory-layers 同一量级（~600 字，不是 6000）', () => {
  assert.equal(DEFAULT_HOT_MAX_CHARS, 600);
});

test('L8. demote：先写冷层再改热层，热层里其它行原样保留', () => {
  const root = tmp();
  try {
    writeHot(root, [
      '# 热层（这几条每轮都在眼前）',
      '',
      '<!-- 手动挑的，别自动清 -->',
      '- [n1] 第一条',
      '- [n2] 第二条',
      '- [n3] 第三条',
      '',
    ].join('\n'));

    const r = demote(root, ['n2'], { date: '2026-11-28' });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.moved, ['n2']);

    const hot = readFileSync(hotPath(root), 'utf8');
    assert.doesNotMatch(hot, /\[n2\]/, 'n2 该从热层消失');
    assert.match(hot, /\[n1\] 第一条/, 'n1 不许被动');
    assert.match(hot, /\[n3\] 第三条/);
    assert.match(hot, /<!-- 手动挑的，别自动清 -->/, '注释也是热层内容，不许被重写掉');

    const cold = readFileSync(coldPath(root, '2026-11-28'), 'utf8');
    assert.match(cold, /- \[n2\] 第二条/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L9. demote 只搬位置不淘汰：节点还在库里、检索照样找得到', () => {
  const root = tmp();
  try {
    writeHot(root, '- [n1] 甲\n');
    const r = demote(root, ['n1'], { date: '2026-11-28' });
    assert.equal(r.ok, true);
    // 这一层不许碰 nodes.jsonl（那是存储面，热冷管的是注入面）
    assert.equal(existsSync(join(root, 'nodes', 'nodes.jsonl')), false, 'demote 不该写 nodes.jsonl');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L10. demote --dry-run 一个字节都不动', () => {
  const root = tmp();
  try {
    const before = '- [n1] 甲\n- [n2] 乙\n';
    writeHot(root, before);
    const r = demote(root, ['n1'], { date: '2026-11-28', dryRun: true });
    assert.equal(r.ok, true);
    assert.equal(r.dryRun, true);
    assert.deepEqual(r.moved, ['n1']);
    assert.equal(readFileSync(hotPath(root), 'utf8'), before, 'dry-run 改了热层');
    assert.equal(existsSync(join(root, 'cold')), false, 'dry-run 建了冷层目录');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L11. demote 找不到的 id 报出来，不静默吞掉', () => {
  const root = tmp();
  try {
    writeHot(root, '- [n1] 甲\n');
    const r = demote(root, ['n1', 'n9'], { date: '2026-11-28' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.moved, ['n1']);
    assert.deepEqual(r.notFound, ['n9'], '不存在的 id 要说出来');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L12. demote 空 ids / 热层不存在都不抛', () => {
  const root = tmp();
  try {
    assert.equal(demote(root, []).ok, false);
    assert.equal(demote(root, ['n1']).ok, true, '热层不存在应该当"没有可搬的"而不是错误');
    assert.deepEqual(demote(root, ['n1']).notFound, ['n1']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L13. listCold 报每个文件的条数与字数；不存在的月份是空表不是错', () => {
  const root = tmp();
  try {
    appendCold(root, { id: 'n1', text: '甲' }, { date: '2026-11-27' });
    appendCold(root, { id: 'n2', text: '乙' }, { date: '2026-11-28' });

    const r = listCold(root, '202611');
    assert.equal(r.ok, true);
    assert.equal(r.files.length, 2);
    assert.deepEqual(r.files.map((f) => f.name), ['2026-11-27.md', '2026-11-28.md'], '按日期排');
    assert.ok(r.files.every((f) => f.items === 1));
    assert.ok(r.files.every((f) => f.chars > 0));

    const missing = listCold(root, '202501');
    assert.equal(missing.ok, true);
    assert.deepEqual(missing.files, []);
    assert.deepEqual(coldMonths(root).months, ['202611']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('L14. parseHot 认出条目、保留其它行（注释/标题/空行不算条目）', () => {
  const root = tmp();
  try {
    writeHot(root, '# 标题\n\n<!-- 说明 -->\n- [n1] 甲\n* [n2] 乙\n普通一行\n');
    const r = parseHot(root);
    assert.equal(r.ok, true);
    assert.deepEqual(r.items.map((i) => i.id), ['n1', 'n2'], '`*` 也算列表项');
    assert.ok(r.others.some((l) => l.includes('说明')));
    assert.ok(r.others.some((l) => l === '# 标题'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
