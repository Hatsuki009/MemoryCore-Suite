// 受控模拟模型上游：不访问任何真实模型/网络，只记录到达模型侧的消息。
// 模拟回答只从收到消息中按 focus terms 抽取原句，明确标记“非真实推理”。

import { createHash } from 'node:crypto';
import http from 'node:http';

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        if (part && typeof part.content === 'string') return part.content;
        return '';
      })
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function safeHeaders(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    const key = k.toLowerCase();
    if (/auth|cookie|token|secret|key|password/.test(key)) continue;
    out[key] = Array.isArray(v) ? v.join(', ') : String(v ?? '');
  }
  return out;
}

function buildSimulatedAnswer(caseDef, messages) {
  const focus = Array.isArray(caseDef?.mock_answer_focus_terms) ? caseDef.mock_answer_focus_terms : [];
  const allLines = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    const text = contentToText(msg?.content);
    for (const line of text.split(/\r?\n/)) {
      const clean = line.trim();
      if (clean) allLines.push(clean);
    }
  }
  const selected = [];
  const seen = new Set();
  for (const line of allLines) {
    if (!focus.some((term) => term && line.includes(term))) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    selected.push(line);
    if (selected.length >= 30) break;
  }
  const body = selected.length
    ? selected.join('\n')
    : '（注入上下文中没有命中 focus terms 的行）';
  return `[模拟回答·非真实推理]\n${body}`;
}

function inputToText(input) {
  if (typeof input === 'string') return input;
  if (!Array.isArray(input)) return '';
  return input.map((item) => {
    if (typeof item === 'string') return item;
    if (item?.type === 'message') return contentToText(item.content);
    if (typeof item?.arguments === 'string') return item.arguments;
    if (typeof item?.output === 'string') return item.output;
    if (typeof item?.text === 'string') return item.text;
    return '';
  }).filter(Boolean).join('\n');
}

function buildResponsesAnswer(body) {
  const text = inputToText(body?.input);
  const marker = text.split(/\r?\n/).map((line) => line.trim()).find((line) => line.includes('REPLAY04'))
    || text.split(/\r?\n/).map((line) => line.trim()).find(Boolean)
    || 'Responses 透传合成回显';
  return `[模拟回答·非真实推理]\n${marker}`;
}

