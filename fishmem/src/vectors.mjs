// memorycore/src/vectors.mjs —— 纯文件增量向量缓存层（P8 B 路，零向量数据库）
//
// 落盘布局（都在 <库根>/index/ 下，整目录拷贝搬家不死档）：
//   index/vectors.f32        紧凑 Float32Array 二进制，每条向量已做 L2 归一化
//   index/vectors.meta.json  { v: 1, model, dim, updated, entries: [{ seq, id, sha1 }] }
//
// 增量与失效纪律：
//   - 节点活且 (model 相同 && sha1 未变) → 直接复用旧向量，零重复算力；
//   - 模型名改变或维度改变 → 自动整库作废重算，绝不拿不同模型空间做点积；
//   - 写盘全走 .tmp-<pid> + rename 原子替换，崩在中途绝不留半截损坏文件；
//   - 读盘旁路永不抛，文件缺失或损坏返回空库，由调用方安全降级回纯 BM25。

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { seqOf } from './store.mjs';

const META_VERSION = 1;

function vectorPaths(root) {
  const dir = join(String(root ?? ''), 'index');
  return {
    metaPath: join(dir, 'vectors.meta.json'),
    binPath: join(dir, 'vectors.f32'),
  };
}

/** L2 归一化（原地返回 Float32Array）。零向量保持全 0。 */
export function normalizeVector(arr) {
  const f = arr instanceof Float32Array ? new Float32Array(arr) : Float32Array.from(arr || []);
  let normSq = 0;
  for (let i = 0; i < f.length; i += 1) normSq += f[i] * f[i];
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < f.length; i += 1) f[i] *= inv;
  }
  return f;
}

/** 计算一条节点的向量内容指纹（文本 + 标签，变了才重算）。 */
function vectorHashOf(item) {
  const tags = Array.isArray(item?.tags) ? item.tags.join(',') : '';
  return createHash('sha1').update(`${String(item?.text ?? '')}\n#${tags}`).digest('hex').slice(0, 16);
}

/** 给模型生成可嵌入的检索文本。 */
function textForEmbed(item) {
  const text = String(item?.text ?? '').trim();
  const tags = Array.isArray(item?.tags) ? item.tags.filter(Boolean) : [];
  return tags.length ? `${text} [${tags.join(' ')}]` : text;
}

function writeAtomic(filePath, data) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  mkdirSync(dirname(filePath), { recursive: true });
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, filePath);
  } catch (e) {
    try {
      if (existsSync(tmp)) unlinkSync(tmp);
    } catch {
      /* ignore */
    }
    throw e;
  }
}

/**
 * 读取本地纯文件向量缓存。缺失或损坏返回空结构，绝不抛。
 * @param {string} root
 * @returns {{ok: boolean, model: string, dim: number, entries: Array<{seq:number,id:string,sha1:string}>, data: Float32Array, bySeq: Map<number, {idx:number,sha1:string}>}}
 */
export function loadVectors(root) {
  const empty = { ok: false, model: '', dim: 0, entries: [], data: new Float32Array(0), bySeq: new Map() };
  try {
    const { metaPath, binPath } = vectorPaths(root);
    if (!existsSync(metaPath) || !existsSync(binPath)) return empty;
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (!meta || meta.v !== META_VERSION || !Number.isInteger(meta.dim) || meta.dim < 1 || !Array.isArray(meta.entries)) {
      return empty;
    }
    const buf = readFileSync(binPath);
    const expectedBytes = meta.entries.length * meta.dim * 4;
    if (buf.byteLength !== expectedBytes) return empty;
    const data = new Float32Array(buf.buffer, buf.byteOffset, meta.entries.length * meta.dim);
    // 拷贝成独立 aligned Float32Array，避免底层 Buffer 偏移问题
    const aligned = new Float32Array(data);
    const bySeq = new Map();
    meta.entries.forEach((e, idx) => {
      if (Number.isInteger(e?.seq)) bySeq.set(e.seq, { idx, sha1: String(e.sha1 || '') });
    });
    return {
      ok: true,
      model: String(meta.model || ''),
      dim: meta.dim,
      entries: meta.entries,
      data: aligned,
      bySeq,
    };
  } catch {
    return empty;
  }
}

/**
 * 增量对齐活节点与本地 vectors.f32 文件。
 *
 * @param {string} root
 * @param {Array<object>} items 全库节点（自动跳过 dead）
 * @param {(texts: string[]) => Promise<{ok:boolean, vectors: Float32Array[], dim?: number, reason?: string}>} embedFn
 * @param {{model?: string, batchSize?: number}} [opts]
 */
