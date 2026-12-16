// 快照：库在某个时刻的**完整副本**（目录式，不压缩）。
//
// 为什么需要它 —— 回滚有两种，作用范围完全不同：
//
//   ① 操作级回滚（applyDigest 的 rollout）：救的是**某一次**整理。
//      它把那一批操作撤掉，前提是"这一批坏了、之前是好的"。
//   ② 时间级回滚（就是这里）：救的是**累积性损坏**。
//      每天改一点点，每天的 doctor 和基线都"没变差"，三个月后库已经面目全非 ——
//      那时没有任何一个"变差的那一天"可以回滚到，因为每一天都不差。
//      能救这种情况的只有"独立于操作的、按时间排列的回滚点"。
//
// 所以这两层不是重复，是**两个不同的失败模式各一个解**。只有 ① 的话，
// 一个缓慢漂移的判据（比如某个阈值悄悄宽了一点点）会把库慢慢带偏而没人能回去。
//
// 为什么是目录、不打包成 tar.gz：快照的第一用途是**给人看和给 grep/diff 用**。
// 压成一个 blob 之后，"周二那份里这条记忆是什么样"就得先解压才能答，
// 而那些文件加起来才几百 KB —— 省下的空间不值得换来这一步。

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { REL, loadLibrary, readJsonl } from './store.mjs';
import { computeBaseline, healthOf } from './baseline.mjs';
import { localIso, localMonth, parseIso } from './time.mjs';
import { sha1 } from './text.mjs';

/**
 * 快照要收哪些文件。**目录结构在快照里原样保留**（nodes/、narrative/、work/）。
 *
 * 为什么保留层级而不是全摊平到一层：
 *   摊平之后"快照目录"就不是一个**能直接用的库根**了 —— loadLibrary 找的是
 *   `<root>/nodes/nodes.jsonl`，摊平的 `nodes.jsonl` 它看不见，于是
 *   MANIFEST 里的基线分数永远算不出来（第一版就是摊平的，这个坑当场就踩到了）。
 *   保留层级换来两件事：① 快照能算自己的分数、能校验自己是自洽的；
 *   ② 恢复就是一次纯拷贝，不需要一张"摊平名 → 真名"的映射表（那是又一个会漂的双源）。
 *   grep 和 diff 都不受影响 —— 递归 grep 一个目录和 grep 一堆文件没区别。
 *
 * 为什么是这几份：
 *   nodes / tombstones —— 事实层本体，没有它就没有库
 *   annotations —— 整理中间层写进去的标注（source 改写、stale、revive），
 *                  不收的话恢复之后"孤儿已标注"会全部退回原样，下一轮日报又把它们报一遍
 *   narrative —— 叙事层，体积第二大的真数据
 *   current-task.md —— 任务卡，跨会话唯一活着的"我们做到哪了"
 *   config.json —— 决定检索行为的参数。**它是库的一部分**：
 *                  同一份 nodes 配不同的阈值，召回结果不是一个库
 *
 * 不收的：index/（派生缓存，从 nodes 重建）、logs/（只增的诊断流水）、
 * review/（日报与执行流水 —— 那是"中间层的账本"，不属于库的状态；
 * 而且回滚材料里存着节点原样，收进来会让快照体积翻倍却没多救任何东西）。
 */
export const SNAPSHOT_FILES = Object.freeze([
  REL.nodes,
  REL.tombstones,
  REL.annotations,
  'narrative/nodes-narrative.jsonl',
  'work/current-task.md',
  'config.json',
]);

/** 快照根目录名 */
export const SNAPSHOT_DIR = 'snapshots';

export const MANIFEST_NAME = 'MANIFEST.json';

/** 名字格式：YYYYMMDD-HHmmss（可带后缀，见下）。**排序 = 时间序**，所以格式必须定长。 */
const NAME_RE = /^(\d{8})-(\d{6})(?:-([a-z0-9-]+))?$/;

/**
 * 解析快照名 → { date:'YYYYMMDD', stamp:Date, suffix }
 * 不是合法名就返回 null（**读侧容错**：目录里可能有 README、.DS_Store、半截的临时目录）。
 */
