// @ts-check
// memory-core / src/organ-host.mjs —— 可选外部器官动态挂载宿主
//
// 职责：
//   在不污染基础核心零依赖边界的前提下，按 `<memoryRoot>/organs.json` 动态挂载外部器官
//   （例如独立的 `affect-organ` 情感与关系状态器官）：
//   1. 记忆写入后自动通知外部器官（如自动评估情感并写回 `salience`）；
//   2. 上下文组装时自动收集外部器官的极简状态提示块（如 `【当前心境与关系】`）；
//   3. 任何外部器官加载或运行异常均彻底隔离，绝不阻塞日常聊天与检索主流程。

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { openMemoryOrgan } from './organ.mjs';

/**
 * @typedef {{
 *   id: string,
 *   modulePath: string,
 *   instance: Record<string, any>,
 * }} LoadedOrgan
 */

/** @type {Map<string, { mtimeMs: number, organs: LoadedOrgan[], errors: Array<{ id: string, error: string }> }>} */
const cacheByRoot = new Map();

/**
 * 返回某记忆库下的外部器官配置文件路径。
 * @param {string} root
 */
export function organConfigPath(root) {
  return path.join(path.resolve(root), 'organs.json');
}

/**
 * 安全释放一组已加载器官。
 * @param {LoadedOrgan[]} organs
 */
function detachAll(organs) {
  for (const entry of organs) {
    try {
      entry.instance?.detach?.();
    } catch {
      /* 卸载异常静默忽略 */
    }
  }
}

/**
 * 清理指定（或全部）记忆库的外部器官缓存（供测试或热重载使用）。
 * 生产调用点：`/m status` 显式状态查询前强制丢缓存再读盘，
 * 保证用户看到的是磁盘上真实的 organs.json 与器官模块，而非 mtime 判定遗漏的旧实例。
 * @param {string} [root]
 */
export function clearExternalOrgansCache(root) {
  if (root) {
    const key = path.resolve(root);
    const hit = cacheByRoot.get(key);
    if (hit) detachAll(hit.organs);
    cacheByRoot.delete(key);
    return;
  }
  for (const hit of cacheByRoot.values()) detachAll(hit.organs);
  cacheByRoot.clear();
}

/**
 * 懒加载并按 `organs.json` 的 `mtimeMs` 缓存外部器官实例。
 * 未配置 `organs.json` 时零开销返回空列表。
 * @param {string} root
 */
