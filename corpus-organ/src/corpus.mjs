// @ts-check
// corpus-organ / src/corpus.mjs —— 独立外置资料库引擎
//
// 零外部数据库、零重型依赖：manifest.json + chunks.jsonl 全部落在 <corpusDir> 内，
// 与 memory-core 的 memory/ 目录物理隔离，绝不写入 nodes.jsonl。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const CORPUS_SCHEMA_VERSION = 1;
export const MODES = /** @type {const} */ (['exclude', 'summary', 'full']);
export const DEFAULT_MODE = 'summary';
export const DEFAULT_SCOPE = 'default';
export const DEFAULT_MAX_CHARS = 1200;
export const FULL_MAX_CHARS = 2800;
export const DEFAULT_TOP_K = 5;

const CHUNK_MAX_CHARS = 1400;
const SUMMARY_MAX_CHARS = 220;
const MAX_SCAN_BYTES = 8 * 1024 * 1024;

/**
 * @param {string} text
 * @returns {string}
 */
function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * @param {string} p
 * @returns {string}
 */
function toPosix(p) {
  return p.split(path.sep).join('/');
}

/**
 * @param {unknown} mode
 * @returns {'exclude' | 'summary' | 'full'}
 */
function normalizeMode(mode) {
  const value = String(mode ?? DEFAULT_MODE).trim();
  if (!MODES.includes(value)) {
    throw new TypeError(`mode 必须是 ${MODES.join(' / ')} 之一`);
  }
  return /** @type {'exclude' | 'summary' | 'full'} */ (value);
}

/**
 * 原子写 JSON，避免中途崩溃留下半截文件。
 * @param {string} file
 * @param {unknown} value
 */
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * @param {string} corpusDir
 * @returns {{ schemaVersion: number, updatedAt: string | null, docs: Array<Record<string, any>> }}
 */
function readManifest(corpusDir) {
  const file = path.join(corpusDir, 'manifest.json');
  if (!fs.existsSync(file)) {
    return { schemaVersion: CORPUS_SCHEMA_VERSION, updatedAt: null, docs: [] };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const docs = Array.isArray(parsed?.docs) ? parsed.docs.filter((d) => d && typeof d === 'object') : [];
    return {
      schemaVersion: Number(parsed?.schemaVersion) || CORPUS_SCHEMA_VERSION,
      updatedAt: typeof parsed?.updatedAt === 'string' ? parsed.updatedAt : null,
      docs,
    };
  } catch {
    // 清单损坏时静默降级为空库，后续 ingest 会重建。
    return { schemaVersion: CORPUS_SCHEMA_VERSION, updatedAt: null, docs: [] };
  }
}

/**
 * @param {string} corpusDir
 * @returns {Array<Record<string, any>>}
 */
function readChunks(corpusDir) {
  const file = path.join(corpusDir, 'chunks.jsonl');
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try {
      const obj = JSON.parse(s);
      if (obj && typeof obj === 'object' && typeof obj.chunkId === 'string') out.push(obj);
    } catch {
      // 跳过损坏行，保证检索侧静默降级。
    }
  }
  return out;
}

/**
 * @param {string} corpusDir
 * @param {Array<Record<string, any>>} chunks
 */
function writeChunks(corpusDir, chunks) {
  fs.mkdirSync(corpusDir, { recursive: true });
  const body = chunks.map((c) => JSON.stringify(c)).join('\n');
  const tmp = path.join(corpusDir, `chunks.jsonl.tmp-${process.pid}`);
  fs.writeFileSync(tmp, body ? `${body}\n` : '', 'utf8');
  fs.renameSync(tmp, path.join(corpusDir, 'chunks.jsonl'));
}

/**
 * @param {string} fullText
 * @param {string} heading
 * @returns {string}
 */