export function parseSnapshotName(name) {
  const m = NAME_RE.exec(String(name ?? ''));
  if (!m) return null;
  const [, d, t, suffix] = m;
  const y = Number(d.slice(0, 4));
  const mo = Number(d.slice(4, 6));
  const da = Number(d.slice(6, 8));
  const hh = Number(t.slice(0, 2));
  const mi = Number(t.slice(2, 4));
  const ss = Number(t.slice(4, 6));
  if (mo < 1 || mo > 12 || da < 1 || da > 31 || hh > 23 || mi > 59 || ss > 59) return null;
  const stamp = new Date(y, mo - 1, da, hh, mi, ss);
  if (Number.isNaN(stamp.getTime())) return null;
  return { date: d, stamp, suffix: suffix ?? null };
}

const pad = (n, w = 2) => String(n).padStart(w, '0');

/** Date → `YYYYMMDD-HHmmss`（本地时间，和库里别处的时间口径一致） */
export function stampOf(d = new Date()) {
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

export const snapshotsRootOf = (root) => join(root, SNAPSHOT_DIR);

/** 数一个 jsonl 的有效行数（读不出来就返回 0 —— 快照不因为一份文件坏了而失败） */
function countLines(p) {
  try {
    return readFileSync(p, 'utf8').split('\n').filter((l) => l.trim()).length;
  } catch {
    return 0;
  }
}

/**
 * 列已有快照，**新的在前**。
 *
 * @returns {Array<{name:string,dir:string,stamp:Date,date:string,suffix:string|null,
 *                  manifest:object|null,bytes:number,error?:string}>}
 */
export function listSnapshots(root) {
  const dir = snapshotsRootOf(root);
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return []; // 还没有快照目录 = 空清单，不是错误
  }

  const out = [];
  for (const name of names) {
    const parsed = parseSnapshotName(name);
    // 名字不像快照的目录直接跳过：那个目录可能是人放的别的东西，
    // 列出来会让 --list 变成"列出 snapshots/ 下所有东西"，而清理会照着删
    if (!parsed) continue;
    const full = join(dir, name);
    let manifest = null;
    let error;
    try {
      manifest = JSON.parse(readFileSync(join(full, MANIFEST_NAME), 'utf8'));
    } catch (e) {
      // 没有/读不出 MANIFEST 的快照**仍然列出来**：它可能是写到一半崩的，
      // 人需要看见它存在（否则"我明明打过一份"会变成查无此事），
      // 但它会被标 error，清理时不受 minInterval 保护。
      error = e?.code === 'ENOENT' ? '缺 MANIFEST.json（可能是没写完的快照）' : `MANIFEST 坏了：${e?.message ?? e}`;
    }
    out.push({
      name,
      dir: full,
      stamp: parsed.stamp,
      date: parsed.date,
      suffix: parsed.suffix,
      manifest,
      bytes: manifest?.totalBytes ?? dirBytes(full),
      ...(error ? { error } : {}),
    });
  }
  out.sort((a, b) => b.stamp - a.stamp || (a.name < b.name ? 1 : -1));
  return out;
}

function dirBytes(dir) {
  let sum = 0;
  let entries = [];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    try {
      sum += e.isDirectory() ? dirBytes(p) : statSync(p).size;
    } catch {
      /* 单个文件 stat 不到就当它 0 字节，不影响整份快照的字节数大概 */
    }
  }
  return sum;
}

/** 最近一份快照（不管好坏），没有就 null */
export function latestSnapshot(root) {
  return listSnapshots(root)[0] ?? null;
}

/**
 * 打一份快照。
 *
 * @param {string} root 库根
 * @param {{now?:Date, suffix?:string, force?:boolean, minIntervalHours?:number,
 *          computeBaselineScore?:boolean, keepDays?:number, keepWeekly?:number, prune?:boolean}} [opts]
 * @returns {{ok:boolean, skipped?:boolean, reason?:string, name?:string, dir?:string,
 *            manifest?:object, pruned?:Array<string>, error?:string}}
 *
 * 关于 minIntervalHours：这是**重复调用直接退出**的闸。
 * 三个触发路径（手动、apply 前、每周整理）都会撞在一起 —— 手动跑完一小时后又跑，
 * 没必要再打一份；apply 前发现今天已经有一份，也没必要。
 * 判据是"最新一份快照的**目录名里的时间**"而不是 mtime：mtime 会被 cp -r / 备份工具改掉，
 * 而名字是我们自己起的，且排序就是它的语义。
 */
