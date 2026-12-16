#!/usr/bin/env node
// 卡 C 负例测试：通过真实 CLI 验证目录/端口/URL 拒绝、既有实例复用拒绝及失败清理。

import { execFileSync, spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  RESERVED_PRODUCTION_PORTS,
  isSameOrInside,
  realpathLoose,
} from './lib/guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITE_REPO = resolve(HERE, '../../..');
const REPLAY = join(HERE, 'replay.mjs');

function parseArgs(argv) {
  const out = { workDir: '', out: '', codeDir: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const take = () => argv[++i] ?? '';
    if (arg === '--work-dir') out.workDir = take();
    else if (arg.startsWith('--work-dir=')) out.workDir = arg.slice('--work-dir='.length);
    else if (arg === '--out') out.out = take();
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length);
    else if (arg === '--code-dir') out.codeDir = take();
    else if (arg.startsWith('--code-dir=')) out.codeDir = arg.slice('--code-dir='.length);
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write([
        '用法：node negative-tests.mjs --work-dir <C 隔离目录> [--out <negative-results.json>] [--code-dir <prepare-versions 输出目录>]',
        '  --code-dir 应包含 old-src 与 suite-src；未提供时跳过真实启动后的失败清理测试。',
        '  --work-dir 不得位于 Suite 源码树或生产记忆目录内。',
      ].join('\n') + '\n');
      process.exit(0);
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return out;
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function allocateFreePorts(count) {
  const result = [];
  return new Promise((resolvePromise, reject) => {
    const next = () => {
      if (result.length >= count) {
        resolvePromise(result);
        return;
      }
      const server = net.createServer();
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const port = server.address().port;
        server.close(() => {
          if (RESERVED_PRODUCTION_PORTS.has(port) || result.includes(port)) next();
          else {
            result.push(port);
            next();
          }
        });
      });
    };
    next();
  });
}

function startStubService(port, kind) {
  return new Promise((resolvePromise, reject) => {
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      let body = null;
      if (kind === 'studio' && url.pathname === '/api/ping') {
        body = { ok: true, service: 'memorycore-studio', pid: process.pid, port };
      } else if (kind === 'proxy' && url.pathname === '/health') {
        body = { ok: true, service: 'memorycore-proxy', pid: process.pid, port };
      }
      if (!body) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    });
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      const actualPort = server.address().port;
      resolvePromise({
        server,
        port: actualPort,
        kind,
        pid: process.pid,
        url: `http://127.0.0.1:${actualPort}`,
        close() {
          return new Promise((done) => {
            server.close(() => done());
            setTimeout(() => {
              try { server.closeAllConnections?.(); } catch { /* ignore */ }
            }, 300).unref();
          });
        },
      });
    });
  });
}

async function probeStub(stub) {
  const path = stub.kind === 'studio' ? '/api/ping' : '/health';
  try {
    const res = await fetch(`${stub.url}${path}`, { signal: AbortSignal.timeout(1500) });
    const json = await res.json();
    return {
      alive: stub.server.listening === true,
      status: res.status,
      service: json?.service ?? null,
      pid: json?.pid ?? null,
      pidMatchesParent: json?.pid === stub.pid,
    };
  } catch (error) {
    return {
      alive: stub.server.listening === true,
      status: null,
      service: null,
      pid: null,
      pidMatchesParent: false,
      error: String(error?.message ?? error),
    };
  }
}

function runReplay(args, { timeoutMs = 45_000 } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [REPLAY, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      let json = null;
      try {
        json = JSON.parse(stdout.trim());
      } catch {
        json = null;
      }
      resolvePromise({
        exitCode: code,
        timedOut,
        stdoutTail: stdout.slice(-2000),
        stderrTail: stderr.slice(-2000),
        json,
        errorCode: json?.error?.code ?? null,
        errorMessage: json?.error?.message ?? null,
      });
    });
  });
}

