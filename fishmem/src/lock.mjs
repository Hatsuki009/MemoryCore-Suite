// @ts-check
// 锁：`<nodes>/.lock/` 目录 + 里面的 owner.json（规格 §9.2）
//
// 设计要点，全部来自规格，不要改：
//   1. 锁是**目录**。mkdir 是原子的，Windows 与 POSIX 一致；Node 没有跨平台的
//      文件锁原语，这是唯一能用的做法。
//   2. 正常持锁 < 5 秒（一次写入 = 几行 append + 一次 stat）。staleMs 默认 60 秒
//      = 正常值的 12 倍，是「年龄阈值」的参照系。
//   3. 残留判定三条件**全满足**才算：年龄超了 + 本机 pid 已退出 + owner.json 可解析。
//      每条都挡掉一类真实误判（长 GC／跨机器共享目录／半个文件）。
//   4. **永不自动删。** acquire 遇到 stale 也只会等到超时，然后报 BUSY 并提示
//      `mem doctor --fix`。误删一条活锁 = 两个写者交错 append，那正是锁要防的 bug；
//      留一条残留锁的代价只是人工跑一次命令。

import { mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { hostname } from 'node:os';

import { localIso } from './time.mjs';

export const LOCK_DIRNAME = '.lock';
export const OWNER_FILE = 'owner.json';

export class LockBusyError extends Error {
  constructor(message, report) {
    super(message);
    this.name = 'LockBusyError';
    this.report = report;
  }
}

export const lockDirOf = (nodesDir) => join(nodesDir, LOCK_DIRNAME);
export const ownerPathOf = (nodesDir) => join(lockDirOf(nodesDir), OWNER_FILE);

/** 本机 hostname，小写（跨大小写比较用；Windows 上 hostname 大小写不稳定） */
export const thisHost = () => hostname().toLowerCase();

/**
 * 读 owner.json。**永远不抛** —— 读不出来就是「不可判定」，不是错误。
 * @returns {{ok:boolean, owner:{pid?:number, host?:string, cmd?:string, ts?:string}|null, error:string|null}}
 */
export function readOwner(nodesDir) {
  const p = ownerPathOf(nodesDir);
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch (e) {
    return { ok: false, owner: null, error: e.code === 'ENOENT' ? 'owner.json 不存在' : e.message };
  }
  try {
    /** @type {{ pid?: number, host?: string, cmd?: string, ts?: string }} */
    const o = JSON.parse(raw);
    if (!o || typeof o !== 'object' || Array.isArray(o)) {
      return { ok: false, owner: null, error: 'owner.json 不是对象' };
    }
    if (!Number.isInteger(o.pid) || typeof o.host !== 'string') {
      return { ok: false, owner: o, error: 'owner.json 缺 pid 或 host' };
    }
    return { ok: true, owner: o, error: null };
  } catch (e) {
    return { ok: false, owner: null, error: `owner.json 不是合法 JSON：${e.message}` };
  }
}

/** pid 在本机是否还活着。EPERM = 活着但不同用户（算活），ESRCH = 已退出 */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * 锁的现状。`doctor` 与 `acquireLock` 共用这一个判定，避免两处逻辑走岔。
 *
 * state:
 *   free     —— 没有锁目录
 *   held     —— 本机、pid 活着（无论年龄多大都算活着）
 *   young    —— 本机、pid 已退出，但年龄还没到 staleMs（可能刚创建还没写 owner，等）
 *   stale    —— **三条件全满足**，可安全删除
 *   foreign  —— 别的 host 持有，永不判残留
 *   unknown  —— owner.json 读不出来，只报「可能残留」
 */
export function staleReport(nodesDir, { now = Date.now(), staleMs = 60_000, host = thisHost() } = {}) {
  const dir = lockDirOf(nodesDir);
  if (!existsSync(dir)) return { state: 'free', owner: null, ageMs: 0, deletable: false, reason: '没有锁目录' };

  let ageMs = 0;
  try {
    ageMs = Math.max(0, now - statSync(dir).mtimeMs);
  } catch {
    ageMs = 0;
  }

  const { ok, owner, error } = readOwner(nodesDir);
  const base = { owner, ageMs, staleMs };

  if (!ok) {
    return {
      ...base,
      state: 'unknown',
      deletable: false,
      reason: `锁目录存在但 ${error}；**可能残留，也可能正在被写**，不敢自动删`,
    };
  }

  const sameHost = String(owner.host).toLowerCase() === host;
  if (!sameHost) {
    return {
      ...base,
      state: 'foreign',
      deletable: false,
      reason: `由另一台机器 ${owner.host} 持有（pid ${owner.pid}）—— 跨机器共享目录下 pid 当然不在本机，永不判残留`,
    };
  }

  if (pidAlive(owner.pid)) {
    return { ...base, state: 'held', deletable: false, reason: `PID ${owner.pid} 仍在运行` };
  }

  if (ageMs < staleMs) {
    return {
      ...base,
      state: 'young',
      deletable: false,
      reason: `PID ${owner.pid} 已退出，但锁只有 ${(ageMs / 1000).toFixed(1)}s（阈值 ${staleMs / 1000}s）—— 可能刚创建还没写完 owner.json`,
    };
  }

  return {
    ...base,
    state: 'stale',
    deletable: true,
    reason: `PID ${owner.pid}（${owner.host}, ${owner.cmd ?? '?'}, ${owner.ts ?? '?'}）已退出，锁已存在 ${(ageMs / 1000).toFixed(1)}s`,
  };
}

/** 阻塞 ms（同步路径需要它；Node 里唯一不 spin CPU 的同步等待） */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 占锁。拿不到就每 50ms 重试，总超时 `timeoutMs`，超时抛 LockBusyError。
 *
 * @returns {{release:()=>void, owner:object, waitedMs:number}}
 */
export function acquireLock(
  nodesDir,
  {
    timeoutMs = 5000,
    staleMs = 60_000,
    cmd = 'write',
    pid = process.pid,
    host = thisHost(),
    now = Date.now,
    sleep = sleepSync,
    retryMs = 50,
  } = {},
) {
  const dir = lockDirOf(nodesDir);
  const started = now();
  const owner = { pid, host, ts: localIso(new Date(started)), cmd };

  for (;;) {
    mkdirSync(nodesDir, { recursive: true });
    try {
      mkdirSync(dir); // 原子
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const elapsed = now() - started;
      if (elapsed >= timeoutMs) {
        const rep = staleReport(nodesDir, { now: now(), staleMs, host });
        const hint =
          rep.state === 'stale'
            ? '\n锁看起来是残留（持有者已退出）。清理请显式执行：mem doctor --fix'
            : `\n持有者：${rep.owner ? `pid ${rep.owner.pid}@${rep.owner.host} ${rep.owner.cmd ?? ''} ${rep.owner.ts ?? ''}` : '未知'}\n原因：${rep.reason}`;
        throw new LockBusyError(`等锁超过 ${timeoutMs}ms，放弃。${hint}`, rep);
      }
      sleep(retryMs);
      continue;
    }

    // 抢到了：立刻写 owner.json（写失败就把锁还回去，不能留个没主的锁）
    try {
      writeFileSync(ownerPathOf(nodesDir), JSON.stringify(owner) + '\n', { flag: 'wx' });
    } catch (e) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 还锁失败也不要吞掉原始错误 */
      }
      throw e;
    }

    let released = false;
    return {
      owner,
      waitedMs: now() - started,
      release() {
        if (released) return;
        released = true;
        rmSync(dir, { recursive: true, force: true });
      },
    };
  }
}

/** 持锁跑一段同步逻辑，异常也保证放锁 */
export function withLock(nodesDir, opts, fn) {
  const lock = acquireLock(nodesDir, opts);
  try {
    return fn(lock);
  } finally {
    lock.release();
  }
}

/**
 * `mem doctor --fix` 用：删前**重新**验一遍三条件（报告与清理之间可能被抢）。
 * @returns {{removed:boolean, report:object}}
 */
export function breakStaleLock(nodesDir, opts = {}) {
  const report = staleReport(nodesDir, opts);
  if (!report.deletable) return { removed: false, report };
  rmSync(lockDirOf(nodesDir), { recursive: true, force: true });
  return { removed: true, report };
}
