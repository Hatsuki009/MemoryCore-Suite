/**
 * src/connect.mjs —— 「一条命令接上」。
 *
 * 这个模块只干三件事：把「怎么起 MCP 服务」算成一条命令、把这条命令翻成各家客户端
 * 认得的配置片段、把片段**不破坏地**并进那个人已有的配置文件里。
 *
 * 三条不退让的规矩（都是踩过的）：
 *
 * 1. **绝不覆盖别人的配置。** 大多数人那份 claude_desktop_config.json 里已经躺着别的
 *    server、主题、快捷键。我们只加自己那一格，别的键原样带回去；写之前留一份 `.bak`。
 *    手一抖把人家的配置吃掉，比这个工具根本没做出来还糟。
 *
 * 2. **读不懂就不动。** 目标文件是坏 JSON 时，唯一正确的动作是停下来告诉人哪一行坏了。
 *    原文件一个字节都不许改 —— 那里面可能有他手写的注释、半截粘贴、别人刚改的内容。
 *
 * 3. **路径一律算成绝对的。** `command: "node"` 在图形界面启动的客户端里经常找不到
 *    （PATH 是空的），所以用 process.execPath；库根同理，相对路径配上不同的 cwd 就是
 *    另一个库 —— 而"我明明记过怎么查不到"十有八九是这么来的。
 */

import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 认得的客户端。顺序也是 `mem connect list` 的打印顺序：先主流 GUI，再编辑器插件，最后通用。 */
export const SUPPORTED_CLIENTS = ['claude', 'cursor', 'windsurf', 'cline', 'claude-code', 'generic'];

/** 配置里那一格的键名。所有客户端都叫这个名字，人换客户端时看到的还是同一个词。 */
const DEFAULT_SERVER_NAME = 'memorycore';

const HERE = dirname(fileURLToPath(import.meta.url));
/** 包根：src/ 的上一层。MCP 入口与默认库根都从它推，不写死任何盘符。 */
const PKG_ROOT = resolve(HERE, '..');
const DEFAULT_MCP_BIN = join(PKG_ROOT, 'bin', 'mem-mcp.mjs');
const DEFAULT_MEMORY_DIR = join(PKG_ROOT, 'memory');

/**
 * 算出一条能直接塞进 MCP 配置的 server 条目。
 *
 * @param {{dir?:string, mcpBinPath?:string}} [opts]
 *   dir：库根（不给就用包里的 memory/）
 *   mcpBinPath：MCP 入口脚本（一般不用给，测试与二次打包时才用得上）
 * @returns {{command:string, args:string[]}}
 */
export function buildMcpEntry(opts = {}) {
  const mcpBinPath = resolve(opts.mcpBinPath || DEFAULT_MCP_BIN);
  const memoryDir = resolve(opts.dir || DEFAULT_MEMORY_DIR);
  // command 用 node 的绝对路径：GUI 客户端启动的子进程常常没有 PATH，
  // 写 "node" 在人自己开的终端里一切正常、在应用里就是起不来。
  return { command: process.execPath, args: [mcpBinPath, '--dir', memoryDir] };
}

/**
 * Claude Desktop 的配置文件位置。三个平台各不相同，而且都要靠环境变量算 ——
 * 写死路径在别人的机器上一定是错的。
 */
function claudeDesktopPath() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json');
}

/** VS Code 系的扩展配置都埋在 User/globalStorage 下面，只是各平台前缀不同。 */
function vscodeUserDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
    return join(appData, 'Code', 'User');
  }
  if (process.platform === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Code', 'User');
  }
  return join(homedir(), '.config', 'Code', 'User');
}

/**
 * 每个客户端的默认配置路径 + 一段「贴哪儿、怎么验」的人话。
 *
 * guide 刻意只写三五行：人这时候手里已经拿着 JSON 了，他要的是"往哪贴"，
 * 不是又一篇教程。凡是版本之间搬过家的（Windsurf、Cline），这里都写明"按你的版本核对"。
 */
