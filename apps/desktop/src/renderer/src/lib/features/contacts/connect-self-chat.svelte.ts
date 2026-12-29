import { t } from '$lib/i18n';
import { toast } from 'svelte-sonner';
import { shell } from '$lib/stores/shell.svelte';
import { connectIm, type ConnectImStatus } from '$lib/features/connect-im/connect-im.svelte';
import { waitForConnectImReady } from './connect-contacts.svelte';

/**
 * 通讯录「自己」条目的「给自己发消息」动作（Connect 自我会话 / Saved Messages）：
 * - 单次只允许一个在途打开（防连点重复请求 / 重复 select）；
 * - Connect 尚未初始化时先 init，仍在 loading 时等待就绪，不把「初始化中」
 *   误报成「尚未连接」；
 * - 状态区分：unauthenticated → 登录引导；error → 具体错误；等待超时仍未就绪
 *   → 「尚未就绪，请稍后重试」；ready 后打开自我会话并进入 Connect 视图。
 */

export interface ConnectSelfChatDeps {
  status(): ConnectImStatus;
  init(): Promise<void>;
  waitReady(): Promise<void>;
  error(): string | null;
  openSelfConversation(): Promise<string>;
  openConversation(conversationId: string): void;
  notifyError(message: string): void;
}

function defaultDeps(): ConnectSelfChatDeps {
  return {
    status: () => connectIm.status,
    init: () => connectIm.init(),
    waitReady: () => waitForConnectImReady(),
    error: () => connectIm.error,
    openSelfConversation: () => connectIm.openSelfConversation(),
    openConversation: (conversationId) => shell.openConnectIm(conversationId),
    notifyError: (message) => toast.error(message),
  };
}

export interface ConnectContactChatDeps {
  status(): ConnectImStatus;
  init(): Promise<void>;
  waitReady(): Promise<void>;
  error(): string | null;
  openDirect(userId: string): Promise<string>;
  openConversation(conversationId: string): void;
  notifyError(message: string): void;
}

function defaultContactDeps(): ConnectContactChatDeps {
  return {
    status: () => connectIm.status,
    init: () => connectIm.init(),
    waitReady: () => waitForConnectImReady(),
    error: () => connectIm.error,
    openDirect: (userId) => connectIm.createDirect(userId),
    openConversation: (conversationId) => shell.openConnectIm(conversationId),
    notifyError: (message) => toast.error(message),
  };
}

/**
 * 通讯录「真人联系人详情」顶部卡片「发送消息」动作（打开 / 创建与该联系人的 1:1
 * 会话并进入 Connect 视图）：前置状态判定与防重同 ConnectSelfChatOpener。
 */
export class ConnectContactChatOpener {
  pending = $state(false);
  readonly #deps: ConnectContactChatDeps;

  constructor(deps: ConnectContactChatDeps = defaultContactDeps()) {
    this.#deps = deps;
  }

  async open(userId: string): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    try {
      if (this.#deps.status() === 'idle') await this.#deps.init();
      if (this.#deps.status() === 'loading') await this.#deps.waitReady();
      const status = this.#deps.status();
      if (status === 'unauthenticated') {
        this.#deps.notifyError(t('connectIm.notLoggedInHint'));
        return;
      }
      if (status === 'error') {
        this.#deps.notifyError(this.#deps.error() ?? t('connectIm.notConnected'));
        return;
      }
      if (status !== 'ready') {
        this.#deps.notifyError(t('connectIm.selfChatNotReady'));
        return;
      }
      const conversationId = await this.#deps.openDirect(userId);
      this.#deps.openConversation(conversationId);
    } catch (error) {
      this.#deps.notifyError(error instanceof Error ? error.message : t('common.actionFailed'));
    } finally {
      this.pending = false;
    }
  }
}

export class ConnectSelfChatOpener {
  /** 在途标志：按钮禁用 + 忽略重复触发。 */
  pending = $state(false);
  readonly #deps: ConnectSelfChatDeps;

  constructor(deps: ConnectSelfChatDeps = defaultDeps()) {
    this.#deps = deps;
  }

  async open(): Promise<void> {
    if (this.pending) return;
    this.pending = true;
    try {
      if (this.#deps.status() === 'idle') await this.#deps.init();
      if (this.#deps.status() === 'loading') await this.#deps.waitReady();
      const status = this.#deps.status();
      if (status === 'unauthenticated') {
        this.#deps.notifyError(t('connectIm.notLoggedInHint'));
        return;
      }
      if (status === 'error') {
        this.#deps.notifyError(this.#deps.error() ?? t('connectIm.notConnected'));
        return;
      }
      if (status !== 'ready') {
        this.#deps.notifyError(t('connectIm.selfChatNotReady'));
        return;
      }
      const conversationId = await this.#deps.openSelfConversation();
      this.#deps.openConversation(conversationId);
    } catch (error) {
      this.#deps.notifyError(error instanceof Error ? error.message : t('common.actionFailed'));
    } finally {
      this.pending = false;
    }
  }
}
