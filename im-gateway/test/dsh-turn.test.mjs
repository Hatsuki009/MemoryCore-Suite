import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as flush } from 'node:timers/promises';
import { createDshEngine } from '../src/backends/dsh-engine.mjs';
import { createQqOneBotAdapter } from '../src/adapters/qq-onebot.mjs';

function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'gateway-turn-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const sockets = [];
  const prompts = [];
  const notices = [];
  class Socket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
      queueMicrotask(() => this.dispatchEvent(new Event('open')));
    }
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame.endpoint === 'session/follow') this.streamId = frame.streamId;
    }
    emit(value) {
      const data = JSON.stringify({ type: 'item', streamId: this.streamId, value });
      this.dispatchEvent(new MessageEvent('message', { data }));
    }
    event(type, data = {}) {
      this.emit({ type: 'event', event: { type, data: { turn: 1, ...data } } });
    }
  }
  const engine = createDshEngine({
    stateDir, dshHome: stateDir, WebSocketCtor: Socket,
    fetchFn: async (url, init) => {
      if (url.endsWith('/session/prompt')) prompts.push(JSON.parse(init.body).payload.args.request.content[0].text);
      return Response.json({ result: { ok: true, value: { sessionId: 'mock-session' } } });
    },
  });
  const send = text => engine.sendTurn({
    imSessionId: 'mock', platform: 'qq', channelId: 'dm', senderId: 'owner',
    roleId: 'default', isOwner: true, channelType: 'dm', text,
    onProgress: message => notices.push(message),
  });
  return { sockets, send, prompts, notices };
}

test('long tasks keep their reply and concurrent prompts wait for separate turns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { sockets, send, prompts, notices } = fixture(t);
  const first = send('first');
  const second = send('second');
  await flush();
  assert.equal(sockets.length, 1);
  assert.deepEqual(prompts, []);
  const ws = sockets[0];
  ws.emit({ type: 'snapshot' });
  ws.emit({ type: 'snapshot' });
  await flush();
  assert.deepEqual(prompts, ['first']);
  ws.event('turn/start');
  ws.event('turn/end', { turn: 0 });
  ws.event('assistant/message', { text: 'one' });
  t.mock.timers.tick(53 * 60_000);
  await flush();
  assert.equal(notices.length, 2);
  ws.event('assistant/message', { text: 'two' });
  ws.event('turn/end', { reason: { kind: 'completed' } });
  assert.equal((await first).content, 'one\ntwo');
  await flush();
  sockets[1].emit({ type: 'snapshot' });
  await flush();
  assert.deepEqual(prompts, ['first', 'second']);
  sockets[1].event('turn/start');
  sockets[1].event('turn/end', { reason: { kind: 'aborted' } });
  await assert.rejects(second, /已中止/);
});

test('closed follow connection fails promptly without submitting a prompt', async t => {
  const { send, sockets, prompts } = fixture(t);
  const pending = send('test');
  await flush();
  sockets[0].dispatchEvent(new Event('close'));
  await assert.rejects(pending, /提前关闭/);
  assert.equal(prompts.length, 0);
});

test('OneBot reports failed delivery even on HTTP 200', async () => {
  const adapter = createQqOneBotAdapter({
    acknowledgeRisk: true, onEnvelope() {},
    fetchFn: async (_, init) => {
      assert.ok(init.signal);
      return Response.json({ status: 'failed', retcode: 100 });
    },
  });
  await assert.rejects(adapter.sendReply({ userOpenId: '1' }, 'test'), /返回码 100/);
});
