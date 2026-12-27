import { createHash } from 'node:crypto';

/**
 * 左栏 Bot 双击「摘出独立对话窗口」的**纯逻辑**部分：渲染入口目标构造、入参校验、
 * 窗口注册表与平台标题栏选项。Electron 侧的窗口装配在
 * `bot-chat-window-electron.ts`（本文件不 import electron 运行时——主进程模块的
 * 单测约定：被测模块只 import node/shared，见 widget-window 先例）。
 *
 * - **移交语义**：同 botId 已有窗口 → focus 不重开（一个 Bot 一个对话窗口）；
 *   窗口关闭（closed）即出清。
 * - **窗口参数**：`?kcWindow=bot&botId=…[&conversationId=…]`，由主进程在打开时
 *   按校验后的入参拼接；渲染入口据此挂 BotChatWindowApp（只渲染该 Bot 的对话组件，
 *   无左栏 / 右栏）。
 * - **端口 A**：与主窗口 / 组件窗口同一条握手（每次加载新 pair，core 侧多客户端
 *   注册表接住）；core 重启时 index.ts 对主窗口与全部独立窗口补发端口。
 * - **窗口外观**：macOS `hiddenInset`（保留红绿灯与原生圆角 / 阴影）；Windows /
 *   Linux `hidden` + 原生 caption 三键（Window Controls Overlay）——与主窗口
 *   （window.ts）同款，保留系统边框 / 圆角 / 阴影与最大化 / 最小化 / 关闭按钮，
 *   标题栏由渲染层自绘（ChatView 的 detached 头部充当拖拽区）。
 */

/** 对话窗口默认 / 最小内容尺寸（只有对话组件，比主窗口收敛）。 */
export const BOT_CHAT_WINDOW_WIDTH = 960;
export const BOT_CHAT_WINDOW_HEIGHT = 760;
export const BOT_CHAT_WINDOW_MIN_WIDTH = 420;
export const BOT_CHAT_WINDOW_MIN_HEIGHT = 480;

export const BOT_CHAT_WINDOW_QUERY_KEY = 'kcWindow';
export const BOT_CHAT_WINDOW_QUERY_VALUE = 'bot';
/** 渲染入口查询参数：打开哪个 Bot（以及可选的直聊会话 id 提示）。 */
export const BOT_CHAT_WINDOW_BOT_PARAM = 'botId';
export const BOT_CHAT_WINDOW_CONVERSATION_PARAM = 'conversationId';

const MAX_ID_LENGTH = 200;

/** 渲染入口 URL 的两种落点（dev 走 dev server，prod 走 index.html + query）。 */
export type BotChatWindowTarget =
  { kind: 'url'; url: string } | { kind: 'file'; path: string; query: Record<string, string> };

export function buildBotChatWindowTarget(input: {
  isPackaged: boolean;
  devRendererUrl?: string;
  rendererIndexPath: string;
  botId: string;
  conversationId?: string;
}): BotChatWindowTarget {
  if (!input.isPackaged && input.devRendererUrl) {
    const url = new URL(input.devRendererUrl);
    if (!url.pathname.endsWith('/')) url.pathname = `${url.pathname}/`;
    url.searchParams.set(BOT_CHAT_WINDOW_QUERY_KEY, BOT_CHAT_WINDOW_QUERY_VALUE);
    url.searchParams.set(BOT_CHAT_WINDOW_BOT_PARAM, input.botId);
    if (input.conversationId !== undefined) {
      url.searchParams.set(BOT_CHAT_WINDOW_CONVERSATION_PARAM, input.conversationId);
    }
    return { kind: 'url', url: url.toString() };
  }
  const query: Record<string, string> = {
    [BOT_CHAT_WINDOW_QUERY_KEY]: BOT_CHAT_WINDOW_QUERY_VALUE,
    [BOT_CHAT_WINDOW_BOT_PARAM]: input.botId,
  };
  if (input.conversationId !== undefined) {
    query[BOT_CHAT_WINDOW_CONVERSATION_PARAM] = input.conversationId;
  }
  return { kind: 'file', path: input.rendererIndexPath, query };
}

