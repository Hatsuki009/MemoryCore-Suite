// 任务卡：解析、压缩、生成
// 规格：记忆核设计 v3.3 §6
//
// 这张卡是整套设计里唯一靠纪律的一环，也是最先崩的一环 —— 崩的方式是纪律衰减，
// 不是技术故障。所以这里只做两件事：**把它压到能塞进 prompt**，以及**过期时说出来**。
// 不设提醒组件：那本身是要维护的东西，还会自己坏。

/** 五个必留字段，顺序即注入顺序（目标在最前，坑在最后 —— 砍的时候从后往前砍） */
export const TASK_FIELDS = [
  ['goal', '目标'],
  ['step', '当前步'],
  ['next', '下一步'],
  ['block', '阻塞'],
  ['pitfall', '已知坑'],
];

export const TASK_LIMITS = {
  maxLines: 5,
  maxChars: 400,
  lineChars: 120,
  staleHours: 24,
};

/** 中文长度按码点算（不能按 UTF-16 单元，emoji 会被劈成两半） */
const len = (s) => [...String(s ?? '')].length;

const cut = (s, n) => {
  const cs = [...String(s ?? '').trim()];
  return cs.length <= n ? cs.join('') : `${cs.slice(0, n - 1).join('')}…`;
};

/** 从 markdown 里抽出五个字段。认 `- 目标：xxx` / `- 目标: xxx` / `* 目标：xxx` */
export function parseTaskCard(md) {
  const out = { goal: '', step: '', next: '', block: '', pitfall: '', updated: '', extra: [] };
  const text = String(md ?? '');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = line.match(/^[-*]\s*([^：:]+)[：:]\s*(.*)$/);
    if (!m) continue;
    const label = m[1].trim();
    const value = m[2].trim();
    const hit = TASK_FIELDS.find(([, zh]) => zh === label);
    if (hit) out[hit[0]] = value;
    else if (label === '更新') out.updated = value;
    else out.extra.push(`${label}：${value}`);
  }
  return out;
}

/** 压缩成注入用的一小段。空了就返回 ''（不占预算） */
export function compressTaskCard(md, opts = {}) {
  const { lineChars = TASK_LIMITS.lineChars, maxChars = TASK_LIMITS.maxChars } = opts;
  const card = parseTaskCard(md);
  const rows = TASK_FIELDS.map(([k, zh]) => [k, `- ${zh}：${cut(card[k], lineChars)}`]).filter(
    ([k]) => String(card[k] ?? '').trim() !== '',
  );
  if (!rows.length) return '';

  // 预算超了就**从最后一行往前砍**：目标与下一步比"已知坑"重要，
  // 而"已知坑"本来就该在踩到之前先被记进这里，而不是靠这一段传下去。
  const header = '【当前任务】';
  let body = rows.map(([, l]) => l);
  const total = () => len([header, ...body].join('\n'));
  while (body.length > 1 && total() > maxChars) body = body.slice(0, -1);
  if (total() > maxChars) {
    const one = [...body[0]];
    const room = maxChars - len(header) - 1;
    body = [`${one.slice(0, Math.max(1, room - 1)).join('')}…`];
  }
  return [header, ...body].join('\n');
}

/** 过期判定：超 staleHours 就要在首行说出来。仍然注入 —— 丢掉整张卡是失忆，
 *  标注过期是"失忆但知道自己可能记错"，后者安全得多。 */
export function taskStale(mtimeMs, now = Date.now(), staleHours = TASK_LIMITS.staleHours) {
  if (!Number.isFinite(mtimeMs)) return false;
  return now - mtimeMs > staleHours * 3600 * 1000;
}

const pad2 = (n) => String(n).padStart(2, '0');

/** 过期标注：`[可能过期，最后更新 11-09]` */
export function staleBadge(mtimeMs) {
  const d = new Date(mtimeMs);
  return `[可能过期，最后更新 ${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}]`;
}

/** 给注入块用的完整片段：压缩正文 + 过期标注（在首行之前） */
export function taskForInject(md, opts = {}) {
  const body = compressTaskCard(md, opts);
  if (!body || !taskStale(opts.mtimeMs, opts.now, opts.staleHours)) return body;
  return `${staleBadge(opts.mtimeMs)}\n${body}`;
}

const FIELD_TO_FLAG = { goal: 'goal', step: 'step', next: 'next', block: 'block', pitfall: 'pitfall' };

/** 由命令行参数生成整张卡。没给的字段写空行 —— 但**下一步永远不留空**（规格硬要求） */
export function renderTaskCard(input, nowIso) {
  const get = (k) => String(input?.[FIELD_TO_FLAG[k]] ?? '').trim();
  const next = get('next');
  if (!next) throw new Error('下一步不能为空：任务卡的价值就在这一行');
  const rows = TASK_FIELDS.map(([k, zh]) => {
    let v = get(k);
    if (k === 'goal' && !v) v = '（未填）';
    if (k === 'step' && !v) v = '（未填）';
    if (k === 'block' && !v) v = '无';
    if (k === 'pitfall' && !v) v = '暂无';
    return `- ${zh}：${v}`;
  });
  return ['# 当前任务（工作层入口，始终优先注入）', '', ...rows, `- 更新：${nowIso}`, ''].join('\n');
}
