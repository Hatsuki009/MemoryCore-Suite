// CLI 骨架：init 建库、config 回显、未接线的子命令必须明确失败
// 规格：记忆核设计 附录 C §7（退出码 0/1/2/3/4）
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, existsSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { parseConfig } from '../src/config.mjs';

const BIN = fileURLToPath(new URL('../bin/mem.mjs', import.meta.url));

/** 跑 CLI。**成功路径也返回 stderr** —— low 档只往 stderr 说一句话，丢掉就断言不了 */
const run = (args, opts = {}) => {
  const r = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', ...opts });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

const tmp = () => mkdtempSync(join(tmpdir(), 'memorycore-'));

test('K1. mem init 建出四层目录与骨架文件', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const r = run(['init', '--dir', dir]);
  assert.equal(r.code, 0, r.stderr);

  for (const rel of ['config.json', 'nodes/nodes.jsonl', 'work/current-task.example.md', 'life/README.md', '.gitignore', 'raw', 'index', 'logs']) {
    assert.ok(existsSync(join(dir, rel)), `缺 ${rel}`);
  }
  // 样板不许落地成活任务卡：一旦落地，新库一建就"有任务卡"，
  // 内容是「一句话说清这件事要办成什么样」，每轮注入都塞五行废话进去
  assert.equal(existsSync(join(dir, 'work/current-task.md')), false, '模板被拷成了活任务卡');

  // "新建目录"那张清单必须是真文件：打印一个不存在的名字，比不打印更糟 ——
  // 人会照着清单去找 work/current-task.md，然后以为是自己弄丢了
  const listed = r.stdout.split('新建目录：')[1].split('\n')[0].split(', ');
  assert.ok(listed.length > 5, `清单看起来是空的：${listed.join('|')}`);
  for (const rel of listed) {
    assert.ok(existsSync(join(dir, rel.replace(/\/$/, ''))), `清单里的 ${rel} 不存在`);
  }

  // 生成的 config.json 必须能被自己的加载器读回来（自洽）
  const cfg = parseConfig(readFileSync(join(dir, 'config.json'), 'utf8'));
  assert.equal(cfg.dataDir, '.');
  assert.equal(cfg.retrieve.minScoreLexical, 0.22);
});

test('K2. 二次 init 不覆盖已有内容（除非 --force）', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  run(['init', '--dir', dir]);
  const sample = join(dir, 'work/current-task.example.md');
  writeFileSync(sample, '# 我改过的\n', 'utf8');

  run(['init', '--dir', dir]);
  assert.equal(readFileSync(sample, 'utf8'), '# 我改过的\n', '没有 --force 却把人家改过的文件盖了');

  run(['init', '--dir', dir, '--force']);
  assert.notEqual(readFileSync(sample, 'utf8'), '# 我改过的\n');
});

test('K3. mem config 打印生效配置；库根里那份会覆盖默认', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  run(['init', '--dir', dir]);
  const base = run(['config', '--dir', dir]);
  const plain = JSON.parse(base.stdout);
  assert.equal(plain.retrieve.topK, 8);
  // 预留键必须自报家门，但**只许走 stderr** —— stdout 是纯 JSON，
  // 混一行人话进去 `mem config | jq` 就崩了。
  assert.match(base.stderr, /预留/, '预留键要在 stderr 里标出来，不许让人以为它在工作');
  assert.match(base.stderr, /raw\.autoExport/);

  const p = join(dir, 'config.json');
  const cfg = JSON.parse(readFileSync(p, 'utf8'));
  cfg.retrieve.topK = 20;
  writeFileSync(p, JSON.stringify(cfg), 'utf8');

  const tuned = JSON.parse(run(['config', '--dir', dir]).stdout);
  assert.equal(tuned.retrieve.topK, 20);
  assert.equal(tuned.retrieve.minScoreLexical, 0.22, '只改一项不该丢掉同块其它值');
});

