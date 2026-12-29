import type { ImContact, ImContactListResult } from '@kepcup/chat-store';
import { t, type MessageKey } from '$lib/i18n';
import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
import {
  getPlatformChatApi,
  parseChatError,
  type PlatformChatApi,
} from '$lib/features/connect-im/platform-chat';

/**
 * 通讯录「真人联系人」tab 的状态与动作（Connect 真人 IM 通讯录，服务端
 * `/api/v1/im/contacts`，经 `platform.chat.*` IPC 访问——渲染层不直连网络）：
 * - `load()` 拉取通讯录（第一项恒为自己 `isSelf`）；未登录 Connect / 旧 preload
 *   不支持通讯录方法时落到对应状态，不当作错误弹窗；
 * - `saveMeta` / `deleteContact` / `blockContact` / `unblockContact` 成功后原地
 *   更新 / 移除列表项（同步刷新列表与计数），失败返回 false 并记录可读错误；
 * - 同一联系人同一时刻只允许一个动作在途（防重复点击）。
 */

export type ConnectContactsStatus =
  'idle' | 'loading' | 'ready' | 'unauthenticated' | 'unavailable' | 'error';

export type ConnectContactAction = 'meta' | 'delete' | 'block' | 'unblock';

export interface ConnectContactsDeps {
  api(): PlatformChatApi | null;
  /** 确保 Connect 聊天库可用（对应平台 preload / 主进程就绪）；未登录 / 不支持不算错误。 */
  prepare(): Promise<'ready' | 'unauthenticated' | 'unavailable'>;
}

export interface ContactMetaPatch {
  remark: string;
  tags: string[];
}

function normalizeContact(raw: ImContact): ImContact {
  return {
    ...raw,
    remark: typeof raw.remark === 'string' ? raw.remark : '',
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag) => typeof tag === 'string') : [],
    blocked: raw.blocked === true,
    isSelf: raw.isSelf === true,
  };
}

function normalizeContacts(result: ImContactListResult | null | undefined): ImContact[] {
  const items = Array.isArray(result?.items) ? result.items : [];
  return items.filter((item) => typeof item?.userId === 'string').map(normalizeContact);
}

export function contactMetaErrorText(error: unknown, fallbackKey: MessageKey): string {
  const info = parseChatError(error);
  switch (info.code) {
    case 'CONTACT_BLOCKED':
      return t('contacts.errContactBlocked');
    case 'CONTACT_NOT_FOUND':
      return t('contacts.errContactNotFound');
    case 'USER_NOT_FOUND':
      return t('contacts.errUserNotFound');
    case 'IM_DISABLED':
      return t('contacts.errImDisabled');
    case 'CHAT_NO_API':
    case 'CHAT_NOT_OPEN':
      return t('contacts.errNotConnected');
    case 'CHAT_INVALID_INPUT':
      return t('contacts.errInvalidInput');
    default:
      return t(fallbackKey);
  }
}

export class ConnectContactsState {
  status = $state<ConnectContactsStatus>('idle');
  contacts = $state<ImContact[]>([]);
  error = $state<string | null>(null);
  /** 按 userId 的在途动作（null = 空闲）：按钮 loading / 防重复点击。 */
  pending = $state<Record<string, ConnectContactAction | null>>({});
  /** 最近一次动作失败的可读提示（视图用它弹 toast，或在编辑页内展示）。 */
  lastError = $state<string | null>(null);

  readonly #deps: ConnectContactsDeps;

  constructor(deps?: ConnectContactsDeps) {
    this.#deps = deps ?? defaultConnectContactsDeps();
  }

  get selfContact(): ImContact | null {
    return this.contacts.find((contact) => contact.isSelf) ?? null;
  }

  contactOf(userId: string): ImContact | null {
    return this.contacts.find((contact) => contact.userId === userId) ?? null;
  }

  /** 当前是否允许对该联系人发起动作（自己 / 列表外 / 已有动作在途都不允许）。 */
  canAct(userId: string): boolean {
    if (this.pending[userId] !== undefined && this.pending[userId] !== null) return false;
    const contact = this.contactOf(userId);
    return contact !== null && !contact.isSelf;
  }

  isPending(userId: string, action?: ConnectContactAction): boolean {
    const current = this.pending[userId] ?? null;
    if (current === null) return false;
    return action === undefined ? true : current === action;
  }