function summarize(fullText, heading) {
  let body = fullText;
  if (heading) {
    body = body.replace(/^#{1,6}\s+.*$/m, ' ');
  }
  body = body.replace(/\s+/g, ' ').trim();
  const sentences = body.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [body];
  let core = '';
  for (const sentence of sentences) {
    const next = `${core}${sentence}`;
    if (next.length > SUMMARY_MAX_CHARS) break;
    core = next;
    if (core.length >= 80) break;
  }
  if (!core) core = body.slice(0, SUMMARY_MAX_CHARS);
  core = core.trim();
  if (core.length > SUMMARY_MAX_CHARS) core = `${core.slice(0, SUMMARY_MAX_CHARS - 1)}…`;
  const label = heading.replace(/^#{1,6}\s+/, '').replace(/\s*#+\s*$/, '').trim();
  const out = label ? `${label}：${core}` : core;
  return out.length > SUMMARY_MAX_CHARS + 40 ? `${out.slice(0, SUMMARY_MAX_CHARS + 39)}…` : out;
}

/**
 * 按标题与字符上限切块，并保留 1-based 行号范围。
 * @param {string} content
 * @param {{ maxChars?: number }} [opts]
 */
function chunkDocument(content, opts = {}) {
  const maxChars = Math.max(200, Number(opts.maxChars) || CHUNK_MAX_CHARS);
  const lines = String(content).split(/\r?\n/);
  /** @type {Array<Record<string, any>>} */
  const out = [];
  let currentHeading = '';
  /** @type {string[]} */
  let buf = [];
  let bufStart = 0;
  let bufChars = 0;

  const pushLine = (/** @type {string} */ line, /** @type {number} */ idx) => {
    if (!buf.length) bufStart = idx;
    buf.push(line);
    bufChars += line.length + 1;
  };

  const flush = () => {
    while (buf.length && !buf[0].trim()) {
      buf.shift();
      bufStart += 1;
    }
    while (buf.length && !buf[buf.length - 1].trim()) buf.pop();
    if (!buf.length) {
      bufChars = 0;
      return;
    }
    const fullText = buf.join('\n');
    if (fullText.trim()) {
      out.push({
        heading: currentHeading,
        summaryText: summarize(fullText, currentHeading),
        fullText,
        lineRange: `L${bufStart + 1}-L${bufStart + buf.length}`,
        hash: sha256(fullText),
      });
    }
    buf = [];
    bufChars = 0;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const headingMatch = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (headingMatch) {
      flush();
      currentHeading = headingMatch[1].trim();
      pushLine(line, i);
      continue;
    }
    if (!buf.length && !line.trim()) continue;
    pushLine(line, i);
    if (bufChars >= maxChars) flush();
  }
  flush();
  return out;
}

/**
 * @param {string} absPath
 * @returns {string}
 */
function docIdOf(absPath) {
  const normalized = toPosix(path.resolve(absPath)).replace(/^[A-Za-z]:/, (m) => m.toLowerCase());
  return `doc-${crypto.createHash('sha1').update(normalized, 'utf8').digest('hex').slice(0, 10)}`;
}

/**
 * @param {string} root
 * @returns {string[]}
 */
function walkSourceFiles(root) {
  /** @type {string[]} */
  const out = [];
  const visit = (/** @type {string} */ dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(p);
      else if (entry.isFile() && /\.(?:md|txt)$/i.test(entry.name)) out.push(p);
    }
  };
  visit(root);
  return out.sort((a, b) => a.localeCompare(b));
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const word of s.match(/[a-z0-9_]+/g) || []) {
    if (word.length > 1) tokens.add(word);
  }
  for (const run of s.match(/[\u3400-\u9fff]+/g) || []) {
    for (let i = 0; i < run.length; i += 1) {
      tokens.add(run[i]);
      if (i + 1 < run.length) tokens.add(run.slice(i, i + 2));
    }
  }
  return [...tokens];
}

/**
 * @param {string} haystack
 * @param {string} needle
 * @returns {number}
 */
