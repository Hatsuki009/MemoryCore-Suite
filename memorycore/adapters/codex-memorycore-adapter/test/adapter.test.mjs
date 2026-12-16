import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLastUserText, parsePersonaCommand } from '../server.mjs';

test('extractLastUserText uses the last user message in Responses input', () => {
  const input = [
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'developer' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'older' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'reply' }] },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '/persona 1' }] },
  ];
  assert.equal(extractLastUserText(input), '/persona 1');
});

test('parsePersonaCommand accepts list, reset, set, and ignores chat text', () => {
  assert.equal(parsePersonaCommand('/persona')?.action, 'list');
  assert.equal(parsePersonaCommand('/persona list')?.action, 'list');
  assert.equal(parsePersonaCommand('/persona ?')?.action, 'list');
  assert.equal(parsePersonaCommand('/persona reset')?.action, 'reset');
  assert.deepEqual(parsePersonaCommand('/persona 1'), { action: 'set', personaId: '1', text: '/persona 1' });
  assert.equal(parsePersonaCommand('please list personas'), null);
});
