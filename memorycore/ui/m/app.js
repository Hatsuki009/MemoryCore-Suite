const $ = (selector) => document.querySelector(selector);
const nativeBridge = window.MemoryCoreNativeBridge || null;

const ERROR_TEXT = {
  invalid_or_expired_code: '配对码无效或已过期，请在电脑上重新生成。',
  too_many_attempts: '尝试次数过多，请重新生成配对码。',
  rate_limited: '操作过于频繁，请稍后再试。',
  authentication_required: '此设备需要重新配对。',
  https_required: '远程入口必须使用 HTTPS。',
  remote_origin_required: '远程入口尚未配置受信 Origin。',
  untrusted_forwarded_headers: '反代来源未列入受信列表。',
  not_trusted: '当前网络未被允许访问控制台。',
  device_limit_reached: '已达到设备数量上限，请先移除旧设备。',
  im_gateway_unavailable: '3743 IM 网关暂不可达。',
  origin_or_content_type_rejected: '请求来源校验失败。',
};

const state = {
  me: null,
  sessions: [],
  approvals: [],
  selectedId: '',
  activeTab: 'sessions',
  timelines: new Map(),
  stream: null,
  lastEventAt: 0,
  reconnectTimer: null,
  reconnectDelay: 1200,
  toastTimer: null,
};

function errorText(error) {
  const key = typeof error === 'string' ? error : error?.message;
  return ERROR_TEXT[key] || key || '操作失败';
}

function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(state.toastTimer);
  state.toastTimer = setTimeout(() => { node.hidden = true; }, 3200);
}

async function api(path, options = {}) {
  const init = { credentials: 'same-origin', ...options, headers: { ...(options.headers || {}) } };
  if (init.body && typeof init.body !== 'string') {
    init.headers['content-type'] = 'application/json';
    init.body = JSON.stringify(init.body);
  }
  const response = await fetch(path, init);
  let payload = {};
  try {
    payload = await response.json();
  } catch {
    payload = {};
  }
  if (response.status === 401) {
    showPairing();
    throw new Error('authentication_required');
  }
  if (!response.ok || payload.ok === false) {
    throw new Error(payload.error || `HTTP ${response.status}`);
  }
  return payload;
}

function showPairing(message = '') {
  state.stream?.close();
  state.stream = null;
  $('#shell').hidden = true;
  $('#pairing').hidden = false;
  $('#pairError').textContent = message;
  setTimeout(() => $('#pairCode').focus(), 30);
}

function showShell() {
  $('#pairing').hidden = true;
  $('#shell').hidden = false;
}

function setConnection(status) {
  const node = $('#connection');
  node.dataset.state = status;
  node.querySelector('b').textContent = status === 'online' ? '实时连接' : (status === 'offline' ? '连接中断' : '连接中');
}

function memoryMode(session) {
  if (session.memoryMode) return session.memoryMode;
  return session.memoryProxy === false ? 'bypass' : (session.shareFacts === false ? 'isolated' : 'shared');
}

function statusLabel(status) {
  if (status === 'running') return ['运行中', 'running'];
  if (status === 'approval') return ['待审批', 'approval'];
  if (status === 'failed') return ['失败', 'approval'];
  return ['空闲', ''];
}

