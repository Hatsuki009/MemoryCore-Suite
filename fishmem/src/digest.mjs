// 日报：扫一遍库，产出一份**建议清单**（JSON），不直接改库。
//
// ── 为什么要有中间层，而不能让整理程序直接改库 ──
//
// 这个库的事实层是 nodes/nodes.jsonl，**只追加、不重写**。于是"标记为已死"
// 这个动作的代价特别高：它追加一行墓碑，而那条记忆从此**永久不再被召回**
// —— 没有"撤销"，除了再追加一条 revive（那会在库里留下两行弯路历史）。
//
// 也就是说，整理程序里一个判断错误，造成的不是"这次结果不好"，而是
// **永久污染**：一条本来正确的记忆，因为被误判成重复/噪声而进了墓碑，
// 以后问什么都不会再被想起来，而且没人会收到任何提示。
//
// 让模型每周自动去写墓碑，就是在赌它每次判断都对。所以过渡方案是：
//   **自动整理只产出建议（本文件），不直接改库；隔一天没人反对，才真正补入。**
// 这一天的间隔是给人（和给第二遍模型）的复核窗口，也是这个模块存在的全部理由。
//
// ── 判断分工：能规则判的走规则，判不出来的标 needsReview ──
//
// 四类建议里，duplicate / orphan 有硬判据（sha1 相同、source 指向的文件不在），
// 可以机器定；stale / noise 没有 —— "这条是不是过期了""这像不像知识"是语义判断。
// 所以规则只做**能证明的那部分**，剩下的标 `needsReview: true` 交给人/模型，
// 并且 applyDigest 会直接跳过 needsReview 的项。
// **不要为了凑数硬判**：日报的价值在于"每一条都站得住"，不是"条数多"。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { DEFAULT_SOURCE_ROOTS } from './config.mjs';
import { join, resolve } from 'node:path';

import { loadLibrary } from './store.mjs';
import { isLocalPathLike, resolveSourcePath } from './doctor.mjs';
import { normalizeForHash, sha1, textFingerprint } from './text.mjs';
import { localIso, parseIso } from './time.mjs';

/** 日报放在 memory/review/ 下，一天一份，文件名就是那天（本地日期） */
export const REVIEW_DIR = 'review';
/** 执行流水：每一条真正执行过的项追加一行（含回滚） */
export const APPLIED_REL = 'review/applied.jsonl';
/** 回滚材料：每项执行前把受影响的节点原样存一份 */
export const ROLLBACK_DIR = 'review/rollback';

export const REVIEW_KINDS = Object.freeze(['duplicate', 'stale', 'orphan', 'noise']);
export const REVIEW_ACTIONS = Object.freeze(['markDead', 'annotate']);

/** `YYYYMMDD`（本地日期，不用 UTC —— 见 time.mjs 的头注） */
export function dateKey(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
}

/** `YYYYMMDD` → Date（当天 00:00 本地）；非法返回 null */
export function parseDateKey(s) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(s ?? ''));
  if (!m) return null;
  const [, y, mo, d] = m;
  const dt = new Date(Number(y), Number(mo) - 1, Number(d));
  if (Number.isNaN(dt.getTime())) return null;
  if (dt.getMonth() !== Number(mo) - 1 || dt.getDate() !== Number(d)) return null; // 20260231 这种
  return dt;
}

export const digestPathOf = (root, date) => join(root, REVIEW_DIR, `${date}.json`);

/**
 * 读某天的日报。**读不出来一律返回 null**（格式错、文件不在、JSON 半截）。
 * 调用方拿 null 就当"那天没有日报"，不该区分为什么没有 ——
 * 一份读不出来的日报在语义上就是不存在，把它当错误会让 apply 因为一份坏文件而整体失败。
 */
export function readDigest(root, date) {
  const p = digestPathOf(root, date);
  if (!existsSync(p)) return null;
  try {
    const obj = JSON.parse(readFileSync(p, 'utf8'));
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.items)) return null;
    return obj;
  } catch {
    return null;
  }
}

