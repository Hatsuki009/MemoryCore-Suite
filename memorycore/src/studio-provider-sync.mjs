import { readJsonBody, sendJson } from './studio-http.mjs';

// Existing integrations can still request explicit imports. Studio does not invoke them on startup.
export async function syncProviders({ req, res, pathname, root, fetchFn, loadProviders, saveProviders, publicProvider }) {
  if (pathname === '/api/providers/sync-modelhub') {
    const body = await readJsonBody(req);
    const hubBase = String(body.hubUrl || 'http://127.0.0.1:3738').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hubBase)) {
      sendJson(res, 400, { ok: false, error: '仅允许对接本机 ModelHub 地址（如 http://127.0.0.1:3738）' });
      return;
    }
    let catData = null;
    try {
      const r = await fetchFn(`${hubBase}/api/catalog`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      catData = await r.json();
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: `未能连接本地 ModelHub（${hubBase}）：${err?.message || err}。请先启动桌面「ModelHub 网关」快捷方式。`,
      });
      return;
    }
    const aliases = Array.isArray(catData?.aliases)
      ? catData.aliases.filter((a) => a && a.enabled !== false && a.id)
      : [];
    const gatewayUrl = String(catData?.gatewayUrl || `${hubBase}/v1`);
    const list = loadProviders(root);
    const synced = [];
    const targetAliases = aliases.length
      ? aliases
      : [{ id: 'chat-fast', name: '日常快聊' }];
    for (const a of targetAliases) {
      const id = `modelhub-${a.id}`;
      const idx = list.findIndex((p) => p.id === id);
      const prev = idx >= 0 ? list[idx] : {};
      const item = {
        id,
        name: `ModelHub · ${a.name || a.id}`,
        baseUrl: gatewayUrl,
        model: a.id,
        apiKey: 'mh-memorycore-studio',
        temperature: prev.temperature ?? 0.7,
        systemPrompt: prev.systemPrompt ?? '',
      };
      if (idx >= 0) list[idx] = item;
      else list.unshift(item);
      synced.push(item.id);
    }
    saveProviders(root, list);
    sendJson(res, 200, {
      ok: true,
      hubUrl: hubBase,
      gatewayUrl,
      synced,
      providers: list.map(publicProvider),
    });
    return;
  }
  if (pathname === '/api/providers/sync-magpie') {
    const body = await readJsonBody(req);
    const magpieBase = String(body.magpieUrl || 'http://127.0.0.1:3425').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(magpieBase)) {
      sendJson(res, 400, { ok: false, error: '仅允许对接本机 Magpie 地址（如 http://127.0.0.1:3425）' });
      return;
    }
    let modelsData = null;
    try {
      const r = await fetchFn(`${magpieBase}/v1/models`, { signal: AbortSignal.timeout(4000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      modelsData = await r.json();
    } catch (err) {
      sendJson(res, 502, {
        ok: false,
        error: `未能连接本地 Magpie（${magpieBase}）：${err?.message || err}。请先启动 Magpie。`,
      });
      return;
    }
    const allIds = Array.isArray(modelsData?.data)
      ? modelsData.data.map((m) => String(m?.id ?? '').trim()).filter(Boolean)
      : [];
    // 过滤掉 memorycore-* 自身反代，防止 Studio 直连 Magpie 时套娃；优先收口非 memorycore 路由组与精选 auto/ 池
    const safeIds = allIds.filter((id) => !/^memorycore[-/]/i.test(id) && !/^group\/(qq-chat|dafayu|tobs-)/i.test(id));
    const groups = safeIds.filter((id) => id.startsWith('group/'));
    const autos = safeIds.filter((id) => id.startsWith('auto/')).slice(0, 8);
    const picked = [...new Set([...groups, ...autos])];
    if (!picked.length && safeIds.length) picked.push(...safeIds.slice(0, 6));
    if (!picked.length) picked.push('group/dsh');

    const gatewayUrl = `${magpieBase}/v1`;
    const list = loadProviders(root);
    const synced = [];
    for (const modelId of picked) {
      const slug = modelId.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
      const id = `magpie-${slug}`;
      const idx = list.findIndex((p) => p.id === id);
      const prev = idx >= 0 ? list[idx] : {};
      const item = {
        id,
        name: `Magpie · ${modelId}`,
        baseUrl: gatewayUrl,
        model: modelId,
        apiKey: String(body.apiKey ?? prev.apiKey ?? 'magpie-local').trim() || 'magpie-local',
        temperature: prev.temperature ?? 0.7,
        systemPrompt: prev.systemPrompt ?? '',
      };
      if (idx >= 0) list[idx] = item;
      else list.unshift(item);
      synced.push(item.id);
    }
    saveProviders(root, list);
    sendJson(res, 200, {
      ok: true,
      magpieUrl: magpieBase,
      gatewayUrl,
      totalFound: allIds.length,
      synced,
      providers: list.map(publicProvider),
    });
    return;
  }
}
