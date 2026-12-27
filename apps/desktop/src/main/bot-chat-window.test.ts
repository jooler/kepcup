import { describe, expect, test } from 'vitest';
import {
  BOT_CHAT_WINDOW_HEIGHT,
  BOT_CHAT_WINDOW_MIN_HEIGHT,
  BOT_CHAT_WINDOW_MIN_WIDTH,
  BOT_CHAT_WINDOW_WIDTH,
  BotChatWindowHost,
  botChatWindowChrome,
  botChatWindowStateFileName,
  buildBotChatWindowTarget,
  parseOpenBotChatInput,
  parseOpenMainSettingsInput,
  type BotChatWindowHostOptions,
  type BotChatWindowLike,
} from './bot-chat-window';

interface FakeWindow {
  win: BotChatWindowLike;
  sends: Array<{ channel: string; payload: unknown }>;
  focused: number;
  restored: number;
  closed: number;
  setMinimized(value: boolean): void;
  closeNow(): void;
}

function fakeWindow(id: number): FakeWindow {
  const state = {
    destroyed: false,
    minimized: false,
    focused: 0,
    restored: 0,
    closed: 0,
    sends: [] as Array<{ channel: string; payload: unknown }>,
    listener: undefined as (() => void) | undefined,
  };
  const win: BotChatWindowLike = {
    id,
    isDestroyed: () => state.destroyed,
    isMinimized: () => state.minimized,
    restore: () => {
      state.restored += 1;
    },
    focus: () => {
      state.focused += 1;
    },
    close: () => {
      state.closed += 1;
      state.destroyed = true;
      state.listener?.();
    },
    on: (_channel: 'closed', listener: () => void) => {
      state.listener = listener;
      return {};
    },
    webContents: {
      send: (channel: string, payload: unknown) => {
        state.sends.push({ channel, payload });
      },
    },
  };
  return {
    win,
    get sends() {
      return state.sends;
    },
    get focused() {
      return state.focused;
    },
    get restored() {
      return state.restored;
    },
    get closed() {
      return state.closed;
    },
    setMinimized(value: boolean) {
      state.minimized = value;
    },
    closeNow() {
      state.destroyed = true;
      state.listener?.();
    },
  };
}

describe('buildBotChatWindowTarget', () => {
  test('dev：dev server URL 带 kcWindow=bot + botId（保留已有查询参数）', () => {
    const target = buildBotChatWindowTarget({
      isPackaged: false,
      devRendererUrl: 'http://localhost:5173/?foo=1',
      rendererIndexPath: '/app/index.html',
      botId: 'bot-1',
    });
    expect(target.kind).toBe('url');
    if (target.kind !== 'url') return;
    const url = new URL(target.url);
    expect(url.origin).toBe('http://localhost:5173');
    expect(url.searchParams.get('kcWindow')).toBe('bot');
    expect(url.searchParams.get('botId')).toBe('bot-1');
    expect(url.searchParams.get('foo')).toBe('1');
    expect(url.searchParams.has('conversationId')).toBe(false);
  });

  test('prod：file 落点 + query 对象（含可选 conversationId）', () => {
    const target = buildBotChatWindowTarget({
      isPackaged: true,
      devRendererUrl: 'http://localhost:5173',
      rendererIndexPath: '/app/index.html',
      botId: 'bot/1',
      conversationId: 'conv-9',
    });
    expect(target).toEqual({
      kind: 'file',
      path: '/app/index.html',
      query: { kcWindow: 'bot', botId: 'bot/1', conversationId: 'conv-9' },
    });
  });
});

describe('parseOpenBotChatInput', () => {
  test('接受合法载荷并保守 trim', () => {
    expect(parseOpenBotChatInput({ botId: ' bot-1 ', title: ' 小明 ' })).toEqual({
      botId: 'bot-1',
      title: '小明',
    });
    expect(parseOpenBotChatInput({ botId: 'bot-1', conversationId: 'conv-1' })).toEqual({
      botId: 'bot-1',
      conversationId: 'conv-1',
    });
  });

  test('拒绝空 / 非字符串 / 过长 / 空字符', () => {
    expect(parseOpenBotChatInput(null)).toBeNull();
    expect(parseOpenBotChatInput({})).toBeNull();
    expect(parseOpenBotChatInput({ botId: '   ' })).toBeNull();
    expect(parseOpenBotChatInput({ botId: 42 })).toBeNull();
    expect(parseOpenBotChatInput({ botId: 'a'.repeat(201) })).toBeNull();
    expect(parseOpenBotChatInput({ botId: 'a\u0000b' })).toBeNull();
    expect(parseOpenBotChatInput({ botId: 'bot-1', conversationId: '' })).toBeNull();
    expect(parseOpenBotChatInput({ botId: 'bot-1', title: 'a'.repeat(201) })).toBeNull();
  });

  test('空标题省略（由宿主回退 botId）', () => {
    expect(parseOpenBotChatInput({ botId: 'bot-1', title: '  ' })).toEqual({ botId: 'bot-1' });
  });
});

describe('parseOpenMainSettingsInput', () => {
  test('接受分区 / 锚点字符串，空值归一为 null', () => {
    expect(parseOpenMainSettingsInput({ section: 'models', anchor: 'default-model' })).toEqual({
      section: 'models',
      anchor: 'default-model',
    });
    expect(parseOpenMainSettingsInput({ section: '', anchor: null })).toEqual({
      section: null,
      anchor: null,
    });
    expect(parseOpenMainSettingsInput({})).toEqual({ section: null, anchor: null });
  });

  test('拒绝非法类型与超长字符串', () => {
    expect(parseOpenMainSettingsInput(null)).toBeNull();
    expect(parseOpenMainSettingsInput({ section: 42 })).toBeNull();
    expect(parseOpenMainSettingsInput({ anchor: 'a'.repeat(201) })).toBeNull();
  });
});

