#!/usr/bin/env node
// 把旧版与 Suite 候选版从 Suite git 历史物化到显式隔离目录（不写源码台账）。
// 旧版 = b3f7add + 旧版治理增量.patch；Suite = 候选提交。两条代码树均安装最小运行依赖。

import { createHash } from 'node:crypto';
import { execFileSync, execSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITE_ROOT = resolve(HERE, '../../..');
const VERSIONS = JSON.parse(readFileSync(join(HERE, 'versions.json'), 'utf8'));

function parseArgs(argv) {
  const out = { out: '', suiteRepo: SUITE_ROOT, oldCommit: '', suiteCommit: '', patch: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => argv[++i] ?? '';
    if (a === '--out') out.out = take();
    else if (a.startsWith('--out=')) out.out = a.slice('--out='.length);
    else if (a === '--suite-repo') out.suiteRepo = take();
    else if (a.startsWith('--suite-repo=')) out.suiteRepo = a.slice('--suite-repo='.length);
    else if (a === '--old-commit') out.oldCommit = take();
    else if (a.startsWith('--old-commit=')) out.oldCommit = a.slice('--old-commit='.length);
    else if (a === '--suite-commit') out.suiteCommit = take();
    else if (a.startsWith('--suite-commit=')) out.suiteCommit = a.slice('--suite-commit='.length);
    else if (a === '--patch') out.patch = take();
    else if (a.startsWith('--patch=')) out.patch = a.slice('--patch='.length);
    else if (a === '--help' || a === '-h') {
      process.stdout.write('用法：node prepare-versions.mjs --out <新目录> [--suite-repo <path>] [--old-commit <sha>] [--suite-commit <sha>] [--patch <file>]\n');
      process.exit(0);
    } else {
      throw new Error(`未知参数：${a}`);
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.out) {
  process.stderr.write('必须提供 --out <新目录>（应位于 C 批次隔离运行目录内）\n');
  process.exit(2);
}
const outDir = resolve(args.out);
const suiteRepo = resolve(args.suiteRepo);
const oldCommit = args.oldCommit || VERSIONS.old.suiteHistoryCommit;
const suiteCommit = args.suiteCommit || VERSIONS.suite.candidateCommit;
const patchPath = resolve(args.patch || resolve(suiteRepo, VERSIONS.old.patch));

for (const forbidden of [resolve(suiteRepo, 'memorycore/memory'), resolve(suiteRepo, '../fishmem/memory')]) {
  if (outDir.toLowerCase() === forbidden.toLowerCase() || outDir.toLowerCase().startsWith(`${forbidden.toLowerCase()}${sep}`)) {
    process.stderr.write(`拒绝写入生产记忆目录：${outDir}\n`);
    process.exit(2);
  }
}
if (existsSync(outDir)) {
  if (readdirSync(outDir).length > 0) {
    process.stderr.write(`目标目录已存在且非空，拒绝覆盖：${outDir}\n`);
    process.exit(2);
  }
} else {
  mkdirSync(outDir, { recursive: true });
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function listGitTree(commit) {
  const raw = execFileSync('git', ['-C', suiteRepo, 'ls-tree', '-r', '-z', '--full-tree', commit], {
    timeout: 120_000,
    maxBuffer: 256 * 1024 * 1024,
  });
  return raw.toString('utf8').split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, object] = line.slice(0, tab).split(' ');
    return { mode, type, object, path: line.slice(tab + 1) };
  });
}

function gitBlobSha1(buffer) {
  return createHash('sha1')
    .update(`blob ${buffer.length}\0`)
    .update(buffer)
    .digest('hex');
}

function collectMaterializedFiles(root, rel = '') {
  const files = [];
  const from = rel ? join(root, rel) : root;
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      files.push(...collectMaterializedFiles(root, nextRel));
    } else {
      files.push(nextRel);
    }
  }
  return files;
}

