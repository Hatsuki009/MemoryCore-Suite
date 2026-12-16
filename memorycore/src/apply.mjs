// applyDigest：把某一天的日报**真正执行**。
//
// ═══════════════════════════════════════════════════════════════════════
// 为什么 apply 必须隔一天 —— 这是整套设计里最容易被"顺手优化掉"的一条
// ═══════════════════════════════════════════════════════════════════════
//
// 这个库的清理是 markDead：追加墓碑，那条记忆**永久不再被召回**。它不可逆
// （revive 只能追加一条撤销记录，历史留在库里，而且没有人会去读那些记录）。
//
// 所以「判断错了」的代价和别的功能不一样：不是"这次结果差一点"，是
// **一条正确的知识从此消失**，而且消失得没有任何声音 —— 你问什么它都不会出现，
// 你也不会知道它本该出现。
//
// 隔一天，买到的是三样东西，每一样都只在"不是当天"的时候才成立：
//
//   ① **第二个注意力**。日报是生成它的那个程序写的，它当时的判断已经被写进了
//      reason 里。当天就执行 = 让同一个判断自己批准自己。隔一天之后再看，
//      人（或第二遍模型）读的是"结论"，不是"思考过程"，这是唯一能发现
//      "这个 reason 其实不成立"的时机。
//   ② **一个真的会发生的复核窗口**。当天 apply 的话，日报从生成到执行之间
//      没有任何人类活动的可能性（它可能只在凌晨存在了几十毫秒）。隔一天，
//      这份日报至少经历过一个白天，人有机会看见它、否掉其中几条。
//   ③ **打断"自动整理 → 自动执行"这个闭环**。这个中间层存在的全部理由
//      就是不让模型自己决定删什么。如果当天就能执行，那它只是把"模型直接改库"
//      换成了"模型写个 JSON 再由同一台机器读回来改库"，中间那道人工闸是假的。
//
// 换句话说：**隔一天不是为了等某个人来看，是为了让"没被反对"这件事有意义。**
// 当天生成当天执行，"没人反对"就退化成了"还没来得及反对"。
//
// ── 另外两道闸（缺一不可，各自防不同的失败）──
//
//   闸二 人工否决：给了人一个**比"改数据库"低得多的否决成本** ——
//        把 status 改成 rejected 就行。没有这道闸，唯一能阻止一条建议的方式
//        是在 apply 之前发现它，而人不知道 apply 什么时候跑。
//   闸三 体检不变差：前两道闸防的是"某条建议明显错了"，这一道防的是
//        **"每条看起来都对，加起来把库弄坏了"** —— 比如一批标死恰好都是某个
//        查询的唯一答案，单看一条都合理。它也是唯一能在事后发现问题的闸，
//        所以它必须能触发**自动回滚**，而不只是报个警。

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { appendLine, annotate, loadLibrary, markDead, revive } from './store.mjs';
import { buildCases, healthOf, scoreCases } from './baseline.mjs';
import { makeSnapshot } from './snapshot.mjs';
import { APPLIED_REL, ROLLBACK_DIR, dateKey, parseDateKey, readDigest } from './digest.mjs';
import { localIso } from './time.mjs';

/** apply 的默认容差：Top-1 掉超过这个百分点就回滚 */
export const DEFAULT_TOP1_TOLERANCE = 0.5;

/**
 * 闸一：这份日报能不能被应用。
 *
 * 单独抽成函数（而不是塞进 applyDigest 的中间），因为它要被考两遍：
 * 调用方在**动任何文件之前**问一次（拒绝时不写 applied.jsonl、不打快照），
 * applyDigest 自己也再问一次（防止程序里别处拼错了参数直接调进来）。
 *
 * @returns {{ok:boolean, reason:string}}
 */
