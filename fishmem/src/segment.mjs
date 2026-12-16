// memorycore/src/segment.mjs —— 中文分词的唯一入口（封装 segmentit）
//
// 为什么单独一个文件而不是各处直接 import：
//   ① segmentit 是 CJS，ESM 下要 `import('segmentit')` 再取 `.default`，
//      这个形状很反直觉，散在各处迟早写错一次（本次已经踩过一次：`new Segment()` 报
//      "not a constructor"，因为 Segment 在 m.default 上）。
//   ② 词典加载有一次性成本（约 200ms），必须**单例**，不能每个调用点新建
//   ③ 将来换分词器（jieba / pkuseg）只改这里，调用方不动
//
// 依赖说明（2026-11-28 新增，打破了 memorycore 原「零依赖」的设计）：
//   主人的要求是「用中文词典标注」+「多级权重做语境语义查询」，
//   零依赖做不到词性标注（自己写词典等于重做一个分词器）。
//   segmentit 是纯 JS、无原生编译、词表内置，是这个需求下最轻的选择。
//   **如果将来要恢复零依赖，唯一需要改的就是这个文件** —— 其他模块只认 `segment()`
//   返回的 `{w, p}` 形状。

let _seg = null;
let _loading = null;

/**
 * 拿分词器单例。首次调用会加载词典（约 200ms），之后复用。
 * @returns {Promise<{doSegment:(text:string)=>Array<{w:string,p:number}>}>}
 */
export async function getSegmenter() {
  if (_seg) return _seg;
  if (_loading) return _loading;
  _loading = (async () => {
    const m = await import('segmentit');
    const lib = m.default ?? m;
    const seg = new lib.Segment();
    lib.useDefault(seg);
    _seg = seg;
    return seg;
  })();
  return _loading;
}

/**
 * 同步分词（要求分词器已就绪）。给同步路径用（如 retrieve 内部）。
 * 未就绪时返回 null —— 调用方要能接受"这轮没词性"，不能因为分词没加载就抛。
 */
export function segmentSync(text) {
  if (!_seg) return null;
  return _seg.doSegment(text ?? '');
}

/** 预加载。bin/mem.mjs 启动时调一次，之后同步路径就有词性可用。 */
export async function warmUp() {
  await getSegmenter();
  return true;
}

/** 分词器是否已就绪 */
export function isReady() {
  return _seg !== null;
}

/**
 * 把 segmentit 的 `{w, p}` 转成 memorycore 内部的片段口径
 * （与 cooccur.toSequence 一致：ASCII 词整段、CJK 单字）。
 *
 * 为什么不直接用 segmentit 的词：BM25 索引是按 2-gram 建的，
 * 查询侧如果按"词"匹配，两边口径不一致 —— `额度` 整词在索引里没有对应 token。
 * 所以词性只用来**定级**，实际匹配仍走原来的 2-gram。
 */
export function segmentsToPieces(tokens) {
  const out = [];
  for (const t of tokens ?? []) {
    out.push({ w: t.w, level: undefined, p: t.p });
  }
  return out;
}
