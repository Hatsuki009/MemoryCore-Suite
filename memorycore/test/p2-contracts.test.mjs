// P2 端到端契约验收测试（P2-1：运维词不串进闲聊态 + 言行示范自带节奏约束）
//
// 依据：P2-1 施工单
//   · 盲评实测发现历史上有 3 处旧节点被错标成 `kind: 'style'`，正文其实是运维词
//     （`QQ 桥接` / `DSH 窗口` / `子代理`），P1-1 只按 kind 过滤，于是 chat 态仍然漏出；
//   · `v1_pro_mem_only` 的 10/16 扣分全在 `density`（话多啰嗦），所以要靠言行示范本身纠偏。
//
// 纪律（与 p0/p1 契约测试同一套）：
//   · 全程只在系统临时目录（mkdtempSync）里造 fixture，绝不触碰真实 memory/
//   · 走真实模块入口、插件入口与 MCP 子进程，不做"只测纯函数"的自欺验收
//
// ── 为什么 MCP 走 spawn 子进程，而不是 import bin/mem-mcp.mjs 里的函数 ──
//
//   1. `bin/mem-mcp.mjs` 是**stdio 服务器**：模块顶层就读 `process.argv` 定 ROOT、
//      建 readline 接口挂 stdin。直接 import 它等于在这个测试进程里起半台服务器，
//      stdin 被抢走、ROOT 被写死成测试进程的 argv —— 那不是"调一个函数"，
//      是"在别人的进程里开服务"，副作用比它带来的收益大得多。
//   2. 更关键的是**验收口径**：P2-1 要求在 chat 态下"MCP 也不召回它"。
//      真正要证明的是"通过 JSON-RPC 问它，它不给" —— 这正好等于宿主/桥接的真实调用路径
//      （含 tools/call 的参数解析、mode 的 auto 分流、renderBlock 的拼装）。
//      import 内部函数只能证明"过滤逻辑存在"，证明不了"服务器对外不再吐这段正文"。
//   3. 可靠性已有先例：P1-5 就是用 spawnSync + 一次写满多行 JSON-RPC 的方式验的，
//      实测稳定（无长连接、无并发写）。所以这里照抄同一条路子，不另发明。

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

import { __test as pluginTest } from '../plugin/lib/index.js';

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(ROOT_DIR, 'bin', 'mem.mjs');
const MCP_BIN = join(ROOT_DIR, 'bin', 'mem-mcp.mjs');

/** 模块用 file:// URL 导入（Windows 上直接 import 'Z:/…' 会报 ERR_UNSUPPORTED_ESM_URL_SCHEME）。 */
const toUrl = (p) => pathToFileURL(p).href;

const runNode = (script, args = [], opts = {}) => {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', ...opts });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** 造一个空库（走真实 `mem init`），返回库根；结束时自动删。 */
const makeTmpLib = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-p2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = runNode(BIN, ['init', '--dir', dir]);
  assert.equal(r.code, 0, `init 失败：${r.stderr}`);
  return dir;
};

const fakeSession = (sid, userText) => ({
  id: sid,
  messages: [{ role: 'user', content: userText }],
});

// ────────────────────────── P2-1a：运维词不串台 ──────────────────────────