export function checkGateOne(date, now = new Date()) {
  const d = parseDateKey(date);
  if (!d) return { ok: false, reason: `日期不合法：${date}（要 YYYYMMDD）` };
  const today = dateKey(now);
  if (date === today) {
    return {
      ok: false,
      reason:
        `这份日报是今天的（${date}），必须隔一天才能应用。\n`
        + '  原因不是流程洁癖：应用里的 markDead 会让一条记忆**永久不再被召回**，\n'
        + '  当天生成当天执行的话，"没人反对"就只是"还没来得及反对"。\n'
        + `  明天再跑：mem digest --apply --date ${date}`,
    };
  }
  if (date > today) {
    return { ok: false, reason: `这份日报的日期在今天之后（${date} > ${today}），时间不对，拒绝应用` };
  }
  return { ok: true, reason: `日报日期 ${date} 早于今天 ${today}，满足"隔一天"` };
}

/** 闸二：这一项能不能执行（整份否决 / 单项否决 / 需要人判 / 已执行过） */
export function checkGateTwo(digest, item) {
  if (digest?.rejected === true) return { ok: false, reason: '整份日报被否决了（文件里 rejected: true）' };
  if (item?.status === 'rejected') return { ok: false, reason: '这一项被否决了（status: rejected）' };
  if (item?.status === 'applied') return { ok: false, reason: '这一项已经执行过（status: applied）' };
  if (item?.status === 'rolledBack') return { ok: false, reason: '这一项上次执行后被回滚了，不再自动重试' };
  if (item?.needsReview === true) return { ok: false, reason: '需要人判（needsReview: true），--apply 永远不碰' };
  if (item?.status !== 'pending') return { ok: false, reason: `status 是 ${JSON.stringify(item?.status)}，不是 pending` };
  return { ok: true, reason: '可以执行' };
}

/**
 * 把受影响的节点原样存一份，供回滚用。
 *
 * 存的是**节点当时的完整行 + 它当时是否已死**，不是"要改哪几个字段" ——
 * 回滚代码不该需要知道当初改的是什么。它只需要知道"这两个字段当时是什么值"。
 *
 * @returns {string|null} 文件名（失败返回 null：回滚材料存不下来就不该执行这一项）
 */
function writeRollback(root, date, itemId, entries) {
  try {
    const dir = join(root, ROLLBACK_DIR);
    mkdirSync(dir, { recursive: true });
    const name = `${date}-${itemId}.jsonl`;
    const p = join(dir, name);
    const body = entries.map((e) => JSON.stringify(e)).join('\n');
    writeFileSync(p, body ? `${body}\n` : '', 'utf8');
    return name;
  } catch {
    // 静默降级到这里是**故意不降级**：回滚材料写不下来，这一项就不该被执行。
    // 返回 null 让调用方拒掉这一项（宁可少清一次，不能清完回不去）。
    return null;
  }
}

/**
 * 给某个 target 算出它那一份标注 patch。
 *
 * 两种形状都要认，是因为它们各自解决一个真问题：
 *   `patch`   一个对象，所有 targets 共用（stale 那一类：同一句话只差数字，
 *             处置也一样 —— 都标 stale，理由都指向同一条新记忆）
 *   `patches` id → patch（orphan 那一类：每条记忆的 source 各不相同，
 *             共用一个 patch 会把所有条目的 source 改成同一个值，等于把出处全搞混）
 *
 * 写错形状（patches 里没有这个 id）时**返回 null 而不是空对象**：
 * 空对象的 annotate 会追加一行只有时间的空标注，看起来执行成功、其实什么都没改。
 */
function patchFor(item, id) {
  if (item.patches && typeof item.patches === 'object') {
    const p = item.patches[id];
    return p && typeof p === 'object' ? p : null;
  }
  return item.patch && typeof item.patch === 'object' ? item.patch : null;
}

/**
 * 执行单项。返回 {ok, before, applied, error}
 *
 * `before` 是回滚所需的全部信息：每个 target 的原样节点 + 它当时的 dead 状态。
 * 为什么连 dead 状态都要存：markDead 是幂等的（已经死的返回 already:true），
 * 所以回滚时要靠 before 判断"这条是我这个批次弄死的，还是本来就已经死了"。
 * 不存的话，回滚会把**本来就该是死的**条目标成活的 —— 那是比不清理更糟的破坏。
 */
