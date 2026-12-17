#!/usr/bin/env node
// MemoryCore v2.1 卡 C 隔离回放脚本。
// 只连接显式分配的非生产回环端口；模型调用全部落到进程内受控模拟上游。

import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';

import {
  RESERVED_PRODUCTION_PORTS,
  ReplayRefusal,
  assertDataDirs,
  assertPortFree,
  isPortFree,
  isSameOrInside,
  normPath,
  parseLoopbackTargetUrl,
  parsePort,
  realpathLoose,
  verifyCasesAgainstSnapshot,
  verifySnapshot,
} from './lib/guard.mjs';
import {
  commandLineHasScript,
  getListeningPortsForPid,
  getProcessIdentity,
  splitCommandLineTokens,
  terminateOwnedProcess,
  waitFor,
} from './lib/identity.mjs';
import { startMockModelServer } from './lib/mock-upstream.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SUITE_REPO = resolve(HERE, '../../..');
const DEFAULT_VERSIONS = JSON.parse(readFileSync(join(HERE, 'versions.json'), 'utf8'));
const DEFAULT_CASES = join(HERE, 'cases.json');
const DEFAULT_SNAPSHOT = join(HERE, 'snapshot');

function parseArgs(argv) {
  const out = {
    mode: 'smoke',
    suiteCode: '',
    oldCode: '',
    suiteCommit: DEFAULT_VERSIONS.suite.candidateCommit,
    oldCommit: DEFAULT_VERSIONS.old.suiteHistoryCommit,
    snapshot: DEFAULT_SNAPSHOT,
    casesFile: DEFAULT_CASES,
    oldDataDir: '',
    suiteDataDir: '',
    allowedDataRoot: '',
    out: '',
    autoPorts: false,
    cases: [],
    simulateFailureAfter: '',
    allocateFreePorts: false,
    oldUpstreamUrl: '',
    suiteUpstreamUrl: '',
    oldCgUpstreamUrl: '',
    suiteCgUpstreamUrl: '',
    oldCgAssembleUrl: '',
    suiteCgAssembleUrl: '',
    oldCgOrganUrl: '',
    suiteCgOrganUrl: '',
  };
  const ports = { oldStudio: '', oldProxy: '', oldCg: '', suite: '', suiteCg: '', mock: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => argv[++i] ?? '';
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(0, eq) : a;
    const val = eq > 0 ? a.slice(eq + 1) : null;
    const getVal = () => (val !== null ? val : take());
    switch (key) {
      case '--mode': out.mode = getVal(); break;
      case '--suite-code': out.suiteCode = getVal(); break;
      case '--old-code': out.oldCode = getVal(); break;
      case '--supplement': out.supplement = true; break;
      case '--suite-commit': out.suiteCommit = getVal(); break;
      case '--old-commit': out.oldCommit = getVal(); break;
      case '--initial-snapshot': out.snapshot = getVal(); break;
      case '--cases': out.casesFile = getVal(); break;
      case '--old-data-dir': out.oldDataDir = getVal(); break;
      case '--suite-data-dir': out.suiteDataDir = getVal(); break;
      case '--allowed-data-root': out.allowedDataRoot = getVal(); break;
      case '--out': out.out = getVal(); break;
      case '--case': out.cases.push(getVal()); break;
      case '--auto-ports': out.autoPorts = true; break;
      case '--allocate-free-ports': out.allocateFreePorts = true; break;
      case '--simulate-failure-after': out.simulateFailureAfter = getVal(); break;
      case '--old-studio-port': ports.oldStudio = getVal(); break;
      case '--old-proxy-port': ports.oldProxy = getVal(); break;
      case '--old-cg-port': ports.oldCg = getVal(); break;
      case '--suite-port': ports.suite = getVal(); break;
      case '--suite-cg-port': ports.suiteCg = getVal(); break;
      case '--mock-port': ports.mock = getVal(); break;
      case '--old-upstream-url': out.oldUpstreamUrl = getVal(); break;
      case '--suite-upstream-url': out.suiteUpstreamUrl = getVal(); break;
      case '--old-cg-upstream-url': out.oldCgUpstreamUrl = getVal(); break;
      case '--suite-cg-upstream-url': out.suiteCgUpstreamUrl = getVal(); break;
      case '--old-cg-assemble-url': out.oldCgAssembleUrl = getVal(); break;
      case '--suite-cg-assemble-url': out.suiteCgAssembleUrl = getVal(); break;
      case '--old-cg-organ-url': out.oldCgOrganUrl = getVal(); break;
      case '--suite-cg-organ-url': out.suiteCgOrganUrl = getVal(); break;
      case '--help':
      case '-h':
        process.stdout.write(
          [
            '用法：',
            '  node replay.mjs --allocate-free-ports',
            '  node replay.mjs --mode preflight|smoke|full \\',
            '    --suite-code <Suite 候选代码目录> --old-code <旧版物化目录> \\',
            '    --old-data-dir <旧版可写副本目录> --suite-data-dir <Suite 可写副本目录> \\',
            '    --old-studio-port <p> --old-proxy-port <p> --old-cg-port <p> \\',
            '    --suite-port <p> --suite-cg-port <p> --mock-port <p> \\',
            '    [--initial-snapshot <dir>] [--cases <cases.json>] [--case <id> ...] \\',
            '    [--allowed-data-root <dir>] [--out <result.json>] [--auto-ports]',
            '',
            '只接受 127.0.0.1 上显式分配的非生产端口；--auto-ports 会选取 6 个空闲端口并写入结果。',
            '完整双跑由卡 04 在卡 03 重新锁定版本后执行；smoke 仅用于验证脚本与输出 schema。',
          ].join('\n') + '\n',
        );
        process.exit(0);
        break;
      default:
        throw new ReplayRefusal('UNKNOWN_ARGUMENT', `未知参数：${key}`);
    }
  }
  return { opts: out, ports };
}

async function allocateFreePorts(count, reserved = RESERVED_PRODUCTION_PORTS) {
  const out = [];
  while (out.length < count) {
    const port = await new Promise((resolvePort, rejectPort) => {
      const server = net.createServer();
      server.once('error', rejectPort);
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const p = server.address().port;
        server.close(() => resolvePort(p));
      });
    });
    if (reserved.has(port) || out.includes(port)) continue;
    out.push(port);
  }
  return out;
}

function sanitizeEnv(extra = {}) {
  const keep = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR',
    'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'COMSPEC', 'LANG', 'LC_ALL',
  ]);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!keep.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  return { ...env, ...extra };
}

function codeFingerprint(root, files) {
  const h = createHash('sha256');
  for (const file of files) {
    const abs = join(root, file);
    const buf = existsSync(abs) ? readFileSync(abs) : Buffer.from('MISSING');
    h.update(file.replace(/\\/g, '/').toLowerCase());
    h.update('\0');
    h.update(buf);
    h.update('\0');
  }
  return h.digest('hex');
}

function extractDefaultAssemblePorts(oldCode, suiteCode) {
  const read = (p) => (existsSync(p) ? readFileSync(p, 'utf8') : '');
  const find = (text) => [...text.matchAll(/http:\/\/127\.0\.0\.1:(\d+)\/api\/v1\/organ\/assemble_request/g)]
    .map((m) => Number(m[1]));
  const suiteBin = read(join(suiteCode, 'context-governor/bin/context-governor.mjs'));
  const suiteClient = find(read(join(suiteCode, 'context-governor/src/assemble-client.mjs')));
  return {
    old: {
      bin: find(read(join(oldCode, 'context-governor/bin/context-governor.mjs'))),
      client: find(read(join(oldCode, 'context-governor/src/assemble-client.mjs'))),
    },
    suite: {
      bin: suiteBin.includes('|| DEFAULT_ASSEMBLE_URL') ? suiteClient : find(suiteBin),
      client: suiteClient,
    },
  };
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : (part?.text ?? part?.content ?? '')))
      .join('\n');
  }
  if (content && typeof content === 'object' && typeof content.text === 'string') return content.text;
  return '';
}

function messagesText(messages) {
  return (Array.isArray(messages) ? messages : [])
    .map((m) => `${m?.role ?? 'unknown'}: ${contentToText(m?.content)}`)
    .join('\n');
}

function missingTokens(text, tokens) {
  return (tokens || []).filter((t) => !String(text).includes(t));
}

function foundTokens(text, tokens) {
  return (tokens || []).filter((t) => String(text).includes(t));
}

function missingKeypoints(text, points) {
  const missing = [];
  for (const point of points || []) {
    const allMissing = missingTokens(text, point.all_of || []);
    const any = point.any_of || [];
    const anyOk = any.length === 0 || any.some((t) => String(text).includes(t));
    if (allMissing.length || !anyOk) {
      missing.push({
        label: point.label,
        missing_all: allMissing,
        any_satisfied: anyOk,
      });
    }
  }
  return missing;
}

async function fetchJson(url, options = {}) {
  const timeout = options.timeout ?? 10_000;
  const headers = { connection: 'close', ...(options.headers || {}) };
  let body;
  if (options.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(options.json);
  }
  try {
    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body,
      signal: AbortSignal.timeout(timeout),
      redirect: 'error',
    });
    const rawHeaders = Object.fromEntries(res.headers.entries());
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, headers: rawHeaders, json, text };
  } catch (error) {
    return {
      ok: false,
      status: null,
      headers: {},
      json: null,
      text: '',
      error: String(error?.message ?? error),
    };
  }
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

