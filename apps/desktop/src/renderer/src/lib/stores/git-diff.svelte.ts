import type { GitFileStatus } from '@kepcup/shared';
import { releaseFocusBeforeHide, restoreFocusAfterOverlay } from '$lib/focus-release';
import type { SourceId } from '$lib/rpc/connections.svelte';
import { ConversationViewStash } from './conversation-view-stash';

/**
 * Full-screen git diff detail target (main-area view, same pattern as the task
 * run view): opened from a Git tab row (working tree / index) or from a
 * commit's expanded file list in the Graph, closed by its back button / Esc.
 * 按会话缓存（park / restore）：切到别的会话再切回来恢复，显式返回或会话消失才丢弃
 * （docs/design/12-ui-layout.md「会话内二级视图与状态缓存」）。
 */
export interface GitStatusDiffTarget {
  kind: 'status';
  source: SourceId;
  conversationId: string;
  path: string;
  originalPath: string | null;
  status: GitFileStatus;
  staged: boolean;
}

export interface GitCommitDiffTarget {
  kind: 'commit';
  source: SourceId;
  conversationId: string;
  path: string;
  originalPath: string | null;
  status: GitFileStatus;
  commit: string;
  /** First parent oid, or null for a root commit. */
  parent: string | null;
  shortHash: string;
  subject: string;
}

export type GitDiffTarget = GitStatusDiffTarget | GitCommitDiffTarget;

class GitDiffState {
  target = $state<GitDiffTarget | null>(null);
  /** Element to focus after an explicit return (same rule as the task page). */
  #focusReturn: HTMLElement | null = null;
  /** 离开会话时正打开的 diff（按会话缓存，按 target.conversationId 归属）。 */
  readonly #parked = new ConversationViewStash<GitDiffTarget>();

  open(target: GitDiffTarget, trigger: HTMLElement | null = null): void {
    // 下层（对话区 / 任务页 / 委派详情）马上会被置 inert + aria-hidden：先把焦点移走。
    const active = releaseFocusBeforeHide();
    this.#focusReturn = trigger ?? active;
    this.#parked.forget(target.conversationId);
    this.target = target;
  }

  /** 显式关闭（返回按钮 / Esc）：该会话不再记忆这份 diff。 */
  close(options: { restoreFocus?: boolean } = {}): void {
    if (this.target === null) return;
    this.#parked.forget(this.target.conversationId);
    const focus = options.restoreFocus === true ? this.#focusReturn : null;
    this.#discard();
    restoreFocusAfterOverlay(focus);
  }

  /**
   * 离开会话（切换会话 / 主区卸载）：属于该会话的 diff 收进缓存，切回该会话时恢复；
   * 属于其它会话的 diff 直接关闭。不归还焦点。
   */
  park(conversationId: string): void {
    const target = this.target;
    if (target === null) return;
    if (target.conversationId !== conversationId) {
      this.#discard();
      return;
    }
    this.#parked.put(conversationId, target);
    this.#discard();
  }

  /** 回到某个会话：恢复它离开时打开的 diff（若有）。 */
  restore(conversationId: string | null): void {
    if (conversationId === null || this.target !== null) return;
    const target = this.#parked.take(conversationId);
    if (target === null) return;
    this.target = target;
    this.#focusReturn = null;
  }

  /** 会话消失（删除 / 归档 / 关闭）：丢弃它的缓存；当前正显示的是它则一并关闭。 */
  forgetConversation(conversationId: string): void {
    this.#parked.forget(conversationId);
    if (this.target?.conversationId === conversationId) this.#discard();
  }

  /** 身份切换 / 登出：清空缓存并关掉当前 diff。 */
  clear(): void {
    this.#parked.clear();
    this.#discard();
  }

  #discard(): void {
    this.target = null;
    this.#focusReturn = null;
  }
}

export const gitDiff = new GitDiffState();
