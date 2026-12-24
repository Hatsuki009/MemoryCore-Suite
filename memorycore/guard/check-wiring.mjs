#!/usr/bin/env node
// memorycore / guard/check-wiring.mjs —— 孤岛导出、死 import 与脏备份静态守卫
//
// 目的（解决真相页暴露的「349 条测试全绿，但功能在生产代码零调用」问题）：
//   1. 揪出「被 test/ 测试，但生产代码（src/bin/plugin）零调用、且本模块也未自用」的导出；
//   2. 揪出 bin/ 与 plugin/lib/ 里的死 import（例如 import 了 markReferenced 却零调用）；
//   3. 揪出混在 src/ 与 plugin/lib/ 里的 *.bak* 备份残留文件。
//
// 纪律：
//   · 完全只读、零副作用、不触碰 memory/ 数据目录
//   · 退出码：0 = 通过；1 = 发现未治理问题
//
// 用法：
//   node guard/check-wiring.mjs
//   node guard/check-wiring.mjs --json

import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARD_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(GUARD_DIR, '..');
const AS_JSON = process.argv.includes('--json');

/**
 * 经总工显式豁免的「仅测试使用」导出白名单（key = `src/<file>#<exportName>`）。
 *
 * 规则：
 *   - 任何新出现的“只被测试用、生产不可达”导出默认报警，不得静默放过。
 *   - 只有具备明确架构理由的导出才可登记于此，且必须写明原因。
 *   - ⚠ `src/inject.mjs#dedupeItems` 刻意不列入白名单 —— 它必须在生产注入链路真正接线。
 */
const ALLOWED_TEST_ONLY = new Map([
  ['src/inject.mjs#filterRepeatWindow', '保留给不可变消息历史适配器按 session 使用；严禁直接接进每轮重拼的 systemPrompt.context'],
  ['src/inject.mjs#recentWindowIds', '同 filterRepeatWindow，随不可变历史链路按需启用'],
  ['src/bm25.mjs#scoreAll', '倒排索引等价性验证的参照实现（test/index.test.mjs 对照基准）'],
  ['src/index.mjs#candidatesOf', '倒排索引底层调试/测试辅助导出'],
  ['src/score.mjs#weightsSum', '权重归一化守卫辅助函数（test/score.test.mjs 专用）'],
  ['src/lock.mjs#withLock', '锁包装辅助（当前生产显式 acquireLock/releaseLock 配对）'],
  ['src/nouns.mjs#learnNouns', '离线名词网络实验工具导出（归 tools/ 使用）'],
  ['src/retrieve.mjs#filterAlive', '纯函数零件导出（生产在 retrieve 主循环内联判断 it.dead）'],
  ['src/text.mjs#isHardToken', '硬标识判定纯函数零件导出（由 text.test.mjs 覆盖边界正则）'],
  ['src/usegate.mjs#markReferenced', '总工裁决暂留（2026-12-02）：待 P1 成本/有用率账本与异步引用归因规格落地后统一接线，保留 API 与 6 条单测'],
  ['src/persona-v2.mjs#applyPersonaBudget', 'Persona v2 预算裁切纯函数导出（由 test/persona-v2.test.mjs 覆盖单测）'],
]);

function listFiles(dir, extFilter) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => extFilter(f))
    .sort()
    .map((f) => join(dir, f));
}

function stripComments(code) {
  // 简易剥离单行/块注释（保留字符串内容与换行结构，避免把注释里的词当成调用）
  return code
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_, p1) => p1);
}

function parseExports(code) {
  const clean = stripComments(code);
  const names = new Set();
  const reDecl = /\bexport\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let m;
  while ((m = reDecl.exec(clean)) !== null) names.add(m[1]);

  const reList = /\bexport\s*\{([^}]+)\}/g;
  while ((m = reList.exec(clean)) !== null) {
    for (const part of m[1].split(',')) {
      const s = part.trim();
      if (!s) continue;
      const asMatch = /\bas\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(s);
      const id = asMatch ? asMatch[1] : s.split(/\s+/)[0];
      if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(id) && id !== 'default') names.add(id);
    }
  }
  return [...names];
}

function countWord(text, word) {
  const re = new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g');
  const m = text.match(re);
  return m ? m.length : 0;
}

function findDeadImports(filePaths) {
  const dead = [];
  for (const fp of filePaths) {
    const raw = readFileSync(fp, 'utf8');
    const clean = stripComments(raw);
    const reImport = /\bimport\s*\{([^}]+)\}\s*from\s*['"][^'"]+['"]\s*;?/g;
    let m;
    while ((m = reImport.exec(clean)) !== null) {
      const fullStmt = m[0];
      const specBody = m[1];
      const lineNo = clean.slice(0, m.index).split('\n').length;
      const withoutThisImport = clean.slice(0, m.index) + ' '.repeat(fullStmt.length) + clean.slice(m.index + fullStmt.length);

      for (const part of specBody.split(',')) {
        const s = part.trim();
        if (!s) continue;
        const asMatch = /^([A-Za-z_$][A-Za-z0-9_$]*)\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(s);
        const localName = asMatch ? asMatch[2] : s;
        if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(localName)) continue;
        if (countWord(withoutThisImport, localName) === 0) {
          dead.push({
            file: relative(PKG_ROOT, fp).replace(/\\/g, '/'),
            line: lineNo,
            symbol: localName,
          });
        }
      }
    }
  }
  return dead;
}

