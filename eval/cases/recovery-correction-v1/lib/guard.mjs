// 回放安全护栏：目标端口/地址/目录/链接/快照校验。
// 所有拒绝都抛出 ReplayRefusal，调用方不得捕获后继续启动服务。

import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import net from 'node:net';

export const RESERVED_PRODUCTION_PORTS = Object.freeze(
  new Set([3000, 3001, 3246, 3425, 3736, 3737, 3738, 3739, 3740, 3741, 3742, 3743]),
);

export class ReplayRefusal extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'ReplayRefusal';
    this.code = code;
    this.details = details;
  }
}

const isWin = process.platform === 'win32';

export function normPath(p) {
  const abs = resolve(String(p));
  return isWin ? abs.toLowerCase() : abs;
}

export function isSameOrInside(child, parent) {
  const c = normPath(child);
  const p = normPath(parent);
  return c === p || c.startsWith(`${p}${sep}`);
}

export function realpathLoose(p) {
  let cur = resolve(String(p));
  const tail = [];
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    tail.unshift(basename(cur));
    cur = parent;
  }
  let real = cur;
  if (existsSync(cur)) {
    try {
      real = realpathSync.native(cur);
    } catch {
      real = realpathSync(cur);
    }
  }
  return resolve(real, ...tail);
}

function linkComponents(p) {
  const out = [];
  let cur = resolve(String(p));
  while (true) {
    try {
      if (lstatSync(cur).isSymbolicLink()) out.push(cur);
    } catch {
      /* 路径尚未创建，继续向上查父目录 */
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return out;
}

export function parsePort(raw, label, { reserved = RESERVED_PRODUCTION_PORTS } = {}) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) {
    throw new ReplayRefusal('INVALID_PORT', `${label} 必须是 1-65535 的整数：${text}`);
  }
  const port = Number(text);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ReplayRefusal('INVALID_PORT', `${label} 超出 1-65535：${text}`);
  }
  if (reserved.has(port)) {
    throw new ReplayRefusal(
      'REFUSED_PRODUCTION_TARGET',
      `${label}=${port} 命中生产服务端口保留集，拒绝探测或连接`,
      { label, port, reserved: [...reserved].sort((a, b) => a - b) },
    );
  }
  return port;
}

export function parseLoopbackTargetUrl(raw, label, { allowedPorts = null } = {}) {
  const text = String(raw ?? '').trim();
  let u;
  try {
    u = new URL(text);
  } catch {
    throw new ReplayRefusal('INVALID_URL', `${label} 不是合法 URL：${text}`);
  }
  if (u.protocol !== 'http:') {
    throw new ReplayRefusal('INVALID_URL', `${label} 只允许 http://127.0.0.1：${text}`);
  }
  if (u.hostname !== '127.0.0.1') {
    throw new ReplayRefusal(
      'REFUSED_NON_LOOPBACK_TARGET',
      `${label} 只允许 127.0.0.1 回环地址，收到 ${u.hostname}`,
    );
  }
  if (u.username || u.password) {
    throw new ReplayRefusal('INVALID_URL', `${label} 不允许携带凭据`);
  }
  const port = Number(u.port || 80);
  if (RESERVED_PRODUCTION_PORTS.has(port)) {
    throw new ReplayRefusal(
      'REFUSED_PRODUCTION_TARGET',
      `${label} 指向生产端口 ${port}，拒绝使用`,
      { label, url: text, port },
    );
  }
  if (!allowedPorts || !allowedPorts.has(port)) {
    throw new ReplayRefusal(
      'REFUSED_UNEXPECTED_TARGET',
      `${label} 必须指向本次回放显式分配的非生产端口（收到 ${port}）`,
      { label, url: text, port, allowedPorts: allowedPorts ? [...allowedPorts] : null },
    );
  }
  return {
    raw: text,
    url: u.href,
    origin: u.origin,
    port,
    pathname: u.pathname,
  };
}

export function isPortFree(port, host = '127.0.0.1') {
  return new Promise((resolvePromise) => {
    const server = net.createServer();
    server.unref();
    server.once('error', () => resolvePromise(false));
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => resolvePromise(true));
    });
  });
}

export async function probeOccupiedPort(port) {
  const base = `http://127.0.0.1:${port}`;
  const fetchShort = async (path) => {
    try {
      const res = await fetch(`${base}${path}`, {
        signal: AbortSignal.timeout(450),
        redirect: 'error',
      });
      if (!res.ok) return null;
      return await res.json().catch(() => null);
    } catch {
      return null;
    }
  };
  const ping = await fetchShort('/api/ping');
  if (ping?.service === 'memorycore-studio') {
    return { occupied: true, kind: 'memorycore-studio', port, service: ping.service };
  }
  const health = await fetchShort('/health');
  if (health?.service === 'memorycore-proxy') {
    return { occupied: true, kind: 'memorycore-proxy', port, service: health.service };
  }
  if (health?.service === 'context-governor') {
    return { occupied: true, kind: 'context-governor', port, service: health.service };
  }
  return { occupied: true, kind: 'other-listener', port };
}