function timeLabel(value) {
  const date = new Date(value || 0);
  if (Number.isNaN(date.getTime()) || !value) return '';
  const seconds = Math.max(0, Math.round((Date.now() - date.getTime()) / 1000));
  if (seconds < 60) return '刚刚';
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return date.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

function upsertSession(next) {
  const index = state.sessions.findIndex((item) => item.id === next.id);
  if (index >= 0) state.sessions.splice(index, 1, { ...state.sessions[index], ...next });
  else state.sessions.push(next);
}

function upsertApproval(next) {
  const index = state.approvals.findIndex((item) => item.source === next.source && item.approvalId === next.approvalId);
  if (index >= 0) state.approvals.splice(index, 1, { ...state.approvals[index], ...next });
  else state.approvals.unshift(next);
  renderApprovals();
}

function approvalBadge() {
  const count = state.approvals.filter((item) => item.status === 'pending').length;
  const badge = $('#approvalBadge');
  badge.hidden = count === 0;
  badge.textContent = String(count);
  document.title = count > 0 ? `(${count}) MemoryCore Remote` : 'MemoryCore Remote';
  if (typeof navigator.setAppBadge === 'function') {
    (count > 0 ? navigator.setAppBadge(count) : navigator.clearAppBadge?.()).catch?.(() => {});
  }
  if (nativeBridge && typeof nativeBridge.setBadge === 'function') {
    try { nativeBridge.setBadge(count); } catch {}
  }
}

function renderSessions() {
  const list = $('#sessionList');
  list.replaceChildren();
  const sorted = [...state.sessions].sort((left, right) => {
    const priority = { approval: 2, running: 1, idle: 0 };
    return (priority[right.status] || 0) - (priority[left.status] || 0)
      || String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''));
  });
  $('#emptySessions').hidden = sorted.length > 0;
  for (const session of sorted) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'session-card';
    button.dataset.sessionId = session.id;

    const top = document.createElement('div');
    top.className = 'session-card-top';
    const avatar = document.createElement('div');
    avatar.className = 'avatar';
    avatar.textContent = String(session.botName || session.title || 'A').trim().slice(0, 1).toUpperCase();
    const copy = document.createElement('div');
    copy.className = 'session-copy';
    const title = document.createElement('strong');
    title.textContent = session.title || session.peerLabel || session.channelId || '未命名会话';
    const subtitle = document.createElement('span');
    subtitle.textContent = `${session.botName || 'Bot'} · ${session.engineLabel || session.engine || 'auto'}`;
    copy.append(title, subtitle);
    const [label, style] = statusLabel(session.status);
    const pill = document.createElement('span');
    pill.className = `pill ${style}`;
    pill.textContent = label;
    top.append(avatar, copy, pill);

    const preview = document.createElement('p');
    preview.className = 'session-preview';
    preview.textContent = session.lastMessage?.text || session.activeTask?.preview || '等待下一条指令';

    const foot = document.createElement('div');
    foot.className = 'session-foot';
    const memory = document.createElement('span');
    memory.className = 'pill';
    memory.textContent = { shared: '共享记忆', isolated: '物理隔离', bypass: '纯净直通' }[memoryMode(session)] || '共享记忆';
    const platform = document.createElement('span');
    platform.className = 'pill';
    platform.textContent = session.platform || 'agent';
    const updated = document.createElement('span');
    updated.className = 'pill';
    updated.textContent = timeLabel(session.updatedAt);
    foot.append(memory, platform);
    if (updated.textContent) foot.append(updated);

    button.append(top, preview, foot);
    button.addEventListener('click', () => openSession(session.id));
    list.append(button);
  }
}

function renderApprovals() {
  const list = $('#approvalList');
  list.replaceChildren();
  const approvals = [...state.approvals].sort((left, right) => {
    const leftPending = left.status === 'pending' ? 1 : 0;
    const rightPending = right.status === 'pending' ? 1 : 0;
    return rightPending - leftPending || Number(right.createdAt || 0) - Number(left.createdAt || 0);
  });
  $('#emptyApprovals').hidden = approvals.length > 0;
  approvalBadge();
  for (const approval of approvals) {
    const card = document.createElement('article');
    card.className = 'approval-card';
    card.dataset.status = approval.status || 'pending';

    const head = document.createElement('div');
    head.className = 'approval-head';
    const title = document.createElement('strong');
    title.textContent = approval.title || '待审批操作';
    const status = document.createElement('span');
    status.className = `pill ${approval.status === 'pending' ? 'approval' : (approval.status === 'approved' ? 'good' : '')}`;
    status.textContent = {
      pending: '待处理',
      approved: '已同意',
      rejected: '已拒绝',
      expired: '已过期',
    }[approval.status] || approval.status || '待处理';
    head.append(title, status);

    const detail = document.createElement('p');
    detail.className = 'approval-detail';
    detail.textContent = approval.detail || '没有更多说明';

    const source = document.createElement('span');
    source.className = 'pill';
    source.textContent = approval.source || 'unknown';

    card.append(head, detail, source);
    if (approval.status === 'pending') {
      const actions = document.createElement('div');
      actions.className = 'approval-actions';
      const allow = document.createElement('button');
      allow.type = 'button';
      allow.className = 'allow';
      allow.textContent = '同意';
      const deny = document.createElement('button');
      deny.type = 'button';
      deny.className = 'deny';
      deny.textContent = '拒绝';
      allow.addEventListener('click', () => decideApproval(approval, 'allow', [allow, deny]));
      deny.addEventListener('click', () => decideApproval(approval, 'deny', [allow, deny]));
      actions.append(allow, deny);
      card.append(actions);
    }
    list.append(card);
  }
}

