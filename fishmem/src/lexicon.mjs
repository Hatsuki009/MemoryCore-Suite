// memorycore/src/lexicon.mjs —— 索引落盘与尾部重放（M1c）
// 规格：记忆核设计 v3.3 §4.3.3 ②③⑥ +「M1c 开工前的定论：压缩长在读路径上」
//
// 形状由三条性质决定：
//
//   1. **索引是派生缓存。** 快照坏了、版本对不上、统计量对不上，一律重建，不许拿它当真相。
//      所以这里没有「修复」函数，只有「能不能用」和「重建」两个状态。
//
//   2. **统计量不信任快照里那份。** N / avgdl / df 加载时从 lens + postings + dead 重算，
//      快照里的 N / avgdl 只当**校验和**：对不上说明快照与自己的 posting 不自洽，
//      直接判 corrupt，不猜哪边对。这一条挡的是「写了半截被截断」和「手改过一个数字」。
//
//   3. **重放不需要读墓碑目标的正文。** §4.3.3② 原本要求全文件 parse 去取被取代条目的正文，
//      那是为了扣 df —— 但 df 的定义是「含该 term 的**活**条目数」，重算时只问
//      「这个 seq 死了吗」，而死没死由 nodes/tombstones.jsonl 决定（独立文件，可全量读）。
//      于是重放 = 快照 postings + 全量墓碑 + tail 行，**一次全库 parse 都不需要**。
//
// 为什么快照非要存 lens：`len` 与 `tf` 在 indexDoc 里同步累加，所以 Σtf 看起来能反推 len ——
// 但正文全被停用词滤掉的条目一个 posting 都没有，Σtf 反推会把它整个丢掉，N 静默偏小，
// 分数全体偏移。**静默偏置比多存 0.8 MB 贵得多。**

