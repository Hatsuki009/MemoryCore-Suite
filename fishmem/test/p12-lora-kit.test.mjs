// test/p12-lora-kit.test.mjs —— P12 检索 LoRA 数据集导出、三格式无损互转与云端/本地双端切换契约

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { configureLoraBackend, convertLoraDataset, exportLoraDataset, inspectLoraConfig } from '../src/lora-kit.mjs';
import { writeNode } from '../src/store.mjs';

test('P12-1: 从记忆库导出脱敏微调集 + openai / alpaca / sharegpt 三格式无损回环互转', () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p12-'));
  try {
    writeNode(root, { text: '小蓝在「青溪镇」开了手冲咖啡馆，联系邮箱 test@example.com', kind: 'life', tags: ['青溪镇', '咖啡馆'] }, { force: true });
    writeNode(root, { text: '「青溪镇」位于杭州市西北部，物流统一走中通速运', kind: 'work', tags: ['青溪镇', '杭州', '中通速运'] }, { force: true });
    writeNode(root, { text: 'ModelHub 本地网关端口 3738，支持 Failover 与多别名路由', kind: 'work', tags: ['ModelHub', 'Failover', '3738'] }, { force: true });

    const fOpenai = join(root, 'train-openai.jsonl');
    const fAlpaca = join(root, 'train-alpaca.jsonl');
    const fShare = join(root, 'train-sharegpt.jsonl');
    const fBack = join(root, 'train-back-openai.jsonl');

    // 1. 导出 OpenAI 格式（含自动脱敏）
    const exp = exportLoraDataset(root, { outPath: fOpenai, format: 'openai', task: 'all', redact: true });
    assert.equal(exp.ok, true);
    assert.ok(exp.count >= 2, `应至少导出 2 条样本，实际 ${exp.count}`);
    const rawOpenai = readFileSync(fOpenai, 'utf8');
    assert.doesNotMatch(rawOpenai, /test@example\.com/, '默认脱敏应抹掉邮箱');

    // 2. openai -> alpaca -> sharegpt -> openai 三格式无损互转
    const c1 = convertLoraDataset(fOpenai, fAlpaca, { toFormat: 'alpaca' });
    assert.equal(c1.ok, true);
    assert.equal(c1.converted, exp.count);
    const firstAlpaca = JSON.parse(readFileSync(fAlpaca, 'utf8').trim().split('\n')[0]);
    assert.ok(typeof firstAlpaca.instruction === 'string' && typeof firstAlpaca.output === 'string');

    const c2 = convertLoraDataset(fAlpaca, fShare, { toFormat: 'sharegpt' });
    assert.equal(c2.ok, true);
    assert.equal(c2.converted, exp.count);
    const firstShare = JSON.parse(readFileSync(fShare, 'utf8').trim().split('\n')[0]);
    assert.ok(Array.isArray(firstShare.conversations) && firstShare.conversations.length >= 2);

    const c3 = convertLoraDataset(fShare, fBack, { toFormat: 'openai' });
    assert.equal(c3.ok, true);
    assert.equal(c3.converted, exp.count);
    assert.equal(readFileSync(fBack, 'utf8'), rawOpenai, '三格式回环转换后应逐字节等价');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P12-2: 云端 Serverless LoRA 与本地 llama-server LoRA 接口一键切换（严禁明文 Key 落盘）+ CLI 闭环', () => {
  const root = mkdtempSync(join(tmpdir(), 'memorycore-p12-cfg-'));
  try {
    // 1. 拒收明文 sk- Key
    const bad = configureLoraBackend(root, {
      mode: 'cloud',
      endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen-lora-v1',
      apiKeyEnv: 'sk-1234567890abcdef123456',
    });
    assert.equal(bad.ok, false);

    // 2. 切云端 Serverless LoRA
    const cloud = configureLoraBackend(root, {
      mode: 'cloud',
      endpoint: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'qwen2.5-7b-ft-memory',
      apiKeyEnv: 'DASHSCOPE_API_KEY',
      alsoExpand: true,
    });
    assert.equal(cloud.ok, true);
    assert.equal(cloud.mode, 'cloud');
    assert.equal(cloud.expandSynced, true);

    // 3. 切本地 llama-server LoRA
    const local = configureLoraBackend(root, {
      mode: 'local',
      endpoint: 'http://127.0.0.1:8083/v1',
      model: 'qwen2.5-1.5b-lora',
    });
    assert.equal(local.ok, true);
    assert.equal(local.mode, 'local');

    // 4. 关回档 A
    const off = configureLoraBackend(root, { mode: 'off' });
    assert.equal(off.ok, true);
    assert.equal(inspectLoraConfig(root).mode, 'off');

    // 5. CLI `mem lora status --json`
    const cliOut = execFileSync(process.execPath, ['bin/mem.mjs', 'lora', 'status', '--dir', root, '--json'], { encoding: 'utf8' });
    assert.equal(JSON.parse(cliOut).mode, 'off');

    // 6. 源码无硬编码私密路径
    const src = readFileSync('src/lora-kit.mjs', 'utf8');
    assert.doesNotMatch(src, /(?<![A-Za-z])[A-Za-z]:\\|\/Users\/|\/home\/[a-z]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
