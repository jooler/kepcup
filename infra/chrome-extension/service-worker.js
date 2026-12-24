/* global chrome */
/**
 * KepCup 真实浏览器桥接（Chrome MV3 service worker）
 *
 * 连接桌面主进程的本地 loopback relay（ws://127.0.0.1:<port>），用 chrome.debugger
 * 在 Bot 归属的标签页里执行 CDP：桌面端发 `req`，这里执行并把结果以 `res` 回传。
 * 网络基线：每个 http/https 请求在 Fetch.requestPaused 暂停，回问桌面端
 * `net.decide`（DNS fail-closed + 允许域名白名单），桌面端拒绝则 failRequest。
 *
 * 安全边界：只连 127.0.0.1；配对码 / 令牌只在本地存储与 auth 消息里使用，不写日志；
 * 只对 Bot 归属的标签页 attach debugger；CDP 方法白名单（见 CDP_ALLOWED）。
 * 已知限制见 README（共用真实 Chrome profile，无每 Bot Cookie 隔离；service worker
 * 请求不经页面 Fetch 域；站点权限无法全拒）。
 */

const STORAGE_KEY = 'kepcupRelay'; // { port, token }
const BOT_TABS_KEY = 'kepcupBotTabs'; // { [botId]: { tabId, paused, downloadsDir, profileKey } }
const KEEPALIVE_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 8_000;
const REQUEST_TIMEOUT_MS = 15_000;
const STATE_PROPS = new Set(['checked', 'expanded', 'selected', 'pressed']);
const CDP_ALLOWED = new Set([
  'DOM.enable',
  'DOM.getDocument',
  'DOM.resolveNode',
  'Accessibility.enable',
  'Accessibility.getFullAXTree',
  'Accessibility.getPartialAXTree',
  'Runtime.enable',
  'Runtime.evaluate',
  'Runtime.callFunctionOn',
  'Input.insertText',
  'Input.dispatchKeyEvent',
  'Input.dispatchMouseEvent',
  'Page.enable',
  'Page.navigate',
  'Page.getNavigationHistory',
  'Page.captureScreenshot',
  'Page.setDownloadBehavior',
  'Page.getLayoutMetrics',
]);

class ExtensionError extends Error {
  constructor(code, message, details) {
    super(message);
    this.code = code;
    this.details = details;
  }
}

let socket = null;
let authed = false;
let connecting = false;
let pendingCode = null;
let lastError = '';
let keepAliveTimer = null;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_MIN_MS;
let nextReqId = 1;
const pendingRelayReqs = new Map(); // id -> { resolve, reject, timer }
const botMetas = new Map(); // botId -> { tabId, paused, downloadsDir, profileKey }
const tabToBot = new Map(); // tabId -> botId
const attachedTabs = new Set();

// --- storage helpers ---------------------------------------------------------

async function loadStorage() {
  const stored = await chrome.storage.local.get([STORAGE_KEY, BOT_TABS_KEY]);
  const relay = stored[STORAGE_KEY] || {};
  const tabs = stored[BOT_TABS_KEY] || {};
  for (const [botId, meta] of Object.entries(tabs)) {
    if (meta && typeof meta.tabId === 'number') {
      botMetas.set(botId, {
        tabId: meta.tabId,
        paused: meta.paused === true,
        downloadsDir: typeof meta.downloadsDir === 'string' ? meta.downloadsDir : '',
        profileKey: typeof meta.profileKey === 'string' ? meta.profileKey : '',
      });
      tabToBot.set(meta.tabId, botId);
    }
  }
  return {
    port: typeof relay.port === 'number' ? relay.port : null,
    token: typeof relay.token === 'string' ? relay.token : null,
  };
}

async function saveRelay(port, token) {
  await chrome.storage.local.set({ [STORAGE_KEY]: { port, token } });
}

async function clearRelay() {
  await chrome.storage.local.remove(STORAGE_KEY);
}