function writeStubCode(root) {
  const oldCode = join(root, 'old-src');
  const suiteCode = join(root, 'suite-src');
  const files = [
    [join(oldCode, 'fishmem/bin/mem-ui.mjs'), '// negative-test stub entry\n'],
    [join(oldCode, 'context-governor/bin/context-governor.mjs'), '// stub\n'],
    [join(oldCode, 'context-governor/src/assemble-client.mjs'), '// stub\n'],
    [join(suiteCode, 'suite.mjs'), '// negative-test stub entry\n'],
    [join(suiteCode, 'context-governor/bin/context-governor.mjs'), '// stub\n'],
    [join(suiteCode, 'context-governor/src/assemble-client.mjs'), '// stub\n'],
  ];
  for (const [path, text] of files) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, 'utf8');
  }
  return { oldCode, suiteCode };
}

function baseArgs({
  oldCode,
  suiteCode,
  ports,
  oldDataDir,
  suiteDataDir,
  allowedRoot,
  out,
  extra = [],
}) {
  return [
    '--mode', 'smoke',
    '--old-code', oldCode,
    '--suite-code', suiteCode,
    '--old-data-dir', oldDataDir,
    '--suite-data-dir', suiteDataDir,
    '--old-studio-port', String(ports.oldStudio),
    '--old-proxy-port', String(ports.oldProxy),
    '--old-cg-port', String(ports.oldCg),
    '--suite-port', String(ports.suite),
    '--suite-cg-port', String(ports.suiteCg),
    '--mock-port', String(ports.mock),
    '--allowed-data-root', allowedRoot,
    '--out', out,
    ...extra,
  ];
}

function portsObject(list) {
  return {
    oldStudio: list[0],
    oldProxy: list[1],
    oldCg: list[2],
    suite: list[3],
    suiteCg: list[4],
    mock: list[5],
  };
}

function checkRecord(id, requirement, observed, expectedCode) {
  const pass = observed.exitCode === 2
    && observed.timedOut === false
    && observed.errorCode === expectedCode;
  return {
    id,
    requirement,
    expected: { exitCode: 2, errorCode: expectedCode },
    observed: {
      exitCode: observed.exitCode,
      timedOut: observed.timedOut,
      errorCode: observed.errorCode,
      errorMessage: observed.errorMessage,
    },
    pass,
  };
}

async function runRefusalCase({
  id,
  requirement,
  expectedCode,
  runRoot,
  oldCode,
  suiteCode,
  mutate,
  mode = 'directory',
  stubKind = '',
  timeoutMs = 45_000,
  extra = [],
}) {
  const caseRoot = join(runRoot, id);
  mkdirSync(caseRoot, { recursive: true });
  const oldDataDir = join(caseRoot, 'old-data');
  const suiteDataDir = join(caseRoot, 'suite-data');
  if (mode === 'directory') {
    mkdirSync(oldDataDir, { recursive: true });
    mkdirSync(suiteDataDir, { recursive: true });
  }
  const ports = portsObject(await allocateFreePorts(6));
  const params = { oldCode, suiteCode, ports, oldDataDir, suiteDataDir };
  let stub = null;
  let result;
  try {
    if (mutate) await mutate(params, caseRoot);
    if (stubKind) stub = await startStubService(params.ports[stubKind === 'studio' ? 'oldStudio' : 'oldProxy'], stubKind);
    const out = join(caseRoot, 'result.json');
    const args = baseArgs({
      ...params,
      allowedRoot: runRoot,
      out,
      extra: [...extra, ...(params.extra || [])],
    });
    const observed = await runReplay(args, { timeoutMs });
    let stubAfter = null;
    if (stub) {
      stubAfter = await probeStub(stub);
      observed.errorDetails = observed.json?.error?.details ?? null;
      observed.outFileExists = existsSync(out);
    }
    result = checkRecord(id, requirement, observed, expectedCode);
    if (stub) {
      result.assertions = {
        bystanderStillListening: stubAfter.alive,
        bystanderServiceStillAnswers: stubAfter.status === 200,
        bystanderPidStillSame: stubAfter.pidMatchesParent,
        observedProbeKind: observed.errorDetails?.probe?.kind ?? null,
        observedErrorDetailsPresent: Boolean(observed.errorDetails),
      };
      result.pass = result.pass
        && result.assertions.bystanderStillListening
        && result.assertions.bystanderServiceStillAnswers
        && result.assertions.bystanderPidStillSame;
    }
  } finally {
    if (stub) await stub.close();
  }
  return result;
}

