// test/p4-contracts.test.mjs —— P4 端到端契约测试（总工落盘，红灯先行）
// 覆盖：
//   P4-1：多角色管理 src/personas.mjs（CRUD、default 兼容、4 套活人感预设与自定义 voiceHint）
//   P4-2：言行示范锚点按角色隔离 + 动态活人感块头（src/exemplars.mjs）
//   P4-3：记忆隔离双模式（shareFacts=true 共享客观事实但隔离性格/style；shareFacts=false 完全独立隔离）
//   P4-4：去个人化称呼（extract.js 默认不再硬编码「主人」，支持按角色 userTitle/assistantTitle 定制）
//   P4-5：MCP Server（memorycore_personas + personaId）与 CLI（mem persona）端到端闭环
//   P4-6：Studio 多角色 API（会话绑定 personaId、角色隔离注入、UI 去个人化检查）
//   P4-7：开源发布前隐私与模板守卫（.gitignore 覆盖 state/、memory.example/00-永久.md 存在、seed-exemplars 幂等去重）
//
// ⚠ 所有测试全部使用系统临时目录（mkdtempSync），绝不触碰真机 memory/。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { writeNode } from '../src/store.mjs';
import { appendExemplar, listExemplars, recallExemplars } from '../src/exemplars.mjs';
import { createStudioServer } from '../src/studio.mjs';
import { buildMemoryExtractionPrompt } from '../plugin/lib/extract.js';

const HERE = resolve(fileURLToPath(import.meta.url), '..');
const REPO = resolve(HERE, '..');
const MEM_CLI = join(REPO, 'bin', 'mem.mjs');
const MEM_MCP = join(REPO, 'bin', 'mem-mcp.mjs');
const SEED_TOOL = join(REPO, 'tools', 'seed-exemplars.mjs');

function makeTempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-p4-'));
  mkdirSync(join(dir, 'nodes'), { recursive: true });
  return dir;
}