export function makeSnapshot(root, opts = {}) {
  const now = opts.now ?? new Date();
  const minIntervalHours = opts.minIntervalHours ?? 24;

  try {
    if (!opts.force && minIntervalHours > 0) {
      const last = latestSnapshot(root);
      if (last && !last.error) {
        const ageH = (now.getTime() - last.stamp.getTime()) / 3_600_000;
        // ageH < 0 说明最新那份的**时间戳在未来**（改过系统时钟、或从别的机器拷来）。
        // 那种情况不该拦住现在的快照 —— 未来那份可能是错的。
        if (ageH >= 0 && ageH < minIntervalHours) {
          return {
            ok: true,
            skipped: true,
            reason: `${Math.round(ageH * 10) / 10} 小时前刚打过一份（${last.name}），${minIntervalHours} 小时内不重复打`,
            name: last.name,
            dir: last.dir,
          };
        }
      }
    }

    const base = stampOf(now);
    const suffix = opts.suffix ? `-${opts.suffix}` : '';
    let name = `${base}${suffix}`;
    const dirRoot = snapshotsRootOf(root);
    // 同一秒内重名（force + 手快）：加 -2、-3 而不是覆盖。**绝不复用目录名** ——
    // 覆盖一份已有的快照等于把那个回滚点删掉，而调用方以为只是"又打了一份"。
    for (let i = 2; existsSync(join(dirRoot, name)); i += 1) {
      name = `${base}${suffix}-${i}`;
    }
    const dir = join(dirRoot, name);
    mkdirSync(dir, { recursive: true });

    const files = [];
    let totalBytes = 0;
    for (const rel of SNAPSHOT_FILES) {
      const src = join(root, rel);
      const dst = join(dir, rel);
      if (!existsSync(src)) {
        // 缺文件不是错误：新库没有 tombstones、没有 narrative 都很正常。
        // 但**要记进 MANIFEST**（present:false），否则恢复时无从判断"当时是没有，还是漏拷了"
        files.push({ rel, present: false, bytes: 0, sha256: null, lines: 0 });
        continue;
      }
      mkdirSync(join(dst, '..'), { recursive: true });
      copyFileSync(src, dst);
      const buf = readFileSync(dst);
      const sha = sha1(buf.toString('utf8'));
      const lines = rel.endsWith('.jsonl') ? countLines(dst) : 0;
      files.push({ rel, present: true, bytes: buf.length, sha256: sha, lines });
      totalBytes += buf.length;
    }

    // 库的 stat 摘要：用**快照里的文件**数，不是用活动库 ——
    // 快照要么自洽，要么它在撒谎（而且活动库在我们拷的这几毫秒里可能又被写了）。
    // 快照自己就是一个合法的库根，所以直接 loadLibrary(快照目录) 拿活/死计数：
    // 这样"活 1151 / 共 1185"这两个数来自同一份数据，口径不会分叉
    // （早先只用行数冒充"活节点"，把一个含 34 条墓碑的库报成了"活 1185"，读数的人是会被骗的）。
    let liveCount = null;
    try {
      const lib = loadLibrary(dir);
      liveCount = lib.live.length;
    } catch {
      liveCount = null; // 快照文件读不出来 → 这个字段留 null，不编一个数出来
    }
    const nodeLines = countLines(join(dir, REL.nodes));
    const tombLines = countLines(join(dir, REL.tombstones));

    // 基线分：算得出来就记，算不出来记 null。
    // **不能因为算不出来就不打快照** —— 快照的价值在数据，不在这个数。
    let baseline = null;
    if (opts.computeBaselineScore !== false) {
      const b = computeBaseline(dir, {});
      baseline = b.ok ? { top1: Number(b.top1.toFixed(3)), total: b.total } : { top1: null, error: b.error };
    }

    const manifest = {
      v: 1,
      name,
      madeAt: localIso(now),
      // 这份快照是**怎么来的**：manual / before-apply / before-restore / weekly。
      // 恢复的时候人最想先知道"这份是不是在坏掉之前打的" —— 那取决于它是哪种。
      why: opts.suffix ?? 'manual',
      files,
      counts: {
        // 行数（原始）/ 活的 / 死的 —— 三个数分开报。
        // 只报一个"节点数"的话，读到的人无法判断它含不含墓碑，
        // 于是"库是 1185 条还是 1151 条"会随看的是哪份文件而变。
        nodes: nodeLines,
        live: liveCount,
        dead: liveCount == null ? null : nodeLines - liveCount,
        tombstones: tombLines,
        narrative: countLines(join(dir, 'narrative/nodes-narrative.jsonl')),
      },
      totalBytes,
      baseline,
    };
    writeFileSync(join(dir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

    const pruned = opts.prune === false ? [] : pruneSnapshots(root, { keepDays: opts.keepDays, keepWeekly: opts.keepWeekly, now });
    return { ok: true, name, dir, manifest, pruned };
  } catch (e) {
    // IO 失败静默降级：返回 ok:false 让调用方决定要不要继续说，但**不抛** ——
    // 一个打不出来的快照不该让 apply 或者每周整理整体崩掉。
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 校验一份快照：MANIFEST 里每个文件的 sha256 与磁盘上的是否一致。
 *
 * @returns {{ok:boolean, name:string, checked:number, problems:Array<{file:string,error:string}>}}
 */
export function verifySnapshot(root, name) {
  const parsed = parseSnapshotName(name);
  if (!parsed) return { ok: false, name, checked: 0, problems: [{ file: '(名字)', error: '不是合法的快照名' }] };
  const dir = join(snapshotsRootOf(root), name);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), 'utf8'));
  } catch (e) {
    return { ok: false, name, checked: 0, problems: [{ file: MANIFEST_NAME, error: e?.message ?? String(e) }] };
  }

  const problems = [];
  let checked = 0;
  for (const f of manifest.files ?? []) {
    const p = join(dir, f.rel ?? '?');
    if (!f.present) {
      // 当时确实没这份文件：磁盘上也不该有。有了反而是问题（谁补进来的？）
      if (existsSync(p)) problems.push({ rel: f.rel, error: 'MANIFEST 说这份当时不存在，但文件在' });
      continue;
    }
    checked += 1;
    if (!existsSync(p)) {
      problems.push({ rel: f.rel, error: '文件不在了' });
      continue;
    }
    try {
      const actual = sha1(readFileSync(p, 'utf8'));
      if (actual !== f.sha256) problems.push({ rel: f.rel, error: `sha256 对不上（期望 ${f.sha256?.slice(0, 12)}…，实际 ${actual.slice(0, 12)}…）` });
    } catch (e) {
      problems.push({ rel: f.rel, error: e?.message ?? String(e) });
    }
  }
  return { ok: problems.length === 0, name, checked, problems };
}

