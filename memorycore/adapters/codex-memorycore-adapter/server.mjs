import http from 'node:http';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';

const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 3741;
const DEFAULT_MAGPIE_URL = 'http://127.0.0.1:3425';
const DEFAULT_MEMORYCORE_URL = 'http://127.0.0.1:3739';
const DEFAULT_MEMORYCORE_SESSION = 'proxy-default';
const MAX_BODY_BYTES = 64 * 1024 * 1024;

const HOP_BY_HOP = new Set([
  'host',
  'content-length',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const STRIP_RESPONSE_HEADERS = new Set([
  'content-encoding',
  'content-length',
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function trimSlash(value) {
  return String(value ?? '').trim().replace(/\/+$/, '');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

export function extractLastUserText(input) {
  if (typeof input === 'string') return input.trim();
  if (!Array.isArray(input)) return '';
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (!item || item.type !== 'message' || item.role !== 'user') continue;
    return contentToText(item.content).trim();
  }
  return '';
}

export function parsePersonaCommand(text) {
  const value = String(text ?? '').trim();
  if (!value) return null;
  if (/^\/persona(?:\s+(?:list|\?))?$/i.test(value)) return { action: 'list', text: value };
  if (/^\/persona\s+reset$/i.test(value)) return { action: 'reset', text: value };
  const match = value.match(/^\/persona\s+(\S+)$/i);
  if (match) return { action: 'set', personaId: match[1], text: value };
  return null;
}

function responseBase(id, model, createdAt, status, output = []) {
  return {
    created_at: createdAt,
    id,
    model,
    object: 'response',
    output,
    parallel_tool_calls: true,
    status,
    tool_choice: 'auto',
    tools: [],
  };
}

function outputItem(id, text, status = 'completed') {
  const content = status === 'completed'
    ? [{ annotations: [], logprobs: [], text, type: 'output_text' }]
    : [];
  return {
    id,
    type: 'message',
    status,
    role: 'assistant',
    ...(status === 'completed' ? { phase: 'final_answer' } : {}),
    content,
  };
}

function sendPersonaResponse(res, body, text) {
  const model = typeof body.model === 'string' && body.model.trim() ? body.model : 'dsh';
  const createdAt = Math.floor(Date.now() / 1000);
  const responseId = `resp_memorycore_${Date.now()}`;
  const messageId = `msg_memorycore_${Date.now()}`;

  if (body.stream !== true) {
    const item = outputItem(messageId, text);
    sendJson(res, 200, {
      ...responseBase(responseId, model, createdAt, 'completed', [item]),
      error: null,
      incomplete_details: null,
      usage: {
        input_tokens: 0,
        input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 0,
      },
    });
    return;
  }

  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });

  let seq = 0;
  const event = (type, data) => {
    res.write(`event: ${type}\n`);
    res.write(`data: ${JSON.stringify({ ...data, sequence_number: seq, type })}\n\n`);
    seq += 1;
  };

  event('response.created', {
    response: responseBase(responseId, model, createdAt, 'in_progress'),
  });
  event('response.in_progress', {
    response: responseBase(responseId, model, createdAt, 'in_progress'),
  });
  event('response.output_item.added', {
    item: outputItem(messageId, '', 'in_progress'),
    output_index: 0,
  });
  event('response.content_part.added', {
    content_index: 0,
    item_id: messageId,
    output_index: 0,
    part: { annotations: [], logprobs: [], text: '', type: 'output_text' },
  });
  event('response.output_text.delta', {
    content_index: 0,
    delta: text,
    item_id: messageId,
    logprobs: [],
    output_index: 0,
  });
  event('response.output_text.done', {
    content_index: 0,
    item_id: messageId,
    logprobs: [],
    output_index: 0,
    text,
  });
  event('response.content_part.done', {
    content_index: 0,
    item_id: messageId,
    output_index: 0,
    part: { annotations: [], logprobs: [], text, type: 'output_text' },
  });
  event('response.output_item.done', {
    item: outputItem(messageId, text),
    output_index: 0,
  });
  event('response.completed', {
    response: {
      ...responseBase(responseId, model, createdAt, 'completed', [outputItem(messageId, text)]),
      incomplete_details: null,
      usage: {
        input_tokens: 0,
        input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 0,
      },
    },
  });
  res.end();
}

function requestHeaders(headers) {
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'accept-encoding') continue;
    if (value !== undefined) out[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return out;
}

function responseHeaders(headers) {
  const out = {};
  for (const [key, value] of headers.entries()) {
    if (!STRIP_RESPONSE_HEADERS.has(key.toLowerCase())) out[key] = value;
  }
  return out;
}

async function handlePersonaCommand(ctx, body, command) {
  const { res, memorycoreUrl, memorycoreSession } = ctx;
  let upstream;
  try {
    upstream = await fetch(`${memorycoreUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-memorycore-session': memorycoreSession,
      },
      body: JSON.stringify({
        model: 'dsh',
        stream: false,
        messages: [{ role: 'user', content: command.text }],
      }),
    });
  } catch (error) {
    sendJson(res, 502, { error: { message: `memorycore unavailable: ${error.message}`, type: 'adapter_error' } });
    return;
  }

  const raw = await upstream.text();
  if (!upstream.ok) {
    sendJson(res, upstream.status, {
      error: { message: raw || `memorycore returned HTTP ${upstream.status}`, type: 'memorycore_error' },
    });
    return;
  }

  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    sendPersonaResponse(res, body, raw);
    return;
  }
  const text = json?.choices?.[0]?.message?.content;
  if (typeof text !== 'string') {
    sendJson(res, 502, { error: { message: 'memorycore returned an unexpected response shape', type: 'adapter_error' } });
    return;
  }
  sendPersonaResponse(res, body, text);
}

export async function handleResponsesCommand(ctx, rawBody) {
  let body;
  try {
    body = JSON.parse(rawBody);
  } catch {
    sendJson(ctx.res, 400, { error: { message: 'invalid JSON body', type: 'invalid_request_error' } });
    return true;
  }
  const command = parsePersonaCommand(extractLastUserText(body?.input));
  if (!command) return false;
  await handlePersonaCommand(ctx, body, command);
  return true;
}

async function proxyToMagpie(req, res, rawBody, magpieUrl) {
  let upstream;
  try {
    upstream = await fetch(`${magpieUrl}${req.url}`, {
      method: req.method,
      headers: requestHeaders(req.headers),
      body: ['GET', 'HEAD'].includes(req.method) ? undefined : rawBody,
    });
  } catch (error) {
    sendJson(res, 502, { error: { message: `magpie unavailable: ${error.message}`, type: 'adapter_error' } });
    return;
  }

  res.writeHead(upstream.status, responseHeaders(upstream.headers));
  if (!upstream.body) {
    res.end();
    return;
  }
  Readable.fromWeb(upstream.body).pipe(res);
}

export function createAdapterServer(options = {}) {
  const magpieUrl = trimSlash(options.magpieUrl || process.env.ADAPTER_MAGPIE_URL || DEFAULT_MAGPIE_URL);
  const memorycoreUrl = trimSlash(options.memorycoreUrl || process.env.ADAPTER_MEMORYCORE_URL || DEFAULT_MEMORYCORE_URL);
  const memorycoreSession = String(options.memorycoreSession || process.env.ADAPTER_MEMORYCORE_SESSION || DEFAULT_MEMORYCORE_SESSION);

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || `${DEFAULT_HOST}:${DEFAULT_PORT}`}`);
      if (url.pathname === '/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, magpieUrl, memorycoreUrl, memorycoreSession });
        return;
      }
      if (!url.pathname.startsWith('/v1/')) {
        sendJson(res, 404, { error: { message: `unknown route: ${req.method} ${url.pathname}`, type: 'adapter_error' } });
        return;
      }

      const rawBody = req.method === 'POST' ? await readBody(req) : '';
      const isResponses = url.pathname === '/v1/responses' && req.method === 'POST';
      if (isResponses && await handleResponsesCommand({ res, memorycoreUrl, memorycoreSession }, rawBody)) return;

      await proxyToMagpie(req, res, rawBody, magpieUrl);
    } catch (error) {
      if (error?.code === 'BODY_TOO_LARGE') {
        sendJson(res, 413, { error: { message: 'request body too large', type: 'invalid_request_error' } });
        return;
      }
      sendJson(res, 500, { error: { message: error?.message || String(error), type: 'adapter_error' } });
    }
  });
}

export function startAdapter(options = {}) {
  const host = options.host || process.env.ADAPTER_HOST || DEFAULT_HOST;
  const port = Number(options.port || process.env.ADAPTER_PORT || DEFAULT_PORT);
  const server = createAdapterServer(options);
  server.listen(port, host, () => {
    console.log(`[codex-memorycore-adapter] http://${host}:${port}`);
  });
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startAdapter();
}