import { openSync, closeSync, writeSync, renameSync, existsSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { BM25_DEFAULTS, indexDoc } from './bm25.mjs';
import { buildIndex, PERSIST_THRESHOLD } from './index.mjs';
import { bm25Options } from './config.mjs';
import { REL, loadLibrary, readEffectiveTombstones, readRowsAfter, seqOf } from './store.mjs';
import { TOKENIZER_VERSION } from './text.mjs';
import { localIso } from './time.mjs';

/** 快照格式版本。**只有格式本身变了才 +1**（加字段不算，读侧一律兜缺省）；
 *  分词规则变了走 tokenizerVersion，不要混。 */
export const LEXICON_VERSION = 1;

/**
 * 内存索引 → 可落盘快照（§4.3.3③ 的格式，外加 lens）。
 * @param {object} index buildIndex / indexFromSnapshot 的产物
 * @param {{builtAt?:string}} [opts]
 */
export function snapshotOf(index, opts = {}) {
  const terms = {};
  for (const [t, arr] of index.postings) {
    terms[t] = Array.isArray(arr) ? arr.slice() : Array.from(arr);
  }

  const lens = [];
  for (const [seq, len] of index.lens) lens.push(seq, len);

  return {
    v: LEXICON_VERSION,
    tokenizerVersion: index.tokenizerVersion ?? TOKENIZER_VERSION,
    watermarkSeq: index.watermarkSeq ?? 0,
    builtAt: opts.builtAt ?? localIso(),
    N: index.N,
    avgdl: index.avgdl,
    dead: [...(index.dead ?? [])].sort((a, z) => a - z),
    lens,
    terms,
  };
}

/** 快照能不能用：'ok' | 'missing' | 'version' | 'tokenizer' | 'corrupt'。
 *  四档里只有 'ok' 能用，其余一律重建 —— 但**要分开报**：
 *  「规则升级」和「文件坏了」的处置完全不同（§4.3.3⑤，退出码也不许共用）。 */
export function lexiconStatus(snap, opts = {}) {
  const tv = opts.tokenizerVersion ?? TOKENIZER_VERSION;
  if (!snap || typeof snap !== 'object') return 'missing';
  if (snap.v !== LEXICON_VERSION) return 'version';
  if (snap.tokenizerVersion !== tv) return 'tokenizer';
  if (!snap.terms || typeof snap.terms !== 'object' || !Array.isArray(snap.lens)) return 'corrupt';
  return 'ok';
}

/**
 * 快照 → 内存索引。会做自洽校验：快照里记的 N / avgdl 必须和它自己的 lens+dead 算出来的相等。
 * @throws {Error} 结构坏了或统计量不自洽（调用方应当重建，而不是吞掉）
 */
export function indexFromSnapshot(snap, opts = {}) {
  const { k1, b } = { ...BM25_DEFAULTS, ...opts };

  const postings = new Map();
  for (const [t, arr] of Object.entries(snap.terms)) {
    if (!Array.isArray(arr) || arr.length % 2 !== 0) {
      throw new Error(`lexicon: term「${t}」的 posting 不是偶数长度（${arr?.length}）`);
    }
    for (let i = 0; i < arr.length; i += 2) {
      if (!Number.isInteger(arr[i]) || !Number.isInteger(arr[i + 1]) || arr[i] <= 0 || arr[i + 1] <= 0) {
        throw new Error(`lexicon: term「${t}」的 posting 第 ${i} 项不是正整数对（${arr[i]}, ${arr[i + 1]}）`);
      }
    }
    postings.set(t, arr);
  }

  const lens = new Map();
  if (snap.lens.length % 2 !== 0) throw new Error(`lexicon: lens 不是偶数长度（${snap.lens.length}）`);
  for (let i = 0; i < snap.lens.length; i += 2) {
    const seq = snap.lens[i];
    const len = snap.lens[i + 1];
    if (!Number.isInteger(seq) || !Number.isInteger(len) || seq <= 0 || len < 0) {
      throw new Error(`lexicon: lens 第 ${i} 项不是 (seq>0, len>=0) 的整数对（${seq}, ${len}）`);
    }
    lens.set(seq, len);
  }

  const dead = new Set(snap.dead ?? []);
  for (const seq of dead) if (!lens.has(seq)) dead.delete(seq); // 墓碑指向不存在的行：跳过并计数（不留幽灵）

  const index = {
    v: 1,
    tokenizerVersion: snap.tokenizerVersion,
    k1,
    b,
    postings,
    lens,
    dead,
    watermarkSeq: snap.watermarkSeq ?? 0,
  };
  recount(index);

  if (index.N !== snap.N || Math.abs(index.avgdl - (snap.avgdl ?? 0)) > 1e-9) {
    throw new Error(
      `lexicon: 统计量不自洽 —— 快照记 N=${snap.N} avgdl=${snap.avgdl}，按自身 posting 重算是 N=${index.N} avgdl=${index.avgdl}`,
    );
  }
  return index;
}

/** 从 lens + postings + dead **重算**三个统计量。所有改过结构的路径最后都要过这里，
 *  免得「哪天忘了同步 df」变成一个要花半天定位的分数 bug。 */
export function recount(index) {
  const { postings, lens, dead } = index;
  let N = 0;
  let totalLen = 0;
  for (const [seq, len] of lens) {
    if (dead.has(seq)) continue;
    N += 1;
    totalLen += len;
  }

  const df = new Map();
  for (const [t, arr] of postings) {
    let c = 0;
    for (let i = 0; i < arr.length; i += 2) if (!dead.has(arr[i])) c += 1;
    df.set(t, c);
  }

  index.N = N;
  index.avgdl = N > 0 ? totalLen / N : 0;
  index.df = df;
  index.size = lens.size;
  return index;
}

/**
 * 把「快照之后发生的事」并进索引：新条目 + 新墓碑。
 *
 * rows 是 `seq > snapshot.watermarkSeq` 的节点行（已 parse）。墓碑**不按水位线**筛 ——
 * 墓碑行没有自己的 seq（它记的是被杀条目的 id），所以由调用方全量读进来。
 *
 * @param {object} index indexFromSnapshot 的产物（会被就地改）
 * @param {{rows?:Array<object>, tombstones?:Array<object>, tagTfWeight?:number}} [opts]
 * @returns {{added:number, killed:number, skippedTombstones:number, watermarkSeq:number}}
 */
export function applyTail(index, opts = {}) {
  const { tagTfWeight } = { ...BM25_DEFAULTS, ...opts };
  const rows = opts.rows ?? [];
  const tombstones = opts.tombstones ?? [];

  let added = 0;
  let watermarkSeq = index.watermarkSeq ?? 0;

  for (const it of rows) {
    const seq = seqOf(it?.id);
    if (!seq) continue; // 坏行不进索引，也不推进水位线
    if (index.lens.has(seq)) continue; // 已经被快照盖住（重复行/手改），不重复累加

    const doc = indexDoc(it, { tagTfWeight });
    index.lens.set(seq, doc.len);
    for (const [t, tf] of doc.tf) {
      let arr = index.postings.get(t);
      if (arr === undefined) {
        arr = [];
        index.postings.set(t, arr);
      }
      arr.push(seq, tf);
    }
    if (seq > watermarkSeq) watermarkSeq = seq;
    added += 1;
  }

  let killed = 0;
  let skippedTombstones = 0;
  for (const row of tombstones) {
    const seq = seqOf(row?.id);
    if (!seq || !index.lens.has(seq)) {
      skippedTombstones += 1; // 指向不存在的行：跳过并计数（doctor 会报）
      continue;
    }
    if (index.dead.has(seq)) continue;
    index.dead.add(seq);
    killed += 1;
  }

  index.watermarkSeq = watermarkSeq;
  recount(index);
  return { added, killed, skippedTombstones, watermarkSeq };
}

/**
 * 把快照原子写下去（tmp + rename，同目录）。写一半崩掉不会留下半个文件 ——
 * rename 在同一文件系统上是原子的，而「原地覆写」在断电时能留下任意长度的残骸。
 * @returns {string} 实际写入的字节数（人话：用来判断是不是写了个空文件）
 */
export function writeSnapshot(file, snap) {
  const text = JSON.stringify(snap);
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* 清理失败不该盖住真正的原因 */
    }
    throw e;
  }
  return Buffer.byteLength(text);
}

