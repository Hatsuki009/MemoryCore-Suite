import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { assembleContextAsync } from '../src/context.mjs';
import { openMemoryOrgan } from '../src/organ.mjs';
import {
  clearExternalOrgansCache,
  collectExternalOrganPrompts,
  inspectExternalOrgans,
  notifyExternalOrgansWrite,
} from '../src/organ-host.mjs';
import { executeMarkCommand, parseMarkCommand } from '../src/proxy-commands.mjs';
import { loadLibrary } from '../src/store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REAL_AFFECT_MODULE = path.resolve(__dirname, '..', '..', 'affect-organ', 'src', 'affect.mjs');

function makeTempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'memorycore-organ-host-'));
}

test('parseMarkCommand: 快捷操作全部精准解析，日常聊天/路径/多行日志绝不误识别', () => {
  // 1. 合法快捷写法
  assert.deepEqual(parseMarkCommand('/m'), { action: 'status' });
  assert.deepEqual(parseMarkCommand('/mark status'), { action: 'status' });
  assert.deepEqual(parseMarkCommand('/m 我对花生严重过敏'), {
    action: 'write',
    salience: 'core',
    text: '我对花生严重过敏',
  });
  assert.deepEqual(parseMarkCommand('/记住 每周五晚上8点例会'), {
    action: 'write',
    salience: 'core',
    text: '每周五晚上8点例会',
  });
  assert.deepEqual(parseMarkCommand('/m 重要 下周三前交付初版'), {
    action: 'write',
    salience: 'important',
    text: '下周三前交付初版',
  });
  assert.deepEqual(parseMarkCommand('/m last'), { action: 'mark-last', salience: 'core' });
  assert.deepEqual(parseMarkCommand('/m 上一条 重要'), { action: 'mark-last', salience: 'important' });
  assert.deepEqual(parseMarkCommand('/m n42 忽略'), { action: 'mark-id', id: 'n42', salience: 'irrelevant' });
  assert.deepEqual(parseMarkCommand('[12-08 19:30] 【管理员】/m 核心 n12'), {
    action: 'mark-id',
    id: 'n12',
    salience: 'core',
  });
  // 任意未知桥接前置说明行 + 任意成对括号/发送者前缀都能识别（不写死「管理员」）
  assert.deepEqual(parseMarkCommand('会话来源：微信私聊\n[2026/12/08] (张三) 鱼鱼：/m 我下周二出差'), {
    action: 'write',
    salience: 'core',
    text: '我下周二出差',
  });

  // 2. 防误识别：日常聊天、相似指令、Linux 路径、代码块、中间行夹杂命令全部返回 null
  assert.equal(parseMarkCommand('记住这件事很重要'), null);
  assert.equal(parseMarkCommand('帮我 mark 一下这个要点'), null);
  assert.equal(parseMarkCommand('/mnt/data/report.csv'), null);
  assert.equal(parseMarkCommand('/me 伸了个懒腰'), null);
  assert.equal(parseMarkCommand('/model list'), null);
  assert.equal(parseMarkCommand('日志如下：\n```\n/m 这在代码块里\n```'), null);
  assert.equal(parseMarkCommand('/m 这不是最后一行\n后面还有普通对话'), null);
});

test('organ-host + /mark: 动态挂载外部器官实现自动筛选、心境注入与 0 Token 主动标识', async () => {
  const root = makeTempRoot();
  try {
    // 若本地存在真实 affect-organ 则直接测真实器官，否则写一个遵循同一契约的临时测试器官（保障 CI 独立通过）
    let organModulePath = REAL_AFFECT_MODULE;
    if (!fs.existsSync(organModulePath)) {
      organModulePath = path.join(root, 'mock-affect.mjs');
      fs.writeFileSync(
        organModulePath,
        `export function createAffectOrgan({ organ }) {
          let lastMood = '平稳自然';
          return {
            attach() {},
            detach() {},
            processMemoryEvent(evt) {
              if (/谢谢|温暖|开心|信赖/.test(evt.text || '')) {
                lastMood = '温暖愉悦';
                organ.setSalience(evt.id, 'important', { organ: 'mock-affect', note: '正向情感自动筛选' });
                return { recorded: true };
              }
              return { recorded: false };
            },
            getState(personaId) { return { personaId, mood: lastMood }; },
            buildAffectPrompt() { return '【当前心境与关系】\\n- 心境：' + lastMood; },
          };
        }\n`,
        'utf8',
      );
    }

    fs.writeFileSync(
      path.join(root, 'organs.json'),
      JSON.stringify(
        {
          organs: [
            {
              id: 'affect-organ',
              enabled: true,
              module: organModulePath,
              export: 'createAffectOrgan',
              stateDir: 'affect-state',
              options: { autoWriteSalience: true },
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    );

    const organ = openMemoryOrgan(root);

    // 通道 1：自动筛选 —— 写入带情感价值的记忆并通知外部器官
    const w = organ.remember({
      text: '今天项目上线很顺利，特别谢谢你一直陪我排查到最后，感觉非常温暖信赖。',
      kind: 'life',
      personaId: 'default',
      source: 'proxy:auto-extract',
    });
    assert.ok(w.id);

    const notifyRes = await notifyExternalOrgansWrite(root, {
      id: w.id,
      personaId: 'default',
      kind: 'life',
      text: '今天项目上线很顺利，特别谢谢你一直陪我排查到最后，感觉非常温暖信赖。',
    });
    assert.equal(notifyRes.length, 1);
    assert.equal(notifyRes[0].ok, true);

    const afterAuto = loadLibrary(root).items.find((n) => n.id === w.id);
    assert.ok(afterAuto && Number(afterAuto.salience) >= 1, `自动筛选应写回 salience >= 1，实际=${afterAuto?.salience}`);

    // 上下文组装侧可收集到外部器官的心境与关系块
    const promptBlock = await collectExternalOrganPrompts(root, 'default');
    assert.match(promptBlock, /当前心境与关系/);

    // 通道 2：主动标识 —— /m 直接写入核心记忆、/m last 标上一句、/m <id> 忽略、/m status
    const r1 = await executeMarkCommand(root, parseMarkCommand('/m 每周五晚上有固定产品复盘'), {
      personaId: 'default',
    });
    assert.match(r1, /核心 \(\+2/);

    const rLast = await executeMarkCommand(root, parseMarkCommand('/m last'), {
      personaId: 'default',
      lastUserText: '我下个月初要出差去上海三天',
    });
    assert.match(rLast, /核心 \(\+2/);
    assert.match(rLast, /上海三天/);

    const rIgnore = await executeMarkCommand(root, parseMarkCommand(`/m ${w.id} 忽略`), {
      personaId: 'default',
    });
    assert.match(rIgnore, /忽略 \(-1/);
    const afterIgnore = loadLibrary(root).items.find((n) => n.id === w.id);
    assert.equal(afterIgnore?.salience, -1);

    const statusText = await executeMarkCommand(root, parseMarkCommand('/m status'), {
      personaId: 'default',
    });
    assert.match(statusText, /affect-organ/);
    assert.match(statusText, /当前心境与关系/);

    const inspected = await inspectExternalOrgans(root, 'default');
    assert.equal(inspected.organs.length, 1);
    assert.equal(inspected.errors.length, 0);
  } finally {
    clearExternalOrgansCache(root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});