const CLIENTS = {
  claude: {
    defaultPath: claudeDesktopPath,
    guide: [
      '把下面这段并进 Claude Desktop 的配置文件，退出应用再重开（它只在启动时读一次）。',
      'Windows 在 %APPDATA%\\Claude\\，macOS 在 ~/Library/Application Support/Claude/。',
      '已有的其他 server 与字段都不会被动到；覆盖前会留一份 .bak。',
      '重开后在对话里问一句「读一下我的记忆」，能答上来就是接好了。',
    ],
  },
  cursor: {
    defaultPath: () => join(homedir(), '.cursor', 'mcp.json'),
    guide: [
      '把下面这段并进 Cursor 的 mcp.json（设置 → MCP → 编辑配置）。',
      '已有内容原样保留，只多一个 memorycore；覆盖前会留一份 .bak。',
      '存盘后回到 Cursor，MCP 面板里 memorycore 显示为已连接即接通。',
    ],
  },
  windsurf: {
    defaultPath: () => join(homedir(), '.codeium', 'windsurf', 'mcp_config.json'),
    guide: [
      '把下面这段并进 Windsurf 的 mcp_config.json（设置 → Cascade → MCP Servers）。',
      '路径按你的版本核对：新版在 ~/.codeium/windsurf/，较早的在 ~/.windsurf/。',
      '存盘后重启 Cascade，工具列表里出现 memorycore 即接通。',
    ],
  },
  cline: {
    defaultPath: () => join(vscodeUserDir(), 'globalStorage', 'saoudrizwan.claude-dev', 'settings', 'cline_mcp_settings.json'),
    guide: [
      '把下面这段并进 Cline 的 cline_mcp_settings.json（Cline 面板 → MCP Servers → 配置）。',
      '路径按你的版本核对：VS Code 系在 User/globalStorage/saoudrizwan.claude-dev/settings/ 下。',
      '存盘即生效，MCP 列表里 memorycore 变成可用就对了。',
    ],
  },
  'claude-code': {
    defaultPath: () => resolve(process.cwd(), '.mcp.json'),
    guide: [
      '在当前项目根目录放一份 .mcp.json（也可以直接加 --write 让这条命令替你写）。',
      '它是项目级配置：这个目录里起的 claude 会多出 memorycore，别处不受影响。',
      '起会话后 /mcp 里能看见 memorycore 就通了。',
    ],
  },
  generic: {
    defaultPath: () => resolve(process.cwd(), 'mcp.json'),
    guide: [
      '把下面这段并进任意支持 MCP 的客户端配置，键名就是 mcpServers。',
      'command 是 node 的绝对路径，args 里带着库根 —— 换机器只改这两处。',
      '不确定路径就加 --write --config-path <你的配置文件>，合并与备份都由它做。',
    ],
  },
};

/**
 * 生成某家客户端要的那份配置。
 *
 * @param {string} client SUPPORTED_CLIENTS 里的一个
 * @param {{dir?:string, mcpBinPath?:string, configPath?:string}} [opts]
 * @returns {{client:string, serverName:string, entry:{command:string,args:string[]},
 *            config:{mcpServers:Record<string,unknown>}, defaultPath:string, guide:string}}
 */
export function renderClientConfig(client, opts = {}) {
  const key = typeof client === 'string' ? client.trim() : '';
  const spec = Object.hasOwn(CLIENTS, key) ? CLIENTS[key] : null;
  if (!spec) {
    // 报错要把可用名单一并给出来：只说"不支持"等于让人去翻文档。
    throw new Error(`未知客户端：${key || '(空)'}。可用：${SUPPORTED_CLIENTS.join(', ')}`);
  }
  const entry = buildMcpEntry(opts);
  const defaultPath = opts.configPath ? resolve(opts.configPath) : resolve(spec.defaultPath());
  return {
    client: key,
    serverName: DEFAULT_SERVER_NAME,
    entry,
    config: { mcpServers: { [DEFAULT_SERVER_NAME]: entry } },
    defaultPath,
    guide: spec.guide.join('\n'),
  };
}

/** 先写临时文件再改名：半截写坏的那一版永远不会落在配置文件的位置上。 */
function writeJsonAtomic(target, data) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(tmp, target);
}