async function decideApproval(approval, decision, buttons) {
  for (const button of buttons) button.disabled = true;
  try {
    const result = await api(`/api/remote/v1/approvals/${encodeURIComponent(approval.approvalId)}`, {
      method: 'POST',
      body: { decision, source: approval.source },
    });
    upsertApproval({ ...approval, status: result.status || (decision === 'allow' ? 'approved' : 'rejected') });
    toast(decision === 'allow' ? '已同意该操作' : '已拒绝该操作');
  } catch (error) {
    toast(errorText(error));
    for (const button of buttons) button.disabled = false;
  }
}

function timelineFor(session) {
  if (state.timelines.has(session.id)) return state.timelines.get(session.id);
  const timeline = [];
  for (const trace of session.activeTask?.trace || []) {
    timeline.push({ kind: trace.kind === 'thought' ? 'thought' : 'stage', text: trace.text, at: trace.at });
  }
  if (session.lastMessage?.text) {
    timeline.push({ kind: 'assistant', text: session.lastMessage.text, at: new Date(session.lastMessage.at || 0).getTime() });
  }
  state.timelines.set(session.id, timeline);
  return timeline;
}

function appendTimeline(sessionId, item) {
  const session = state.sessions.find((entry) => entry.id === sessionId);
  if (!session) return;
  const timeline = timelineFor(session);
  const last = timeline[timeline.length - 1];
  if (last && last.kind === item.kind && last.text === item.text && Math.abs(Number(last.at || 0) - Number(item.at || 0)) < 5000) return;
  timeline.push({ ...item, at: item.at || Date.now() });
  if (timeline.length > 300) timeline.splice(0, timeline.length - 300);
  if (state.selectedId === sessionId) renderTimeline();
}

function isSafeImageUrl(url) {
  const s = String(url || '').trim();
  return /^(https?:\/\/|\/|data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);base64,)/i.test(s);
}

function openLightbox(src) {
  if (!isSafeImageUrl(src)) return;
  $('#lightboxImg').src = src;
  $('#imageLightbox').hidden = false;
}

function closeLightbox() {
  $('#imageLightbox').hidden = true;
  $('#lightboxImg').removeAttribute('src');
}