describe('P4 契约：多角色人格分区 + 可定义活人感 + 开源去个人化', () => {
  it('P4-1：src/personas.mjs 支持多角色 CRUD、default 向后兼容与 4 套活人感预设', async () => {
    const mod = await import('../src/personas.mjs');
    const {
      DEFAULT_PERSONA_ID,
      VOICE_PRESETS,
      normalizePersonaId,
      listPersonas,
      readPersona,
      savePersona,
      deletePersona,
      readPersonaPinned,
      writePersonaPinned,
      resolveVoiceHint,
      personaTagOf,
    } = mod;

    assert.equal(DEFAULT_PERSONA_ID, 'default');
    assert.ok(Array.isArray(VOICE_PRESETS) || (VOICE_PRESETS && typeof VOICE_PRESETS === 'object'));
    const presetIds = Array.isArray(VOICE_PRESETS) ? VOICE_PRESETS.map((p) => p.id) : Object.keys(VOICE_PRESETS);
    for (const id of ['chat-short', 'deep-chat', 'direct-partner', 'immersive']) {
      assert.ok(presetIds.includes(id), `缺少活人感预设: ${id}`);
    }
    assert.equal(normalizePersonaId('Coder_Strict-01'), 'coder_strict-01');
    assert.equal(normalizePersonaId('../../../etc'), '');
    assert.equal(personaTagOf('coder'), 'persona:coder');

    const root = makeTempRoot();
    try {
      // 老库兼容：未建 personas/ 时，default 仍能读出并兼容根级 00-永久.md
      writeFileSync(join(root, '00-永久.md'), '# 永久档\n- 我是默认测试角色\n', 'utf8');
      const def = readPersona(root, 'default');
      assert.equal(def.id, 'default');
      assert.equal(def.shareFacts, true);
      assert.match(readPersonaPinned(root, 'default'), /默认测试角色/);

      // 新建两个独立角色
      const r1 = savePersona(root, {
        id: 'coder-strict',
        name: '直球代码搭子',
        userTitle: '开发者',
        assistantTitle: '搭子',
        shareFacts: true,
        voicePreset: 'direct-partner',
        antiAiRules: ['禁用客服套话', '结论先行'],
        pinnedText: '# 永久档\n- 我是直球代码搭子，先给结论，敢指出烂代码。\n',
      });
      assert.equal(r1.ok, true);

      const r2 = savePersona(root, {
        id: 'story-iso',
        name: '独立写作搭档',
        userTitle: '作者',
        assistantTitle: '笔友',
        shareFacts: false,
        voicePreset: 'immersive',
        rhythmHint: '保留细腻画面感与克制留白，禁止说教',
        pinnedText: '# 永久档\n- 我是独立写作搭档，只关注故事世界。\n',
      });
      assert.equal(r2.ok, true);

      const list = listPersonas(root);
      assert.ok(list.some((p) => p.id === 'default'));
      assert.ok(list.some((p) => p.id === 'coder-strict'));
      assert.ok(list.some((p) => p.id === 'story-iso'));

      // 永久档互相完全隔离
      assert.match(readPersonaPinned(root, 'coder-strict'), /直球代码搭子/);
      assert.doesNotMatch(readPersonaPinned(root, 'coder-strict'), /默认测试角色/);
      assert.match(readPersonaPinned(root, 'story-iso'), /独立写作搭档/);

      // 活人感块头提示按角色动态生成
      const hint1 = resolveVoiceHint(readPersona(root, 'coder-strict'));
      const hint2 = resolveVoiceHint(readPersona(root, 'story-iso'));
      assert.ok(hint1.length > 0);
      assert.match(hint2, /保留细腻画面感/);
      assert.notEqual(hint1, hint2);

      // 更新 default 永久档同步落盘
      writePersonaPinned(root, 'default', '# 永久档\n- 更新后的默认角色\n');
      assert.match(readPersonaPinned(root, 'default'), /更新后的默认角色/);

      // 不允许删除 default；允许删除自定义角色
      assert.equal(deletePersona(root, 'default').ok, false);
      assert.equal(deletePersona(root, 'story-iso').ok, true);
      assert.equal(readPersona(root, 'story-iso'), null);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P4-2：src/exemplars.mjs 按 personaId 彻底隔离示范锚点，并支持自定义活人感 rhythmHint', () => {
    const root = makeTempRoot();
    try {
      // default 角色写 1 条，coder 角色写 1 条
      const a1 = appendExemplar(root, { scene: '打招呼', user: '早呀', reply: '早，今天睡得好吗', tags: ['daily'] });
      const a2 = appendExemplar(
        root,
        { scene: '代码评审', user: '帮我看看这段函数', reply: '先说结论：第三行有空指针风险，先把判空补上。', tags: ['code'] },
        { personaId: 'coder' },
      );
      assert.equal(a1.ok, true);
      assert.equal(a2.ok, true);

      assert.equal(listExemplars(root).length, 1);
      assert.equal(listExemplars(root, { personaId: 'coder' }).length, 1);

      const recDef = recallExemplars(root, '早呀', { fallbackRecent: true });
      const recCoder = recallExemplars(root, '帮我看看这段函数', {
        personaId: 'coder',
        rhythmHint: '结论先行，直给代码问题，绝不客套',
        fallbackRecent: true,
      });

      assert.match(recDef.block, /今天睡得好吗/);
      assert.doesNotMatch(recDef.block, /空指针风险/);
      assert.match(recCoder.block, /空指针风险/);
      assert.doesNotMatch(recCoder.block, /今天睡得好吗/);
      assert.match(recCoder.block, /结论先行，直给代码问题/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P4-3：记忆隔离双模式——shareFacts=true 共享客观事实但隔离性格，shareFacts=false 完全独立', async () => {
    const { savePersona } = await import('../src/personas.mjs');
    const { assembleContext } = await import('../src/studio.mjs');
    const root = makeTempRoot();
    try {
      savePersona(root, {
        id: 'warm',
        name: '陪伴伙伴',
        shareFacts: true,
        voicePreset: 'chat-short',
        pinnedText: '# 永久档\n- 我是温柔陪伴伙伴。\n',
      });
      savePersona(root, {
        id: 'strict',
        name: '严格教练',
        shareFacts: true,
        voicePreset: 'direct-partner',
        pinnedText: '# 永久档\n- 我是严格教练。\n',
      });
      savePersona(root, {
        id: 'isolated',
        name: '独立跑团角色',
        shareFacts: false,
        voicePreset: 'immersive',
        pinnedText: '# 永久档\n- 我是奇幻世界向导。\n',
      });

      // 客观事实（全局共享）
      writeNode(root, { text: '用户的常用开发机系统是 Windows 11 且偏好喝冰美式咖啡', kind: 'life', tags: ['咖啡', '习惯'] });
      // 专属风格记忆（分别挂不同 persona 标签）
      writeNode(root, { text: '陪伴伙伴聊冰美式咖啡时会轻声叮嘱别空腹喝', kind: 'style', tags: ['咖啡', 'persona:warm'] });
      writeNode(root, { text: '严格教练聊冰美式咖啡时会直接催促喝完赶紧写代码', kind: 'style', tags: ['咖啡', 'persona:strict'] });
      // 独立角色自己的专属记忆
      writeNode(root, { text: '奇幻向导记得旅馆老板只卖黑麦酒不卖冰美式咖啡', kind: 'life', tags: ['咖啡', 'persona:isolated'] });

      // strict（shareFacts=true）：能读到全局客观事实 + strict 自己的 style，绝不串进 warm 和 isolated
      const ctxStrict = assembleContext(root, '我今天想喝杯冰美式咖啡', { personaId: 'strict', turnMode: 'chat' });
      assert.match(ctxStrict.text, /严格教练/);
      assert.match(ctxStrict.text, /偏好喝冰美式咖啡/);
      assert.match(ctxStrict.text, /催促喝完赶紧写代码/);
      assert.doesNotMatch(ctxStrict.text, /轻声叮嘱别空腹喝/);
      assert.doesNotMatch(ctxStrict.text, /黑麦酒/);

      // isolated（shareFacts=false）：只看 persona:isolated 自己的记忆，完全不读全局事实和其他角色
      const ctxIso = assembleContext(root, '来杯冰美式咖啡吧', { personaId: 'isolated', turnMode: 'chat' });
      assert.match(ctxIso.text, /奇幻世界向导/);
      assert.match(ctxIso.text, /黑麦酒/);
      assert.doesNotMatch(ctxIso.text, /Windows 11/);
      assert.doesNotMatch(ctxIso.text, /催促喝完赶紧写代码/);

      // default：与 MCP 侧一致，能读到全局客观事实，但绝不串出其他角色的 persona:<other> 专属记忆
      const ctxDef = assembleContext(root, '我今天想喝杯冰美式咖啡', { personaId: 'default', turnMode: 'chat' });
      assert.match(ctxDef.text, /偏好喝冰美式咖啡/);
      assert.doesNotMatch(ctxDef.text, /轻声叮嘱别空腹喝/);
      assert.doesNotMatch(ctxDef.text, /催促喝完赶紧写代码/);
      assert.doesNotMatch(ctxDef.text, /黑麦酒/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P4-4：去个人化称呼——buildMemoryExtractionPrompt 默认使用中性「用户」，支持自定义称呼', () => {
    const defaultPrompt = buildMemoryExtractionPrompt([
      { speaker: '用户', text: '我每天早上八点喝黑咖啡' },
      { speaker: '助手', text: '记住了' },
    ]);
    assert.doesNotMatch(defaultPrompt, /主人/);
    assert.match(defaultPrompt, /用户/);

    const customPrompt = buildMemoryExtractionPrompt(
      [{ speaker: '船长', text: '明天七点启航' }],
      { userTitle: '船长', assistantTitle: '大副' },
    );
    assert.match(customPrompt, /船长/);
  });

  it('P4-5：MCP（memorycore_personas + personaId）与 CLI（mem persona）端到端闭环', async () => {
    const root = makeTempRoot();
    try {
      // 1) CLI mem persona presets / create / list / get
      const rPresets = spawnSync(process.execPath, [MEM_CLI, 'persona', 'presets', '--json'], { encoding: 'utf8' });
      assert.equal(rPresets.status, 0, rPresets.stderr);
      const presets = JSON.parse(rPresets.stdout);
      assert.ok(presets.length >= 4);

      const rCreate = spawnSync(
        process.execPath,
        [MEM_CLI, 'persona', 'create', 'coach', '--name', '健身教练', '--preset', 'direct-partner', '--dir', root],
        { encoding: 'utf8' },
      );
      assert.equal(rCreate.status, 0, rCreate.stderr);

      const rList = spawnSync(process.execPath, [MEM_CLI, 'persona', 'list', '--json', '--dir', root], { encoding: 'utf8' });
      assert.equal(rList.status, 0, rList.stderr);
      assert.ok(JSON.parse(rList.stdout).some((p) => p.id === 'coach'));

      // 2) MCP stdio 端到端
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
          if (fn) { pending.delete(msg.id); fn(msg); }
        }
      });
      let seq = 1;
      const rpc = (method, params) => new Promise((res) => {
        const id = seq++;
        pending.set(id, res);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

      await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'p4', version: '1' } });
      const listed = await rpc('tools/list', {});
      assert.ok(listed.result.tools.some((t) => t.name === 'memorycore_personas'));

      const saveP = await rpc('tools/call', {
        name: 'memorycore_personas',
        arguments: {
          action: 'save',
          id: 'mentor',
          name: '架构导师',
          shareFacts: false,
          voicePreset: 'direct-partner',
          pinnedText: '# 永久档\n- 我是架构导师，直指根因。\n',
        },
      });
      assert.ok(!saveP.result.isError);

      // 给 mentor 记一条独立记忆
      const remM = await rpc('tools/call', {
        name: 'memorycore_remember',
        arguments: { text: '架构导师约定了微服务端口从 7100 起分配', kind: 'work', personaId: 'mentor' },
      });
      assert.ok(!remM.result.isError);

      // 用 mentor 查 persona_context 能看到架构导师与 7100；用 default 看不到 7100（mentor 为独立隔离）
      const ctxMentor = await rpc('tools/call', {
        name: 'memorycore_persona_context',
        arguments: { query: '微服务端口从哪起分配', personaId: 'mentor' },
      });
      assert.match(ctxMentor.result.content[0].text, /架构导师/);
      assert.match(ctxMentor.result.content[0].text, /7100/);

      const ctxDef = await rpc('tools/call', {
        name: 'memorycore_persona_context',
        arguments: { query: '微服务端口从哪起分配', personaId: 'default' },
      });
      assert.doesNotMatch(ctxDef.result.content[0].text, /7100/);

      child.stdin.end();
      await new Promise((r) => child.once('close', r));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P4-6：Studio 多角色 API（角色 CRUD + 会话绑定 personaId + UI 去个人化）', async () => {
    const root = makeTempRoot();
    const sent = [];
    const mockFetch = async (_u, init) => {
      const b = JSON.parse(init.body);
      sent.push(b);
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ model: b.model, choices: [{ message: { role: 'assistant', content: '收到！' } }] });
        },
      };
    };
    const studio = createStudioServer({ root, host: '127.0.0.1', port: 0, fetchFn: mockFetch, watchDirs: [], autoSync: false });
    try {
      const info = await studio.start();

      // 检查前端页面去个人化（不含私人称呼/项目硬编码）
      const html = await fetch(`${info.url}/`).then((r) => r.text());
      assert.doesNotMatch(html, /本鱼回法|脱离 qq-bridge|主人决定/);

      // 创建角色 + 配置模型 + 新建绑定该角色的会话
      const pCreate = await fetch(`${info.url}/api/personas`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 'chill-buddy',
          name: '松弛损友',
          userTitle: '老铁',
          assistantTitle: '阿松',
          shareFacts: true,
          voicePreset: 'deep-chat',
          pinnedText: '# 永久档\n- 我是松弛损友阿松，说话随性自然。\n',
        }),
      }).then((r) => r.json());
      assert.equal(pCreate.ok, true);

      await fetch(`${info.url}/api/providers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'mock-p4', name: 'Mock', baseUrl: 'http://mock.local/v1', model: 'm1', apiKey: 'k' }),
      });

      const sess = await fetch(`${info.url}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: '跟阿松聊天', providerId: 'mock-p4', personaId: 'chill-buddy' }),
      }).then((r) => r.json());
      assert.equal(sess.ok, true);
      assert.equal(sess.session.personaId, 'chill-buddy');

      await fetch(`${info.url}/api/sessions/${sess.session.id}/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '今天有点累呀' }),
      });
      const sys = sent[0].messages.find((m) => m.role === 'system')?.content || '';
      assert.match(sys, /松弛损友阿松/);
    } finally {
      await studio.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('P4-7：开源发布前隐私与模板守卫（.gitignore、空模板 00-永久.md、seed-exemplars 幂等且去个人化）', () => {
    // 1) .gitignore 必须拦住 state/（兼容 LF 与 CRLF）
    const gi = readFileSync(join(REPO, '.gitignore'), 'utf8');
    assert.match(gi, /^state\/\r?$/m, '.gitignore 必须忽略 state/ 目录防止隐私对账日志泄露');

    // 2) memory.example/00-永久.md 模板存在且不含私人信息
    const tplPath = join(REPO, 'memory.example', '00-永久.md');
    assert.equal(existsSync(tplPath), true, '缺少 memory.example/00-永久.md 新人模板');
    const tpl = readFileSync(tplPath, 'utf8');
    assert.doesNotMatch(tpl, /owner_private_id|my_secret_persona|C:\\Users\\/i);

    // 3) seed-exemplars.mjs 去个人化且重复 --apply 幂等不产生重复行
    const root = makeTempRoot();
    try {
      const r1 = spawnSync(process.execPath, [SEED_TOOL, '--apply', '--dir', root], { encoding: 'utf8' });
      assert.equal(r1.status, 0, r1.stderr);
      const firstCount = listExemplars(root).length;
      assert.ok(firstCount >= 6);
      const allText = listExemplars(root).map((x) => `${x.scene} ${x.user} ${x.reply}`).join('\n');
      assert.doesNotMatch(allText, /owner_private_id|my_secret_persona|C:\\Users\\/i);

      // 第二次 --apply 必须幂等（条数不翻倍）
      const r2 = spawnSync(process.execPath, [SEED_TOOL, '--apply', '--dir', root], { encoding: 'utf8' });
      assert.equal(r2.status, 0, r2.stderr);
      assert.equal(listExemplars(root).length, firstCount, 'seed-exemplars 重复 --apply 必须幂等去重');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