test('K4. USAGE 里列出的每个子命令都真的接线了（文档不许比代码早，也不许漏检）', (t) => {
  // 这条的来历：最初是「reindex/archive/eval 必须报未接线」，M1c 接线后就失去意义；
  // 第二版改成「USAGE 承诺了什么，代码就得认识什么」，但它手里攥着一份**硬编码的 known 集合**，
  // 只验证集合里的命令 —— P1 新增的 exemplar、ledger 因此被整个漏掉（当时只是恰好别处测到了）。
  // 现在改成：**USAGE 里出现几个就验几个**，没有任何白名单，新增命令自动进入检查范围。
  //
  // 所有探针都跑在 mkdtemp 临时库上（`--dir`），不碰仓库里的 memory/。
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const boot = run(['init', '--dir', dir]);
  assert.equal(boot.code, 0, `临时库没建起来，后面的验证不成立：${boot.stderr}`);

  // ① 全集：从运行时 USAGE 输出抓（不是从源码字符串里猜排版）
  const usage = run([]).stdout;
  const cmds = [...new Set([...usage.matchAll(/^\s{2}mem ([a-z][a-z-]*)/gm)].map((m) => m[1]))];
  // 防火墙：正则失效时会安静地返回空集，那样下面的循环一条都不跑 —— 测试"全绿"却什么也没验
  assert.ok(
    cmds.length >= 20,
    `USAGE 里只认出 ${cmds.length} 个子命令（当下应为 23 个），正则或排版可能变了：${cmds.join(' ') || '(空)'}`,
  );

  // ② 静态见证：bin/mem.mjs 里 dispatch 的 case 标签（与运行时那份互为交叉验证）
  const dispatched = new Set([...readFileSync(BIN, 'utf8').matchAll(/case '([a-z][a-z-]*)':/g)].map((m) => m[1]));

  // ③ 逐个真验证：既要源码里有分支，也要真跑一次不报「不认识子命令」、不内部报错
  for (const cmd of cmds) {
    assert.ok(dispatched.has(cmd), `USAGE 列了 ${cmd}，但 bin/mem.mjs 的 dispatch 里没有 case '${cmd}'`);
    const r = run([cmd, '--dir', dir]);
    assert.doesNotMatch(r.stderr, /不认识子命令/, `USAGE 列了 ${cmd}，但代码不认识它`);
    // 接线了却一跑就崩，等于没接好；只断言"不是 unknown"会把这种半接线放过去
    assert.doesNotMatch(r.stderr, /内部错误/, `${cmd} 接线了但一跑就崩：${(r.stderr || '').split('\n')[0]}`);
  }
});

test('K4b. 不认识的子命令也退 1，并且把用法打出来（不许静默成功）', () => {
  const r = run(['nonsense']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /不认识子命令/);
  assert.match(r.stderr, /用法/);
});

test('K5. 坏配置让命令失败而不是带着半份配置跑', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  run(['init', '--dir', dir]);
  writeFileSync(join(dir, 'config.json'), '{ "retrieve": { "topK": 5, "minScorefull": 0.5 } }', 'utf8');

  const r = run(['config', '--dir', dir]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /minScorefull/);
});

