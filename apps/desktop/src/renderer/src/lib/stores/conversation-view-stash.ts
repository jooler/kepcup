/**
 * 「会话内二级视图」按会话缓存的小容器（docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）。
 *
 * 每个会话内视图的 store 持有一份：离开会话时 `put`（park）当前视图，回到该会话时
 * `take`（restore，取出即从缓存移除——之后要么重新显示、要么被显式关闭）；显式关闭 /
 * 会话消失时 `forget`。与 `tasks.#openByConversation` 同一范式，刻意非响应式：只是台账，
 * 界面从各 store 的当前状态派生。
 */
export class ConversationViewStash<T> {
  // Plain Map: bookkeeping, not UI state.
  readonly #byConversation = new Map<string, T>();

  put(conversationId: string, value: T): void {
    this.#byConversation.set(conversationId, value);
  }

  /** 取出某个会话缓存的视图；没有则返回 null。 */
  take(conversationId: string | null): T | null {
    if (conversationId === null) return null;
    const value = this.#byConversation.get(conversationId);
    if (value === undefined) return null;
    this.#byConversation.delete(conversationId);
    return value;
  }

  forget(conversationId: string | null): void {
    if (conversationId === null) return;
    this.#byConversation.delete(conversationId);
  }

  clear(): void {
    this.#byConversation.clear();
  }

  has(conversationId: string): boolean {
    return this.#byConversation.has(conversationId);
  }

  get size(): number {
    return this.#byConversation.size;
  }
}