  #setPending(userId: string, action: ConnectContactAction | null): void {
    this.pending = { ...this.pending, [userId]: action };
  }

  #replaceContact(updated: ImContact): void {
    const normalized = normalizeContact(updated);
    if (this.contacts.some((contact) => contact.userId === normalized.userId)) {
      this.contacts = this.contacts.map((contact) =>
        contact.userId === normalized.userId ? normalized : contact,
      );
    } else {
      this.contacts = [...this.contacts, normalized];
    }
  }

  /**
   * 拉取通讯录。`silent` 重拉（已就绪时重新进入 tab）保持列表可见、失败不翻错误态
   * （保留已有列表，只记 lastError）；首次加载 / 重试走完整状态机。
   */
  async load(options: { silent?: boolean } = {}): Promise<void> {
    const api = this.#deps.api();
    if (api === null || typeof api.listImContacts !== 'function') {
      this.status = 'unavailable';
      this.contacts = [];
      return;
    }
    const silent = options.silent === true && this.status === 'ready';
    if (!silent) {
      this.status = 'loading';
      this.error = null;
    }
    try {
      const outcome = await this.#deps.prepare();
      if (outcome === 'unauthenticated') {
        this.status = 'unauthenticated';
        this.contacts = [];
        return;
      }
      if (outcome === 'unavailable') {
        this.status = 'unavailable';
        this.contacts = [];
        return;
      }
      const result = await api.listImContacts();
      this.contacts = normalizeContacts(result);
      this.status = 'ready';
      this.error = null;
    } catch (error) {
      const info = parseChatError(error);
      if (info.code === 'CHAT_NOT_OPEN' || info.code === 'CHAT_NO_API') {
        this.status = 'unauthenticated';
        this.contacts = [];
        return;
      }
      const message = contactMetaErrorText(error, 'contacts.peopleLoadFailed');
      if (silent) {
        this.lastError = message;
        return;
      }
      this.status = 'error';
      this.error = message;
      this.contacts = [];
    }
  }

  /** 保存联系人备注与标签（PUT 全量替换）。成功返回 true 并原地更新列表项。 */
  async saveMeta(userId: string, patch: ContactMetaPatch): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.updateImContactMeta !== 'function') return false;
    if (!this.canAct(userId)) return false;
    this.#setPending(userId, 'meta');
    this.lastError = null;
    try {
      const updated = await api.updateImContactMeta({
        userId,
        remark: patch.remark,
        tags: patch.tags,
      });
      this.#replaceContact(updated);
      return true;
    } catch (error) {
      this.lastError = contactMetaErrorText(error, 'contacts.errSaveMetaFailed');
      return false;
    } finally {
      this.#setPending(userId, null);
    }
  }

  /** 删除联系人（服务端软删：清备注 / 标签 / 拉黑并从通讯录移除；1:1 会话保留）。 */
  async deleteContact(userId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.deleteImContact !== 'function') return false;
    if (!this.canAct(userId)) return false;
    this.#setPending(userId, 'delete');
    this.lastError = null;
    try {
      await api.deleteImContact({ userId });
      this.contacts = this.contacts.filter((contact) => contact.userId !== userId);
      return true;
    } catch (error) {
      this.lastError = contactMetaErrorText(error, 'contacts.errDeleteFailed');
      return false;
    } finally {
      this.#setPending(userId, null);
    }
  }

  /** 拉黑联系人（返回 blocked=true 的条目并原地更新；仍保留在通讯录列表里）。 */
  async blockContact(userId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.blockImContact !== 'function') return false;
    if (!this.canAct(userId)) return false;
    this.#setPending(userId, 'block');
    this.lastError = null;
    try {
      const updated = await api.blockImContact({ userId });
      this.#replaceContact({ ...(this.contactOf(userId) ?? updated), ...updated, blocked: true });
      return true;
    } catch (error) {
      this.lastError = contactMetaErrorText(error, 'contacts.errBlockFailed');
      return false;
    } finally {
      this.#setPending(userId, null);
    }
  }

  /** 解除拉黑联系人（原地更新 blocked=false）。 */
  async unblockContact(userId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.unblockImContact !== 'function') return false;
    if (!this.canAct(userId)) return false;
    this.#setPending(userId, 'unblock');
    this.lastError = null;
    try {
      const updated = await api.unblockImContact({ userId });
      this.#replaceContact({ ...(this.contactOf(userId) ?? updated), ...updated, blocked: false });
      return true;
    } catch (error) {
      this.lastError = contactMetaErrorText(error, 'contacts.errUnblockFailed');
      return false;
    } finally {
      this.#setPending(userId, null);
    }
  }

  /** 重新加载列表（无连接 / 未登录时就是普通 load）。 */
  async refresh(): Promise<void> {
    await this.load();
  }
}

function waitForConnectImReady(timeoutMs = 5000): Promise<void> {
  if (connectIm.status !== 'loading') return Promise.resolve();
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (connectIm.status !== 'loading' || Date.now() - startedAt >= timeoutMs) {
        clearInterval(timer);
        resolve();
      }
    }, 50);
  });
}

/** 默认依赖：平台 preload 的 platform.chat + Connect 状态初始化（connectIm.init 幂等）。 */
export function defaultConnectContactsDeps(): ConnectContactsDeps {
  return {
    api: () => getPlatformChatApi(),
    prepare: async () => {
      const api = getPlatformChatApi();
      if (api === null || typeof api.listImContacts !== 'function') return 'unavailable';
      if (connectIm.status !== 'ready') await connectIm.init();
      await waitForConnectImReady();
      if (connectIm.status === 'unauthenticated') return 'unauthenticated';
      if (connectIm.status === 'ready') return 'ready';
      if (connectIm.status === 'error') {
        throw new Error(connectIm.error ?? t('contacts.peopleLoadFailed'));
      }
      return 'unavailable';
    },
  };
}

export const connectContacts = new ConnectContactsState();
