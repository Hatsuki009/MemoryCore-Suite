#!/usr/bin/env node
// memorycore/bin/mem-ui.mjs —— 独立本地海马体工作台（默认伴随拉起透明反代 3739，失败自动降级并提示切回）
//
// 用法：
//   node bin/mem-ui.mjs [--port 3737] [--host 127.0.0.1] [--dir <库根>]
//                       [--no-proxy] [--proxy-port 3739] [--proxy-upstream http://127.0.0.1:3738/v1]
//                       [--proxy-persona default] [--proxy-auto-extract]

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCompanionProxy } from '../src/companion-proxy.mjs';
import { createStudioServer } from '../src/studio.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');

function parseArgs(argv) {
  let port = 3737;
  let host = '127.0.0.1';
  let dir = '';
  let autoSync = true;
  let proxyEnabled = true;
  let proxyPort = Number(process.env.MEMORYCORE_PROXY_PORT || 3739);
  const envUpstream = String(process.env.MEMORYCORE_UPSTREAM || '').trim();
  let proxyUpstream = envUpstream;
  let proxyUpstreamExplicit = Boolean(envUpstream);
  let proxyPersona = String(process.env.MEMORYCORE_PROXY_PERSONA || 'default').trim();
  let proxyAutoExtract = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--port' || a === '-p') port = Number(argv[++i] ?? 3737);
    else if (a.startsWith('--port=')) port = Number(a.slice('--port='.length));
    else if (a === '--host') host = String(argv[++i] ?? '127.0.0.1');
    else if (a.startsWith('--host=')) host = a.slice('--host='.length);
    else if (a === '--dir' || a === '-d') dir = String(argv[++i] ?? '');
    else if (a.startsWith('--dir=')) dir = a.slice('--dir='.length);
    else if (a === '--no-auto-sync') autoSync = false;
    else if (a === '--no-proxy') proxyEnabled = false;
    else if (a === '--proxy-port') proxyPort = Number(argv[++i] ?? 3739);
    else if (a.startsWith('--proxy-port=')) proxyPort = Number(a.slice('--proxy-port='.length));
    else if (a === '--proxy-upstream') { proxyUpstream = String(argv[++i] ?? '').trim(); proxyUpstreamExplicit = Boolean(proxyUpstream); }
    else if (a.startsWith('--proxy-upstream=')) { proxyUpstream = a.slice('--proxy-upstream='.length).trim(); proxyUpstreamExplicit = Boolean(proxyUpstream); }
    else if (a === '--proxy-persona') proxyPersona = String(argv[++i] ?? 'default').trim();
    else if (a.startsWith('--proxy-persona=')) proxyPersona = a.slice('--proxy-persona='.length).trim();
    else if (a === '--proxy-auto-extract') proxyAutoExtract = true;
    else if (a === '--help' || a === '-h') {
      process.stdout.write(
        'memorycore Studio —— 独立本地记忆工作台（默认伴随拉起透明反代）\n\n'
        + '用法：mem-ui [--port 3737] [--host 127.0.0.1] [--dir <库根>]\n'
        + '             [--no-proxy] [--proxy-port 3739] [--proxy-upstream http://127.0.0.1:3738/v1]\n'
        + '             [--proxy-persona default] [--proxy-auto-extract]\n'
        + '库根优先级：--dir > 环境变量 MEMORYCORE_DIR > <包根>/memory\n'
        + '说明：伴随反代启动失败时自动降级（仅运行 Studio），并提示切回直连上游地址。\n',
      );
      process.exit(0);
    }
  }
  const root = dir.trim()
    ? resolve(dir.trim())
    : (String(process.env.MEMORYCORE_DIR ?? '').trim()
      ? resolve(String(process.env.MEMORYCORE_DIR).trim())
      : join(PKG_ROOT, 'memory'));
  return {
    port: Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 3737,
    host: host || '127.0.0.1',
    root,
    autoSync,
    proxy: {
      enabled: proxyEnabled,
      port: Number.isInteger(proxyPort) && proxyPort >= 0 && proxyPort <= 65535 ? proxyPort : 3739,
      upstream: proxyUpstream || 'http://127.0.0.1:3738/v1',
      upstreamExplicit: proxyUpstreamExplicit,
      personaId: proxyPersona || 'default',
      autoExtract: proxyAutoExtract,
    },
  };
}

const opts = parseArgs(process.argv.slice(2));

// 默认伴随拉起透明反代：失败不阻塞 Studio，自动降级并给出切回上游提示
const companion = await startCompanionProxy({
  root: opts.root,
  host: opts.host,
  ...opts.proxy,
});

const studio = createStudioServer({
  root: opts.root,
  host: opts.host,
  port: opts.port,
  autoSync: opts.autoSync,
  getProxyStatus: companion.getStatus,
  setProxyUpstream: companion.setUpstream,
});
const info = await studio.start();

process.stdout.write(`memorycore Studio 已启动：${info.url}\n记忆库根：${studio.root}\n`);
if (companion.status === 'running') {
  process.stdout.write(`伴随透明反代已就绪：${companion.url}  ==>  上游 ${companion.upstream}（角色 ${companion.personaId}）\n`);
} else if (companion.status === 'reused') {
  process.stdout.write(`检测到已有 memorycore 透明反代在运行，直接复用：${companion.url}  ==>  上游 ${companion.upstream}\n`);
} else if (companion.degraded) {
  process.stderr.write(`⚠ [降级警告] ${companion.fallbackHint}\n`);
}
process.stdout.write('按 Ctrl+C 退出\n');

const shutdown = async () => {
  await companion.stop();
  await studio.stop();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
