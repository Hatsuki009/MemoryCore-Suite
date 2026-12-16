// test/p9-habits.test.mjs —— P9 习惯层 6 件套端到端验收红灯契约
//
// 涵盖：
//   P9-1：src/habits.mjs 增 / 删 / 列 + 原子写 + 去重 + 非法 personaId 防穿越（五个导出都在生产里被用）
//   P9-2：20 条 / 600 字硬上限 —— 写入拒收（一个字节都不写），手改超限读侧照原样注入 + 末尾 ⚠
//   P9-3：chat / work / all 切片，且【执行习惯】永远是拼装出来的最后一块（同步 + 异步两条路径）
//   P9-4：多角色严格分居（default / private-whale / maomao 互不串味，shareFacts:false 不许回落默认库）
//   P9-5：CLI mem habit list / add / remove 端到端（stdout 数据、stderr 用法、--json 纯 JSON）
//   P9-6：Studio /api/habits 三个路由 + MCP 第 9 个工具 memorycore_habit 端到端
//
// 纪律：全程只在系统临时目录（mkdtempSync）运行，绝不触碰真实 memory/ 与任何已存在的角色数据。
//
// 为什么这一层要写得这么细：习惯层是"每轮必带"的行为硬约束，它的失败方式全是**安静**的 ——
// 少注入一条、注入错角色的、超限被悄悄截掉尾部，界面上都看不出来，只有模型的行为会一点点变形。
// 所以这里全部对着可观察的字符串与磁盘字节断言，不靠"看起来跑通了"。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { addHabit, buildHabitsBlock, habitsPathOf, listHabits, removeHabit } from '../src/habits.mjs';
import { assembleContext, assembleContextAsync, createStudioServer } from '../src/studio.mjs';
import { savePersona } from '../src/personas.mjs';
import { setSession } from '../src/session-flags.mjs';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const REPO = resolve(HERE, '..');
const MEM_CLI = join(REPO, 'bin', 'mem.mjs');
const MEM_MCP = join(REPO, 'bin', 'mem-mcp.mjs');
const HABITS_SRC = join(REPO, 'src', 'habits.mjs');

/** 文件头原文（§2.2 定死的那一行）；写文件的手改场景要与它一致。 */
const HEADER = '# 习惯层（触发条件 → 动作，每轮必带，硬上限 20 条 / 600 字）';

function makeTempRoot(prefix = 'memorycore-p9-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  return dir;
}

/** 手改习惯文件（模拟用户直接编辑，不走 addHabit 的那道闸）。 */
function handWrite(root, lines, personaId = 'default') {
  const p = habitsPathOf(root, personaId);
  mkdirSync(resolve(p, '..'), { recursive: true });
  writeFileSync(p, `${HEADER}\n${lines.join('\n')}\n`, 'utf8');
  return p;
}