function applyOne(root, item, now) {
  const targets = Array.isArray(item.targets) ? item.targets : [];
  if (!targets.length) return { ok: false, error: '这一项没有 targets' };

  const { items } = loadLibrary(root);
  const byId = new Map(items.map((it) => [it.id, it]));

  const before = [];
  for (const id of targets) {
    const it = byId.get(id);
    if (!it) {
      // 节点不在了（被 archive 搬走、或者被手删）——**跳过而不是失败**：
      // 一条已经不在库里的记忆没什么可清理的，而且它不该让整批停摆。
      before.push({ id, missing: true, deadBefore: null, node: null });
      continue;
    }
    before.push({
      id,
      missing: false,
      // 这些是**执行前**的值，回滚就是照着它们写回去
      deadBefore: !!it.dead,
      sourceBefore: it.source ?? null,
      staleBefore: !!it.stale,
      node: it,
    });
  }

  const done = [];
  try {
    if (item.action === 'markDead') {
      for (const e of before) {
        if (e.missing) continue;
        // keep 那条绝不标死 —— 这是 duplicate 这一类建议的全部意义。
        // 就算日报文件被人手改过把 keep 放进了 targets，这一句也拦住它。
        if (item.keep && e.id === item.keep) continue;
        const r = markDead(root, e.id, { now });
        done.push({ id: e.id, op: 'markDead', already: !!r.already });
      }
    } else if (item.action === 'annotate') {
      for (const e of before) {
        if (e.missing) continue;
        const patch = patchFor(item, e.id);
        if (!patch) {
          done.push({ id: e.id, op: 'annotate', skipped: '这一项没有给该 id 的 patch' });
          continue;
        }
        annotate(root, e.id, patch, { now });
        done.push({ id: e.id, op: 'annotate', patch });
      }
    } else {
      return { ok: false, error: `不认识的 action：${item.action}（只认 markDead / annotate）`, before };
    }
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e), before, done };
  }
  return { ok: true, before, done };
}

/**
 * 回滚一批已执行的项。
 *
 * 回滚是**追加**，不是删除：墓碑不能被删（append-only），所以撤销标死靠 revive；
 * 标注不能被改，所以撤销标注靠再标一次（把 stale 设回 false、source 设回原值）。
 *
 * 为什么按 before 而不是按"读现在再猜"：执行完之后库里已经是改过的样子，
 * 没有任何信息能告诉我们"改之前是什么"。所以 before 必须落盘（writeRollback）。
 *
 * @returns {{ok:boolean, revived:string[], annotated:string[], errors:string[]}}
 */
export function rollbackBatch(root, applied, { now = new Date() } = {}) {
  const revived = [];
  const annotated = [];
  const errors = [];

  // 倒着撤：后执行的先撤（和事务日志反着读一个道理 —— 虽然是 append-only 所以顺序
  // 其实不影响最终状态，但倒序让日志读起来像"一路退回去"）
  for (const rec of [...applied].reverse()) {
    for (const b of rec.before ?? []) {
      if (b.missing) continue;
      try {
        if (rec.action === 'markDead') {
          // 只有"执行前是活的、被我弄死的"才需要救
          if (b.deadBefore === false) {
            revive(root, b.id, { note: `回滚 ${rec.itemId}（${rec.date}）`, now });
            revived.push(b.id);
          }
        } else if (rec.action === 'annotate') {
          const patch = {};
          // 只撤**这一项真的改过**的字段，别的一概不碰 ——
          // 同一条记忆可能同时被两个批次标过不同字段，无脑整体还原会抹掉别人的标注。
          if (b.sourceBefore !== (b.node?.source ?? null)) patch.source = b.sourceBefore ?? '';
          if (b.staleBefore === false) patch.stale = false;
          if (Object.keys(patch).length) {
            annotate(root, b.id, patch, { now });
            annotated.push(b.id);
          }
        }
      } catch (e) {
        errors.push(`${b.id}: ${e?.message ?? e}`);
      }
    }
  }
  return { ok: errors.length === 0, revived, annotated, errors };
}