/**
 * 把一条 server 条目**不破坏地**并进配置文件。
 *
 * 行为：
 *   - 文件不存在（连目录也不存在）→ 建目录、写新文件，不写 .bak（没什么可备份的）
 *   - 文件存在 → 解析 → 只覆盖 mcpServers[serverName]，其余键与其他 server 原样保留
 *                  → 覆盖前先 copy 一份 `<文件>.bak`
 *   - 坏 JSON / 顶层不是对象 / 读写失败 → 什么都不动，返回 `{ ok:false, error }`
 *
 * **IO 失败一律不抛**：调用方（CLI）要的是一句能听懂的话和正确的退出码，
 * 不是一段栈。只有参数本身给错了才抛 —— 那是写代码的人的错，不该被吞掉。
 *
 * @param {string} filePath 目标配置文件
 * @param {{command:string,args:string[]}} entry
 * @param {{serverName?:string}} [opts]
 * @returns {{ok:boolean, path:string, backupPath:string|null, preservedServers:string[], error?:string}}
 */
export function mergeMcpConfigFile(filePath, entry, opts = {}) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('mergeMcpConfigFile 需要配置文件路径（非空字符串）');
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error('mergeMcpConfigFile 需要一条 MCP server 条目，形如 { command, args }');
  }
  const target = resolve(filePath);
  const serverName =
    typeof opts.serverName === 'string' && opts.serverName.trim() ? opts.serverName.trim() : DEFAULT_SERVER_NAME;

  // ── 读 ──────────────────────────────────────────────────────
  let base = {};
  let existed = false;
  let raw = '';
  try {
    raw = readFileSync(target, 'utf8');
    existed = true;
  } catch (e) {
    if (e?.code !== 'ENOENT') {
      return {
        ok: false,
        path: target,
        backupPath: null,
        preservedServers: [],
        error: `读不了 ${target}：${e?.message ?? e}。为免覆盖，这次什么都没写。`,
      };
    }
    base = {};
  }

  if (existed) {
    const trimmed = raw.trim();
    if (trimmed) {
      let parsed = null;
      try {
        parsed = JSON.parse(trimmed);
      } catch (e) {
        return {
          ok: false,
          path: target,
          backupPath: null,
          preservedServers: [],
          error: `${target} 不是合法 JSON（${e?.message ?? e}），原文件保持不动。请先修好它，或换一个 --config-path。`,
        };
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {
          ok: false,
          path: target,
          backupPath: null,
          preservedServers: [],
          error: `${target} 的顶层不是一个 JSON 对象，原文件保持不动。`,
        };
      }
      base = parsed;
    }
  }

  // ── 改 ──────────────────────────────────────────────────────
  // mcpServers 不是对象（缺、是 null、被写成数组）时**只换这一格**，别的一概不碰：
  // 那个键坏了，说明不是我们能猜的东西，重建它比带着它写回去更接近人的预期。
  const current = base.mcpServers;
  const servers =
    current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
  const preservedServers = Object.keys(servers).filter((n) => n !== serverName);
  servers[serverName] = { ...entry };
  const next = { ...base, mcpServers: servers };

  // ── 写 ──────────────────────────────────────────────────────
  let backupPath = null;
  try {
    if (existed) {
      backupPath = `${target}.bak`;
      copyFileSync(target, backupPath);
    }
    writeJsonAtomic(target, next);
  } catch (e) {
    return {
      ok: false,
      path: target,
      backupPath,
      preservedServers,
      error: `写不进 ${target}：${e?.message ?? e}${backupPath ? `（原文件已备份在 ${backupPath}）` : ''}`,
    };
  }

  return { ok: true, path: target, backupPath, preservedServers };
}

// ══════════════════════════════════════════════════════════════
// 自检：真的把子进程起起来握一次手（P7-5）
// ══════════════════════════════════════════════════════════════