/** 读快照：文件不存在 → null（不是错误，是「该重建了」）。解析失败会抛，由调用方判 corrupt。 */
export function readSnapshot(file) {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** 快照的固定位置（`index/lexicon.json`） */
export const lexiconPathOf = (root) => join(root, 'index', 'lexicon.json');

/**
 * 读路径的全部逻辑：快照 → 重放 → （必要时）压缩。
 *
 * 纪律（§4.3.3④⑥ 与「压缩长在读路径上」）：
 *   - **写路径永不调用这里**。它只在 search / stat / doctor 这种读的地方跑。
 *   - 快照坏、版本不对、统计量不自洽 → 一律重建，**不修**、也不猜。
 *   - 压缩只是「把已经建好的索引原子落盘」，不额外读库、不持锁、不影响并发写下的行。
 *
 * @param {string} root
 * @param {object} cfg 合并后的配置
 * @param {{persist?:boolean, persistThreshold?:number, now?:Date}} [opts]
 * @returns {{index:object, source:'snapshot'|'rebuild', reason:string|null,
 *            watermarkSeq:number, from:number, replayed:object|null, compacted:boolean}}
 */
export function loadIndex(root, cfg = {}, opts = {}) {
  const persist = opts.persist ?? true;
  const threshold = opts.persistThreshold ?? PERSIST_THRESHOLD;
  const bm = bm25Options(cfg);
  const file = lexiconPathOf(root);

  const rebuild = (reason) => {
    // 调用方通常已经 loadLibrary 过一次（它需要 items 去取正文），别再读一遍
    const items = opts.items ?? loadLibrary(root).items;
    const index = buildIndex(items, bm);
    let saved = false;
    if (persist && index.size > threshold) {
      writeSnapshot(file, snapshotOf(index));
      saved = true;
    }
    return {
      index,
      source: 'rebuild',
      reason,
      watermarkSeq: index.watermarkSeq,
      from: index.watermarkSeq,
      replayed: null,
      compacted: saved,
    };
  };

  let snap = null;
  try {
    snap = readSnapshot(file);
  } catch {
    return rebuild('corrupt'); // 半截文件 / 手改坏：重建，不试图救
  }

  const status = lexiconStatus(snap, bm);
  if (status !== 'ok') return rebuild(status === 'missing' ? 'missing' : status);

  let index;
  try {
    index = indexFromSnapshot(snap, bm);
  } catch {
    return rebuild('inconsistent');
  }

  // ---- 重放：只碰快照之后发生的事 ----
  const from = index.watermarkSeq;
  const { rows } = readRowsAfter(root, REL.nodes, from);
  // ⚠ 这里必须用**生效**墓碑（revive 撤销过的不算），不能直接拿 tombstones.jsonl 的键。
  // 用原始文件的话，"标死 → 回滚 revive"之后重建说活的、重放说死的，
  // 结论取决于索引是重建的还是增量重放的 —— 这种分叉不会报错，只会让结论飘。
  const { ids: deadIds, bad: badTombs } = readEffectiveTombstones(root);
  const replayed = applyTail(index, {
    rows: rows.map((r) => r.data),
    tombstones: [...deadIds].map((id) => ({ id })),
    tagTfWeight: bm.tagTfWeight,
  });
  if (badTombs.length) replayed.badTombstones = badTombs.length;

  // ---- 压缩：重放攒出来的尾巴足够长了，就把手里这份（已经建好的）索引原子落盘 ----
  // 阈值取 max(500, 全库 10%)：小库的 10% 太小（20 条库写 3 条就想落盘），
  // 大库的 500 太小（十万条写 500 条只占 0.5%，落盘频率会高得离谱）。
  const floor = opts.compactFloor ?? Math.max(500, Math.floor(index.size * 0.1));
  let compacted = false;
  if (persist && index.size > threshold && replayed.watermarkSeq - from > floor) {
    writeSnapshot(file, snapshotOf(index));
    compacted = true;
  }

  return {
    index,
    source: 'snapshot',
    reason: null,
    watermarkSeq: index.watermarkSeq,
    from,
    replayed,
    compacted,
  };
}
