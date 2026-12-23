#!/usr/bin/env node
// scripts/demo.mjs —— 零凭据 1 分钟沙盒演示（不依赖任何 QQ/微信/API Key，不污染本机记忆库）
//
// 用法：
//   npm run demo                 # 启动临时沙盒 Studio 并在控制台展示「共享 vs 物理隔离」对比
//   node scripts/demo.mjs --check  # 自动化自检模式：验证完整演示链路后立即清理临时目录并退出

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createStudioServer } from '../memorycore/src/studio.mjs';
import { openMemoryOrgan } from '../memorycore/src/organ.mjs';
import { ensureIsolatedMemoryRoot, savePersona } from '../memorycore/src/personas.mjs';

const SUITE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MEM_BIN = path.join(SUITE_ROOT, 'memorycore', 'bin', 'mem.mjs');
const CHECK_ONLY = process.argv.includes('--check');

function cleanup(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {}
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'memorycore-suite-demo-'));
  execFileSync(process.execPath, [MEM_BIN, 'init', '--dir', tmpRoot], { stdio: 'pipe' });

  // 1. 预置两个演示角色：共享记忆搭档 vs 物理完全隔离角色
  savePersona(tmpRoot, {
    id: 'demo-shared',
    name: '共享记忆搭档',
    shareFacts: true,
    isolated: false,
    voicePreset: 'direct-partner',
  });
  savePersona(tmpRoot, {
    id: 'demo-isolated',
    name: '物理隔离角色',
    shareFacts: false,
    isolated: true,
    voicePreset: 'chat-short',
  });

  // 2. 分别向主库与物理独立目录写入示例事实
  const mainOrgan = openMemoryOrgan(tmpRoot);
  mainOrgan.remember({
    text: '【主库共享事实】项目代号 MemoryCore-Suite，默认本机端口 3737/3738/3742/3743。',
    kind: 'work',
    stability: 'stable',
  });

  const isoRoot = ensureIsolatedMemoryRoot(tmpRoot, 'demo-isolated');
  const isoOrgan = openMemoryOrgan(isoRoot);
  isoOrgan.remember(
    {
      text: '【物理隔离私密事实】仅属于 demo-isolated 独立空间的专属暗号：ISOLATED_DEMO_9527。',
      kind: 'work',
      stability: 'stable',
    },
    { personaId: 'demo-isolated', shareFacts: false },
  );

  // 3. 拉起临时 Studio（随机可用端口，绝不冲突本机常驻 3737）
  const srv = createStudioServer({ root: tmpRoot, port: 0, autoSync: false });
  const { url } = await srv.start();

  // 4. 走真实 HTTP /api/v1/organ/recall 现场演示双向零泄漏
  const postRecall = async (body) => {
    const res = await fetch(`${url}/api/v1/organ/recall`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return res.json();
  };

  const mainHits = await postRecall({ query: 'MemoryCore-Suite 3737', personaId: 'demo-shared' });
  const mainLeak = await postRecall({ query: 'ISOLATED_DEMO_9527', personaId: 'demo-shared' });
  const isoHits = await postRecall({ query: 'ISOLATED_DEMO_9527', personaId: 'demo-isolated', isolated: true });
  const isoLeak = await postRecall({ query: 'MemoryCore-Suite 3737', personaId: 'demo-isolated', isolated: true });

  const okMainHit = (mainHits.items || []).some((x) => String(x.text).includes('3737'));
  const okMainZeroLeak = !(mainLeak.items || []).some((x) => String(x.text).includes('ISOLATED_DEMO_9527'));
  const okIsoHit = (isoHits.items || []).some((x) => String(x.text).includes('ISOLATED_DEMO_9527'));
  const okIsoZeroLeak = !(isoLeak.items || []).some((x) => String(x.text).includes('3737'));

  console.log('\n======================================================');
  console.log(' MemoryCore-Suite 零凭据沙盒演示（临时库，退出即清理）');
  console.log('======================================================');
  console.log(` Studio 地址 : ${url}`);
  console.log(` 临时记忆库  : ${tmpRoot}`);
  console.log('------------------------------------------------------');
  console.log(` [共享角色] 召回主库事实         : ${okMainHit ? 'PASS' : 'FAIL'}`);
  console.log(` [共享角色] 零泄漏隔离私密暗号   : ${okMainZeroLeak ? 'PASS' : 'FAIL'}`);
  console.log(` [隔离角色] 召回物理独立私密暗号 : ${okIsoHit ? 'PASS' : 'FAIL'}`);
  console.log(` [隔离角色] 零泄漏主库共享事实   : ${okIsoZeroLeak ? 'PASS' : 'FAIL'}`);
  console.log('------------------------------------------------------');

  if (!okMainHit || !okMainZeroLeak || !okIsoHit || !okIsoZeroLeak) {
    await srv.stop();
    cleanup(tmpRoot);
    process.exit(1);
  }

  if (CHECK_ONLY) {
    console.log(' --check 自检通过，正在清理临时沙盒并退出。');
    await srv.stop();
    cleanup(tmpRoot);
    process.exit(0);
  }

  console.log(` 也可另开终端验证跨语言接入：\n   python examples/python-organ-client.py --base-url ${url}`);
  console.log(' 按 Ctrl+C 停止演示并自动清理临时目录。\n');

  const shutdown = async () => {
    await srv.stop();
    cleanup(tmpRoot);
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[demo] 启动失败:', err);
  process.exit(1);
});
