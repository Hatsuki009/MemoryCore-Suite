// @ts-check
// memory-core / src/ecosystem.mjs —— 记忆核生态清单：组件状态只读探测 + 快捷接入 + 受控一键安装/自动挂载 organs.json
//
// 三条规矩：
//   1. 只读探测：listEcosystem 端口用 TCP 探、目录用 existsSync，绝不 spawn 任何进程。
//   2. 受控执行：executeEcosystemAction 只允许白名单内已建仓组件，使用参数数组调用 git（无 shell 注入），
//      安装可挂载器官后自动安全合并写入 <memoryRoot>/organs.json（保留已有项，绝不覆盖）。
//   3. 仓库声明以各仓库自己的 git remote 为准；未建仓的组件 repo 留 null，前端显示「待建仓」。

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SUPPORTED_CLIENTS, renderClientConfig } from './connect.mjs';
import { clearExternalOrgansCache, organConfigPath } from './organ-host.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

/** 包根：src/ 的上一层。 */
export const PKG_ROOT = resolve(HERE, '..');

/** 生态工作区根：memory-core 与附属组件同级摆放（affect-organ 的 file: 依赖就依赖这个约定）。 */
export const WORKSPACE_ROOT = resolve(PKG_ROOT, '..');

/**
 * @typedef {object} OrganMountSpec
 * @property {string} moduleRel 相对组件根目录的 ESM 入口路径
 * @property {string} exportName 导出的工厂函数名
 */

/**
 * @typedef {object} ComponentSpec
 * @property {string} id
 * @property {string} name
 * @property {string} role
 * @property {string} whenNeeded 一句话说明按需选装场景（给 Studio 与 AI 客户端引导用）
 * @property {string[]} dirs 可能的工作区目录名（第一个是正式名，其余是历史案名）
 * @property {number[]} ports 该组件占用的本机端口
 * @property {string|null} repo GitHub 仓库地址；未建仓为 null
 * @property {'published'|'pending'|'external'} repoState
 * @property {string|null} install 安装命令模板（{repo} {dir} {workspace} 会被替换）
 * @property {string|null} update 更新命令模板
 * @property {OrganMountSpec|null} [organMount] 可经 <memoryRoot>/organs.json 自动挂载时的模块信息
 * @property {string|null} [startCmd] 独立进程型组件的启动提示命令
 * @property {string} note
 */