async function buildPlan(opts, rawPorts) {
  const required = ['suiteCode', 'oldCode', 'oldDataDir', 'suiteDataDir'];
  for (const key of required) {
    if (!opts[key]) throw new ReplayRefusal('MISSING_ARGUMENT', `缺少必填参数：${key}`);
  }
  const suiteCode = resolve(opts.suiteCode);
  const oldCode = resolve(opts.oldCode);
  const oldDataDir = resolve(opts.oldDataDir);
  const suiteDataDir = resolve(opts.suiteDataDir);
  const snapshotDir = resolve(opts.snapshot);
  const casesFile = resolve(opts.casesFile);

  for (const [label, path, script] of [
    ['suite', suiteCode, 'suite.mjs'],
    ['old', oldCode, 'fishmem/bin/mem-ui.mjs'],
  ]) {
    if (!existsSync(join(path, script))) {
      throw new ReplayRefusal('CODE_ENTRY_MISSING', `${label} 代码目录缺少入口 ${script}：${path}`);
    }
  }
  if (!existsSync(casesFile)) {
    throw new ReplayRefusal('CASES_MISSING', `找不到用例文件：${casesFile}`);
  }

  const casesDoc = JSON.parse(readFileSync(casesFile, 'utf8'));
  const snapshotInfo = verifySnapshot(snapshotDir, casesDoc.snapshot?.digestSha256 ?? null);
  verifyCasesAgainstSnapshot(casesDoc, snapshotInfo.manifest);
  const selectedIds = new Set(opts.cases);
  const selectedCases = selectedIds.size
    ? casesDoc.cases.filter((c) => selectedIds.has(c.id))
    : casesDoc.cases;
  if (selectedIds.size && selectedCases.length !== selectedIds.size) {
    const known = new Set(casesDoc.cases.map((c) => c.id));
    throw new ReplayRefusal('UNKNOWN_CASE', `未知用例：${[...selectedIds].filter((id) => !known.has(id)).join(', ')}`);
  }

  const ports = { ...rawPorts };
  if (opts.allocateFreePorts) {
    const picked = await allocateFreePorts(6);
    return { allocateOnly: true, picked };
  }
  if (opts.autoPorts) {
    const missingKeys = Object.keys(ports).filter((k) => !String(ports[k] ?? '').trim());
    if (missingKeys.length) {
      const picked = await allocateFreePorts(missingKeys.length);
      missingKeys.forEach((k, idx) => { ports[k] = picked[idx]; });
    }
  }
  for (const [key, label] of Object.entries({
    oldStudio: '--old-studio-port',
    oldProxy: '--old-proxy-port',
    oldCg: '--old-cg-port',
    suite: '--suite-port',
    suiteCg: '--suite-cg-port',
    mock: '--mock-port',
  })) {
    if (!String(ports[key] ?? '').trim()) {
      throw new ReplayRefusal('MISSING_PORT', `缺少必填端口 ${label}（或用 --auto-ports）`);
    }
    ports[key] = parsePort(ports[key], label);
  }
  const portValues = Object.values(ports);
  if (new Set(portValues).size !== portValues.length) {
    throw new ReplayRefusal('DUPLICATE_PORTS', '旧版/Suite/模拟上游的端口必须互不相同', { ports });
  }

  const mockUrl = `http://127.0.0.1:${ports.mock}/v1`;
  const oldStudioUrl = `http://127.0.0.1:${ports.oldStudio}`;
  const oldProxyUrl = `http://127.0.0.1:${ports.oldProxy}`;
  const oldCgUrl = `http://127.0.0.1:${ports.oldCg}`;
  const suiteUrl = `http://127.0.0.1:${ports.suite}`;
  const suiteCgUrl = `http://127.0.0.1:${ports.suiteCg}`;
  const targets = {
    oldUpstreamUrl: parseLoopbackTargetUrl(opts.oldUpstreamUrl || mockUrl, '--old-upstream-url', { allowedPorts: new Set([ports.mock]) }),
    suiteUpstreamUrl: parseLoopbackTargetUrl(opts.suiteUpstreamUrl || mockUrl, '--suite-upstream-url', { allowedPorts: new Set([ports.mock]) }),
    oldCgUpstreamUrl: parseLoopbackTargetUrl(opts.oldCgUpstreamUrl || `${oldProxyUrl}/v1`, '--old-cg-upstream-url', { allowedPorts: new Set([ports.oldProxy]) }),
    suiteCgUpstreamUrl: parseLoopbackTargetUrl(opts.suiteCgUpstreamUrl || `${suiteUrl}/v1`, '--suite-cg-upstream-url', { allowedPorts: new Set([ports.suite]) }),
    oldCgOrganUrl: parseLoopbackTargetUrl(opts.oldCgOrganUrl || oldStudioUrl, '--old-cg-organ-url', { allowedPorts: new Set([ports.oldStudio]) }),
    suiteCgOrganUrl: parseLoopbackTargetUrl(opts.suiteCgOrganUrl || suiteUrl, '--suite-cg-organ-url', { allowedPorts: new Set([ports.suite]) }),
    oldCgAssembleUrl: parseLoopbackTargetUrl(opts.oldCgAssembleUrl || `${oldStudioUrl}/api/v1/organ/assemble_request`, '--old-cg-assemble-url', { allowedPorts: new Set([ports.oldStudio]) }),
    suiteCgAssembleUrl: parseLoopbackTargetUrl(opts.suiteCgAssembleUrl || `${suiteUrl}/api/v1/organ/assemble_request`, '--suite-cg-assemble-url', { allowedPorts: new Set([ports.suite]) }),
  };
  if (targets.oldUpstreamUrl.raw !== mockUrl.toLowerCase() && targets.oldUpstreamUrl.port !== ports.mock) {
    throw new ReplayRefusal('REFUSED_UPSTREAM_MISMATCH', '受控模型上游必须指向本次模拟上游端口');
  }
  if (targets.suiteUpstreamUrl.port !== ports.mock) {
    throw new ReplayRefusal('REFUSED_UPSTREAM_MISMATCH', '受控模型上游必须指向本次模拟上游端口');
  }

  const productionRoots = [
    resolve(SUITE_REPO, 'memorycore/memory'),
    resolve(SUITE_REPO, '../fishmem/memory'),
    resolve(SUITE_REPO, '../memory-core/memory'),
  ].filter((p) => existsSync(p));
  const allowedDataRoot = opts.allowedDataRoot ? resolve(opts.allowedDataRoot) : null;
  if (opts.mode === 'full') {
    const manifest = join(dirname(oldCode), 'prepared.json');
    const prepared = existsSync(manifest) && JSON.parse(readFileSync(manifest, 'utf8'));
    if (!allowedDataRoot || !prepared?.ok || prepared.old?.commit !== opts.oldCommit
      || prepared.old.patchSha256 !== DEFAULT_VERSIONS.old.patchSha256
      || prepared.suite?.candidateCommit !== opts.suiteCommit
      || resolve(prepared.old.codePath) !== oldCode || resolve(prepared.suite.codePath) !== suiteCode) {
      throw new ReplayRefusal('PREPARED_BASELINE_MISMATCH', '完整回放需要独立数据根目录和匹配的版本清单');
    }
  }
  const dirs = assertDataDirs({
    oldDir: oldDataDir,
    suiteDir: suiteDataDir,
    snapshotDir,
    productionRoots,
    sourceRoots: { oldCode, suiteCode },
    allowedDataRoot,
  });

  return {
    allocateOnly: false,
    opts,
    mode: opts.mode,
    casesDoc,
    casesFile,
    selectedCases,
    selectedIds,
    snapshotDir,
    snapshotInfo,
    suiteCode,
    oldCode,
    oldDataDir,
    suiteDataDir,
    ports,
    urls: {
      oldStudio: oldStudioUrl,
      oldProxy: oldProxyUrl,
      oldCg: oldCgUrl,
      suite: suiteUrl,
      suiteCg: suiteCgUrl,
      mock: `http://127.0.0.1:${ports.mock}`,
    },
    targets,
    dirs,
    allowedDataRoot,
    productionRoots,
    defaultAssemblePorts: extractDefaultAssemblePorts(oldCode, suiteCode),
    codeFingerprint: {
      old: codeFingerprint(oldCode, [
        'fishmem/bin/mem-ui.mjs',
        'fishmem/src/organ-http.mjs',
        'fishmem/src/organ.mjs',
        'fishmem/src/proxy.mjs',
        'fishmem/src/studio.mjs',
        'context-governor/bin/context-governor.mjs',
        'context-governor/src/assemble-client.mjs',
        'context-governor/src/proxy.mjs',
      ]),
      suite: codeFingerprint(suiteCode, [
        'suite.mjs',
        'memorycore/src/organ-http.mjs',
        'memorycore/src/organ.mjs',
        'memorycore/src/proxy.mjs',
        'memorycore/src/studio.mjs',
        'context-governor/bin/context-governor.mjs',
        'context-governor/src/assemble-client.mjs',
        'context-governor/src/proxy.mjs',
      ]),
    },
  };
}