/**
 * 握手/探测的总时限（毫秒）。
 *
 * 为什么必须有上界：这一段在宿主启动时同步地"等一个子进程回话"，没有上界就是
 * 界面一直转圈而人不知道发生了什么。8 秒对「本机 node 冷启动 + 三个来回」是宽裕的，
 * 超过它说明那条命令真的起不来 —— 这时候一句「超时」比继续等有用得多。
 */
const CONNECT_TIMEOUT_MS = 8000;

/**
 * 自检时声明的 MCP 协议版本。服务端会用它的版本覆盖这一格，
 * 这里给的只是"我按这一版说话"，不是断言服务端必须是这一版。
 */
const CHECK_PROTOCOL_VERSION = '2025-06-18';

/**
 * 真起一次 MCP 服务，握手一遍，回一份体检报告。
 *
 * 为什么必须**真的 spawn**、而不是静态检查那份配置：`mem connect` 生成的那段 JSON
 * 语法上永远是合法的 —— 会坏掉的是它指向的东西：路径打错、包装到一半、
 * 依赖没装、权限不够、node 版本太低。这些在文本里一条都看不出来，
 * 只有"起一次、问一句"才知道。所以这里和宿主用的是**完全同一条命令**（buildMcpEntry），
 * 不另造一份 —— 自检若能过而宿主起不来，那份自检就是假的。
 *
 * 四个来回（按到达顺序、单条线写进 stdin，服务端是串行处理的）：
 *   ① initialize（带 clientInfo，服务端据此回 serverInfo / protocolVersion / instructions）
 *   ② notifications/initialized（notification，**没有 id**，服务端不回包 —— 回了才是协议违规）
 *   ③ tools/list  ④ prompts/list
 *
 * 三条退让（都是"别把诊断本身变成故障"）：
 *   - **永不抛**。任何失败都落成 `{ ok:false, error }`；调用方要的是一行结论，不是栈。
 *   - **不留僵尸**。`finally` 里先关 stdin（服务端靠 stdin 关闭正常退出），
 *     再对还活着的进程补一刀 SIGTERM —— 自检跑完还挂着一个 node 进程是最难查的那种漏。
 *   - **超时兜底**。总时限一处计，子进程不回话也必须给出结论。
 *
 * @param {{dir?:string, mcpBinPath?:string, timeoutMs?:number}} [opts]
 *   dir / mcpBinPath 与 buildMcpEntry 同义；timeoutMs 只给测试用。
 * @returns {Promise<{ok:true, command:string, args:string[], serverInfo:object|null,
 *   protocolVersion:string|null, toolCount:number, tools:string[], promptCount:number,
 *   prompts:string[], hasInstructions:boolean, latencyMs:number}
 *   |{ok:false, error:string, latencyMs:number}>}
 */