test('K6. mem write 端到端：发号、落盘、重复被拒（退出 1）、--force 放行', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(run(['init', '--dir', dir]).code, 0);

  const w1 = run(['write', '--dir', dir, '--kind', 'work', '--tags', '出图,img2img', '本地出图保形用 img2img', 'denoise', '0.60']);
  assert.equal(w1.code, 0, w1.stderr);
  assert.match(w1.stdout, /^写入 n1 /m);

  const nodes = readFileSync(join(dir, 'nodes', 'nodes.jsonl'), 'utf8').trim().split('\n');
  assert.equal(nodes.length, 1);
  const rec = JSON.parse(nodes[0]);
  assert.equal(rec.id, 'n1');
  assert.equal(rec.kind, 'work');
  assert.deepEqual(rec.tags, ['出图', 'img2img']);
  assert.match(rec.created, /[+-]\d{2}:\d{2}$/, 'created 必须带本地偏移，不许是 Z');

  // 一模一样 → 退出 1，且明确说「太像」，不许静默成功
  const dup = run(['write', '--dir', dir, '本地出图保形用 img2img denoise 0.60']);
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /太像|一模一样/);
  assert.equal(dup.stdout, '');
  assert.equal(readFileSync(join(dir, 'nodes', 'nodes.jsonl'), 'utf8').trim().split('\n').length, 1, '拒写不许落盘');

  // 人工确认要写 → --force
  const forced = run(['write', '--dir', dir, '--force', '本地出图保形用 img2img denoise 0.60']);
  assert.equal(forced.code, 0, forced.stderr);
  assert.match(forced.stdout, /n2/);
});

test('K7. 锁被占 → 退出码 4（BUSY），不是 2 也不是 1', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(run(['init', '--dir', dir]).code, 0);

  // 造一把「活着」的锁：pid 是当前测试进程（确定存在），host 是本机
  const lockDir = join(dir, 'nodes', '.lock');
  mkdirSync(lockDir, { recursive: true });
  writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname().toLowerCase(), ts: new Date().toISOString(), cmd: 'write' }));

  const r = run(['write', '--dir', dir, '锁着的时候别写']);
  assert.equal(r.code, 4, `应退出 4，实际 ${r.code}：${r.stderr}`);
  assert.match(r.stderr, /占用|锁/);
});

// ────────── search / inject 接线（M1b 第 4 步）──────────
// 这一组是**真跨进程**的：每条都起新 node 进程，读写同一份库。
// 同进程内 structuredClone 证明不了锁、发号、索引自举这些东西。

const libWith3 = (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(run(['init', '--dir', dir]).code, 0);
  for (const [args, text] of [
    [['--tags', '出图,参数'], '本地出图保形用 img2img，denoise 取 0.60 左右'],
    [['--kind', 'life'], '晚上睡不着，凌晨三点还在改 prompt'],
    [[], 'denoise 调到 0.75 之后背景会糊，尤其是放大到 2 倍'],
  ]) {
    const w = run(['write', '--dir', dir, ...args, text]);
    assert.equal(w.code, 0, w.stderr);
  }
  return dir;
};

test('K8. mem search 跨进程命中：进程 A 写的，进程 B 搜得到', (t) => {
  const dir = libWith3(t);

  const r = run(['search', '--dir', dir, 'denoise 调多少']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /找到 2 条/);
  assert.match(r.stdout, /n3|n1/);
  // 「睡不着」那条没有 denoise，不许混进来
  assert.doesNotMatch(r.stdout, /睡不着/);

  // --json 必须是可解析的、且分数是数
  const j = JSON.parse(run(['search', '--dir', dir, '--json', 'denoise']).stdout);
  assert.equal(j.query, 'denoise');
  assert.ok(j.items.length >= 1);
  assert.equal(typeof j.items[0].score, 'number');
  assert.equal(j.mode, 'lexical');
  assert.ok(['high', 'medium', 'low'].includes(j.confidence));
  assert.equal(j.scores.length, j.candidateCount, 'scores 覆盖全部候选');
});

test('K9. 搜不到不是错误：退出 0 + 一句人话，不许退出 1', (t) => {
  const dir = libWith3(t);
  const r = run(['search', '--dir', dir, '量子色动力学的重整化群']);
  assert.equal(r.code, 0, '空结果不是错误');
  assert.match(r.stdout, /没有找到/);
  assert.match(r.stdout, /low/);
});

