// @ts-check
import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkspaceApprovalProvider } from '../src/workspace-approvals.mjs';

test('workspace approval provider supports request, allow, duplicate guard, and timeout expiry', async () => {
  const events = [];
  const provider = createWorkspaceApprovalProvider({
    source: 'codex',
    timeoutMs: 60,
    onEvent: (ev) => events.push(ev),
  });
  try {
    const req1 = provider.request({
      title: '写入 memorycore/src/studio.mjs',
      detail: 'diff +12/-2',
    });
    assert.equal(req1.ok, true);
    assert.equal(req1.approval.source, 'codex');
    assert.equal(req1.approval.status, 'pending');
    assert.equal(provider.list().length, 1);

    const res1 = provider.resolve({ approvalId: req1.approval.approvalId, decision: 'allow', actorId: 'mobile:dev1' });
    assert.equal(res1.ok, true);
    assert.equal(res1.decision, 'approved');
    assert.equal(provider.get(req1.approval.approvalId)?.status, 'approved');

    const dup = provider.resolve({ approvalId: req1.approval.approvalId, decision: 'deny', actorId: 'mobile:dev1' });
    assert.equal(dup.ok, false);
    assert.equal(dup.status, 409);

    const req2 = provider.request({
      title: '执行高危命令 rm -rf',
      detail: 'workspace cleanup',
      timeoutMs: 30,
    });
    assert.equal(req2.ok, true);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(provider.get(req2.approval.approvalId)?.status, 'expired');
    assert.ok(events.some((e) => e.type === 'approval.requested'));
    assert.ok(events.some((e) => e.type === 'approval.resolved' && e.approval.status === 'expired'));
  } finally {
    provider.dispose();
  }
});
