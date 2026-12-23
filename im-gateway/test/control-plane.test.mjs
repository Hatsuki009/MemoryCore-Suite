import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createControlPlane } from '../src/control-plane.mjs';
import { createImGateway } from '../src/gateway.mjs';

function fixture() {
  const bindingKey = 'qq:dm:agent-a:user-1';
  const bindings = {
    [bindingKey]: {
      activeRoleId: 'default',
      shareFacts: true,
      memoryMode: 'shared',
      memoryProxy: true,
      clientEngine: 'dsh',
      botName: '工作 Bot',
      peerLabel: '主人私聊',
      channelType: 'dm',
      updatedAt: '2026-12-23T00:00:00.000Z',
    },
  };
  const audits = [];
  const sessions = {
    listBindings: () => ({ ...bindings }),
    setMemoryMode: (route, mode) => {
      assert.equal(route.isOwner, true);
      const next = {
        ...bindings[bindingKey],
        memoryMode: mode,
        memoryProxy: mode !== 'bypass',
        shareFacts: mode === 'shared',
      };
      bindings[bindingKey] = next;
      return { ...next };
    },
    recordAudit: (entry) => audits.push(entry),
  };
  const inFlight = new Map();
  const controllers = new Map();
  const recent = new Map();
  const commands = [];
  const resolved = [];
  const provider = {
    source: 'dsh',
    list: () => [{
      approvalId: 'A1B',
      source: 'dsh',
      title: 'DSH 工具调用：shell',
      detail: '执行测试命令',
      status: 'pending',
      createdAt: 100,
      contextId: bindingKey,
    }],
    resolve: (input) => {
      resolved.push(input);
      return { ok: true };
    },
  };
  const controlPlane = createControlPlane({
    sessions,
    approvalProviders: [provider],
    getInFlight: () => inFlight,
    getControllers: () => controllers,
    getRecent: () => recent,
    getDefaultEngine: () => 'dsh',
    runCommand: async (env) => {
      commands.push(env);
      return { handled: true, ok: true };
    },
  });
  return { bindingKey, bindings, audits, inFlight, controllers, recent, commands, resolved, controlPlane };
}