export async function syncVectors(root, items, embedFn, opts = {}) {
  const wantModel = String(opts.model || '').trim();
  const batchSize = Math.max(1, Math.min(512, Number(opts.batchSize) || 32));
  const alive = (items || []).filter((it) => it && !it.dead && seqOf(it.id) > 0);
  const existing = loadVectors(root);
  const modelChanged = Boolean(existing.ok && wantModel && existing.model && existing.model !== wantModel);

  const reused = new Map(); // seq -> Float32Array
  const pending = []; // { seq, id, sha1, text }
  let dim = modelChanged ? 0 : existing.dim;

  for (const it of alive) {
    const seq = seqOf(it.id);
    const sha1 = vectorHashOf(it);
    const hit = !modelChanged && existing.ok ? existing.bySeq.get(seq) : null;
    if (hit && hit.sha1 === sha1 && existing.dim > 0) {
      const start = hit.idx * existing.dim;
      reused.set(seq, existing.data.subarray(start, start + existing.dim));
    } else {
      pending.push({ seq, id: it.id, sha1, text: textForEmbed(it) });
    }
  }

  // 全部命中且活节点数与缓存一致 → 零网络请求、零磁盘写入
  if (pending.length === 0 && existing.ok && existing.entries.length === alive.length && !modelChanged) {
    return {
      ok: true,
      reused: reused.size,
      computed: 0,
      total: alive.length,
      dim: existing.dim,
      model: existing.model || wantModel,
      store: existing,
    };
  }

  const computed = new Map();
  for (let i = 0; i < pending.length; i += batchSize) {
    const slice = pending.slice(i, i + batchSize);
    const r = await embedFn(slice.map((x) => x.text));
    if (!r?.ok || !Array.isArray(r.vectors) || r.vectors.length !== slice.length) {
      return {
        ok: false,
        reason: r?.reason || 'embed-failed',
        reused: reused.size,
        computed: computed.size,
        total: alive.length,
        store: existing,
      };
    }
    for (let j = 0; j < slice.length; j += 1) {
      const v = normalizeVector(r.vectors[j]);
      if (v.length === 0) return { ok: false, reason: 'empty-vector', store: existing };
      if (!dim) dim = v.length;
      if (v.length !== dim) {
        // 维度变化：需要整库重算，这里直接报 dim-mismatch 让外层强制重算或提示
        return { ok: false, reason: `dim-mismatch:${v.length}!=${dim}`, store: existing };
      }
      computed.set(slice[j].seq, v);
    }
  }

  // 汇总写入紧凑 Float32Array + meta.json
  const entries = [];
  const merged = new Float32Array(alive.length * (dim || 0));
  const bySeq = new Map();
  let offset = 0;

  for (const it of alive) {
    const seq = seqOf(it.id);
    const vec = computed.get(seq) || reused.get(seq);
    if (!vec || vec.length !== dim) continue;
    merged.set(vec, offset * dim);
    const sha1 = vectorHashOf(it);
    entries.push({ seq, id: it.id, sha1 });
    bySeq.set(seq, { idx: offset, sha1 });
    offset += 1;
  }

  const finalData = offset === alive.length ? merged : merged.subarray(0, offset * dim);
  const { metaPath, binPath } = vectorPaths(root);
  const meta = {
    v: META_VERSION,
    model: wantModel || existing.model || 'unknown',
    dim,
    updated: new Date().toISOString(),
    entries,
  };
  writeAtomic(binPath, Buffer.from(finalData.buffer, finalData.byteOffset, finalData.byteLength));
  writeAtomic(metaPath, `${JSON.stringify(meta, null, 2)}\n`);

  return {
    ok: true,
    reused: reused.size,
    computed: computed.size,
    total: entries.length,
    dim,
    model: meta.model,
    store: { ok: true, model: meta.model, dim, entries, data: new Float32Array(finalData), bySeq },
  };
}

/**
 * 在纯文件向量缓存中做全表余弦检索（向量已 L2 归一，内积即 cosine，负值夹到 0）。
 *
 * @param {ReturnType<typeof loadVectors>} store
 * @param {Float32Array | number[]} queryVec
 * @param {Set<number> | null} [allowedSeqs] 可选可见性集合（按 persona/scope 收窄）
 * @returns {Map<number, number>} seq -> cosine in [0, 1]
 */
export function cosineSearch(store, queryVec, allowedSeqs = null) {
  const out = new Map();
  if (!store?.ok || !store.dim || !store.entries?.length) return out;
  const q = normalizeVector(queryVec);
  if (q.length !== store.dim) return out;

  const { data, dim, entries } = store;
  for (let i = 0; i < entries.length; i += 1) {
    const seq = entries[i].seq;
    if (allowedSeqs && !allowedSeqs.has(seq)) continue;
    const base = i * dim;
    let dot = 0;
    for (let d = 0; d < dim; d += 1) dot += data[base + d] * q[d];
    if (dot > 0) out.set(seq, dot > 1 ? 1 : dot);
  }
  return out;
}