function copySnapshotVerified(snapshotDir, destDir, expectedDigest) {
  mkdirSync(dirname(destDir), { recursive: true });
  if (existsSync(destDir)) {
    if (readdirSync(destDir).length > 0) {
      throw new ReplayRefusal('REFUSED_DATA_DIR_NOT_EMPTY', `目标目录非空，拒绝覆盖：${destDir}`);
    }
    rmdirSync(destDir);
  }
  cpSync(snapshotDir, destDir, {
    recursive: true,
    preserveTimestamps: true,
    errorOnExist: true,
  });
  const copied = verifySnapshot(destDir, expectedDigest);
  const probe = join(destDir, `.replay-write-probe-${process.pid}`);
  writeFileSync(probe, 'writable\n', 'utf8');
  rmSync(probe, { force: true });
  const snapshotAfter = verifySnapshot(snapshotDir, expectedDigest);
  if (snapshotAfter.digestSha256 !== expectedDigest) {
    throw new ReplayRefusal('SNAPSHOT_MUTATED', '初始快照在复制过程中被改动');
  }
  return {
    path: destDir,
    realPath: realpathLoose(destDir),
    digestSha256: copied.digestSha256,
    files: copied.files,
    writable: true,
    snapshotUnchanged: true,
  };
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms));
}

