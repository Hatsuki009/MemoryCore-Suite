import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHandoffStore } from '../src/handoff.mjs';
import { commitMemoryFeedback, recallMemoryContext } from '../src/memory-feedback.mjs';
import { createRouterServer } from '../src/server.mjs';
import { createStrategyRouter } from '../src/router.mjs';

describe('handoff waiting_confirm 高危确认门禁与 memory-feedback shareFacts 透传', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('高危确认门禁：校验确认码、发起人身份、放行与拒绝', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-confirm-'));
    dirs.push(dir);
    let nowIso = '2026-12-15T16:00:00.000Z';
    const store = createHandoffStore({ root: dir, now: () => nowIso });

    store.createTask({ taskId: 'tsk-c1', sessionId: 'im:qq:g1:coder:e1', instruction: '删除临时缓存目录' });
    const pending = store.requestConfirm('tsk-c1', {
      confirmPrompt: '即将删除 3 个文件，是否放行？',
      actionType: 'delete_file',
      requesterId: 'qq_user_001',
      confirmCode: 'A3F',
      ttlMs: 300_000,
    });
    assert.equal(pending.confirmCode, 'A3F');

    const snap = store.getTask('tsk-c1');
    assert.equal(snap?.status?.state, 'waiting_confirm');
    assert.equal(snap?.mobileSummary?.pendingConfirm?.confirmCode, 'A3F');

    // 错误确认码
    const badCode = store.confirmTask('tsk-c1', { decision: 'approve', confirmCode: '999', actorId: 'qq_user_001' });
    assert.equal(badCode.ok, false);
    assert.equal(badCode.code, 'BAD_CODE');

    // 非发起人越权确认
    const badActor = store.confirmTask('tsk-c1', { decision: 'approve', confirmCode: '#a3f', actorId: 'qq_user_999' });
    assert.equal(badActor.ok, false);
    assert.equal(badActor.code, 'FORBIDDEN_ACTOR');

    // 发起人正确放行（支持带 # 且大小写不敏感）
    const okApprove = store.confirmTask('tsk-c1', { decision: 'approve', confirmCode: '#a3f', actorId: 'qq_user_001' });
    assert.equal(okApprove.ok, true);
    assert.equal(okApprove.decision, 'approve');
    assert.equal(store.getTask('tsk-c1')?.status?.state, 'running');

    // 拒绝分支
    store.createTask({ taskId: 'tsk-c2', sessionId: 'im:wechat:u1:default:e1', instruction: '强制推送远程分支' });
    store.requestConfirm('tsk-c2', { confirmPrompt: '即将 git push', requesterId: 'wx_001', confirmCode: 'B2E' });
    const okReject = store.confirmTask('tsk-c2', { decision: 'reject', confirmCode: 'B2E', actorId: 'wx_001' });
    assert.equal(okReject.ok, true);
    assert.equal(store.getTask('tsk-c2')?.status?.state, 'failed');
  });

  it('超时未确认自动 fail-closed 取消任务', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-confirm-exp-'));
    dirs.push(dir);
    let nowIso = '2026-12-15T16:00:00.000Z';
    const store = createHandoffStore({ root: dir, now: () => nowIso });

    store.createTask({ taskId: 'tsk-exp', sessionId: 'im:qq:u1:default:e1', instruction: '覆盖配置' });
    store.requestConfirm('tsk-exp', { confirmPrompt: '覆盖关键文件', requesterId: 'u1', confirmCode: 'C1D', ttlMs: 60_000 });

    // 时钟推进 2 分钟
    nowIso = '2026-12-15T16:02:00.000Z';
    const expRes = store.confirmTask('tsk-exp', { decision: 'approve', confirmCode: 'C1D', actorId: 'u1' });
    assert.equal(expRes.ok, false);
    assert.equal(expRes.code, 'EXPIRED');
    const snap = store.getTask('tsk-exp');
    assert.equal(snap?.status?.state, 'failed');
    assert.match(String(snap?.result?.error || ''), /confirm_timeout/);
  });

  it('HTTP POST /api/v1/tasks/:taskId/confirm 端到端校验 403/400/200', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-http-confirm-'));
    dirs.push(dir);
    const handoffStore = createHandoffStore({ root: dir });
    const router = createStrategyRouter({
      hands: [
        {
          id: 'stub',
          costTier: 'fast',
          capabilities: ['chat'],
          health: async () => ({ ok: true }),
          execute: async () => ({ ok: true, output: 'ok' }),
        },
      ],
    });
    const srv = createRouterServer({ router, handoffStore, port: 0, host: '127.0.0.1' });
    const addr = await srv.start();
    const base = addr.url;

    try {
      handoffStore.createTask({ taskId: 'tsk-http1', sessionId: 'im:qq:u1', instruction: '高危动作' });
      handoffStore.requestConfirm('tsk-http1', {
        confirmPrompt: '确认执行删除？',
        requesterId: 'owner_1',
        confirmCode: 'D4F',
      });

      const r403 = await fetch(`${base}/api/v1/tasks/tsk-http1/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', confirmCode: 'D4F', actorId: 'stranger' }),
      });
      assert.equal(r403.status, 403);

      const r400 = await fetch(`${base}/api/v1/tasks/tsk-http1/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', confirmCode: '000', actorId: 'owner_1' }),
      });
      assert.equal(r400.status, 400);

      const r200 = await fetch(`${base}/api/v1/tasks/tsk-http1/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', confirmCode: '#d4f', actorId: 'owner_1' }),
      });
      assert.equal(r200.status, 200);
      const j200 = await r200.json();
      assert.equal(j200.ok, true);
      assert.equal(j200.decision, 'approve');
    } finally {
      await srv.stop();
    }
  });

  it('memory-feedback 正确向 memory-core 透传 personaId、shareFactsOverride 与 noPromote', async () => {
    /** @type {Array<{ url: string, body: Record<string, any> }>} */
    const calls = [];
    /** @type {typeof fetch} */
    const mockFetch = async (url, init) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(JSON.stringify({ ok: true, items: [] }), { status: 200 });
    };

    await recallMemoryContext({
      organUrl: 'http://127.0.0.1:3737',
      query: '部署配置',
      personaId: 'coder',
      shareFacts: false,
      fetchFn: mockFetch,
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.personaId, 'coder');
    assert.equal(calls[0].body.shareFactsOverride, false);

    await commitMemoryFeedback({
      organUrl: 'http://127.0.0.1:3737',
      sessionId: 'im:qq:g1:coder:e1',
      personaId: 'coder',
      shareFacts: false,
      sessionTag: 'session:qq:g1',
      suggestions: [{ text: '结论：已完成隔离会话的规则校验并确认通过', score: 0.95, kind: 'work', tags: [] }],
      fetchFn: mockFetch,
    });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.personaId, 'coder');
    assert.equal(calls[1].body.shareFacts, false);
    assert.equal(calls[1].body.noPromote, true);
    assert.equal(calls[1].body.sessionTag, 'session:qq:g1');
  });

  it('HTTP GET /api/v1/im/overview 与 POST /api/v1/im/bindings 聚合与优雅降级', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-im-overview-'));
    dirs.push(dir);
    const handoffStore = createHandoffStore({ root: dir });
    handoffStore.createTask({ taskId: 'tsk-ov1', sessionId: 'im:qq:u1', instruction: '高危删除' });
    handoffStore.requestConfirm('tsk-ov1', { confirmPrompt: '确认删除？', requesterId: 'u1', confirmCode: 'E5F' });

    const router = createStrategyRouter({
      hands: [
        {
          id: 'stub',
          costTier: 'fast',
          capabilities: ['chat'],
          health: async () => ({ ok: true }),
          execute: async () => ({ ok: true, output: 'ok' }),
        },
      ],
    });

    /** @type {typeof fetch} */
    const mockFetch = async (url, init) => {
      const u = String(url);
      if (u.endsWith('/api/v1/im/status')) {
        return new Response(
          JSON.stringify({
            ok: true,
            channels: [{ adapter: 'qq-official', officialLevel: 'official', status: 'online' }],
            bindings: { 'qq:u1': { activeRoleId: 'coder', shareFacts: false, epoch: 2 } },
            whitelist: { owners: { qq: ['u1'], wechat: [] } },
            audit: [{ at: '2026-12-15T16:00:00Z', platform: 'qq', channelId: 'u1', roleId: 'coder', shareFacts: false, action: 'dispatch:ok', summary: 'ok' }],
          }),
          { status: 200 },
        );
      }
      if (u.endsWith('/api/v1/organ/personas')) {
        return new Response(JSON.stringify({ ok: true, items: [{ id: 'default', name: '默认角色', shareFacts: true }, { id: 'coder', name: '代码搭子', shareFacts: true }] }), { status: 200 });
      }
      if (u.endsWith('/api/v1/im/bindings')) {
        const body = JSON.parse(String(init?.body || '{}'));
        return new Response(JSON.stringify({ ok: true, binding: { activeRoleId: body.activeRoleId || 'coder', shareFacts: Boolean(body.shareFacts), epoch: 3 } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };

    const srv = createRouterServer({
      router,
      handoffStore,
      port: 0,
      host: '127.0.0.1',
      imGatewayUrl: 'http://127.0.0.1:3743',
      organUrl: 'http://127.0.0.1:3737',
      fetchFn: mockFetch,
    });
    const addr = await srv.start();
    try {
      const ov = await fetch(`${addr.url}/api/v1/im/overview`).then((r) => r.json());
      assert.equal(ov.ok, true);
      assert.equal(ov.imReachable, true);
      assert.equal(ov.channels.length, 1);
      assert.equal(ov.personas.length, 2);
      assert.equal(ov.pendingConfirms.length, 1);
      assert.equal(ov.pendingConfirms[0].pendingConfirm.confirmCode, 'E5F');

      const bRes = await fetch(`${addr.url}/api/v1/im/bindings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ platform: 'qq', channelId: 'u1', shareFacts: true }),
      }).then((r) => r.json());
      assert.equal(bRes.ok, true);
      assert.equal(bRes.binding.shareFacts, true);
    } finally {
      await srv.stop();
    }
  });

  it('IM 会话派发高危指令自动拦截进入 waiting_confirm，放行后自动恢复执行并收口', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sr-auto-risk-'));
    dirs.push(dir);
    const handoffStore = createHandoffStore({ root: dir });
    let executedCount = 0;
    const router = createStrategyRouter({
      hands: [
        {
          id: 'stub',
          costTier: 'fast',
          capabilities: ['chat'],
          health: async () => ({ ok: true }),
          execute: async () => {
            executedCount += 1;
            return { ok: true, output: '已安全执行删除任务' };
          },
        },
      ],
    });
    const srv = createRouterServer({ router, handoffStore, port: 0, host: '127.0.0.1' });
    const addr = await srv.start();
    try {
      const disp = await fetch(`${addr.url}/api/v1/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          instruction: '请彻底删除整个缓存文件夹',
          sessionId: 'im:qq:owner_1:coder:e1',
          requesterId: 'owner_1',
        }),
      }).then((r) => r.json());

      assert.equal(disp.ok, true);
      assert.equal(disp.awaitingConfirm, true);
      assert.equal(executedCount, 0, '确认前绝不能执行高危 hand');
      const code = disp.pendingConfirm?.confirmCode;
      assert.ok(code && code.length >= 3);
      assert.equal(handoffStore.getTask(disp.taskId)?.status?.state, 'waiting_confirm');

      const conf = await fetch(`${addr.url}/api/v1/tasks/${encodeURIComponent(disp.taskId)}/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decision: 'approve', confirmCode: code, actorId: 'owner_1' }),
      }).then((r) => r.json());
      assert.equal(conf.ok, true);

      // 等待后台恢复执行收口
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(executedCount, 1, '放行后应自动恢复执行一次');
      assert.equal(handoffStore.getTask(disp.taskId)?.status?.state, 'completed');
    } finally {
      await srv.stop();
    }
  });
});
