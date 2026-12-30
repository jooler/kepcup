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
const AUTO_CONNECT_DISABLED_KEY = 'kepcupAutoConnectDisabled'; // 手动断开后暂停自动重连
const REPLACED_COOLDOWN_KEY = 'kepcupReplacedCooldownUntil'; // 被另一扩展替换后的冷却截止时间（ms）
const KEEPALIVE_MS = 20_000;
const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 8_000;
const REPLACED_COOLDOWN_MS = 5 * 60 * 1000;
const PROBE_TIMEOUT_MS = 2_000;
const REQUEST_TIMEOUT_MS = 15_000;
// 与 @kepcup/shared 的 real-browser-extension.ts 保持一致（real-browser-extension.test.ts 校验）。
const RELAY_PORTS = [
  17420, 17421, 17422, 17423, 17424, 17425, 17426, 17427, 17428, 17429, 17430, 17431, 17432, 17433,
  17434, 17435,
];
const RELAY_SIGNING_PUBLIC_KEY_B64 = 'O19HBrq+FS23rGluWUAXy8+flBQjNrcgUl/tT63//w4=';
const RELAY_SIGNING_PREFIX = 'kepcup-real-browser-relay-auth/v1:';
const BRIDGE_NAME = 'KepCup 真实浏览器桥接';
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
let connectionEpoch = 0;
let lastError = '';
let keepAliveTimer = null;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_MIN_MS;
let autoConnectDisabled = false;
let replacedCooldownUntil = 0;
let nextReqId = 1;
const pendingRelayReqs = new Map(); // id -> { resolve, reject, timer }
const botMetas = new Map(); // botId -> { tabId, paused, downloadsDir, profileKey }
const tabToBot = new Map(); // tabId -> botId
const attachedTabs = new Set();

// --- storage helpers ---------------------------------------------------------

async function loadStorage() {
  const stored = await chrome.storage.local.get([
    STORAGE_KEY,
    BOT_TABS_KEY,
    AUTO_CONNECT_DISABLED_KEY,
    REPLACED_COOLDOWN_KEY,
  ]);
  const relay = stored[STORAGE_KEY] || {};
  const tabs = stored[BOT_TABS_KEY] || {};
  autoConnectDisabled = stored[AUTO_CONNECT_DISABLED_KEY] === true;
  const cooldownUntil = stored[REPLACED_COOLDOWN_KEY];
  replacedCooldownUntil =
    typeof cooldownUntil === 'number' && Number.isFinite(cooldownUntil) ? cooldownUntil : 0;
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
    autoConnectDisabled,
    replacedCooldownUntil,
  };
}

async function setAutoConnectDisabled(disabled) {
  autoConnectDisabled = disabled === true;
  if (autoConnectDisabled) {
    await chrome.storage.local.set({ [AUTO_CONNECT_DISABLED_KEY]: true });
  } else {
    await chrome.storage.local.remove(AUTO_CONNECT_DISABLED_KEY);
  }
}

function replacedCooldownActive() {
  return replacedCooldownUntil > Date.now();
}

function replacedCooldownMessage() {
  return `连接已被另一个扩展连接替换，${Math.round(REPLACED_COOLDOWN_MS / 60_000)} 分钟内不再自动重连`;
}

async function setReplacedCooldown() {
  replacedCooldownUntil = Date.now() + REPLACED_COOLDOWN_MS;
  await chrome.storage.local
    .set({ [REPLACED_COOLDOWN_KEY]: replacedCooldownUntil })
    .catch(() => undefined);
}

