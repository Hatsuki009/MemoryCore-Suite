// 受控模拟模型上游：不访问任何真实模型/网络，只记录到达模型侧的消息。
// 模拟回答只从收到消息中按 focus terms 抽取原句，明确标记“非真实推理”。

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

export function startMockModelServer({ port, host = '127.0.0.1' }) {
  const captures = [];
  const caseMap = new Map();
  let seq = 0;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', `http://${host}`);
    const method = (req.method || 'GET').toUpperCase();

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

    if (method === 'POST' && ['/v1/chat/completions', '/chat/completions'].includes(url.pathname)) {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        let body = null;
        try {
          body = JSON.parse(raw || '{}');
        } catch {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ error: 'mock upstream: invalid JSON' }));
          return;
        }
        const headers = safeHeaders(req.headers);
        const caseId = headers['x-replay-case'] || '';
        const route = headers['x-replay-route'] || 'unknown';
        const group = headers['x-replay-group'] || 'unknown';
        const caseDef = caseMap.get(caseId) || null;
        const answer = buildSimulatedAnswer(caseDef, body.messages);
        seq += 1;
        captures.push({
          seq,
          at: new Date().toISOString(),
          method,
          path: url.pathname,
          caseId,
          route,
          group,
          model: body.model ?? null,
          stream: body.stream === true,
          headers,
          messages: body.messages ?? [],
          answer,
        });

        if (body.stream === true) {
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache',
            'x-replay-mock': 'non-real-inference',
          });
          const chunk = {
            id: `chatcmpl-mock-${seq}`,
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
          return;
        }

        const payload = {
          id: `chatcmpl-mock-${seq}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: body.model || 'mock-replay-model',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: answer },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        };
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'x-replay-mock': 'non-real-inference',
        });
        res.end(JSON.stringify(payload));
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
