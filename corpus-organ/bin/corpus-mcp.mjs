#!/usr/bin/env node
// @ts-check
// corpus-organ / bin/corpus-mcp.mjs —— 标准 stdio JSON-RPC MCP Server
//
// 暴露 corpus_ingest / corpus_set_mode / corpus_search 三个工具。
// 传输层：逐行 JSON（NDJSON），日志只允许写 stderr，绝不污染 stdout 协议流。

import path from 'node:path';
import readline from 'node:readline';
import { createCorpus } from '../src/corpus.mjs';

const SERVER_INFO = { name: 'corpus-organ-mcp', version: '0.1.0' };
const DEFAULT_PROTOCOL = '2024-11-05';

const TOOLS = [
  {
    name: 'corpus_ingest',
    description: '增量入库单个 .md/.txt 文件或目录，按内容哈希跳过未变更文件并刷新变更文档切块。',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '待入库文件或目录路径。' },
        scope: { type: 'string', description: '资料作用域标签，例如 paper-edu-geo。' },
        mode: { type: 'string', enum: ['exclude', 'summary', 'full'], description: '上下文参与粒度，默认 summary。' },
        sourceRoot: { type: 'string', description: '可选：写入清单时使用的相对路径根目录。' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'corpus_set_mode',
    description: '切换单份资料的三档上下文参与粒度：exclude / summary / full。',
    inputSchema: {
      type: 'object',
      properties: {
        docId: { type: 'string', description: '清单中的资料标识。' },
        mode: { type: 'string', enum: ['exclude', 'summary', 'full'] },
      },
      required: ['docId', 'mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'corpus_search',
    description: '检索资料库，严格过滤 exclude 文档，按 topK 与 maxChars 预算返回带引用行号的片段。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或问题。' },
        scope: { type: 'string', description: '可选：限定资料作用域。' },
        topK: { type: 'number', minimum: 1, maximum: 50 },
        maxChars: { type: 'number', minimum: 1, maximum: 20000 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
];

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const out = { dir: process.env.CORPUS_DIR || '', help: false, version: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') out.help = true;
    else if (arg === '--version' || arg === '-v') out.version = true;
    else if (arg === '--dir' || arg === '-d') {
      out.dir = argv[i + 1] || '';
      i += 1;
    } else if (arg.startsWith('--dir=')) out.dir = arg.slice('--dir='.length);
    else if (!arg.startsWith('-') && !out.dir) out.dir = arg;
  }
  return out;
}

/**
 * @param {Record<string, any>} message
 */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/**
 * @param {unknown} id
 * @param {number} code
 * @param {string} message
 * @param {unknown} [data]
 */
function sendError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  send({ jsonrpc: '2.0', id: id ?? null, error });
}

/**
 * @param {string} dir
 */
function createEngine(dir) {
  const target = String(dir || '').trim() || path.join(process.cwd(), 'corpus-data');
  return createCorpus({ corpusDir: target });
}

/**
 * @param {string} name
 * @param {Record<string, any>} args
 * @param {ReturnType<typeof createCorpus>} engine
 */
function callTool(name, args, engine) {
  if (name === 'corpus_ingest') {
    if (typeof args.path !== 'string' || !args.path.trim()) {
      return { ok: false, error: 'INVALID_ARGUMENT: path 必填' };
    }
    return engine.ingest(args.path, {
      scope: args.scope,
      mode: args.mode,
      sourceRoot: args.sourceRoot,
    });
  }
  if (name === 'corpus_set_mode') {
    if (typeof args.docId !== 'string' || !args.docId.trim()) {
      return { ok: false, error: 'INVALID_ARGUMENT: docId 必填' };
    }
    return engine.setMode(args.docId, args.mode);
  }
  if (name === 'corpus_search') {
    if (typeof args.query !== 'string' || !args.query.trim()) {
      return { ok: false, error: 'INVALID_ARGUMENT: query 必填' };
    }
    return engine.search(args.query, {
      scope: args.scope,
      topK: args.topK,
      maxChars: args.maxChars,
    });
  }
  return null;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.version) {
    process.stdout.write(`${SERVER_INFO.version}\n`);
    return;
  }
  if (args.help) {
    process.stdout.write('corpus-mcp [--dir <corpusDir>]\n');
    return;
  }

  const engine = createEngine(args.dir);
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    /** @type {Record<string, any>} */
    let msg;
    try {
      msg = JSON.parse(text);
    } catch (err) {
      sendError(null, -32700, 'Parse error', err instanceof Error ? err.message : String(err));
      return;
    }
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      if (msg && msg.id !== undefined) sendError(msg.id, -32600, 'Invalid Request');
      return;
    }

    const id = msg.id;
    const isNotification = id === undefined || id === null;

    if (msg.method === 'initialize') {
      if (isNotification) return;
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: typeof msg.params?.protocolVersion === 'string'
            ? msg.params.protocolVersion
            : DEFAULT_PROTOCOL,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    if (msg.method === 'notifications/initialized') return;
    if (msg.method === 'ping') {
      if (!isNotification) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (msg.method === 'tools/list') {
      if (!isNotification) send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (msg.method === 'tools/call') {
      if (isNotification) return;
      const name = msg.params?.name;
      const callArgs = msg.params?.arguments && typeof msg.params.arguments === 'object'
        ? msg.params.arguments
        : {};
      if (typeof name !== 'string' || !TOOLS.some((t) => t.name === name)) {
        sendError(id, -32602, `Unknown tool: ${String(name)}`);
        return;
      }
      try {
        const payload = callTool(name, callArgs, engine);
        const isError = !payload || payload.ok === false;
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
            isError,
          },
        });
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: false,
                error: err instanceof Error ? err.message : String(err),
              }, null, 2),
            }],
            isError: true,
          },
        });
      }
      return;
    }
    if (!isNotification) sendError(id, -32601, `Method not found: ${msg.method}`);
  });
}

main();