async function saveBotTabs() {
  const out = {};
  for (const [botId, meta] of botMetas) {
    out[botId] = {
      tabId: meta.tabId,
      paused: meta.paused === true,
      downloadsDir: meta.downloadsDir || '',
      profileKey: meta.profileKey || '',
    };
  }
  await chrome.storage.local.set({ [BOT_TABS_KEY]: out });
}

// --- relay connection --------------------------------------------------------

async function connect(port, token, code) {
  if (connecting) return;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ExtensionError('INVALID_INPUT', '配对码无效（缺少端口）');
  }
  connecting = true;
  pendingCode = code || null;
  try {
    if (socket) {
      try {
        socket.onclose = null;
        socket.close();
      } catch {
        // ignore
      }
      socket = null;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    socket = ws;
    ws.onopen = () => {
      lastError = '';
      const auth = {
        type: 'auth',
        name: 'KepCup 真实浏览器桥接',
        version: chrome.runtime.getManifest().version,
      };
      if (pendingCode) auth.code = pendingCode;
      else if (token) auth.token = token;
      try {
        ws.send(JSON.stringify(auth));
      } catch {
        ws.close();
      }
    };
    ws.onmessage = (event) => {
      void onRelayMessage(ws, event.data);
    };
    ws.onclose = (event) => {
      if (socket === ws) socket = null;
      authed = false;
      connecting = false;
      stopKeepalive();
      rejectPending(new ExtensionError('BROWSER_UNAVAILABLE', '真实浏览器扩展与桌面的连接已断开'));
      void detachAllTabs();
      if (event && event.code === 4003) {
        lastError = pendingCode
          ? '配对码无效或已过期，请在设置页重新生成'
          : '配对令牌已失效，请重新配对';
        pendingCode = null;
      }
      if (!pendingCode || event.code !== 4003) scheduleReconnect();
    };
    ws.onerror = () => {
      if (socket === ws)
        lastError = lastError || '无法连接桌面端本地 relay（请确认 KepCup 正在运行）';
    };
  } finally {
    connecting = false;
  }
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(async () => {
    reconnectTimer = null;
    const { port, token } = await loadStorage().catch(() => ({ port: null, token: null }));
    if (port && token && !authed && !connecting) {
      reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
      void connect(port, token, null);
    }
  }, reconnectDelay);
  reconnectTimer?.unref?.();
}

function stopKeepalive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

function startKeepalive() {
  stopKeepalive();
  keepAliveTimer = setInterval(() => {
    if (socket && authed) {
      try {
        socket.send(JSON.stringify({ type: 'ping' }));
      } catch {
        // close handler reconnects.
      }
    }
  }, KEEPALIVE_MS);
}

function rejectPending(error) {
  for (const [id, pending] of pendingRelayReqs) {
    clearTimeout(pending.timer);
    pending.reject(error);
    pendingRelayReqs.delete(id);
  }
}

async function onRelayMessage(ws, data) {
  if (ws !== socket) return;
  let msg;
  try {
    msg = JSON.parse(typeof data === 'string' ? data : String(data));
  } catch {
    return;
  }
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'auth_ok') {
    authed = true;
    lastError = '';
    pendingCode = null;
    reconnectDelay = RECONNECT_MIN_MS;
    const { port } = await loadStorage().catch(() => ({ port: null }));
    const effectivePort = typeof port === 'number' ? port : parsePortFromWsUrl(ws.url);
    if (typeof msg.token === 'string' && msg.token.length > 0) {
      await saveRelay(effectivePort, msg.token);
    } else {
      const existing = await loadStorage().catch(() => ({ token: null }));
      if (existing.token) await saveRelay(effectivePort, existing.token);
    }
    startKeepalive();
    return;
  }
  if (msg.type === 'pong') return;
  if (msg.type === 'req') {
    const id = msg.id;
    try {
      const value = await handleHostCommand(msg.method, msg.params || {});
      sendRelay({ type: 'res', id, ok: true, value });
    } catch (error) {
      const code = error instanceof ExtensionError ? error.code : 'INTERNAL';
      const message = error instanceof Error ? error.message : String(error);
      sendRelay({
        type: 'res',
        id,
        ok: false,
        error: { code, message, details: error && error.details ? error.details : undefined },
      });
    }
    return;
  }
  if (msg.type === 'res') {
    const pending = pendingRelayReqs.get(msg.id);
    if (!pending) return;
    pendingRelayReqs.delete(msg.id);
    clearTimeout(pending.timer);
    if (msg.ok === true) pending.resolve(msg.value);
    else {
      const error = msg.error || {};
      pending.reject(
        new ExtensionError(
          typeof error.code === 'string' ? error.code : 'INTERNAL',
          typeof error.message === 'string' ? error.message : '本地 relay 请求失败',
          error.details,
        ),
      );
    }
  }
}