export async function assertPortFree(port, label) {
  if (await isPortFree(port)) return { port, free: true };
  const probe = await probeOccupiedPort(port);
  throw new ReplayRefusal(
    'REFUSED_PORT_IN_USE_OR_REUSE',
    `${label}=${port} 已被占用（${probe.kind}），拒绝复用旧实例或与既有进程冲突`,
    { label, port, probe },
  );
}

function validateOneDataDir(dir, label, opts) {
  if (!dir) throw new ReplayRefusal('MISSING_DATA_DIR', `必须显式提供 ${label}`);
  const abs = resolve(String(dir));
  if (!isAbsolute(abs)) throw new ReplayRefusal('INVALID_DATA_DIR', `${label} 必须是绝对路径`);
  const real = realpathLoose(abs);
  const links = linkComponents(abs);

  for (const root of opts.productionRoots) {
    if (isSameOrInside(real, root) || isSameOrInside(root, real)) {
      throw new ReplayRefusal(
        'REFUSED_PRODUCTION_TARGET',
        `${label} 与生产根目录重叠：${real}`,
        { label, dataDir: real, productionRoot: root },
      );
    }
  }
  for (const [name, root] of Object.entries(opts.sourceRoots)) {
    if (isSameOrInside(real, root)) {
      throw new ReplayRefusal(
        'REFUSED_SOURCE_TREE_TARGET',
        `${label} 位于源码目录 ${name}（${root}）内，数据副本不得写进源码树`,
        { label, dataDir: real, sourceRoot: root, source: name },
      );
    }
  }
  if (opts.snapshotReal) {
    if (isSameOrInside(real, opts.snapshotReal) || isSameOrInside(opts.snapshotReal, real)) {
      throw new ReplayRefusal(
        'REFUSED_INITIAL_SNAPSHOT_OVERLAP',
        `${label} 与初始快照目录重叠（初始快照必须保持只读）`,
        { label, dataDir: real, snapshotDir: opts.snapshotReal },
      );
    }
  }
  if (opts.allowedDataRoot && !isSameOrInside(real, opts.allowedDataRoot)) {
    throw new ReplayRefusal(
      'REFUSED_DATA_ROOT_OUTSIDE_ALLOWED',
      `${label} 不在本批允许写入的隔离根目录内`,
      { label, dataDir: real, allowedRoot: opts.allowedDataRoot },
    );
  }

  if (existsSync(abs)) {
    const st = lstatSync(abs);
    if (!st.isDirectory() && !st.isSymbolicLink()) {
      throw new ReplayRefusal('REFUSED_DATA_DIR_NOT_DIRECTORY', `${label} 已存在但不是目录：${abs}`);
    }
    if (st.isDirectory()) {
      // 目录存在：可以是空的；非空目录不允许覆盖已有测试数据。
      const entries = readdirSync(abs);
      if (entries.length > 0) {
        throw new ReplayRefusal(
          'REFUSED_DATA_DIR_NOT_EMPTY',
          `${label} 非空，拒绝覆盖已有内容；每批请使用新的时间戳隔离目录`,
          { label, dataDir: abs, entryCount: entries.length },
        );
      }
    }
  }
  return { abs, real, links };
}

export function assertDataDirs({
  oldDir,
  suiteDir,
  snapshotDir,
  productionRoots = [],
  sourceRoots = {},
  allowedDataRoot = null,
}) {
  const snapshotReal = realpathLoose(snapshotDir);
  const prodReals = productionRoots.filter(Boolean).map((p) => realpathLoose(p));
  const srcReals = Object.fromEntries(
    Object.entries(sourceRoots).filter(([, p]) => p).map(([k, p]) => [k, realpathLoose(p)]),
  );
  const opts = {
    productionRoots: prodReals,
    sourceRoots: srcReals,
    snapshotReal,
    allowedDataRoot: allowedDataRoot ? realpathLoose(allowedDataRoot) : null,
  };
  const a = validateOneDataDir(oldDir, '--old-data-dir', opts);
  const b = validateOneDataDir(suiteDir, '--suite-data-dir', opts);

  if (a.real === b.real) {
    throw new ReplayRefusal(
      'REFUSED_DATA_DIR_SAME',
      '两份写入目录指向同一真实目录（含链接/联接），拒绝共享可写副本',
      {
        oldDir: a.abs,
        suiteDir: b.abs,
        oldReal: a.real,
        suiteReal: b.real,
        links: { old: a.links, suite: b.links },
      },
    );
  }
  if (isSameOrInside(a.real, b.real) || isSameOrInside(b.real, a.real)) {
    throw new ReplayRefusal(
      'REFUSED_DATA_DIR_NESTED',
      '两份写入目录互为相同或嵌套关系，拒绝',
      { oldReal: a.real, suiteReal: b.real },
    );
  }
  return { old: a, suite: b };
}