async function clearReplacedCooldown() {
  replacedCooldownUntil = 0;
  await chrome.storage.local.remove(REPLACED_COOLDOWN_KEY).catch(() => undefined);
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

// --- ed25519 verify (pure JS, WebCrypto only for SHA-512) -------------------
// 只用于验证桌面端 relay 对握手 nonce 的签名；不依赖 Chromium 版本的
// WebCrypto Ed25519 支持（旧版 116+ 也能验签）。
// --- ed25519 verify begin ---
const ED_P = (1n << 255n) - 19n;
const ED_L = (1n << 252n) + 27742317777372353535851937790883648493n;
const ED_D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const ED_SQRT_M1 = 19681161376707505956807079304988542015446066515923890162744021073123829784752n;
const ED_BASE = [
  15112221349535400772501151409588531511454012693041857206046113283949847762202n,
  46316835694926478169428394003475163141307993866256225615783033603165251855960n,
  1n,
  (46316835694926478169428394003475163141307993866256225615783033603165251855960n *
    15112221349535400772501151409588531511454012693041857206046113283949847762202n) %
    ED_P,
];

function edMod(value) {
  const r = value % ED_P;
  return r >= 0n ? r : r + ED_P;
}

function edPow(base, exp) {
  let result = 1n;
  let b = edMod(base);
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = edMod(result * b);
    b = edMod(b * b);
    e >>= 1n;
  }
  return result;
}

function edInv(value) {
  return edPow(value, ED_P - 2n);
}

function edIntLE(bytes) {
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]);
  return value;
}

function edDecodePoint(bytes) {
  if (!bytes || bytes.length !== 32) return null;
  const raw = Uint8Array.from(bytes);
  const sign = (raw[31] & 0x80) !== 0;
  raw[31] &= 0x7f;
  const y = edIntLE(raw);
  if (y >= ED_P) return null;
  const y2 = edMod(y * y);
  const x2 = edMod(edMod(y2 - 1n) * edInv(edMod(ED_D * y2 + 1n)));
  let x = edPow(x2, (ED_P + 3n) / 8n);
  if (edMod(x * x - x2) !== 0n) x = edMod(x * ED_SQRT_M1);
  if (edMod(x * x - x2) !== 0n) return null;
  if (x === 0n && sign) return null;
  if ((x & 1n) !== (sign ? 1n : 0n)) x = ED_P - x;
  return [x, y, 1n, edMod(x * y)];
}

function edAdd(p1, p2) {
  const [x1, y1, z1, t1] = p1;
  const [x2, y2, z2, t2] = p2;
  const a = edMod((y1 - x1) * (y2 - x2));
  const b = edMod((y1 + x1) * (y2 + x2));
  const c = edMod(t1 * 2n * ED_D * t2);
  const d = edMod(z1 * 2n * z2);
  const e = edMod(b - a);
  const f = edMod(d - c);
  const g = edMod(d + c);
  const h = edMod(b + a);
  return [edMod(e * f), edMod(g * h), edMod(f * g), edMod(e * h)];
}

function edDouble(p) {
  const [x1, y1, z1] = p;
  const a = edMod(x1 * x1);
  const b = edMod(y1 * y1);
  const c = edMod(2n * z1 * z1);
  const h = edMod(a + b);
  const e = edMod(h - edMod((x1 + y1) * (x1 + y1)));
  const g = edMod(a - b);
  const f = edMod(c + g);
  return [edMod(e * f), edMod(g * h), edMod(f * g), edMod(e * h)];
}

function edScalarMult(point, scalar) {
  let result = [0n, 1n, 1n, 0n];
  let addend = point;
  let k = scalar;
  while (k > 0n) {
    if ((k & 1n) === 1n) result = edAdd(result, addend);
    addend = edDouble(addend);
    k >>= 1n;
  }
  return result;
}

function edEqual(p1, p2) {
  return edMod(p1[0] * p2[2] - p2[0] * p1[2]) === 0n && edMod(p1[1] * p2[2] - p2[1] * p1[2]) === 0n;
}

async function verifyEd25519Signature(publicKeyBytes, signatureBytes, messageBytes) {
  try {
    if (!publicKeyBytes || publicKeyBytes.length !== 32) return false;
    if (!signatureBytes || signatureBytes.length !== 64) return false;
    const pub = edDecodePoint(publicKeyBytes);
    if (pub === null) return false;
    const rPoint = edDecodePoint(signatureBytes.slice(0, 32));
    if (rPoint === null) return false;
    const s = edIntLE(signatureBytes.slice(32, 64));
    if (s >= ED_L) return false;
    const hashInput = new Uint8Array(64 + messageBytes.length);
    hashInput.set(signatureBytes.slice(0, 32), 0);
    hashInput.set(publicKeyBytes, 32);
    hashInput.set(messageBytes, 64);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-512', hashInput));
    const h = edIntLE(digest) % ED_L;
    const left = edScalarMult(ED_BASE, s);
    const right = edAdd(rPoint, edScalarMult(pub, h));
    return edEqual(left, right);
  } catch {
    return false;
  }
}
// --- ed25519 verify end ---