/**
 * 保留策略：**按天留最近 keepDays 天，再按周留 keepWeekly 份**（ISO 周，取那周最后一份），
 * 两者并集之外的删掉。
 *
 * ── 为什么这么分 ──
 *
 * 只有"按天留 N 天"的话，最短的回滚视野是 N 天。一次缓慢漂移（比如某个判据悄悄宽了）
 * 往往要一两个月才看得出来，那时最近 30 天**全都是被漂移过的**，一份能回去的都不剩。
 * 所以需要一条更长、但更稀疏的线：按周留几份。它的粒度粗（一周只能回到那一周的最后一天），
 * 但方向是对的 —— 回滚点要能覆盖"发现问题所需的时间"，不是"操作所需的密度"。
 *
 * 反过来只有"按周"也不行：周快照粗到可能恰好丢掉"昨天还好好的"那个点。
 * 两档并存，各管一段距离。
 *
 * ── 为什么不会删光（这条必须能证明） ──
 *
 *   ① 最近 keepDays 天内的**全部**保留 —— 只要 keepDays ≥ 1，今天那份永远在。
 *   ② 保留集里**总是**包含"最新的一份"，不管多老：清理是"从旧往新挑着删"，
 *      而不是"只留符合规则的"。所以哪怕所有快照都在 100 天前，
 *      那些都满足不了 ① 和 ②，但⑧这条兜底会留下最新那份。
 *   ③ 带 suffix 的快照（before-apply / before-restore）**一律不删**：
 *      它们是"某次危险操作之前的那一刻"，删掉等于让那次操作永久不可逆，
 *      而一份这样的快照才几百 KB —— 这是本策略里唯一不做体积优化的地方。
 *   ④ 名字解析不了的目录不认、也不删（可能是人的东西）。
 *
 * 集合是**并集**不是交集：先按天放进去，再按周往里加 —— 两种规则只会让保留更多，绝不会更少。
 *
 * @returns {Array<string>} 真正删掉的名字
 */