describe('im-gateway 移动控制面', () => {
  it('把绑定、运行态和三档记忆模式归一为稳定会话', async () => {
    const test = fixture();
    const first = await test.controlPlane.listSessions();
    assert.equal(first.items.length, 1);
    const session = first.items[0];
    assert.equal(session.botName, '工作 Bot');
    assert.equal(session.title, '主人私聊');
    assert.equal(session.memoryMode, 'shared');
    assert.equal(session.status, 'approval');

    const changed = await test.controlPlane.setMemoryMode(session.id, { mode: 'isolated', deviceId: 'dev_1' });
    assert.equal(changed.status, 200);
    assert.equal(changed.body.session.memoryMode, 'isolated');
    assert.equal(changed.body.session.shareFacts, false);
    assert.equal(test.audits.at(-1).action, 'remote:memory-mode');
  });

  it('远程指令复用入站执行链，并支持幂等与一键中止', async () => {
    const test = fixture();
    const session = (await test.controlPlane.listSessions()).items[0];
    const first = test.controlPlane.command(session.id, {
      text: '检查当前构建',
      requestId: 'req-1',
      deviceId: 'dev_1',
    }, 'req-1');
    const duplicate = test.controlPlane.command(session.id, {
      text: '检查当前构建',
      requestId: 'req-1',
      deviceId: 'dev_1',
    }, 'req-1');
    assert.equal(first.status, 202);
    assert.equal(first.body.taskId, duplicate.body.taskId);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(test.commands.length, 1);
    assert.equal(test.commands[0].trustedRemote, true);
    assert.equal(test.commands[0].isOwner, true);
    assert.equal(test.commands[0].text, '检查当前构建');

    const controller = new AbortController();
    const taskId = `cmd_${first.body.taskId.slice(4)}`;
    test.inFlight.set(taskId, { id: taskId, bindingKey: test.bindingKey, trace: [] });
    test.controllers.set(taskId, controller);
    const aborted = test.controlPlane.abort(session.id, { deviceId: 'dev_1' });
    assert.equal(aborted.body.aborted, 1);
    assert.equal(controller.signal.aborted, true);
  });

  it('审批接口使用通用字段，且拒绝无效决定', async () => {
    const test = fixture();
    const approvals = await test.controlPlane.listApprovals();
    assert.deepEqual(Object.keys(approvals[0]).filter((key) => [
      'approvalId', 'source', 'title', 'detail', 'status',
    ].includes(key)).sort(), ['approvalId', 'detail', 'source', 'status', 'title']);
    assert.equal(approvals[0].approvalId, 'A1B');
    assert.equal(approvals[0].source, 'dsh');
    assert.equal(approvals[0].status, 'pending');
    assert.ok(approvals[0].sessionId);

    const bad = await test.controlPlane.resolveApproval('A1B', { decision: 'maybe', source: 'dsh' });
    assert.equal(bad.status, 400);
    const allowed = await test.controlPlane.resolveApproval('A1B', {
      decision: 'allow',
      source: 'dsh',
      deviceId: 'dev_1',
    });
    assert.equal(allowed.status, 200);
    assert.equal(allowed.body.status, 'approved');
    assert.equal(test.resolved[0].actorId, 'mobile:dev_1');
    assert.equal(test.resolved[0].decision, 'approve');
  });

  it('3743 回环路由通过真实 HTTP 输出会话、思考流和完成结果', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ig-control-plane-'));
    let releaseTurn;
    let markStarted;
    const turnStarted = new Promise((resolve) => { markStarted = resolve; });
    const fakeDsh = {
      async sendTurn(req) {
        assert.equal(req.approvalSessionKey, 'qq:user-1');
        assert.equal(req.text, '/status');
        await req.onProgress?.('正在分析测试任务');
        markStarted();
        await new Promise((resolve) => { releaseTurn = resolve; });
        return { content: '任务已经完成' };
      },
      listApprovals: () => [],
      resolveApprovalById: () => ({ ok: false, status: 409 }),
    };
    const gateway = createImGateway({
      stateDir,
      backendMode: 'dsh',
      dshEngine: fakeDsh,
      organUrl: 'http://127.0.0.1:1',
      workspaceCwd: stateDir,
      fetchFn: async () => { throw new Error('测试不应访问网络'); },
      logger: { info() {}, warn() {}, error() {} },
    });
    gateway.sessions.setMemoryMode({ platform: 'qq', channelType: 'dm', channelId: 'user-1', isOwner: true }, 'bypass');
    const server = gateway.createControlServer({ host: '127.0.0.1', port: 0 });
    const started = await server.start();
    const base = `http://127.0.0.1:${started.port}`;
    const streamAbort = new AbortController();
    try {
      const sessions = await fetch(`${base}/api/v1/im/control/sessions`).then((res) => res.json());
      assert.equal(sessions.items.length, 1);
      assert.equal(sessions.items[0].memoryMode, 'bypass');
      const sessionId = sessions.items[0].id;

      const streamResponse = await fetch(`${base}/api/v1/im/control/stream`, {
        signal: streamAbort.signal,
      });
      const reader = streamResponse.body.getReader();
      const decoder = new TextDecoder();
      let streamBuffer = '';
      async function nextEvent(type) {
        const deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          const frames = streamBuffer.split('\n\n');
          streamBuffer = frames.pop() || '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
            if (!dataLine) continue;
            const event = JSON.parse(dataLine.slice(6));
            if (event.type === type) return event;
          }
          const chunk = await reader.read();
          if (chunk.done) throw new Error('stream closed');
          streamBuffer += decoder.decode(chunk.value, { stream: true });
        }
        throw new Error(`timeout waiting for ${type}`);
      }
      await nextEvent('snapshot');

      const response = await fetch(`${base}/api/v1/im/control/sessions/${encodeURIComponent(sessionId)}/command`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': 'integration-1' },
        body: JSON.stringify({ text: '/status', requestId: 'integration-1' }),
      });
      assert.equal(response.status, 202);
      const accepted = await response.json();
      assert.equal(accepted.accepted, true);
      await turnStarted;
      const thought = await nextEvent('thought.delta');
      assert.equal(thought.data.text, '正在分析测试任务');
      releaseTurn();
      const complete = await nextEvent('task.completed');
      assert.equal(complete.data.ok, true);

      const refreshed = await fetch(`${base}/api/v1/im/control/sessions`).then((res) => res.json());
      assert.equal(refreshed.items[0].status, 'idle');
      assert.equal(refreshed.items[0].lastMessage.text, '任务已经完成');
    } finally {
      streamAbort.abort();
      releaseTurn?.();
      await server.stop();
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });
});