export interface OpenBotChatInput {
  botId: string;
  conversationId?: string;
  title?: string;
}

/** `window:openBotChat` 的入参校验：主进程不信渲染层送来的对象，逐字段重验。 */
export function parseOpenBotChatInput(raw: unknown): OpenBotChatInput | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as { botId?: unknown; conversationId?: unknown; title?: unknown };
  const botId = nonEmptyId(candidate.botId);
  if (botId === null) return null;
  const result: OpenBotChatInput = { botId };
  if (candidate.conversationId !== undefined) {
    const conversationId = nonEmptyId(candidate.conversationId);
    if (conversationId === null) return null;
    result.conversationId = conversationId;
  }
  if (candidate.title !== undefined) {
    if (typeof candidate.title !== 'string' || candidate.title.length > MAX_ID_LENGTH) return null;
    const title = candidate.title.trim();
    if (title.length > 0) result.title = title;
  }
  return result;
}

function nonEmptyId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_ID_LENGTH) return null;
  if (trimmed.includes('\u0000')) return null;
  return trimmed;
}

/** 独立对话窗口的标题栏选项（与主窗口 window.ts 同款平台分支，抽取成纯函数便于单测）。 */
export interface BotChatWindowChromeOptions {
  titleBarStyle: 'hiddenInset' | 'hidden';
  trafficLightPosition?: { x: number; y: number };
  titleBarOverlay?: { color: string; symbolColor?: string };
}

export function botChatWindowChrome(
  platform: NodeJS.Platform,
  dark: boolean,
): BotChatWindowChromeOptions {
  if (platform === 'darwin') {
    return { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 12, y: 12 } };
  }
  // Windows / Linux：hidden + 原生 caption 三键叠加层（透明底），保留系统边框 /
  // 圆角 / 阴影与原生三键交互（Win11 最大化按钮的 Snap Layouts 也保留）。
  return {
    titleBarStyle: 'hidden',
    titleBarOverlay:
      platform === 'win32'
        ? { color: '#00000000', symbolColor: dark ? '#FFFFFF' : '#000000' }
        : { color: '#00000000' },
  };
}

/** 每个 Bot 一份窗口状态文件（位置 / 尺寸记忆互不覆盖；文件名用哈希避免路径注入）。 */
export function botChatWindowStateFileName(botId: string): string {
  const hash = createHash('sha1').update(botId).digest('hex').slice(0, 16);
  return `bot-chat-window-${hash}.json`;
}

/** 独立窗口主进程请求（渲染端设置深链等交给主窗口打开设置页）。 */
export interface OpenMainSettingsRequest {
  section: string | null;
  anchor: string | null;
}

export function parseOpenMainSettingsInput(raw: unknown): OpenMainSettingsRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const candidate = raw as { section?: unknown; anchor?: unknown };
  const section = optionalShortString(candidate.section);
  const anchor = optionalShortString(candidate.anchor);
  if (section === undefined || anchor === undefined) return null;
  return { section, anchor };
}

function optionalShortString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length > MAX_ID_LENGTH) return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

export interface BotChatWindowCreateInput {
  botId: string;
  conversationId?: string;
  title: string;
  target: BotChatWindowTarget;
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
  preloadPath: string;
  /** 渲染入口加载完成（did-finish-load）：此时补发端口 A。窗口引用由装配器回传。 */
  onDidLoad: (win: BotChatWindowLike) => void;
}

/** 注册表触到的窗口面（BrowserWindow 的结构子集；Electron 壳直接传真窗口）。 */
export interface BotChatWindowLike {
  id: number;
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
  close(): void;
  on(channel: 'closed', listener: () => void): unknown;
  webContents: { send(channel: string, payload: unknown): void };
}