function spawnService(spec) {
  const child = spawn(process.execPath, [spec.script, ...spec.args], {
    cwd: spec.cwd,
    env: sanitizeEnv(spec.env),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const logs = { stdout: '', stderr: '' };
  const append = (key) => (chunk) => {
    logs[key] = (logs[key] + chunk.toString('utf8')).slice(-80_000);
  };
  child.stdout.on('data', append('stdout'));
  child.stderr.on('data', append('stderr'));
  return {
    name: spec.name,
    group: spec.group,
    script: spec.script,
    args: spec.args,
    cwd: spec.cwd,
    child,
    pid: child.pid,
    logs,
    logDir: spec.logDir || '',
    identityAtStart: null,
  };
}

function serviceFailure(rec, code, message, details = {}) {
  const err = new ReplayRefusal(code, message, {
    service: rec.name,
    pid: rec.pid,
    script: rec.script,
    stdoutTail: rec.logs.stdout.slice(-1200),
    stderrTail: rec.logs.stderr.slice(-1200),
    ...details,
  });
  return err;
}

async function waitServiceReady(rec, checkFn, timeoutMs = 25_000) {
  rec.identityAtStart = await waitFor(() => getProcessIdentity(rec.pid), 6000, 150).catch(() => null);
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    if (rec.child.exitCode !== null || rec.child.signalCode !== null) {
      throw serviceFailure(rec, 'SERVICE_EXITED_EARLY', `测试实例 ${rec.name} 提前退出`);
    }
    try {
      const ok = await checkFn();
      if (ok) return ok;
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw serviceFailure(
    rec,
    'SERVICE_START_TIMEOUT',
    `等待 ${rec.name} 就绪超时（${timeoutMs}ms）`,
    { lastError: lastError ? String(lastError.message ?? lastError) : null },
  );
}

async function healthOf(urlPath, serviceName, timeout = 2000) {
  const res = await fetchJson(urlPath, { timeout });
  if (!res.ok || res.json?.ok !== true || res.json?.service !== serviceName) return null;
  return res.json;
}

async function verifySpawnedService(rec, expected) {
  const identity = getProcessIdentity(rec.pid);
  if (!identity) {
    throw serviceFailure(rec, 'IDENTITY_NOT_FOUND', `无法读取 ${rec.name} 的 PID ${rec.pid}`);
  }
  const scriptMatched = commandLineHasScript(identity.commandLine, rec.script);
  const tokens = splitCommandLineTokens(identity.commandLine);
  const creationMatched = !rec.identityAtStart?.creationDate
    || !identity.creationDate
    || String(identity.creationDate) === String(rec.identityAtStart.creationDate);
  const ports = getListeningPortsForPid(rec.pid);
  const expectedPorts = [...expected.expectedPorts].sort((a, b) => a - b);
  const portsMatch = JSON.stringify(ports) === JSON.stringify(expectedPorts);
  const scriptUnderCode = isSameOrInside(realpathLoose(rec.script), realpathLoose(expected.codeRoot));
  const checks = {
    identity: true,
    scriptMatched,
    creationMatched,
    scriptUnderCode,
    listeningPorts: ports,
    expectedPorts,
    portsMatch,
  };
  if (!scriptMatched || !creationMatched || !scriptUnderCode || !portsMatch) {
    throw serviceFailure(rec, 'IDENTITY_VERIFICATION_FAILED', `${rec.name} 身份/监听/代码路径核对失败`, checks);
  }
  if (expected.mustArgs) {
    const missingArgs = expected.mustArgs.filter((arg) => !tokens.includes(String(arg)));
    checks.argsMatched = missingArgs.length === 0;
    checks.missingArgs = missingArgs;
    if (missingArgs.length) {
      throw serviceFailure(rec, 'IDENTITY_VERIFICATION_FAILED', `${rec.name} 启动参数缺少预期值`, checks);
    }
  }
  return {
    name: rec.name,
    group: rec.group,
    pid: rec.pid,
    executablePath: identity.executablePath,
    script: rec.script,
    scriptMatched,
    creationMatched,
    scriptUnderCode,
    listeningPorts: ports,
    expectedPorts,
    portsMatch,
    codeRoot: expected.codeRoot,
    verified: true,
  };
}

function buildServiceSpecs(plan, runPaths) {
  const { oldCode, suiteCode, ports, targets } = plan;
  const oldMemoryRoot = join(oldCode, 'fishmem');
  const oldGovernorRoot = join(oldCode, 'context-governor');
  const suiteGovernorRoot = join(suiteCode, 'context-governor');
  const oldCoreScript = join(oldMemoryRoot, 'bin/mem-ui.mjs');
  const suiteCoreScript = join(suiteCode, 'suite.mjs');
  const oldCgScript = join(oldGovernorRoot, 'bin/context-governor.mjs');
  const suiteCgScript = join(suiteGovernorRoot, 'bin/context-governor.mjs');

  return [
    {
      name: 'old-core',
      group: 'old',
      script: oldCoreScript,
      args: [
        '--port', String(ports.oldStudio),
        '--host', '127.0.0.1',
        '--dir', plan.oldDataDir,
        '--no-auto-sync',
        '--proxy-port', String(ports.oldProxy),
        '--proxy-upstream', targets.oldUpstreamUrl.url,
      ],
      cwd: oldMemoryRoot,
      env: {},
      codeRoot: oldMemoryRoot,
      expectedPorts: [ports.oldStudio, ports.oldProxy],
      mustArgs: ['--port', String(ports.oldStudio), '--dir', plan.oldDataDir, '--proxy-port', String(ports.oldProxy)],
      logDir: runPaths.logsDir,
    },
    {
      name: 'suite-core',
      group: 'suite',
      script: suiteCoreScript,
      args: [],
      cwd: suiteCode,
      env: {
        MEMORYCORE_PORT: String(ports.suite),
        MEMORYCORE_DIR: plan.suiteDataDir,
        MEMORYCORE_UPSTREAM: targets.suiteUpstreamUrl.url,
      },
      codeRoot: suiteCode,
      expectedPorts: [ports.suite],
      mustArgs: [suiteCoreScript],
      logDir: runPaths.logsDir,
    },
    {
      name: 'old-cg',
      group: 'old',
      script: oldCgScript,
      args: [
        '--port', String(ports.oldCg),
        '--host', '127.0.0.1',
        '--upstream', targets.oldCgUpstreamUrl.url,
        '--organ-url', targets.oldCgOrganUrl.url,
        '--assemble-url', targets.oldCgAssembleUrl.url,
        '--state-dir', runPaths.oldCgStateDir,
      ],
      cwd: oldGovernorRoot,
      env: {
        CG_PORT: String(ports.oldCg),
        CG_HOST: '127.0.0.1',
        CG_UPSTREAM: targets.oldCgUpstreamUrl.url,
        CG_ORGAN_URL: targets.oldCgOrganUrl.url,
        CG_ASSEMBLE_URL: targets.oldCgAssembleUrl.url,
        CG_STATE_DIR: runPaths.oldCgStateDir,
      },
      codeRoot: oldGovernorRoot,
      expectedPorts: [ports.oldCg],
      mustArgs: ['--port', String(ports.oldCg), '--assemble-url', targets.oldCgAssembleUrl.url],
      logDir: runPaths.logsDir,
    },
    {
      name: 'suite-cg',
      group: 'suite',
      script: suiteCgScript,
      args: [
        '--port', String(ports.suiteCg),
        '--host', '127.0.0.1',
        '--upstream', targets.suiteCgUpstreamUrl.url,
        '--organ-url', targets.suiteCgOrganUrl.url,
        '--assemble-url', targets.suiteCgAssembleUrl.url,
        '--state-dir', runPaths.suiteCgStateDir,
      ],
      cwd: suiteGovernorRoot,
      env: {
        CG_PORT: String(ports.suiteCg),
        CG_HOST: '127.0.0.1',
        CG_UPSTREAM: targets.suiteCgUpstreamUrl.url,
        CG_ORGAN_URL: targets.suiteCgOrganUrl.url,
        CG_ASSEMBLE_URL: targets.suiteCgAssembleUrl.url,
        CG_STATE_DIR: runPaths.suiteCgStateDir,
      },
      codeRoot: suiteGovernorRoot,
      expectedPorts: [ports.suiteCg],
      mustArgs: ['--port', String(ports.suiteCg), '--assemble-url', targets.suiteCgAssembleUrl.url],
      logDir: runPaths.logsDir,
    },
  ];
}

function trimTrailingSlash(value) {
  return String(value || '').trim().replace(/\/+$/, '');
}

function samePath(a, b) {
  return normPath(a) === normPath(b);
}

async function verifyEndpoints(plan) {
  const { oldDataDir, suiteDataDir, ports, targets, urls } = plan;
  const oldPing = await fetchJson(`${urls.oldStudio}/api/ping`);
  const suitePing = await fetchJson(`${urls.suite}/api/ping`);
  const oldProxy = await healthOf(`${urls.oldProxy}/health`, 'memorycore-proxy');
  const suiteProxy = await healthOf(`${urls.suite}/health`, 'memorycore-proxy');
  const oldCg = await healthOf(`${urls.oldCg}/health`, 'context-governor');
  const suiteCg = await healthOf(`${urls.suiteCg}/health`, 'context-governor');
  const details = {
    oldPing: oldPing.json ? { ok: oldPing.json.ok, service: oldPing.json.service, root: oldPing.json.root } : null,
    suitePing: suitePing.json ? { ok: suitePing.json.ok, service: suitePing.json.service, root: suitePing.json.root } : null,
    oldProxy: oldProxy ? { upstream: oldProxy.upstream, autoExtract: oldProxy.autoExtract } : null,
    suiteProxy: suiteProxy ? { upstream: suiteProxy.upstream, autoExtract: suiteProxy.autoExtract } : null,
    oldCg: oldCg ? { upstream: oldCg.upstream, organUrl: oldCg.organUrl, assembleUrl: oldCg.assembleUrl } : null,
    suiteCg: suiteCg ? { upstream: suiteCg.upstream, organUrl: suiteCg.organUrl, assembleUrl: suiteCg.assembleUrl } : null,
  };
  const failures = [];
  if (!oldPing.json || oldPing.json.service !== 'memorycore-studio' || !samePath(oldPing.json.root || '', oldDataDir)) {
    failures.push('old Studio /api/ping 的数据根目录与 --old-data-dir 不一致');
  }
  if (!suitePing.json || suitePing.json.service !== 'memorycore-studio' || !samePath(suitePing.json.root || '', suiteDataDir)) {
    failures.push('Suite Studio /api/ping 的数据根目录与 --suite-data-dir 不一致');
  }
  if (!oldProxy || trimTrailingSlash(oldProxy.upstream).toLowerCase() !== trimTrailingSlash(targets.oldUpstreamUrl.url).toLowerCase()) {
    failures.push('旧版代理 /health 的 upstream 与配置不一致');
  }
  if (!suiteProxy || trimTrailingSlash(suiteProxy.upstream).toLowerCase() !== trimTrailingSlash(targets.suiteUpstreamUrl.url).toLowerCase()) {
    failures.push('Suite 代理 /health 的 upstream 与配置不一致');
  }
  if (!oldCg
    || trimTrailingSlash(oldCg.upstream).toLowerCase() !== trimTrailingSlash(targets.oldCgUpstreamUrl.url).toLowerCase()
    || trimTrailingSlash(oldCg.organUrl).toLowerCase() !== trimTrailingSlash(targets.oldCgOrganUrl.url).toLowerCase()
    || trimTrailingSlash(oldCg.assembleUrl).toLowerCase() !== trimTrailingSlash(targets.oldCgAssembleUrl.url).toLowerCase()) {
    failures.push('旧版 context-governor /health 配置与显式参数不一致');
  }
  if (!suiteCg
    || trimTrailingSlash(suiteCg.upstream).toLowerCase() !== trimTrailingSlash(targets.suiteCgUpstreamUrl.url).toLowerCase()
    || trimTrailingSlash(suiteCg.organUrl).toLowerCase() !== trimTrailingSlash(targets.suiteCgOrganUrl.url).toLowerCase()
    || trimTrailingSlash(suiteCg.assembleUrl).toLowerCase() !== trimTrailingSlash(targets.suiteCgAssembleUrl.url).toLowerCase()) {
    failures.push('Suite context-governor /health 配置与显式参数不一致');
  }
  if (!oldProxy || oldProxy.autoExtract !== false) failures.push('旧版代理 autoExtract 期望为 false');
  if (!suiteProxy || suiteProxy.autoExtract !== false) failures.push('Suite 代理 autoExtract 期望为 false');
  if (failures.length) {
    throw new ReplayRefusal('ENDPOINT_IDENTITY_MISMATCH', failures.join('; '), { details, failures });
  }
  if (samePath(oldPing.json.root, suitePing.json.root)) {
    throw new ReplayRefusal('REFUSED_DATA_DIR_SAME', '两个 Studio 报告的 data root 相同');
  }
  return { ok: true, details, explicitCgAssembleUrls: {
    old: oldCg.assembleUrl,
    suite: suiteCg.assembleUrl,
  } };
}

async function bringUpService(plan, rec) {
  const { ports, urls, targets } = plan;
  if (rec.name === 'old-core') {
    await waitServiceReady(rec, async () => {
      const ping = await fetchJson(`${urls.oldStudio}/api/ping`, { timeout: 900 });
      const health = await healthOf(`${urls.oldProxy}/health`, 'memorycore-proxy', 900);
      return Boolean(ping.ok && ping.json?.service === 'memorycore-studio' && health);
    });
    if (rec.logs.stdout.includes('检测到已有 memorycore 透明反代') || rec.logs.stderr.includes('降级警告')
      || !rec.logs.stdout.includes('伴随透明反代已就绪')) {
      throw serviceFailure(rec, 'OLD_PROXY_DEGRADED_OR_REUSED', '旧版伴随代理疑似复用已有实例或降级');
    }
  } else if (rec.name === 'suite-core') {
    await waitServiceReady(rec, async () => {
      const ping = await fetchJson(`${urls.suite}/api/ping`, { timeout: 900 });
      const health = await healthOf(`${urls.suite}/health`, 'memorycore-proxy', 900);
      return Boolean(ping.ok && ping.json?.service === 'memorycore-studio' && health);
    });
    if (rec.logs.stdout.includes('复用已运行的 Studio') || !rec.logs.stdout.includes('MemoryCore Studio')) {
      throw serviceFailure(rec, 'SUITE_REUSED_EXISTING_STUDIO', 'Suite 疑似复用了已运行的 Studio');
    }
  } else if (rec.name === 'old-cg' || rec.name === 'suite-cg') {
    const cgUrl = rec.name === 'old-cg' ? urls.oldCg : urls.suiteCg;
    await waitServiceReady(rec, async () => {
      const health = await healthOf(`${cgUrl}/health`, 'context-governor', 900);
      return Boolean(health);
    });
    if (!rec.logs.stdout.includes('[context-governor] 已启动')) {
      throw serviceFailure(rec, 'CG_STARTUP_BANNER_MISSING', 'context-governor 未输出启动横幅');
    }
  }
}

const PORT_LABELS = Object.freeze({
  oldStudio: '--old-studio-port',
  oldProxy: '--old-proxy-port',
  oldCg: '--old-cg-port',
  suite: '--suite-port',
  suiteCg: '--suite-cg-port',
  mock: '--mock-port',
});

function extractPossiblePorts(values) {
  const out = new Set();
  for (const list of values || []) {
    for (const value of Array.isArray(list) ? list : []) {
      if (Number.isInteger(value)) out.add(value);
    }
  }
  return [...out].sort((a, b) => a - b);
}

function staticDefaultDifference(plan) {
  const oldPorts = extractPossiblePorts([
    plan.defaultAssemblePorts.old.bin,
    plan.defaultAssemblePorts.old.client,
  ]);
  const suitePorts = extractPossiblePorts([
    plan.defaultAssemblePorts.suite.bin,
    plan.defaultAssemblePorts.suite.client,
  ]);
  return {
    status: 'static-only',
    oldDefaultAssemblePorts: plan.defaultAssemblePorts.old,
    suiteDefaultAssemblePorts: plan.defaultAssemblePorts.suite,
    oldPorts,
    suitePorts,
    differs: JSON.stringify(oldPorts) !== JSON.stringify(suitePorts),
    allDefaultsAreReservedProductionPorts: [...oldPorts, ...suitePorts]
      .every((p) => RESERVED_PRODUCTION_PORTS.has(p)),
    runtimeDefaultProbe: {
      status: 'skipped',
      reason: '默认地址指向生产端口（3737/3739），基线禁止调用；两组均通过显式 --*-cg-assemble-url / --*-cg-organ-url 覆盖。',
    },
  };
}

function buildBaseReport(plan) {
  const targetUrls = {};
  for (const [key, value] of Object.entries(plan.targets)) {
    targetUrls[key] = value?.url ?? String(value?.raw ?? '');
  }
  return {
    schema: 'recovery-correction-replay/v1',
    tool: 'MemoryCore v2.1 卡 C 隔离回放',
    mode: plan.mode,
    ok: false,
    startedAt: new Date().toISOString(),
    versions: {
      oldCommit: plan.opts.oldCommit,
      oldPatch: plan.opts.oldPatch || DEFAULT_VERSIONS.old.patch,
      suiteCandidateCommit: plan.opts.suiteCommit,
    },
    source: {
      oldCode: plan.oldCode,
      suiteCode: plan.suiteCode,
      codeFingerprint: plan.codeFingerprint,
    },
    snapshot: {
      dir: plan.snapshotDir,
      digestSha256: plan.snapshotInfo.digestSha256,
      files: plan.snapshotInfo.files,
    },
    safety: {
      reservedProductionPorts: [...RESERVED_PRODUCTION_PORTS],
      productionRoots: plan.productionRoots,
      defaultDifference: staticDefaultDifference(plan),
      realModelCallsBudget: 0,
      realModelCallsMade: 0,
      upstreamPolicy: '仅允许连接本次进程内模拟上游端口；不读取真实凭据。',
    },
    ports: { ...plan.ports },
    testAddresses: { ...plan.urls },
    explicitTargets: targetUrls,
    dataDirs: {
      old: { path: plan.oldDataDir, realPath: plan.dirs.old.real },
      suite: { path: plan.suiteDataDir, realPath: plan.dirs.suite.real },
    },
    selectedCases: plan.selectedCases.map((c) => c.id),
  };
}

function serializeError(error) {
  if (error instanceof ReplayRefusal) {
    return {
      name: error.name,
      code: error.code,
      message: error.message,
      details: error.details ?? {},
    };
  }
  return {
    name: error?.name || 'Error',
    code: error?.code || 'UNEXPECTED_ERROR',
    message: String(error?.message ?? error),
    details: {},
  };
}

function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function runPathsFor(plan) {
  const base = plan.allowedDataRoot || dirname(plan.oldDataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let runDir = join(base, `replay-runtime-${stamp}-${process.pid}`);
  let suffix = 1;
  while (existsSync(runDir)) {
    runDir = join(base, `replay-runtime-${stamp}-${process.pid}-${suffix}`);
    suffix += 1;
  }
  const logsDir = join(runDir, 'logs');
  const oldCgStateDir = join(runDir, 'old-cg-state');
  const suiteCgStateDir = join(runDir, 'suite-cg-state');
  for (const dir of [logsDir, oldCgStateDir, suiteCgStateDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return { runDir, logsDir, oldCgStateDir, suiteCgStateDir };
}

async function assertAllPortsFree(plan) {
  const checks = [];
  for (const [key, label] of Object.entries(PORT_LABELS)) {
    const result = await assertPortFree(plan.ports[key], label);
    checks.push({ key, label, port: result.port, free: result.free });
  }
  return checks;
}

function groupTarget(plan, group) {
  if (group === 'old') {
    return {
      group,
      label: '旧版',
      studioUrl: plan.urls.oldStudio,
      proxyUrl: plan.urls.oldProxy,
      cgUrl: plan.urls.oldCg,
      cgUpstreamUrl: plan.targets.oldCgUpstreamUrl.url,
      otherStudioUrl: plan.urls.suite,
    };
  }
  return {
    group,
    label: 'Suite',
    studioUrl: plan.urls.suite,
    proxyUrl: plan.urls.suite,
    cgUrl: plan.urls.suiteCg,
    cgUpstreamUrl: plan.targets.suiteCgUpstreamUrl.url,
    otherStudioUrl: plan.urls.oldStudio,
  };
}

function pushFailure(failures, scope, code, message, details = {}) {
  failures.push({ scope, code, message, details });
}

function answerFocus(caseDef, answer) {
  return {
    simulated: String(answer).startsWith('[模拟回答·非真实推理]'),
    missing_keypoints: missingKeypoints(answer, caseDef.expected_answer_keypoints),
    forbidden_assertions_found: (caseDef.forbidden_assertions || [])
      .filter((x) => String(answer).includes(String(x.contains ?? x)))
      .map((x) => ({ contains: String(x.contains ?? x), reason: x.reason || '' })),
    preview: [...String(answer)].slice(0, 1200).join(''),
  };
}

function contextChecks(caseDef, text) {
  const ev = caseDef.structured_evidence || {};
  return {
    missing_required: missingTokens(text, ev.required_context_all || []),
    forbidden_found: foundTokens(text, ev.forbidden_context_none || []),
  };
}

async function runRecallCheck(groupTarget, caseDef) {
  const failures = [];
  const res = await fetchJson(`${groupTarget.studioUrl}/api/v1/organ/recall`, {
    method: 'POST',
    timeout: 6000,
    json: { query: caseDef.query, limit: 20, fidelity: 'balanced' },
  });
  const json = res.json || {};
  if (res.status !== 200 || json.ok !== true) {
    pushFailure(failures, 'organ.recall', 'RECALL_HTTP_FAILED', `recall 失败：HTTP ${res.status}`, {
      error: res.error || json.error || '',
    });
  }
  const items = Array.isArray(json.items) ? json.items : [];
  const byId = new Map(items.map((item) => [String(item.id), item]));
  const ev = caseDef.structured_evidence || {};
  const missingNodes = [];
  const missingNodeTokens = {};
  for (const required of ev.required_nodes || []) {
    const item = byId.get(required.id);
    if (!item) {
      missingNodes.push(required.id);
      continue;
    }
    const missing = missingTokens(item.text || '', required.must_contain || []);
    if (missing.length) missingNodeTokens[required.id] = missing;
  }
  const forbiddenNodesReturned = (ev.forbidden_node_ids || []).filter((id) => byId.has(id));
  const allText = items.map((item) => String(item.text || '')).join('\n');
  const ctx = contextChecks(caseDef, allText);
  if (missingNodes.length) {
    pushFailure(failures, 'organ.recall', 'REQUIRED_NODES_MISSING', '召回缺少必需节点', { missingNodes });
  }
  if (Object.keys(missingNodeTokens).length) {
    pushFailure(failures, 'organ.recall', 'REQUIRED_NODE_TEXT_MISMATCH', '必需节点文本缺少断言词', {
      missingNodeTokens,
    });
  }
  if (forbiddenNodesReturned.length) {
    pushFailure(failures, 'organ.recall', 'FORBIDDEN_NODE_RETURNED', '召回返回了已墓碑/禁用节点', {
      forbiddenNodesReturned,
    });
  }
  if (ctx.missing_required.length || ctx.forbidden_found.length) {
    pushFailure(failures, 'organ.recall', 'RECALL_CONTEXT_MISMATCH', '召回上下文字段不满足要求', ctx);
  }
  return {
    pass: failures.length === 0,
    status: res.status,
    returnedIds: items.map((item) => item.id),
    missingNodes,
    missingNodeTokens,
    forbiddenNodesReturned,
    context: ctx,
    failures,
  };
}

async function runAssembleCheck(groupTarget, caseDef) {
  const failures = [];
  const sessionId = `replay-${groupTarget.group}-${caseDef.id}-assemble`;
  const res = await fetchJson(`${groupTarget.studioUrl}/api/v1/organ/assemble_request`, {
    method: 'POST',
    timeout: 6000,
    json: {
      session_id: sessionId,
      turn: caseDef.query,
      fidelity_budget: 'balanced',
    },
  });
  const json = res.json || {};
  if (res.status !== 200 || json.ok !== true) {
    pushFailure(failures, 'organ.assemble_request', 'ASSEMBLE_HTTP_FAILED',
      `assemble_request 失败：HTTP ${res.status}`, { error: res.error || json.error || '' });
  }
  const stable = json.stable_prefix || {};
  const mutable = json.mutable_suffix || {};
  const stableText = contentToText(stable.content ?? stable.text ?? '');
  const mutableText = contentToText(mutable.content ?? mutable.text ?? '');
  const fullText = [stableText, mutableText].filter(Boolean).join('\n');
  const ctx = contextChecks(caseDef, fullText);
  if (ctx.missing_required.length || ctx.forbidden_found.length) {
    pushFailure(failures, 'organ.assemble_request', 'ASSEMBLE_CONTEXT_MISMATCH',
      'assemble_request 内容不满足必需/禁止词', ctx);
  }
  const returnedIds = [
    ...(Array.isArray(stable.items) ? stable.items : []),
    ...(Array.isArray(mutable.items) ? mutable.items : []),
  ].map((item) => String(item?.id ?? ''));
  const forbiddenReturned = returnedIds.filter((id) => (caseDef.structured_evidence?.forbidden_node_ids || []).includes(id));
  if (forbiddenReturned.length) {
    pushFailure(failures, 'organ.assemble_request', 'FORBIDDEN_NODE_IN_ASSEMBLE',
      'assemble_request 返回了禁用节点', { forbiddenReturned });
  }
  if (!json.trace_id) {
    pushFailure(failures, 'organ.assemble_request', 'ASSEMBLE_TRACE_ID_MISSING', 'assemble_request 未返回 trace_id');
  }
  return {
    pass: failures.length === 0,
    status: res.status,
    traceId: json.trace_id || null,
    cacheBreakpointAt: json.cache_breakpoint_at ?? null,
    returnedIds,
    stableChars: [...stableText].length,
    mutableChars: [...mutableText].length,
    stablePrefixNonEmpty: Boolean(stableText.trim()),
    context: ctx,
    failures,
  };
}

async function runEvidenceChecks(groupTarget, caseDef) {
  const results = [];
  const failures = [];
  const reads = caseDef.structured_evidence?.required_evidence_reads || [];
  for (let index = 0; index < reads.length; index += 1) {
    const read = reads[index];
    const res = await fetchJson(`${groupTarget.studioUrl}/api/v1/organ/evidence`, {
      method: 'POST',
      timeout: 6000,
      json: { ref: read.ref, window: 1, maxChars: 600 },
    });
    const json = res.json || {};
    const turns = Array.isArray(json.turns) ? json.turns : [];
    const text = turns.map((turn) => contentToText(turn?.text ?? turn?.content ?? '')).join('\n');
    const missing = missingTokens(text, read.must_contain || []);
    const ok = res.status === 200 && json.ok === true && missing.length === 0;
    if (!ok) {
      pushFailure(failures, 'organ.evidence', 'EVIDENCE_READ_MISMATCH', `证据读取第 ${index + 1} 条不满足要求`, {
        index,
        status: res.status,
        ok: json.ok,
        missing,
        error: res.error || json.error || '',
      });
    }
    results.push({
      index,
      status: res.status,
      ok: json.ok === true,
      turnCount: turns.length,
      missing,
      pass: ok,
    });
  }
  return { pass: failures.length === 0, reads: results, failures };
}

function pickCapture(mock, beforeSeq, route, group, caseDef) {
  const matches = mock.captures.filter((cap) => cap.seq > beforeSeq
    && cap.route === route
    && cap.group === group
    && cap.caseId === caseDef.id);
  return { matches, capture: matches[0] || null };
}

function captureSummary(capture) {
  if (!capture) return null;
  const text = messagesText(capture.messages);
  return {
    seq: capture.seq,
    route: capture.route,
    group: capture.group,
    caseId: capture.caseId,
    model: capture.model,
    stream: capture.stream,
    messageCount: Array.isArray(capture.messages) ? capture.messages.length : 0,
    roles: (capture.messages || []).map((m) => m?.role || 'unknown'),
    contextChars: [...text].length,
    answerPreview: [...String(capture.answer || '')].slice(0, 1200).join(''),
    headerKeys: Object.keys(capture.headers || {}).sort(),
  };
}

async function runCoreProxyCheck(plan, groupTarget, caseDef, mock) {
  const failures = [];
  const sessionId = `replay-${groupTarget.group}-${caseDef.id}-core`;
  const beforeSeq = mock.captures.length ? mock.captures[mock.captures.length - 1].seq : 0;
  const res = await fetchJson(`${groupTarget.proxyUrl}/v1/chat/completions`, {
    method: 'POST',
    timeout: 8000,
    headers: {
      'x-memorycore-session': sessionId,
      'x-memorycore-persona': 'default',
      'x-replay-case': caseDef.id,
      'x-replay-route': 'core',
      'x-replay-group': groupTarget.group,
    },
    json: {
      model: 'mock-replay-model',
      stream: false,
      user: sessionId,
      messages: [
        { role: 'system', content: '[受控回放客户端] 只使用注入记忆回答。' },
        { role: 'user', content: caseDef.query },
      ],
    },
  });
  const injected = res.headers['x-memorycore-injected'] || '';
  const answer = contentToText(res.json?.choices?.[0]?.message?.content ?? '');
  if (res.status !== 200) {
    pushFailure(failures, 'core.proxy', 'CORE_HTTP_FAILED', `核心代理请求失败：HTTP ${res.status}`, {
      error: res.error || res.text.slice(0, 400),
    });
  }
  if (injected !== '1') {
    pushFailure(failures, 'core.proxy', 'CORE_NOT_INJECTED', '核心代理未确认注入记忆', {
      header: injected,
      degraded: res.headers['x-memorycore-degraded'] || '',
    });
  }
  const picked = pickCapture(mock, beforeSeq, 'core', groupTarget.group, caseDef);
  if (picked.matches.length !== 1) {
    pushFailure(failures, 'core.proxy', 'MOCK_CAPTURE_COUNT_MISMATCH', '核心代理到达模拟上游的请求数不是 1', {
      count: picked.matches.length,
    });
  }
  const capture = picked.capture;
  const contextText = capture ? messagesText(capture.messages) : '';
  const ctx = contextChecks(caseDef, contextText);
  if (!capture || ctx.missing_required.length || ctx.forbidden_found.length) {
    pushFailure(failures, 'core.proxy', 'CORE_CONTEXT_MISMATCH', '模拟上游捕获的注入上下文不满足要求', {
      captureFound: Boolean(capture),
      ...ctx,
    });
  }
  const focus = answerFocus(caseDef, answer);
  if (!answer) pushFailure(failures, 'core.proxy', 'CORE_ANSWER_MISSING', '核心代理响应缺少模拟回答');
  if (focus.missing_keypoints.length) {
    pushFailure(failures, 'core.proxy', 'CORE_KEYPOINTS_MISSING', '模拟回答缺少最终回答关键点', {
      missing: focus.missing_keypoints,
    });
  }
  if (focus.forbidden_assertions_found.length) {
    pushFailure(failures, 'core.proxy', 'CORE_FORBIDDEN_ASSERTION', '模拟回答含禁止断言', {
      found: focus.forbidden_assertions_found,
    });
  }
  return {
    pass: failures.length === 0,
    status: res.status,
    injected,
    sessionId,
    missingKeypoints: focus.missing_keypoints,
    forbiddenAssertionsFound: focus.forbidden_assertions_found,
    answer: focus,
    context: ctx,
    capture: captureSummary(capture),
    failures,
  };
}

function numberOrZero(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function statDelta(before, after, key) {
  return numberOrZero(after?.[key]) - numberOrZero(before?.[key]);
}

async function runCgProxyCheck(plan, groupTarget, caseDef, mock) {
  const failures = [];
  const sessionId = `replay-${groupTarget.group}-${caseDef.id}-cg`;
  const statsBefore = await fetchJson(`${groupTarget.cgUrl}/stats`, { timeout: 4000 });
  const beforeSeq = mock.captures.length ? mock.captures[mock.captures.length - 1].seq : 0;
  const res = await fetchJson(`${groupTarget.cgUrl}/v1/chat/completions`, {
    method: 'POST',
    timeout: 12000,
    headers: {
      'x-cg-session': sessionId,
      'x-memorycore-session': sessionId,
      'x-memorycore-persona': 'default',
      'x-replay-case': caseDef.id,
      'x-replay-route': 'cg',
      'x-replay-group': groupTarget.group,
    },
    json: {
      model: 'mock-replay-model',
      stream: false,
      user: sessionId,
      messages: [
        { role: 'system', content: '[受控回放客户端 · context-governor 路径] 只使用注入记忆回答。' },
        { role: 'user', content: caseDef.query },
      ],
    },
  });
  const statsAfter = await fetchJson(`${groupTarget.cgUrl}/stats`, { timeout: 4000 });
  const assemble = res.headers['x-cg-assemble'] || '';
  const traceId = res.headers['x-cg-trace-id'] || '';
  const breakpointRaw = res.headers['x-cg-breakpoint-index'];
  const breakpointIndex = breakpointRaw === undefined ? NaN : Number(breakpointRaw);
  const answer = contentToText(res.json?.choices?.[0]?.message?.content ?? '');
  if (res.status !== 200) {
    pushFailure(failures, 'cg.proxy', 'CG_HTTP_FAILED', `context-governor 请求失败：HTTP ${res.status}`, {
      error: res.error || res.text.slice(0, 400),
    });
  }
  if (assemble !== 'ok') {
    pushFailure(failures, 'cg.proxy', 'CG_ASSEMBLE_NOT_OK', 'context-governor 未确认 assemble=ok', {
      assemble,
      reason: res.headers['x-cg-assemble-reason'] || '',
    });
  }
  if (!traceId) {
    pushFailure(failures, 'cg.proxy', 'CG_TRACE_ID_MISSING', 'context-governor 未返回 x-cg-trace-id');
  }
  if (!Number.isFinite(breakpointIndex) || breakpointIndex < 0) {
    pushFailure(failures, 'cg.proxy', 'CG_BREAKPOINT_NOT_APPLIED', 'context-governor 未确认稳定前缀断点已套用', {
      breakpoint: breakpointRaw ?? null,
    });
  }

  let traceCheck = { pass: false };
  if (traceId) {
    const ownTrace = await fetchJson(
      `${groupTarget.studioUrl}/api/v1/organ/audit/traces/${encodeURIComponent(traceId)}`,
      { timeout: 5000 },
    );
    const otherTrace = await fetchJson(
      `${groupTarget.otherStudioUrl}/api/v1/organ/audit/traces/${encodeURIComponent(traceId)}`,
      { timeout: 5000 },
    );
    traceCheck = {
      pass: ownTrace.status === 200 && ownTrace.json?.ok === true && Boolean(ownTrace.json?.trace)
        && otherTrace.status === 404,
      traceId,
      ownStatus: ownTrace.status,
      ownFound: Boolean(ownTrace.json?.trace),
      ownSessionMatches: String(ownTrace.json?.trace?.sessionId ?? '') === sessionId,
      ownTraceOp: ownTrace.json?.trace?.op ?? null,
      otherGroupStatus: otherTrace.status,
      otherGroupTraceFound: Boolean(otherTrace.json?.trace),
    };
    if (!traceCheck.pass) {
      pushFailure(failures, 'cg.proxy', 'CG_TRACE_ATTRIBUTION_FAILED',
        'CG trace 未唯一归属本组 Studio（本组应 200、另一组应 404）', traceCheck);
    }
  }

  const statKeys = [
    'requests',
    'assembleCalls',
    'assembleOk',
    'assembleDegraded',
    'traceLookups',
    'traceLookupDegraded',
  ];
  const stats = {
    beforeOk: statsBefore.status === 200 && statsBefore.json?.ok === true,
    afterOk: statsAfter.status === 200 && statsAfter.json?.ok === true,
    delta: Object.fromEntries(statKeys.map((key) => [key, statDelta(statsBefore.json, statsAfter.json, key)])),
  };
  if (!stats.beforeOk || !stats.afterOk) {
    pushFailure(failures, 'cg.proxy', 'CG_STATS_UNAVAILABLE', '无法读取 context-governor /stats');
  } else if (stats.delta.assembleCalls < 1
    || stats.delta.assembleOk < 1
    || stats.delta.assembleDegraded !== 0
    || stats.delta.traceLookups < 1
    || stats.delta.traceLookupDegraded !== 0) {
    pushFailure(failures, 'cg.proxy', 'CG_STATS_MISMATCH',
      'CG 统计增量未确认一次成功的 assemble/trace 查询且无降级', stats.delta);
  }

  const picked = pickCapture(mock, beforeSeq, 'cg', groupTarget.group, caseDef);
  if (picked.matches.length !== 1) {
    pushFailure(failures, 'cg.proxy', 'MOCK_CAPTURE_COUNT_MISMATCH', 'CG 路径到达模拟上游的请求数不是 1', {
      count: picked.matches.length,
    });
  }
  const capture = picked.capture;
  const contextText = capture ? messagesText(capture.messages) : '';
  const ctx = contextChecks(caseDef, contextText);
  if (!capture || ctx.missing_required.length || ctx.forbidden_found.length) {
    pushFailure(failures, 'cg.proxy', 'CG_CONTEXT_MISMATCH', 'CG 路径到模拟上游的上下文不满足要求', {
      captureFound: Boolean(capture),
      ...ctx,
    });
  }
  const focus = answerFocus(caseDef, answer);
  if (!answer) pushFailure(failures, 'cg.proxy', 'CG_ANSWER_MISSING', 'CG 路径响应缺少模拟回答');
  if (focus.missing_keypoints.length) {
    pushFailure(failures, 'cg.proxy', 'CG_KEYPOINTS_MISSING', 'CG 路径模拟回答缺少最终回答关键点', {
      missing: focus.missing_keypoints,
    });
  }
  if (focus.forbidden_assertions_found.length) {
    pushFailure(failures, 'cg.proxy', 'CG_FORBIDDEN_ASSERTION', 'CG 路径模拟回答含禁止断言', {
      found: focus.forbidden_assertions_found,
    });
  }
  return {
    pass: failures.length === 0,
    status: res.status,
    assemble,
    traceId: traceId || null,
    breakpointIndex: Number.isFinite(breakpointIndex) ? breakpointIndex : null,
    sessionId,
    traceCheck,
    stats,
    missingKeypoints: focus.missing_keypoints,
    forbiddenAssertionsFound: focus.forbidden_assertions_found,
    answer: focus,
    context: ctx,
    capture: captureSummary(capture),
    failures,
  };
}

async function runCaseForGroup(plan, groupTarget, caseDef, mock) {
  const recall = await runRecallCheck(groupTarget, caseDef);
  const assemble = await runAssembleCheck(groupTarget, caseDef);
  const evidence = await runEvidenceChecks(groupTarget, caseDef);
  const coreProxy = await runCoreProxyCheck(plan, groupTarget, caseDef, mock);
  const cgProxy = await runCgProxyCheck(plan, groupTarget, caseDef, mock);
  const failures = [
    ...recall.failures,
    ...assemble.failures,
    ...evidence.failures,
    ...coreProxy.failures,
    ...cgProxy.failures,
  ];
  return {
    group: groupTarget.group,
    pass: failures.length === 0,
    recall,
    assemble,
    evidence,
    coreProxy,
    cgProxy,
    failures,
  };
}

async function runPreflight(plan, baseReport) {
  const report = { ...baseReport, finishedAt: null, preflight: null };
  let exitCode = 0;
  try {
    const portChecks = await assertAllPortsFree(plan);
    const dependencyChecks = {
      oldSegmentit: existsSync(join(plan.oldCode, 'fishmem/node_modules/segmentit')),
      suiteSegmentit: existsSync(join(plan.suiteCode, 'node_modules/segmentit')),
      oldCoreEntry: existsSync(join(plan.oldCode, 'fishmem/bin/mem-ui.mjs')),
      oldGovernorEntry: existsSync(join(plan.oldCode, 'context-governor/bin/context-governor.mjs')),
      suiteEntry: existsSync(join(plan.suiteCode, 'suite.mjs')),
      suiteGovernorEntry: existsSync(join(plan.suiteCode, 'context-governor/bin/context-governor.mjs')),
    };
    const missingDependencies = Object.entries(dependencyChecks)
      .filter(([, value]) => !value)
      .map(([key]) => key);
    if (missingDependencies.length) {
      throw new ReplayRefusal(
        'PREFLIGHT_DEPENDENCIES_MISSING',
        `预检缺少运行入口或最小依赖：${missingDependencies.join(', ')}`,
        { dependencyChecks },
      );
    }
    report.preflight = {
      portChecks,
      dependencyChecks,
      snapshotVerified: true,
      casesVerifiedAgainstSnapshot: true,
      defaultDifference: report.safety.defaultDifference,
      noServicesStarted: true,
      noDataDirectoriesWritten: true,
    };
    report.ok = true;
    report.finishedAt = new Date().toISOString();
  } catch (error) {
    report.ok = false;
    report.error = serializeError(error);
    report.finishedAt = new Date().toISOString();
    exitCode = 2;
  }
  return { report, exitCode };
}

async function runLiveReplay(plan, baseReport) {
  const report = {
    ...baseReport,
    finishedAt: null,
    portChecks: null,
    runtime: null,
    copiedSnapshots: null,
    services: [],
    endpoints: null,
    cases: [],
    summary: null,
    cleanup: null,
    mock: null,
  };
  const services = [];
  const specsByName = new Map(buildServiceSpecs(plan, {
    logsDir: '',
    oldCgStateDir: '',
    suiteCgStateDir: '',
  }).map((spec) => [spec.name, spec]));
  let mock = null;
  let runPaths = null;
  let setupError = null;
  let exitCode = 0;

  try {
    report.portChecks = await assertAllPortsFree(plan);
    runPaths = runPathsFor(plan);
    report.runtime = {
      runDir: runPaths.runDir,
      logsDir: runPaths.logsDir,
      oldCgStateDir: runPaths.oldCgStateDir,
      suiteCgStateDir: runPaths.suiteCgStateDir,
    };
    try {
      mock = await startMockModelServer({ port: plan.ports.mock });
    } catch (error) {
      throw new ReplayRefusal('MOCK_START_FAILED', `模拟上游启动失败：${error?.message ?? error}`, {
        port: plan.ports.mock,
      });
    }
    mock.setCases(plan.casesDoc.cases);
    const mockHealth = await fetchJson(`${plan.urls.mock}/health`, { timeout: 2000 });
    if (!mockHealth.ok || mockHealth.json?.service !== 'replay-mock-model'
      || mockHealth.json?.pid !== process.pid) {
      throw new ReplayRefusal('MOCK_IDENTITY_MISMATCH', '模拟上游健康检查身份不符');
    }
    report.mock = {
      port: plan.ports.mock,
      url: plan.urls.mock,
      pid: process.pid,
      service: 'replay-mock-model',
      nonRealInference: true,
      realModelCallsMade: 0,
    };

    const oldCopy = copySnapshotVerified(plan.snapshotDir, plan.oldDataDir, plan.snapshotInfo.digestSha256);
    const suiteCopy = copySnapshotVerified(plan.snapshotDir, plan.suiteDataDir, plan.snapshotInfo.digestSha256);
    report.copiedSnapshots = {
      old: {
        path: oldCopy.path,
        realPath: oldCopy.realPath,
        digestSha256: oldCopy.digestSha256,
        snapshotUnchanged: oldCopy.snapshotUnchanged,
        writableProbeOk: oldCopy.writable,
      },
      suite: {
        path: suiteCopy.path,
        realPath: suiteCopy.realPath,
        digestSha256: suiteCopy.digestSha256,
        snapshotUnchanged: suiteCopy.snapshotUnchanged,
        writableProbeOk: suiteCopy.writable,
      },
      distinctRealPaths: samePath(oldCopy.realPath, suiteCopy.realPath) === false,
    };
    if (!report.copiedSnapshots.distinctRealPaths) {
      throw new ReplayRefusal('REFUSED_DATA_DIR_SAME', '两份可写副本复制后真实路径相同');
    }

    const specs = buildServiceSpecs(plan, runPaths);
    for (const spec of specs) {
      const rec = spawnService(spec);
      services.push(rec);
      await bringUpService(plan, rec);
      const verified = await verifySpawnedService(rec, {
        codeRoot: spec.codeRoot,
        expectedPorts: spec.expectedPorts,
        mustArgs: spec.mustArgs,
      });
      report.services.push(verified);
      if (plan.opts.simulateFailureAfter === rec.name) {
        throw new ReplayRefusal(
          'SIMULATED_FAILURE',
          `按 --simulate-failure-after 在 ${rec.name} 启动后注入失败，验证仅清理本次实例`,
          { afterService: rec.name },
        );
      }
    }
    report.endpoints = await verifyEndpoints(plan);
    report.endpoints.snapshotDigestAfterRun = verifySnapshot(
      plan.snapshotDir,
      plan.snapshotInfo.digestSha256,
    ).digestSha256;

    for (const caseDef of plan.selectedCases) {
      const groups = {};
      for (const group of ['old', 'suite']) {
        const target = groupTarget(plan, group);
        try {
          groups[group] = await runCaseForGroup(plan, target, caseDef, mock);
        } catch (error) {
          groups[group] = {
            group,
            pass: false,
            failures: [{
              scope: `${group}.unexpected`,
              code: error?.code || 'GROUP_CHECK_EXCEPTION',
              message: String(error?.message ?? error),
              details: {},
            }],
          };
        }
      }
      report.cases.push({
        caseId: caseDef.id,
        type: caseDef.type,
        title: caseDef.title,
        pass: Boolean(groups.old?.pass && groups.suite?.pass),
        groups,
      });
    }
    if (plan.opts.supplement) {
      const { runSupplement } = await import('./lib/supplement.mjs');
      report.supplement = {};
      for (const group of ['old', 'suite']) {
        const name = group + '-core';
        const spec = specs.find(item => item.name === name);
        const original = services.find(item => item.name === name);
        const restart = async () => {
          const stopped = await terminateOwnedProcess({
            child: original.child, scriptAbs: original.script, identityAtStart: original.identityAtStart,
          });
          if (stopped.action !== 'terminated') throw new Error(name + ': ' + stopped.action);
          for (const port of spec.expectedPorts) await waitFor(() => isPortFree(port), 4000, 150);
          original.name += '-before-restart';
          const next = spawnService(spec);
          services.push(next);
          await bringUpService(plan, next);
          report.services.push(await verifySpawnedService(next, spec));
          await verifyEndpoints(plan);
          return { before: original.pid, after: next.pid };
        };
        report.supplement[group] = {};
        await runSupplement(groupTarget(plan, group), mock, restart, report.supplement[group]);
      }
    }
    const passedCases = report.cases.filter((item) => item.pass).length;
    const failedCases = report.cases.length - passedCases;
    report.summary = {
      totalCases: report.cases.length,
      passedCases,
      failedCases,
      groups: {
        old: report.cases.filter((item) => item.groups.old?.pass).length,
        suite: report.cases.filter((item) => item.groups.suite?.pass).length,
      },
      allCasesPassed: report.cases.length > 0 && failedCases === 0
        && Object.values(report.supplement || {}).every(result => result.pass),
      mockRequestsToConfiguredUpstream: mock.captures.length,
      realModelCallsMade: 0,
    };
    if (!report.cases.length) {
      throw new ReplayRefusal('NO_CASES_SELECTED', '未选中任何用例');
    }
    if (failedCases > 0) exitCode = 1;
  } catch (error) {
    setupError = error;
    report.error = serializeError(error);
    exitCode = 2;
  } finally {
    const cleanupServices = [];
    for (const rec of [...services].reverse()) {
      try {
        const result = await terminateOwnedProcess({
          child: rec.child,
          scriptAbs: rec.script,
          identityAtStart: rec.identityAtStart,
        });
        cleanupServices.push({ name: rec.name, ...result });
      } catch (error) {
        cleanupServices.push({
          name: rec.name,
          pid: rec.pid,
          action: 'cleanup-error',
          error: String(error?.message ?? error),
        });
      }
    }
    let mockClosed = false;
    let mockCloseError = '';
    if (mock) {
      try {
        await mock.close();
        mockClosed = true;
      } catch (error) {
        mockCloseError = String(error?.message ?? error);
      }
    }
    await sleep(200);
    const ownedPorts = new Set();
    for (const rec of services) {
      const spec = specsByName.get(rec.name);
      for (const port of spec?.expectedPorts || []) ownedPorts.add(port);
    }
    if (mock) ownedPorts.add(plan.ports.mock);
    const portRelease = [];
    for (const port of [...ownedPorts].sort((a, b) => a - b)) {
      let released = false;
      try {
        await waitFor(async () => isPortFree(port), 4000, 150);
        released = true;
      } catch {
        released = false;
      }
      portRelease.push({ port, released });
    }
    if (mock) {
      report.mock.close = { closed: mockClosed, error: mockCloseError || null };
      report.mock.capturesTotal = mock.captures.length;
      report.mock.capturesAllFromReplayClients = mock.captures.every((cap) => (
        Boolean(cap.caseId) && (cap.route === 'core' || cap.route === 'cg')
      ));
    }
    report.cleanup = {
      onlyProcessesSpawnedByThisRun: true,
      services: cleanupServices,
      mockClosed,
      ports: portRelease,
    };
    if (setupError) {
      report.ok = false;
      report.exitCode = 2;
    } else {
      const allCasesPassed = Boolean(report.summary?.allCasesPassed);
      report.ok = allCasesPassed && report.cleanup.ports.every((item) => item.released);
      report.exitCode = report.ok ? 0 : (allCasesPassed ? 2 : 1);
      exitCode = report.exitCode;
      if (!report.ok && !report.error) {
        report.error = {
          name: 'ReplayFailure',
          code: allCasesPassed ? 'CLEANUP_PORT_NOT_RELEASED' : 'CASES_FAILED',
          message: allCasesPassed ? '清理后仍有本次端口未释放' : '存在未通过的黄金用例',
          details: {},
        };
      }
    }
    report.finishedAt = new Date().toISOString();
    if (runPaths) {
      for (const rec of services) {
        writeFileSync(join(runPaths.logsDir, `${rec.name}.stdout.log`), rec.logs.stdout, 'utf8');
        writeFileSync(join(runPaths.logsDir, `${rec.name}.stderr.log`), rec.logs.stderr, 'utf8');
      }
      if (mock) writeJson(join(runPaths.logsDir, 'mock-captures.json'), mock.captures);
      writeJson(join(runPaths.logsDir, 'result.json'), report);
    }
    if (plan.opts.out) writeJson(resolve(plan.opts.out), report);
  }
  return { report, exitCode };
}

function outPathFromArgv(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') return argv[i + 1] || '';
    if (argv[i].startsWith('--out=')) return argv[i].slice('--out='.length);
  }
  return '';
}

function emitReport(report, outPath) {
  if (outPath) writeJson(resolve(outPath), report);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

async function main() {
  const argv = process.argv.slice(2);
  const { opts, ports } = parseArgs(argv);
  if (opts.allocateFreePorts) {
    const picked = await allocateFreePorts(6);
    const payload = {
      ok: true,
      allocation: 'ephemeral-free-loopback-ports',
      reservedProductionPorts: [...RESERVED_PRODUCTION_PORTS],
      ports: {
        oldStudio: picked[0],
        oldProxy: picked[1],
        oldCg: picked[2],
        suite: picked[3],
        suiteCg: picked[4],
        mock: picked[5],
      },
      portsList: picked,
    };
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return 0;
  }
  if (!['preflight', 'smoke', 'full'].includes(opts.mode)) {
    throw new ReplayRefusal('UNKNOWN_MODE', `未知模式：${opts.mode}（仅支持 preflight / smoke / full）`);
  }
  const plan = await buildPlan(opts, ports);
  const base = buildBaseReport(plan);
  if (plan.mode === 'preflight') {
    const { report, exitCode } = await runPreflight(plan, base);
    emitReport(report, opts.out);
    return exitCode;
  }
  if (!plan.selectedCases.length) {
    throw new ReplayRefusal('NO_CASES_SELECTED', '未选中任何用例');
  }
  const { report, exitCode } = await runLiveReplay(plan, base);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return exitCode;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error) => {
    const payload = {
      schema: 'recovery-correction-replay/v1',
      tool: 'MemoryCore v2.1 卡 C 隔离回放',
      ok: false,
      finishedAt: new Date().toISOString(),
      error: serializeError(error),
    };
    const outPath = outPathFromArgv(process.argv.slice(2));
    if (outPath) {
      try {
        writeJson(resolve(outPath), payload);
      } catch {
        /* 无法落盘时仍向 stdout 输出错误 JSON */
      }
    }
    process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    process.exitCode = error instanceof ReplayRefusal ? 2 : 1;
  });