function parsePortFromWsUrl(url) {
  const match = /^ws:\/\/127\.0\.0\.1:(\d+)/.exec(url || '');
  return match ? Number(match[1]) : null;
}

function sendRelay(message) {
  if (!socket || socket.readyState !== WebSocket.OPEN) return false;
  try {
    socket.send(JSON.stringify(message));
    return true;
  } catch {
    return false;
  }
}

/** 扩展 → 桌面端请求（Fetch.requestPaused 的 net.decide）。 */
function requestRelay(method, params, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!socket || !authed) {
      reject(new ExtensionError('BROWSER_UNAVAILABLE', '与桌面的本地 relay 尚未连接'));
      return;
    }
    const id = nextReqId++;
    const timer = setTimeout(() => {
      pendingRelayReqs.delete(id);
      reject(new ExtensionError('BROWSER_UNAVAILABLE', '本地 relay 判定超时'));
    }, timeoutMs);
    pendingRelayReqs.set(id, { resolve, reject, timer });
    if (!sendRelay({ type: 'req', id, method, params })) {
      clearTimeout(timer);
      pendingRelayReqs.delete(id);
      reject(new ExtensionError('BROWSER_UNAVAILABLE', '与桌面的本地 relay 尚未连接'));
    }
  });
}

// --- CDP helpers -------------------------------------------------------------

function toCdpError(error) {
  if (error instanceof ExtensionError) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (
    /No tab with given id|No target with given id|Target closed|tab was closed|Detached while handling/i.test(
      message,
    )
  ) {
    return new ExtensionError(
      'BROWSER_PAGE_CLOSED',
      '真实浏览器标签页已关闭，请重新打开（browser_open 会自动重建）',
    );
  }
  return new ExtensionError('INTERNAL', message);
}

async function attachTab(tabId) {
  if (!attachedTabs.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/already attached/i.test(message)) throw toCdpError(error);
    }
    attachedTabs.add(tabId);
  }
  const meta = tabToBot.get(tabId);
  await sendCdpRaw(tabId, 'Page.enable', {});
  await sendCdpRaw(tabId, 'DOM.enable', {});
  await sendCdpRaw(tabId, 'Accessibility.enable', {});
  await sendCdpRaw(tabId, 'Runtime.enable', {});
  await sendCdpRaw(tabId, 'Fetch.enable', {
    patterns: [
      { urlPattern: 'http://*/*', requestStage: 'Request' },
      { urlPattern: 'https://*/*', requestStage: 'Request' },
    ],
  });
  if (meta && meta.downloadsDir) {
    await setDownloadBehavior(tabId, meta.downloadsDir);
  }
}

async function sendCdpRaw(tabId, method, params) {
  try {
    return await chrome.debugger.sendCommand({ tabId }, method, params || {});
  } catch (error) {
    throw toCdpError(error);
  }
}

async function setDownloadBehavior(tabId, downloadsDir) {
  if (!downloadsDir) return;
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Page.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadsDir,
    });
  } catch {
    // 新版 Chrome 可能在页面目标上拒绝 Page.setDownloadBehavior；下载路径由桌面
    // 端在 ensurePage 传入，失败时记入已知限制（README）而不中断页面操作。
  }
}

async function detachTab(tabId) {
  if (!attachedTabs.has(tabId)) return;
  attachedTabs.delete(tabId);
  try {
    await chrome.debugger.detach({ tabId });
  } catch {
    // 已脱离 / 标签页已关闭。
  }
}

