// test/architecture.test.mjs —— 三条封顶机械架构门禁（v1.6 架构引力）
//
// 严格只守 3 条绕不过去的硬红线（不含白名单破口、不把砍行数当 KPI）：
//   1. 文件级零循环依赖（附带“故意造环必红”负向自检，拒绝永远绿的假门禁）
//   2. 基础设施层不得反向引用领域/编排/服务/入口层
//   3. 4 个大文件行数棘轮只降不升（防新功能继续往巨石里硬塞）

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(REPO_ROOT, 'src');

/**
 * 基础设施层文件集合（只能依赖 Node 内置模块、第三方包或同层基础设施模块）。
 */
const INFRA_LAYER = new Set([
  'trace.mjs',
  'time.mjs',
  'lock.mjs',
  'text.mjs',
  'session-flags.mjs',
  'write-guard.mjs',
  'threats.mjs',
]);

/**
 * 大文件行数棘轮上限（只许减不许增）。
 */
const BIG_FILE_LINE_CEILINGS = Object.freeze({
  'bin/mem.mjs': 3175,
  'src/studio.mjs': 2280,
  'ui/index.html': 2090,
  'src/proxy.mjs': 1413,
});

const IMPORT_RE =
  /(?:^|\n)\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

/**
 * 提取单个 JS/MJS 文件中的所有相对静态/动态 import 目标（统一归一化为相对于 src/ 的路径）。
 */
function parseRelativeSrcImports(filePath) {
  const code = fs.readFileSync(filePath, 'utf8');
  const dir = path.dirname(filePath);
  const deps = [];
  for (const m of code.matchAll(IMPORT_RE)) {
    const spec = m[1] || m[2];
    if (!spec || !spec.startsWith('.')) continue;
    const resolved = path.resolve(dir, spec);
    const relFromSrc = path.relative(SRC_DIR, resolved).replace(/\\/g, '/');
    deps.push(relFromSrc);
  }
  return [...new Set(deps)];
}

/**
 * 构建 `src/*.mjs` 的文件级依赖图（仅追踪 src/ 内部文件）。
 */
function buildSrcGraph() {
  const files = fs
    .readdirSync(SRC_DIR)
    .filter((f) => f.endsWith('.mjs'))
    .sort();
  const fileSet = new Set(files);
  /** @type {Map<string, string[]>} */
  const graph = new Map();
  for (const f of files) {
    const rawDeps = parseRelativeSrcImports(path.join(SRC_DIR, f));
    graph.set(
      f,
      rawDeps.filter((d) => fileSet.has(d)),
    );
  }
  return graph;
}

/**
 * DFS 检测有向图中的所有环，返回环路径数组（如 ['a.mjs -> b.mjs -> a.mjs']）。
 * @param {Map<string, string[]>} graph
 * @returns {string[]}
 */
function findCycles(graph) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  const stack = [];
  const cycles = [];

  for (const node of graph.keys()) color.set(node, WHITE);

  function dfs(u) {
    color.set(u, GRAY);
    stack.push(u);
    for (const v of graph.get(u) || []) {
      const state = color.get(v) ?? WHITE;
      if (state === GRAY) {
        const idx = stack.indexOf(v);
        cycles.push([...stack.slice(idx), v].join(' -> '));
      } else if (state === WHITE) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, BLACK);
  }

  for (const node of graph.keys()) {
    if (color.get(node) === WHITE) dfs(node);
  }
  return cycles;
}

describe('机械架构门禁（三条封顶）', () => {
  it('负向自检：故意构造 A -> B -> C -> A 循环依赖时，环检测器必须报错（防假门禁）', () => {
    const fakeGraph = new Map([
      ['a.mjs', ['b.mjs']],
      ['b.mjs', ['c.mjs']],
      ['c.mjs', ['a.mjs']],
      ['d.mjs', []],
    ]);
    const cycles = findCycles(fakeGraph);
    assert.ok(cycles.length >= 1, '故意构造的环未被检出');
    assert.match(cycles[0], /a\.mjs -> b\.mjs -> c\.mjs -> a\.mjs/);
  });

  it('门禁 1：src/*.mjs 文件级依赖图必须零循环依赖', () => {
    const graph = buildSrcGraph();
    assert.ok(graph.size > 10, 'src/*.mjs 扫描结果异常偏少');
    const cycles = findCycles(graph);
    assert.deepEqual(cycles, [], `检测到文件级循环依赖：\n${cycles.join('\n')}`);
  });

  it('门禁 2：基础设施层模块不得反向引用领域/编排/服务层模块', () => {
    const violations = [];
    for (const infraFile of INFRA_LAYER) {
      const fullPath = path.join(SRC_DIR, infraFile);
      assert.ok(fs.existsSync(fullPath), `基础设施层文件缺失：src/${infraFile}`);
      const deps = parseRelativeSrcImports(fullPath);
      for (const dep of deps) {
        if (!INFRA_LAYER.has(dep)) {
          violations.push(`src/${infraFile} -> ${dep}`);
        }
      }
    }
    assert.deepEqual(
      violations,
      [],
      `基础设施层反向引用了上层模块（严禁开白名单）：\n${violations.join('\n')}`,
    );
  });

  it('门禁 3：4 个大文件行数棘轮只降不升（防巨石继续膨胀）', () => {
    const overflows = [];
    for (const [relPath, ceiling] of Object.entries(BIG_FILE_LINE_CEILINGS)) {
      const fullPath = path.join(REPO_ROOT, relPath);
      const lines = fs.readFileSync(fullPath, 'utf8').split(/\r?\n/).length;
      if (lines > ceiling) {
        overflows.push(`${relPath}: ${lines} lines > ceiling ${ceiling} (+${lines - ceiling})`);
      }
    }
    assert.deepEqual(
      overflows,
      [],
      `大文件行数突破棘轮上限，请将新增逻辑拆至独立模块：\n${overflows.join('\n')}`,
    );
  });
});