export function startMockModelServer({ port, host = '127.0.0.1' }) {
  const captures = [];
  const caseMap = new Map();
  let seq = 0;

  const nextCapture = (req, url, method, raw, body, startedAtMs) => {
    const headers = safeHeaders(req.headers);
    const plan = String(headers['x-replay-plan'] || 'default');
    seq += 1;
    const capture = {
      seq,
      at: new Date().toISOString(),
      startedAtMs,
      method,
      path: url.pathname,
      caseId: headers['x-replay-case'] || '',
      route: headers['x-replay-route'] || 'unknown',
      group: headers['x-replay-group'] || 'unknown',
      plan,
      model: body?.model ?? null,
      stream: body?.stream === true,
      headers,
      messages: Array.isArray(body?.messages) ? body.messages : [],
      tools: Array.isArray(body?.tools) ? body.tools : null,
      toolChoice: body?.tool_choice ?? null,
      input: body?.input ?? null,
      metadata: body?.metadata ?? null,
      rawBodySha256: createHash('sha256').update(raw).digest('hex'),
      rawBodyLength: Buffer.byteLength(raw),
      answer: '',
      responseMode: 'pending',
      status: null,
      firstByteSentAtMs: null,
      lastByteSentAtMs: null,
      finishReason: null,
    };
    captures.push(capture);
    return capture;
  };

  const finishCapture = (capture, status, mode) => {
    const now = Date.now();
    if (capture.firstByteSentAtMs === null) capture.firstByteSentAtMs = now;
    capture.lastByteSentAtMs = now;
    capture.status = status;
    capture.responseMode = mode;
  };

  const sendJson = (res, status, payload, extraHeaders = {}) => {
    const text = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'x-replay-mock': 'non-real-inference',
      ...extraHeaders,
    });
    res.end(text);
  };

  const sendChatStream = (res, capture, body, answer) => {
    const plan = capture.plan;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'x-replay-mock': 'non-real-inference',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    capture.status = 200;
    capture.responseMode = plan;

    const chunk = (id, choices) => ({
      id: `chatcmpl-mock-${id}`,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: body.model || 'mock-replay-model',
      choices,
    });
    const firstDelay = Math.max(0, Number(capture.headers['x-replay-first-delay-ms'] || 55));
    const tailDelay = Math.max(60, Number(capture.headers['x-replay-tail-delay-ms'] || 240));
    const firstChunk = chunk(capture.seq, [{
      index: 0,
      delta: {
        role: 'assistant',
        content: plan === 'sse-mid-error'
          ? `[模拟回答·非真实推理]\nSTREAM_FIRST_${capture.caseId}\n${answer}`
          : `[模拟回答·非真实推理]\nSTREAM_FIRST_${capture.caseId}\n${answer}`,
      },
      finish_reason: null,
    }]);

    setTimeout(() => {
      if (res.destroyed || res.writableEnded) return;
      res.write(`data: ${JSON.stringify(firstChunk)}\n\n`);
      capture.firstByteSentAtMs = Date.now();
      if (plan === 'sse-mid-error') {
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          capture.finishReason = 'synthetic-midstream-destroy';
          capture.lastByteSentAtMs = Date.now();
          res.destroy();
        }, Math.max(40, Number(capture.headers['x-replay-error-delay-ms'] || 80)));
        return;
      }
      setTimeout(() => {
        if (res.destroyed || res.writableEnded) return;
        res.write(`data: ${JSON.stringify(chunk(capture.seq, [{
          index: 0,
          delta: { content: `\nSTREAM_FINAL_${capture.caseId}` },
          finish_reason: null,
        }]))}\n\n`);
        res.write(`data: ${JSON.stringify(chunk(capture.seq, [{
          index: 0,
          delta: {},
          finish_reason: 'stop',
        }]))}\n\n`);
        res.end('data: [DONE]\n\n');
        capture.lastByteSentAtMs = Date.now();
        capture.finishReason = 'stop';
      }, tailDelay);
    }, firstDelay);
  };

  const sendResponsesStream = (res, capture, body, answer) => {
    const plan = capture.plan;
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'x-replay-mock': 'non-real-inference',
    });
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    capture.status = 200;
    capture.responseMode = plan === 'default' ? 'responses-sse-default' : plan;
    const responseId = `resp_mock_${capture.seq}`;
    const messageId = `msg_mock_${capture.seq}`;
    const createdAt = Math.floor(Date.now() / 1000);
    const base = {
      created_at: createdAt,
      id: responseId,
      model: body.model || 'mock-replay-model',
      object: 'response',
      output: [],
      parallel_tool_calls: true,
      status: 'in_progress',
      tool_choice: body.tool_choice ?? 'auto',
      tools: body.tools ?? [],
    };
    const writeEvent = (type, data) => {
      res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    };
    const emit = () => {
      if (res.destroyed || res.writableEnded) return;
      writeEvent('response.created', { response: base });
      writeEvent('response.output_text.delta', {
        delta: answer,
        content_index: 0,
        item_id: messageId,
        output_index: 0,
      });
      capture.firstByteSentAtMs = Date.now();
      if (plan === 'sse-mid-error') {
        setTimeout(() => {
          if (res.destroyed || res.writableEnded) return;
          capture.finishReason = 'synthetic-midstream-destroy';
          capture.lastByteSentAtMs = Date.now();
          res.destroy();
        }, Math.max(40, Number(capture.headers['x-replay-error-delay-ms'] || 80)));
        return;
      }
      const tail = () => {
        if (res.destroyed || res.writableEnded) return;
        writeEvent('response.output_text.done', {
          text: answer,
          content_index: 0,
          item_id: messageId,
          output_index: 0,
        });
        writeEvent('response.completed', {
          response: {
            ...base,
            status: 'completed',
            output: [{
              id: messageId,
              type: 'message',
              status: 'completed',
              role: 'assistant',
              content: [{ annotations: [], logprobs: [], text: answer, type: 'output_text' }],
            }],
            usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
          },
        });
        res.end();
        capture.lastByteSentAtMs = Date.now();
        capture.finishReason = 'stop';
      };
      if (plan === 'sse-ok') {
        setTimeout(tail, Math.max(60, Number(capture.headers['x-replay-tail-delay-ms'] || 240)));
      } else {
        tail();
      }
    };
    if (plan === 'sse-ok') {
      setTimeout(emit, Math.max(0, Number(capture.headers['x-replay-first-delay-ms'] || 55)));
    } else {
      emit();
    }
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${host}`);
    const method = (req.method || 'GET').toUpperCase();
    const startedAtMs = Date.now();

    if (method === 'GET' && url.pathname === '/health') {
      const body = JSON.stringify({
        ok: true,
        service: 'replay-mock-model',
        port: server.address()?.port ?? port,
        pid: process.pid,
        captures: captures.length,
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    if (method === 'GET' && url.pathname === '/v1/models') {
      const body = JSON.stringify({
        object: 'list',
        data: [{ id: 'mock-replay-model', object: 'model', owned_by: 'replay-mock' }],
      });
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    const isChat = method === 'POST' && ['/v1/chat/completions', '/chat/completions'].includes(url.pathname);
    const isResponses = method === 'POST' && ['/v1/responses', '/responses'].includes(url.pathname);
    if (isChat || isResponses) {
      const rawChunks = [];
      req.on('data', (chunk) => { rawChunks.push(Buffer.from(chunk)); });
      req.on('end', () => {
        const raw = Buffer.concat(rawChunks).toString('utf8');
        let body = null;
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'mock upstream: invalid JSON' }));
          return;
        }
        const capture = nextCapture(req, url, method, raw, body, startedAtMs);
        const caseDef = caseMap.get(capture.caseId) || null;
        const answer = isChat
          ? buildSimulatedAnswer(caseDef, body.messages)
          : buildResponsesAnswer(body);
        capture.answer = answer;

        if (capture.plan === 'chat-error-503') {
          capture.responseMode = 'http-503';
          capture.status = 503;
          capture.firstByteSentAtMs = Date.now();
          capture.lastByteSentAtMs = capture.firstByteSentAtMs;
          capture.finishReason = 'synthetic-error';
          sendJson(res, 503, {
            ok: false,
            error: {
              type: 'synthetic_upstream_error',
              code: 'REPLAY_SYNTHETIC_503',
              message: '合成上游故障：04 补测使用，不代表真实服务',
            },
          });
          return;
        }

        if (isChat) {
          if (body.stream === true && capture.plan !== 'default') {
            sendChatStream(res, capture, body, answer);
            return;
          }
          if (body.stream === true) {
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              'x-replay-mock': 'non-real-inference',
            });
            const chunk = {
              id: `chatcmpl-mock-${capture.seq}`,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: body.model || 'mock-replay-model',
              choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: null }],
            };
            res.write(`data: ${JSON.stringify(chunk)}\n\n`);
            res.write(`data: ${JSON.stringify({
              ...chunk,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`);
            res.end('data: [DONE]\n\n');
            finishCapture(capture, 200, 'chat-sse-default');
            capture.finishReason = 'stop';
            return;
          }

          const issueTool = capture.plan === 'tool-request';
          const message = issueTool ? {
            role: 'assistant', content: null,
            tool_calls: [{
              id: 'call_' + capture.group, type: 'function',
              function: { name: 'lookup_beacon', arguments: '{}' },
            }],
          } : { role: 'assistant', content: answer };
          const payload = {
            id: `chatcmpl-mock-${capture.seq}`,
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: body.model || 'mock-replay-model',
            choices: [{
              index: 0,
              message,
              finish_reason: issueTool ? 'tool_calls' : 'stop',
            }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          };
          sendJson(res, 200, payload);
          finishCapture(capture, 200, 'chat-json');
          capture.finishReason = payload.choices[0].finish_reason;
          if (issueTool) capture.toolCalls = message.tool_calls;
          return;
        }

        const responsesPayload = {
          created_at: Math.floor(Date.now() / 1000),
          id: `resp_mock_${capture.seq}`,
          model: body.model || 'mock-replay-model',
          object: 'response',
          output: [{
            id: `msg_mock_${capture.seq}`,
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ annotations: [], logprobs: [], text: answer, type: 'output_text' }],
          }],
          parallel_tool_calls: true,
          status: 'completed',
          tool_choice: body.tool_choice ?? 'auto',
          tools: body.tools ?? [],
          usage: {
            input_tokens: 0,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens: 0,
            output_tokens_details: { reasoning_tokens: 0 },
            total_tokens: 0,
          },
        };
        if (body.stream === true) {
          sendResponsesStream(res, capture, body, answer);
          return;
        }
        sendJson(res, 200, responsesPayload);
        finishCapture(capture, 200, 'responses-json');
        capture.finishReason = 'stop';
      });
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: `mock upstream 未实现：${method} ${url.pathname}` }));
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen({ host, port, exclusive: true }, () => {
      const actual = server.address();
      resolvePromise({
        port: actual.port,
        host,
        url: `http://${host}:${actual.port}`,
        captures,
        setCases(cases) {
          caseMap.clear();
          for (const c of cases || []) caseMap.set(c.id, c);
        },
        close() {
          return new Promise((done) => {
            server.close(() => done());
            setTimeout(() => {
              try { server.closeAllConnections?.(); } catch { /* ignore */ }
            }, 500).unref();
          });
        },
      });
    });
  });
}