function listFiles(dir, base = dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) listFiles(full, base, out);
    else out.push(relative(base, full).replace(/\\/g, '/'));
  }
  return out;
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

export function verifySnapshot(snapshotDir, expectedDigest = null) {
  const dir = resolve(snapshotDir);
  const checksumPath = join(dir, 'CHECKSUMS.sha256');
  if (!existsSync(dir) || !existsSync(checksumPath)) {
    throw new ReplayRefusal('SNAPSHOT_MISSING', `初始快照缺少 CHECKSUMS.sha256：${dir}`);
  }

  const rawText = readFileSync(checksumPath, 'utf8').replace(/\r\n/g, '\n');
  const digest = createHash('sha256').update(rawText).digest('hex');
  if (expectedDigest && digest !== expectedDigest) {
    throw new ReplayRefusal(
      'SNAPSHOT_DIGEST_MISMATCH',
      '初始快照 CHECKSUMS.sha256 聚合摘要与 cases.json 不一致',
      { expected: expectedDigest, actual: digest },
    );
  }

  const listed = new Map();
  for (const line of rawText.split('\n')) {
    if (!line.trim()) continue;
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) {
      throw new ReplayRefusal('SNAPSHOT_CHECKSUM_FORMAT', `CHECKSUMS.sha256 行格式不可识别：${line}`);
    }
    if (listed.has(m[2])) {
      throw new ReplayRefusal('SNAPSHOT_CHECKSUM_DUPLICATE', `CHECKSUMS.sha256 重复条目：${m[2]}`);
    }
    listed.set(m[2], m[1]);
  }

  const actualFiles = listFiles(dir).filter((f) => f !== 'CHECKSUMS.sha256').sort();
  const listedFiles = [...listed.keys()].sort();
  if (JSON.stringify(actualFiles) !== JSON.stringify(listedFiles)) {
    throw new ReplayRefusal(
      'SNAPSHOT_FILE_SET_MISMATCH',
      '快照文件清单与 CHECKSUMS.sha256 不一致',
      { actualFiles, listedFiles },
    );
  }
  for (const [rel, expectedSha] of listed) {
    const actualSha = sha256File(join(dir, rel));
    if (actualSha !== expectedSha) {
      throw new ReplayRefusal(
        'SNAPSHOT_FILE_HASH_MISMATCH',
        `快照文件校验失败：${rel}`,
        { file: rel, expected: expectedSha, actual: actualSha },
      );
    }
  }

  const manifestPath = join(dir, 'MANIFEST.json');
  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  return {
    ok: true,
    path: dir,
    digestSha256: digest,
    files: actualFiles.length,
    manifest,
  };
}

export function verifyCasesAgainstSnapshot(cases, manifest) {
  const nodeIds = new Set((manifest.nodes ?? []).map((n) => n.id));
  const tombMap = new Map((manifest.tombstones ?? []).map((t) => [t.id, t.supersededBy ?? null]));
  const failures = [];
  for (const c of cases.cases ?? []) {
    const ev = c.structured_evidence ?? {};
    for (const node of ev.required_nodes ?? []) {
      if (!nodeIds.has(node.id)) failures.push(`${c.id}: 必需节点不存在 ${node.id}`);
    }
    for (const tomb of ev.tombstones ?? []) {
      if (!tombMap.has(tomb.dead)) failures.push(`${c.id}: 期望墓碑缺失 ${tomb.dead}`);
      else if (tombMap.get(tomb.dead) !== tomb.supersededBy) {
        failures.push(`${c.id}: 墓碑 ${tomb.dead} 期望指向 ${tomb.supersededBy}，实际 ${tombMap.get(tomb.dead)}`);
      }
    }
    for (const oldId of ev.forbidden_node_ids ?? []) {
      if (!nodeIds.has(oldId)) failures.push(`${c.id}: 禁用节点不存在 ${oldId}`);
    }
  }
  if (failures.length) {
    throw new ReplayRefusal('CASES_SNAPSHOT_MISMATCH', failures.join('; '), { failures });
  }
  return { ok: true, checkedCases: cases.cases?.length ?? 0 };
}