function renderRichMessage(node, text, extraImages = []) {
  const raw = String(text || '');
  const images = [];
  for (const img of Array.isArray(extraImages) ? extraImages : []) {
    const url = typeof img === 'string' ? img : (img?.url || img?.src || '');
    if (isSafeImageUrl(url)) images.push(url);
  }
  const fenceRe = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  const imgRe = /!\[([^\]]*)\]\(([^)\s]+)\)/g;
  let lastIndex = 0;
  let match;

  function appendPlainText(chunk) {
    if (!chunk) return;
    let imgLast = 0;
    let imgMatch;
    while ((imgMatch = imgRe.exec(chunk)) !== null) {
      const before = chunk.slice(imgLast, imgMatch.index);
      if (before) {
        const p = document.createElement('span');
        p.textContent = before;
        node.append(p);
      }
      if (isSafeImageUrl(imgMatch[2])) images.push(imgMatch[2]);
      imgLast = imgRe.lastIndex;
    }
    const rest = chunk.slice(imgLast);
    if (rest) {
      const p = document.createElement('span');
      p.textContent = rest;
      node.append(p);
    }
  }

  const shouldCollapse = raw.length > 900 && !raw.includes('```');
  if (shouldCollapse) {
    const body = document.createElement('div');
    body.className = 'msg-collapsible collapsed';
    appendPlainText(raw);
    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'msg-expand-btn';
    toggle.textContent = `展开全文（${raw.length} 字）`;
    toggle.addEventListener('click', () => {
      const collapsed = body.classList.toggle('collapsed');
      toggle.textContent = collapsed ? `展开全文（${raw.length} 字）` : '收起';
    });
    while (node.firstChild) body.append(node.firstChild);
    node.append(body, toggle);
  } else {
    while ((match = fenceRe.exec(raw)) !== null) {
      appendPlainText(raw.slice(lastIndex, match.index));
      const wrap = document.createElement('div');
      wrap.className = 'code-block';
      const head = document.createElement('div');
      head.className = 'code-block-head';
      const lang = document.createElement('span');
      lang.textContent = match[1] || 'code';
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'code-copy-btn';
      copyBtn.textContent = '复制';
      const codeText = match[2];
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(codeText);
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = '复制'; }, 1500);
        } catch {
          toast('复制失败');
        }
      });
      head.append(lang, copyBtn);
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = codeText;
      pre.append(code);
      wrap.append(head, pre);
      node.append(wrap);
      lastIndex = fenceRe.lastIndex;
    }
    appendPlainText(raw.slice(lastIndex));
  }

  if (images.length) {
    const gallery = document.createElement('div');
    gallery.className = 'msg-gallery';
    for (const url of [...new Set(images)].slice(0, 12)) {
      const img = document.createElement('img');
      img.src = url;
      img.loading = 'lazy';
      img.alt = '附件图片';
      img.addEventListener('click', () => openLightbox(url));
      gallery.append(img);
    }
    node.append(gallery);
  }
}

function renderTimeline() {
  const session = state.sessions.find((entry) => entry.id === state.selectedId);
  const container = $('#timeline');
  container.replaceChildren();
  if (!session) return;
  const timeline = timelineFor(session);
  if (!timeline.length) {
    const empty = document.createElement('div');
    empty.className = 'message system';
    empty.textContent = '尚无运行记录。发送一条指令后，思考过程与回复会显示在这里。';
    container.append(empty);
    return;
  }
  for (const item of timeline) {
    const node = document.createElement('div');
    node.className = `message ${item.kind || 'assistant'}`;
    renderRichMessage(node, item.text || '', item.images || item.media || []);
    container.append(node);
  }
  container.scrollTop = container.scrollHeight;
}

function renderSelectedSession() {
  const session = state.sessions.find((entry) => entry.id === state.selectedId);
  if (!session) {
    showTab('sessions');
    return;
  }
  $('#sessionBot').textContent = session.botName || 'BOT / AGENT';
  $('#sessionTitle').textContent = session.title || session.peerLabel || session.channelId || '未命名会话';
  const mode = memoryMode(session);
  $('#sessionMeta').textContent = `${session.engineLabel || session.engine || 'auto'} · ${session.platform || 'agent'} · ${mode === 'shared' ? '共享记忆' : mode === 'isolated' ? '物理隔离' : '纯净直通'}`;
  const [label, style] = statusLabel(session.status);
  $('#sessionStatus').textContent = label;
  $('#sessionStatus').className = `pill ${style}`;
  for (const button of document.querySelectorAll('#memoryModes button')) {
    button.classList.toggle('active', button.dataset.mode === mode);
  }
  const running = session.status === 'running';
  $('#abortTask').hidden = !running;
  renderTimeline();
}