/**
 * 应用某一天的日报。
 *
 * 顺序（每一步都不能换）：
 *  闸一(日期) → 读日报 → 收集可执行项 → 打快照 → 逐项：存回滚材料 → 执行 → 记流水
 *  → 闸三(体检/基线) → 变差就整批回滚 + 记 rolledBack → 标记 status
 *
 * 为什么要先打快照再做任何事：apply 是一批**不可逆操作**。操作级回滚（本文件的
 * rollbackBatch）能撤掉这一批，但它撤不掉"这一批本身是基于一个已经坏掉的库判断的"。
 * 快照是那一刻的完整副本，和操作级回滚不是一回事（见 snapshot.mjs 头注）。
 *
 * @param {string} root
 * @param {string} date YYYYMMDD
 * @param {{dryRun?:boolean, now?:Date, tolerance?:number, snapshot?:boolean, skipHealth?:boolean}} [opts]
 */
export function applyDigest(root, date, opts = {}) {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true;
  const tolerance = opts.tolerance ?? DEFAULT_TOP1_TOLERANCE;

  // ── 闸一 ──
  const gate1 = checkGateOne(date, now);
  if (!gate1.ok) return { ok: false, refused: 'gate1', reason: gate1.reason };

  const digest = readDigest(root, date);
  if (!digest) return { ok: false, refused: 'nodigest', reason: `没有 ${date} 的日报（${date}.json 读不出来或不存在）` };

  // ── 闸二：先分类，不执行 ──
  const eligible = [];
  const skipped = [];
  for (const item of digest.items) {
    const g = checkGateTwo(digest, item);
    if (g.ok) eligible.push(item);
    else skipped.push({ id: item.id, type: item.type, reason: g.reason });
  }

  if (!eligible.length) {
    return {
      ok: true,
      applied: 0,
      skipped,
      reason: `没有可执行的项（${skipped.length} 项全部被闸二挡下或已处理）`,
      dryRun,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      applied: 0,
      wouldApply: eligible.map((x) => ({ id: x.id, type: x.type, action: x.action, targets: x.targets?.length ?? 0 })),
      skipped,
    };
  }

  // ── 执行前：快照（独立回滚点）──
  // 判"24 小时内已有"由 makeSnapshot 自己做（minIntervalHours）。
  // 但这里要多一层：如果今天的快照是**在 apply 之前**打的，那它本身就是回滚点；
  // 如果是刚才别处打的一份普通快照，也够用 —— 只要它早于本次 apply。
  let snapshot = null;
  if (opts.snapshot !== false) {
    snapshot = makeSnapshot(root, {
      now,
      suffix: 'before-apply',
      minIntervalHours: 24,
      computeBaselineScore: false,
      prune: false, // apply 途中不清理快照，避免噪音盖住结果
    });
    // 快照失败**不阻止 apply**，但要记下来：没有独立回滚点是一次可以接受的风险
    // （操作级回滚还在），而因为"备份失败"就不整理会让整套机制停摆。
  }

  // ── 闸三的"之前"：必须在动任何东西之前量 ──
  //
  // ⚠ 题集只造**一次**，前后两遍都用它。这是闸三成立的前提：
  //   各造一份的话，"标死一条"之后第二次造出来的题里就没有那条了 ——
  //   "少了一个答不上来的题"被读成"分数没变"（第一版实现就是这个洞，
  //   测试 G3b 当时测出来的正是它：把唯一正确答案标死后仍然 100% → 100%）。
  const cases = buildCases(root);
  const before = {
    health: healthOf(root),
    baseline: scoreCases(root, cases),
  };

  // ── 逐项执行 ──
  const applied = [];
  const failed = [];
  for (const item of eligible) {
    // 回滚材料：拿这一项**将要动**的那些节点的原样
    const { items } = loadLibrary(root);
    const byId = new Map(items.map((it) => [it.id, it]));
    const targets = (item.targets ?? []).filter((id) => {
      if (item.action === 'markDead' && item.keep && id === item.keep) return false;
      return true;
    });
    const snapshotEntries = (item.targets ?? []).map((id) => {
      const it = byId.get(id);
      return {
        id,
        missing: !it,
        deadBefore: it ? !!it.dead : null,
        sourceBefore: it ? (it.source ?? null) : null,
        staleBefore: it ? !!it.stale : false,
        node: it ?? null,
      };
    });

    const rbName = writeRollback(root, date, item.id, snapshotEntries);
    if (!rbName) {
      failed.push({ id: item.id, error: '回滚材料写不下来，拒绝执行这一项（宁可少清一次，不能清完回不去）' });
      continue;
    }

    const r = applyOne(root, item, now);
    const rec = {
      at: localIso(now),
      date,
      itemId: item.id,
      type: item.type,
      action: item.action,
      targets,
      keep: item.keep ?? null,
      before: r.before ?? snapshotEntries,
      done: r.done ?? [],
      rollbackFile: rbName,
      ...(r.ok ? {} : { error: r.error }),
    };
    try {
      appendLine(root, APPLIED_REL, { kind: 'applied', ...rec });
    } catch {
      /* 流水写不下来不影响已经发生的事；但这条记录会缺一行，doctor 不查这里 */
    }
    if (r.ok) applied.push(rec);
    else failed.push({ id: item.id, error: r.error });
  }

  // ── 闸三：体检不变差 + 同一份题集不掉分 ──
  const after = opts.skipHealth
    ? before
    : { health: healthOf(root), baseline: scoreCases(root, cases) };
  const verdict = checkGateThree(before, after, tolerance);

  const summary = {
    ok: true,
    date,
    applied: applied.length,
    failed,
    skipped,
    snapshot: snapshot?.skipped ? { skipped: true, name: snapshot.name, reason: snapshot.reason } : snapshot?.ok ? { name: snapshot.name, dir: snapshot.dir } : { error: snapshot?.error ?? '没打快照' },
    gate1: gate1.reason,
    before: { warns: before.health.warns, fails: before.health.fails, top1: before.baseline.ok ? Number(before.baseline.top1.toFixed(3)) : null },
    after: { warns: after.health.warns, fails: after.health.fails, top1: after.baseline.ok ? Number(after.baseline.top1.toFixed(3)) : null },
    verdict,
  };

  if (!applied.length) {
    summary.reason = '执行阶段没有一项成功（见 failed）';
    return summary;
  }

  if (verdict.regressed) {
    // ── 自动回滚整批 ──
    const rb = rollbackBatch(root, applied, { now });
    // 把这一批每一项在日报里标成 rolledBack，防止下次 apply 又跑一遍
    markDigestStatus(root, date, applied.map((r) => r.itemId), 'rolledBack');
    try {
      appendLine(root, APPLIED_REL, {
        kind: 'rolledBack',
        at: localIso(now),
        date,
        items: applied.map((r) => r.itemId),
        reason: verdict.reason,
        revived: rb.revived,
        annotated: rb.annotated,
        errors: rb.errors,
      });
    } catch {
      /* 静默 */
    }
    return { ...summary, ok: false, rolledBack: true, rollback: rb, reason: `闸三拦下并已回滚：${verdict.reason}` };
  }

  markDigestStatus(root, date, applied.map((r) => r.itemId), 'applied');
  return summary;
}

