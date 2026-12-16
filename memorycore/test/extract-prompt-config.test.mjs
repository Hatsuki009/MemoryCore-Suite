// test/extract-prompt-config.test.mjs —— 实债 ③：抽取提示词配置化与热覆盖回归测试

import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildMemoryExtractionPrompt,
  resolveExtractPromptTemplate,
} from '../plugin/lib/extract.js';

describe('抽取提示词配置化（改话术不改源码）', () => {
  const dirs = [];
  after(() => {
    for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
  });

  const sampleMsgs = [
    { speaker: '用户', text: '记住我喜欢喝冰美式' },
    { speaker: '助手', text: '收到，记下了' },
  ];

  it('未配置自定义模板时，零破坏回退内置默认提示词', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-prompt-'));
    dirs.push(root);
    assert.equal(resolveExtractPromptTemplate({ root, mode: 'strict' }), null);
    const out = buildMemoryExtractionPrompt(sampleMsgs, { root, mode: 'strict' });
    assert.match(out, /输出 JSON/);
    assert.match(out, /记住我喜欢喝冰美式/);
  });

  it('支持 opts.promptTemplate 内联覆盖并替换全部占位符', () => {
    const tpl = '角色={{userTitle}}/{{assistantTitle}} 日期={{refDate}} 模式={{mode}} 上限={{maxChars}}\n{{messages}}';
    const out = buildMemoryExtractionPrompt(sampleMsgs, {
      userTitle: '舰长',
      assistantTitle: '猫猫',
      referenceDate: '2026-12-08',
      mode: 'narrative',
      promptTemplate: tpl,
    });
    assert.match(out, /^角色=舰长\/猫猫 日期=2026-12-08 模式=narrative 上限=500/);
    assert.match(out, /<m i="1" who="用户">记住我喜欢喝冰美式<\/m>/);
  });

  it('自定义模板漏写 {{messages}} 时自动追加对话语料，防止模型看不到原文', () => {
    const out = buildMemoryExtractionPrompt(sampleMsgs, {
      promptTemplate: '请只提取饮食偏好 JSON。',
    });
    assert.match(out, /请只提取饮食偏好 JSON。/);
    assert.match(out, /<m i="1" who="用户">记住我喜欢喝冰美式<\/m>/);
  });

  it('支持 <root>/prompts/extract-<mode>.md 优先于 extract.md，且拦截相对路径穿越', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-prompt-'));
    dirs.push(root);
    const promptsDir = path.join(root, 'prompts');
    fs.mkdirSync(promptsDir, { recursive: true });
    fs.writeFileSync(path.join(promptsDir, 'extract.md'), '通用模板：{{messages}}', 'utf8');
    fs.writeFileSync(path.join(promptsDir, 'extract-narrative.md'), '叙事专用模板：{{messages}}', 'utf8');

    const strictOut = buildMemoryExtractionPrompt(sampleMsgs, { root, mode: 'strict' });
    assert.match(strictOut, /^通用模板：/);

    const narrativeOut = buildMemoryExtractionPrompt(sampleMsgs, { root, mode: 'narrative' });
    assert.match(narrativeOut, /^叙事专用模板：/);

    // 相对路径穿越必须被拒绝，不会读取 root 之外的文件
    const escapeHit = resolveExtractPromptTemplate({
      root,
      promptFile: '../outside-secret.md',
    });
    assert.ok(escapeHit && escapeHit.source.startsWith(path.resolve(root)));
  });
});
