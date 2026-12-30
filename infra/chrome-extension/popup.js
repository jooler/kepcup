/* global chrome */
/* KepCup 真实浏览器桥接 · 弹窗逻辑（外部脚本，符合 MV3 CSP；无内联代码 / 样式）。 */

const statusText = document.getElementById('status-text');
const errorText = document.getElementById('error-text');
const pairInput = document.getElementById('pair-code');
const pairBtn = document.getElementById('pair-btn');
const resetBtn = document.getElementById('reset-btn');
const reconnectBtn = document.getElementById('reconnect-btn');
const botsList = document.getElementById('bots-list');
const botsEmpty = document.getElementById('bots-empty');
const botsCount = document.getElementById('bots-count');

async function send(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function setError(text) {
  if (text) {
    errorText.textContent = text;
    errorText.hidden = false;
  } else {
    errorText.textContent = '';
    errorText.hidden = true;
  }
}

function button(label, className, onClick) {
  const el = document.createElement('button');
  el.type = 'button';
  el.textContent = label;
  el.className = `small ${className}`;
  el.addEventListener('click', () => {
    el.disabled = true;
    void Promise.resolve(onClick()).finally(() => {
      el.disabled = false;
      void refresh();
    });
  });
  return el;
}

function renderBots(bots) {
  botsList.replaceChildren();
  botsCount.textContent = String(bots.length);
  botsEmpty.hidden = bots.length > 0;
  for (const bot of bots) {
    const li = document.createElement('li');
    li.className = 'bot-item';

    const meta = document.createElement('div');
    meta.className = 'bot-meta';
    const id = document.createElement('span');
    id.textContent = bot.botId;
    const state = document.createElement('span');
    state.textContent = bot.paused ? '已暂停（用户接管）' : 'Bot 运行中';
    meta.append(id, state);

    const actions = document.createElement('div');
    actions.className = 'bot-actions';
    actions.append(
      button(bot.paused ? '恢复 Bot' : '暂停 Bot', 'secondary', () =>
        send({ type: 'kc.control', botId: bot.botId, paused: !bot.paused }),
      ),
      button('改用当前标签页', 'secondary', () => send({ type: 'kc.borrow', botId: bot.botId })),
      button('归还标签页', 'secondary', () => send({ type: 'kc.release', botId: bot.botId })),
      button('关闭标签页', 'danger', () => send({ type: 'kc.closeTab', botId: bot.botId })),
    );
    li.append(meta, actions);
    botsList.append(li);
  }
}

function renderStatus(status) {
  if (!status) {
    statusText.textContent = '未知';
    return;
  }
  if (status.connected) {
    statusText.textContent = `已连接（127.0.0.1:${status.port ?? '?'}）`;
  } else if (status.connecting) {
    statusText.textContent = '自动连接中…';
  } else if (status.autoConnectDisabled) {
    statusText.textContent = '已断开（自动连接已暂停）';
  } else {
    statusText.textContent = '未连接（自动探测中）';
  }
  setError(status.lastError || '');
  renderBots(Array.isArray(status.bots) ? status.bots : []);
}

async function refresh() {
  const result = await send({ type: 'kc.status' });
  if (result && result.ok) renderStatus(result.status);
}

pairBtn.addEventListener('click', async () => {
  const code = pairInput.value.trim();
  if (!code) {
    setError('请粘贴设置页生成的配对码');
    return;
  }
  pairBtn.disabled = true;
  const result = await send({ type: 'kc.pair', code });
  pairBtn.disabled = false;
  if (!result || !result.ok) {
    setError((result && result.error) || '配对失败');
    return;
  }
  pairInput.value = '';
  setTimeout(() => void refresh(), 300);
});

resetBtn.addEventListener('click', async () => {
  await send({ type: 'kc.reset' });
  setError('');
  void refresh();
});

reconnectBtn.addEventListener('click', async () => {
  await send({ type: 'kc.reconnect' });
  setError('');
  setTimeout(() => void refresh(), 300);
});

void refresh();
const timer = setInterval(() => void refresh(), 1000);
window.addEventListener('unload', () => clearInterval(timer));
