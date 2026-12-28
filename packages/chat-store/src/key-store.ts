import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { randomBytes as nodeRandomBytes } from 'node:crypto';
import { ChatStoreError } from './errors.js';
import { sanitizeSegment } from './ids.js';

export const CHAT_KEY_BYTES = 32;

/**
 * 每账号 32 字节随机库密钥的保管抽象。
 * 桌面端用 Electron safeStorage（操作系统钥匙串保护），移动端用 iOS Keychain / Android Keystore；
 * 本包不直接绑定平台安全存储，也不接受明文落盘实现。
 */
export interface ChatKeyStore {
  getKey(accountId: string): Promise<Uint8Array | null>;
  setKey(accountId: string, key: Uint8Array): Promise<void>;
  deleteKey(accountId: string): Promise<void>;
}

export function generateChatKey(
  randomBytes: (size: number) => Uint8Array = (n) => new Uint8Array(nodeRandomBytes(n)),
): Uint8Array {
  const key = randomBytes(CHAT_KEY_BYTES);
  if (key.length !== CHAT_KEY_BYTES) {
    throw new ChatStoreError('CHAT_KEY_INVALID', '生成的库密钥长度不是 32 字节');
  }
  return new Uint8Array(key);
}

export function assertChatKey(key: unknown): Uint8Array {
  if (!(key instanceof Uint8Array) || key.length !== CHAT_KEY_BYTES) {
    throw new ChatStoreError('CHAT_KEY_INVALID', '库密钥必须是 32 字节');
  }
  return key;
}

/** 进程内存实现（仅测试 / 无法访问系统安全存储时的显式注入；不落盘）。 */
export class MemoryChatKeyStore implements ChatKeyStore {
  readonly #keys = new Map<string, Uint8Array>();
  readonly #onCall: ((op: string, accountId: string) => void) | undefined;

  constructor(options: { onCall?: (op: string, accountId: string) => void } = {}) {
    this.#onCall = options.onCall;
  }

  async getKey(accountId: string): Promise<Uint8Array | null> {
    this.#onCall?.('get', accountId);
    const key = this.#keys.get(accountId);
    return key === undefined ? null : new Uint8Array(key);
  }

  async setKey(accountId: string, key: Uint8Array): Promise<void> {
    this.#onCall?.('set', accountId);
    this.#keys.set(accountId, new Uint8Array(assertChatKey(key)));
  }

  async deleteKey(accountId: string): Promise<void> {
    this.#onCall?.('delete', accountId);
    this.#keys.delete(accountId);
  }

  hasKey(accountId: string): boolean {
    return this.#keys.has(accountId);
  }

  /** 测试用：直接取出原始密钥字节（仅内存）。 */
  peek(accountId: string): Uint8Array | null {
    const key = this.#keys.get(accountId);
    return key === undefined ? null : new Uint8Array(key);
  }
}

/** Electron `safeStorage` 的结构面（不 import electron，测试可注入 fake）。 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

const KEY_PREFIX = 'kepcup-chat-key-v1:';

/**
 * 桌面 Electron 适配：密钥经 `safeStorage.encryptString` 加密后写
 * `<dir>/<accountId>.key`（0600、目录 0700、原子替换）。safeStorage 不可用时
 * fail-closed 抛 CHAT_KEYSTORE_UNAVAILABLE，不做明文兜底；密钥不进日志。
 */
export class SafeStorageChatKeyStore implements ChatKeyStore {
  readonly #safeStorage: SafeStorageLike;
  readonly #dir: string;

  constructor(options: { safeStorage: SafeStorageLike; dir: string }) {
    this.#safeStorage = options.safeStorage;
    this.#dir = options.dir;
  }

  #fileFor(accountId: string): string {
    return path.join(this.#dir, `${sanitizeSegment(accountId)}.key`);
  }

  #ensureAvailable(): void {
    if (!this.#safeStorage.isEncryptionAvailable()) {
      throw new ChatStoreError('CHAT_KEYSTORE_UNAVAILABLE', '系统安全存储（safeStorage）不可用');
    }
  }

  async getKey(accountId: string): Promise<Uint8Array | null> {
    const file = this.#fileFor(accountId);
    if (!existsSync(file)) return null;
    this.#ensureAvailable();
    let plain: string;
    try {
      plain = this.#safeStorage.decryptString(readFileSync(file));
    } catch (error) {
      throw new ChatStoreError('CHAT_KEY_INVALID', '无法解密本地聊天库密钥', { cause: error });
    }
    return decodeKeyString(plain);
  }

  async setKey(accountId: string, key: Uint8Array): Promise<void> {
    this.#ensureAvailable();
    const bytes = assertChatKey(key);
    mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(this.#dir, 0o700);
    } catch {
      // 非 POSIX 忽略。
    }
    const sealed = this.#safeStorage.encryptString(
      `${KEY_PREFIX}${Buffer.from(bytes).toString('hex')}`,
    );
    const file = this.#fileFor(accountId);
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, sealed, { mode: 0o600 });
      try {
        chmodSync(temp, 0o600);
      } catch {
        // 同上。
      }
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw new ChatStoreError('CHAT_KEYSTORE_UNAVAILABLE', '保存本地聊天库密钥失败', {
        cause: error,
      });
    }
  }

  async deleteKey(accountId: string): Promise<void> {
    rmSync(this.#fileFor(accountId), { force: true });
  }
}

function decodeKeyString(plain: string): Uint8Array {
  if (!plain.startsWith(KEY_PREFIX)) {
    throw new ChatStoreError('CHAT_KEY_INVALID', '本地聊天库密钥格式无效');
  }
  const hex = plain.slice(KEY_PREFIX.length);
  if (!/^[0-9a-f]{64}$/i.test(hex)) {
    throw new ChatStoreError('CHAT_KEY_INVALID', '本地聊天库密钥格式无效');
  }
  const key = new Uint8Array(Buffer.from(hex, 'hex'));
  return assertChatKey(key);
}

/**
 * 移动端安全存储桥（iOS Keychain / Android Keystore 原生插件的最小结构面）。
 * 注意：不得接到 localStorage / Preferences 等明文存储；本适配器仅做 base64
 * 编解码与校验，安全存储由宿主原生插件保证。
 */
export interface SecureStorageBridge {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
}

export class SecureBridgeChatKeyStore implements ChatKeyStore {
  readonly #bridge: SecureStorageBridge;
  readonly #namespace: string;

  constructor(options: { bridge: SecureStorageBridge; namespace?: string }) {
    this.#bridge = options.bridge;
    this.#namespace = options.namespace ?? 'kepcup.chat.key';
  }

  #keyFor(accountId: string): string {
    return `${this.#namespace}.${sanitizeSegment(accountId)}`;
  }

  async getKey(accountId: string): Promise<Uint8Array | null> {
    const raw = await this.#bridge.getItem(this.#keyFor(accountId));
    if (raw === null || raw === '') return null;
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw)) {
      throw new ChatStoreError('CHAT_KEY_INVALID', '安全存储中的聊天库密钥格式无效');
    }
    const key = new Uint8Array(Buffer.from(raw, 'base64'));
    return assertChatKey(key);
  }

  async setKey(accountId: string, key: Uint8Array): Promise<void> {
    const bytes = assertChatKey(key);
    await this.#bridge.setItem(this.#keyFor(accountId), Buffer.from(bytes).toString('base64'));
  }

  async deleteKey(accountId: string): Promise<void> {
    await this.#bridge.removeItem(this.#keyFor(accountId));
  }
}