function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return count;
    count += 1;
    from = idx + needle.length;
  }
}

/**
 * @param {Record<string, any>} chunk
 * @param {string[]} tokens
 * @param {string} rawQuery
 */
function scoreChunk(chunk, tokens, rawQuery) {
  const heading = String(chunk.heading || '').toLowerCase();
  const summary = String(chunk.summaryText || '').toLowerCase();
  const full = String(chunk.fullText || '').toLowerCase();
  let score = 0;
  for (const token of tokens) {
    score += countOccurrences(heading, token) * 3;
    score += countOccurrences(summary, token) * 2;
    score += countOccurrences(full, token);
  }
  if (rawQuery && full.includes(rawQuery)) score += 5;
  return score;
}

/**
 * 打开（或初始化）一个独立资料库。
 * @param {{ corpusDir: string, maxChars?: number, topK?: number }} opts
 */
export function createCorpus(opts) {
  if (!opts || typeof opts.corpusDir !== 'string' || !opts.corpusDir.trim()) {
    throw new TypeError('createCorpus({ corpusDir }): corpusDir 必须是非空字符串');
  }
  const corpusDir = path.resolve(opts.corpusDir.trim());
  const defaultMaxChars = Math.max(1, Number(opts.maxChars) || DEFAULT_MAX_CHARS);
  const defaultTopK = Math.max(1, Number(opts.topK) || DEFAULT_TOP_K);

  /**
   * 单文件增量入库。
   * @param {string} absPath
   * @param {{ scope?: string, mode?: string, sourceRoot?: string }} options
   * @param {ReturnType<typeof readManifest>} manifest
   * @param {Array<Record<string, any>>} allChunks
   */
  function ingestOne(absPath, options, manifest, allChunks) {
    const content = fs.readFileSync(absPath, 'utf8');
    if (Buffer.byteLength(content, 'utf8') > MAX_SCAN_BYTES) {
      return { ok: false, path: toPosix(absPath), error: 'FILE_TOO_LARGE' };
    }
    const hash = sha256(content);
    const docId = docIdOf(absPath);
    const existing = manifest.docs.find((d) => d.docId === docId) || null;
    // 既有资料重新入库时保留既有粒度；显式改粒度请走 setMode()。
    const mode = existing ? normalizeMode(existing.mode ?? DEFAULT_MODE) : normalizeMode(options.mode ?? DEFAULT_MODE);
    const scope = String(options.scope ?? existing?.scope ?? DEFAULT_SCOPE).trim() || DEFAULT_SCOPE;

    if (existing && existing.hash === hash) {
      return {
        ok: true,
        skipped: true,
        docId,
        sourcePath: existing.sourcePath,
        chunks: existing.chunkCount || 0,
        mode: existing.mode,
        scope: existing.scope,
      };
    }

    const rawChunks = chunkDocument(content);
    const chunks = rawChunks.map((chunk, index) => ({
      schemaVersion: CORPUS_SCHEMA_VERSION,
      chunkId: `${docId}-c${String(index + 1).padStart(3, '0')}`,
      docId,
      heading: chunk.heading,
      summaryText: chunk.summaryText,
      fullText: chunk.fullText,
      lineRange: chunk.lineRange,
      hash: chunk.hash,
    }));

    const sourceRoot = typeof options.sourceRoot === 'string' && options.sourceRoot.trim()
      ? path.resolve(options.sourceRoot.trim())
      : null;
    const sourcePath = sourceRoot ? toPosix(path.relative(sourceRoot, absPath)) : toPosix(absPath);
    const firstHeading = rawChunks.find((c) => c.heading)?.heading;
    const title = existing?.title || firstHeading || path.basename(absPath, path.extname(absPath));
    const doc = {
      docId,
      title: String(title).trim() || docId,
      sourcePath,
      mode,
      scope,
      hash,
      updatedAt: new Date().toISOString(),
      chunkCount: chunks.length,
      chars: content.length,
    };

    const index = manifest.docs.findIndex((d) => d.docId === docId);
    if (index >= 0) manifest.docs[index] = doc;
    else manifest.docs.push(doc);

    const kept = allChunks.filter((c) => c.docId !== docId);
    kept.push(...chunks);
    allChunks.length = 0;
    allChunks.push(...kept);

    return {
      ok: true,
      skipped: false,
      updated: Boolean(existing),
      docId,
      sourcePath: doc.sourcePath,
      chunks: chunks.length,
      mode,
      scope,
    };
  }

  /**
   * 增量入库单个文件或目录（递归 .md / .txt）。
   * @param {string} inputPath
   * @param {{ scope?: string, mode?: string, sourceRoot?: string }} [options]
   */
  function ingest(inputPath, options = {}) {
    try {
      if (typeof inputPath !== 'string' || !inputPath.trim()) {
        return { ok: false, error: 'INVALID_PATH', docs: [] };
      }
      const abs = path.resolve(inputPath.trim());
      if (!fs.existsSync(abs)) {
        return { ok: false, error: 'SOURCE_NOT_FOUND', path: toPosix(abs), docs: [] };
      }
      const stat = fs.statSync(abs);
      let files;
      if (stat.isDirectory()) files = walkSourceFiles(abs);
      else if (stat.isFile() && /\.(?:md|txt)$/i.test(abs)) files = [abs];
      else return { ok: false, error: 'UNSUPPORTED_TYPE', path: toPosix(abs), docs: [] };

      const manifest = readManifest(corpusDir);
      const allChunks = readChunks(corpusDir);
      const results = [];
      for (const file of files) {
        try {
          results.push(ingestOne(file, options, manifest, allChunks));
        } catch (err) {
          results.push({
            ok: false,
            path: toPosix(file),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const changed = results.some((r) => r.ok && !r.skipped) || results.some((r) => !r.ok);
      if (changed) {
        manifest.schemaVersion = CORPUS_SCHEMA_VERSION;
        manifest.updatedAt = new Date().toISOString();
        manifest.docs.sort((a, b) => String(a.docId).localeCompare(String(b.docId)));
        writeJsonAtomic(path.join(corpusDir, 'manifest.json'), manifest);
        writeChunks(corpusDir, allChunks.sort((a, b) => String(a.chunkId).localeCompare(String(b.chunkId))));
      }
      return {
        ok: results.every((r) => r.ok),
        corpusDir: toPosix(corpusDir),
        scanned: files.length,
        ingested: results.filter((r) => r.ok && !r.skipped).length,
        skipped: results.filter((r) => r.ok && r.skipped).length,
        failed: results.filter((r) => !r.ok).length,
        docs: results,
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), docs: [] };
    }
  }

  /**
   * 切换单份资料的三档粒度。
   * @param {string} docId
   * @param {'exclude' | 'summary' | 'full'} mode
   */
  function setMode(docId, mode) {
    const nextMode = normalizeMode(mode);
    try {
      const manifest = readManifest(corpusDir);
      const doc = manifest.docs.find((d) => d.docId === docId);
      if (!doc) return { ok: false, error: 'DOC_NOT_FOUND', docId };
      const changed = doc.mode !== nextMode;
      if (changed) {
        doc.mode = nextMode;
        doc.updatedAt = new Date().toISOString();
        manifest.updatedAt = doc.updatedAt;
        writeJsonAtomic(path.join(corpusDir, 'manifest.json'), manifest);
      }
      return { ok: true, changed, doc: { ...doc } };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 按相关度检索，严格过滤 exclude，并按 maxChars 截断总注入字符。
   * @param {string} query
   * @param {{ scope?: string, topK?: number, maxChars?: number }} [options]
   */
  function search(query, options = {}) {
    try {
      const rawQuery = String(query || '').trim().toLowerCase();
      const scope = typeof options.scope === 'string' && options.scope.trim() ? options.scope.trim() : null;
      const topK = Math.max(1, Math.min(50, Number(options.topK) || defaultTopK));
      const explicitMaxChars = Number(options.maxChars);
      const manifest = readManifest(corpusDir);
      const candidates = manifest.docs
        .filter((d) => d.mode !== 'exclude')
        .filter((d) => (scope ? d.scope === scope : true));
      // 默认 1200；候选资料中存在 full 模式时自动放宽到 2800。
      const maxChars = explicitMaxChars > 0
        ? Math.max(1, Math.min(20000, explicitMaxChars))
        : (candidates.some((d) => d.mode === 'full') ? FULL_MAX_CHARS : defaultMaxChars);
      if (!rawQuery) {
        return { ok: true, query: '', scope, topK, maxChars, totalChars: 0, items: [] };
      }

      const docs = new Map(candidates.map((d) => [d.docId, d]));
      if (!docs.size) {
        return { ok: true, query, scope, topK, maxChars, totalChars: 0, items: [] };
      }

      const tokens = tokenize(rawQuery);
      const ranked = [];
      for (const chunk of readChunks(corpusDir)) {
        const doc = docs.get(chunk.docId);
        if (!doc) continue;
        const score = scoreChunk(chunk, tokens, rawQuery);
        if (score <= 0) continue;
        ranked.push({ chunk, doc, score });
      }
      ranked.sort((a, b) => b.score - a.score
        || String(a.chunk.chunkId).localeCompare(String(b.chunk.chunkId)));

      /** @type {Array<Record<string, any>>} */
      const items = [];
      let totalChars = 0;
      for (const { chunk, doc, score } of ranked) {
        if (items.length >= topK) break;
        const remaining = maxChars - totalChars;
        if (remaining <= 0) break;
        const mode = /** @type {'summary' | 'full'} */ (doc.mode);
        const sourceText = mode === 'full' ? String(chunk.fullText || '') : String(chunk.summaryText || '');
        if (!sourceText) continue;
        let text = sourceText;
        let truncated = false;
        if (text.length > remaining) {
          if (remaining < 32) break;
          text = `${text.slice(0, remaining - 1)}…`;
          truncated = true;
        }
        totalChars += text.length;
        const lineRange = typeof chunk.lineRange === 'string' && /^L\d+-L\d+$/.test(chunk.lineRange)
          ? chunk.lineRange
          : 'L0-L0';
        items.push({
          docId: doc.docId,
          title: doc.title,
          scope: doc.scope,
          mode,
          heading: chunk.heading || '',
          lineRange,
          citation: `[${doc.docId} | ${mode} | ${lineRange}]`,
          text,
          truncated,
          score,
          chunkId: chunk.chunkId,
        });
        if (truncated) break;
      }

      return { ok: true, query, scope, topK, maxChars, totalChars, items };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        query,
        items: [],
        totalChars: 0,
      };
    }
  }

  /**
   * 列出当前清单（不含 chunks 正文）。
   */
  function listDocs() {
    try {
      const manifest = readManifest(corpusDir);
      return {
        ok: true,
        docs: manifest.docs.map((d) => ({
          docId: d.docId,
          title: d.title,
          sourcePath: d.sourcePath,
          mode: d.mode,
          scope: d.scope,
          hash: d.hash,
          updatedAt: d.updatedAt,
          chunkCount: d.chunkCount,
        })),
      };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err), docs: [] };
    }
  }

  return Object.freeze({
    corpusDir,
    manifestPath: path.join(corpusDir, 'manifest.json'),
    chunksPath: path.join(corpusDir, 'chunks.jsonl'),
    ingest,
    setMode,
    search,
    listDocs,
  });
}

export const __internal = Object.freeze({ chunkDocument, summarize, tokenize, scoreChunk, docIdOf });
