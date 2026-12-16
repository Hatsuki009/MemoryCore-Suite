// doctor：只做体检，除了断残留锁什么都不修
// 规格：附录 C §7（`mem doctor`：配置、锁残留、索引一致性、孤儿 source、重复 id）
//
// 一条原则贯彻在这里：**doctor 发现问题 ≠ doctor 有权修问题**。
// 索引是派生缓存，修复方式是重建（§4.3.3 ⑤）；节点文件只追加，重写等于毁掉历史。
// 所以这里唯一会动手的是断一把确定已死的锁 —— 那是唯一"修了也不会丢东西"的项。

/** 五项检查，顺序即报告顺序（配置由调用方先跑，进不来就直接退出了） */
export const CHECKS = ['lock', 'index', 'orphan', 'dupId', 'task'];

const OK = 'ok';
const WARN = 'warn';
const FAIL = 'fail';

const res = (name, status, detail) => ({ name, status, detail });

/** 锁残留：交给 lock.staleReport 判（六态：free/unknown/foreign/held/young/stale），
 *  这里只翻译成人话。**只有 stale 是可删的** —— 其余四态都可能正在被写。 */
export function checkLock(report) {
  const state = report?.state ?? 'free';
  const detail = (txt) => ({ name: 'lock', status: OK, detail: txt, state, deletable: state === 'stale' });
  const warn = (txt) => ({ name: 'lock', status: WARN, detail: txt, state, deletable: state === 'stale' });

  if (state === 'free') return detail('没有锁（正常）');
  if (state === 'stale') return warn(`残留锁：${report.reason}。断它用 mem doctor --fix（只删锁，不动数据）`);
  if (state === 'held') return detail(`有锁且还活着：${report.reason}`);
  if (state === 'foreign') return detail(report.reason);
  if (state === 'young') return detail(report.reason);
  // unknown：锁目录在、owner.json 读不出来 —— 可能残留，也可能正在写，只能说不知道
  return warn(report?.reason ?? '锁状态未知');
}

/** 索引一致性：verifyIndex 返回空数组才算过 */
export function checkIndex(problems) {
  const list = Array.isArray(problems) ? problems : [];
  if (!list.length) return res('index', OK, '派生索引与节点文件一致');
  return res(
    'index',
    FAIL,
    `索引与节点文件对不上（${list.length} 处）：${list.slice(0, 3).join('；')}` +
      `${list.length > 3 ? ' …' : ''}。删掉 index/ 目录后随便跑一条命令会自动重建`,
  );
}

/** 像本地路径的 source 才算孤儿候选：URL / BV 号 / 一句人话都不是"文件该存在" */
export function isLocalPathLike(src) {
  const s = String(src ?? '').trim();
  if (!s) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return false; // http(s):/file: 等
  if (/^bv[0-9a-z]{10}$/i.test(s)) return false; // BV 号
  if (/\s/.test(s)) return false; // 带空格的多半是描述，不是路径
  return /[\\/]/.test(s) || /\.[a-z0-9]{1,5}$/i.test(s);
}

/**
 * 在多根目录下找一条 source：依次试，任一处找到就算存在。
 *
 * 返回 `{found, root}` —— 不只是布尔，因为 doctor 要能分开说
 * 「真找不到」和「在别的根下找到了」：后者是正常情况（库搬过家，
 * 或者这批记忆本来就从别的目录树抽出来的），不该进告警。
 *
 * 为什么不在这里 import fs：doctor 是纯函数层（见文件头），
 * 存在性由调用方注入，否则这个模块就没法在测试里脱离磁盘。
 *
 * @param {string} src 原始 source（可带 `:行号` 后缀）
 * @param {string[]} roots 判定根，相对路径以**库根**为基准（不是 cwd）
 * @param {(fullPath: string) => boolean} exists
 */