function verifyGitTree(commit, dest, templatePaths) {
  const entries = listGitTree(commit);
  if (entries.some((entry) => entry.type !== 'blob')) {
    throw new Error(`固定树 ${commit} 含非普通文件条目，拒绝继续校验`);
  }
  const expected = new Map(entries.map((entry) => [entry.path, entry.object]));
  const actualPaths = collectMaterializedFiles(dest);
  const actualSet = new Set(actualPaths);
  const missingPaths = entries.map((entry) => entry.path).filter((path) => !actualSet.has(path));
  const extraPaths = actualPaths.filter((path) => !expected.has(path));
  const contentMismatches = [];
  let verifiedPaths = 0;
  for (const entry of entries) {
    if (!actualSet.has(entry.path)) continue;
    const buffer = readFileSync(join(dest, ...entry.path.split('/')));
    const actualObject = gitBlobSha1(buffer);
    if (actualObject !== entry.object) {
      contentMismatches.push({
        path: entry.path,
        expectedGitBlobSha1: entry.object,
        actualGitBlobSha1: actualObject,
      });
      continue;
    }
    verifiedPaths += 1;
  }
  const templateFingerprints = {};
  for (const relPath of templatePaths) {
    const expectedObject = expected.get(relPath) || null;
    const abs = join(dest, ...relPath.split('/'));
    const present = existsSync(abs);
    templateFingerprints[relPath] = {
      present,
      expectedGitBlobSha1: expectedObject,
      sha256: present ? sha256File(abs) : null,
      matchesGitTree: present && gitBlobSha1(readFileSync(abs)) === expectedObject,
    };
  }
  const treeComplete = expected.size === entries.length
    && missingPaths.length === 0
    && extraPaths.length === 0
    && contentMismatches.length === 0
    && verifiedPaths === entries.length;
  const templatesComplete = templatePaths.every((relPath) => templateFingerprints[relPath]?.matchesGitTree === true);
  return {
    commit,
    method: 'git-read-tree+checkout-index (独立 GIT_INDEX_FILE)',
    expectedPaths: entries.length,
    actualPaths: actualPaths.length,
    verifiedPaths,
    missingPaths,
    extraPaths,
    contentMismatches,
    treeComplete,
    templatePaths: [...templatePaths],
    templateFingerprints,
    templatesComplete,
    verifiedBeforeDependencies: true,
  };
}

function checkoutGitTree(commit, dest) {
  mkdirSync(dest, { recursive: true });
  const tempIndex = join(outDir, `.git-index-${commit.slice(0, 8)}-${process.pid}-${Date.now()}`);
  rmSync(tempIndex, { force: true });
  const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
  const byteExactGit = (...argsList) => execFileSync(
    'git',
    ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf', '-c', 'core.safecrlf=false', '-C', suiteRepo, ...argsList],
    { encoding: 'utf8', timeout: 120_000, maxBuffer: 256 * 1024 * 1024, env },
  );
  try {
    byteExactGit('read-tree', commit);
    const prefix = `${resolve(dest).replace(/\\/g, '/').replace(/\/+$/, '')}/`;
    byteExactGit('checkout-index', '--all', `--prefix=${prefix}`);
  } finally {
    rmSync(tempIndex, { force: true });
  }
}

function installMinimalDeps(cwd) {
  const env = { ...process.env };
  // 保留本机既有 npm 缓存位置；只需零依赖的 segmentit 运行依赖。
  const cmd = 'npm.cmd ci --ignore-scripts --omit=dev --no-audit --no-fund';
  const out = execSync(cmd, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 180_000,
    windowsHide: true,
  });
  return out.split(/\r?\n/).filter(Boolean).slice(-3);
}

if (!existsSync(patchPath)) {
  process.stderr.write(`找不到旧版治理补丁：${patchPath}\n`);
  process.exit(2);
}
const patchSha = sha256File(patchPath);
if (patchSha.toLowerCase() !== VERSIONS.old.patchSha256.toLowerCase()) {
  process.stderr.write(`旧版治理补丁 SHA-256 不符：期望 ${VERSIONS.old.patchSha256}，实际 ${patchSha}\n`);
  process.exit(2);
}

const oldDir = join(outDir, 'old-src');
const suiteDir = join(outDir, 'suite-src');
const suiteIndexPath = join(suiteRepo, '.git', 'index');
const sourceIndexBefore = existsSync(suiteIndexPath) ? sha256File(suiteIndexPath) : null;

try {
  checkoutGitTree(oldCommit, oldDir);
  checkoutGitTree(suiteCommit, suiteDir);
} catch (error) {
  process.stderr.write(`固定 Git 树物化失败：${error?.message ?? error}\n`);
  process.exit(1);
}
const sourceIndexAfter = existsSync(suiteIndexPath) ? sha256File(suiteIndexPath) : null;
const oldPaths = verifyGitTree(oldCommit, oldDir, [
  'fishmem/memory.example/.gitignore',
  'fishmem/memory.example/00-永久.md',
  'fishmem/memory.example/logs/.gitkeep',
  'fishmem/memory.example/work/current-task.md',
]);
const suitePaths = verifyGitTree(suiteCommit, suiteDir, [
  'memorycore/memory.example/.gitignore',
  'memorycore/memory.example/00-永久.md',
  'memorycore/memory.example/logs/.gitkeep',
  'memorycore/memory.example/work/current-task.md',
  '入口.html',
]);
if (!oldPaths.treeComplete || !suitePaths.treeComplete) {
  process.stderr.write(`固定 Git 树逐文件校验失败：old=${oldPaths.treeComplete} suite=${suitePaths.treeComplete}\n`);
  process.exit(1);
}
if (!oldPaths.templatesComplete || !suitePaths.templatesComplete) {
  process.stderr.write('模板路径或指纹校验失败，拒绝继续初始化\n');
  process.exit(1);
}