describe('botChatWindowChrome', () => {
  test('macOS：hiddenInset 保留红绿灯 + 原生圆角阴影', () => {
    expect(botChatWindowChrome('darwin', false)).toEqual({
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 12, y: 12 },
    });
  });

  test('Windows：hidden + 透明 titleBarOverlay（字形色随明暗）', () => {
    expect(botChatWindowChrome('win32', false)).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: '#000000' },
    });
    expect(botChatWindowChrome('win32', true)).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000', symbolColor: '#FFFFFF' },
    });
  });

  test('Linux：hidden + 透明 titleBarOverlay（不定制字形色）', () => {
    expect(botChatWindowChrome('linux', true)).toEqual({
      titleBarStyle: 'hidden',
      titleBarOverlay: { color: '#00000000' },
    });
  });
});

describe('botChatWindowStateFileName', () => {
  test('按 botId 稳定且互不碰撞；不含原始 id（防路径注入）', () => {
    const a = botChatWindowStateFileName('bot-1');
    const b = botChatWindowStateFileName('bot-1');
    const c = botChatWindowStateFileName('bot-2');
    const tricky = botChatWindowStateFileName('../evil/path');
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a).toMatch(/^bot-chat-window-[0-9a-f]{16}\.json$/);
    expect(tricky).toMatch(/^bot-chat-window-[0-9a-f]{16}\.json$/);
    expect(tricky).not.toContain('evil');
  });
});

describe('BotChatWindowHost', () => {
  function setup() {
    const created: Array<{
      id: number;
      botId: string;
      title: string;
      target: unknown;
      input: unknown;
    }> = [];
    const windows: FakeWindow[] = [];
    const didLoad: BotChatWindowLike[] = [];
    const options: BotChatWindowHostOptions = {
      isPackaged: false,
      preloadPath: '/app/preload.cjs',
      rendererIndexPath: '/app/index.html',
      devRendererUrl: 'http://localhost:5173',
      onWindowDidLoad: (win) => didLoad.push(win),
      createWindow: (input) => {
        const fake = fakeWindow(created.length + 1);
        windows.push(fake);
        created.push({
          id: fake.win.id,
          botId: input.botId,
          title: input.title,
          target: input.target,
          input: { ...input, onDidLoad: undefined },
        });
        input.onDidLoad(fake.win);
        return fake.win;
      },
    };
    const host = new BotChatWindowHost(options);
    return { host, created, windows, didLoad };
  }

  test('开窗参数：尺寸 / 最小尺寸 / 标题 / 目标 URL + did-finish-load 触发端口回调', () => {
    const { host, created, didLoad } = setup();
    expect(host.open({ botId: 'bot-1', conversationId: 'conv-1', title: '助手' })).toEqual({
      opened: true,
    });
    expect(created).toHaveLength(1);
    const entry = created[0]!;
    expect(entry.title).toBe('助手');
    expect(entry.botId).toBe('bot-1');
    expect(entry.target).toEqual({
      kind: 'url',
      url: 'http://localhost:5173/?kcWindow=bot&botId=bot-1&conversationId=conv-1',
    });
    expect(entry.input).toMatchObject({
      width: BOT_CHAT_WINDOW_WIDTH,
      height: BOT_CHAT_WINDOW_HEIGHT,
      minWidth: BOT_CHAT_WINDOW_MIN_WIDTH,
      minHeight: BOT_CHAT_WINDOW_MIN_HEIGHT,
      preloadPath: '/app/preload.cjs',
    });
    expect(didLoad).toHaveLength(1);
  });

  test('同 botId 再次打开：聚焦现有窗口（最小化则 restore），不新建', () => {
    const { host, created, windows } = setup();
    host.open({ botId: 'bot-1', title: '助手' });
    windows[0]!.setMinimized(true);
    expect(host.open({ botId: 'bot-1', title: '助手' })).toEqual({ opened: false });
    expect(created).toHaveLength(1);
    expect(windows[0]!.restored).toBe(1);
    expect(windows[0]!.focused).toBe(1);
  });

  test('不同 botId 各自开窗；关闭后从注册表出清，可重新打开', () => {
    const { host, created, windows } = setup();
    host.open({ botId: 'bot-1' });
    host.open({ botId: 'bot-2' });
    expect(created).toHaveLength(2);
    windows[0]!.win.close();
    expect(windows[0]!.closed).toBe(1);
    expect(host.open({ botId: 'bot-1' })).toEqual({ opened: true });
    expect(created).toHaveLength(3);
  });

  test('非法载荷被拒绝，不建窗', () => {
    const { host, created } = setup();
    expect(host.open({ botId: '' })).toEqual({ opened: false });
    expect(host.open(null)).toEqual({ opened: false });
    expect(created).toHaveLength(0);
  });

  test('eachWindow 跳过已销毁窗口；closeAll 关闭全部并清空', () => {
    const { host, windows } = setup();
    host.open({ botId: 'bot-1' });
    host.open({ botId: 'bot-2' });
    const visited: number[] = [];
    host.eachWindow((win) => visited.push(win.id));
    expect(visited).toEqual([1, 2]);
    windows[0]!.closeNow();
    const after: number[] = [];
    host.eachWindow((win) => after.push(win.id));
    expect(after).toEqual([2]);
    host.closeAll();
    expect(windows[1]!.closed).toBe(1);
    const empty: number[] = [];
    host.eachWindow((win) => empty.push(win.id));
    expect(empty).toEqual([]);
  });
});