/** @type {ReadonlyArray<ComponentSpec>} */
export const COMPONENTS = Object.freeze([
  {
    id: 'memory-core',
    name: 'memory-core',
    role: '基础记忆核心（海马体）',
    whenNeeded: '必装基础内核：长期记忆、原话溯源、Studio 控制台（3737）与透明反代（3739）。',
    dirs: ['memory-core', 'memorycore', 'fishmem'],
    ports: [3737, 3739],
    repo: 'https://github.com/Hatsuki009/memory-core',
    repoState: 'published',
    install: 'npm install -g memory-core',
    update: 'npm install -g memory-core@latest',
    organMount: null,
    startCmd: 'npx memory-core',
    note: '3737 Studio 与 organ HTTP，3739 透明反代；本组件自身。',
  },
  {
    id: 'context-governor',
    name: 'context-governor',
    role: '工作记忆与省 Token 编排层（前额叶）',
    whenNeeded: '长对话省 Token / 保 KV Cache / 工具输出去噪去重 / 给 AI 客户端加 MCP 工作记忆时按需安装。',
    dirs: ['context-governor'],
    ports: [3740],
    repo: 'https://github.com/Hatsuki009/context-governor',
    repoState: 'published',
    install: 'git clone {repo} {dir}',
    update: 'git -C {dir} pull --ff-only',
    organMount: null,
    startCmd: 'node {dir}/bin/context-governor.mjs',
    note: '3740 代理与看板（KV Cache 前缀锁死 + 滑动短窗 + 工具去噪去重 + 硬预算兜底），另提供 MCP 工作记忆。',
  },
  {
    id: 'affect-organ',
    name: 'affect-organ',
    role: '情感与关系器官（杏仁核）',
    whenNeeded: '需要 AI 记住情绪波动、关系亲疏并自动把重要经历标注 salience 保护时按需安装（自动挂载 organs.json）。',
    dirs: ['affect-organ'],
    ports: [],
    repo: 'https://github.com/Hatsuki009/affect-organ',
    repoState: 'published',
    install: 'git clone {repo} {dir}',
    update: 'git -C {dir} pull --ff-only',
    organMount: { moduleRel: 'src/affect.mjs', exportName: 'createAffectOrgan' },
    startCmd: null,
    note: '经 <库根>/organs.json 动态挂载到 memory-core，自动评估情感写回 salience 并注入心境块。',
  },
  {
    id: 'corpus-organ',
    name: 'corpus-organ',
    role: '外置知识资料库器官',
    whenNeeded: '需要挂载本地书籍/文档/设定集并按需带行号引用、不污染日常记忆库时按需安装（自动挂载 organs.json）。',
    dirs: ['corpus-organ'],
    ports: [],
    repo: 'https://github.com/Hatsuki009/corpus-organ',
    repoState: 'published',
    install: 'git clone {repo} {dir}',
    update: 'git -C {dir} pull --ff-only',
    organMount: { moduleRel: 'src/organ-adapter.mjs', exportName: 'createCorpusOrgan' },
    startCmd: null,
    note: '三档参与粒度（exclude/summary/full）、带行号引用召回、默认休眠零污染，支持 organs.json 与 MCP 双入口。',
  },
  {
    id: 'magpie',
    name: 'Magpie',
    role: '模型供应商与协议管理',
    whenNeeded: '在 Magpie 桌面端管理账号、模型路由和用量。',
    dirs: ['magpie'],
    ports: [3425],
    repo: null,
    repoState: 'external',
    install: null,
    update: null,
    note: '本机桌面应用，HTTP 入口提供服务状态与模型目录。',
  },
  {
    id: 'modelhub',
    name: 'modelhub',
    role: '会话绑定与兼容网关',
    whenNeeded: '保留已有 DSH、工作区和会话绑定、逻辑别名与本地脱敏。',
    dirs: ['modelhub'],
    ports: [3738],
    repo: 'https://github.com/Hatsuki009/ModelHub',
    repoState: 'published',
    install: 'git clone {repo} {dir}',
    update: 'git -C {dir} pull --ff-only',
    organMount: null,
    startCmd: 'node {dir}/bin/modelhub.mjs',
    note: '3738 多上游别名路由与故障直连降级。',
  },
  {
    id: 'channel-organ',
    name: 'channel-organ',
    role: '通道与多端接入器官',
    whenNeeded: '需要把记忆核接到 QQ / 聊天机器人等多端消息通道时按需安装。',
    dirs: ['channel-organ', 'im-gateway'],
    ports: [3743],
    repo: 'https://github.com/Hatsuki009/channel-organ',
    repoState: 'published',
    install: 'git clone {repo} {dir}',
    update: 'git -C {dir} pull --ff-only',
    organMount: null,
    startCmd: 'node {dir}/bin/im-gateway.mjs',
    note: '独立通道接入外设仓库（替代旧 qq-bridge，负责多端消息接入与桥接）。',
  },
  {
    id: 'strategy-router',
    name: 'strategy-router',
    role: '策略与多手路由中枢',
    whenNeeded: '多执行手并行调度工作台（仓库待建）。',
    dirs: ['strategy-router'],
    ports: [3742],
    repo: null,
    repoState: 'pending',
    install: null,
    update: null,
    organMount: null,
    startCmd: 'node {dir}/bin/strategy-router.mjs',
    note: '3742 单框桌面工作台与多执行手调度（fast-http / deep-http / codex-cli / qoder-cli）；仓库待建。',
  },
  {
    id: 'st-memory-bridge',
    name: 'st-memory-bridge',
    role: 'SillyTavern 示范扩展',
    whenNeeded: 'SillyTavern 酒馆客户端接入示范（仓库待建）。',
    dirs: ['st-memory-bridge'],
    ports: [],
    repo: null,
    repoState: 'pending',
    install: null,
    update: null,
    organMount: null,
    startCmd: null,
    note: '仅通过 /api/v1/organ/* 接入的示范留档；仓库待建，接口已预留。',
  },
]);

