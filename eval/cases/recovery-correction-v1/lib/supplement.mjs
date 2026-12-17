import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

const model = 'mock-replay-model';
const user = content => ({ role: 'user', content });

async function measureStream(response, start, caseId) {
  const decoder = new TextDecoder();
  let buffer = '';
  let firstMs = null;
  let tailMs = null;
  let errors = 0;
  const events = [];
  try {
    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        const elapsed = performance.now() - start;
        if (data === '[DONE]') {
          tailMs = elapsed;
          events.push('done');
          continue;
        }
        const event = JSON.parse(data);
        if (event.error) errors++;
        const choice = event.choices?.[0];
        const content = choice?.delta?.content || '';
        if (content.includes('STREAM_FIRST_' + caseId)) {
          firstMs = elapsed;
          events.push('first');
        }
        if (content.includes('STREAM_FINAL_' + caseId)) events.push('final');
        if (choice?.finish_reason === 'stop') events.push('stop');
      }
    }
  } catch {
    errors++;
  }
  const endMs = performance.now() - start;
  const disconnects = Number(tailMs === null);
  return {
    firstMs, tailMs, endMs, errors, disconnects, events,
    pass: response.ok && response.headers.get('content-type')?.includes('text/event-stream')
      && errors === 0 && events.join(',') === 'first,final,stop,done' && tailMs - firstMs >= 100,
  };
}

export async function runSupplement(target, mock, restart, results) {
  const { group, studioUrl, proxyUrl } = target;
  const session = 'replay04-' + group;
  const personaId = 'pilot-' + group;
  const marker = 'REPLAY04_PERSONA_' + group;
  const topic = '蓝松石航标' + group;
  const fact = topic + '的校验码为 REPLAY04_FACT_' + group;
  async function post(url, body, name) {
    const before = mock.captures.length;
    const caseId = session + '-' + name;
    const raw = JSON.stringify(body);
    const start = performance.now();
    const response = await fetch(url, {
      method: 'POST', body: raw, redirect: 'error', signal: AbortSignal.timeout(12000),
      headers: {
        'content-type': 'application/json', 'x-memorycore-session': session, connection: 'close',
        'x-replay-case': caseId, 'x-replay-group': group, 'x-replay-route': 'core',
        'x-replay-plan': name,
      },
    });
    const data = body.stream ? await measureStream(response, start, caseId) : await response.json();
    const captures = mock.captures.slice(before);
    const capture = captures.find(item => item.caseId === caseId && item.group === group);
    const info = {
      status: response.status, seq: capture?.seq, calls: captures.length,
      persona: response.headers.get('x-memorycore-persona'),
      injected: response.headers.get('x-memorycore-injected'),
    };
    return { info, data, capture, raw, headers: response.headers,
      forwarded: response.ok && captures.length === 1 && Boolean(capture) };
  }
  const chat = (name, messages, options = {}) =>
    post(proxyUrl + '/v1/chat/completions', { model, messages, ...options }, name);
  const input = 'REPLAY04_RESPONSE_' + group;
  const response = await post(proxyUrl + '/v1/responses', { model, input, stream: false }, 'responses');
  const digest = createHash('sha256').update(response.raw).digest('hex');
  results.responses = { ...response.info, digest,
    pass: response.forwarded && response.capture.rawBodySha256 === digest
      && response.data.output?.[0]?.content?.[0]?.text?.includes(input) === true };

  const saved = await post(studioUrl + '/api/personas',
    { id: personaId, name: personaId, pinnedText: '- ' + marker }, 'save');
  const local = await chat('persona', [user('/persona ' + personaId)]);
  const tokens = local.data.usage?.total_tokens;
  results.local = { ...local.info, tokens, saved: saved.data.ok,
    pass: saved.data.ok === true && local.info.status === 200 && local.info.calls === 0
      && local.headers.get('x-memorycore-command') === 'persona'
      && local.info.persona === personaId && tokens === 0 };

  const written = await post(studioUrl + '/api/v1/organ/remember',
    { personaId, kind: 'work', text: fact, noPromote: true }, 'write');
  const id = written.data.id;
  results.write = { ...written.info, id, error: written.data.error, pass: Boolean(written.data.ok && id) };
  const question = user(topic + '的校验码是什么？');
  const stream = await chat('stream', [question], { stream: true });
  results.sse = { ...stream.info, ...stream.data, retries: Math.max(0, stream.info.calls - 1),
    pass: stream.forwarded && stream.data.pass };
  const context = stream.capture?.messages.filter(m => m.role === 'system').map(m => m.content).join('\n') || '';
  results.chat = { ...stream.info, marker, fact, personaFound: context.includes(marker),
    factFound: context.includes(fact), pass: stream.forwarded && stream.info.persona === personaId
      && stream.info.injected === '1' && context.includes(marker) && context.includes(fact) };

  const tool = { name: 'lookup_beacon', arguments: '{}' };
  const call = { id: 'call_' + group, type: 'function', function: tool };
  const pair = [
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', tool_call_id: call.id, content: 'REPLAY04_RESULT' },
  ];
  const tools = [{ type: 'function', function: { name: tool.name, parameters: { type: 'object' } } }];
  const requested = await chat('tool-request', [question], { tools });
  const choice = requested.data.choices?.[0];
  const paired = await chat('pair', [question, choice?.message, pair[1]], { tools });
  const messages = paired.capture?.messages || [];
  results.tools = { ...paired.info, request: requested.info, callId: call.id,
    pass: requested.forwarded && choice?.finish_reason === 'tool_calls'
      && isDeepStrictEqual(choice.message, pair[0]) && isDeepStrictEqual(requested.capture.tools, tools)
      && paired.forwarded && isDeepStrictEqual(messages.slice(-2), pair)
      && messages.filter(m => m.role === 'tool' || m.tool_calls).length === 2
      && isDeepStrictEqual(paired.capture.tools, tools) };

  const pids = await restart();
  const read = await post(studioUrl + '/api/v1/organ/recall', { query: topic, personaId }, 'read');
  const hits = read.data.items?.filter(item => item.id === id && item.text === fact) || [];
  results.restart = { ...pids, ...read.info, hits,
    pass: results.write.pass && pids.before !== pids.after && read.data.ok === true && hits.length === 1 };
  results.pass = Object.values(results).every(item => item.pass === true);
}