function base64ToBytes(base64) {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function randomNonceHex() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const byte of bytes) hex += byte.toString(16).padStart(2, '0');
  return hex;
}

async function verifyRelaySignature(nonce, signatureB64) {
  try {
    if (typeof signatureB64 !== 'string') return false;
    const publicKey = base64ToBytes(RELAY_SIGNING_PUBLIC_KEY_B64);
    const signature = base64ToBytes(signatureB64);
    const message = new TextEncoder().encode(`${RELAY_SIGNING_PREFIX}${nonce}`);
    return await verifyEd25519Signature(publicKey, signature, message);
  } catch {
    return false;
  }
}

// --- relay connection --------------------------------------------------------

function bridgeMeta() {
  return { name: BRIDGE_NAME, version: chrome.runtime.getManifest().version };
}

function stopCurrentSocket(reason) {
  connectionEpoch += 1;
  connecting = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  stopKeepalive();
  const ws = socket;
  socket = null;
  authed = false;
  rejectPending(new ExtensionError('BROWSER_UNAVAILABLE', '真实浏览器扩展与桌面的连接已断开'));
  if (ws) {
    ws.onopen = null;
    ws.onmessage = null;
    ws.onerror = null;
    ws.onclose = null;
    try {
      ws.close(1000, reason || 'close');
    } catch {
      // ignore
    }
  }
}

function adoptSocket(ws, port, token) {
  socket = ws;
  authed = true;
  connecting = false;
  lastError = '';
  reconnectDelay = RECONNECT_MIN_MS;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  ws.onopen = null;
  ws.onmessage = (event) => {
    void onRelayMessage(ws, event.data);
  };
  ws.onerror = () => {
    if (socket === ws) {
      lastError = lastError || '无法连接桌面端本地 relay（请确认 KepCup 正在运行）';
    }
  };
  ws.onclose = (event) => handleSocketClose(ws, event);
  startKeepalive();
  void (async () => {
    const existing = await loadStorage().catch(() => ({ port: null, token: null }));
    const effectiveToken = token || existing.token;
    if (effectiveToken && (existing.port !== port || existing.token !== effectiveToken)) {
      await saveRelay(port, effectiveToken).catch(() => undefined);
    }
  })();
}

function handleSocketClose(ws, event) {
  if (socket !== ws) return;
  socket = null;
  authed = false;
  connecting = false;
  stopKeepalive();
  rejectPending(new ExtensionError('BROWSER_UNAVAILABLE', '真实浏览器扩展与桌面的连接已断开'));
  void detachAllTabs();
  const code = event && typeof event.code === 'number' ? event.code : 0;
  const reason = event && typeof event.reason === 'string' ? event.reason : '';
  if (code === 4001) {
    // 被另一连接替换 / 被桌面端重置：不立即重连。replaced 写入带 TTL 的冷却截止时间
    // （持久化），冷却期内 alarm / 退避路径都跳过自动探测，避免多扩展并存时每 ≤60s 互相
    // 替换；reset 走 autoConnectDisabled 暂停自动连接。
    if (/reset/i.test(reason)) {
      lastError = '配对已被桌面端重置，已暂停自动连接';
      void clearRelay();
      void setAutoConnectDisabled(true);
    } else if (/replaced/i.test(reason)) {
      lastError = replacedCooldownMessage();
      void setReplacedCooldown();
    } else {
      lastError = '连接已被桌面端关闭';
    }
    return;
  }
  if (code === 4003) {
    // 旧凭证失效：清除旧 token，转为按退避重新探测握手（不再重放旧 token）。
    lastError = '配对凭证已失效，正在重新连接桌面端';
    void clearRelay();
    scheduleReconnect();
    return;
  }
  scheduleReconnect();
}

function scheduleReconnect() {
  if (reconnectTimer || authed || connecting || autoConnectDisabled || replacedCooldownActive()) {
    return;
  }
  const delayMs = reconnectDelay;
  reconnectDelay = Math.min(
    Math.max(RECONNECT_MIN_MS, Math.round(delayMs * 1.5)),
    RECONNECT_MAX_MS,
  );
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!autoConnectDisabled && !replacedCooldownActive()) void connectAuto();
  }, delayMs);
  reconnectTimer?.unref?.();
}