async function detachAllTabs() {
  for (const tabId of [...attachedTabs]) {
    await detachTab(tabId);
  }
}

async function tabExists(tabId) {
  try {
    await chrome.tabs.get(tabId);
    return true;
  } catch {
    return false;
  }
}

async function ensureBotTab(botId, profileKey, downloadsDir) {
  let meta = botMetas.get(botId);
  if (meta && !(await tabExists(meta.tabId))) {
    tabToBot.delete(meta.tabId);
    botMetas.delete(botId);
    meta = undefined;
  }
  if (!meta) {
    const tab = await chrome.tabs.create({ url: 'about:blank', active: false });
    if (typeof tab.id !== 'number') throw new ExtensionError('INTERNAL', '无法创建标签页');
    meta = { tabId: tab.id, paused: false, downloadsDir: '', profileKey: '' };
    botMetas.set(botId, meta);
    tabToBot.set(tab.id, botId);
    try {
      const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
      await chrome.tabGroups.update(groupId, { title: 'KepCup Bot', color: 'blue' });
    } catch {
      // tabGroups 不可用时仍保持映射隔离（不阻断自动化）。
    }
  }
  if (profileKey) meta.profileKey = profileKey;
  if (downloadsDir) meta.downloadsDir = downloadsDir;
  await attachTab(meta.tabId);
  await saveBotTabs();
  return { tabId: meta.tabId, paused: meta.paused === true };
}

async function closeBotTab(botId) {
  const meta = botMetas.get(botId);
  if (!meta) return { ok: true };
  tabToBot.delete(meta.tabId);
  botMetas.delete(botId);
  await detachTab(meta.tabId);
  try {
    await chrome.tabs.remove(meta.tabId);
  } catch {
    // 标签页已关闭。
  }
  await saveBotTabs();
  return { ok: true };
}

async function requireBotMeta(botId) {
  const meta = botMetas.get(botId);
  if (!meta) throw new ExtensionError('BROWSER_PAGE_CLOSED', '真实浏览器里没有该 Bot 的标签页');
  if (!(await tabExists(meta.tabId))) {
    await closeBotTab(botId);
    throw new ExtensionError('BROWSER_PAGE_CLOSED', '真实浏览器标签页已关闭，请重新打开');
  }
  return meta;
}

/** 借出当前活动标签页给 Bot（用户显式从扩展弹窗操作）。 */
async function borrowCurrentTab(botId) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || typeof tab.id !== 'number') {
    throw new ExtensionError('INVALID_INPUT', '没有可借出的当前标签页');
  }
  const currentBot = tabToBot.get(tab.id);
  if (currentBot && currentBot !== botId) {
    throw new ExtensionError('INVALID_INPUT', `当前标签页已属于 ${currentBot}`);
  }
  const previous = botMetas.get(botId);
  if (previous && previous.tabId !== tab.id) {
    tabToBot.delete(previous.tabId);
    await detachTab(previous.tabId);
    try {
      await chrome.tabs.remove(previous.tabId);
    } catch {
      // ignore
    }
  }
  const meta = previous || { tabId: tab.id, paused: false, downloadsDir: '', profileKey: '' };
  meta.tabId = tab.id;
  botMetas.set(botId, meta);
  tabToBot.set(tab.id, botId);
  try {
    const groupId = await chrome.tabs.group({ tabIds: [tab.id] });
    await chrome.tabGroups.update(groupId, { title: 'KepCup Bot', color: 'blue' });
  } catch {
    // ignore
  }
  await attachTab(tab.id);
  await saveBotTabs();
  return { tabId: tab.id, paused: meta.paused === true };
}

async function releaseBotTab(botId) {
  const meta = botMetas.get(botId);
  if (!meta) return { ok: true };
  tabToBot.delete(meta.tabId);
  botMetas.delete(botId);
  await detachTab(meta.tabId);
  try {
    await chrome.tabs.ungroup(meta.tabId);
  } catch {
    // ignore
  }
  await saveBotTabs();
  return { ok: true };
}

// --- host commands -----------------------------------------------------------

