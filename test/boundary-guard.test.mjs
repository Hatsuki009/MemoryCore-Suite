// test/boundary-guard.test.mjs —— Monorepo 器官物理边界门禁测试
//
// 目的：确保 MemoryCore-Suite 内嵌的各个子包（memorycore / modelhub / context-governor /
// im-gateway / strategy-router / affect-organ / corpus-organ）在逻辑上严格遵守独立包边界：
// 任何子包的 src/ 或 bin/ 禁止通过静态相对路径（../..）越出自身包根目录导入其他模块内部源码。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const ORGAN_PACKAGES = [
  'memorycore',
  'modelhub',
  'context-governor',
  'im-gateway',
  'strategy-router',
  'affect-organ',
  'corpus-organ',
];

const STATIC_IMPORT_RE = /(?:^|\r?\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.\.?\/[^'"]+)['"]/g;

function walkJsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkJsFiles(full, out);
    } else if (entry.isFile() && /\.(?:mjs|js|cjs)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('MemoryCore-Suite 器官模块物理边界门禁', () => {
  it('所有器官子包均有独立 package.json 且 src/ 与 bin/ 零跨包静态相对路径导入', () => {
    const violations = [];

    for (const pkgName of ORGAN_PACKAGES) {
      const pkgRoot = path.resolve(SUITE_ROOT, pkgName);
      assert.ok(fs.existsSync(path.join(pkgRoot, 'package.json')), `${pkgName} 缺少独立 package.json`);

      const files = [
        ...walkJsFiles(path.join(pkgRoot, 'src')),
        ...walkJsFiles(path.join(pkgRoot, 'bin')),
      ];

      for (const file of files) {
        const text = fs.readFileSync(file, 'utf8');
        STATIC_IMPORT_RE.lastIndex = 0;
        let match;
        while ((match = STATIC_IMPORT_RE.exec(text)) !== null) {
          const spec = match[1];
          const resolved = path.resolve(path.dirname(file), spec);
          const relFromPkg = path.relative(pkgRoot, resolved);
          if (relFromPkg.startsWith('..') || path.isAbsolute(relFromPkg)) {
            violations.push({
              package: pkgName,
              file: path.relative(SUITE_ROOT, file),
              importSpecifier: spec,
              resolvedTarget: path.relative(SUITE_ROOT, resolved),
            });
          }
        }
      }
    }

    assert.deepEqual(
      violations,
      [],
      `检测到跨包静态导入越界，请改为通过 /api/v1/organ/* HTTP 协议、包名导出或可选动态加载：\n${JSON.stringify(violations, null, 2)}`,
    );
  });
});