function scanBakFiles() {
  const dirs = [join(PKG_ROOT, 'src'), join(PKG_ROOT, 'plugin', 'lib')];
  const found = [];
  for (const d of dirs) {
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d)) {
      if (/\.bak/i.test(f)) {
        found.push(relative(PKG_ROOT, join(d, f)).replace(/\\/g, '/'));
      }
    }
  }
  return found.sort();
}

function runCheck() {
  const srcFiles = listFiles(join(PKG_ROOT, 'src'), (f) => f.endsWith('.mjs') && !/\.bak/i.test(f));
  const binFiles = listFiles(join(PKG_ROOT, 'bin'), (f) => f.endsWith('.mjs') && !/\.bak/i.test(f));
  const pluginLibFiles = listFiles(join(PKG_ROOT, 'plugin', 'lib'), (f) => (f.endsWith('.js') || f.endsWith('.mjs')) && !/\.bak/i.test(f));
  const prodFiles = [...srcFiles, ...binFiles, ...pluginLibFiles];

  const testFiles = [
    ...listFiles(join(PKG_ROOT, 'test'), (f) => f.endsWith('.test.mjs')),
    ...(existsSync(join(PKG_ROOT, 'plugin', 'selftest.mjs')) ? [join(PKG_ROOT, 'plugin', 'selftest.mjs')] : []),
  ];

  const prodClean = new Map(prodFiles.map((fp) => [fp, stripComments(readFileSync(fp, 'utf8'))]));
  const testClean = new Map(testFiles.map((fp) => [fp, stripComments(readFileSync(fp, 'utf8'))]));

  const deadImports = findDeadImports([...binFiles, ...pluginLibFiles]);
  const bakFiles = scanBakFiles();

  const unallowedTestOnly = [];
  const allowedTestOnly = [];

  for (const sf of srcFiles) {
    const rel = relative(PKG_ROOT, sf).replace(/\\/g, '/');
    const code = prodClean.get(sf);
    const exportsList = parseExports(code);

    for (const sym of exportsList) {
      // 是否被其它生产文件引用（词边界）
      let otherProdRefs = 0;
      for (const [pf, pCode] of prodClean) {
        if (pf === sf) continue;
        otherProdRefs += countWord(pCode, sym);
      }
      if (otherProdRefs > 0) continue;

      // 是否在本模块内部有除声明外的自用（总出现次数 > 1）
      const selfCount = countWord(code, sym);
      if (selfCount > 1) continue;

      // 是否被测试文件引用
      const hitTests = [];
      for (const [tf, tCode] of testClean) {
        if (countWord(tCode, sym) > 0) {
          hitTests.push(relative(PKG_ROOT, tf).replace(/\\/g, '/'));
        }
      }
      if (!hitTests.length) continue;

      const key = `${rel}#${sym}`;
      const record = { key, file: rel, symbol: sym, tests: hitTests };
      if (ALLOWED_TEST_ONLY.has(key)) {
        allowedTestOnly.push({ ...record, reason: ALLOWED_TEST_ONLY.get(key) });
      } else {
        unallowedTestOnly.push(record);
      }
    }
  }

  const ok = deadImports.length === 0 && bakFiles.length === 0 && unallowedTestOnly.length === 0;
  return {
    ok,
    checked: {
      srcFiles: srcFiles.length,
      prodFiles: prodFiles.length,
      testFiles: testFiles.length,
    },
    bakFiles,
    deadImports,
    unallowedTestOnly,
    allowedTestOnly,
  };
}

const report = runCheck();

if (AS_JSON) {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} else {
  console.log(`check-wiring: ${report.ok ? 'PASS' : 'FAIL'} (src=${report.checked.srcFiles}, prod=${report.checked.prodFiles}, test=${report.checked.testFiles})`);
  if (report.bakFiles.length) {
    console.log(`\n[FAIL] 源码目录残留备份文件 (${report.bakFiles.length}):`);
    for (const f of report.bakFiles) console.log(`  - ${f}`);
  }
  if (report.deadImports.length) {
    console.log(`\n[FAIL] 生产入口存在死 import (${report.deadImports.length}):`);
    for (const d of report.deadImports) console.log(`  - ${d.file}:${d.line} -> ${d.symbol}`);
  }
  if (report.unallowedTestOnly.length) {
    console.log(`\n[FAIL] 被测试但生产零调用的孤岛导出 (${report.unallowedTestOnly.length}):`);
    for (const u of report.unallowedTestOnly) console.log(`  - ${u.key} (tests: ${u.tests.join(', ')})`);
  }
  if (report.allowedTestOnly.length) {
    console.log(`\n[INFO] 已登记豁免的仅测试导出 (${report.allowedTestOnly.length}):`);
    for (const a of report.allowedTestOnly) console.log(`  - ${a.key}：${a.reason}`);
  }
}

process.exit(report.ok ? 0 : 1);
