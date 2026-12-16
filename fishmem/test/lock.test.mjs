import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';

import {
  LOCK_DIRNAME,
  OWNER_FILE,
  acquireLock,
  breakStaleLock,
  lockDirOf,
  ownerPathOf,
  pidAlive,
  readOwner,
  staleReport,
  withLock,
} from '../src/lock.mjs';

const HOST = hostname().toLowerCase();

function tmpNodes() {
  return mkdtempSync(join(tmpdir(), 'memorycore-lock-'));
}

/** 造一个「别人留下的锁」 */
function makeLock(nodesDir, owner, { ageSec = 0 } = {}) {
  const dir = lockDirOf(nodesDir);
  mkdirSync(dir, { recursive: true });
  if (owner !== null) {
    writeFileSync(ownerPathOf(nodesDir), typeof owner === 'string' ? owner : JSON.stringify(owner));
  }
  if (ageSec > 0) {
    const t = Date.now() / 1000 - ageSec;
    utimesSync(dir, t, t);
  }
  return dir;
}

/** 一个确定不存在的 pid */
function deadPid() {
  for (let p = 99000; p < 99999; p++) if (!pidAlive(p)) return p;
  throw new Error('找不到空闲 pid');
}

test('L1. 没有锁目录 → free；空锁目录（没有 owner.json）→ unknown，不删', () => {
  const nodes = tmpNodes();
  assert.equal(staleReport(nodes).state, 'free');

  // 刚建还没写 owner.json 的窗口：不可判定，不是残留
  mkdirSync(lockDirOf(nodes));
  const dir = lockDirOf(nodes);
  const rep = staleReport(nodes, { staleMs: 0 });
  assert.equal(rep.state, 'unknown');
  assert.equal(rep.deletable, false, '没有 owner.json 就永远不许判可删');
  assert.match(rep.reason, /owner\.json 不存在/);
  assert.ok(existsSync(dir));
});

test('L2. acquire 写全 owner；release 之后锁目录整个消失', () => {
  const nodes = tmpNodes();
  const lock = acquireLock(nodes, { cmd: 'write' });
  const p = ownerPathOf(nodes);
  assert.ok(existsSync(p));

  const { ok, owner } = readOwner(nodes);
  assert.equal(ok, true);
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.host, HOST);
  assert.equal(owner.cmd, 'write');
  assert.match(owner.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/, '必须是带偏移的本地时间');

  assert.equal(staleReport(nodes).state, 'held');
  lock.release();
  assert.equal(existsSync(lockDirOf(nodes)), false);
  lock.release(); // 重复 release 不抛
});

test('L3. 拿不到锁就等，超时抛 LockBusyError 并带上持有者信息', () => {
  const nodes = tmpNodes();
  const other = makeLock(nodes, { pid: process.pid, host: HOST, ts: '2026-11-11T06:00:00+08:00', cmd: 'write' });

  const t0 = Date.now();
  assert.throws(
    () => acquireLock(nodes, { timeoutMs: 120, retryMs: 10 }),
    (e) => {
      assert.equal(e.name, 'LockBusyError');
      assert.match(e.message, /等锁超过 120ms/);
      assert.match(e.message, new RegExp(`pid ${process.pid}@${HOST}`));
      assert.equal(e.report.state, 'held');
      return true;
    },
  );
  assert.ok(Date.now() - t0 >= 100, '必须真的等满超时，不能立刻放弃');
  assert.ok(existsSync(other), '失败时不许动别人的锁');
});