test('P2-1a [运维词不串台] 错标成 style 的运维正文：chat 态插件与 MCP 都不召回，work 态照旧召回', async (t) => {
  const dir = makeTmpLib(t);

  // 一条**历史错标**的条目：kind 写着 style，正文却是运维内部术语。
  // 另放一条干净的 style，用来证明 chat 态不是"整块被关掉"，而是精确筛掉了这一条。
  const OPS_TEXT = '累了就先歇着吧，QQ 桥接和 DSH 窗口那边的事我自己处理，子代理会接走';
  const CLEAN_TEXT = '被夸的时候就直说高兴，别推辞也别自贬';
  writeFileSync(
    join(dir, 'nodes', 'nodes.jsonl'),
    [
      {
        v: 1, id: 'n50001', kind: 'style', weight: 0.9, dead: false, supersededBy: null,
        text: OPS_TEXT, tags: ['歇着', 'QQ', '桥接'], source: 'test:p2-mislabel', created: '2026-12-02T10:00:00+08:00',
      },
      {
        v: 1, id: 'n50002', kind: 'style', weight: 0.8, dead: false, supersededBy: null,
        text: CLEAN_TEXT, tags: ['被夸'], source: 'test:p2-clean', created: '2026-12-02T10:01:00+08:00',
      },
    ].map((x) => JSON.stringify(x)).join('\n') + '\n',
    'utf8',
  );

  const modeMod = await import(toUrl(join(ROOT_DIR, 'src', 'mode.mjs')));
  assert.equal(typeof modeMod.isOpsText, 'function', 'src/mode.mjs 必须导出 isOpsText');

  // ① 判据本身的边界：非字符串一律 false，且**绝不做隐式 String() 转换**。
  //    `String(['子代理'])` 会命中 → 若做了隐式转换，"传了个数组"就会被当成"正文含运维词"。
  assert.equal(modeMod.isOpsText(OPS_TEXT), true, '正文含QQ桥接/子代理应判为运维词');
  assert.equal(modeMod.isOpsText(CLEAN_TEXT), false, '干净的人格示范正文不应被判成运维词');
  assert.equal(modeMod.isOpsText(null), false, 'null 必须返回 false（绝不抛）');
  assert.equal(modeMod.isOpsText(undefined), false, 'undefined 必须返回 false');
  assert.equal(modeMod.isOpsText(12345), false, '数字必须返回 false');
  assert.equal(modeMod.isOpsText(['子代理']), false, '数组必须返回 false（不许隐式 toString 后误判）');
  assert.equal(modeMod.isOpsText({ text: '子代理' }), false, '对象必须返回 false');
  // 盘符路径与项目内部文件名的边界（正则原样使用）
  assert.equal(modeMod.isOpsText('归档在 D:\\Workspace\\demo 下面'), true, '盘符路径应判为运维词');
  assert.equal(modeMod.isOpsText('跑一下 selftest.mjs'), true, 'selftest.mjs 应判为运维词');
  assert.equal(modeMod.isOpsText('顺带跑一下 npm test'), false, '通用工程词不在这一层（那是 P1-1 的 kind 过滤管的）');

  const CHAT_Q = '累了就先歇着吧，你说是不是';
  const WORK_Q = '帮我查一下 QQ 桥接和子代理的分工配置';
  assert.equal(modeMod.detectTurnMode(CHAT_Q).mode, 'chat', '前置：闲聊查询必须判成 chat');
  assert.equal(modeMod.detectTurnMode(WORK_Q).mode, 'work', '前置：干活查询必须判成 work');

  // ② 关键前置：**chat 查询本来就召得到这条**。
  //    不做这一步断言，下面的"chat 态没召回"就可能只是"检索本来就空"，整条测试变成空转。
  const { loadLibrary } = await import(toUrl(join(ROOT_DIR, 'src', 'store.mjs')));
  const { retrieve } = await import(toUrl(join(ROOT_DIR, 'src', 'retrieve.mjs')));
  const { mergeConfig } = await import(toUrl(join(ROOT_DIR, 'src', 'config.mjs')));
  const lib = loadLibrary(dir);
  const raw = retrieve(lib.items, CHAT_Q, mergeConfig({}), {});
  assert.ok(
    raw.items.some((it) => it.id === 'n50001'),
    `前置不成立：chat 查询的原始检索结果里就该有 n50001（否则下面的断言证明不了过滤生效）：${raw.items.map((i) => i.id).join(',')}`,
  );

  // ③ 插件 chat 态：不召回这条运维条目，【想起】整块为空（库里只有 style，但两条都不该给）
  const chatRes = pluginTest.buildInjection(dir, CHAT_Q, { session: fakeSession('p2-chat', CHAT_Q) });
  assert.equal(chatRes.turnMode, 'chat', 'buildInjection 应标明 turnMode="chat"');
  assert.ok(
    !chatRes.picked.some((it) => it.id === 'n50001'),
    `chat 态泄露了错标成 style 的运维条目：${JSON.stringify(chatRes.picked.map((i) => [i.id, i.kind, i.text]))}`,
  );
  assert.equal(chatRes.memBlock, '', 'chat 态【想起】应为空（两条都不该给：一条被运维词筛掉，一条没命中）');
  assert.doesNotMatch(chatRes.text, /子代理|QQ 桥接|DSH 窗口/, `chat 态注入文本里出现了运维术语：${chatRes.text}`);

  // ④ 插件 work 态：同一条**照旧召回**（证明它是精确筛，不是误杀）
  const workRes = pluginTest.buildInjection(dir, WORK_Q, { session: fakeSession('p2-work', WORK_Q) });
  assert.equal(workRes.turnMode, 'work', 'buildInjection 应标明 turnMode="work"');
  assert.ok(
    workRes.picked.some((it) => it.id === 'n50001'),
    `work 态被误杀了错标条目（应按原样召回）：${JSON.stringify(workRes.picked.map((i) => i.id))}`,
  );
  assert.match(workRes.text, /子代理/, 'work 态的注入文本应原样包含运维正文');

  // ⑤ MCP 侧同一口径：走真实 stdio JSON-RPC
  //    chat 那条**不传 mode**，让服务器自己走 detectTurnMode 的 auto 分流（这才是宿主的真实调用路径）；
  //    work 那条显式传 mode:'work'（此处要验的是过滤方向，不是分流准确度）。
  const reqs = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'p2-host', version: '0.1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memorycore_recall', arguments: { query: CHAT_Q } } },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'memorycore_recall', arguments: { query: WORK_Q, mode: 'work' } } },
  ];
  const mcp = runNode(MCP_BIN, ['--dir', dir], {
    input: reqs.map((x) => JSON.stringify(x)).join('\n') + '\n',
    timeout: 20000,
  });
  assert.equal(mcp.code, 0, `mem-mcp 退出异常：${mcp.stderr}`);
  const resps = mcp.stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const byId = new Map(resps.map((x) => [x.id, x]));

  const chatText = byId.get(2)?.result?.content?.[0]?.text ?? '';
  assert.doesNotMatch(
    chatText,
    /子代理|QQ 桥接|DSH 窗口/,
    `MCP chat 态泄露了运维正文：${chatText}`,
  );
  const workText = byId.get(3)?.result?.content?.[0]?.text ?? '';
  assert.match(workText, /子代理/, `MCP work 态应照旧召回运维正文：${workText}`);
});