export async function checkMcpConnection(opts = {}) {
  const startedAt = Date.now();
  const timeoutMs =
    Number.isFinite(opts?.timeoutMs) && opts.timeoutMs > 0 ? Math.trunc(opts.timeoutMs) : CONNECT_TIMEOUT_MS;
  const elapsed = () => Date.now() - startedAt;

  let entry;
  try {
    entry = buildMcpEntry(opts);
  } catch (e) {
    return { ok: false, error: `算不出启动命令：${e?.message ?? e}`, latencyMs: elapsed() };
  }

  return new Promise((settle) => {
    /** 每个 id 对应哪个方法 —— 报错时要说清"是第几步坏了"。 */
    const METHOD_OF = { 1: 'initialize', 2: 'tools/list', 3: 'prompts/list' };
    const replies = new Map();
    let child = null;
    let done = false;
    let stdoutBuf = '';
    let stderrTail = '';

    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      // 收尾顺序不能换：先关 stdin 让它走正常退出，再补刀。反过来会先把还在写的 stdout 掐掉。
      try {
        child?.stdin?.end();
      } catch {
        /* 管道已断（EPIPE）就没什么可关的 */
      }
      try {
        if (child && child.exitCode === null && child.signalCode === null) child.kill();
      } catch {
        /* 已经没了就算了 */
      }
      settle(result);
    };

    const failWith = (error) => finish({ ok: false, error, latencyMs: elapsed() });

    const timer = setTimeout(() => {
      const missing = Object.keys(METHOD_OF).map(Number).filter((id) => !replies.has(id));
      const why = missing.length ? `没等到 ${missing.map((id) => METHOD_OF[id]).join(' / ')} 的回包` : '回包不完整';
      failWith(`MCP 服务 ${timeoutMs}ms 内没有完成握手：${why}${stderrTail ? `；它自己说：${stderrTail}` : ''}`);
    }, timeoutMs);
    // 定时器不该自己把进程吊住；finish 里会清掉它，这里只是兜底。
    timer.unref?.();

    try {
      child = spawn(entry.command, entry.args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        // Windows 上不给这个，GUI 里起子进程会闪一个黑窗
        windowsHide: true,
      });
    } catch (e) {
      failWith(`起不来子进程（${entry.command}）：${e?.message ?? e}`);
      return;
    }

    child.on('error', (e) => {
      failWith(`起不来子进程（${entry.command}）：${e?.code ?? ''} ${e?.message ?? e}`.trim());
    });

    child.stderr?.on('data', (chunk) => {
      // 只留尾巴：服务端可能刷一堆诊断，全留着没意义，出错时要一句话。
      stderrTail = (stderrTail + String(chunk)).replace(/\s+/g, ' ').trim().slice(-300);
    });
    child.stdin?.on('error', () => {
      // 子进程已经死了再写就是 EPIPE；真正的死因由 'error' / 'exit' 报，别在这里二次误报。
    });

    child.stdout?.on('data', (chunk) => {
      stdoutBuf += String(chunk);
      let nl;
      while ((nl = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, nl).trim();
        stdoutBuf = stdoutBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          // 不是 JSON 的一行（有的服务端会往 stdout 打日志）—— 忽略，别把正常握手判死
          continue;
        }
        if (!msg || typeof msg !== 'object' || !('id' in msg)) continue;
        const id = msg.id;
        if (!Object.hasOwn(METHOD_OF, String(id))) continue;
        if (msg.error) {
          const detail = typeof msg.error?.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
          failWith(`${METHOD_OF[id]} 被服务端拒绝：${detail}`);
          return;
        }
        replies.set(Number(id), msg.result ?? {});
        if (replies.size < Object.keys(METHOD_OF).length) continue;

        const init = replies.get(1) ?? {};
        const tools = Array.isArray(replies.get(2)?.tools) ? replies.get(2).tools : [];
        const prompts = Array.isArray(replies.get(3)?.prompts) ? replies.get(3).prompts : [];
        if (!tools.length) {
          failWith('握手通了但 tools/list 是空的：宿主接上去一个工具也用不了');
          return;
        }
        finish({
          ok: true,
          command: entry.command,
          args: entry.args,
          serverInfo: init.serverInfo ?? null,
          protocolVersion: typeof init.protocolVersion === 'string' ? init.protocolVersion : null,
          toolCount: tools.length,
          tools: tools.map((t) => (typeof t?.name === 'string' ? t.name : String(t))),
          promptCount: prompts.length,
          prompts: prompts.map((p) => (typeof p?.name === 'string' ? p.name : String(p))),
          hasInstructions: typeof init.instructions === 'string' && init.instructions.trim() !== '',
          latencyMs: elapsed(),
        });
      }
    });

    child.on('exit', (code, signal) => {
      // 没等齐就退了：这是最典型的那类故障（路径错 → node 报 MODULE_NOT_FOUND 后退出）。
      if (done) return;
      failWith(
        `MCP 服务在握手完成前退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`
        + `${stderrTail ? `：${stderrTail}` : ''}`,
      );
    });

    const requests = [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: CHECK_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'memorycore-connect-check', version: '1' },
        },
      },
      // notification 不能带 id —— 带了服务端就会回包，宿主会把一次正常握手判成协议违规。
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'prompts/list' },
    ];
    try {
      child.stdin.write(requests.map((r) => `${JSON.stringify(r)}\n`).join(''));
    } catch (e) {
      failWith(`写不进子进程的 stdin：${e?.message ?? e}`);
    }
  });
}