test('K10. mem inject 出的块能直接拼进 prompt，且埋点九键齐全', (t) => {
  const dir = libWith3(t);
  const r = run(['inject', '--dir', dir, 'denoise 调多少']);
  assert.equal(r.code, 0, r.stderr);

  assert.match(r.stdout, /【想起·工作】/, '要有分组标题');
  assert.match(r.stdout, /denoise/);
  assert.doesNotMatch(r.stdout, /n\d/, '注入块里不许出现 id（id 是内部编号）');
  assert.doesNotMatch(r.stdout, /【想起·日常】/, '没有 life 命中就不许出现空组标题');

  // 埋点：按月分文件、一行一条紧凑 JSON、九键齐全
  const logs = readdirSync(join(dir, 'logs')).filter((f) => f.startsWith('inject-'));
  assert.equal(logs.length, 1, `应有 1 个注入日志文件，实际 ${logs.join(',')}`);
  assert.match(logs[0], /^inject-\d{6}\.jsonl$/, '必须按月分文件');

  const raw = readFileSync(join(dir, 'logs', logs[0]), 'utf8');
  assert.equal(raw.trim().split('\n').length, 1, '一行一条');
  const line = JSON.parse(raw.trim());
  for (const k of ['ts', 'q', 'qlen', 'ids', 'items', 'chars', 'confidence', 'mode', 'durMs']) {
    assert.ok(k in line, `埋点缺键 ${k}`);
  }
  assert.match(line.ts, /[+-]\d{2}:\d{2}$/, 'ts 必须是带偏移的本地时间，不许是 Z');
  assert.equal(line.items, line.ids.length);
  assert.equal(line.ids.length, 2);
  // n3 该排在 n1 前：同样命中 denoise，但 n3 的正文更短（长度归一后 bm25 更高）。
  // `libWith3` 里三条都没写 weight，所以这里比较的是纯 bm25；哪天文本改了这条红了，看的是长度不是权重。
  assert.equal(line.ids[0], 'n3', `ids 顺序即注入顺序（降序第一），实际 ${line.ids.join(',')}`);
  assert.ok(line.chars > 0 && line.durMs >= 0);
  assert.equal(line.confidence, 'medium');
});

test('K11. low 档不出块，但**照样写一行日志** —— 这是"该给没给"的唯一证据', (t) => {
  const dir = libWith3(t);
  const r = run(['inject', '--dir', dir, '量子色动力学的重整化群']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '', 'low 档 stdout 不许有注入块');
  assert.match(r.stderr, /本轮无注入/);

  const logs = readdirSync(join(dir, 'logs')).filter((f) => f.startsWith('inject-'));
  const line = JSON.parse(readFileSync(join(dir, 'logs', logs[0]), 'utf8').trim());
  assert.equal(line.confidence, 'low');
  assert.deepEqual(line.ids, [], 'ids 必须是 []，不许省略键');
  assert.equal(line.items, 0);
});

test('K12. 裸 -- 之后的正文原样写入（`-5 度` 不许被当成 flag 吞掉）', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(run(['init', '--dir', dir]).code, 0);

  const w = run(['write', '--dir', dir, '--force', '--', '-5 度那次出图偏冷，denoise 往回压']);
  assert.equal(w.code, 0, w.stderr);

  const j = JSON.parse(run(['search', '--dir', dir, '--json', '出图偏冷']).stdout);
  assert.equal(j.items.length, 1, '正文必须真的写进去了');
  assert.match(j.items[0].text, /^-5 度那次出图偏冷/, `开头被吃了：${j.items[0].text}`);
});

test('K13. task set / read-task：下一步不许留空，写完能读回', (t) => {
  const dir = tmp();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(run(['init', '--dir', dir]).code, 0);

  const noCard = run(['read-task', '--dir', dir]);
  assert.equal(noCard.code, 1, '没有卡要明确报，不是静默空输出');
  assert.match(noCard.stderr, /没有任务卡/);

  const bad = run(['task', 'set', '--dir', dir, '--goal', '收尾 M1b', '--step', '第 5 步']);
  assert.equal(bad.code, 1, '缺 --next 必须拒 —— 那一行是整张卡的价值所在');
  assert.match(bad.stderr, /下一步/);

  const ok = run(['task', 'set', '--dir', dir, '--goal', '收尾 M1b', '--step', '第 5 步', '--next', '跑 doctor']);
  assert.equal(ok.code, 0, ok.stderr);
  assert.match(ok.stdout, /注入段 \d+ 字/);

  const back = run(['read-task', '--dir', dir]);
  assert.equal(back.code, 0);
  assert.match(back.stdout, /- 目标：收尾 M1b/);
  assert.match(back.stdout, /- 下一步：跑 doctor/);
});

