import type { ImContact, ImContactListResult } from '@kepcup/chat-store';
import { t, type MessageKey } from '$lib/i18n';
import { connectIm } from '$lib/features/connect-im/connect-im.svelte';
import {
  getPlatformChatApi,
  parseChatError,
  type PlatformChatApi,
} from '$lib/features/connect-im/platform-chat';
import { registerConnectAccountReset } from '$lib/features/connect-im/connect-account-reset';
import { isValidRemarkAvatarDataUrl } from './contact-edit';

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
  /** 当前登录用户的 userId（自保兜底：即使服务端漏标 isSelf 也不允许对自己动作）。 */
  selfUserId?(): string | null;
}

export interface ContactMetaPatch {
  remark: string;
  tags: string[];
  /**
   * 备注头像 data URL；`null` 表示清除。省略时保留服务端当前值（PUT 是全量替换，
   * 省略字段会被服务端当成清除，这里在状态下层兜底避免只改备注名时误清头像）。
   */
  remarkAvatar?: string | null;
}

function normalizeContact(raw: ImContact): ImContact {
  const tags: string[] = [];
  if (Array.isArray(raw.tags)) {
    for (const tag of raw.tags) {
      if (typeof tag !== 'string') continue;
      const trimmed = tag.trim();
      if (trimmed.length > 0 && !tags.includes(trimmed)) tags.push(trimmed);
    }
  }
  const isSelf = raw.isSelf === true;
  return {
    ...raw,
    // 服务端字段缺失 / 非字符串时兜底成空串（视图多处 trim / Array.from，不能是 undefined）。
    displayName: typeof raw.displayName === 'string' ? raw.displayName : '',
    avatarUrl: typeof raw.avatarUrl === 'string' ? raw.avatarUrl : null,
    remark: typeof raw.remark === 'string' ? raw.remark : '',
    remarkAvatar:
      !isSelf && typeof raw.remarkAvatar === 'string' && raw.remarkAvatar.length > 0
        ? raw.remarkAvatar
        : null,
    tags,
    blocked: raw.blocked === true,
    isSelf,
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
    case 'UNAUTHORIZED':
      return t('contacts.errUnauthorized');
    case 'CHAT_INVALID_INPUT':
    case 'INVALID_REQUEST':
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
  /** 加载时序序号：每次 load 自增；只有仍是当前序号的响应才允许写状态。 */
  #loadSeq = 0;
  /** 账号代次：reset() 自增；旧代次在途的写操作完成后不得再写回新的账号状态。 */
  #epoch = 0;

  constructor(deps?: ConnectContactsDeps) {
    this.#deps = deps ?? defaultConnectContactsDeps();
  }

  get selfContact(): ImContact | null {
    return this.contacts.find((contact) => contact.isSelf) ?? null;
  }

  contactOf(userId: string): ImContact | null {
    return this.contacts.find((contact) => contact.userId === userId) ?? null;
  }

  /** 当前登录用户 userId（自保兜底；未知时 null）。 */
  get selfUserId(): string | null {
    return this.#deps.selfUserId?.() ?? connectIm.selfUserId;
  }

  /** 该条目是否是当前登录用户自己（isSelf 标记，或 userId 与服务端登录用户一致）。 */
  isSelfContact(contact: ImContact): boolean {
    if (contact.isSelf) return true;
    const selfId = this.selfUserId;
    return selfId !== null && contact.userId === selfId;
  }

  /** 当前是否允许对该联系人发起动作（自己 / 列表外 / 已有动作在途都不允许）。 */
  canAct(userId: string): boolean {
    if (this.pending[userId] !== undefined && this.pending[userId] !== null) return false;
    const contact = this.contactOf(userId);
    return contact !== null && !this.isSelfContact(contact);
  }

  /**
   * 写操作成功后让在途 load 作废：更早发出的 GET 晚回来不能覆盖刚写入的结果
   * （已删联系人复活 / 备注回退）。非静默 load 被作废时落回就绪态（写操作成功
   * 说明列表此前已就绪）。
   */
  #invalidateInflightLoad(): void {
    this.#loadSeq += 1;
    if (this.status === 'loading') {
      this.status = 'ready';
      this.error = null;
    }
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
    const seq = ++this.#loadSeq;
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
      // 过期响应（更新的 load 或写操作已经发生）一律丢弃，不覆盖当前状态。
      if (seq !== this.#loadSeq) return;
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
      if (seq !== this.#loadSeq) return;
      this.contacts = normalizeContacts(result);
      this.status = 'ready';
      this.error = null;
    } catch (error) {
      if (seq !== this.#loadSeq) return;
      const info = parseChatError(error);
      if (info.code === 'CHAT_NOT_OPEN' || info.code === 'UNAUTHORIZED' || info.status === 401) {
        this.status = 'unauthenticated';
        this.contacts = [];
        return;
      }
      if (info.code === 'CHAT_NO_API') {
        this.status = 'unavailable';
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

  /** 保存联系人备注、备注头像与标签（PUT 全量替换）。成功返回 true 并原地更新列表项。 */
  async saveMeta(userId: string, patch: ContactMetaPatch): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.updateImContactMeta !== 'function') return false;
    if (!this.canAct(userId)) return false;
    const remarkAvatar =
      patch.remarkAvatar === undefined
        ? (this.contactOf(userId)?.remarkAvatar ?? null)
        : patch.remarkAvatar;
    if (remarkAvatar !== null && !isValidRemarkAvatarDataUrl(remarkAvatar)) {
      this.lastError = t('contacts.errRemarkAvatarInvalid');
      return false;
    }
    const epoch = this.#epoch;
    this.#setPending(userId, 'meta');
    this.lastError = null;
    try {
      const updated = await api.updateImContactMeta({
        userId,
        remark: patch.remark,
        remarkAvatar,
        tags: patch.tags,
      });
      if (epoch !== this.#epoch) return false;
      // 旧版 Connect 服务端会忽略未知的 remarkAvatar 字段但返回 200：回包没存住时
      // 不能提示「修改成功」（否则 UI 仍显示占位图，用户误以为保存了）。
      if (remarkAvatar !== null && updated.remarkAvatar !== remarkAvatar) {
        this.lastError = t('contacts.errRemarkAvatarNotSaved');
        return false;
      }
      this.#invalidateInflightLoad();
      this.#replaceContact(updated);
      return true;
    } catch (error) {
      if (epoch !== this.#epoch) return false;
      this.lastError = contactMetaErrorText(error, 'contacts.errSaveMetaFailed');
      return false;
    } finally {
      if (epoch === this.#epoch) this.#setPending(userId, null);
    }
  }

  /**
   * 只更新备注头像（保存后立即调用）：PUT 是全量替换，用服务端已保存的备注名与标签
   * 拼齐其余字段，不带上用户尚未点保存的草稿，避免改头像顺带提交半成品文字。
   * `remarkAvatar` 传 null 表示清除备注头像（回落对方公开头像）。
   */
  async saveRemarkAvatar(userId: string, remarkAvatar: string | null): Promise<boolean> {
    const current = this.contactOf(userId);
    if (current === null) return false;
    return this.saveMeta(userId, {
      remark: current.remark,
      tags: [...current.tags],
      remarkAvatar,
    });
  }

  /** 删除联系人（服务端软删：清备注 / 备注头像 / 标签 / 拉黑并从通讯录移除；1:1 会话保留）。 */
  async deleteContact(userId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.deleteImContact !== 'function') return false;
    if (!this.canAct(userId)) return false;
    const epoch = this.#epoch;
    this.#setPending(userId, 'delete');
    this.lastError = null;
    try {
      await api.deleteImContact({ userId });
      if (epoch !== this.#epoch) return false;
      this.#invalidateInflightLoad();
      this.contacts = this.contacts.filter((contact) => contact.userId !== userId);
      return true;
    } catch (error) {
      if (epoch !== this.#epoch) return false;
      this.lastError = contactMetaErrorText(error, 'contacts.errDeleteFailed');
      return false;
    } finally {
      if (epoch === this.#epoch) this.#setPending(userId, null);
    }
  }

  /** 拉黑联系人（返回 blocked=true 的条目并原地更新；仍保留在通讯录列表里）。 */
  async blockContact(userId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.blockImContact !== 'function') return false;
    if (!this.canAct(userId)) return false;
    const epoch = this.#epoch;
    this.#setPending(userId, 'block');
    this.lastError = null;
    try {
      const updated = await api.blockImContact({ userId });
      if (epoch !== this.#epoch) return false;
      this.#invalidateInflightLoad();
      this.#replaceContact({ ...(this.contactOf(userId) ?? updated), ...updated, blocked: true });
      return true;
    } catch (error) {
      if (epoch !== this.#epoch) return false;
      this.lastError = contactMetaErrorText(error, 'contacts.errBlockFailed');
      return false;
    } finally {
      if (epoch === this.#epoch) this.#setPending(userId, null);
    }
  }

  /** 解除拉黑联系人（原地更新 blocked=false）。 */
  async unblockContact(userId: string): Promise<boolean> {
    const api = this.#deps.api();
    if (api === null || typeof api.unblockImContact !== 'function') return false;
    if (!this.canAct(userId)) return false;
    const epoch = this.#epoch;
    this.#setPending(userId, 'unblock');
    this.lastError = null;
    try {
      const updated = await api.unblockImContact({ userId });
      if (epoch !== this.#epoch) return false;
      this.#invalidateInflightLoad();
      this.#replaceContact({ ...(this.contactOf(userId) ?? updated), ...updated, blocked: false });
      return true;
    } catch (error) {
      if (epoch !== this.#epoch) return false;
      this.lastError = contactMetaErrorText(error, 'contacts.errUnblockFailed');
      return false;
    } finally {
      if (epoch === this.#epoch) this.#setPending(userId, null);
    }
  }

  /**
   * 复位账号级状态（Connect 登出 / 切账号时由 `connectIm.restart()` 统一触发）：
   * 清空联系人并回到可预载的 `idle`，同时作废在途加载（旧响应 / 旧写操作不得回写）。
   */
  reset(): void {
    this.#epoch += 1;
    this.#loadSeq += 1;
    this.status = 'idle';
    this.contacts = [];
    this.error = null;
    this.lastError = null;
    this.pending = {};
  }

  /** 重新加载列表（无连接 / 未登录时就是普通 load）。 */
  async refresh(): Promise<void> {
    await this.load();
  }
}

export function waitForConnectImReady(timeoutMs = 5000): Promise<void> {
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
    selfUserId: () => connectIm.selfUserId,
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

// Connect 登出 / 切账号（connectIm.restart）时复位，避免旧账号数据残留。
registerConnectAccountReset(() => connectContacts.reset());