export async function ensureExternalOrgans(root) {
  const absRoot = path.resolve(root);
  const cfgPath = organConfigPath(absRoot);
  if (!fs.existsSync(cfgPath)) {
    const prev = cacheByRoot.get(absRoot);
    if (prev) {
      detachAll(prev.organs);
      cacheByRoot.delete(absRoot);
    }
    return { organs: /** @type {LoadedOrgan[]} */ ([]), errors: /** @type {Array<{ id: string, error: string }>} */ ([]) };
  }

  let mtimeMs = 0;
  try {
    mtimeMs = fs.statSync(cfgPath).mtimeMs;
  } catch {
    return { organs: /** @type {LoadedOrgan[]} */ ([]), errors: /** @type {Array<{ id: string, error: string }>} */ ([]) };
  }

  const cached = cacheByRoot.get(absRoot);
  if (cached && cached.mtimeMs === mtimeMs) {
    return { organs: cached.organs, errors: cached.errors };
  }
  if (cached) detachAll(cached.organs);

  /** @type {LoadedOrgan[]} */
  const organs = [];
  /** @type {Array<{ id: string, error: string }>} */
  const errors = [];

  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    errors.push({ id: 'organs.json', error: err instanceof Error ? err.message : String(err) });
    cacheByRoot.set(absRoot, { mtimeMs, organs, errors });
    return { organs, errors };
  }

  const list = Array.isArray(parsed?.organs) ? parsed.organs : [];
  if (!list.length) {
    cacheByRoot.set(absRoot, { mtimeMs, organs, errors });
    return { organs, errors };
  }

  const organHandle = openMemoryOrgan(absRoot);
  for (const spec of list) {
    if (!spec || typeof spec !== 'object' || spec.enabled === false) continue;
    const id = String(spec.id || spec.name || 'organ').trim() || 'organ';
    const rawMod = String(spec.module || '').trim();
    if (!rawMod) {
      errors.push({ id, error: '缺少 module 路径' });
      continue;
    }
    const modulePath = path.isAbsolute(rawMod) ? rawMod : path.resolve(absRoot, rawMod);
    if (!fs.existsSync(modulePath)) {
      errors.push({ id, error: `找不到外部器官模块：${modulePath}` });
      continue;
    }
    try {
      const mod = await import(pathToFileURL(modulePath).href);
      const exportName = typeof spec.export === 'string' && spec.export.trim() ? spec.export.trim() : '';
      const factory =
        (exportName && typeof mod[exportName] === 'function' ? mod[exportName] : null)
        || (typeof mod.createAffectOrgan === 'function' ? mod.createAffectOrgan : null)
        || (typeof mod.createOrgan === 'function' ? mod.createOrgan : null)
        || (typeof mod.default === 'function' ? mod.default : null);
      if (!factory) {
        errors.push({ id, error: `模块未导出可用的器官工厂函数（${exportName || 'createAffectOrgan/createOrgan/default'}）` });
        continue;
      }
      const rawStateDir = typeof spec.stateDir === 'string' && spec.stateDir.trim()
        ? spec.stateDir.trim()
        : path.join('organs-state', id);
      const stateDir = path.isAbsolute(rawStateDir) ? rawStateDir : path.resolve(absRoot, rawStateDir);
      const extraOpts = spec.options && typeof spec.options === 'object' ? spec.options : {};
      const instance = factory({
        ...extraOpts,
        organ: organHandle,
        stateDir,
      });
      if (instance && typeof instance.attach === 'function') {
        instance.attach();
      }
      organs.push({ id, modulePath, instance });
    } catch (err) {
      errors.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  cacheByRoot.set(absRoot, { mtimeMs, organs, errors });
  return { organs, errors };
}

/**
 * 记忆写入后通知所有已挂载的外部器官（如自动评估情感并写回 `salience`）。
 * 任何器官报错均独立吞掉，绝不干扰主流程。
 * @param {string} root
 * @param {{
 *   id: string,
 *   personaId?: string,
 *   kind?: string,
 *   text: string,
 *   evidenceRefs?: any[],
 *   tags?: string[],
 *   source?: string,
 * }} evt
 */
export async function notifyExternalOrgansWrite(root, evt) {
  if (!evt || !evt.id || !evt.text) return [];
  const { organs } = await ensureExternalOrgans(root);
  if (!organs.length) return [];
  const results = [];
  for (const { id, instance } of organs) {
    try {
      const fn =
        typeof instance?.processMemoryEvent === 'function'
          ? instance.processMemoryEvent
          : typeof instance?.onMemoryWrite === 'function'
            ? instance.onMemoryWrite
            : null;
      if (!fn) continue;
      const out = await fn(evt);
      results.push({ id, ok: true, result: out });
    } catch (err) {
      results.push({ id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

/**
 * 收集所有已挂载外部器官的上下文提示块（如 `【当前心境与关系】`）。
 * @param {string} root
 * @param {string} [personaId='default']
 */
export async function collectExternalOrganPrompts(root, personaId = 'default') {
  const { organs } = await ensureExternalOrgans(root);
  if (!organs.length) return '';
  const blocks = [];
  for (const { instance } of organs) {
    try {
      const fn =
        typeof instance?.buildAffectPrompt === 'function'
          ? instance.buildAffectPrompt
          : typeof instance?.buildPrompt === 'function'
            ? instance.buildPrompt
            : null;
      if (!fn) continue;
      const block = await fn(personaId);
      if (typeof block === 'string' && block.trim()) {
        blocks.push(block.trim());
      }
    } catch {
      /* 单器官提示生成失败时静默跳过 */
    }
  }
  return blocks.join('\n\n');
}

/**
 * 读取当前挂载的外部器官状态摘要（供 `/mark status` 与诊断使用）。
 * @param {string} root
 * @param {string} [personaId='default']
 */
export async function inspectExternalOrgans(root, personaId = 'default') {
  const { organs, errors } = await ensureExternalOrgans(root);
  const items = [];
  for (const { id, modulePath, instance } of organs) {
    let state = null;
    let prompt = '';
    try {
      if (typeof instance?.getState === 'function') state = instance.getState(personaId);
    } catch {
      state = null;
    }
    try {
      if (typeof instance?.buildAffectPrompt === 'function') prompt = String(instance.buildAffectPrompt(personaId) || '').trim();
      else if (typeof instance?.buildPrompt === 'function') prompt = String(instance.buildPrompt(personaId) || '').trim();
    } catch {
      prompt = '';
    }
    items.push({ id, modulePath, state, prompt });
  }
  return { organs: items, errors };
}