/**
 * TCP 探一个本机端口是否有人听。
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function probePort(port, timeoutMs = 300) {
  return new Promise((settle) => {
    const socket = new net.Socket();
    let done = false;
    /** @param {boolean} listening */
    const finish = (listening) => {
      if (done) return;
      done = true;
      socket.destroy();
      settle(listening);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, '127.0.0.1');
  });
}

/**
 * 只读探测一个组件：目录在不在、端口有没有人听。
 * @param {ComponentSpec} spec
 * @returns {Promise<{present:boolean, dir:string|null, ports:Array<{port:number, listening:boolean}>}>}
 */
export async function probeComponent(spec) {
  const dir = spec.dirs.map((d) => join(WORKSPACE_ROOT, d)).find((p) => existsSync(p)) ?? null;
  const ports = await Promise.all(
    spec.ports.map(async (port) => ({ port, listening: await probePort(port) })),
  );
  return { present: dir !== null, dir, ports };
}

/**
 * 列出能一条命令接上的 MCP 客户端（只算配置，绝不写文件）。
 * @param {{dir?: string}} [opts]
 */
export function listConnectClients(opts = {}) {
  const dir = opts.dir || join(PKG_ROOT, 'memory');
  return SUPPORTED_CLIENTS.map((client) => {
    try {
      const rendered = renderClientConfig(client, { dir });
      return {
        client,
        serverName: rendered.serverName,
        command: rendered.entry.command,
        args: rendered.entry.args,
        defaultPath: rendered.defaultPath,
        guide: rendered.guide,
        cli: `npx memory-core connect ${client} --write`,
      };
    } catch (err) {
      return { client, error: String(/** @type {any} */ (err)?.message ?? err) };
    }
  });
}

/**
 * 生成某组件的安装/更新计划。**只返回命令，绝不执行**（接口预留）。
 * @param {string} id
 * @param {string} [action]
 */
export function planGithubAction(id, action = 'install') {
  const spec = COMPONENTS.find((c) => c.id === id);
  if (!spec) {
    return { ok: false, error: `未知组件：${id || '(空)'}。可用：${COMPONENTS.map((c) => c.id).join(', ')}` };
  }
  const kind = action === 'update' ? 'update' : 'install';
  const tpl = kind === 'update' ? spec.update : spec.install;
  if (spec.repoState !== 'published' || !spec.repo || !tpl) {
    return {
      ok: false,
      reserved: true,
      id: spec.id,
      action: kind,
      repo: spec.repo,
      error:
        spec.repoState === 'external'
          ? `${spec.name} 属于外部仓库，只做只读展示，不提供安装/更新动作`
          : `${spec.name} 尚未建仓，GitHub 安装/更新接口已预留`,
    };
  }
  const dir = spec.dirs.map(d => join(WORKSPACE_ROOT, d)).find(existsSync) || join(WORKSPACE_ROOT, spec.dirs[0]);
  const command = tpl
    .replaceAll('{repo}', spec.repo)
    .replaceAll('{dir}', dir)
    .replaceAll('{workspace}', WORKSPACE_ROOT);
  return {
    ok: true,
    reserved: true,
    id: spec.id,
    action: kind,
    repo: spec.repo,
    dir,
    command,
    note: '接口已预留：仅返回计划命令，memory-core 不会替你执行。',
  };
}

