// 名词网络扩散：从查询里的名词出发，沿边扩散找相关记忆（2026-11-28）
//
// 主人给的模型是「物流网络」：
//   「根据名词锁定，加上发散搜寻，应该能快速找到需要的内容，
//     而发散路线可以采用[路径权重]，类似物流网络的路程远近表示名词两者之间的关联度，
//     发散也就是能够跑[多线程]，效率肯定远大于单线程」
//
// 所以这里是**加权最短路**的一个简化版：
//   · 从查询里的名词作为起点（距离 0）
//   · 沿边走到邻居，代价 = 边的平均距离（avgDist，越小越亲）
//   · 走到某个名词的"路程" = 累积代价
//   · 路程越短，说明它和查询越相关
//   · 只走 N 跳（默认 2），避免扩散到全图
//
// 为什么不直接用 BFS（跳数）：跳数忽略边的远近。
//   `dsh ↔ purge`（距离 4）和 `dsh ↔ 某个偶然挨着的词`（距离 12）都算"一跳"，
//   但它们的关系强度差 3 倍。加权之后 4 比 12 先出，符合"路程越短关系越近"。
//
// 为什么不跑真多线程：Node 单线程，但这层是纯内存图遍历，2 跳以内的量级很小
//   （每个起点平均 5 个邻居，2 跳 25 个），毫秒级。真要并行得用 worker_threads，
//   而通信开销会盖过收益。主人的"多线程"意图我理解为"多路径同时扩散"，这里用
//   一次 BFS 同时展开所有起点来满足 —— 效果等价，代价更低。

import fs from 'node:fs';

/**
 * 加载网络。
 * @param {'cjk'|'ascii'} kind
 * @returns {{nodes: Map<string, {docs:number, edges: Array<{to:string,count:number,avgDist:number}>}>, totalDocs:number}}
 */
export function loadNetwork(libDir, kind = 'cjk') {
  const file = `${libDir}/network-${kind}.json`;
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const nodes = new Map();
  for (const n of raw.nodes ?? []) nodes.set(n.n, { docs: n.docs ?? 0, edges: n.edges ?? [] });
  return { nodes, totalDocs: raw.totalDocs ?? 0 };
}

/**
 * 从一组起点名词扩散，返回「名词 -> 路程」的映射。
 *
 * @param {{nodes: Map}} net
 * @param {string[]} seeds 起点名词（查询里抽出来的）
 * @param {object} [opts]
 * @param {number} [opts.maxHops] 最多走几跳，默认 2
 * @param {number} [opts.maxDist] 累计路程上限，默认 30（超过就认为不相关）
 * @param {number} [opts.maxNodes] 最多返回多少个名词，默认 200
 * @returns {Map<string, {dist:number, hops:number, via:string}>}
 */
export function spread(net, seeds, opts = {}) {
  const maxHops = opts.maxHops ?? 2;
  const maxDist = opts.maxDist ?? 30;
  const maxNodes = opts.maxNodes ?? 200;

  const best = new Map(); // name -> {dist, hops, via}
  // 起点入队（小顶堆的简化：用数组 + 每次取最小，因为规模小）
  const queue = [];
  for (const s of seeds) {
    if (!net.nodes.has(s)) continue;
    best.set(s, { dist: 0, hops: 0, via: s });
    queue.push({ name: s, dist: 0, hops: 0, via: s });
  }

  // Dijkstra（边权为正）
  while (queue.length && best.size < maxNodes) {
    // 取当前路程最小的（规模小，线性扫足够）
    let mi = 0;
    for (let i = 1; i < queue.length; i++) if (queue[i].dist < queue[mi].dist) mi = i;
    const cur = queue.splice(mi, 1)[0];
    if (cur.hops >= maxHops) continue;
    // 已过期（找到了更短的）
    const known = best.get(cur.name);
    if (known && cur.dist > known.dist + 1e-9) continue;

    const node = net.nodes.get(cur.name);
    if (!node) continue;
    for (const e of node.edges) {
      const nd = cur.dist + e.avgDist;
      if (nd > maxDist) continue;
      const prev = best.get(e.to);
      if (prev && prev.dist <= nd + 1e-9) continue;
      best.set(e.to, { dist: nd, hops: cur.hops + 1, via: cur.name });
      queue.push({ name: e.to, dist: nd, hops: cur.hops + 1, via: cur.name });
    }
  }
  best.delete(seeds[0]); // 起点自己不算"扩散到的"
  return best;
}

/**
 * 把扩散结果转成「节点 id -> 相关度权重」。
 *
 * 怎么把名词映射回记忆：
 *   记忆的 tags 里有标签，正文里有名词。这里只用**正文包含**判断 ——
 *   因为 tags 是人工打的、可能和正文不一致，而名词网络本身就是从正文建的。
 *
 * @param {Array<{id:string,text:string}>} docs
 * @param {Map<string, {dist:number}>} spreadResult spread() 的输出
 * @param {object} [opts]
 * @param {number} [opts.maxHits] 最多命中多少条记忆
 * @returns {Map<string, number>} id -> 权重(0~1)，路程越短权重越高
 */
export function spreadToDocs(docs, spreadResult, opts = {}) {
  const maxHits = opts.maxHits ?? 300;
  const out = new Map();
  // 路程归一化：最短路程 → 权重 1，maxDist 处 → 权重 0
  const dists = [...spreadResult.values()].map((v) => v.dist);
  if (!dists.length) return out;
  const minD = Math.min(...dists);
  const maxD = Math.max(...dists);
  const span = Math.max(1e-6, maxD - minD);

  // 按路程从近到远处理，近的权重高
  const ordered = [...spreadResult.entries()].sort((a, b) => a[1].dist - b[1].dist);
  for (const [noun, info] of ordered) {
    if (out.size >= maxHits) break;
    const w = 1 - (info.dist - minD) / span; // 1 → 0
    for (const d of docs) {
      if (out.has(d.id)) continue; // 已经被更近的名词命中过，不再降权
      if (d.text && d.text.includes(noun)) out.set(d.id, Number(w.toFixed(4)));
      if (out.size >= maxHits) break;
    }
  }
  return out;
}