/**
 * 单端口一次自动握手：hello(nonce) → 验签 signed → auth(auto) → auth_ok。
 * 显式状态机 awaiting-signed → verifying → awaiting-auth-ok：
 * - 只有 awaiting-signed 接受 signed；verifying / awaiting-auth-ok 收到重复或乱序消息一律失败；
 * - 验签通过且 auth {mode:'auto'} 成功发出后才进入 awaiting-auth-ok；
 * - 只有在该阶段收到非空 token 的 auth_ok 才会 adoptSocket（闭包内状态，无法仅凭消息类型伪造）。
 */
function probeAndHandshake(port, epoch) {
  return new Promise((resolve) => {
    if (epoch !== connectionEpoch) {
      resolve({ ok: false });
      return;
    }
    const nonce = randomNonceHex();
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    let settled = false;
    let stage = 'awaiting-signed'; // 'awaiting-signed' | 'verifying' | 'awaiting-auth-ok'
    let verified = false;
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    function finish(ok) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok) {
        ws.onopen = null;
        ws.onmessage = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close();
        } catch {
          // ignore
        }
      }
      resolve({ ok });
    }
    function fail() {
      finish(false);
    }
    ws.onopen = () => {
      if (epoch !== connectionEpoch) {
        fail();
        return;
      }
      try {
        ws.send(JSON.stringify({ type: 'hello', nonce, ...bridgeMeta() }));
      } catch {
        fail();
      }
    };
    ws.onerror = fail;
    ws.onclose = fail;
    ws.onmessage = (event) => {
      if (settled) return;
      if (epoch !== connectionEpoch) {
        fail();
        return;
      }
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        fail();
        return;
      }
      if (!msg || typeof msg !== 'object') {
        fail();
        return;
      }
      if (msg.type === 'signed') {
        if (stage !== 'awaiting-signed' || typeof msg.signature !== 'string') {
          fail();
          return;
        }
        stage = 'verifying';
        void verifyRelaySignature(nonce, msg.signature).then((ok) => {
          if (settled) return;
          if (epoch !== connectionEpoch) {
            fail();
            return;
          }
          if (!ok || stage !== 'verifying') {
            fail();
            return;
          }
          try {
            ws.send(JSON.stringify({ type: 'auth', mode: 'auto', nonce, ...bridgeMeta() }));
          } catch {
            fail();
            return;
          }
          verified = true;
          stage = 'awaiting-auth-ok';
        });
        return;
      }
      if (msg.type === 'auth_ok') {
        if (stage !== 'awaiting-auth-ok' || !verified) {
          fail();
          return;
        }
        const token =
          typeof msg.token === 'string' && /^[0-9a-f]{64}$/.test(msg.token) ? msg.token : null;
        if (token === null) {
          fail();
          return;
        }
        settled = true;
        clearTimeout(timer);
        adoptSocket(ws, port, token);
        resolve({ ok: true });
        return;
      }
      // 握手期间的任何其它消息（提前到达的 req / 重复 signed 等）都视为顺序不符。
      fail();
    };
  });
}

async function connectAuto() {
  if (authed || connecting) return;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) stopCurrentSocket('reconnect');
  connectionEpoch += 1;
  const epoch = connectionEpoch;
  connecting = true;
  try {
    const stored = await loadStorage().catch(() => ({
      port: null,
      token: null,
      autoConnectDisabled,
    }));
    if (epoch !== connectionEpoch) return;
    if (stored.autoConnectDisabled) {
      // 暂停态由 popup 状态行「已断开（自动连接已暂停）」展示，不再写成红色错误。
      lastError = '';
      return;
    }
    if (replacedCooldownActive()) {
      lastError = replacedCooldownMessage();
      return;
    }
    if (replacedCooldownUntil > 0) void clearReplacedCooldown();
    const ports = [];
    if (
      typeof stored.port === 'number' &&
      Number.isInteger(stored.port) &&
      stored.port >= 1 &&
      stored.port <= 65535
    ) {
      ports.push(stored.port);
    }
    for (const port of RELAY_PORTS) {
      if (!ports.includes(port)) ports.push(port);
    }
    for (const port of ports) {
      if (epoch !== connectionEpoch) return;
      if (authed) return;
      const result = await probeAndHandshake(port, epoch);
      if (result.ok) return;
    }
    if (epoch === connectionEpoch) {
      lastError = '未发现正在运行的 KepCup 桌面端（请确认 KepCup 已启动并开启真实浏览器）';
    }
  } finally {
    if (epoch === connectionEpoch) {
      connecting = false;
      if (!authed && !autoConnectDisabled) scheduleReconnect();
    }
  }
}