function openSession(sessionId) {
  state.selectedId = sessionId;
  state.activeTab = 'sessions';
  $('#viewTitle').textContent = '任务详情';
  for (const view of document.querySelectorAll('.view')) view.hidden = true;
  $('#sessionView').hidden = false;
  document.querySelectorAll('.bottom-nav button').forEach((button) => button.classList.toggle('active', button.dataset.tab === 'sessions'));
  renderSelectedSession();
}

function showTab(tab) {
  state.activeTab = tab;
  state.selectedId = tab === 'sessions' ? '' : state.selectedId;
  for (const view of document.querySelectorAll('.view')) view.hidden = true;
  const target = $(`#${tab}View`);
  if (target) target.hidden = false;
  $('#viewTitle').textContent = { sessions: '会话', approvals: '审批', settings: '设置' }[tab] || '远程控制台';
  document.querySelectorAll('.bottom-nav button').forEach((button) => button.classList.toggle('active', button.dataset.tab === tab));
  if (tab === 'sessions') renderSessions();
  if (tab === 'approvals') renderApprovals();
}

function handleEvent(event) {
  const type = event?.type;
  const data = event?.data || {};
  if (type === 'snapshot') {
    if (Array.isArray(data.sessions)) state.sessions = data.sessions;
    if (Array.isArray(data.approvals)) state.approvals = data.approvals;
    renderSessions();
    renderApprovals();
    if (state.selectedId) renderSelectedSession();
    return;
  }
  if (type === 'session.updated' && data.session) {
    upsertSession(data.session);
    renderSessions();
    if (state.selectedId === data.session.id) renderSelectedSession();
    return;
  }
  const sessionId = data.sessionId;
  if (sessionId) {
    const session = state.sessions.find((entry) => entry.id === sessionId);
    if (session) {
      if (type === 'task.started') {
        session.status = 'running';
        session.activeTask = { id: data.taskId, preview: data.preview, startedAt: data.startedAt, trace: [] };
        if (data.text || data.preview) appendTimeline(sessionId, { kind: 'user', text: data.text || data.preview });
      } else if (type === 'task.waiting') {
        session.status = 'approval';
        appendTimeline(sessionId, { kind: 'system', text: data.error || '任务正在等待审批。' });
      } else if (type === 'thought.delta' || type === 'trace.delta') {
        appendTimeline(sessionId, { kind: data.kind === 'thought' ? 'thought' : 'stage', text: data.text, at: data.at });
      } else if (type === 'assistant.message') {
        session.lastMessage = { text: data.text, at: data.at || Date.now() };
        appendTimeline(sessionId, { kind: 'assistant', text: data.text, images: data.images || data.media || [], at: data.at });
      } else if (type === 'task.completed' || type === 'task.failed' || type === 'task.aborted') {
        session.status = type === 'task.completed' ? 'idle' : (type === 'task.failed' ? 'failed' : 'idle');
        session.activeTask = null;
        if (type !== 'task.completed') {
          appendTimeline(sessionId, { kind: 'system', text: type === 'task.aborted' ? '任务已中止。' : (data.error || '任务执行失败。') });
        }
      } else if (type === 'approval.requested') {
        session.status = 'approval';
      }
      session.updatedAt = new Date().toISOString();
      renderSessions();
      if (state.selectedId === sessionId) renderSelectedSession();
    }
  }
  if (type === 'approval.requested' && data.approval) upsertApproval(data.approval);
  if (type === 'approval.resolved' && data.approval) upsertApproval(data.approval);
}

