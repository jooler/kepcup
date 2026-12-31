import {
  createBrowserIdbKvFactory,
  type IdbKvDatabase,
  type IdbKvFactory,
} from '$lib/persist/idb-kv';

/**
 * 左栏「从对话列表移除」的隐藏状态（Connect 会话 / team-server 条目）。
 *
 * 纯本地 UI 偏好：不删任何数据、不写 core 数据库、不经团队服务器；只记隐藏键
 * （格式见 sidebar-hidden.ts）。持久化走 IndexedDB（`kepcup.sidebar-hidden`，
 * 一个 store：键 = 隐藏键、值 = true）——与消息隐藏覆盖同属渲染层 overlay，
 * 启动时由 App bootstrap await `ready()` 后再渲染左栏，避免已移除的条目先
 * 闪现再消失。读取失败 / 无 IndexedDB（node 测试）时只留内存态。
 *
 * 唯一例外：`hide()` / `show()` 在 `ready()` 之前被调用也不会丢——载入时把
 * 已加载的键并入当前内存态（取并集），不覆盖先到的写入。
 */

const SIDEBAR_HIDDEN_DB_NAME = 'kepcup.sidebar-hidden';
const SIDEBAR_HIDDEN_DB_VERSION = 1;
const SIDEBAR_HIDDEN_STORE = 'hidden';

function defaultKvFactory(): IdbKvFactory | null {
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  return factory === undefined ? null : createBrowserIdbKvFactory(factory);
}

export class SidebarHiddenStore {
  #hidden = $state<Record<string, true>>({});
  #db: Promise<IdbKvDatabase> | null;
  #ready: Promise<void>;

  constructor(kv: IdbKvFactory | null = defaultKvFactory()) {
    this.#db =
      kv === null
        ? null
        : kv.open(SIDEBAR_HIDDEN_DB_NAME, SIDEBAR_HIDDEN_DB_VERSION, (db) => {
            if (!db.objectStoreNames.contains(SIDEBAR_HIDDEN_STORE)) {
              db.createObjectStore(SIDEBAR_HIDDEN_STORE);
            }
          });
    this.#ready = this.#load();
  }

  /** 启动载入完成；App bootstrap await 它之后才渲染左栏。 */
  ready(): Promise<void> {
    return this.#ready;
  }

  isHidden(entryKey: string): boolean {
    return this.#hidden[entryKey] === true;
  }

  /** 从对话列表移除（纯隐藏，不删数据）；重复隐藏不重复落盘。 */
  hide(entryKey: string): void {
    if (entryKey.length === 0 || this.#hidden[entryKey] === true) return;
    this.#hidden = { ...this.#hidden, [entryKey]: true };
    void this.#persist(entryKey, 'put');
  }

  /** 恢复显示（打开会话 / 从通讯录进入时调用）；未隐藏时为空操作。 */
  show(entryKey: string): void {
    if (this.#hidden[entryKey] !== true) return;
    const next = { ...this.#hidden };
    delete next[entryKey];
    this.#hidden = next;
    void this.#persist(entryKey, 'delete');
  }

  async #load(): Promise<void> {
    if (this.#db === null) return;
    try {
      const db = await this.#db;
      const entries = await db.store(SIDEBAR_HIDDEN_STORE).getEntries();
      const next = { ...this.#hidden };
      for (const entry of entries) {
        if (entry.value === true && entry.key.length > 0) next[entry.key] = true;
      }
      this.#hidden = next;
    } catch {
      // 本次会话只留内存态：隐藏不生效到重启，但不影响使用。
    }
  }

  async #persist(entryKey: string, op: 'put' | 'delete'): Promise<void> {
    if (this.#db === null) return;
    try {
      // 落盘排在启动载入之后，避免载入结果与在途写入交错。
      await this.#ready;
      const db = await this.#db;
      const store = db.store(SIDEBAR_HIDDEN_STORE);
      if (op === 'put') await store.put(entryKey, true);
      else await store.delete(entryKey);
    } catch {
      // 写失败静默：内存态已生效，下次切换会再试。
    }
  }
}

export const sidebarHidden = new SidebarHiddenStore();