/**
 * 读取 <memoryRoot>/organs.json 中已声明的器官启用状态（只读，坏 JSON 优雅返回空表）。
 * @param {string} root
 * @returns {Map<string, boolean>}
 */
export function readOrganMountMap(root) {
  /** @type {Map<string, boolean>} */
  const map = new Map();
  if (!root) return map;
  const cfgPath = organConfigPath(root);
  if (!existsSync(cfgPath)) return map;
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
    const list = Array.isArray(parsed?.organs) ? parsed.organs : [];
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const id = String(item.id || item.name || '').trim();
      if (id) map.set(id, item.enabled !== false);
    }
  } catch {
    // 坏 JSON 不抛错，只读探测优雅降级
  }
  return map;
}

/**
 * 安全写入或启停 <memoryRoot>/organs.json 中的单个外部器官（保留其余器官项，坏 JSON 不覆盖）。
 * @param {string} root
 * @param {ComponentSpec} spec
 * @param {string} compDir
 * @param {boolean} enabled
 * @returns {{ok:boolean, path?:string, enabled?:boolean, error?:string}}
 */
export function setOrganMount(root, spec, compDir, enabled) {
  if (!spec.organMount) {
    return { ok: false, error: `${spec.name} 不是 organs.json 可挂载器官` };
  }
  const absRoot = resolve(root);
  const cfgPath = organConfigPath(absRoot);
  const modulePath = resolve(compDir, spec.organMount.moduleRel);
  if (enabled && !existsSync(modulePath)) {
    return { ok: false, error: `找不到器官入口模块：${modulePath}（请先安装组件）` };
  }
  /** @type {{ organs: Array<Record<string, any>> }} */
  let doc = { organs: [] };
  if (existsSync(cfgPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || (parsed.organs !== undefined && !Array.isArray(parsed.organs))) {
        return { ok: false, error: `${cfgPath} 格式异常（organs 应为数组），已拒绝覆盖` };
      }
      doc = { ...parsed, organs: Array.isArray(parsed.organs) ? [...parsed.organs] : [] };
    } catch (err) {
      return { ok: false, error: `${cfgPath} 不是合法 JSON，已拒绝覆盖：${err instanceof Error ? err.message : String(err)}` };
    }
  }
  const idx = doc.organs.findIndex((o) => o && typeof o === 'object' && String(o.id || o.name || '').trim() === spec.id);
  const entry = {
    ...(idx >= 0 ? doc.organs[idx] : {}),
    id: spec.id,
    enabled,
    module: modulePath,
    export: spec.organMount.exportName,
  };
  if (idx >= 0) doc.organs[idx] = entry;
  else doc.organs.push(entry);

  mkdirSync(absRoot, { recursive: true });
  writeFileSync(cfgPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  clearExternalOrgansCache(absRoot);
  return { ok: true, path: cfgPath, enabled };
}

/**
 * 受控子进程执行（绝不使用 shell: true，防命令注入）。
 * @param {string} bin
 * @param {string[]} args
 * @param {number} [timeoutMs]
 * @returns {Promise<{ok:boolean, code:number|null, stdout:string, stderr:string}>}
 */