function connectStream() {
  clearTimeout(state.reconnectTimer);
  state.stream?.close();
  setConnection('connecting');
  const stream = new EventSource('/api/remote/v1/stream');
  state.stream = stream;
  stream.onopen = () => {
    state.lastEventAt = Date.now();
    state.reconnectDelay = 1200;
    setConnection('online');
  };
  stream.onerror = () => {
    setConnection('offline');
    if (document.visibilityState === 'visible' && state.me) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = setTimeout(() => {
        if (state.stream?.readyState !== EventSource.OPEN) connectStream();
      }, state.reconnectDelay);
      state.reconnectDelay = Math.min(state.reconnectDelay * 1.8, 12000);
    }
  };
  stream.onmessage = (message) => {
    state.lastEventAt = Date.now();
    try {
      handleEvent(JSON.parse(message.data));
    } catch {
      return;
    }
  };
}

function resumeForeground() {
  if (!state.me || document.visibilityState !== 'visible') return;
  const stale = !state.stream || state.stream.readyState !== EventSource.OPEN || (Date.now() - state.lastEventAt > 25000);
  if (stale) {
    state.reconnectDelay = 1200;
    connectStream();
  }
  Promise.all([refreshSessions(), refreshApprovals()]).catch(() => {});
}

async function refreshSessions() {
  const result = await api('/api/remote/v1/sessions');
  state.sessions = Array.isArray(result.items) ? result.items : [];
  renderSessions();
  if (state.selectedId) renderSelectedSession();
}

async function refreshApprovals() {
  const result = await api('/api/remote/v1/approvals');
  state.approvals = Array.isArray(result.items) ? result.items : [];
  renderApprovals();
}

async function enterApp() {
  showShell();
  const me = await api('/api/remote/v1/me');
  state.me = me.device;
  $('#deviceNameView').textContent = me.device?.name || '-';
  $('#deviceIdView').textContent = me.device?.id || '-';
  $('#transportView').textContent = me.https ? 'HTTPS 受信入口' : (me.devHttp ? 'LAN HTTP 调试模式' : '本机回环');
  $('#bridgeView').textContent = nativeBridge ? '已检测到' : '未检测到';
  await Promise.all([refreshSessions(), refreshApprovals()]);
  showTab('sessions');
  connectStream();
}

async function pairWithCode(code) {
  const clean = String(code || '').trim().toUpperCase();
  if (!clean) throw new Error('请输入配对码');
  $('#pairSubmit').disabled = true;
  $('#pairError').textContent = '';
  try {
    const deviceName = $('#deviceName').value.trim() || localStorage.getItem('mc_remote_device_name') || '移动设备';
    await api('/api/remote/v1/pair', { method: 'POST', body: { code: clean, deviceName } });
    localStorage.setItem('mc_remote_device_name', deviceName);
    history.replaceState(null, '', '/m/');
    await enterApp();
    toast('设备已配对');
  } finally {
    $('#pairSubmit').disabled = false;
  }
}

async function scanNativePairing() {
  if (!nativeBridge || typeof nativeBridge.scanPairing !== 'function') return;
  try {
    const result = await nativeBridge.scanPairing();
    const code = typeof result === 'string' ? result : result?.code;
    if (code) {
      $('#pairCode').value = String(code).toUpperCase();
      await pairWithCode(code);
    }
  } catch (error) {
    $('#pairError').textContent = errorText(error);
  }
}

async function dispatchCommand(text) {
  const clean = String(text || '').trim();
  if (!clean || !state.selectedId) return;
  const requestId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  $('#sendCommand').disabled = true;
  appendTimeline(state.selectedId, { kind: 'user', text: clean, at: Date.now() });
  try {
    await api(`/api/remote/v1/sessions/${encodeURIComponent(state.selectedId)}/command`, {
      method: 'POST',
      headers: { 'idempotency-key': requestId },
      body: { text: clean, requestId },
    });
    return true;
  } catch (error) {
    toast(errorText(error));
    return false;
  } finally {
    $('#sendCommand').disabled = false;
  }
}

async function sendCommand(event) {
  event.preventDefault();
  const input = $('#commandText');
  const text = input.value.trim();
  if (!text || !state.selectedId) return;
  const ok = await dispatchCommand(text);
  if (ok) input.value = '';
}

