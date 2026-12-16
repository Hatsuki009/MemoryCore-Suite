// doctor：五项体检的判定逻辑
// 规格：附录 C §7（配置、锁残留、索引一致性、孤儿 source、重复 id）
//
// 这一组盯的是"敢不敢说"：假阳性会让人天天被没用的告警磨到不看告警，
// 假阴性会把真问题留到数据已经写坏之后。两头都要测。

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  FAIL,
  OK,
  WARN,
  checkDupIds,
  checkIndex,
  checkLock,
  checkOrphanSources,
  checkTask,
  isLocalPathLike,
  summarize,
} from '../src/doctor.mjs';

test('D1. 锁六态：只有 stale 是可删的，其余四态都可能正在被写', () => {
  const free = checkLock({ state: 'free' });
  assert.equal(free.status, OK);
  assert.equal(free.deletable, false);

  const stale = checkLock({ state: 'stale', reason: 'PID 4242 已退出，锁已存在 70.0s' });
  assert.equal(stale.status, WARN);
  assert.equal(stale.deletable, true, '唯一允许 --fix 动的一态');
  assert.match(stale.detail, /--fix/);

  for (const state of ['held', 'foreign', 'young']) {
    const r = checkLock({ state, reason: `${state} 的原因` });
    assert.equal(r.deletable, false, `${state} 不许删`);
    assert.notEqual(r.status, WARN, `${state} 是正常状态，不该报提醒`);
  }

  // unknown 最微妙：锁在、owner.json 读不出 —— 只能说不知道，不能删
  const unk = checkLock({ state: 'unknown', reason: '锁目录存在但 owner.json 坏了' });
  assert.equal(unk.status, WARN);
  assert.equal(unk.deletable, false);

  assert.equal(checkLock(undefined).status, OK, '拿不到报告不该炸');
});

