// test/p13-skill-cortex.test.mjs —— P13 单大脑 × 可热插拔专业记忆皮层与专长模型路由契约测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createMemoryProxy } from '../src/proxy.mjs';
import { addSkillKnowledge, deleteSkillPack, listSkillPacks, recallSkillCortex, saveSkillPack } from '../src/skill-cortex.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';
import { assembleContextAsync } from '../src/studio.mjs';

test('P13-1: 个人记忆与专业记忆物理分离（chat 态 0 挂载，work 态自动按需挂载 + 跨界多挂）', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p13-'));
  try {
    // 1. 个人主脑记忆（日常连续性）
    writeNode(root, { text: '用户平时偏好短句直球沟通，晚上 11 点后尽量不安排重体力活', kind: 'style', tags: ['偏好'] }, { force: true });

    // 2. 创建两个独立专业技能皮层：coding & paper
    const sCode = saveSkillPack(root, {
      id: 'coding',
      name: '编程与架构',
      keywords: ['重构', '代码', '报错', '单元测试'],
      preferredModel: 'chat-pro',
      rulesText: '所有文件写入必须原子 rename，禁止在源码硬编码本机路径。',
    });
    assert.equal(sCode.ok, true);
    const k1 = addSkillKnowledge(root, 'coding', {
      text: 'Node.js ESM 模块导出必须被生产代码消费，否则 check-wiring 会报错',
      tags: ['ESM', 'check-wiring'],
    });
    assert.equal(k1.ok, true);

    const sPaper = saveSkillPack(root, {
      id: 'paper',
      name: '论文与实验',
      keywords: ['消融', '论文', '引用', '基线'],
      preferredModel: 'claude-sonnet',
      rulesText: '所有实验数字必须附数据集名称与 Top-K 口径，严禁编造基线。',
    });
    assert.equal(sPaper.ok, true);
    addSkillKnowledge(root, 'paper', {
      text: 'LoCoMo 评测需同时报告 AnyHit Recall@5 与 All-Evidence Recall@5',
      tags: ['LoCoMo', '消融'],
    });

    // 3. 物理隔离校验：个人主脑库里绝不包含专业库写入的条目
    const personalLib = loadLibrary(root);
    assert.equal(personalLib.items.some((x) => x.text.includes('check-wiring')), false, '专业知识不得污染个人主脑库');

    // 4. 日常 chat 态：0 专业皮层挂载（0 Token 干扰）
    const ctxChat = await assembleContextAsync(root, '今天好累呀，不想干活了', { sessionId: 's-chat' });
    assert.equal(ctxChat.turnMode, 'chat');
    assert.equal(ctxChat.activeSkills.length, 0);
    assert.equal(ctxChat.blocks.skills, '');

    // 5. work 态：问编程重构 → 只自动激活 coding 皮层 + 给出专长模型 chat-pro，绝不加载 paper 干扰
    const ctxCode = await assembleContextAsync(root, '帮我重构一下 ESM 单元测试里的 check-wiring 报错', { sessionId: 's-work' });
    assert.equal(ctxCode.turnMode, 'work');
    assert.deepEqual(ctxCode.activeSkills.map((s) => s.id), ['coding']);
    assert.equal(ctxCode.skillModelRoute?.model, 'chat-pro');
    assert.ok(ctxCode.blocks.skills.includes('【专业皮层 · 编程与架构 (coding)】'));
    assert.ok(ctxCode.blocks.skills.includes('check-wiring'));
    assert.equal(ctxCode.blocks.skills.includes('LoCoMo'), false, '编程任务不应被论文专业库污染');

    // 6. 跨界需求（单大脑同时需要编程 + 论文实验）：一次挂载双皮层
    const cross = recallSkillCortex(root, '写一段代码跑 LoCoMo 消融基线', { skills: ['coding', 'paper'], turnMode: 'work' });
    assert.deepEqual(cross.activeSkills.map((s) => s.id), ['coding', 'paper']);
    assert.ok(cross.block.includes('编程与架构') && cross.block.includes('论文与实验'));

    // 7. 删除单个专业皮层不影响个人记忆库
    assert.equal(deleteSkillPack(root, 'paper').ok, true);
    assert.equal(listSkillPacks(root).length, 1);
    assert.equal(loadLibrary(root).items.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P13-2: 透明反代单大脑动态路由专长模型 + /skill 0 Token 热挂载卸载 + CLI 闭环', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p13-proxy-'));
  let receivedModel = '';
  let receivedSys = '';
  const mockUpstream = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    receivedModel = body.model;
    receivedSys = body.messages.find((m) => m.role === 'system')?.content || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'cmpl-1', choices: [{ message: { role: 'assistant', content: 'ok' } }] }));
  });

  let proxy = null;
  try {
    await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
    const upPort = mockUpstream.address().port;

    saveSkillPack(root, {
      id: 'coding',
      name: '编程皮层',
      keywords: ['代码', '脚本'],
      preferredModel: 'codex-expert',
      rulesText: '优先写纯函数与完整单测。',
    });

    proxy = createMemoryProxy({
      root,
      upstream: `http://127.0.0.1:${upPort}/v1`,
      host: '127.0.0.1',
      port: 0,
    });
    const started = await proxy.start();

    // 1. /skill coding 0 Token 热挂载（不打上游）
    const cmdRes = await fetch(`${started.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 's-brain' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '/skill coding' }] }),
    });
    const cmdJson = await cmdRes.json();
    assert.ok(cmdJson.choices[0].message.content.includes('编程皮层'));
    assert.equal(receivedModel, '', '/skill 指令不发上游');

    // 2. 真实发问：单大脑自动注入编程皮层并将上游 model 动态路由到 codex-expert
    const r1 = await fetch(`${started.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 's-brain' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '帮我写个脚本' }] }),
    });
    assert.equal(r1.status, 200);
    assert.equal(receivedModel, 'codex-expert', '反代应将本轮路由至专长模型 codex-expert');
    assert.equal(r1.headers.get('x-memorycore-skills'), 'coding');
    assert.equal(r1.headers.get('x-memorycore-skill-model'), 'codex-expert');
    assert.ok(receivedSys.includes('【专业皮层 · 编程皮层 (coding)】'));

    // 3. /skill off 卸载后恢复主脑默认模型 dsh
    await fetch(`${started.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 's-brain' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '/skill off' }] }),
    });
    const r2 = await fetch(`${started.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-memorycore-session': 's-brain' },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '晚安啦' }] }),
    });
    assert.equal(r2.status, 200);
    assert.equal(receivedModel, 'dsh', '卸载后应恢复主脑默认模型 dsh');
    assert.equal(r2.headers.get('x-memorycore-skills'), null);

    // 4. CLI `mem skill list --json` & 隐私红线
    const cliOut = execFileSync(process.execPath, ['bin/mem.mjs', 'skill', 'list', '--dir', root, '--json'], { encoding: 'utf8' });
    assert.equal(JSON.parse(cliOut).count, 1);
    const src = readFileSync('src/skill-cortex.mjs', 'utf8');
    assert.doesNotMatch(src, /(?<![A-Za-z])[A-Za-z]:\\|\/Users\/|\/home\/[a-z]/);
  } finally {
    if (proxy) await proxy.stop();
    await new Promise((r) => mockUpstream.close(() => r()));
    rmSync(root, { recursive: true, force: true });
  }
});

