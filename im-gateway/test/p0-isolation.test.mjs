import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createImGateway } from '../src/gateway.mjs';
import { createIngressEnvelope } from '../src/envelope.mjs';

test('same peer on two bots, persona retry, and stale reply suppression', async t => {
  const stateDir = mkdtempSync(join(tmpdir(), 'im-p0-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const chats = [];
  const replies = [];
  const scopes = [];
  const roles = [{ id: 'maomao', name: '猫猫总工', pinnedText: 'only-cat', shareFacts: false }];
  const envelope = (adapterId, text) => ({
    ...createIngressEnvelope({ platform: 'qq', adapter: 'qq-official', officialLevel: 'official',
      channelType: 'dm', channelId: 'peer', senderId: 'peer', text }),
    adapterId,
  });
  const gateway = createImGateway({ stateDir, backendMode: 'openai-compat', owners: { qq: ['peer'] },
    fetchFn: async (url, options) => {
      if (url.endsWith('/personas')) return Response.json({ items: roles, personas: roles });
      const body = JSON.parse(options.body);
      if (url.endsWith('/recall')) {
        scopes.push(body);
        return Response.json({ items: [] });
      }
      assert.ok(url.endsWith('/chat/completions'));
      chats.push({ headers: options.headers, body });
      if (chats.length === 1) return Response.json({ error: { message: 'offline' } }, { status: 503 });
      if (chats.length === 5) gateway.sessions.switchRole(envelope('bot-a', 'test'), 'default');
      return Response.json({ choices: [{ message: { content: 'reply-' + chats.length } }] });
    },
  });
  const send = (bot, text) => gateway.handleEnvelope(envelope(bot, text), async (_, reply) => replies.push(reply));
  await send('bot-a', '/persona maomao');
  for (const bot of ['bot-a', 'bot-a', 'bot-a', 'bot-b', 'bot-a']) await send(bot, '你好');
  assert.equal(chats.length, 5);
  assert.deepEqual(chats.map(c => c.headers['x-webchat-force-system']), ['1', '1', undefined, undefined, undefined]);
  assert.equal(chats[0].headers['x-memorycore-persona'], 'maomao');
  assert.match(chats[0].body.messages[0].content, /only-cat/);
  assert.equal(chats[3].headers['x-memorycore-persona'], 'default');
  assert.notEqual(chats[0].headers['x-session-id'], chats[3].headers['x-session-id']);
  assert.ok(scopes[0].sessionTag && scopes[0].sessionTag !== scopes[3].sessionTag);
  assert.equal(scopes[0].shareFactsOverride, false);
  assert.ok(replies.includes('reply-2'));
  assert.ok(!replies.includes('reply-5'));
});