test('L4. 三条件缺一不可：年轻 / 本机活 pid / 别的 host / 坏文件 都不算残留', () => {
  const dead = deadPid();

  // ① 本机 + pid 已退出 + 年龄够 → stale（唯一的 deletable）
  {
    const nodes = tmpNodes();
    makeLock(nodes, { pid: dead, host: HOST, ts: 'x', cmd: 'write' }, { ageSec: 120 });
    const rep = staleReport(nodes, { staleMs: 60_000 });
    assert.equal(rep.state, 'stale');
    assert.equal(rep.deletable, true);
    assert.match(rep.reason, new RegExp(`PID ${dead}`));
  }

  // ② 同样的 owner，但锁还年轻 → young（可能刚 mkdir 完还没写 owner）
  {
    const nodes = tmpNodes();
    makeLock(nodes, { pid: dead, host: HOST, ts: 'x' }, { ageSec: 2 });
    const rep = staleReport(nodes, { staleMs: 60_000 });
    assert.equal(rep.state, 'young');
    assert.equal(rep.deletable, false);
    assert.match(rep.reason, /只有 2\.0s/);
  }

  // ③ 本机 + pid 活着 → held，哪怕它老得离谱
  {
    const nodes = tmpNodes();
    makeLock(nodes, { pid: process.pid, host: HOST, ts: 'x' }, { ageSec: 9999 });
    assert.equal(staleReport(nodes, { staleMs: 1 }).state, 'held');
  }

  // ④ 别的机器 → foreign，永不判残留（跨机器共享目录下 pid 当然不在本机）
  {
    const nodes = tmpNodes();
    makeLock(nodes, { pid: dead, host: 'another-box', ts: 'x' }, { ageSec: 9999 });
    const rep = staleReport(nodes, { staleMs: 1 });
    assert.equal(rep.state, 'foreign');
    assert.equal(rep.deletable, false);
    assert.match(rep.reason, /永不判残留/);
  }

  // ⑤ owner.json 坏了 → unknown，不删
  for (const bad of ['{ not json', '[]', '{"host":"x"}', '{"pid":"abc","host":"x"}']) {
    const nodes = tmpNodes();
    makeLock(nodes, bad, { ageSec: 9999 });
    const rep = staleReport(nodes, { staleMs: 1 });
    assert.equal(rep.state, 'unknown', `${bad} 应判 unknown`);
    assert.equal(rep.deletable, false);
  }
});

test('L5. breakStaleLock 只删 stale；对 held / foreign / unknown 一律不动手', () => {
  const dead = deadPid();

  const stale = tmpNodes();
  makeLock(stale, { pid: dead, host: HOST, ts: 'x' }, { ageSec: 120 });
  const r1 = breakStaleLock(stale, { staleMs: 60_000 });
  assert.equal(r1.removed, true);
  assert.equal(existsSync(lockDirOf(stale)), false);

  const held = tmpNodes();
  makeLock(held, { pid: process.pid, host: HOST, ts: 'x' }, { ageSec: 9999 });
  assert.equal(breakStaleLock(held, { staleMs: 1 }).removed, false);
  assert.ok(existsSync(lockDirOf(held)), '活锁绝不能被 doctor 删掉');

  const foreign = tmpNodes();
  makeLock(foreign, { pid: dead, host: 'another-box', ts: 'x' }, { ageSec: 9999 });
  assert.equal(breakStaleLock(foreign, { staleMs: 1 }).removed, false);
  assert.ok(existsSync(lockDirOf(foreign)));

  const unknown = tmpNodes();
  makeLock(unknown, '{ oops', { ageSec: 9999 });
  assert.equal(breakStaleLock(unknown, { staleMs: 1 }).removed, false);
  assert.ok(existsSync(lockDirOf(unknown)));
});

test('L6. acquire 遇到残留锁也**不自动删**：等到超时、报 BUSY、锁原样留着', () => {
  const nodes = tmpNodes();
  const dead = deadPid();
  makeLock(nodes, { pid: dead, host: HOST, ts: 'x', cmd: 'write' }, { ageSec: 120 });

  assert.throws(
    () => acquireLock(nodes, { timeoutMs: 100, retryMs: 10, staleMs: 60_000 }),
    (e) => {
      assert.equal(e.name, 'LockBusyError');
      assert.equal(e.report.state, 'stale');
      assert.match(e.message, /mem doctor --fix/, '要告诉人怎么清理');
      return true;
    },
  );
  assert.ok(existsSync(lockDirOf(nodes)), '残留锁不许被 acquire 顺手清掉');
});

test('L7. withLock：异常也会放锁，且返回值原样出来', () => {
  const nodes = tmpNodes();
  assert.equal(withLock(nodes, {}, () => 42), 42);
  assert.equal(existsSync(lockDirOf(nodes)), false);

  assert.throws(() => withLock(nodes, {}, () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(lockDirOf(nodes)), false);
});

test('L8. 锁目录里没有 owner.json 时 readOwner 不抛，只报原因', () => {
  const nodes = tmpNodes();
  mkdirSync(lockDirOf(nodes), { recursive: true });
  const r = readOwner(nodes);
  assert.equal(r.ok, false);
  assert.equal(r.owner, null);
  assert.match(r.error, /owner\.json 不存在/);
});

test('L9. 本机 pid 存活判定：自身为真、明显不存在的为假、非法输入为假', () => {
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(deadPid()), false);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(-1), false);
  assert.equal(pidAlive('123'), false);
  assert.equal(pidAlive(null), false);
});
