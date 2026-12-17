// @ts-check
// memory-core / src/extension-hub.mjs —— 统一扩展托管与反向代理入口（/ext/<id>/* 与 /api/v1/extensions）
//
// 职责：在不污染 memory-core 核心记忆逻辑、不膨胀 studio.mjs / ui/index.html 的前提下，
// 将独立外设（如 im-gateway Bot 通道中心）统一挂载到 MemoryCore Studio（3737）下，
// 让用户通过「一个核心入口」完成启停与可视化管理。

import { spawn } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_IM_GATEWAY_DIR = path.resolve(REPO_ROOT, '..', 'im-gateway');
const DEFAULT_IM_GATEWAY_PORT = Number(process.env.IM_GATEWAY_PORT || 3743);

/**
 * 探测本地回环扩展是否在线。
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function probeLoopback(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/health', timeout: 800 }, (res) => {
      res.resume();
      resolve(res.statusCode === 200);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
  });
}

/**
 * 将请求透明反代到本机回环扩展端口。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} targetPort
 * @param {string} targetPath
 */
function proxyToExtension(req, res, targetPort, targetPath) {
  return new Promise((resolve) => {
    const headers = { ...req.headers, host: `127.0.0.1:${targetPort}` };
    const upstream = http.request(
      {
        host: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: targetPath,
        headers,
      },
      (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers);
        upRes.pipe(res);
        upRes.on('end', () => resolve(true));
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) {
        if (targetPath === '/' || targetPath.startsWith('/?')) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Bot 通道中心未启动</title>
<style>body{margin:0;background:#0d1117;color:#e6edf3;font-family:-apple-system,"Microsoft YaHei",sans-serif;display:grid;place-items:center;min-height:100vh}
.box{background:#161b22;border:1px solid #2b3340;border-radius:14px;padding:24px 28px;max-width:460px;text-align:center}
button{background:#58a6ff;color:#0d1117;border:none;border-radius:8px;padding:8px 16px;font-weight:700;cursor:pointer;margin-top:12px}
a{color:#8b949e;display:inline-block;margin-top:14px;font-size:12px;text-decoration:none}</style></head>
<body><div class="box"><h3>🤖 Bot 通道服务（im-gateway）尚未启动</h3>
<p style="font-size:13px;color:#8b949e">点击下方按钮由 MemoryCore 一键拉起并自动进入可视化配置面板。</p>
<button id="startBtn">一键启动 Bot 通道中心</button>
<div id="msg" style="margin-top:10px;font-size:12px;color:#8b949e"></div>
<a href="/">← 返回 MemoryCore Studio</a></div>
<script>document.getElementById('startBtn').onclick=async()=>{const m=document.getElementById('msg');m.textContent='正在拉起 im-gateway…';
const r=await fetch('/api/v1/extensions/im-gateway/start',{method:'POST'}).then(x=>x.json()).catch(e=>({ok:false,error:String(e)}));
if(r.ok){m.textContent='已启动，正在进入控制台…';setTimeout(()=>location.reload(),900);}else{m.textContent='启动失败：'+(r.error||'未知错误');}};</script></body></html>`);
        } else {
          res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: 'im-gateway 未启动，请在 MemoryCore Studio 中一键启动' }));
        }
      }
      resolve(true);
    });
    req.pipe(upstream);
  });
}

/**
 * 处理 `/api/v1/extensions*` 与 `/ext/im-gateway*` 统一托管路由。
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {{
 *   method: string,
 *   pathname: string,
 *   url: URL,
 *   sendJson: (res: import('node:http').ServerResponse, status: number, body: Record<string, any>) => void,
 * }} ctx
 * @returns {Promise<boolean>}
 */
export async function handleExtensionHub(req, res, ctx) {
  const { method, pathname, url, sendJson } = ctx;

  if (method === 'GET' && pathname === '/api/v1/extensions') {
    const installed = existsSync(path.join(DEFAULT_IM_GATEWAY_DIR, 'bin', 'im-gateway.mjs'));
    const online = installed ? await probeLoopback(DEFAULT_IM_GATEWAY_PORT) : false;
    sendJson(res, 200, {
      ok: true,
      extensions: [
        {
          id: 'im-gateway',
          name: 'Bot 通道中心（QQ 官方 / 微信 iLink）',
          installed,
          online,
          entryUrl: '/ext/im-gateway/',
        },
      ],
    });
    return true;
  }

  if (method === 'POST' && pathname === '/api/v1/extensions/im-gateway/start') {
    const binPath = path.join(DEFAULT_IM_GATEWAY_DIR, 'bin', 'im-gateway.mjs');
    if (!existsSync(binPath)) {
      sendJson(res, 404, { ok: false, error: `未找到 im-gateway 安装目录：${DEFAULT_IM_GATEWAY_DIR}` });
      return true;
    }
    if (await probeLoopback(DEFAULT_IM_GATEWAY_PORT)) {
      sendJson(res, 200, { ok: true, alreadyRunning: true, entryUrl: '/ext/im-gateway/' });
      return true;
    }
    const cfgPath = path.join(DEFAULT_IM_GATEWAY_DIR, 'config.json');
    const examplePath = path.join(DEFAULT_IM_GATEWAY_DIR, 'config.example.json');
    if (!existsSync(cfgPath) && existsSync(examplePath)) {
      copyFileSync(examplePath, cfgPath);
    }
    const child = spawn(process.execPath, [binPath], {
      cwd: DEFAULT_IM_GATEWAY_DIR,
      detached: process.platform !== 'win32',
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    sendJson(res, 200, { ok: true, pid: child.pid, entryUrl: '/ext/im-gateway/' });
    return true;
  }

  if (pathname === '/ext/im-gateway') {
    res.writeHead(302, { location: '/ext/im-gateway/' });
    res.end();
    return true;
  }

  if (pathname.startsWith('/ext/im-gateway/')) {
    const subPath = pathname.slice('/ext/im-gateway'.length) + (url.search || '');
    await proxyToExtension(req, res, DEFAULT_IM_GATEWAY_PORT, subPath || '/');
    return true;
  }

  return false;
}