async function handleHostCommand(method, params) {
  switch (method) {
    case 'page.ensure': {
      if (typeof params.botId !== 'string' || !params.botId) {
        throw new ExtensionError('INVALID_INPUT', 'page.ensure 缺少 botId');
      }
      const downloadsDir = typeof params.downloadsDir === 'string' ? params.downloadsDir : '';
      return await ensureBotTab(
        params.botId,
        typeof params.profileKey === 'string' ? params.profileKey : '',
        downloadsDir,
      );
    }
    case 'page.navigate': {
      const meta = await requireBotMeta(params.botId);
      if (typeof params.url !== 'string')
        throw new ExtensionError('INVALID_INPUT', 'page.navigate 缺少 url');
      meta.lastBlock = null;
      await attachTab(meta.tabId);
      let navResult;
      try {
        navResult = await sendCdpRaw(meta.tabId, 'Page.navigate', { url: params.url });
      } catch (error) {
        if (meta.lastBlock && Date.now() - meta.lastBlock.at < 5_000) {
          throw new ExtensionError(
            'BROWSER_BLOCKED',
            `请求被网络规则拦截：${meta.lastBlock.text || meta.lastBlock.reason}（${meta.lastBlock.host}）`,
          );
        }
        throw error;
      }
      if (navResult && typeof navResult.errorText === 'string' && navResult.errorText.length > 0) {
        if (meta.lastBlock && Date.now() - meta.lastBlock.at < 5_000) {
          throw new ExtensionError(
            'BROWSER_BLOCKED',
            `请求被网络规则拦截：${meta.lastBlock.text || meta.lastBlock.reason}（${meta.lastBlock.host}）`,
          );
        }
        throw new ExtensionError('INTERNAL', `真实浏览器导航失败：${navResult.errorText}`);
      }
      // 等页面加载完成（最多 25s；超时按当前状态返回，后续快照会再判定）。
      const deadline = Date.now() + 25_000;
      let info = { title: '', url: params.url };
      while (Date.now() < deadline) {
        try {
          const evaluated = await sendCdpRaw(meta.tabId, 'Runtime.evaluate', {
            expression:
              '({ ready: document.readyState, title: document.title, url: location.href })',
            returnByValue: true,
          });
          const value = evaluated && evaluated.result ? evaluated.result.value : null;
          if (value && typeof value === 'object') {
            info = { title: String(value.title || ''), url: String(value.url || params.url) };
            if (value.ready === 'complete') break;
          }
        } catch (error) {
          if (error instanceof ExtensionError && error.code === 'BROWSER_PAGE_CLOSED') throw error;
          // 导航中执行上下文切换：继续等。
        }
        if (meta.lastBlock && Date.now() - meta.lastBlock.at < 5_000) {
          throw new ExtensionError(
            'BROWSER_BLOCKED',
            `请求被网络规则拦截：${meta.lastBlock.text || meta.lastBlock.reason}（${meta.lastBlock.host}）`,
          );
        }
        await delay(100);
      }
      return info;
    }
    case 'page.snapshot': {
      const meta = await requireBotMeta(params.botId);
      await attachTab(meta.tabId);
      const tree = await sendCdpRaw(meta.tabId, 'Accessibility.getFullAXTree', {});
      let info = { title: '', url: '' };
      try {
        const evaluated = await sendCdpRaw(meta.tabId, 'Runtime.evaluate', {
          expression: '({ title: document.title, url: location.href })',
          returnByValue: true,
        });
        const value = evaluated && evaluated.result ? evaluated.result.value : null;
        if (value && typeof value === 'object') {
          info = { title: String(value.title || ''), url: String(value.url || '') };
        }
      } catch {
        // title/url 读取失败不阻断快照。
      }
      const nodes = (Array.isArray(tree && tree.nodes) ? tree.nodes : []).map((node) => ({
        nodeId: String(node.nodeId || ''),
        ignored: node.ignored === true,
        role: node.role ? { value: node.role.value } : undefined,
        name: node.name
          ? { value: typeof node.name.value === 'string' ? node.name.value.slice(0, 500) : '' }
          : undefined,
        value: node.value ? { value: node.value.value } : undefined,
        properties: Array.isArray(node.properties)
          ? node.properties
              .filter((prop) => STATE_PROPS.has(prop.name))
              .map((prop) => ({
                name: prop.name,
                value: prop.value ? { value: prop.value.value } : undefined,
              }))
          : undefined,
        backendDOMNodeId:
          typeof node.backendDOMNodeId === 'number' ? node.backendDOMNodeId : undefined,
      }));
      return { title: info.title, url: info.url, nodes };
    }
    case 'cdp': {
      const meta = await requireBotMeta(params.botId);
      const method = params.method;
      if (typeof method !== 'string' || !CDP_ALLOWED.has(method)) {
        throw new ExtensionError('INVALID_INPUT', `不支持的真实浏览器 CDP 方法：${String(method)}`);
      }
      const methodParams = params.params && typeof params.params === 'object' ? params.params : {};
      if (JSON.stringify(methodParams).length > 512 * 1024) {
        throw new ExtensionError('INVALID_INPUT', 'CDP 参数过大');
      }
      await attachTab(meta.tabId);
      try {
        return await sendCdpRaw(meta.tabId, method, methodParams);
      } catch (error) {
        if (!(error instanceof ExtensionError)) throw error;
        throw error;
      }
    }
    case 'page.close': {
      if (typeof params.botId !== 'string')
        throw new ExtensionError('INVALID_INPUT', 'page.close 缺少 botId');
      return await closeBotTab(params.botId);
    }
    default:
      throw new ExtensionError('INVALID_INPUT', `不支持的扩展命令：${String(method)}`);
  }
}