test('P13-3: 穿越助手共享主人个人记忆 + 角色绑定专属世界观（defaultSkills），零手动指令自动生效且互不串戏', async () => {
  const { savePersona } = await import('../src/personas.mjs');
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p13-worlds-'));
  try {
    // 主人个人记忆（所有 shareFacts=true 的穿越助手共享，因此都很了解主人）
    writeNode(root, { text: '主人喝咖啡只喝冰美式，绝不加糖', kind: 'life', tags: ['冰美式', '偏好'] }, { force: true });

    // 两套互相独立的「活世界书」
    saveSkillPack(root, {
      id: 'world-starship',
      name: '星际远航纪元',
      rulesText: '你来自 2380 年星际舰队，习惯用舰桥与跃迁术语思考。',
    });
    addSkillKnowledge(root, 'world-starship', { text: '曲速引擎过热时必须先切入静音巡航冷却三分钟', tags: ['曲速引擎'] });

    saveSkillPack(root, {
      id: 'world-xianxia',
      name: '青云修真界',
      rulesText: '你来自青云宗炼丹峰，言谈古雅但不晦涩。',
    });
    addSkillKnowledge(root, 'world-xianxia', { text: '炼制清心丹需以子时寒泉水引火', tags: ['清心丹'] });

    // 两位共享主人记忆、但绑定不同世界观的穿越助手
    savePersona(root, {
      id: 'captain',
      name: '星舰大副',
      shareFacts: true,
      defaultSkills: ['world-starship'],
      pinnedText: '我是穿越到你电脑里的星舰大副。',
    });
    savePersona(root, {
      id: 'alchemist',
      name: '青云小丹师',
      shareFacts: true,
      defaultSkills: ['world-xianxia'],
      pinnedText: '我是从青云宗穿越而来的小丹师。',
    });

    // 日常 chat 态聊「冰美式」：两位都记得主人喝冰美式，且各自自动带出自己的世界观、绝不串戏
    const c1 = await assembleContextAsync(root, '今天困死了，想来杯冰美式', { personaId: 'captain', turnMode: 'chat' });
    const c2 = await assembleContextAsync(root, '今天困死了，想来杯冰美式', { personaId: 'alchemist', turnMode: 'chat' });

    assert.ok(c1.text.includes('冰美式') && c2.text.includes('冰美式'), '两位穿越助手都应了解主人偏好');
    assert.ok(c1.blocks.skills.includes('星际远航纪元') && !c1.blocks.skills.includes('青云修真界'), '星舰大副只带星际世界观');
    assert.ok(c2.blocks.skills.includes('青云修真界') && !c2.blocks.skills.includes('星际远航纪元'), '青云小丹师只带修真世界观');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