describe('P9 契约：习惯层（触发条件 → 动作，每轮必带）', () => {
  it('P9-1：src/habits.mjs 增删列 + 原子写 + 去重 + 非法 personaId 防穿越', () => {
    const mod = { habitsPathOf, listHabits, addHabit, removeHabit, buildHabitsBlock };
    for (const fn of Object.keys(mod)) {
      assert.equal(typeof mod[fn], 'function', `src/habits.mjs 必须导出 ${fn}（P9 的唯一真源）`);
    }

    // 红线：真源里不许出现绝对盘符路径或用户主目录路径（开源仓库，别人的机器上跑得起来）
    const src = readFileSync(HABITS_SRC, 'utf8');
    assert.doesNotMatch(src, /[A-Za-z]:[\\/]/, 'src/habits.mjs 不许硬编码盘符路径');
    // 断言本身也不点名具体机器：只拦「盘符路径 / 用户主目录形态」两种形状，
    // 这样既拦得住私有路径，又不用把本机目录名当字面量留在开源仓库里
    assert.doesNotMatch(src, /[A-Za-z]:[\\/]|\/Users\/|\/home\/[a-z]/, 'src/habits.mjs 不许写绝对盘符 / 用户主目录路径');

    const root = makeTempRoot();
    try {
      const defPath = join(root, 'habits.md');

      // 1) 路径：default 在库根，其他角色在 personas/<id>；非法 id 一律回落 default（读侧口径）
      assert.equal(habitsPathOf(root, 'default'), defPath);
      assert.equal(habitsPathOf(root, undefined), defPath);
      assert.equal(habitsPathOf(root, 'coach'), join(root, 'personas', 'coach', 'habits.md'));
      assert.equal(habitsPathOf(root, 'MAOMAO'), join(root, 'personas', 'maomao', 'habits.md'));
      for (const evil of ['../evil', '../../etc', 'a/b', '..\\..\\evil', '-x']) {
        assert.equal(habitsPathOf(root, evil), defPath, `非法角色 id「${evil}」必须回落 default，不许拼出库外路径`);
      }

      // 2) 空库：不抛、不产生噪音、不凭空造文件
      const empty = listHabits(root, {});
      assert.equal(empty.ok, true);
      assert.deepEqual(empty.items, []);
      assert.equal(empty.count, 0);
      assert.equal(empty.chars, 0);
      assert.equal(empty.overLimit, false);
      assert.equal(empty.warn, null);
      assert.equal(empty.maxItems, 20);
      assert.equal(empty.maxChars, 600);
      assert.equal(existsSync(defPath), false, '只读不该建文件');
      assert.equal(buildHabitsBlock(root, { turnMode: 'chat' }).block, '', '空库不占一个字符');

      // 3) 加：落盘形状 = 固定文件头 + `- [scope] 正文`
      const a1 = addHabit(root, { text: '跟主人日常聊天 → 一行说完，不换行，不用句号', scope: 'chat' });
      assert.equal(a1.ok, true, a1.error);
      assert.equal(a1.item.index, 1);
      assert.equal(a1.item.scope, 'chat');
      assert.equal(a1.count, 1);
      assert.equal(a1.maxItems, 20, '写回的上限要带回来给 CLI / MCP 显示');
      assert.equal(a1.maxChars, 600);
      assert.ok(existsSync(defPath));
      const body1 = readFileSync(defPath, 'utf8');
      assert.equal(body1.split('\n')[0], HEADER, '文件头必须与 §2.2 一字不差');
      assert.match(body1, /^- \[chat\] 跟主人日常聊天 → 一行说完，不换行，不用句号$/m);

      const a2 = addHabit(root, { text: '干活先给结论，再给过程' });
      assert.equal(a2.ok, true, a2.error);
      assert.equal(a2.item.scope, 'all', '不给 scope 时默认 all');

      // 4) 原子写：目录里不许留下 .tmp- 半成品
      assert.deepEqual(readdirSync(root).filter((f) => f.includes('.tmp-')), [], '写完不该留下临时文件');

      // 5) 去重：首尾空白 / 大小写归一后同一条 → 拒收，且不改动文件
      const dup = addHabit(root, { text: '  干活先给结论，再给过程  ' });
      assert.equal(dup.ok, false);
      assert.equal(dup.duplicate, true);
      assert.match(dup.error, /已经在列表里/);
      assert.equal(listHabits(root, {}).count, 2, '重复写入不许动已有的两条');

      // 6) 非法 personaId：**写**路径必须报错（读路径回落 default，写路径回落 = 改错别人的库）
      const bad = addHabit(root, { text: '越界的一条', personaId: '../evil' });
      assert.equal(bad.ok, false);
      assert.match(bad.error, /角色 id 不合法/);
      assert.equal(listHabits(root, {}).count, 2);
      assert.equal(existsSync(join(root, '..', 'evil', 'habits.md')), false, '库外不许出现任何文件');

      // 7) 删：按 1 起的位置 / 按关键词；空库与越界都给明确原因，不静默
      const rm1 = removeHabit(root, { index: 2 });
      assert.equal(rm1.ok, true, rm1.error);
      assert.equal(rm1.removed, 1);
      assert.equal(rm1.count, 1);
      assert.equal(rm1.maxItems, 20);
      assert.doesNotMatch(readFileSync(defPath, 'utf8'), /干活先给结论/);
      assert.match(readFileSync(defPath, 'utf8'), /一行说完/, '删一条不许连坐另一条');

      const rm2 = removeHabit(root, { match: '一行说完' });
      assert.equal(rm2.ok, true);
      assert.equal(rm2.removed, 1);
      assert.equal(rm2.count, 0);
      assert.equal(rm1.path, defPath);

      const empty2 = removeHabit(root, { index: 1 });
      assert.equal(empty2.ok, false);
      assert.match(empty2.error, /空的/);
      assert.equal(removeHabit(root, {}).ok, false, '既没 index 也没 match → 报错');

      addHabit(root, { text: '只剩一条' });
      const oob = removeHabit(root, { index: 99 });
      assert.equal(oob.ok, false);
      assert.match(oob.error, /超出范围/);
      assert.equal(listHabits(root, {}).count, 1, '越界删除不许碰任何一条');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P9-2：20 条 / 600 字硬上限（写入拒收绝不截尾），手改超限注入照原样 + ⚠', () => {
    const root = makeTempRoot();
    try {
      const defPath = join(root, 'habits.md');

      // 1) 条数上限：第 21 条拒收，文件保持 20 行，一个字节都不多
      for (let i = 1; i <= 20; i += 1) {
        const r = addHabit(root, { text: `习惯第${i}条：先给结论` });
        assert.equal(r.ok, true, `第 ${i} 条应当写入成功：${r.error}`);
      }
      const full = addHabit(root, { text: '第21条想进来' });
      assert.equal(full.ok, false);
      assert.equal(full.overLimit, true);
      assert.match(full.error, /习惯层已满（21\/20 条/);
      assert.match(full.error, /绝不静默截尾/, '报错必须留下"绝不静默截尾"这句承诺');
      assert.equal(listHabits(root, {}).count, 20);
      assert.doesNotMatch(readFileSync(defPath, 'utf8'), /第21条想进来/, '拒收 = 一个字节都不许写');

      // 2) 字数上限：条数没满（12 条），但总字数越过 600 → 同样拒收
      const longText = (i) => `第${i}条${'细'.repeat(45)}`; // 每行 ≈ 58 码点，12 行 ≈ 700 字
      handWrite(root, Array.from({ length: 12 }, (_, i) => `- [all] ${longText(i + 1)}`));
      const beforeChars = listHabits(root, {});
      assert.equal(beforeChars.count, 12);
      assert.ok(beforeChars.chars > 600, `手改后应已越过 600 字（实际 ${beforeChars.chars}）`);
      assert.equal(beforeChars.overLimit, true);
      const tooLong = addHabit(root, { text: '再加一条就更长了' });
      assert.equal(tooLong.ok, false);
      assert.equal(tooLong.overLimit, true);
      assert.match(tooLong.error, /习惯层已满（13\/20 条 \/ \d+\/600 字）/);
      assert.equal(listHabits(root, {}).count, 12, '超字数也不许偷偷截掉尾部再写');

      // 3) 手改超限（25 条 + 越过 600 字）：读侧照原样全注入，末尾一句 ⚠，**不截断**
      const many = Array.from({ length: 25 }, (_, i) => `- [all] 手改第${i + 1}条${'x'.repeat(20)}`);
      handWrite(root, many);
      const list = listHabits(root, {});
      assert.equal(list.count, 25, '读侧不许把 25 条改成 20 条');
      assert.equal(list.overLimit, true);
      assert.match(
        list.warn,
        /^⚠ 习惯层已超上限（实际 25 条 \/ \d+ 字，上限 20 条 \/ 600 字），请精简$/,
        '超限提示的措辞是 §2.3 定死的，别改',
      );

      const hb = buildHabitsBlock(root, { turnMode: 'chat' });
      assert.ok(hb.block.startsWith('【执行习惯 · 出话前逐条照做】'), '块头固定');
      assert.equal(hb.count, 25, '注入的条数必须与文件一致');
      assert.match(hb.block, /手改第1条/, '第一条要在');
      assert.match(hb.block, /手改第25条/, '最后一条也要在 —— 这就是"没有静默截尾"的具体含义');
      assert.ok(hb.block.trimEnd().endsWith(list.warn), '⚠ 放在末尾（它是给人的提示，不是第 26 条习惯）');
      assert.ok(hb.chars > 600, `注入块总字数应超上限（实际 ${hb.chars}）`);
      assert.equal(hb.total, 25);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P9-3：chat / work / all 切片，且【执行习惯】永远是拼装出来的最后一块', async () => {
    const root = makeTempRoot();
    try {
      addHabit(root, { text: '通用：不确定就说不确定' }); // all
      addHabit(root, { text: '闲聊：一行说完', scope: 'chat' });
      addHabit(root, { text: '干活：先给结论', scope: 'work' });

      // 1) 切片口径
      const chat = buildHabitsBlock(root, { turnMode: 'chat' });
      assert.match(chat.block, /通用：不确定就说不确定/);
      assert.match(chat.block, /闲聊：一行说完/);
      assert.doesNotMatch(chat.block, /干活：先给结论/, 'work 条不该进闲聊轮');
      assert.equal(chat.count, 2);
      assert.equal(chat.turnMode, 'chat');

      const work = buildHabitsBlock(root, { turnMode: 'work' });
      assert.match(work.block, /通用：不确定就说不确定/);
      assert.match(work.block, /干活：先给结论/);
      assert.doesNotMatch(work.block, /闲聊：一行说完/, 'chat 条不该进干活轮');
      assert.equal(work.count, 2);

      // 注入正文不带 [scope] 前缀（切片已经做过，前缀会被读成内容的一部分）
      assert.doesNotMatch(chat.block, /\[chat\]/);

      // 2) 同步拼装：块顺序固定，习惯最后
      const ctx = assembleContext(root, '帮我看看今天的安排', { turnMode: 'chat' });
      const blockKeys = Object.keys(ctx.blocks);
      assert.equal(blockKeys[blockKeys.length - 1], 'habits', '习惯层永远必须是最后一块');
      for (const reqKey of ['pinned', 'wakeup', 'exemplars', 'task', 'memory', 'recentCross', 'narrative', 'habits']) {
        assert.ok(blockKeys.includes(reqKey), `blocks 缺少必要块：${reqKey}`);
      }
      assert.match(ctx.blocks.habits, /闲聊：一行说完/);
      assert.ok(
        ctx.text.trimEnd().endsWith(ctx.blocks.habits.trimEnd()),
        '习惯块必须贴在整段上下文的最后（离出话最近的位置）',
      );

      const ctxWork = assembleContext(root, '写个脚本统计端口占用', { turnMode: 'work' });
      assert.match(ctxWork.blocks.habits, /干活：先给结论/);
      assert.doesNotMatch(ctxWork.blocks.habits, /闲聊：一行说完/);

      // 3) 异步拼装（P8 两条增强路径都走这里）：漏写这一块就是"异步静默丢习惯"
      const asy = await assembleContextAsync(root, '帮我看看今天的安排', { turnMode: 'chat' });
      assert.match(asy.blocks.habits, /闲聊：一行说完/);
      assert.ok(asy.text.trimEnd().endsWith(asy.blocks.habits.trimEnd()), '异步路径同样必须最后一块');

      // 4) 没有习惯的角色：不占字符、不抛
      assert.equal(buildHabitsBlock(root, { personaId: 'nobody' }).block, '');

      // 5) 会话开关关掉注入时，习惯层也一样不许漏出来（这块是"每轮必带"，更得跟着闸走）
      setSession(root, 'sess-off', { collect: false, inject: false });
      const off = assembleContext(root, '帮我看看今天的安排', { turnMode: 'chat', sessionId: 'sess-off' });
      assert.equal(off.blocks.habits, '');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P9-4：多角色严格分居（default / private-whale / maomao 互不串味）', () => {
    const root = makeTempRoot();
    try {
      savePersona(root, { id: 'private-whale', name: '独立鲸', shareFacts: false, pinnedText: '我是独立鲸' });
      savePersona(root, { id: 'maomao', name: '猫猫', shareFacts: true, pinnedText: '我是猫猫' });

      assert.equal(addHabit(root, { text: '默认口吻：温柔但不拖沓' }).ok, true);
      assert.equal(addHabit(root, { personaId: 'private-whale', text: '独立鲸：只说结论' }).ok, true);
      assert.equal(addHabit(root, { personaId: 'maomao', text: '带个喵' }).ok, true);

      // 1) 落盘位置各归各的
      assert.equal(habitsPathOf(root, 'private-whale'), join(root, 'personas', 'private-whale', 'habits.md'));
      assert.equal(habitsPathOf(root, 'maomao'), join(root, 'personas', 'maomao', 'habits.md'));
      assert.ok(existsSync(join(root, 'personas', 'private-whale', 'habits.md')));
      assert.ok(existsSync(join(root, 'personas', 'maomao', 'habits.md')));

      // 2) 默认库的文件里不许出现别的角色的习惯
      const defBody = readFileSync(join(root, 'habits.md'), 'utf8');
      assert.match(defBody, /默认口吻：温柔但不拖沓/);
      assert.doesNotMatch(defBody, /只说结论|带个喵/, '默认库不许被别的角色污染');

      // 3) 三步拼装：各自只带自己的
      const cWhale = assembleContext(root, '今天聊点什么', { personaId: 'private-whale', turnMode: 'chat' });
      assert.match(cWhale.blocks.habits, /只说结论/);
      assert.doesNotMatch(
        cWhale.blocks.habits,
        /默认口吻：温柔但不拖沓/,
        'shareFacts:false 的角色绝不许回落到默认习惯层（隔离是路径级的，不靠开关兜底）',
      );
      assert.doesNotMatch(cWhale.blocks.habits, /带个喵/);

      const cMao = assembleContext(root, '今天聊点什么', { personaId: 'maomao', turnMode: 'chat' });
      assert.match(cMao.blocks.habits, /带个喵/);
      assert.doesNotMatch(cMao.blocks.habits, /只说结论|默认口吻：温柔但不拖沓/);

      const cDef = assembleContext(root, '今天聊点什么', { personaId: 'default', turnMode: 'chat' });
      assert.match(cDef.blocks.habits, /默认口吻：温柔但不拖沓/);
      assert.doesNotMatch(cDef.blocks.habits, /只说结论|带个喵/);

      // 4) 读回来也各是 1 条（交叉污染最容易被"数量正好"掩盖，这里连内容一起看）
      assert.deepEqual(listHabits(root, { personaId: 'default' }).items.map((it) => it.text), ['默认口吻：温柔但不拖沓']);
      assert.deepEqual(listHabits(root, { personaId: 'private-whale' }).items.map((it) => it.text), ['独立鲸：只说结论']);
      assert.deepEqual(listHabits(root, { personaId: 'maomao' }).items.map((it) => it.text), ['带个喵']);

      // 5) 删一个角色的一条，别的不许动
      const rm = removeHabit(root, { personaId: 'maomao', match: '带个喵' });
      assert.equal(rm.ok, true, rm.error);
      assert.equal(listHabits(root, { personaId: 'maomao' }).count, 0);
      assert.equal(listHabits(root, { personaId: 'default' }).count, 1);
      assert.equal(listHabits(root, { personaId: 'private-whale' }).count, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P9-5：CLI mem habit list / add / remove 端到端（数据进 stdout、提示进 stderr）', () => {
    const root = makeTempRoot();
    try {
      const run = (args) => spawnSync(process.execPath, [MEM_CLI, ...args], { encoding: 'utf8' });

      // 1) USAGE 接线（K4 就是照 USAGE 与 dispatch 两处交叉比对，缺一处就红）
      const usage = run([]).stdout;
      assert.match(usage, /^ {2}mem habit list /m, 'USAGE 里必须有 mem habit list');
      assert.match(usage, /^ {2}mem habit add /m, 'USAGE 里必须有 mem habit add');
      assert.match(usage, /^ {2}mem habit remove /m, 'USAGE 里必须有 mem habit remove');
      assert.match(readFileSync(MEM_CLI, 'utf8'), /case 'habit':/, 'dispatch 里必须有 habit 分支');

      // 2) 裸 `mem habit`（K4 就是这么探的）：给用法、退 1，绝不是"不认识子命令 / 内部错误"
      const bare = run(['habit', '--dir', root]);
      assert.equal(bare.status, 1);
      assert.match(bare.stderr, /mem habit list/);
      assert.doesNotMatch(bare.stderr, /不认识子命令|内部错误/);
      assert.doesNotMatch(bare.stdout, /mem habit/, '用法走 stderr，stdout 留给数据');

      // 3) add：成功后给一条明确回执，落盘路径走 stderr
      const add = run(['habit', 'add', '--scope', 'chat', '--dir', root, '跟主人日常聊天 → 一行说完']);
      assert.equal(add.status, 0, add.stderr);
      assert.match(add.stdout, /已加入习惯（default 第 1 条）/);
      assert.match(add.stdout, /跟主人日常聊天/);
      assert.match(add.stderr, /habits\.md/);

      // 4) 重复：退非零 + 说清是第几条，不写第二份
      const dup = run(['habit', 'add', '--scope', 'chat', '--dir', root, '跟主人日常聊天 → 一行说完']);
      assert.equal(dup.status, 1);
      assert.match(dup.stderr, /已经在列表里（第 1 条）/);

      const add2 = run(['habit', 'add', '--dir', root, '干活先给结论']);
      assert.equal(add2.status, 0, add2.stderr);

      // 5) list：人读一份、--json 一份（--json 的 stdout 必须是纯 JSON，能直接喂 jq）
      const listText = run(['habit', 'list', '--dir', root]);
      assert.equal(listText.status, 0, listText.stderr);
      assert.match(listText.stdout, /1\. \[chat\] 跟主人日常聊天/);
      assert.match(listText.stdout, /2\. \[all\] 干活先给结论/);
      assert.match(listText.stdout, /共 2\/20 条/);

      const listJson = run(['habit', 'list', '--dir', root, '--json']);
      assert.equal(listJson.status, 0, listJson.stderr);
      const parsed = JSON.parse(listJson.stdout);
      assert.equal(parsed.count, 2);
      assert.equal(parsed.personaId, 'default');
      assert.deepEqual(parsed.items.map((it) => it.scope), ['chat', 'all']);
      assert.match(parsed.path, /habits\.md$/);

      // 6) 角色分居：--persona coach 写 personas/coach/habits.md，默认库不受影响
      const coach = run(['habit', 'add', '--persona', 'coach', '--dir', root, '教练：先问目标再给方案']);
      assert.equal(coach.status, 0, coach.stderr);
      assert.ok(existsSync(join(root, 'personas', 'coach', 'habits.md')));
      assert.equal(JSON.parse(run(['habit', 'list', '--dir', root, '--json']).stdout).count, 2);
      assert.equal(JSON.parse(run(['habit', 'list', '--persona', 'coach', '--dir', root, '--json']).stdout).count, 1);

      // 7) 非法角色 id：退 1 + 明说，不许偷偷落到 default
      const evil = run(['habit', 'add', '--persona', '../evil', '--dir', root, '越界']);
      assert.equal(evil.status, 1);
      assert.match(evil.stderr, /角色 id 不合法/);

      // 8) remove：--index 与 --match 两条路都能走通
      const rmIdx = run(['habit', 'remove', '--index', '2', '--dir', root]);
      assert.equal(rmIdx.status, 0, rmIdx.stderr);
      assert.match(rmIdx.stdout, /已删除 1 条习惯/);
      assert.match(rmIdx.stdout, /干活先给结论/);

      const rmMatch = run(['habit', 'remove', '--match', '一行说完', '--dir', root]);
      assert.equal(rmMatch.status, 0, rmMatch.stderr);
      assert.equal(JSON.parse(run(['habit', 'list', '--dir', root, '--json']).stdout).count, 0);

      // 9) 空库删除 / 越界 index：退非零 + 原因，不静默成功
      assert.equal(run(['habit', 'remove', '--index', '1', '--dir', root]).status, 1);
      const oob = run(['habit', 'remove', '--index', '99', '--dir', root]);
      assert.equal(oob.status, 1);
      assert.doesNotMatch(oob.stderr, /内部错误/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P9-6：Studio /api/habits 三个路由 + MCP 第 9 个工具 memorycore_habit 端到端', async () => {
    const root = makeTempRoot();
    const studio = createStudioServer({ root, host: '127.0.0.1', port: 0, watchDirs: [], autoSync: false });
    try {
      const info = await studio.start();
      const base = info.url;

      // 1) GET：空库（不 404、不 500）
      const empty = await fetch(`${base}/api/habits`).then((r) => r.json());
      assert.equal(empty.ok, true);
      assert.equal(empty.personaId, 'default');
      assert.equal(empty.count, 0);
      assert.equal(empty.maxItems, 20);
      assert.match(empty.path, /habits\.md$/);

      // 2) POST：加一条
      const post = (body) =>
        fetch(`${base}/api/habits`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const added = await post({ text: '跟主人日常聊天 → 一行说完', scope: 'chat' });
      assert.equal(added.status, 200);
      const addedBody = await added.json();
      assert.equal(addedBody.ok, true);
      assert.equal(addedBody.count, 1);
      assert.equal(addedBody.items[0].scope, 'chat');
      assert.equal(addedBody.maxItems, 20, '成功回执也要带上限，前端黄条靠它画分母');

      // 3) POST 重复：400 + duplicate 标记（前端据此提示而不是报"服务器错误"）
      const dupRes = await post({ text: '跟主人日常聊天 → 一行说完' });
      assert.equal(dupRes.status, 400);
      const dupBody = await dupRes.json();
      assert.equal(dupBody.ok, false);
      assert.equal(dupBody.duplicate, true);
      assert.match(dupBody.error, /已经在列表里/);

      // 4) POST 空 / 非法角色：400 + 明确原因
      const noText = await post({ text: '   ' });
      assert.equal(noText.status, 400);
      assert.match((await noText.json()).error, /text 必填/);
      const badPid = await post({ text: '越界', personaId: '../evil' });
      assert.equal(badPid.status, 400);
      assert.match((await badPid.json()).error, /角色 id 不合法/);

      // 5) 超限：400 + overLimit，文件不许被改
      for (let i = 2; i <= 20; i += 1) {
        const r = await post({ text: `习惯第${i}条` });
        assert.equal(r.status, 200, `第 ${i} 条应当写入成功`);
      }
      const over = await post({ text: '第21条' });
      assert.equal(over.status, 400);
      const overBody = await over.json();
      assert.equal(overBody.overLimit, true);
      assert.match(overBody.error, /习惯层已满/);
      assert.equal((await fetch(`${base}/api/habits`).then((r) => r.json())).count, 20);

      // 6) 角色隔离：?personaId=maomao 是另一份
      savePersona(root, { id: 'maomao', name: '猫猫', shareFacts: true, pinnedText: '我是猫猫' });
      const maoAdd = await post({ text: '带个喵', personaId: 'maomao' });
      assert.equal(maoAdd.status, 200);
      const maoList = await fetch(`${base}/api/habits?personaId=maomao`).then((r) => r.json());
      assert.equal(maoList.count, 1);
      assert.equal(maoList.items[0].text, '带个喵');
      assert.equal((await fetch(`${base}/api/habits`).then((r) => r.json())).count, 20);

      // 7) DELETE：按 index / 按 match / 越界 400
      const del = (body) =>
        fetch(`${base}/api/habits`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      const delIdx = await del({ index: 1 });
      assert.equal(delIdx.status, 200);
      const delIdxBody = await delIdx.json();
      assert.equal(delIdxBody.removed, 1);
      assert.equal(delIdxBody.count, 19);
      assert.doesNotMatch(JSON.stringify(delIdxBody.items), /一行说完/);

      const delMatch = await del({ match: '习惯第20条' });
      assert.equal(delMatch.status, 200);
      assert.equal((await delMatch.json()).removed, 1);

      const delOob = await del({ index: 999 });
      assert.equal(delOob.status, 400);
      assert.match((await delOob.json()).error, /超出范围/);

      // 8) 体检里能看见超限（人手改坏了也要在 Studio 上看得见，而不是等模型行为走样）
      const overLimitPath = habitsPathOf(root, 'maomao');
      writeFileSync(overLimitPath, `${HEADER}\n${Array.from({ length: 25 }, (_, i) => `- [all] 手改第${i + 1}条`).join('\n')}\n`, 'utf8');
      const health = await fetch(`${base}/api/health`).then((r) => r.json());
      const healthText = JSON.stringify(health);
      assert.match(healthText, /habits:maomao/, '体检里必须有 habits:<personaId> 这条');
      assert.match(healthText, /已超上限/, '超限必须落到 warn 上');

      // 9) MCP：第 9 个工具 memorycore_habit
      const child = spawn(process.execPath, [MEM_MCP, '--dir', root], { stdio: ['pipe', 'pipe', 'pipe'] });
      const pending = new Map();
      let buf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buf += chunk;
        for (;;) {
          const i = buf.indexOf('\n');
          if (i < 0) break;
          const line = buf.slice(0, i).trim();
          buf = buf.slice(i + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          const fn = pending.get(msg.id);
          if (fn) {
            pending.delete(msg.id);
            fn(msg);
          }
        }
      });
      let seq = 1;
      const rpc = (method, params) =>
        new Promise((res) => {
          const id = seq++;
          pending.set(id, res);
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'p9', version: '1' } });

        const listed = await rpc('tools/list', {});
        const names = listed.result.tools.map((t) => t.name);
        assert.ok(names.includes('memorycore_habit'), 'MCP 必须注册 memorycore_habit');
        assert.ok(names.length >= 9, `MCP 工具数应 ≥ 9（含 memorycore_habit），实际：${names.join(',')}`);
        // 原有 8 个工具签名一个都不许丢
        for (const keep of ['memorycore_recall', 'memorycore_raw_search', 'memorycore_remember', 'memorycore_persona_context', 'memorycore_personas', 'memorycore_session_flags', 'memorycore_explain', 'memorycore_ledger']) {
          assert.ok(names.includes(keep), `原有工具 ${keep} 不许消失`);
        }

        const mcpList = await rpc('tools/call', { name: 'memorycore_habit', arguments: { action: 'list', personaId: 'maomao' } });
        assert.ok(!mcpList.result.isError, mcpList.result.content?.[0]?.text);
        const mcpParsed = JSON.parse(mcpList.result.content[0].text);
        assert.equal(mcpParsed.count, 25);
        assert.equal(mcpParsed.overLimit, true, '超限要如实回给模型，且条数不许被截成 20');
        assert.match(mcpParsed.warn, /已超上限/);

        const mcpAdd = await rpc('tools/call', {
          name: 'memorycore_habit',
          arguments: { action: 'add', personaId: 'coach', scope: 'work', text: '教练：先问目标再给方案' },
        });
        assert.ok(!mcpAdd.result.isError, mcpAdd.result.content?.[0]?.text);
        assert.match(mcpAdd.result.content[0].text, /已加入习惯（coach 第 1 条）/);
        assert.match(mcpAdd.result.content[0].text, /1\/20 条/);

        const mcpRm = await rpc('tools/call', { name: 'memorycore_habit', arguments: { action: 'remove', personaId: 'coach', index: 1 } });
        assert.ok(!mcpRm.result.isError);
        assert.match(mcpRm.result.content[0].text, /已删除 1 条习惯/);

        // 非法 action / 非法角色 id：必须是 isError（不许返回"看起来成功"的文本）
        const badAction = await rpc('tools/call', { name: 'memorycore_habit', arguments: { action: 'purge' } });
        assert.equal(badAction.result.isError, true);
        assert.match(badAction.result.content[0].text, /action 必须是 list \/ add \/ remove 之一/);

        const badId = await rpc('tools/call', { name: 'memorycore_habit', arguments: { action: 'list', personaId: '../evil' } });
        assert.equal(badId.result.isError, true);
        assert.match(badId.result.content[0].text, /角色 id 不合法/);
      } finally {
        child.stdin.end();
        await new Promise((r) => child.once('close', r));
      }
    } finally {
      await studio.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});