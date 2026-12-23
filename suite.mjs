import { handleResponsesCommand } from './memorycore/adapters/codex-memorycore-adapter/server.mjs';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { initMemory } from './memorycore/src/init.mjs';
import { createMemoryProxy } from './memorycore/src/proxy.mjs';
import { PROXY_UPSTREAM_PRESETS } from './memorycore/src/proxy-upstream.mjs';
import { createStudioServer } from './memorycore/src/studio.mjs';

const host = '127.0.0.1';
const studioHost = process.env.ALLOW_LAN_HTTP_DEV === '1' ? '0.0.0.0' : host;
const defaultRoot = fileURLToPath(new URL('./memorycore/memory', import.meta.url));

export async function startSuite({ port = 3737, root = defaultRoot, upstream } = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效的 Studio 端口');
  if (port > 0) {
    const existing = await fetch(`http://${host}:${port}/api/ping`, {
      signal: AbortSignal.timeout(1200), redirect: 'error',
    }).catch(() => null);
    if (existing) {
      const status = await existing.json().catch(() => null);
      if (existing.ok && status?.service === 'memorycore-studio' && status.ok) {
        return { reused: true, url: `http://${host}:${port}/` };
      }
      throw new Error(`端口 ${port} 已由其他服务占用`);
    }
  }

  const result = initMemory({ dir: root });
  if (!result.ok) throw new Error(result.error);
  const proxy = createMemoryProxy({
    root, host, port, autoExtract: false,
    upstream: upstream || PROXY_UPSTREAM_PRESETS.magpie,
    respectPersistedUpstream: !upstream,
    watchUpstreamFile: !upstream,
    onResponses(req, res, raw) {
      return handleResponsesCommand({
        res,
        memorycoreUrl: 'http://' + host + ':' + studio.server.address().port,
        memorycoreSession: req.headers['x-memorycore-session'] || process.env.ADAPTER_MEMORYCORE_SESSION || 'proxy-default',
      }, raw);
    },
  });
  const studio = createStudioServer({
    root, host: studioHost, port, autoSync: false, sharedProxy: proxy,
    getProxyStatus() {
      const actualPort = studio.server.address()?.port ?? port;
      return {
        ok: true, status: 'running', shared: true, host, port: actualPort,
        url: `http://${host}:${actualPort}/v1`, ...proxy.getUpstream(),
      };
    },
    setProxyUpstream: proxy.setUpstream,
  });
  const info = await studio.start();
  return {
    ...info, reused: false,
    async stop() {
      await studio.stop();
      await proxy.stop();
    },
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const instance = await startSuite({
    port: Number(process.env.MEMORYCORE_PORT || 3737),
    root: process.env.MEMORYCORE_DIR || defaultRoot,
    upstream: process.env.MEMORYCORE_UPSTREAM?.trim(),
  });
  if (instance.reused) {
    console.log('复用已运行的 Studio', instance.url, '本机项目入口', fileURLToPath(new URL('./入口.html', import.meta.url)));
  } else {
    console.log('MemoryCore Studio', instance.url, '模型代理', instance.url + '/v1');
    process.once('SIGINT', instance.stop);
    process.once('SIGTERM', instance.stop);
  }
}