// 旧版补丁：两条默认地址由 3739 改为 3737（与当前磁盘旧源码口径一致）。
execFileSync('git', ['apply', '--whitespace=nowarn', patchPath], {
  cwd: oldDir,
  encoding: 'utf8',
  timeout: 30_000,
});

const oldDeps = installMinimalDeps(join(oldDir, VERSIONS.old.memoryCoreSubdir));
const suiteDeps = installMinimalDeps(suiteDir);

const oldGovernorBin = join(oldDir, VERSIONS.old.governorSubdir, 'bin/context-governor.mjs');
const oldGovernorClient = join(oldDir, VERSIONS.old.governorSubdir, 'src/assemble-client.mjs');
const suiteGovernorBin = join(suiteDir, 'context-governor/bin/context-governor.mjs');
const suiteGovernorClient = join(suiteDir, 'context-governor/src/assemble-client.mjs');
const oldBinText = readFileSync(oldGovernorBin, 'utf8');
const oldClientText = readFileSync(oldGovernorClient, 'utf8');
const suiteBinText = readFileSync(suiteGovernorBin, 'utf8');
const suiteClientText = readFileSync(suiteGovernorClient, 'utf8');
const previous = suiteCommit === VERSIONS.suite.previousCommit;
const expectedPort = previous ? 3739 : VERSIONS.suite.expectedDefaultAssemblePort;
const expectedUrl = 'http://127.0.0.1:' + expectedPort + '/api/v1/organ/assemble_request';
const checks = {
  oldMemoryCoreEntry: existsSync(join(oldDir, VERSIONS.old.memoryCoreSubdir, 'bin/mem-ui.mjs')),
  oldGovernorEntry: existsSync(oldGovernorBin),
  suiteEntry: existsSync(join(suiteDir, 'suite.mjs')),
  suiteGovernorEntry: existsSync(suiteGovernorBin),
  oldDefaultAssemblePort3737:
    oldBinText.includes('http://127.0.0.1:3737/api/v1/organ/assemble_request')
    && oldClientText.includes("DEFAULT_ASSEMBLE_URL = 'http://127.0.0.1:3737/api/v1/organ/assemble_request'"),
  suiteDefaultAssembleUrl:
    suiteClientText.includes("DEFAULT_ASSEMBLE_URL = '" + expectedUrl + "'")
    && (previous ? suiteBinText.includes(expectedUrl) : suiteBinText.includes('|| DEFAULT_ASSEMBLE_URL')),
  oldSegmentit: existsSync(join(oldDir, VERSIONS.old.memoryCoreSubdir, 'node_modules/segmentit')),
  suiteSegmentit: existsSync(join(suiteDir, 'node_modules/segmentit')),
  oldGitTreeVerified: oldPaths.treeComplete,
  suiteGitTreeVerified: suitePaths.treeComplete,
  oldTemplatesVerified: oldPaths.templatesComplete,
  suiteTemplatesVerified: suitePaths.templatesComplete,
  sourceIndexUnchanged: sourceIndexBefore === sourceIndexAfter,
};
const ok = Object.values(checks).every(Boolean);
const record = {
  ok,
  outDir,
  suiteRepo,
  old: {
    commit: oldCommit,
    codePath: oldDir,
    memoryCorePath: join(oldDir, VERSIONS.old.memoryCoreSubdir),
    governorPath: join(oldDir, VERSIONS.old.governorSubdir),
    patch: patchPath,
    patchSha256: patchSha,
  },
  suite: {
    candidateCommit: suiteCommit,
    codePath: suiteDir,
  },
  materialization: {
    encoding: 'utf8-git-tree',
    sourceIndexUnchanged: sourceIndexBefore === sourceIndexAfter,
    sourceIndexBeforeSha256: sourceIndexBefore,
    sourceIndexAfterSha256: sourceIndexAfter,
    old: oldPaths,
    suite: suitePaths,
  },
  checks,
  dependencyInstall: { old: oldDeps, suite: suiteDeps },
};
writeFileSync(join(outDir, 'prepared.json'), `${JSON.stringify(record, null, 2)}\n`, 'utf8');
process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
process.exit(ok ? 0 : 1);