/**
 * 写日报（原子：tmp + rename）。
 *
 * 为什么必须 tmp + rename：applyDigest 读的是**昨天的**文件。哪怕只有一次
 * 写入被中断，读到的就是半份 JSON —— 而半份 JSON 在 readDigest 里会被当成
 * "那天没有日报"，于是那天的建议**静默消失**。这个失败模式不报错，只是少干了一件事，
 * 而少干的事没有任何人会发现。rename 在同一文件系统上是原子的，能彻底消掉它。
 *
 * 覆盖同一天已有的日报是允许的（人会重跑 digest），但调用方要先确认那份还没被 applied
 * —— 已经执行过的日报被重写，applied.jsonl 就对不上了（见 bin 里的 cmdDigest）。
 */
export function writeDigest(root, digest) {
  const dir = join(root, REVIEW_DIR);
  mkdirSync(dir, { recursive: true });
  const p = digestPathOf(root, digest.date);
  const tmp = `${p}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(digest, null, 2)}\n`, 'utf8');
  renameSync(tmp, p);
  return p;
}

/**
 * 扫库产出建议清单。
 *
 * @param {string} root 库根
 * @param {{now?:Date, include?:string[]}} [opts]
 * @returns {object} 日报对象（结构与 spec 一致）
 *
 * 每一项的字段是**固定的**（id/type/action/targets/keep/reason/needsReview/status），
 * 因为 applyDigest 要按它们执行，多一个少一个都会让"隔天补入"变成猜谜。
 */
