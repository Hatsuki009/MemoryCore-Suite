#!/usr/bin/env node
// memorycore/bin/mem-proxy.mjs —— 透明记忆反代的命令行入口
//
// 用户只需要改一处：把客户端的 Base URL 指向这个服务。
// 其余（Key、模型名、参数、流式开关）一概不动。
//
// 用法：
//   node bin/mem-proxy.mjs --upstream http://127.0.0.1:3738/v1 [--port 3739] [--host 127.0.0.1]
//                          [--dir <库根>] [--persona default] [--session proxy-default]
//
// 只绑本机回环是刻意的：代理手里有明文 API Key，也有本地记忆库的读写权。

import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMemoryProxy } from '../src/proxy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');

const HELP = `memorycore 透明记忆反代 —— 客户端只改 Base URL，别的一个字不用动

用法：
  mem-proxy --upstream <上游基址> [选项]

必填：
  --upstream <url>    上游 OpenAI 兼容接口的基址
                      例：http://127.0.0.1:3738/v1     （本地模型网关）
                      例：https://api.deepseek.com/v1  （云端）

选项：
  --port <号>         本地监听端口，缺省 3739。填 0 走随机端口
  --host <地址>       绑定地址，缺省 127.0.0.1。**默认只给本机用**；
                      填 0.0.0.0 等于把明文 Key 和本地记忆一起放到局域网上，别随手改
  --dir <库根>        记忆库根目录。缺省读环境变量 MEMORYCORE_DIR，再缺省 <包根>/memory
  --persona <id>      记忆归属角色，缺省 default
  --session <id>      缺省归属会话，缺省 proxy-default（客户端可用 x-memorycore-session 头覆盖）

自动蒸馏（满 N 轮静默抽一次记忆，全程旁路，不挡回复）：
  --no-auto-extract   关掉自动蒸馏。只做注入，不写新记忆
  --extract-every <N> 每攒满 N 轮抽一次，缺省 4。填 1 就是每轮都抽（更贵）
  --extract-model <模型名>
                      抽取用的模型。缺省沿用客户端当轮请求里的模型名；
                      蒸馏是廉价活，建议填个便宜的
  -h, --help          显示这段帮助

环境变量（不想写参数就用它）：
  MEMORYCORE_UPSTREAM    等同 --upstream
  MEMORYCORE_DIR         等同 --dir
  MEMORYCORE_PROXY_PORT  等同 --port

启动后：
  把客户端的 Base URL 改成 http://127.0.0.1:3739/v1 ，Key 和模型名照旧填。
  在任意聊天框里直接发 \`/persona\` 查看角色、发 \`/persona <id>\` 热切角色（0 Token 拦截）。
  想确认它在跑：curl http://127.0.0.1:3739/health

怎么关掉它：
  Ctrl+C 即可。代理不装服务、不开机自启、不写任何状态文件。
`;

/** 打印帮助并退出。 */
function printHelp() {
  process.stdout.write(HELP);
  process.exit(0);
}

/** 喊一句人话错误再退非零。**不打印原始异常堆栈** —— 用户要的是「哪儿错了」。 */
function die(msg, code = 1) {
  process.stderr.write(`mem-proxy：${msg}\n`);
  process.stderr.write('加 --help 看完整用法。\n');
  process.exit(code);
}

function parseArgs(argv) {
  const out = {
    upstream: '',
    port: null,
    host: '127.0.0.1',
    dir: '',
    persona: 'default',
    session: 'proxy-default',
    autoExtract: true,
    extractEvery: null,
    extractModel: '',
  };

  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? '');
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const inline = a.startsWith('--') && eq > 0 ? a.slice(eq + 1) : null;
    const take = () => (inline !== null ? inline : String(argv[++i] ?? ''));

    if (flag === '--help' || flag === '-h') printHelp();
    else if (flag === '--upstream' || flag === '-u') out.upstream = take().trim();
    else if (flag === '--port' || flag === '-p') out.port = take().trim();
    else if (flag === '--host') out.host = take().trim();
    else if (flag === '--dir' || flag === '-d') out.dir = take().trim();
    else if (flag === '--persona') out.persona = take().trim();
    else if (flag === '--session') out.session = take().trim();
    // 开关型参数不取值：写成 --no-auto-extract 或 --no-auto-extract=1 都认
    else if (flag === '--no-auto-extract') out.autoExtract = inline === null ? false : !/^(1|true|yes|on)$/i.test(inline);
    else if (flag === '--extract-every') out.extractEvery = take().trim();
    else if (flag === '--extract-model') out.extractModel = take().trim();
    else if (flag) die(`不认识这个参数：${a}`);
  }

  return out;
}

