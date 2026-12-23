import assert from 'node:assert/strict';
import { test } from 'node:test';

import { classifyIntentRoute } from '../src/intent-gate.mjs';

test('显式 /work 与 /chat 指令优先级最高', () => {
  const w = classifyIntentRoute('/work 帮我看看今天的天气');
  assert.equal(w.route, 'workbench');
  assert.equal(w.cleanedText, '帮我看看今天的天气');

  const c = classifyIntentRoute('/chat 聊聊 src/proxy.mjs 的设计哲学');
  assert.equal(c.route, 'webchat');
  assert.equal(c.cleanedText, '聊聊 src/proxy.mjs 的设计哲学');
});

test('包含本地路径、代码文件或工程运维动作时自动分流至工作台', () => {
  assert.equal(classifyIntentRoute('帮我改一下 src/proxy.mjs 里的超时配置').route, 'workbench');
  assert.equal(classifyIntentRoute('去 Z:\\DeepseekFatFish\\WorkArea 跑测一下').route, 'workbench');
  assert.equal(classifyIntentRoute('帮我重启服务并查日志').route, 'workbench');
  assert.equal(classifyIntentRoute('顺便 git commit 推送 github').route, 'workbench');
});

test('纯日常交流、情感陪伴与普通问答默认走网页端轨（省额度）', () => {
  assert.equal(classifyIntentRoute('今天好累啊，陪我聊会儿天吧').route, 'webchat');
  assert.equal(classifyIntentRoute('推荐三部周末适合看的科幻电影').route, 'webchat');
  assert.equal(classifyIntentRoute('帮我把这段话翻译成更自然的英文').route, 'webchat');
});