export interface BotChatWindowHostOptions {
  isPackaged: boolean;
  preloadPath: string;
  rendererIndexPath: string;
  devRendererUrl?: string;
  /** 组装窗口（Electron 壳注入；测试用桩记录调用）。 */
  createWindow: (input: BotChatWindowCreateInput) => BotChatWindowLike;
  /**
   * 窗口加载完成（did-finish-load）的宿主侧回调：**端口 A 握手**在 index.ts 走这里
   * （`sendAppPort(win)`——渲染端只被动收 `core-port`，窗口加载必须主动补发）。
   */
  onWindowDidLoad?: (win: BotChatWindowLike) => void;
  log?: (message: string, error?: unknown) => void;
}

interface BotChatWindowEntry {
  win: BotChatWindowLike;
  botId: string;
}

/** 独立对话窗口注册表：按 botId 去重、closed 出清、退出 / 端口广播的统一出口。 */
export class BotChatWindowHost {
  readonly #options: BotChatWindowHostOptions;
  readonly #windows = new Map<number, BotChatWindowEntry>();

  constructor(options: BotChatWindowHostOptions) {
    this.#options = options;
  }

  /** `window:openBotChat`：校验 → 去重（同 Bot 聚焦）→ 开窗。返回是否新开了窗口。 */
  open(input: unknown): { opened: boolean } {
    const parsed = parseOpenBotChatInput(input);
    if (parsed === null) {
      this.#log('bot chat window open rejected: invalid payload');
      return { opened: false };
    }
    for (const entry of this.#windows.values()) {
      if (entry.botId === parsed.botId && !entry.win.isDestroyed()) {
        if (entry.win.isMinimized()) entry.win.restore();
        entry.win.focus();
        return { opened: false };
      }
    }
    const target = buildBotChatWindowTarget({
      isPackaged: this.#options.isPackaged,
      devRendererUrl: this.#options.devRendererUrl,
      rendererIndexPath: this.#options.rendererIndexPath,
      botId: parsed.botId,
      ...(parsed.conversationId !== undefined ? { conversationId: parsed.conversationId } : {}),
    });
    const win = this.#options.createWindow({
      botId: parsed.botId,
      ...(parsed.conversationId !== undefined ? { conversationId: parsed.conversationId } : {}),
      title: parsed.title ?? parsed.botId,
      target,
      width: BOT_CHAT_WINDOW_WIDTH,
      height: BOT_CHAT_WINDOW_HEIGHT,
      minWidth: BOT_CHAT_WINDOW_MIN_WIDTH,
      minHeight: BOT_CHAT_WINDOW_MIN_HEIGHT,
      preloadPath: this.#options.preloadPath,
      onDidLoad: (loaded) => {
        this.#options.onWindowDidLoad?.(loaded);
      },
    });
    this.#windows.set(win.id, { win, botId: parsed.botId });
    win.on('closed', () => {
      this.#windows.delete(win.id);
    });
    return { opened: true };
  }

  /** 端口 A 握手（did-finish-load / core 重启）与状态广播遍历的出口。 */
  eachWindow(visit: (win: BotChatWindowLike) => void): void {
    for (const entry of [...this.#windows.values()]) {
      if (entry.win.isDestroyed()) {
        this.#windows.delete(entry.win.id);
        continue;
      }
      visit(entry.win);
    }
  }

  /** before-quit：全部关闭（窗口都是普通查看面，关窗即销毁）。 */
  closeAll(): void {
    for (const entry of [...this.#windows.values()]) {
      if (!entry.win.isDestroyed()) entry.win.close();
    }
    this.#windows.clear();
  }

  #log(message: string, error?: unknown): void {
    if (this.#options.log !== undefined) this.#options.log(message, error);
    else console.warn(`[bot-chat-window] ${message}`);
  }
}