export function pruneSnapshots(root, opts = {}) {
  const keepDays = opts.keepDays ?? 30;
  const keepWeekly = opts.keepWeekly ?? 8;
  const now = opts.now ?? new Date();

  const snaps = listSnapshots(root);
  if (!snaps.length) return [];

  const keep = new Set();

  // ── ① 最新那份永远留（兜底，见上面 ②）──
  if (snaps[0]) keep.add(snaps[0].name);

  // ── ② 按天：最近 keepDays 天（含今天）内的全部保留 ──
  const today = startOfDay(now);
  for (const s of snaps) {
    const ageDays = Math.floor((today.getTime() - startOfDay(s.stamp).getTime()) / 86_400_000);
    // ageDays < 0（时间戳在未来）也算保留：分不清就别删
    if (ageDays < keepDays || ageDays < 0) keep.add(s.name);
  }

  // ── ③ 按周：ISO 周分组，每周取**那一周最后一份**（最新）留 ──
  // 为什么取最后一份：一周之内若有多次，最后那份包含前几次的全部变化，
  // 且它离"那一周结束时库的样子"最近 —— 回滚时人想回的是状态，不是某次动作。
  const byWeek = new Map();
  for (const s of snaps) {
    const key = isoWeekKey(s.stamp);
    if (!byWeek.has(key)) byWeek.set(key, []);
    byWeek.get(key).push(s); // snaps 已按时间倒序，所以数组[0]就是这周最后一份
  }
  const weeks = [...byWeek.keys()].sort().reverse(); // 周键可以直接字符串排（YYYY-Www）
  for (const w of weeks.slice(0, Math.max(1, keepWeekly))) keep.add(byWeek.get(w)[0].name);

  // ── ④ 危险操作前的快照永不删（见上面 ③）──
  for (const s of snaps) if (s.suffix) keep.add(s.name);

  // ── 删：保留集之外的全部 ──
  const removed = [];
  for (const s of snaps) {
    if (keep.has(s.name)) continue;
    try {
      rmSync(s.dir, { recursive: true, force: true });
      removed.push(s.name);
    } catch {
      /* 删不掉就留着：清理失败不该让快照流程整体失败，下一轮再试 */
    }
  }
  return removed;
}

function startOfDay(d) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/**
 * ISO 周键 `YYYY-Www`。
 *
 * 为什么用 ISO 周而不是"每 7 天切一刀"：人想"回到上上周"的时候，
 * 脑子里的单位是日历周（周一到周日），不是从某天起算的第 37 个七天。
 * ISO 周还自带一条好处：格式化的键**字符串排序 = 时间排序**，不用再比日期。
 */
export function isoWeekKey(d) {
  const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  // ISO：周四决定这一年属于哪一周
  const day = (t.getDay() + 6) % 7; // 周一=0
  t.setDate(t.getDate() - day + 3);
  const isoYear = t.getFullYear();
  const firstThu = new Date(isoYear, 0, 4);
  const firstThuDay = (firstThu.getDay() + 6) % 7;
  firstThu.setDate(firstThu.getDate() - firstThuDay + 3);
  const week = 1 + Math.round((t.getTime() - firstThu.getTime()) / (7 * 86_400_000));
  return `${isoYear}-W${pad(week)}`;
}

/**
 * 从快照恢复。
 *
 * @param {string} root
 * @param {string} name 快照名
 * @param {{yes?:boolean, now?:Date, computeBaselineScore?:boolean}} [opts]
 * @returns {{ok:boolean, dryRun?:boolean, error?:string, willWrite?:Array<object>,
 *            beforeSnapshot?:object|null, verify?:object, health?:object, baseline?:object}}
 *
 * ── 为什么必须先给当前状态打一份快照 ──
 *
 *   恢复是一次**覆盖**：它把当前库换成另一份。如果那份快照其实是错的（拷坏了、
 *   或者人选错了日期），覆盖之后就再没有"刚才那个状态"可回 —— 恢复本身
 *   变成了一次不可逆操作。
 *   所以恢复的第一件事是 makeSnapshot(suffix:'before-restore')：
 *   这样"撤销恢复"永远是可行的，且撤销的方法和恢复一样（再恢复那份）。
 *   这是本模块唯一硬性要求的顺序，不做成可选。
 *
 * ── 为什么写之前要先 verify ──
 *
 *   拿一份 sha256 对不上的快照去覆盖好库，等于用坏数据换掉好数据。
 *   校验失败直接拒绝，一个字节都不碰。
 */