const args = parseArgs(process.argv.slice(2));

// 上游：参数 > 环境变量。都没有就报人话，不要闷着头启动一个转发到空气的代理。
const upstream = args.upstream || String(process.env.MEMORYCORE_UPSTREAM ?? '').trim();
if (!upstream) {
  die(
    '缺少 --upstream。\n'
    + '代理得知道把请求转给谁 —— 本地网关就写 http://127.0.0.1:3738/v1，'
    + '云端就写 https://api.deepseek.com/v1',
  );
}
if (!/^https?:\/\//i.test(upstream)) {
  die(`--upstream 要带协议头，比如 http://127.0.0.1:3738/v1（当前拿到的是「${upstream}」）`);
}

// 端口：参数 > 环境变量 > 缺省 3739
const portRaw = args.port !== null && args.port !== '' ? args.port : String(process.env.MEMORYCORE_PROXY_PORT ?? '').trim();
let port = 3739;
if (portRaw !== '') {
  const n = Number(portRaw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) die(`--port 要填 0 到 65535 之间的整数（当前拿到的是「${portRaw}」）`);
  port = n;
}

// 抽取节流：参数 > 缺省 4 轮
let extractEvery = 4;
if (args.extractEvery !== null && args.extractEvery !== '') {
  const n = Number(args.extractEvery);
  if (!Number.isInteger(n) || n < 1) die(`--extract-every 要填 ≥1 的整数（当前拿到的是「${args.extractEvery}」）`);
  extractEvery = n;
}

// 库根：参数 > 环境变量 > <包根>/memory
const root = args.dir
  ? resolve(args.dir)
  : String(process.env.MEMORYCORE_DIR ?? '').trim()
    ? resolve(String(process.env.MEMORYCORE_DIR).trim())
    : join(PKG_ROOT, 'memory');

const host = args.host || '127.0.0.1';

let proxy;
try {
  proxy = createMemoryProxy({
    root,
    upstream,
    host,
    port,
    defaultSessionId: args.session || 'proxy-default',
    defaultPersonaId: args.persona || 'default',
    autoExtract: args.autoExtract,
    extractEveryTurns: extractEvery,
    extractModel: args.extractModel || '',
  });
} catch (e) {
  die(`启动失败：${e?.message ?? String(e)}`);
}

let info;
try {
  info = await proxy.start();
} catch (e) {
  const code = e?.code;
  if (code === 'EADDRINUSE') die(`端口 ${port} 被占用了。换一个：--port 3740`);
  if (code === 'EACCES') die(`没有权限绑定 ${host}:${port}。换个高位端口试试`);
  die(`监听失败：${e?.message ?? String(e)}`);
}

process.stdout.write(
  `memorycore 记忆反代已启动：${info.url}\n`
  + `上游：${upstream}\n`
  + `记忆库根：${proxy.root}\n`
  + (args.autoExtract
    ? `自动蒸馏：开 · 每攒满 ${extractEvery} 轮旁路抽一次${args.extractModel ? `（模型 ${args.extractModel}）` : '（沿用当轮模型）'}\n`
    : '自动蒸馏：关 · 只注入，不写新记忆\n')
  + `会话：${args.session || 'proxy-default'} · 角色：${args.persona || 'default'}\n`
  + '\n'
  + `把客户端的 Base URL 改成 ${info.url}/v1 —— Key 和模型名照旧填，别的都不用改。\n`
  + `自检：curl ${info.url}/health\n`
  + '按 Ctrl+C 退出\n',
);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    await proxy.stop();
    process.exit(0);
  });
}