export function buildDigest(root, opts = {}) {
  const now = opts.now ?? new Date();
  const date = dateKey(now);
  const want = new Set(opts.include ?? REVIEW_KINDS);

  const { items, bad } = loadLibrary(root);
  const live = items.filter((it) => !it.dead);

  const out = [];
  const stats = { nodes: live.length, dupGroups: 0, staleCandidates: 0, orphans: 0, noiseCandidates: 0 };

  // 计数器：每类用自己的前缀，id 稳定可复述（人会说"把 dup-003 否掉"）
  const seq = { duplicate: 0, stale: 0, orphan: 0, noise: 0 };
  const nextId = (type) => `${type === 'duplicate' ? 'dup' : type === 'stale' ? 'stale' : type === 'orphan' ? 'orph' : 'noise'}-${String((seq[type] += 1)).padStart(3, '0')}`;

  // ─────────────────────── ① duplicate ───────────────────────
  //
  // 判据分两档，**只有第一档是规则能证明的**：
  //   a) sha1 完全相同（归一化后）→ 确定的重复，keep 最全的那条，其余 markDead
  //   b) 高度近似（Jaccard 很高）→ 需要人看，needsReview: true
  //
  // 为什么 b 不自动执行：改一个数字（denoise 0.60 → 0.75）在 2-gram 上很像"重复"，
  // 但它其实是一条**新事实**。write-guard 里 numbersOnlyDiff 就是为这个踩出来的。
  // 机器分不清"这条被我写重了"和"这条被更新了"，只有人能。
  if (want.has('duplicate')) {
    const byFp = new Map();
    for (const it of live) {
      const fp = textFingerprint(it.text);
      if (!byFp.has(fp)) byFp.set(fp, []);
      byFp.get(fp).push(it);
    }
    for (const group of byFp.values()) {
      if (group.length < 2) continue;
      stats.dupGroups += 1;
      // keep：最长的那条（信息最全）。同长按 id 序号小的 —— 先记下来的那条，
      // 它的 created 更早，别的记忆里 refs 指向它的可能性更高。
      const sorted = [...group].sort((a, b) => {
        const la = normalizeForHash(String(a.text)).length;
        const lb = normalizeForHash(String(b.text)).length;
        if (la !== lb) return lb - la;
        return Number(String(a.id).replace(/^n/, '')) - Number(String(b.id).replace(/^n/, ''));
      });
      const keep = sorted[0];
      const targets = sorted.map((x) => x.id);
      out.push({
        id: nextId('duplicate'),
        type: 'duplicate',
        action: 'markDead',
        targets,
        keep: keep.id,
        reason: `${group.length} 条 sha1 完全相同（归一化后），保留最全的 ${keep.id}`,
        needsReview: false,
        status: 'pending',
      });
    }
  }

  // ─────────────────────── ② stale ───────────────────────
  //
  // 规则能判的只有一种：**同一件事、只差数字**，且数字不一样 —— 那就是"后来变了"。
  // 这正是在 write-guard 里叫 numbersOnlyDiff 的那条判据，拿来当"过期"的证据非常硬：
  // 骨架逐字相同、只有数值不同，几乎不可能是两条独立的知识。
  //
  // 谁 old 谁 new：按 created（更晚的是新的）。created 相同或缺失就**不判**
  // —— 分不清先后的时候，标错方向会把正确答案标成过期，比不标糟得多。
  //
  // 只标 old 那条 stale（annotate），**不 markDead**：内容过期的记忆往往仍有
  // "当时是怎么想的"的价值，而且它可能就是别的条目 refs 的目标。
  if (want.has('stale')) {
    const bySkeleton = new Map();
    for (const it of live) {
      const t = String(it.text ?? '');
      const nums = t.match(/\d+(?:\.\d+)?/g) ?? [];
      if (!nums.length) continue; // 没数字就谈不上"只改了数字"
      const skel = normalizeForHash(t.replace(/\d+(?:\.\d+)?/g, '#'));
      if (!bySkeleton.has(skel)) bySkeleton.set(skel, []);
      bySkeleton.get(skel).push({ it, nums: nums.join(',') });
    }
    for (const group of bySkeleton.values()) {
      if (group.length < 2) continue;
      // 数字完全一样 = 真重复，归 duplicate 那一档，这里跳过
      if (new Set(group.map((g) => g.nums)).size < 2) continue;
      const dated = group
        .map((g) => ({ ...g, t: parseIso(g.it.created)?.getTime() ?? Number.NaN }))
        .filter((g) => Number.isFinite(g.t))
        .sort((a, b) => a.t - b.t);
      // 至少要两条有时间，且最新那条**严格**晚于最旧那条，方向才立得住
      if (dated.length < 2 || dated[dated.length - 1].t <= dated[0].t) continue;

      const newest = dated[dated.length - 1];
      const olds = dated.slice(0, -1).filter((g) => g.t < newest.t);
      if (!olds.length) continue;
      stats.staleCandidates += olds.length;
      out.push({
        id: nextId('stale'),
        type: 'stale',
        action: 'annotate',
        targets: olds.map((g) => g.it.id),
        keep: newest.it.id,
        reason: `同一句话只差数值：${olds.map((g) => g.nums).join(' / ')} → ${newest.nums}（${newest.it.id} 更新），旧的标 stale`,
        patch: { stale: true, staleReason: `数值已被 ${newest.it.id} 更新` },
        needsReview: false,
        status: 'pending',
      });
    }
  }

  // ─────────────────────── ③ orphan ───────────────────────
  //
  // 判据是硬的：source 长得像本地路径，而那个文件不在了。
  // 但**处置是温和的**：只把 source 改写成 `orphan:...`，不标死 ——
  // 这是 doctor 里那句话的落地：「记忆本身可能仍然有效，只是源头没了」。
  //
  // ── 2026-11-29 修：这里原来只判库根，与 doctor 是同一个假阳性 ──
  //
  //   实测库根下 442 个 source 有 438 个其实是"库搬过家、源文件还在另一个树里"。
  //   在这里，那个假阳性的代价**比 doctor 大得多**：doctor 只是报个数字，
  //   而这里每一条都带着 `patch: {source: 'orphan:…（原来源已失）'}`，
  //   点一次 apply 就是**把 432 条本来正确的出处改写成"已失"** —— 主动写坏数据。
  //   所以判据必须与 doctor 逐字一致（共用 resolveSourcePath），不许两处各写一遍。
  //   根目录来自 cfg.sourceRoots；不传时退回默认值，保证行为与配置齐全时一致。
  //
  // 为什么按**文件**归组（去掉 `:行号` 之后）而不是按节点、也不按完整 source：
  //   一个 md 分册没了，通常带走上百条它的节点。按节点归组 = 上百条一样的理由
  //   把真正要看的东西淹掉；按完整 source 归组 = 同一个文件的 `:6`、`:7`、`:8`
  //   各成一条（第一次实现就踩了这个坑，18 项里 8 项是同一个文件）。
  //   按文件归组，一条建议 = 一个可复核的决定：「这个来源没了，把它下面的都改标 orphan」。
  //
  // 每条的 patch 不同（各自的 source 不一样），所以用 `patches`（id → patch）而不是
  // 统一的 `patch`。apply 里两种都认（见 apply.mjs 的 patchFor）。
  if (want.has('orphan')) {
    const byMissing = new Map(); // 缺失的文件 → [{id, source}]
    const sourceRoots = opts.sourceRoots ?? DEFAULT_SOURCE_ROOTS;
    // 存在性判定：绝对路径按原样试（有人手写过全路径），其余在各判定根下试。
    const existsAt = (p) => resolveSourcePath(p, sourceRoots, (rel) => existsSync(resolve(root, rel)) || existsSync(resolve(rel))).found;
    for (const it of live) {
      const src = typeof it.source === 'string' ? it.source.trim() : '';
      if (!src || !isLocalPathLike(src)) continue;
      // 已经标注过 orphan 的不再重复报（否则每天日报都是同一批，人会很快无视它）
      if (src.startsWith('orphan:')) continue;
      if (existsAt(src)) continue;
      // 去行号：`sub/x.md:6` → `sub/x.md`。冒号后面是纯数字才算行号，
      // 别把 Windows 的 `C:\...` 当成"文件 C"。判断用「最后一段冒号后是纯数字」
      const file = src.replace(/:\d+(?:-\d+)?$/, '');
      if (!byMissing.has(file)) byMissing.set(file, []);
      byMissing.get(file).push({ id: it.id, source: src });
    }

    const groups = [...byMissing.entries()].sort((a, b) => b[1].length - a[1].length);
    for (const [file, nodes] of groups.slice(0, opts.maxOrphanItems ?? 20)) {
      stats.orphans += nodes.length;
      const patches = {};
      for (const n of nodes) patches[n.id] = { source: `orphan:${n.source}（原来源已失）` };
      out.push({
        id: nextId('orphan'),
        type: 'orphan',
        action: 'annotate',
        targets: nodes.map((n) => n.id),
        keep: null,
        reason: `${file} 不在了（${nodes.length} 条记忆的 source 指向它），把 source 改标为 orphan 保留出处线索`,
        patches,
        needsReview: false,
        status: 'pending',
      });
    }
  }

  // ─────────────────────── ④ noise ───────────────────────
  //
  // **这一类几乎全靠人判，规则只报明显到不会错的。**
  // 只认两种：
  //   a) 归一化后短到 5 字以下、且没有任何具体对象（没有 ASCII/数字/中英混写的词）
  //      —— "好的""收到""已改好"这种纯应答
  //   b) 纯过程叙述：以"我先/接着/然后/现在/刚才"开头且不含任何具体名词样式的记号
  //
  // 都**只标 needsReview: true**，不自动执行。理由：noise 的处置是 markDead（不可逆），
  // 而"这句短话是不是废话"取决于它被谁引用 —— 一条"好的"如果正好是某条判断的
  // 唯一证据，删了就断了链。这种事让机器一个人定，就是在赌。
  if (want.has('noise')) {
    const PURE_ACK = /^(好的?|好|行|可以|收到|明白|没问题|已改好|已完成|已修好|好了|嗯|对|是的|ok|OK|done)$/;
    const PROC_HEAD = /^(我先|接着|然后|现在|刚才|刚刚|于是我|我先去|下面我)/;
    for (const it of live) {
      const t = String(it.text ?? '');
      const norm = normalizeForHash(t);
      if (!norm) continue;
      let why = null;
      if (PURE_ACK.test(norm)) why = '整条就是一个应答词，不含任何可复用的事实';
      else if (PROC_HEAD.test(norm) && norm.length < 40 && !/[A-Za-z]{3,}|\d/.test(norm)) {
        why = '纯过程叙述（以"我先/接着/然后"开头）且没有任何具体对象';
      }
      if (!why) continue;
      stats.noiseCandidates += 1;
      out.push({
        id: nextId('noise'),
        type: 'noise',
        action: 'markDead',
        targets: [it.id],
        keep: null,
        reason: why,
        needsReview: true, // ← 见上面：这一类的处置不可逆，永远留给人
        status: 'pending',
      });
    }
  }

  const digest = {
    v: 1,
    date,
    generatedAt: localIso(now),
    stats: {
      ...stats,
      // 坏行也算进来：日报是"库现在的样子"，藏掉读不出来的行会让人以为库是干净的
      badLines: bad.length,
      liveNodes: stats.nodes,
      items: out.length,
      auto: out.filter((x) => !x.needsReview).length,
      review: out.filter((x) => x.needsReview).length,
    },
    items: out,
  };
  return digest;
}

