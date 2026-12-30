import { rmSync } from 'node:fs';
import { ChatStore, type ChatStoreOptions } from './store.js';
import type { ChatKeyStore } from './key-store.js';
import { chatAccountPaths } from './paths.js';

export interface ChatAccountManagerOptions extends Omit<ChatStoreOptions, 'accountId'> {
  keyStore: ChatKeyStore;
}

/**
 * 账号切换 / 退出登录管理：
 * - `openAccount(userId)` 只打开该账号目录的库与附件目录（物理隔离），切换即关闭上一个；
 * - `logout()` 仅清内存态（关闭库句柄），**不清理本地聊天数据与密钥**；
 * - `clearAccount(userId)` 才删除目录并删除安全存储中的库密钥。
 */
export class ChatAccountManager {
  readonly #options: ChatAccountManagerOptions;
  #current: ChatStore | null = null;

  constructor(options: ChatAccountManagerOptions) {
    this.#options = options;
  }

  get current(): ChatStore | null {
    return this.#current;
  }

  get currentAccountId(): string | null {
    return this.#current?.accountId ?? null;
  }

  async openAccount(accountId: string): Promise<ChatStore> {
    if (this.#current !== null) {
      if (this.#current.accountId === accountId) return this.#current;
      this.#current.close();
      this.#current = null;
    }
    const store = new ChatStore({ ...this.#options, accountId });
    await store.open();
    this.#current = store;
    return store;
  }

  requireCurrent(): ChatStore {
    if (this.#current === null) {
      throw new ChatStoreOpenRequiredError();
    }
    return this.#current;
  }

  /** 退出登录：关闭库句柄（数据与密钥保留，重新登录同账号复用）。 */
  logout(): void {
    if (this.#current === null) return;
    this.#current.close();
    this.#current = null;
  }

  /** 清除某账号本地聊天记录（含库密钥）；若为当前账号先关闭。 */
  async clearAccount(accountId: string): Promise<void> {
    if (this.#current !== null && this.#current.accountId === accountId) {
      const store = this.#current;
      this.#current = null;
      await store.clearLocalData();
      return;
    }
    await clearAccountLocalData({
      baseDir: this.#options.baseDir,
      accountId,
      keyStore: this.#options.keyStore,
    });
  }

  close(): void {
    this.logout();
  }
}

/** 未打开库时调用当前账号操作。 */
export class ChatStoreOpenRequiredError extends Error {
  readonly code = 'CHAT_NOT_OPEN';
  constructor() {
    super('当前未打开任何聊天账号库');
    this.name = 'ChatStoreOpenRequiredError';
  }
}

/** 不打开库直接删除某账号目录 + 密钥（供未登录 / 设置页清理使用）。 */
export async function clearAccountLocalData(options: {
  baseDir: string;
  accountId: string;
  keyStore: ChatKeyStore;
}): Promise<void> {
  const paths = chatAccountPaths(options.baseDir, options.accountId);
  rmSync(paths.accountDir, { recursive: true, force: true });
  await options.keyStore.deleteKey(options.accountId);
}
