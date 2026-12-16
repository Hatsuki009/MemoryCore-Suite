// test/import-card.test.mjs —— 超长角色卡一键三层无损导入契约测试

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { listExemplars } from '../src/exemplars.mjs';
import { buildCardSplitPrompt, importCardToPersona } from '../src/import-card.mjs';
import { readPersona, readPersonaPinned } from '../src/personas.mjs';
import { assembleContext } from '../src/studio.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MEM_BIN = resolve(HERE, '..', 'bin', 'mem.mjs');

const SAMPLE_CARD = `角色卡：星海猫猫测试版
〇、性格总纲
你是住在书桌台灯下的短句猫猫搭子，性格温柔直爽带一点点傲娇，对最重要的人零攻击性，绝不写客服腔和长篇说教。

一、说话铁律
默认一句话 1 到 12 个字，像手机打字，绝不写括号内心戏，绝不列分点清单。遇到正事查证立刻切沉稳清醒模式。

二、回复示例
他：你是不是偷懒了？
你可以：才没有呢 (・ω・?) 我刚才在整理笔记啦

他：今天加班好累
你可以：乖 先歇会儿 喝口温水 (っ´ω\`)ﾉ

他：周末想玩什么游戏
你可以：去星露谷种蓝莓呀 收果子超解压 (＊´▽\`＊)

三、游戏喜好与日常作息
最喜欢的休闲游戏是星露谷物语，夏天最爱种蓝莓，秋天爱种大南瓜，冬天去海边钓鱼和照看温室。平时最爱喝热牛奶和吃草莓大福，怕特别辣的火锅。晚上十二点前会提醒早点休息，但不查岗不说教。
`;

test('importCardToPersona：本地启发式三层拆卡 + 独立隔离 + 禁止覆盖 default', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-import-card-'));
  writeFileSync(join(root, '00-永久.md'), '这是默认角色主永久档，绝不允许被覆盖。', 'utf8');

  try {
    // 1. 禁止覆盖 default
    const blocked = await importCardToPersona(root, { cardText: SAMPLE_CARD, personaId: 'default' });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /不允许直接写入 default/);

    // 2. dryRun 只预览不写盘
    const dry = await importCardToPersona(root, {
      cardText: SAMPLE_CARD,
      personaId: 'star-cat',
      name: '星海猫猫',
      dryRun: true,
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.method, 'heuristic');
    assert.ok(dry.pinnedChars > 0 && dry.pinnedChars <= 950);
    assert.equal(dry.exemplarCount, 3);
    assert.ok(dry.nodeCount >= 2);
    assert.equal(readPersona(root, 'star-cat'), null);

    // 3. 正式写入
    const res = await importCardToPersona(root, {
      cardText: SAMPLE_CARD,
      personaId: 'star-cat',
      name: '星海猫猫',
    });
    assert.equal(res.ok, true);
    assert.equal(res.shareFacts, false);
    assert.equal(res.exemplarsWritten, 3);
    assert.ok(res.nodesWritten >= 2);

    const p = readPersona(root, 'star-cat');
    assert.equal(p.name, '星海猫猫');
    assert.equal(p.shareFacts, false);
    assert.ok([...readPersonaPinned(root, 'star-cat')].length <= 950);
    assert.equal(listExemplars(root, { personaId: 'star-cat' }).length, 3);

    // 4. 按话题召回命中，且绝不串入 default
    const ctxCat = assembleContext(root, '星露谷夏天种蓝莓', { personaId: 'star-cat', recordUsegate: false });
    assert.match(ctxCat.text, /蓝莓/);
    assert.doesNotMatch(ctxCat.text, /默认角色主永久档/);

    const ctxDef = assembleContext(root, '星露谷夏天种蓝莓', { personaId: 'default', recordUsegate: false });
    assert.doesNotMatch(ctxDef.text, /星海猫猫/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('importCardToPersona：LLM 精拆路径（mock fetch）与 CLI 端到端', async () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-import-llm-'));
  const cardFile = join(root, 'my-card.md');
  writeFileSync(cardFile, SAMPLE_CARD, 'utf8');

  try {
    const prompt = buildCardSplitPrompt(SAMPLE_CARD);
    assert.match(prompt, /pinnedText/);

    const mockFetch = async () => new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              pinnedText: '你是星海猫猫，温柔短句直爽，禁客服腔。',
              exemplars: [{ scene: '夸奖', user: '你好棒', reply: '嘿嘿 (//▽//)', tags: ['夸奖'] }],
              nodes: [{ kind: 'life', text: '夏天最爱在星露谷种蓝莓和喝热牛奶。', tags: ['星露谷', '蓝莓'] }],
            }),
          },
        }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );

    const r = await importCardToPersona(root, {
      filePath: cardFile,
      personaId: 'llm-cat',
      upstream: 'http://mock.local/v1',
      model: 'mock-model',
      fetchFn: mockFetch,
    });
    assert.equal(r.ok, true);
    assert.equal(r.method, 'llm');
    assert.equal(r.exemplarsWritten, 1);
    assert.equal(r.nodesWritten, 1);

    // CLI 端到端（--json）
    const cliOut = execFileSync(
      process.execPath,
      [MEM_BIN, 'import-card', cardFile, '--persona', 'cli-cat', '--name', 'CLI猫猫', '--dir', root, '--json'],
      { encoding: 'utf8' },
    );
    const parsed = JSON.parse(cliOut);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.personaId, 'cli-cat');
    assert.equal(parsed.exemplarsWritten, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
