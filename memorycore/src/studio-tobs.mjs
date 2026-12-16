import {
  defaultTobsDir,
  disableModelHubTakeover,
  enableModelHubTakeover,
  readTobsSyncState,
  scanTobsBots,
  syncAllTobsBots,
  syncTobsBot,
} from './tobs-sync.mjs';
import { readJsonBody, sendJson } from './studio-http.mjs';

export async function handleTobs({ req, res, url, method, root }) {
  const { pathname } = url;
  // tobs (botharness) Bot 自动扫描、角色同步与 ModelHub 零侵入接管
  if (method === 'GET' && pathname === '/api/tobs/scan') {
    const tobsDir = url.searchParams.get('tobsDir') || defaultTobsDir();
    const modelhubUrl = url.searchParams.get('modelhubUrl') || undefined;
    const proxyUrl = url.searchParams.get('proxyUrl') || undefined;
    const probeModelHub = url.searchParams.get('probeModelHub') !== '0';
    const out = await scanTobsBots(root, { tobsDir, modelhubUrl, proxyUrl, probeModelHub });
    sendJson(res, 200, { ...out, savedCount: Object.keys(readTobsSyncState(root).bots || {}).length });
    return;
  }

  if (method === 'POST' && pathname === '/api/tobs/sync') {
    const body = await readJsonBody(req);
    const commonOpts = {
      tobsDir: body?.tobsDir || undefined,
      modelhubUrl: body?.modelhubUrl || undefined,
      proxyUrl: body?.proxyUrl || undefined,
      takeover: body?.takeover === true,
      force: body?.force === true,
      syncDsh: body?.syncDsh !== false,
      profiles: Array.isArray(body?.profiles) ? body.profiles : undefined,
    };
    if (body?.all === true || !body?.slug) {
      const out = await syncAllTobsBots(root, commonOpts);
      sendJson(res, out.ok ? 200 : 207, out);
      return;
    }
    const out = await syncTobsBot(root, String(body.slug), {
      ...commonOpts,
      personaId: body?.personaId || undefined,
      aliasId: body?.aliasId || undefined,
    });
    if (!out.ok) return sendJson(res, 400, out);
    const scan = await scanTobsBots(root, {
      tobsDir: commonOpts.tobsDir,
      modelhubUrl: commonOpts.modelhubUrl,
      proxyUrl: commonOpts.proxyUrl,
      probeModelHub: true,
    });
    sendJson(res, 200, { ...out, scan });
    return;
  }

  if (method === 'POST' && pathname === '/api/tobs/takeover') {
    const body = await readJsonBody(req);
    const slug = String(body?.slug || '').trim();
    if (!slug) return sendJson(res, 400, { ok: false, error: 'slug 必填' });
    const enable = body?.enable !== false;
    const commonOpts = {
      tobsDir: body?.tobsDir || undefined,
      modelhubUrl: body?.modelhubUrl || undefined,
      proxyUrl: body?.proxyUrl || undefined,
      personaId: body?.personaId || undefined,
      aliasId: body?.aliasId || undefined,
      syncDsh: body?.syncDsh !== false,
      profiles: Array.isArray(body?.profiles) ? body.profiles : undefined,
    };
    const out = enable
      ? await enableModelHubTakeover(root, slug, commonOpts)
      : await disableModelHubTakeover(root, slug, commonOpts);
    if (!out.ok) return sendJson(res, out.modelhubOffline ? 503 : 400, out);
    const scan = await scanTobsBots(root, {
      tobsDir: commonOpts.tobsDir,
      modelhubUrl: commonOpts.modelhubUrl,
      proxyUrl: commonOpts.proxyUrl,
      probeModelHub: true,
    });
    sendJson(res, 200, { ...out, scan });
    return;
  }
  sendJson(res, 404, { ok: false, error: '未知 Bot 操作' });
}