export function resolveSourcePath(src, roots, exists) {
  const p = String(src ?? '').trim().replace(/:\d+(-\d+)?$/, '');
  if (!p) return { found: false, root: null };
  for (const r of roots ?? []) {
    // 用 `/` 拼：Node 在 Windows 上两种都认，但拼出来的路径会进报告，
    // 看着像正常路径更省一次解释。`''` / `'.'` 表示根就是库根本身。
    const full = !r || r === '.' ? p : `${String(r).replace(/[\\/]+$/, '')}/${p}`;
    if (exists(full)) return { found: true, root: r };
  }
  return { found: false, root: null };
}

/**
 * 孤儿 source：去重后逐个判存在性（调用方注入 exists，便于测试）。
 *
 * `roots` 是这次修的东西：以前只判库根，实测 442 个里 438 个是假阳性
 * （源文件搬到了另一个目录树，见 config.mjs 的 DEFAULT_SOURCE_ROOTS）。
 * 现在在多个根下试，并且**把两类分开报** ——
 *   · 哪个根都找不到：真孤儿，WARN
 *   · 在别的根下找到了：OK，只在 detail 里提一句，不吵
 */
export function checkOrphanSources(items, exists, roots = ['.']) {
  const seen = new Set();
  const missing = [];
  let elsewhere = 0;
  for (const it of items ?? []) {
    const src = typeof it?.source === 'string' ? it.source.trim() : '';
    if (!src || !isLocalPathLike(src) || seen.has(src)) continue;
    seen.add(src);
    const r = resolveSourcePath(src, roots, exists);
    if (!r.found) missing.push(src);
    else if (r.root !== roots[0]) elsewhere++;
  }
  if (!missing.length) {
    const extra = elsewhere ? `（另有 ${elsewhere} 个在其它判定根下找到了，不算问题）` : '';
    return res('orphan', OK, seen.size ? `${seen.size} 个本地 source 都还在${extra}` : '没有本地 source');
  }
  return res(
    'orphan',
    WARN,
    `${missing.length} 个 source 指向的东西不在了：${missing.slice(0, 3).join('、')}${missing.length > 3 ? ' …' : ''}` +
      `${elsewhere ? `（${elsewhere} 个在其它判定根下找到了，已排除）` : ''}` +
      '。**这一项不会动数据**：记忆本身可能仍然有效，只是源头没了',
  );
}

/** 重复 id：只可能来自手工编辑（发号有锁），但真发生时后面的东西全错位 */
export function checkDupIds(items) {
  const seen = new Set();
  const dup = new Set();
  for (const it of items ?? []) {
    const id = it?.id;
    if (!id) continue;
    if (seen.has(id)) dup.add(id);
    seen.add(id);
  }
  if (!dup.size) return res('dupId', OK, seen.size ? `${seen.size} 个 id 无重复` : '还没有节点');
  return res('dupId', FAIL, `重复 id：${[...dup].slice(0, 5).join('、')} —— 手工编辑过 nodes.jsonl？后面的发号会跟着错位`);
}

/** 任务卡：不存在 / 过期都只是提醒 —— 它靠纪律，不靠算法。
 *  `whenText` 由调用方给（本地时间格式）：这里不自己格式化，doctor 是纯函数，
 *  一旦在这里 `toISOString()` 就会把东八区的 10:51 显示成 02:51。 */
export function checkTask(exists, mtimeMs, now, staleHours = 24, stale = false, whenText = '') {
  if (!exists) return res('task', WARN, 'work/current-task.md 不存在（多步任务会失忆，建议 mem task set）');
  if (stale) {
    return res('task', WARN, `任务卡可能过期（超过 ${staleHours} 小时没更新），注入时会带 [可能过期] 标注`);
  }
  const when = whenText || (Number.isFinite(mtimeMs) ? `${Math.round((now - mtimeMs) / 60000)} 分钟前` : '?');
  return res('task', OK, `任务卡 ${when}更新`);
}

/** 汇总：有 fail 就 fail，只有 warn 就 warn */
export function summarize(results) {
  const list = results ?? [];
  const fails = list.filter((r) => r.status === FAIL).length;
  const warns = list.filter((r) => r.status === WARN).length;
  return { total: list.length, fails, warns, status: fails ? FAIL : warns ? WARN : OK };
}

export { OK, WARN, FAIL };
