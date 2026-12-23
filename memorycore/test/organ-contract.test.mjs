// test/organ-contract.test.mjs —— v1.7.0 公开器官系统调用契约（memory-core/organ v1.0）验收测试

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  FIDELITY_LEVELS,
  ORDER_MODES,
  ORGAN_API_VERSION,
  ORGAN_EVENTS,
  openMemoryOrgan,
} from '../src/organ.mjs';
import { appendRawTurn } from '../src/raw.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(REPO_ROOT, 'bin', 'mem.mjs');

function makeTempRoot(prefix = 'mc-organ-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', dir], { stdio: 'pipe' });
  return dir;
}

describe('memory-core/organ v1.0 基础核心系统调用契约', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('传入会话标签时仅召回本会话私有记录', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    for (const [sessionTag, text] of [['session:a', '雪山灯塔采用紫色玻璃'], ['session:b', '雪山灯塔旁边有一棵苹果树']]) {
      assert.ok(organ.remember({ kind: 'work', text }, { sessionTag, noPromote: true, force: true }).ok);
    }
    for (const sessionTag of ['session:a', 'session:b']) {
      const { items } = organ.recall('雪山灯塔', { sessionTag });
      assert.equal(items.length, 1);
      assert.ok(items[0].tags.includes(sessionTag));
    }
    assert.equal(organ.recall('雪山灯塔', { sessionTag: 'session:c' }).items.length, 0);
  });

  it('导出冻结版本常量与 package.json exports 映射一致', () => {
    assert.equal(ORGAN_API_VERSION, '1.0');
    assert.deepEqual(FIDELITY_LEVELS, ['essence', 'balanced', 'verbatim']);
    assert.deepEqual(ORDER_MODES, ['relevance', 'time_desc', 'time_asc']);
    assert.deepEqual(ORGAN_EVENTS, ['write', 'tombstone', 'annotate', 'sleep']);

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.equal(pkg.exports['./organ'], './src/organ.mjs');
  });

  it('硬检验标准：决策器官只用公开接口一行完成「最近 7 天与实体 X 相关、置信度高于 Y 的证据，按时间倒序」', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);
    const fixedNow = new Date('2026-12-08T12:00:00+08:00');

    const rawOld = appendRawTurn(root, {
      sessionId: 's-apollo',
      role: 'user',
      text: '11月25日记录：Apollo-9 故障排查初判是散热风道堵塞。',
      ts: '2026-11-25T10:00:00+08:00',
    });
    const rawMid = appendRawTurn(root, {
      sessionId: 's-apollo',
      role: 'user',
      text: '12月3日记录：Apollo-9 故障排查确认电源模块电容鼓包。',
      ts: '2026-12-03T10:00:00+08:00',
    });
    const rawNew = appendRawTurn(root, {
      sessionId: 's-apollo',
      role: 'user',
      text: '12月7日记录：Apollo-9 故障排查更换电源后满载 24 小时稳定。',
      ts: '2026-12-07T18:00:00+08:00',
    });

    const wOld = organ.remember(
      {
        text: 'Apollo-9 故障排查初判散热风道堵塞',
        kind: 'work',
        tags: ['Apollo-9'],
        evidenceRefs: [rawOld.anchor],
      },
      { now: new Date('2026-11-25T10:00:00+08:00'), organ: 'decision' },
    );
    const wMid = organ.remember(
      {
        text: 'Apollo-9 故障排查确认电源模块电容鼓包',
        kind: 'work',
        tags: ['Apollo-9'],
        evidenceRefs: [rawMid.anchor],
      },
      { now: new Date('2026-12-03T10:00:00+08:00'), organ: 'decision' },
    );
    const wNew = organ.remember(
      {
        text: 'Apollo-9 故障排查更换电源后满载 24 小时稳定',
        kind: 'work',
        tags: ['Apollo-9'],
        evidenceRefs: [rawNew.anchor],
      },
      { now: new Date('2026-12-07T18:00:00+08:00'), organ: 'decision' },
    );
    assert.equal(wOld.ok, true);
    assert.equal(wMid.ok, true);
    assert.equal(wNew.ok, true);

    // 决策器官一行公开调用：最近 7 天 + 实体 Apollo-9 + minScore >= 0.25 + 按时间倒序 + verbatim 原文证据
    const res = organ.recall('Apollo-9 故障排查', {
      since: '7d',
      minScore: 0.25,
      orderBy: 'time_desc',
      fidelity: 'verbatim',
      now: fixedNow,
    });

    assert.equal(res.apiVersion, '1.0');
    assert.equal(res.ok, true);
    assert.equal(res.fidelity, 'verbatim');
    assert.equal(res.orderBy, 'time_desc');
    assert.deepEqual(
      res.items.map((x) => x.id),
      [wNew.id, wMid.id],
      '10 天前旧记录应被 since=7d 排除，且剩余两条按时间倒序排列',
    );
    assert.equal(res.evidenceBlocks.length, 2, 'verbatim 档位应展开全部命中条目的 EVIDENCE 原文');
    assert.equal(res.evidenceBlocks[0].nodeId, wNew.id);
    assert.ok(
      res.evidenceBlocks[0].turns.some((t) => /满载 24 小时稳定/.test(t.text)),
      '第一条证据块窗口内应包含最新一条的原文锚点',
    );

    // Trace 可直接通过 audit 原语回放
    assert.ok(res.traceId);
    const traced = organ.audit.traceById(res.traceId);
    assert.equal(traced.trace?.traceId, res.traceId);
    assert.equal(traced.trace?.op, 'recall');
  });

  it('三档保真度（essence / balanced / verbatim）与 readEvidence 溯源契约', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);

    const raw = appendRawTurn(root, {
      sessionId: 's-fid',
      role: 'user',
      text: '定死规则：生产发布前必须跑完 npm run repro。',
      ts: '2026-12-08T09:00:00+08:00',
    });
    const w = organ.remember({
      text: '生产发布前必须跑完 npm run repro',
      kind: 'work',
      evidenceRefs: [raw.anchor],
    });
    assert.equal(w.ok, true);

    const rEssence = organ.recall('我当时原话怎么说 npm run repro 的？', { fidelity: 'essence' });
    assert.equal(rEssence.evidenceBlocks.length, 0, 'essence 档位绝不读取 raw/ 原文');

    const rBalancedNoDrill = organ.recall('npm run repro 发布规则', { fidelity: 'balanced' });
    assert.equal(rBalancedNoDrill.evidenceBlocks.length, 0, 'balanced 档位普通查询不下钻');

    const rBalancedDrill = organ.recall('我当时原话怎么说 npm run repro 的？', { fidelity: 'balanced' });
    assert.equal(rBalancedDrill.evidenceBlocks.length, 1, 'balanced 档位追问原话自动下钻');

    const direct = organ.readEvidence(raw.anchor);
    assert.equal(direct.apiVersion, '1.0');
    assert.equal(direct.ok, true);
    assert.match(direct.turns[0].text, /npm run repro/);
  });

  it('器官间最小协议：subscribe 事件通知、坏订阅者隔离、annotate/tombstone 与 registerType', () => {
    const root = makeTempRoot();
    dirs.push(root);
    const organ = openMemoryOrgan(root);

    const reg = organ.registerType({
      name: 'emotion:salience',
      organ: 'amygdala',
      kind: 'life',
      description: '情感器官写入的显著性标记',
    });
    assert.equal(reg.ok, true);
    assert.equal(organ.listRegisteredTypes().items.length, 1);

    const received = [];
    // 注册一个故意抛错的坏订阅者，验证绝不影响主写路径与其他订阅者
    organ.subscribe('write', () => {
      throw new Error('broken-subscriber');
    });
    const unsub = organ.subscribe('*', (evt) => received.push(evt.type));

    const w = organ.remember({ text: '器官事件总线验收测试条目', kind: 'work' }, { organ: 'decision' });
    assert.equal(w.ok, true);

    const ann = organ.annotate(w.id, { note: 'salience=high' });
    assert.equal(ann.apiVersion, '1.0');

    const dead = organ.tombstone(w.id);
    assert.equal(dead.ok, true);

    unsub();
    organ.remember({ text: '退订后的新条目不应再触发旧监听器', kind: 'work' });

    assert.deepEqual(received, ['write', 'annotate', 'tombstone']);
    assert.equal(organ.audit.writeLog({ limit: 10 }).items.length >= 2, true);
    assert.equal(organ.audit.health().ok, true);
  });
});
