// test/persona-raw-distill.test.mjs —— 单角色原始记录通道（personas/<id>/raw/）+ 可配置蒸馏粒度（strict/narrative/verbatim）契约测试

import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DISTILL_MODES,
  buildMemoryExtractionPrompt,
  normalizeDistillMode,
  validateCandidates,
} from '../plugin/lib/extract.js';
import { deepRecall } from '../src/deep-recall.mjs';
import { readPersona, savePersona } from '../src/personas.mjs';
import { createMemoryProxy } from '../src/proxy.mjs';
import { appendRawTurn, rawBaseDirOf, rawFileOf, searchRaw } from '../src/raw.mjs';
import { loadLibrary, writeNode } from '../src/store.mjs';

function makeTmpRoot() {
  return mkdtempSync(join(tmpdir(), 'memorycore-persona-raw-distill-'));
}

test('rawBaseDirOf / rawFileOf：默认走 raw/，非默认角色走 personas/<id>/raw/，非法 id 防穿越', () => {
  const root = makeTmpRoot();
  try {
    assert.equal(rawBaseDirOf(root), join(root, 'raw'));
    assert.equal(rawBaseDirOf(root, 'default'), join(root, 'raw'));
    assert.equal(rawBaseDirOf(root, 'tobs-dafayu'), join(root, 'personas', 'tobs-dafayu', 'raw'));
    assert.equal(rawBaseDirOf(root, '../escape'), join(root, 'raw'));

    const p = rawFileOf(root, 'sess-1', '2026-12-06T12:00:00+08:00', { personaId: 'tobs-dafayu' });
    assert.equal(p, join(root, 'personas', 'tobs-dafayu', 'raw', '202612', 'sess-1.jsonl'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('appendRawTurn + searchRaw：单角色物理隔离与可选共享检索互不串台', () => {
  const root = makeTmpRoot();
  try {
    const rDef = appendRawTurn(root, {
      sessionId: 's1',
      role: 'user',
      text: '公共暗号是翡翠松林',
      ts: '2026-12-06T10:00:00+08:00',
    });
    const rA = appendRawTurn(root, {
      sessionId: 's1',
      role: 'user',
      text: '大肥鱼专属暗号是海盐柠檬苏打',
      ts: '2026-12-06T10:01:00+08:00',
      personaId: 'dafayu',
    });
    const rB = appendRawTurn(root, {
      sessionId: 's1',
      role: 'user',
      text: '猫猫总工专属暗号是黑曜石齿轮',
      ts: '2026-12-06T10:02:00+08:00',
      personaId: 'maomao',
    });

    assert.equal(rDef.ok, true);
    assert.equal(rA.ok, true);
    assert.equal(rB.ok, true);
    assert.ok(rA.path.includes(join('personas', 'dafayu', 'raw')));
    assert.ok(existsSync(rA.path));

    // 默认检索：绝不泄露 dafayu / maomao
    const sDef1 = searchRaw(root, '海盐柠檬苏打');
    assert.equal(sDef1.hits.length, 0);
    const sDef2 = searchRaw(root, '翡翠松林');
    assert.equal(sDef2.hits.length, 1);

    // dafayu 私有检索（默认不混公共）：只见自己，不见 default 和 maomao
    const sA1 = searchRaw(root, '海盐柠檬苏打', { personaId: 'dafayu' });
    assert.equal(sA1.hits.length, 1);
    assert.equal(sA1.hits[0].personaId, 'dafayu');
    assert.equal(searchRaw(root, '翡翠松林', { personaId: 'dafayu' }).hits.length, 0);
    assert.equal(searchRaw(root, '黑曜石齿轮', { personaId: 'dafayu' }).hits.length, 0);

    // 共享角色模式（includeShared: true）：能同时查到自己和 default，仍绝不泄露他人
    const sShared = searchRaw(root, '暗号', { personaId: 'maomao', includeShared: true });
    const texts = sShared.hits.map((h) => h.text).join('\n');
    assert.ok(texts.includes('黑曜石齿轮'));
    assert.ok(texts.includes('翡翠松林'));
    assert.ok(!texts.includes('海盐柠檬苏打'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('deepRecall：隔离角色二级回忆可安全捞回自己的 personas/<id>/raw/ 佐证且不碰公共 raw/', async () => {
  const root = makeTmpRoot();
  try {
    savePersona(root, { id: 'solo', name: '独立角色', shareFacts: false });
    writeNode(root, { text: 'solo 喜欢在雨夜听黑胶唱片', kind: 'life', tags: ['persona:solo', '黑胶'] });
    appendRawTurn(root, {
      sessionId: 's-solo',
      role: 'user',
      text: '上次说的黑胶唱片型号是 AudioTechnica LP120X',
      personaId: 'solo',
    });
    appendRawTurn(root, {
      sessionId: 's-pub',
      role: 'user',
      text: '公共库的黑胶唱片型号是 PublicSecret999',
    });

    const { items } = loadLibrary(root);
    const soloPool = items.filter((it) => (it.tags || []).includes('persona:solo'));
    const dr = await deepRecall(root, soloPool, '黑胶唱片型号', {}, {
      turnMode: 'work',
      deep: true,
      allowRaw: true,
      personaId: 'solo',
      includeSharedRaw: false,
    });

    assert.equal(dr.tier, 'deep');
    assert.ok(dr.rawEvidence.some((h) => h.text.includes('LP120X')));
    assert.ok(!dr.rawEvidence.some((h) => h.text.includes('PublicSecret999')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('distillMode 三档（strict / narrative / verbatim）：画像持久化 + Prompt 区分 + 质量闸行为', () => {
  const root = makeTmpRoot();
  try {
    assert.deepEqual([...DISTILL_MODES], ['strict', 'narrative', 'verbatim']);
    assert.equal(normalizeDistillMode('NARRATIVE'), 'narrative');
    assert.equal(normalizeDistillMode('unknown'), 'strict');

    const s1 = savePersona(root, { id: 'story', name: '剧情伙伴', distillMode: 'narrative' });
    assert.equal(s1.ok, true);
    assert.equal(readPersona(root, 'story').distillMode, 'narrative');

    // 非法值不覆盖已有合法值
    const s2 = savePersona(root, { id: 'story', distillMode: 'bogus-mode' });
    assert.equal(s2.ok, true);
    assert.equal(readPersona(root, 'story').distillMode, 'narrative');

    const msgs = [{ speaker: '小明', text: '昨晚下雨我们聊到凌晨两点，我觉得特别安心。' }];
    const pStrict = buildMemoryExtractionPrompt(msgs, { userTitle: '小明', assistantTitle: '小蓝', mode: 'strict' });
    const pNarr = buildMemoryExtractionPrompt(msgs, { userTitle: '小明', assistantTitle: '小蓝', mode: 'narrative' });
    const pVerb = buildMemoryExtractionPrompt(msgs, { userTitle: '小明', assistantTitle: '小蓝', mode: 'verbatim' });

    assert.ok(pStrict.includes('长期记忆抽取'));
    assert.ok(pNarr.includes('模式：narrative'));
    assert.ok(pVerb.includes('模式：verbatim'));

    // 质量闸差异验证
    const longNarr = '小明在2026-12-06雨夜回忆起去年冬天的约定；' + '那晚路灯很暗但两人都觉得心里特别踏实，'.repeat(16);
    assert.ok([...longNarr].length > 320 && [...longNarr].length < 480);

    const verbatimQuote = '他刚才说：「别把原话磨平，我要一字不差留着」；并且强调以后都这样记。';

    const rStrict = validateCandidates([{ text: longNarr, kind: 'life' }, { text: verbatimQuote, kind: 'style' }], { mode: 'strict' });
    assert.equal(rStrict.accepted.length, 0);
    assert.equal(rStrict.rejected.length, 2);

    const rNarr = validateCandidates([{ text: longNarr, kind: 'life' }, { text: verbatimQuote, kind: 'style' }], { mode: 'narrative' });
    assert.equal(rNarr.accepted.length, 1); // longNarr 通过，verbatimQuote 因 BANNED_PREFIX「他刚才」被拦

    const rVerb = validateCandidates([{ text: longNarr, kind: 'life' }, { text: verbatimQuote, kind: 'style' }], { mode: 'verbatim' });
    assert.equal(rVerb.accepted.length, 2); // 原话留痕模式全部放行
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('proxy 端到端：/p/<personaId>/v1 对话落入角色私有 raw/ 并按角色 distillMode 触发自动蒸馏', async () => {
  const root = makeTmpRoot();
  let proxy = null;
  try {
    savePersona(root, {
      id: 'rpbot',
      name: '原话角色',
      shareFacts: false,
      distillMode: 'verbatim',
      userTitle: '船长',
      assistantTitle: '大副',
    });

    const capturedPrompts = [];
    const fakeFetch = async (_url, init) => {
      const req = JSON.parse(String(init?.body || '{}'));
      const firstContent = String(req?.messages?.[0]?.content || '');
      if (firstContent.includes('原话留痕级记忆摘录')) {
        capturedPrompts.push(firstContent);
        const extracted = JSON.stringify([
          {
            text: '他刚才说：「星图航标是 Orion-7749，千万别改写」；大副当场复述确认。',
            kind: 'life',
            tags: ['Orion-7749', '2026-12-06'],
            why: '原话航标',
          },
        ]);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: extracted } }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ choices: [{ message: { content: '收到船长，Orion-7749 已牢记在航海日志里。' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    proxy = createMemoryProxy({
      root,
      upstream: 'http://127.0.0.1:19999/v1',
      port: 0,
      autoExtract: true,
      extractEveryTurns: 1,
      fetchFn: fakeFetch,
    });
    const { url } = await proxy.start();

    const res = await fetch(`${url}/p/rpbot/s/voyage-1/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'mock-model',
        messages: [{ role: 'user', content: '星图航标是 Orion-7749，千万别改写' }],
      }),
    });
    assert.equal(res.status, 200);
    await res.json();

    // 等后台自动蒸馏落盘（mock fetch 毫秒级完成）
    for (let i = 0; i < 30; i += 1) {
      if (capturedPrompts.length > 0 && loadLibrary(root).items.length > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    // ① 原文必须落在 personas/rpbot/raw/，公共 raw/ 搜不到
    assert.equal(searchRaw(root, 'Orion-7749').hits.length, 0);
    assert.ok(searchRaw(root, 'Orion-7749', { personaId: 'rpbot' }).hits.length >= 1);

    // ② 自动蒸馏走了 verbatim 模式，且原话含「他刚才」+ 分号仍顺利通过质量闸并带上 persona:rpbot
    assert.equal(capturedPrompts.length, 1);
    const lib = loadLibrary(root);
    assert.equal(lib.items.length, 1);
    assert.ok(lib.items[0].text.includes('Orion-7749'));
    assert.ok(lib.items[0].tags.includes('persona:rpbot'));
  } finally {
    if (proxy) await proxy.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

test('proxy 热切指令：兼容行首 QQ 时间戳 + 【管理员】前缀，同时绝不误吞正常聊天', async () => {
  const root = makeTmpRoot();
  let proxy = null;
  let upstreamHits = 0;
  try {
    savePersona(root, { id: 'maomao', name: '猫猫总工', shareFacts: true });
    const fakeFetch = async () => {
      upstreamHits += 1;
      return new Response(
        JSON.stringify({ choices: [{ message: { content: 'upstream-ok' } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };
    proxy = createMemoryProxy({
      root,
      upstream: 'http://127.0.0.1:19999/v1',
      port: 0,
      autoExtract: false,
      fetchFn: fakeFetch,
    });
    const { url } = await proxy.start();

    const post = (content) =>
      fetch(`${url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-memorycore-session': 'qq-main' },
        body: JSON.stringify({ model: 'mock', messages: [{ role: 'user', content }] }),
      }).then((r) => r.json());

    // 1. 行首时间戳 + 【管理员】 + 尾部【想起】块 → 0 Token 命中 /persona maomao
    const r1 = await post(
      '【当前时间】2026/12/6 20:25:00\n\n[12-06 20:25] 【管理员】/persona maomao\n\n【想起】\n· 某条旧记忆',
    );
    assert.ok(r1.choices[0].message.content.includes('已切换本会话(qq-main)角色 → maomao'));
    assert.equal(upstreamHits, 0);

    // 2. 带年份和秒的时间戳 + 【管理员】 → 0 Token 命中 /skill list
    const r2 = await post('[2026-12-06 20:25:01] 【管理员】/skill list');
    assert.ok(r2.choices[0].message.content.includes('当前会话专业皮层'));
    assert.equal(upstreamHits, 0);

    // 3. 纯时间戳前缀无【管理员】 → 0 Token 命中 /persona list
    const r3 = await post('[12-06 20:26] /persona list');
    assert.ok(r3.choices[0].message.content.includes('生效角色：maomao'));
    assert.equal(upstreamHits, 0);

    // 4. 正常聊天提及 /persona 绝不误吞，必须透传上游
    const r4 = await post('[12-06 20:26] 【管理员】我刚才测试了 /persona maomao 指令');
    assert.equal(r4.choices[0].message.content, 'upstream-ok');
    assert.equal(upstreamHits, 1);

    // 5. 宿主内部上下文压缩任务（compaction engine）：纯透传，不注入、不落 raw/
    const r5 = await post(
      'You are now acting as a compaction engine for this AI coding assistant. Condense the conversation ABOVE into a structured checkpoint.',
    );
    assert.equal(r5.choices[0].message.content, 'upstream-ok');
    assert.equal(upstreamHits, 2);
    assert.equal(searchRaw(root, 'compaction engine').hits.length, 0);
    assert.equal(searchRaw(root, 'compaction engine', { personaId: 'maomao' }).hits.length, 0);
  } finally {
    if (proxy) await proxy.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