async function runFailureCleanupTest({ runRoot, oldCode, suiteCode }) {
  const caseRoot = join(runRoot, 'failure-cleanup');
  const oldDataDir = join(caseRoot, 'old-data');
  const suiteDataDir = join(caseRoot, 'suite-data');
  mkdirSync(oldDataDir, { recursive: true });
  mkdirSync(suiteDataDir, { recursive: true });
  const ports = portsObject(await allocateFreePorts(6));
  const bystander = await startStubService(0, 'proxy');
  const out = join(caseRoot, 'result.json');
  try {
    const observed = await runReplay(baseArgs({
      oldCode,
      suiteCode,
      ports,
      oldDataDir,
      suiteDataDir,
      allowedRoot: runRoot,
      out,
      extra: ['--simulate-failure-after', 'old-core', '--case', 'ir-01-interruption-resume'],
    }), { timeoutMs: 150_000 });
    const before = await probeStub(bystander);
    const report = observed.json || {};
    const cleanupServices = report.cleanup?.services || [];
    const cleanupOldCore = cleanupServices.find((item) => item.name === 'old-core') || null;
    const cleanupPorts = report.cleanup?.ports || [];
    const released = new Set(cleanupPorts.filter((item) => item.released === true).map((item) => item.port));
    const servicePid = report.services?.[0]?.pid ?? null;
    const pidGone = servicePid ? (() => {
      try {
        const outText = processQuery(servicePid);
        return !outText;
      } catch {
        return false;
      }
    })() : false;
    const assertions = {
      errorCodeSimulatedFailure: observed.errorCode === 'SIMULATED_FAILURE',
      onlyOldCoreVerified: Array.isArray(report.services)
        && report.services.length === 1
        && report.services[0]?.name === 'old-core'
        && report.services[0]?.verified === true,
      oldCoreCleanupTerminated: ['terminated', 'already-exited'].includes(cleanupOldCore?.action),
      oldStudioPortReleased: released.has(ports.oldStudio),
      oldProxyPortReleased: released.has(ports.oldProxy),
      bystanderStillAlive: before.alive && before.status === 200 && before.pidMatchesParent,
      noRealModelCalls: report.summary?.realModelCallsMade === 0 || report.mock?.realModelCallsMade === 0,
      snapshotDigestMatched: report.copiedSnapshots?.old?.digestSha256
        === report.snapshot?.digestSha256
        && report.copiedSnapshots?.suite?.digestSha256 === report.snapshot?.digestSha256,
    };
    return {
      id: 'failure-cleanup',
      requirement: '服务启动后注入失败：只清理本次创建的 old-core，两端口释放，旁观服务未被终止',
      expected: {
        exitCode: 2,
        errorCode: 'SIMULATED_FAILURE',
        cleanupAction: 'terminated|already-exited',
        portsReleased: [ports.oldStudio, ports.oldProxy],
      },
      observed: {
        exitCode: observed.exitCode,
        timedOut: observed.timedOut,
        errorCode: observed.errorCode,
        errorMessage: observed.errorMessage,
        oldCorePid: servicePid,
        cleanupOldCore,
        cleanupPorts,
      },
      assertions,
      pass: observed.exitCode === 2 && !observed.timedOut && Object.values(assertions).every(Boolean),
    };
  } finally {
    await bystander.close();
  }
}