/**
 * 人读版（`mem digest --show`）。**不是 JSON 倾倒** —— 这一份是给人看的，
 * 人要在三十秒内判断"今天的建议值不值得信"。
 *
 * 排版原则：先给总数和"会自动执行几条"，再按类型分组，每条一行，
 * 被 needsReview 标记的单独一栏 —— 因为那才是人真正需要动脑的部分。
 */
export function formatDigest(digest, { maxPerGroup = 8 } = {}) {
  if (!digest) return '（这一天没有日报）\n';
  const lines = [];
  const s = digest.stats ?? {};
  lines.push(`记忆核日报 ${digest.date}　生成于 ${digest.generatedAt}`);
  lines.push(
    `库：活 ${s.nodes ?? '?'} 条${s.badLines ? `（另有 ${s.badLines} 行坏数据）` : ''}　`
    + `建议 ${digest.items.length} 项：会自动执行 ${s.auto ?? 0} 项，需要人看 ${s.review ?? 0} 项`,
  );

  const byType = { duplicate: '重复', stale: '过期', orphan: '孤儿来源', noise: '噪声' };
  const groups = new Map();
  for (const it of digest.items) {
    if (!groups.has(it.type)) groups.set(it.type, []);
    groups.get(it.type).push(it);
  }

  const auto = [];
  const review = [];
  for (const [type, list] of groups) {
    lines.push('');
    lines.push(`【${byType[type] ?? type}】${list.length} 项`);
    for (const it of list.slice(0, maxPerGroup)) {
      const n = it.targets?.length ?? 0;
      const head = `${it.id}  ${it.action === 'markDead' ? '标死' : '标注'} ${n} 条`
        + `${it.keep ? `（保留 ${it.keep}）` : ''}`;
      lines.push(`  ${head}`);
      lines.push(`      ${it.reason}`);
      if (it.needsReview) review.push(it.id);
      else auto.push(it.id);
    }
    if (list.length > maxPerGroup) {
      lines.push(`  …还有 ${list.length - maxPerGroup} 项（--json 看全部）`);
    }
  }

  if (!digest.items.length) {
    lines.push('');
    lines.push('没有建议。库很干净 —— 这种情况不该硬凑，空日报是正常的。');
  }

  lines.push('');
  if (auto.length) {
    lines.push(`隔天会被自动执行（${auto.length} 项）：${auto.slice(0, 12).join('、')}${auto.length > 12 ? ' …' : ''}`);
    lines.push('  不同意哪一条就 `mem digest --reject --id <编号>`，它在 --apply 时会被跳过。');
  }
  if (review.length) {
    lines.push(`需要人判（${review.length} 项，--apply 永远不碰）：${review.slice(0, 12).join('、')}${review.length > 12 ? ' …' : ''}`);
  }
  lines.push('');
  lines.push(`应用（只能应用**日期早于今天**的）：mem digest --apply${digest.date === dateKey() ? '　← 这一份是今天的，今天不能应用' : ''}`);
  return `${lines.join('\n')}\n`;
}

/** 日报文件的 sha1：用来判断"这份日报生成之后有没有被人改过"（改过就说明有人在复核） */
export const digestSha1 = (digest) => sha1(JSON.stringify(digest));