async function abortCurrent() {
  if (!state.selectedId) return;
  const button = $('#abortTask');
  button.disabled = true;
  try {
    const result = await api(`/api/remote/v1/sessions/${encodeURIComponent(state.selectedId)}/abort`, {
      method: 'POST',
      body: {},
    });
    toast(result.aborted ? '已发送中止指令' : '当前没有运行中的任务');
  } catch (error) {
    toast(errorText(error));
  } finally {
    button.disabled = false;
  }
}

async function setMemoryMode(mode) {
  if (!state.selectedId) return;
  for (const button of document.querySelectorAll('#memoryModes button')) button.disabled = true;
  try {
    const result = await api(`/api/remote/v1/sessions/${encodeURIComponent(state.selectedId)}/memory-mode`, {
      method: 'PUT',
      body: { mode },
    });
    if (result.session) upsertSession(result.session);
    renderSelectedSession();
    renderSessions();
    toast('记忆模式已切换');
  } catch (error) {
    toast(errorText(error));
  } finally {
    for (const button of document.querySelectorAll('#memoryModes button')) button.disabled = false;
  }
}

async function revokeDevice() {
  if (!window.confirm('移除后此手机需要重新配对，继续吗？')) return;
  try {
    await api('/api/remote/v1/device', { method: 'DELETE' });
  } catch {}
  state.sessions = [];
  state.approvals = [];
  state.timelines.clear();
  state.me = null;
  history.replaceState(null, '', '/m/');
  showPairing('此设备已移除。');
}

function bindEvents() {
  $('#pairForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    try {
      await pairWithCode($('#pairCode').value);
    } catch (error) {
      $('#pairError').textContent = errorText(error);
    }
  });
  $('#scanPair').addEventListener('click', scanNativePairing);
  $('#refreshSessions').addEventListener('click', () => refreshSessions().catch((error) => toast(errorText(error))));
  $('#refreshApprovals').addEventListener('click', () => refreshApprovals().catch((error) => toast(errorText(error))));
  $('#backToSessions').addEventListener('click', () => showTab('sessions'));
  $('#commandForm').addEventListener('submit', sendCommand);
  $('#commandText').addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      $('#commandForm').requestSubmit();
    }
  });
  $('#abortTask').addEventListener('click', abortCurrent);
  for (const button of document.querySelectorAll('#memoryModes button')) {
    button.addEventListener('click', () => setMemoryMode(button.dataset.mode));
  }
  for (const button of document.querySelectorAll('.bottom-nav button')) {
    button.addEventListener('click', () => showTab(button.dataset.tab));
  }
  for (const button of document.querySelectorAll('#quickCommands button')) {
    button.addEventListener('click', () => { void dispatchCommand(button.dataset.cmd); });
  }
  $('#closeLightbox').addEventListener('click', closeLightbox);
  $('#imageLightbox').addEventListener('click', (event) => {
    if (event.target === $('#imageLightbox')) closeLightbox();
  });
  document.addEventListener('visibilitychange', resumeForeground);
  window.addEventListener('online', resumeForeground);
  window.__memorycoreOpenSession = (sessionId) => {
    if (sessionId && state.sessions.some((item) => item.id === sessionId)) openSession(sessionId);
  };
  $('#revokeDevice').addEventListener('click', revokeDevice);
}

async function boot() {
  bindEvents();
  const savedName = localStorage.getItem('mc_remote_device_name');
  if (savedName) $('#deviceName').value = savedName;
  $('#scanPair').hidden = !(nativeBridge && typeof nativeBridge.scanPairing === 'function');
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' }).catch(() => {});
  }
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const pairingCode = hash.get('pair');
  if (pairingCode) {
    $('#pairCode').value = pairingCode.toUpperCase();
    showPairing();
    try {
      await pairWithCode(pairingCode);
      return;
    } catch (error) {
      $('#pairError').textContent = errorText(error);
    }
  }
  try {
    await enterApp();
  } catch {
    showPairing();
  }
}

void boot();
