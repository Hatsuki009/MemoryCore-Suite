// @ts-check
// scripts/typecheck.mjs —— 零依赖静态自检：语法可解析 + 相对导入均可解析。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TARGET_DIRS = ['src', 'bin', 'scripts', 'test'];
const IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](\.[^'"]+)['"]/g;

/**
 * @param {string} dir
 * @returns {string[]}
 */
function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p));
    else if (entry.isFile() && /\.(?:mjs|js)$/.test(entry.name)) out.push(p);
  }
  return out;
}

const files = TARGET_DIRS.flatMap((d) => walk(path.join(ROOT, d)));
const failures = [];
let importCount = 0;

for (const file of files) {
  const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (check.status !== 0) {
    failures.push(`${path.relative(ROOT, file)}: 语法检查失败\n${check.stderr || ''}`);
    continue;
  }
  const source = fs.readFileSync(file, 'utf8');
  for (const match of source.matchAll(IMPORT_RE)) {
    importCount += 1;
    const spec = match[1];
    const resolved = path.resolve(path.dirname(file), spec);
    const candidates = [resolved, `${resolved}.mjs`, path.join(resolved, 'index.mjs')];
    if (!candidates.some((c) => fs.existsSync(c))) {
      failures.push(`${path.relative(ROOT, file)}: 无法解析相对导入 ${spec}`);
    }
  }
}

if (failures.length) {
  console.error(`typecheck FAILED: ${failures.length} error(s)`);
  for (const f of failures) console.error(`- ${f}`);
  process.exit(1);
}

console.log(`typecheck OK: 0 errors, ${files.length} files, ${importCount} relative imports resolved.`);
