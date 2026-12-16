// @ts-check
// 时间：带偏移的本地 ISO-8601（规格 §9.2 / 附录 F §5.3）
//
// 为什么不用 toISOString()：它给 Z（UTC）。日志的第一读者是人，每次在脑子里
// 做 +08:00 换算的代价会持续一整年；而写坏的时区是那种「看起来没问题、
// 到月底跨文件才发现错一个月」的错误。
//
// 为什么自己拼而不用 toLocaleString：toLocaleString 的输出随 ICU 版本和
// locale 变，日志格式不能跟着机器环境走。

const pad = (n) => String(Math.abs(Math.trunc(n))).padStart(2, '0');

/** 本地时间的 ISO-8601，带偏移：`2026-11-11T06:20:31+08:00` */
export function localIso(d = new Date()) {
  const offMin = -d.getTimezoneOffset(); // 东八区 = +480
  const sign = offMin >= 0 ? '+' : '-';
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(offMin / 60)}:${pad(offMin % 60)}`
  );
}

/** 日志按月分文件用的 `YYYYMM`（本地月份，不用 UTC 月份 —— 见规格 附录 F §5.3 第 7 条） */
export function localMonth(d = new Date()) {
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}`;
}

/** 解析回 Date；解析不了返回 null（读侧永远不该抛） */
export function parseIso(s) {
  const t = Date.parse(s);
  return Number.isNaN(t) ? null : new Date(t);
}