// --- Fetch interception (network fail-closed) --------------------------------

async function handleFetchPaused(tabId, params) {
  const botId = tabToBot.get(tabId);
  const requestId = params && params.requestId;
  const url =
    params && params.request && typeof params.request.url === 'string' ? params.request.url : '';
  if (!botId || typeof requestId !== 'string') return;
  if (!/^https?:\/\//i.test(url)) {
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId });
    } catch {
      // ignore
    }
    return;
  }
  let decision;
  try {
    decision = await requestRelay('net.decide', { botId, url });
  } catch {
    // relay 失联 / 超时：fail-closed。
    const meta = botMetas.get(botId);
    if (meta) {
      meta.lastBlock = {
        host: hostOf(url),
        reason: 'unresolvable-host',
        text: '无法联系桌面端判定请求',
        at: Date.now(),
      };
    }
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Fetch.failRequest', {
        requestId,
        errorReason: 'BlockedByClient',
      });
    } catch {
      // ignore
    }
    return;
  }
  if (decision && decision.action === 'allow') {
    try {
      await chrome.debugger.sendCommand({ tabId }, 'Fetch.continueRequest', { requestId });
    } catch {
      // ignore
    }
    return;
  }
  const meta = botMetas.get(botId);
  if (meta) {
    meta.lastBlock = {
      host: hostOf(url),
      reason: decision && decision.reason ? String(decision.reason) : 'origin-not-allowed',
      text: decision && decision.text ? String(decision.text) : '',
      at: Date.now(),
    };
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Fetch.failRequest', {
      requestId,
      errorReason: 'BlockedByClient',
    });
  } catch {
    // ignore
  }
}

function hostOf(url) {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

let mainFrameIds = new Map(); // tabId -> frameId

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (typeof tabId !== 'number') return;
  const botId = tabToBot.get(tabId);
  if (!botId) return;
  if (method === 'Fetch.requestPaused') {
    void handleFetchPaused(tabId, params);
    return;
  }
  if (method === 'Page.frameNavigated') {
    const frame = params && params.frame;
    if (frame && !frame.parentId) {
      if (frame.id) mainFrameIds.set(tabId, frame.id);
      sendRelay({ type: 'event', method: 'page.navigated', params: { botId } });
    }
    return;
  }
  if (method === 'Page.navigatedWithinDocument') {
    const frameId = params && params.frameId;
    const mainId = mainFrameIds.get(tabId);
    if (!mainId || frameId === mainId) {
      sendRelay({ type: 'event', method: 'page.navigated', params: { botId } });
    }
  }
});

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source && source.tabId;
  if (typeof tabId !== 'number') return;
  attachedTabs.delete(tabId);
  const botId = tabToBot.get(tabId);
  if (!botId) return;
  // 用户/浏览器强制脱离 debugger：检查标签页是否还在；不在则通知桌面端页面已关。
  chrome.tabs.get(tabId).catch(() => {
    void closeBotTab(botId).then(() => {
      sendRelay({ type: 'event', method: 'page.closed', params: { botId } });
    });
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const botId = tabToBot.get(tabId);
  if (!botId) return;
  attachedTabs.delete(tabId);
  tabToBot.delete(tabId);
  botMetas.delete(botId);
  mainFrameIds.delete(tabId);
  void saveBotTabs();
  sendRelay({ type: 'event', method: 'page.closed', params: { botId } });
});

