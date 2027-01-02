import { SvelteSet } from 'svelte/reactivity';
import { foldRevealIds, type FoldSignal } from './sidebar-fold';

/**
 * 折叠分组的自动显示（隐藏条目出现新消息 / 新任务 / 被打开 → reveal 并落库）。
 *
 * 独立成模块是为了能在真实的 Svelte 响应式运行时里单测（sidebar-fold-reveal.svelte.test.ts）：
 * - 写库失败时 store 会从库里重读（隐藏集合恢复成落库前的快照），effect 随即再次触发；
 *   同一轮隐藏快照下每个条目只尝试一次（key = sectionId + entryId），避免写库持续失败
 *   时无界重试、反复弹 toast（与 AppSidebar 里 `butlerUnassignAttempted` 同一思路）。
 * - 键在条目离开隐藏集合（reveal 成功 / 用户手动展开）或分组不再存在后清理，之后再次
 *   被隐藏并出现显示信号仍可自动显示。
 * - 必须在组件初始化（或 `$effect.root`）内调用。
 */
export interface SidebarFoldRevealDeps {
  /** 当前隐藏集合（响应式读取）。 */
  hiddenEntries: () => Record<string, readonly string[]>;
  /** 某分组当前全部条目（含被隐藏的）的折叠信号；组不存在时返回空。 */
  signalsOf: (sectionId: string) => readonly FoldSignal[];
  /** 把命中的隐藏条目从隐藏集合移除并落库。 */
  reveal: (sectionId: string, ids: readonly string[]) => void;
}

function attemptKey(sectionId: string, entryId: string): string {
  return `${sectionId}\u0000${entryId}`;
}

export function bindSidebarFoldReveal(deps: SidebarFoldRevealDeps): void {
  const attempted = new SvelteSet<string>();
  $effect(() => {
    const hiddenEntries = deps.hiddenEntries();
    const live = new SvelteSet<string>();
    for (const [sectionId, hidden] of Object.entries(hiddenEntries)) {
      for (const entryId of hidden) live.add(attemptKey(sectionId, entryId));
    }
    for (const key of [...attempted]) {
      if (!live.has(key)) attempted.delete(key);
    }
    for (const [sectionId, hidden] of Object.entries(hiddenEntries)) {
      if (hidden.length === 0) continue;
      const reveal = foldRevealIds(hidden, deps.signalsOf(sectionId)).filter(
        (entryId) => !attempted.has(attemptKey(sectionId, entryId)),
      );
      if (reveal.length === 0) continue;
      for (const entryId of reveal) attempted.add(attemptKey(sectionId, entryId));
      deps.reveal(sectionId, reveal);
    }
  });
}