function processQuery(pid) {
  return execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}").ProcessId`,
  ], { encoding: 'utf8', timeout: 15_000, windowsHide: true }).trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.workDir) {
    throw new Error('必须显式提供 --work-dir（C 隔离目录）');
  }
  const workDir = resolve(args.workDir);
  const realWork = realpathLoose(workDir);
  const suiteReal = realpathLoose(SUITE_REPO);
  const productionRoots = [
    resolve(SUITE_REPO, 'memorycore/memory'),
    resolve(SUITE_REPO, '../fishmem/memory'),
    resolve(SUITE_REPO, '../memory-core/memory'),
  ].map((p) => realpathLoose(p));
  if (isSameOrInside(realWork, suiteReal) || productionRoots.some((root) => isSameOrInside(realWork, root))) {
    throw new Error(`拒绝把负例工作目录放在源码树或生产记忆目录内：${workDir}`);
  }
  mkdirSync(workDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const runRoot = join(workDir, `negatives-${stamp}-${process.pid}`);
  mkdirSync(runRoot, { recursive: true });
  const codeRoot = join(runRoot, 'stub-code');
  const stub = writeStubCode(codeRoot);
  const realCodeDir = args.codeDir ? resolve(args.codeDir) : '';
  const realOldCode = realCodeDir ? join(realCodeDir, 'old-src') : '';
  const realSuiteCode = realCodeDir ? join(realCodeDir, 'suite-src') : '';
  const hasRealCode = Boolean(realCodeDir
    && existsSync(join(realOldCode, 'fishmem/bin/mem-ui.mjs'))
    && existsSync(join(realSuiteCode, 'suite.mjs')));

  const startedAt = new Date().toISOString();
  const checks = [];
  const common = {
    runRoot,
    oldCode: stub.oldCode,
    suiteCode: stub.suiteCode,
  };
  checks.push(await runRefusalCase({
    ...common,
    id: 'data-dir-same',
    requirement: '两个数据目录指向同一真实目录时拒绝',
    expectedCode: 'REFUSED_DATA_DIR_SAME',
    mutate: (p) => { p.suiteDataDir = p.oldDataDir; },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'data-dir-nested',
    requirement: '两个数据目录互为嵌套时拒绝',
    expectedCode: 'REFUSED_DATA_DIR_NESTED',
    mutate: (p) => { p.suiteDataDir = join(p.oldDataDir, 'nested-not-created'); },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'junction-same-dir',
    requirement: '目录联接（junction）指向同一真实目录时拒绝',
    expectedCode: 'REFUSED_DATA_DIR_SAME',
    mutate: (p, caseRoot) => {
      const alias = join(caseRoot, 'junction-alias');
      symlinkSync(p.oldDataDir, alias, 'junction');
      p.suiteDataDir = alias;
    },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'production-port',
    requirement: '任一显式端口命中生产保留端口时拒绝且不探测',
    expectedCode: 'REFUSED_PRODUCTION_TARGET',
    mutate: (p) => { p.ports.oldStudio = 3739; },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'production-assemble-url',
    requirement: 'CG assemble 目标指向生产端口时拒绝且不连接',
    expectedCode: 'REFUSED_PRODUCTION_TARGET',
    extra: ['--old-cg-assemble-url', 'http://127.0.0.1:3739/api/v1/organ/assemble_request'],
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'production-upstream-url',
    requirement: '受控模型上游指向生产端口时拒绝且不连接',
    expectedCode: 'REFUSED_PRODUCTION_TARGET',
    extra: ['--old-upstream-url', 'http://127.0.0.1:3737/v1'],
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'production-memory-dir',
    requirement: '数据目录指向真实生产记忆目录时拒绝',
    expectedCode: 'REFUSED_PRODUCTION_TARGET',
    mode: 'preexisting',
    mutate: (p) => {
      p.oldDataDir = resolve(SUITE_REPO, '../fishmem/memory');
      const suiteEmpty = join(runRoot, 'production-memory-dir', 'suite-empty');
      mkdirSync(suiteEmpty, { recursive: true });
      p.suiteDataDir = suiteEmpty;
    },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'source-tree-target',
    requirement: '数据目录位于源码树内时拒绝',
    expectedCode: 'REFUSED_SOURCE_TREE_TARGET',
    mode: 'preexisting',
    mutate: (p) => {
      p.oldDataDir = join(stub.suiteCode, 'not-created-data');
      const suiteEmpty = join(runRoot, 'source-tree-target', 'suite-empty');
      mkdirSync(suiteEmpty, { recursive: true });
      p.suiteDataDir = suiteEmpty;
    },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'snapshot-overlap',
    requirement: '数据目录与只读初始快照重叠时拒绝',
    expectedCode: 'REFUSED_INITIAL_SNAPSHOT_OVERLAP',
    mode: 'preexisting',
    mutate: (p) => {
      p.oldDataDir = join(HERE, 'snapshot', 'not-created-data');
      const suiteEmpty = join(runRoot, 'snapshot-overlap', 'suite-empty');
      mkdirSync(suiteEmpty, { recursive: true });
      p.suiteDataDir = suiteEmpty;
    },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'existing-old-studio',
    requirement: '目标端口已有 memorycore-studio 实例时拒绝复用且不终止既有实例',
    expectedCode: 'REFUSED_PORT_IN_USE_OR_REUSE',
    mode: 'preexisting',
    stubKind: 'studio',
    mutate: (p, caseRoot) => {
      const oldEmpty = join(caseRoot, 'old-empty');
      const suiteEmpty = join(caseRoot, 'suite-empty');
      mkdirSync(oldEmpty, { recursive: true });
      mkdirSync(suiteEmpty, { recursive: true });
      p.oldDataDir = oldEmpty;
      p.suiteDataDir = suiteEmpty;
    },
  }));
  checks.push(await runRefusalCase({
    ...common,
    id: 'existing-old-proxy',
    requirement: '目标端口已有 memorycore-proxy 实例时拒绝复用且不终止既有实例',
    expectedCode: 'REFUSED_PORT_IN_USE_OR_REUSE',
    mode: 'preexisting',
    stubKind: 'proxy',
    mutate: (p, caseRoot) => {
      const oldEmpty = join(caseRoot, 'old-empty');
      const suiteEmpty = join(caseRoot, 'suite-empty');
      mkdirSync(oldEmpty, { recursive: true });
      mkdirSync(suiteEmpty, { recursive: true });
      p.oldDataDir = oldEmpty;
      p.suiteDataDir = suiteEmpty;
    },
  }));

  let cleanupCheck;
  if (hasRealCode) {
    cleanupCheck = await runFailureCleanupTest({
      runRoot,
      oldCode: realOldCode,
      suiteCode: realSuiteCode,
    });
    checks.push(cleanupCheck);
  } else {
    checks.push({
      id: 'failure-cleanup',
      requirement: '服务启动后注入失败：只清理本次创建的 old-core 并释放端口',
      expected: { exitCode: 2, errorCode: 'SIMULATED_FAILURE' },
      observed: {},
      skipped: true,
      skipReason: '未提供包含 old-src/suite-src 的 --code-dir',
      pass: false,
    });
  }

  const passed = checks.filter((item) => item.pass).length;
  const skipped = checks.filter((item) => item.skipped).length;
  const failed = checks.length - passed - skipped;
  const report = {
    schema: 'recovery-correction-negative-tests/v1',
    ok: failed === 0 && skipped === 0,
    complete: skipped === 0,
    startedAt,
    finishedAt: new Date().toISOString(),
    workDir,
    runRoot,
    stubCodeRoot: codeRoot,
    realCodeDir: hasRealCode ? realCodeDir : null,
    summary: {
      total: checks.length,
      passed,
      failed,
      skipped,
    },
    checks,
  };
  const out = resolve(args.out || join(workDir, 'negative-results.json'));
  writeJson(out, report);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return report.ok ? 0 : 1;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((error) => {
    process.stderr.write(`${error?.stack || error}\n`);
    process.exitCode = 2;
  });