// ────────────────────────── P2-1b：言行示范的节奏约束 ──────────────────────────

test('P2-1b [节奏约束] 【说话的样子】块头紧跟一行短句提示，且整块码点数 ≤ maxChars', async (t) => {
  const exMod = await import(toUrl(join(ROOT_DIR, 'src', 'exemplars.mjs')));
  assert.equal(typeof exMod.recallExemplars, 'function', '必须导出 recallExemplars');

  const dir = mkdtempSync(join(tmpdir(), 'memorycore-p2-ex-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const w1 = exMod.appendExemplar(dir, {
    scene: '被夸',
    user: '你今天怎么这么乖啊',
    reply: '那可不，刚听见这句尾巴都要翘起来了',
    tags: ['被夸', '日常'],
  });
  const w2 = exMod.appendExemplar(dir, {
    scene: '说累',
    user: '今天累死了什么都不想干',
    reply: '那就先什么都别干，歇一会儿吧，我在这儿',
    tags: ['说累', '陪伴'],
  });
  assert.equal(w1.ok, true, `写锚点失败：${w1.error}`);
  assert.equal(w2.ok, true, `写锚点失败：${w2.error}`);

  // ① 结构：块头 + **紧跟的一行节奏提示** + 示范行。用整段匹配钉住顺序与文案，
  //    因为"提示跑到示范后面"或"漏了换行"都会让模型把提示读成附注而不是前提。
  const rec = exMod.recallExemplars(dir, '你今天怎么这么乖呀', { topK: 3 });
  assert.match(
    rec.block,
    /^【说话的样子】\n（日常短句像打字，一两句够就停，不写长段解释、不背规条）\n- 场景：/,
    `块头后必须紧跟那一行节奏提示：${JSON.stringify(rec.block)}`,
  );
  assert.match(rec.block, /尾巴都要翘起来了/, '原有示范行必须照旧在块里');

  // ② 每条形如 `- 场景：<scene>｜对方：<user>｜回：<reply>`（格式不许被这次改动带偏）
  const demoLines = rec.block.split('\n').filter((l) => l.startsWith('- '));
  assert.ok(demoLines.length >= 1, `应至少有一条示范行：${JSON.stringify(rec.block)}`);
  for (const line of demoLines) {
    assert.match(line, /^- 场景：.+｜对方：.+｜回：.+$/, `示范行格式变了：${line}`);
  }

  // ③ 预算：默认 450 与几档更紧的额度下，**整块码点数（含块头与提示行）都不许超**
  //    算法在 recallExemplars 里：out 从 HEAD+RHYTHM 起算，逐行累加判额度，末尾 clip 兜底 ——
  //    提示行与示范行共用同一份额度，所以这里量的是整块，不是"示范行之和"。
  for (const maxChars of [450, 200, 120, 60]) {
    const r = exMod.recallExemplars(dir, '你今天怎么这么乖呀', { topK: 3, maxChars });
    const cp = [...r.block].length;
    assert.ok(cp <= maxChars, `maxChars=${maxChars} 时整块 ${cp} 码点，超预算了：${JSON.stringify(r.block)}`);
    assert.match(r.block, /^【说话的样子】\n（日常短句像打字/, `maxChars=${maxChars} 时刻掉了块头或节奏提示：${JSON.stringify(r.block)}`);
    // 裁切按码点做 —— 不许留下孤立 UTF-16 代理项（与 P1-6 同一口径）
    assert.equal(/[\uD800-\uDFFF]/u.test(r.block), false, `maxChars=${maxChars} 时裁字切裂了 emoji`);
  }

  // ④ 额度紧到装不下任何完整示范时，块**不是空的**：块头与提示仍在最前面，
  //    正好被裁到额度上限（这条才能证明"提示行确实占用了预算"，而不是被算在额度外）。
  const tight = exMod.recallExemplars(dir, '你今天怎么这么乖呀', { topK: 3, maxChars: 60 });
  assert.equal([...tight.block].length, 60, `紧额度下应裁到恰好 60 码点：${JSON.stringify(tight.block)}`);
  assert.doesNotMatch(tight.block, /\n- 场景：.+｜对方：.+｜回：.+$/, '紧额度下不该再塞进完整示范行');

  // ⑤ 真实库的落点：插件 chat 态注入里能看到这条提示（不是只在纯函数里成立）
  const chatRes = pluginTest.buildInjection(dir, '今天累得要死，什么都不想干。', {
    session: fakeSession('p2-ex-chat', '今天累得要死，什么都不想干。'),
  });
  assert.match(chatRes.exemplarBlock, /日常短句像打字，一两句够就停/, `插件 chat 态应带上节奏提示：${chatRes.exemplarBlock}`);
  assert.ok([...chatRes.exemplarBlock].length <= 450, '插件侧同样受 maxChars=450 约束');
  assert.equal(readFileSync(join(dir, 'persona', 'exemplars.jsonl'), 'utf8').trim().split('\n').length, 2, '示范库应仍是 2 条（write 不该被这次改动影响）');
});