// --- popup surface -----------------------------------------------------------

function statusSnapshot() {
  return {
    port: socket ? parsePortFromWsUrl(socket.url) : null,
    connected: Boolean(socket && authed),
    connecting: Boolean(socket && !authed),
    lastError,
    bots: [...botMetas.entries()].map(([botId, meta]) => ({
      botId,
      tabId: meta.tabId,
      paused: meta.paused === true,
      downloadsDir: meta.downloadsDir || '',
    })),
  };
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  void (async () => {
    try {
      if (!message || typeof message !== 'object') return;
      if (message.type === 'kc.status') {
        sendResponse({ ok: true, status: statusSnapshot() });
        return;
      }
      if (message.type === 'kc.pair') {
        const code = typeof message.code === 'string' ? message.code.trim() : '';
        const match = /^kepcup-(\d{1,5})-([0-9a-f]{8,64})$/.exec(code);
        if (!match)
          throw new ExtensionError('INVALID_INPUT', '配对码格式应为 kepcup-<端口>-<密钥>');
        await connect(Number(match[1]), null, code);
        sendResponse({ ok: true });
        return;
      }
      if (message.type === 'kc.reset') {
        await clearRelay();
        pendingCode = null;
        lastError = '';
        try {
          socket?.close(1000, 'reset');
        } catch {
          // ignore
        }
        socket = null;
        authed = false;
        await detachAllTabs();
        sendResponse({ ok: true });
        return;
      }
      if (message.type === 'kc.control') {
        const botId = String(message.botId || '');
        const meta = botMetas.get(botId);
        if (!meta) throw new ExtensionError('INVALID_INPUT', '该 Bot 没有受控标签页');
        meta.paused = message.paused === true;
        await saveBotTabs();
        sendRelay({ type: 'event', method: 'tab.state', params: { botId, paused: meta.paused } });
        sendResponse({ ok: true, status: statusSnapshot() });
        return;
      }
      if (message.type === 'kc.borrow') {
        const botId = String(message.botId || '');
        if (!botId) throw new ExtensionError('INVALID_INPUT', '缺少 botId');
        await borrowCurrentTab(botId);
        sendResponse({ ok: true, status: statusSnapshot() });
        return;
      }
      if (message.type === 'kc.release') {
        await releaseBotTab(String(message.botId || ''));
        sendResponse({ ok: true, status: statusSnapshot() });
        return;
      }
      if (message.type === 'kc.closeTab') {
        await closeBotTab(String(message.botId || ''));
        sendResponse({ ok: true, status: statusSnapshot() });
        return;
      }
      sendResponse({ ok: false, error: 'unknown message' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      sendResponse({ ok: false, error: message });
    }
  })();
  return true;
});

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

chrome.alarms?.onAlarm.addListener(async () => {
  if (authed || connecting) return;
  const { port, token } = await loadStorage().catch(() => ({ port: null, token: null }));
  if (port && token) void connect(port, token, null);
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms?.create('kepcup-reconnect', { periodInMinutes: 1 }).catch?.(() => {});
});

void (async () => {
  const stored = await loadStorage().catch(() => ({ port: null, token: null }));
  if (stored.port && stored.token) {
    void connect(stored.port, stored.token, null);
  }
})();