test('K14. inject 把任务卡放块首（独立预算），--no-task 时不带', (t) => {
  const dir = libWith3(t);
  assert.equal(run(['task', 'set', '--dir', dir, '--goal', '把注入接上', '--next', '看块首对不对']).code, 0);

  const withTask = run(['inject', '--dir', dir, 'denoise 调多少']);
  assert.equal(withTask.code, 0, withTask.stderr);
  const first = withTask.stdout.split('\n')[0];
  assert.equal(first, '【当前任务】', `任务卡必须在最前面，实际第一行是：${first}`);
  assert.match(withTask.stdout, /- 下一步：看块首对不对/);
  assert.match(withTask.stdout, /【想起·工作】/, '任务卡不能把记忆挤掉');

  const noTask = run(['inject', '--dir', dir, '--no-task', 'denoise 调多少']);
  assert.doesNotMatch(noTask.stdout, /【当前任务】/);
  assert.match(noTask.stdout, /【想起·工作】/);
});

test('K15. stat：条数、体积、下一个 id 都报得出来', (t) => {
  const dir = libWith3(t);

  const r = run(['stat', '--dir', dir]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /节点：活 3 \/ 死 0 \/ 共 3/);
  assert.match(r.stdout, /工作 2/);
  assert.match(r.stdout, /日常 1/);
  assert.match(r.stdout, /下一个 id：n4/);
  assert.match(r.stdout, /最后写入：n\d/);
});

test('K16. doctor：干净库全过、退出 0；重复 id 是数据层问题，退出 2', (t) => {
  const dir = libWith3(t);
  // 缺任务卡是应该报的提醒（多步任务会失忆），所以"干净库"得先有卡才算真干净
  assert.equal(run(['task', 'set', '--dir', dir, '--goal', '体检', '--next', '看有没有 ✗']).code, 0);

  const clean = run(['doctor', '--dir', dir]);
  assert.equal(clean.code, 0, clean.stderr);
  assert.match(clean.stdout, /全部正常/);
  assert.match(clean.stdout, /✓ index/);
  assert.doesNotMatch(clean.stdout, /✗/);

  // 人工制造一行重复 id：发号有锁管着，这只能来自手工编辑 —— 但真发生时后面的东西全错位
  const nodesPath = join(dir, 'nodes', 'nodes.jsonl');
  const line = readFileSync(nodesPath, 'utf8').split('\n').filter(Boolean)[0];
  appendFileSync(nodesPath, `${line}\n`);

  const dup = run(['doctor', '--dir', dir]);
  assert.equal(dup.code, 2, '数据层问题要用退出码说出来，不能只在文案里');
  assert.match(dup.stdout, /✗ dupId/);
  assert.match(dup.stdout, /需要动手/);
});

// ────────── explain / usegate（旁路诊断与观测：不改变检索行为）──────────