export function restoreSnapshot(root, name, opts = {}) {
  const parsed = parseSnapshotName(name);
  if (!parsed) return { ok: false, error: `不是合法的快照名：${name}（形如 20261129-102300）` };
  const dir = join(snapshotsRootOf(root), name);
  if (!existsSync(dir)) return { ok: false, error: `快照不存在：${name}` };

  const verify = verifySnapshot(root, name);
  if (!verify.ok) {
    return {
      ok: false,
      error: `快照校验没过，拒绝恢复（用坏数据覆盖好库是不可逆的）：${verify.problems.slice(0, 3).map((p) => `${p.file} ${p.error}`).join('；')}`,
      verify,
    };
  }

  const now = opts.now ?? new Date();
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), 'utf8'));

  // 会写哪些文件：**只报 present 的**（快照里没有的不会去删库里的 —— 恢复是覆盖，
  // 不是"让库变得和快照一模一样"。删库里的文件不在这个功能的职责里）
  const willWrite = [];
  for (const f of manifest.files ?? []) {
    if (!f.present) continue;
    const src = join(dir, f.rel);
    const dst = join(root, f.rel);
    let cur = 0;
    try {
      cur = statSync(dst).size;
    } catch {
      cur = 0;
    }
    willWrite.push({ rel: f.rel, bytes: f.bytes, currentBytes: cur });
  }

  if (!opts.yes) {
    return { ok: true, dryRun: true, name, willWrite, verify, manifest };
  }

  // ── ① 先给当前状态留一份（见上面「为什么必须先打一份」）──
  const before = makeSnapshot(root, {
    now,
    suffix: 'before-restore',
    force: true, // 必须打：哪怕一小时前刚打过一份普通快照
    prune: false, // 别在恢复的过程中顺手清理 —— 清理失败的噪音会盖住真正的结果
    computeBaselineScore: false,
  });

  // ── ② 覆盖 ──
  const written = [];
  try {
    for (const w of willWrite) {
      const src = join(dir, w.rel);
      const dst = join(root, w.rel);
      mkdirSync(join(dst, '..'), { recursive: true });
      copyFileSync(src, dst);
      written.push(w.rel);
    }
  } catch (e) {
    // 写到一半失败：**不试图自己拼回去**（那会用一份没写完的东西覆盖另一部分）。
    // 已经写的那几个文件是坏的一半，人可以用 before-restore 那份再恢复回去。
    return {
      ok: false,
      error: `恢复写到一半失败：${e?.message ?? e}。已写入：${written.join('、') || '（无）'}。`
        + `用 \`mem snapshot --restore ${before.name ?? '<before-restore>'}\` 可以退回恢复前的状态`,
      beforeSnapshot: before,
      written,
    };
  }

  // ── ③ 恢复完把体检和基线跑出来（恢复不是"完事了"，是"刚做完一件危险的事"）──
  // 派生索引是**当前库**的缓存，恢复之后必然对不上 —— 直接扔掉让它重建。
  try {
    const p = join(root, REL.lexicon);
    if (existsSync(p)) rmSync(p, { force: true });
  } catch {
    /* 清不掉也能靠 loadIndex 的自洽校验兜住 */
  }

  const baseline = computeBaseline(root, {});
  const health = healthOf(root);
  return {
    ok: true,
    dryRun: false,
    name,
    willWrite,
    written,
    verify,
    beforeSnapshot: before,
    health: { ok: health.ok, warns: health.warns, fails: health.fails, error: health.error },
    baseline: baseline.ok ? { top1: Number(baseline.top1.toFixed(3)), total: baseline.total } : { top1: null, error: baseline.error },
  };
}

/**
 * 一份快照的体量摘要（`--list` 用）。
 * 收在这里而不是在 CLI 里，是为了"快照多大"只有一个算法（备份工具会照着它做预算）。
 */
export function snapshotSummary(s) {
  const m = s.manifest;
  if (!m) return { name: s.name, bytes: s.bytes, nodes: null, why: '?', at: localIso(s.stamp) };
  return {
    name: s.name,
    bytes: m.totalBytes ?? s.bytes,
    nodes: m.counts?.live ?? m.counts?.nodes ?? null,
    dead: m.counts?.dead ?? null,
    why: m.why ?? '?',
    at: m.madeAt ?? localIso(s.stamp),
    top1: m.baseline?.top1 ?? null,
  };
}

/** 人读的字节数 */
export function fmtBytes(n) {
  if (!Number.isFinite(n)) return '?';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 把一个本地 ISO 解析回 Date（parseIso 的薄封装，快照内部用） */
export const stampOfIso = (s) => parseIso(s);

/** 快照目录下的月份分组（目前只为 log 用；保留导出以免 CLI 自己算） */
export const monthOf = (d) => localMonth(d);