test('D2. 索引一致性：verifyIndex 报出任何一条就不算过，且明说"删了会重建"', () => {
  const ok = checkIndex([]);
  assert.equal(ok.status, OK);
  const bad = checkIndex(['df[denoise]=2 与 posting 计数 3 不符', 'posting 步长是奇数']);
  assert.equal(bad.status, FAIL);
  assert.match(bad.detail, /删掉 index\//, '要给出能照做的动作');
  assert.match(bad.detail, /2 处/);
});

test('D3. 什么算本地路径：URL / BV 号 / 带空格的一句话都不是', () => {
  assert.equal(isLocalPathLike('work/notes.md'), true);
  assert.equal(isLocalPathLike('/path/to/a.png'), true);
  assert.equal(isLocalPathLike('screenshot.png'), true, '带扩展名也算');
  assert.equal(isLocalPathLike('https://example.com/a.md'), false);
  assert.equal(isLocalPathLike('file:///c:/x.png'), false);
  assert.equal(isLocalPathLike('BV1xx411c7mD'), false);
  assert.equal(isLocalPathLike('他 11-10 说的话'), false, '带空格的多半是描述');
  assert.equal(isLocalPathLike(''), false);
  assert.equal(isLocalPathLike(undefined), false);
});

test('D4. 孤儿 source：去重、只查本地路径、缺了要说清"不动数据"', () => {
  const items = [
    { id: 'n1', source: 'work/a.md' },
    { id: 'n2', source: 'work/a.md' }, // 同一条来源两处引用，只该查一次
    { id: 'n3', source: 'work/gone.md' },
    { id: 'n4', source: 'https://x.com/y' }, // 不是本地路径，不管
    { id: 'n5' },
  ];
  const seen = [];
  const r = checkOrphanSources(items, (p) => {
    seen.push(p);
    return p !== 'work/gone.md';
  });
  assert.deepEqual(seen.sort(), ['work/a.md', 'work/gone.md'], '两个本地路径各查一次，URL 不查');
  assert.equal(r.status, WARN, '孤儿只是提醒：记忆可能仍然有效，只是源头没了');
  assert.match(r.detail, /gone\.md/);
  assert.match(r.detail, /不会动数据/);

  assert.equal(checkOrphanSources([], () => false).status, OK);
  assert.equal(checkOrphanSources([{ id: 'n1', source: 'a.md' }], () => true).status, OK);
});

test('D4b. sourceRoots：在别的根下找到就不算孤儿（442 里 438 个是这么来的）', () => {
  // 库搬过家：source 记的是写入那一刻的路径，而树整体挪到了别处。
  // 只看库根会把它们全报成孤儿 —— 假阳性到那个量级，"真孤儿"就没人看了。
  const ROOTS = ['.', '../../qq-bridge/state/agents/memory'];
  // 只承认"另一个根下存在"，库根下一个都不在
  const existsOnlyOther = (p) => p.startsWith('../../qq-bridge/state/agents/memory/');
  const items = [{ id: 'n1', source: 'sub/70a-史实区.md:6' }];

  const one = checkOrphanSources(items, existsOnlyOther, ROOTS);
  assert.equal(one.status, OK, '在别的判定根下找到了就不该告警');
  assert.match(one.detail, /在其它判定根下找到了/, '但要说明它是在别处找到的，不是"本来就在库里"');
  assert.match(one.detail, /1 个/);

  // 行号必须剥掉再判：`sub/x.md:6` 去试的是 `sub/x.md`
  const tried = [];
  checkOrphanSources(items, (p) => {
    tried.push(p);
    return false;
  }, ROOTS);
  assert.deepEqual(tried, [
    'sub/70a-史实区.md',
    '../../qq-bridge/state/agents/memory/sub/70a-史实区.md',
  ], '剥掉 :行号，并按 roots 顺序依次试');

  // 哪个根都没有 → 真孤儿，还是要报
  const gone = checkOrphanSources([{ id: 'n1', source: 'memory/x.md:99' }], () => false, ROOTS);
  assert.equal(gone.status, WARN);
  assert.match(gone.detail, /memory\/x\.md:99/);
  assert.doesNotMatch(gone.detail, /在其它判定根下找到了/, '真找不到时不许说找到了');
});

test('D4c. 第一个根命中时不报"在别处找到"（它是正常情况，不该进报告）', () => {
  const ROOTS = ['.', '../../qq-bridge/state/agents/memory'];
  const r = checkOrphanSources([{ id: 'n1', source: 'work/a.md' }], () => true, ROOTS);
  assert.equal(r.status, OK);
  assert.doesNotMatch(r.detail, /其它判定根/);
  assert.match(r.detail, /1 个本地 source 都还在/);
});

test('D5. 重复 id 是 FAIL，不是提醒 —— 发号会跟着错位', () => {
  assert.equal(checkDupIds([{ id: 'n1' }, { id: 'n2' }]).status, OK);
  assert.equal(checkDupIds([]).detail, '还没有节点');
  const r = checkDupIds([{ id: 'n1' }, { id: 'n1' }]);
  assert.equal(r.status, FAIL);
  assert.match(r.detail, /n1/);
});

test('D6. 任务卡：不存在 / 过期 / 正常三态，时间用调用方给的本地文案', () => {
  assert.equal(checkTask(false, null, 0).status, WARN);
  const stale = checkTask(true, Date.now() - 30 * 3600e3, Date.now(), 24, true, '1 天前');
  assert.equal(stale.status, WARN);
  assert.match(stale.detail, /可能过期/);
  const ok = checkTask(true, Date.now(), Date.now(), 24, false, '6 分钟前');
  assert.equal(ok.status, OK);
  assert.match(ok.detail, /6 分钟前/);
  assert.doesNotMatch(ok.detail, /T\d\d:/, '不许出现 ISO 串（那会把东八区显示成 UTC）');
});

test('D7. 汇总：有 fail 就 fail，只有 warn 就 warn', () => {
  assert.deepEqual(summarize([{ status: OK }]), { total: 1, fails: 0, warns: 0, status: OK });
  assert.equal(summarize([{ status: OK }, { status: WARN }]).status, WARN);
  assert.equal(summarize([{ status: WARN }, { status: FAIL }]).status, FAIL);
  assert.equal(summarize([]).status, OK);
});