function runProcess(bin, args, timeoutMs = 120000) {
  return new Promise((settle) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch { /* ignore */ }
        settle({ ok: false, code: -1, stdout, stderr: `${stderr}\n执行超时（${Math.round(timeoutMs / 1000)}s）`.trim() });
      }
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle({ ok: false, code: -1, stdout, stderr: err.message });
    });
    child.once('exit', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      settle({ ok: code === 0, code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

/**
 * 受控执行生态组件动作：install / update / mount / unmount。
 * 仅允许白名单内已建仓组件；安装可挂载器官时默认自动写入 <memoryRoot>/organs.json。
 * @param {string} id
 * @param {string} action
 * @param {{dir?: string, workspaceRoot?: string, autoMount?: boolean}} [opts]
 */
export async function executeEcosystemAction(id, action = 'install', opts = {}) {
  const spec = COMPONENTS.find((c) => c.id === id);
  if (!spec) {
    return { ok: false, error: `未知组件：${id || '(空)'}` };
  }
  const wsRoot = resolve(opts.workspaceRoot || WORKSPACE_ROOT);
  const memDir = opts.dir ? resolve(opts.dir) : join(PKG_ROOT, 'memory');
  const existingDir = spec.dirs.map((d) => join(wsRoot, d)).find((p) => existsSync(p)) ?? null;
  const targetDir = existingDir || join(wsRoot, spec.dirs[0]);

  if (action === 'mount' || action === 'unmount') {
    if (!spec.organMount) return { ok: false, error: `${spec.name} 不支持 organs.json 挂载` };
    if (action === 'mount' && !existingDir) {
      return { ok: false, error: `${spec.name} 尚未安装，请先点击一键安装` };
    }
    const r = setOrganMount(memDir, spec, targetDir, action === 'mount');
    return { ...r, id: spec.id, action, dir: targetDir };
  }

  if (spec.id === 'memory-core') {
    return {
      ok: true,
      id: spec.id,
      action,
      dir: PKG_ROOT,
      note: 'memory-core 当前已在运行中；如需升级全局包请执行 npm install -g memory-core@latest',
    };
  }

  if (spec.repoState !== 'published' || !spec.repo) {
    return { ok: false, id: spec.id, action, error: `${spec.name} 尚未建仓，暂不可安装` };
  }

  if (action === 'install') {
    let gitResult = { ok: true, code: /** @type {number|null} */ (0), stdout: '', stderr: '' };
    let cloned = false;
    if (!existingDir) {
      mkdirSync(wsRoot, { recursive: true });
      gitResult = await runProcess('git', ['clone', '--depth', '1', `${spec.repo}.git`, targetDir]);
      if (!gitResult.ok) {
        return {
          ok: false,
          id: spec.id,
          action,
          dir: targetDir,
          error: `git clone 失败：${gitResult.stderr || gitResult.stdout || '请确认本机已安装 git 且网络畅通'}`,
        };
      }
      cloned = true;
    }
    let mountResult = null;
    if (spec.organMount && opts.autoMount !== false) {
      mountResult = setOrganMount(memDir, spec, targetDir, true);
    }
    const startCmd = spec.startCmd ? spec.startCmd.replaceAll('{dir}', targetDir) : null;
    return {
      ok: mountResult ? mountResult.ok : true,
      id: spec.id,
      action,
      dir: targetDir,
      cloned,
      alreadyPresent: !cloned,
      mounted: mountResult ? mountResult.ok : false,
      organsConfigPath: mountResult?.path || null,
      startCmd,
      output: [gitResult.stdout, gitResult.stderr].filter(Boolean).join('\n').slice(0, 600),
      error: mountResult && !mountResult.ok ? mountResult.error : undefined,
      note: mountResult?.ok
        ? `已安装并自动挂载到 ${mountResult.path}（即时生效，无需重启）`
        : startCmd
          ? `已安装到 ${targetDir}，启动命令：${startCmd}`
          : `已安装到 ${targetDir}`,
    };
  }

  if (action === 'update') {
    if (!existingDir) {
      return { ok: false, id: spec.id, action, error: `${spec.name} 尚未安装，请先执行安装` };
    }
    if (!existsSync(join(existingDir, '.git'))) {
      return { ok: false, id: spec.id, action, error: '组件由整合仓库管理，请在项目根目录更新' };
    }
    const gitResult = await runProcess('git', ['-C', existingDir, 'pull', '--ff-only']);
    if (!gitResult.ok) {
      return {
        ok: false,
        id: spec.id,
        action,
        dir: existingDir,
        error: `git pull 失败：${gitResult.stderr || gitResult.stdout}`,
      };
    }
    return {
      ok: true,
      id: spec.id,
      action,
      dir: existingDir,
      output: [gitResult.stdout, gitResult.stderr].filter(Boolean).join('\n').slice(0, 600),
      note: `已更新 ${spec.name}`,
    };
  }

  return { ok: false, id: spec.id, action, error: `不支持的动作：${action}` };
}

/**
 * 生态全景：组件状态 + 可接入客户端 + 3 步快速部署进度摘要（Studio 与 MCP 共用单一真相源）。
 * @param {{dir?: string, studioUrl?: string, proxyUrl?: string}} [opts]
 */
export async function listEcosystem(opts = {}) {
  const memDir = opts.dir || join(PKG_ROOT, 'memory');
  const mountMap = readOrganMountMap(memDir);
  const studioUrl = opts.studioUrl || 'http://127.0.0.1:3737/';
  const proxyUrl = opts.proxyUrl || 'http://127.0.0.1:3739/v1';
  const studioPort = Number(new URL(studioUrl).port);
  const proxyPort = Number(new URL(proxyUrl).port);
  const components = await Promise.all(
    COMPONENTS.map(async (spec) => {
      const ports = spec.id === 'memory-core' ? [...new Set([studioPort, proxyPort])] : spec.ports;
      const status = await probeComponent({ ...spec, ports });
      const bundled = Boolean(status.dir && !existsSync(join(status.dir, '.git')) && existsSync(join(WORKSPACE_ROOT, 'sources.json')));
      const mounted = spec.organMount ? mountMap.get(spec.id) === true : false;
      const startCmd = spec.startCmd && status.dir ? spec.startCmd.replaceAll('{dir}', status.dir) : spec.startCmd || null;
      return {
        ...spec,
        ports, bundled,
        organMountable: Boolean(spec.organMount),
        mounted,
        startCmd,
        status,
      };
    }),
  );
  const clients = listConnectClients({ dir: memDir });
  const optionalPublished = components.filter((c) => c.id !== 'memory-core' && c.repoState === 'published');
  const installedOptional = optionalPublished.filter((c) => c.status.present);
  const coreComp = components.find((c) => c.id === 'memory-core');
  const corePorts = coreComp?.status?.ports || [];
  const studioOnline = corePorts.some((p) => p.port === studioPort && p.listening);
  const proxyOnline = corePorts.some((p) => p.port === proxyPort && p.listening);

  const onboarding = {
    studioUrl, proxyUrl,
    memoryDir: resolve(memDir),
    steps: [
      {
        step: 1,
        title: '基础记忆核就绪',
        done: true,
        summary: `Studio ${studioPort} ${studioOnline ? '在线' : '按需启动'} · 透明反代 ${proxyPort} ${proxyOnline ? '在线' : '按需启动'}`,
      },
      {
        step: 2,
        title: '接入 AI 客户端',
        done: false,
        summary: `通过 MCP 接入记忆，或使用代理地址 ${proxyUrl}`,
      },
      {
        step: 3,
        title: '按需选装附属器官',
        done: installedOptional.length > 0,
        summary: `已安装 ${installedOptional.length}/${optionalPublished.length} 个已发布附属组件，可随时在 Studio (${studioUrl}) 或通过 AI 引导按需安装`,
      },
    ],
    recommendedOnDemand: optionalPublished.map((c) => ({
      id: c.id,
      name: c.name,
      role: c.role,
      whenNeeded: c.whenNeeded,
      installed: c.status.present,
      mounted: c.mounted,
      organMountable: c.organMountable,
      online: c.status.ports.some((p) => p.listening),
      installCommand: planGithubAction(c.id, 'install').command || null,
      startCmd: c.startCmd,
    })),
  };

  return { workspaceRoot: WORKSPACE_ROOT, components, clients, onboarding };
}