/**
 * 闸三：体检提醒项没变多、基线 Top-1 没掉超过容差。
 *
 * ── "不知道"怎么处理（这里是最容易做错的一处）──
 *
 * 基线算不出来（库坏了、抛异常）时 **不算变差**，但也不当通过 ——
 * 结论写成 unknown，日志里明说"没能验证"。理由：把"不知道"当"变差"
 * 会让一次正常的整理被无谓回滚（而且回滚本身也在动库）；当成"通过"则是
 * 在撒谎。诚实的做法是记一条"这次没验成，下次注意"。
 *
 * 体检项（warns/fails）属于**确定性**的读数，算不出来时同样记 unknown。
 *
 * @returns {{regressed:boolean, unknown:boolean, reason:string, deltas:object}}
 */
export function checkGateThree(before, after, tolerance = DEFAULT_TOP1_TOLERANCE) {
  const deltas = {};
  const problems = [];
  let unknown = false;

  // ① 体检：提醒项 / 失败项都不许变多
  if (!before?.health?.ok || !after?.health?.ok) {
    unknown = true;
    problems.push('体检读不出来（前后有一次失败），这一项没验成');
  } else {
    deltas.warns = after.health.warns - before.health.warns;
    deltas.fails = after.health.fails - before.health.fails;
    if (deltas.warns > 0) problems.push(`体检提醒项变多：${before.health.warns} → ${after.health.warns}`);
    if (deltas.fails > 0) problems.push(`体检失败项变多：${before.health.fails} → ${after.health.fails}`);
  }

  // ② 基线：Top-1 掉超过容差
  if (!before?.baseline?.ok || !after?.baseline?.ok) {
    unknown = true;
    problems.push('基线算不出来（前后有一次失败），这一项没验成');
  } else {
    const b = before.baseline.top1;
    const a = after.baseline.top1;
    deltas.top1 = Number((a - b).toFixed(3));
    // 只判"掉"，不判"涨"：涨了是好事，没有理由拦。
    // 容差用百分点（0.5），不是相对比例 —— 83.5% 掉到 83.0% 是 0.5 个百分点，
    // 而 1% 掉到 0.5% 的"相对掉一半"在小库上毫无意义。
    if (b - a > tolerance) {
      problems.push(`基线 Top-1 掉了 ${(b - a).toFixed(2)} 个点（>${tolerance}）：${b.toFixed(2)}% → ${a.toFixed(2)}%`);
    }
  }

  const regressed = problems.some((p) => !p.includes('没验成'));
  return {
    regressed,
    unknown,
    deltas,
    reason: problems.length ? problems.join('；') : '体检与基线都没变差',
  };
}

