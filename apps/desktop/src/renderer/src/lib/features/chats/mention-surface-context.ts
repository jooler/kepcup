/**
 * 提及胶囊「所在气泡表面」（`MentionChipSurface`）的组件上下文：由 message
 * markdown 入口（Markdown）在初始化时下发，markdown 深处的 `MentionLink` 取用后
 * 传给 `MentionChip`，决定用户气泡内胶囊的底色 / 前景（见 mention-chip-pill.ts）。
 *
 * 传函数而不是快照：气泡强调色是 `$derived`，切换会话 / Bot 改强调色时胶囊要跟着
 * 重算；调用发生在 `$derived` 里，读取会被正常追踪。输入框的 mention node view
 * 不设这个上下文，`getMentionSurface()` 返回 null，胶囊保持无底色无边框。
 */
import { getContext, setContext } from 'svelte';
import type { MentionChipSurface } from './mention-chip-pill';

const MENTION_SURFACE_KEY = Symbol('kepcup-mention-surface');

export type MentionSurfaceProvider = () => MentionChipSurface | null;

/** 只在组件初始化时调用（Markdown 顶层）。 */
export function setMentionSurface(provider: MentionSurfaceProvider): void {
  setContext(MENTION_SURFACE_KEY, provider);
}

/** 取气泡表面；不在消息 markdown 子树里（输入框、别处复用 Markdown）时返回 null。 */
export function getMentionSurface(): MentionSurfaceProvider | null {
  return getContext<MentionSurfaceProvider | undefined>(MENTION_SURFACE_KEY) ?? null;
}