/** 手动配对码（兜底）：直接连配对码里的端口并发送 auth { code }。 */
function pairWithCode(port, code) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve({ ok: false, error: '配对码无效（缺少端口）' });
      return;
    }
    stopCurrentSocket('pair');
    connectionEpoch += 1;
    const epoch = connectionEpoch;
    connecting = true;
    lastError = '';
    let settled = false;
    const ws = new WebSocket(`ws://127.0.0.1:${port}`);
    const timer = setTimeout(() => fail('连接桌面端本地 relay 超时'), PROBE_TIMEOUT_MS);
    function fail(message) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (epoch === connectionEpoch) connecting = false;
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // ignore
      }
      lastError = message;
      resolve({ ok: false, error: message });
    }
    ws.onopen = () => {
      if (epoch !== connectionEpoch) {
        fail('配对已取消');
        return;
      }
      try {
        ws.send(JSON.stringify({ type: 'auth', code, ...bridgeMeta() }));
      } catch {
        fail('发送配对请求失败');
      }
    };
    ws.onerror = () => fail('无法连接桌面端本地 relay（请确认 KepCup 正在运行）');
    ws.onclose = (event) => {
      if (event && event.code === 4003) fail('配对码无效或已过期，请在设置页重新生成');
      else fail('连接桌面端本地 relay 失败');
    };
    ws.onmessage = (event) => {
      if (settled) return;
      if (epoch !== connectionEpoch) {
        fail('配对已取消');
        return;
      }
      let msg;
      try {
        msg = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'auth_ok') {
        if (settled) return;
        if (epoch !== connectionEpoch) {
          fail('配对已取消');
          return;
        }
        const token =
          typeof msg.token === 'string' && /^[0-9a-f]{64}$/.test(msg.token) ? msg.token : null;
        if (token === null) {
          fail('配对响应无效（令牌格式不符）');
          return;
        }
        settled = true;
        clearTimeout(timer);
        connecting = false;
        autoConnectDisabled = false;
        replacedCooldownUntil = 0;
        void chrome.storage.local.remove(AUTO_CONNECT_DISABLED_KEY).catch(() => undefined);
        void chrome.storage.local.remove(REPLACED_COOLDOWN_KEY).catch(() => undefined);
        adoptSocket(ws, port, token);
        resolve({ ok: true });
      }
    };
  });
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
  if (msg.type === 'auth_ok') return;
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
      reason: decision && decision.reason ? String(decision.reason) : 'page-unavailable',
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
    connecting: Boolean(connecting),
    autoConnectDisabled,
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
        const result = await pairWithCode(Number(match[1]), code);
        sendResponse(result);
        return;
      }
      if (message.type === 'kc.reset') {
        await clearRelay();
        await setAutoConnectDisabled(true);
        await clearReplacedCooldown();
        stopCurrentSocket('reset');
        lastError = '';
        await detachAllTabs();
        sendResponse({ ok: true, status: statusSnapshot() });
        return;
      }
      if (message.type === 'kc.reconnect') {
        await setAutoConnectDisabled(false);
        await clearReplacedCooldown();
        lastError = '';
        reconnectDelay = RECONNECT_MIN_MS;
        void connectAuto();
        sendResponse({ ok: true, status: statusSnapshot() });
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
  if (authed || connecting || autoConnectDisabled || replacedCooldownActive()) return;
  reconnectDelay = RECONNECT_MIN_MS;
  await connectAuto();
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms?.create('kepcup-reconnect', { periodInMinutes: 1 }).catch?.(() => {});
});

void connectAuto();