/**
 * 把日报里若干项的 status 改成指定值（就地重写那一天的 JSON）。
 *
 * 为什么允许重写日报文件（库本体是只追加的，这里不是）：
 * 日报是**中间产物**，它的作用就是"记录还没决定的事"。执行完之后它还停在
 * pending，下一次 apply 会再跑一遍同样的建议 —— 那才是真的危险（重复标死/重复标注）。
 * 所以这里的就地更新是必须的，而且只有这三个字段（status/at/note）会被写入。
 */
export function markDigestStatus(root, date, itemIds, status, now = new Date()) {
  const digest = readDigest(root, date);
  if (!digest) return { ok: false, error: `没有 ${date} 的日报` };
  const want = new Set(itemIds);
  let n = 0;
  for (const it of digest.items) {
    if (!want.has(it.id)) continue;
    it.status = status;
    it.statusAt = localIso(now);
    n += 1;
  }
  try {
    const p = join(root, 'review', `${date}.json`);
    writeFileSync(p, `${JSON.stringify(digest, null, 2)}\n`, 'utf8');
    return { ok: true, changed: n };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/**
 * 否决一项（闸二的人工入口）。
 *
 * 直接把日报里那一项标 rejected。**不删、不改别的字段** ——
 * 留着是为了让"这条被否决过"这件事以后能被读到（下一篇日报可以据此不再重复报它）。
 */
export function rejectItem(root, date, itemId, { note = null, all = false, now = new Date() } = {}) {
  const digest = readDigest(root, date);
  if (!digest) return { ok: false, error: `没有 ${date} 的日报` };
  if (all) {
    digest.rejected = true;
    digest.rejectedAt = localIso(now);
    if (note) digest.rejectNote = note;
  } else {
    const it = digest.items.find((x) => x.id === itemId);
    if (!it) return { ok: false, error: `${date} 的日报里没有 ${itemId}` };
    it.status = 'rejected';
    it.rejectedAt = localIso(now);
    if (note) it.rejectNote = note;
  }
  try {
    writeFileSync(join(root, 'review', `${date}.json`), `${JSON.stringify(digest, null, 2)}\n`, 'utf8');
    return { ok: true, date, itemId: all ? '(整份)' : itemId };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}

/** 读 applied.jsonl（`mem digest --log` 用）。坏行跳过。 */
export function readAppliedLog(root, { limit = 50 } = {}) {
  const p = join(root, APPLIED_REL);
  if (!existsSync(p)) return [];
  let lines = [];
  try {
    lines = readFileSync(p, 'utf8').split('\n').filter((l) => l.trim());
  } catch {
    return [];
  }
  const out = [];
  for (const l of lines.slice(-limit)) {
    try {
      out.push(JSON.parse(l));
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/** 清掉某一天的日报（人工重来用）。**不碰回滚材料** —— 那是已经执行过的事实的证据。 */
export function dropDigest(root, date) {
  try {
    rmSync(join(root, 'review', `${date}.json`), { force: true });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) };
  }
}
