// test/proxy-persona-cmd.test.mjs —— 反代 `/persona` 聊天指令热切角色契约测试

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { savePersona } from '../src/personas.mjs';
import { createMemoryProxy } from '../src/proxy.mjs';

function makeTempRoot() {
  const dir = mkdtempSync(join(tmpdir(), 'memorycore-proxy-persona-'));
  writeFileSync(join(dir, '00-永久.md'), '你是默认角色鱼予，说话直爽简短。', 'utf8');
  mkdirSync(join(dir, 'work'), { recursive: true });
  writeFileSync(
    join(dir, 'work', 'current-task.md'),
    '- 目标：共享工作卡机密任务\n- 下一步：绝不能泄露给独立隔离角色\n',
    'utf8',
  );
  savePersona(dir, {
    id: 'cat-ops',
    name: '猫猫总工',
    userTitle: '老板',
    assistantTitle: '猫猫',
    shareFacts: false,
    voicePreset: 'direct-partner',
    pinnedText: '你是猫猫总工，专职代码审查与排障，绝不冒充默认角色。',
  });
  return dir;
}

test('mem-proxy /persona 聊天热切：非流式与 SSE 流式均 0 上游拦截，下轮即时生效并跨重启持久化', async () => {
  const root = makeTempRoot();
  const upstreamCalls = [];

  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    upstreamCalls.push({ url, body });
    return new Response(
      JSON.stringify({
        id: 'mock-upstream-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '收到啦' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 42, completion_tokens: 5, total_tokens: 47 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const proxy = createMemoryProxy({
    root,
    upstream: 'http://mock-upstream.local/v1',
    port: 0,
    fetchFn: mockFetch,
    autoExtract: false,
  });

  try {
    const info = await proxy.start();
    const endpoint = `${info.url}/v1/chat/completions`;
    const headers = {
      'content-type': 'application/json',
      authorization: 'Bearer sk-test-only',
      'x-memorycore-session': 'sess-hot-switch',
    };

    // 1. /persona 列表（非流式，0 上游）
    const rList = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '/persona' }] }),
    });
    assert.equal(rList.status, 200);
    assert.equal(rList.headers.get('x-memorycore-command'), 'persona');
    assert.equal(rList.headers.get('x-memorycore-persona'), 'default');
    const jList = await rList.json();
    assert.equal(jList.usage.total_tokens, 0);
    assert.match(jList.choices[0].message.content, /cat-ops/);
    assert.equal(upstreamCalls.length, 0);

    // 2. /persona cat-ops 热切（非流式，0 上游）
    const rSet = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '/persona cat-ops' }] }),
    });
    assert.equal(rSet.status, 200);
    assert.equal(rSet.headers.get('x-memorycore-persona'), 'cat-ops');
    const jSet = await rSet.json();
    assert.match(jSet.choices[0].message.content, /已切换本会话/);
    assert.equal(upstreamCalls.length, 0);

    // 指令轮绝不落盘 raw/
    assert.equal(existsSync(join(root, 'raw')), false);

    // 3. 紧接着发普通聊天，应自动注入 cat-ops 的永久档，而非 default
    const rChat = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '帮我看下这行报错' }] }),
    });
    assert.equal(rChat.status, 200);
    assert.equal(rChat.headers.get('x-memorycore-persona'), 'cat-ops');
    assert.equal(upstreamCalls.length, 1);
    const sysMsg = upstreamCalls[0].body.messages.find((m) => m.role === 'system')?.content || '';
    assert.match(sysMsg, /猫猫总工/);
    assert.doesNotMatch(sysMsg, /默认角色鱼予/);
    // shareFacts: false 完全独立角色不应串入全局共享工作卡
    assert.doesNotMatch(sysMsg, /共享工作卡机密任务/);

    // 4. 非法角色报错且不改当前绑定
    const rBad = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '/persona ghost-404' }] }),
    });
    assert.equal(rBad.status, 200);
    assert.equal(rBad.headers.get('x-memorycore-persona'), 'cat-ops');
    const jBad = await rBad.json();
    assert.match(jBad.choices[0].message.content, /找不到角色/);
    assert.equal(upstreamCalls.length, 1);

    // 5. SSE 流式 /persona reset
    const rSse = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'dsh', stream: true, messages: [{ role: 'user', content: '/persona reset' }] }),
    });
    assert.equal(rSse.status, 200);
    assert.match(rSse.headers.get('content-type') || '', /text\/event-stream/);
    assert.equal(rSse.headers.get('x-memorycore-persona'), 'default');
    const sseText = await rSse.text();
    assert.match(sseText, /已恢复缺省角色/);
    assert.match(sseText, /data: \[DONE\]/);
    assert.equal(upstreamCalls.length, 1);

    // 6. 再切一次并模拟重启，验证持久化恢复
    await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '/persona cat-ops' }] }),
    });
  } finally {
    await proxy.stop();
  }

  // 重启一个新 proxy 实例，检查是否记得 sess-hot-switch -> cat-ops
  const proxy2 = createMemoryProxy({
    root,
    upstream: 'http://mock-upstream.local/v1',
    port: 0,
    fetchFn: mockFetch,
    autoExtract: false,
  });
  try {
    const info2 = await proxy2.start();
    const rAfterRestart = await fetch(`${info2.url}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer sk-test-only',
        'x-memorycore-session': 'sess-hot-switch',
      },
      body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content: '重启后还在吗' }] }),
    });
    assert.equal(rAfterRestart.status, 200);
    assert.equal(rAfterRestart.headers.get('x-memorycore-persona'), 'cat-ops');
    const sys2 = upstreamCalls[1].body.messages.find((m) => m.role === 'system')?.content || '';
    assert.match(sys2, /猫猫总工/);
  } finally {
    await proxy2.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 桥接元数据（2026-12-04 真机实测形状）────────────────────────────
// QQ 桥接每轮把元数据垫在用户消息前后，到代理手上是这样（节选）：
//   【当前时间】2026/12/4 12:01:55（Asia/Shanghai）
//   【表情】想甩表情时…
//   【管理员】/persona list
//   【想起】
//   · …记忆碎片…
// 命令既不在开头也不在结尾，所以识别必须按「整行独占」来判，见 src/proxy.mjs
// personaCommandCandidate 的注释。
const BRIDGE_META_PREFIX =
  '【当前时间】2026/12/4 12:01:55（Asia/Shanghai）\n\n' +
  '【表情】想甩表情时在回复文字里写 [sticker:情绪或名字]（例：[sticker:摸鱼]）；' +
  '系统会把它换成一张真的表情动图发出去，标记本身不会出现在别人看到的消息里。\n\n';
const BRIDGE_RECALL_SUFFIX =
  '\n\n【想起】\n· ConvertFrom-Json 读 config.json 会报「传入的数组无效」\n' +
  '· 这个 shell 工具是 Windows PowerShell 5.1 不是 7\n' +
  '（细节在 memory/ 分册，要展开就去翻；这些是顺着话头想起来的，不是全部）';

function bridgeWrapped(command, suffix = BRIDGE_RECALL_SUFFIX) {
  return `${BRIDGE_META_PREFIX}【管理员】${command}${suffix}`;
}

test('mem-proxy /persona：桥接元数据垫在前后时照样命中（0 上游），正文随口提到 /persona 绝不误伤', async () => {
  const root = makeTempRoot();
  const upstreamCalls = [];

  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    upstreamCalls.push({ url, body });
    return new Response(
      JSON.stringify({
        id: 'mock-upstream-meta-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '收到啦' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const proxy = createMemoryProxy({
    root,
    upstream: 'http://mock-upstream.local/v1',
    port: 0,
    fetchFn: mockFetch,
    autoExtract: false,
  });

  try {
    const info = await proxy.start();
    const endpoint = `${info.url}/v1/chat/completions`;
    const post = (content, extra = {}) =>
      fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer sk-test-only',
          'x-memorycore-session': 'sess-bridge-meta',
        },
        body: JSON.stringify({ model: 'dsh', messages: [{ role: 'user', content }], ...extra }),
      });

    // 1. 元数据 + 【管理员】/persona list + 【想起】尾巴 → 命中，0 上游
    const rList = await post(bridgeWrapped('/persona list'));
    assert.equal(rList.status, 200);
    assert.equal(rList.headers.get('x-memorycore-command'), 'persona');
    const jList = await rList.json();
    assert.equal(jList.usage.total_tokens, 0);
    assert.match(jList.choices[0].message.content, /cat-ops/);
    assert.equal(upstreamCalls.length, 0);

    // 2. 元数据 + 【管理员】/persona cat-ops（后面没有【想起】）→ 切成功
    const rSet = await post(bridgeWrapped('/persona cat-ops', ''));
    assert.equal(rSet.status, 200);
    assert.equal(rSet.headers.get('x-memorycore-persona'), 'cat-ops');
    assert.match((await rSet.json()).choices[0].message.content, /已切换本会话/);
    assert.equal(upstreamCalls.length, 0);

    // 指令轮一次都不许落盘 raw/（只有真的发过上游的轮次才写）
    assert.equal(existsSync(join(root, 'raw')), false);

    // 3. 正文随口提到 /persona（单行，无桥接标记）→ 不许命中，必须发上游
    const rMention = await post('我在看 /persona 的实现，这块正则怎么写的？');
    assert.equal(rMention.status, 200);
    assert.equal(rMention.headers.get('x-memorycore-command'), null);
    assert.equal(upstreamCalls.length, 1);

    // 4. 桥接元数据里【想起】块恰好提到 `/persona list`，但用户正文是普通问题 → 不许命中
    const rRecallHit = await post(
      '【当前时间】2026/12/4 12:09:31（Asia/Shanghai）\n\n' +
        '【表情】想甩表情时…\n\n' +
        '【管理员】帮我看看这条正则是不是写错了\n\n' +
        '【想起】\n· 发 `/persona list` 验一下，该显示 private-whale 了\n' +
        '（细节在 memory/ 分册，要展开就去翻）',
    );
    assert.equal(rRecallHit.status, 200);
    assert.equal(rRecallHit.headers.get('x-memorycore-command'), null);
    assert.equal(upstreamCalls.length, 2);

    // 5. 命令藏在【管理员】那一行里、但不是整行独占 → 不命中
    const rInline = await post(bridgeWrapped('先 /persona list 看看再说'));
    assert.equal(rInline.headers.get('x-memorycore-command'), null);
    assert.equal(upstreamCalls.length, 3);

    // 6. 无元数据的纯命令（CLI / 直连）照旧命中，不影响老用法
    const rBare = await post('/persona ?');
    assert.equal(rBare.headers.get('x-memorycore-command'), 'persona');
    assert.equal(upstreamCalls.length, 3);
  } finally {
    await proxy.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

// ── harness（DSH）垫在命令后面的元数据块 ──────────────────────────────────────
// 2026-12-06 从 session.v4.jsonl.zstd 里逐字取到的真实结构：DSH 把用户命令放进 messages
// 之后，还会以 **user 角色**追加自己的元数据块。旧实现只看「最后一条 user 消息」，
// 于是命令被埋在倒数第二、三条里，整条被发给上游（21:25:48 /persona private-whale、
// 21:56:39 /persona 1、20:41:01 /persona list 都这样漏掉）。
// 同一天 21:25:09 的 /persona list 后面没跟垫料，所以拦住了 —— 唯一变量就是垫料。
const HARNESS_REMINDER =
  '<system-reminder>\nThe following information describes your current session. ' +
  'It replaces earlier versions of this context, including any retained in conversation summaries.\n\n' +
  'Current working directory: "/path/to/workspace".\n</system-reminder>';
const HARNESS_TIME_SAMPLED =
  'Time sampled while preparing turn 9, step 1: 2026-12-06T21:56:39+08:00[Asia/Shanghai]\n' +
  'Browser: Chrome (headless)';

test('mem-proxy /persona：harness 元数据以 user 角色垫在命令后面时照样命中（0 上游），且不误吞历史命令', async () => {
  const root = makeTempRoot();
  const upstreamCalls = [];

  const mockFetch = async (url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    upstreamCalls.push({ url, body });
    return new Response(
      JSON.stringify({
        id: 'mock-upstream-harness-1',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: '收到啦' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const proxy = createMemoryProxy({
    root,
    upstream: 'http://mock-upstream.local/v1',
    port: 0,
    fetchFn: mockFetch,
    autoExtract: false,
  });

  try {
    const info = await proxy.start();
    const endpoint = `${info.url}/v1/chat/completions`;
    const postRaw = (messages) =>
      fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: 'Bearer sk-test-only',
          'x-memorycore-session': 'sess-harness-meta',
        },
        body: JSON.stringify({ model: 'dsh', messages }),
      });

    // 1. 真实形状：命令 + 后置 user 角色 <system-reminder> → 必须命中（2026-12-06 21:25:48 漏的那种）
    const rSet = await postRaw([
      { role: 'user', content: '[12-06 21:25] 【管理员】/persona cat-ops' },
      { role: 'user', content: HARNESS_REMINDER },
    ]);
    assert.equal(rSet.status, 200);
    assert.equal(rSet.headers.get('x-memorycore-command'), 'persona');
    assert.equal(rSet.headers.get('x-memorycore-persona'), 'cat-ops');
    assert.match((await rSet.json()).choices[0].message.content, /已切换本会话/);
    assert.equal(upstreamCalls.length, 0, '命令必须 0 上游');

    // 2. 命令 + 两块垫料（<system-reminder> 与 Time sampled，21:56:39 的真实形状）→ 命中
    const rList = await postRaw([
      { role: 'user', content: '[12-06 21:56] 【管理员】/persona list' },
      { role: 'user', content: HARNESS_REMINDER },
      { role: 'user', content: HARNESS_TIME_SAMPLED },
    ]);
    assert.equal(rList.headers.get('x-memorycore-command'), 'persona');
    assert.match((await rList.json()).choices[0].message.content, /cat-ops/);
    assert.equal(upstreamCalls.length, 0);

    // 3. 数组 content 形态 + 后置垫料 → 照样命中
    const rArray = await postRaw([
      { role: 'user', content: [{ type: 'text', text: '[12-06 21:56] 【管理员】/persona list' }] },
      { role: 'user', content: [{ type: 'text', text: HARNESS_REMINDER }] },
    ]);
    assert.equal(rArray.headers.get('x-memorycore-command'), 'persona');
    assert.equal(upstreamCalls.length, 0);

    // 4. **不误吞历史命令**：旧的 /persona 命令留在历史里，本轮用户只是说了句「继续」
    //    → 必须发上游，绝不允许拿历史命令去再切一次角色（这是放宽识别的头号风险）
    const rHistory = await postRaw([
      { role: 'user', content: '[12-06 20:41] 【管理员】/persona cat-ops' },
      { role: 'assistant', content: '已切换' },
      { role: 'user', content: '[12-06 21:57] 【管理员】继续' },
      { role: 'user', content: HARNESS_REMINDER },
    ]);
    assert.equal(rHistory.headers.get('x-memorycore-command'), null, '历史命令绝不能被重新触发');
    assert.equal(upstreamCalls.length, 1);

    // 5. 本轮正文随口提到 /persona，后面还垫着元数据 → 不许命中
    const rMention = await postRaw([
      { role: 'user', content: '[12-06 21:58] 【管理员】我在看 /persona 的实现，这块正则怎么写的？' },
      { role: 'user', content: HARNESS_REMINDER },
    ]);
    assert.equal(rMention.headers.get('x-memorycore-command'), null);
    assert.equal(upstreamCalls.length, 2);

    // 6. 只有垫料、没有任何真正的用户消息 → 空串，不命中，不崩
    const rOnlyMeta = await postRaw([{ role: 'user', content: HARNESS_REMINDER }]);
    assert.equal(rOnlyMeta.headers.get('x-memorycore-command'), null);
    assert.equal(upstreamCalls.length, 3);
  } finally {
    await proxy.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