test('K17. mem explain 说清一条为什么没被召回，且不改检索行为', (t) => {
  const dir = libWith3(t);

  // 目标：n2（睡不着 —— 一个词都不命中的那种）
  const r = run(['explain', '--dir', dir, 'denoise 调多少', '--id', 'n2']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /结论：/);
  assert.match(r.stdout, /没被召回/);
  assert.match(r.stdout, /没命中|没进候选/);
  assert.match(r.stdout, /查询切词/);
  assert.match(r.stdout, /分数构成/);
  assert.doesNotMatch(r.stdout, /^\s*\{/, '默认输出不是 JSON 倾倒');

  // 同一条查询里被召回的那条，结论必须是"被召回"
  const hit = run(['explain', '--dir', dir, 'denoise 调多少', '--id', 'n3']);
  assert.equal(hit.code, 0, hit.stderr);
  assert.match(hit.stdout, /被召回/);

  // --json 时给结构化对象，且自带漂移自检结论
  const js = run(['explain', '--dir', dir, 'denoise 调多少', '--id', 'n2', '--json']);
  assert.equal(js.code, 0, js.stderr);
  const o = JSON.parse(js.stdout);
  assert.equal(o.consistent, true, 'explain 与 retrieve 已经漂移了');
  assert.equal(o.verdictCode, 'no-token-hit');
  for (const k of ['target', 'tokens', 'bm25', 'components', 'final', 'rank', 'verdict']) {
    assert.ok(k in o, `explain 结果缺 ${k}`);
  }

  // 缺 --id 是用法错误，退 1（不许静默给个空说明）
  const noId = run(['explain', '--dir', dir, 'denoise 调多少']);
  assert.equal(noId.code, 1);
  assert.match(noId.stderr, /用法/);

  // 检索行为没变：explain 跑过之后 search 结果一模一样
  const after = run(['search', '--dir', dir, 'denoise 调多少']);
  assert.equal(after.code, 0, after.stderr);
  assert.match(after.stdout, /找到 2 条/);
});

test('K18. mem inject 顺手写 usegate；mem usegate 能读出统计', (t) => {
  const dir = libWith3(t);
  assert.equal(run(['inject', '--dir', dir, 'denoise 调多少']).code, 0);

  const logs = readdirSync(join(dir, 'logs')).filter((f) => f.startsWith('usegate-'));
  assert.equal(logs.length, 1, '注入该留一行使用证据');
  assert.match(logs[0], /^usegate-\d{6}\.jsonl$/);
  const ev = JSON.parse(readFileSync(join(dir, 'logs', logs[0]), 'utf8').trim());
  assert.equal(ev.event, 'inject');
  assert.ok(Array.isArray(ev.injected) && ev.injected.length > 0);
  assert.ok(ev.refId, '要留 refId 供以后回指');
  assert.match(ev.ts, /[+-]\d{2}:\d{2}$/);

  const s = run(['usegate', '--dir', dir]);
  assert.equal(s.code, 0, s.stderr);
  assert.match(s.stdout, /注入轮次：1/);
  assert.match(s.stdout, /注入过但从没被引用：\d+ 条/);

  const list = run(['usegate', '--dir', dir, '--list']);
  assert.equal(list.code, 0, list.stderr);
  assert.match(list.stdout, /n\d+\s+注入 \d+ 次/);

  const js = run(['usegate', '--dir', dir, '--json']);
  assert.equal(js.code, 0, js.stderr);
  const o = JSON.parse(js.stdout);
  assert.equal(o.injects, 1);
  assert.equal(o.referencedInjects, 0);
  assert.ok(o.neverReferenced.length > 0);
});

test('K19. usegate 日志坏掉不许挡住注入（旁路观测的最高纪律）', async (t) => {
  const dir = libWith3(t);
  // 把 logs/usegate-<本月>.jsonl 做成一个目录：写入必失败
  const { localMonth } = await import('../src/time.mjs');
  const month = localMonth();
  mkdirSync(join(dir, 'logs', `usegate-${month}.jsonl`), { recursive: true });

  const r = run(['inject', '--dir', dir, 'denoise 调多少']);
  assert.equal(r.code, 0, `usegate 写失败挡住了注入：${r.stderr}`);
  assert.match(r.stdout, /denoise/, '注入块照常出');
  assert.doesNotMatch(r.stderr, /usegate/i, '默认不许把旁路故障喊出来');

  // 摘要自己也要活下来
  const s = run(['usegate', '--dir', dir]);
  assert.equal(s.code, 0, s.stderr);
});
