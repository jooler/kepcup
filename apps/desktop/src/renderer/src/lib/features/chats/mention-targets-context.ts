/**
 * 提及注册表（`MentionTarget[]`）的组件上下文：由消息气泡（MessageBody）下发，
 * markdown 深处的 `MentionLink` 取用——这样正文胶囊的头像/强调色与输入框 @ 菜单
 * 用的是同一份注册表，不再各自查一遍 contacts。
 *
 * 传函数而不是快照：注册表是 `$derived`，气泡里联系人变化（新建 Bot、改头像）
 * 时胶囊要跟着更新；调用发生在 `$derived` 计算里，读取会被正常追踪。
 */
import { getContext, setContext } from 'svelte';
import type { MentionTarget } from './composer-text';

const MENTION_TARGETS_KEY = Symbol('kepcup-mention-targets');

export type MentionTargetsProvider = () => MentionTarget[];

/** 只在组件初始化时调用（MessageBody 顶层）。 */
export function setMentionTargets(provider: MentionTargetsProvider): void {
  setContext(MENTION_TARGETS_KEY, provider);
}

/** 取注册表；不在消息气泡子树里（如别处复用 Markdown）时返回 null。 */
export function getMentionTargets(): MentionTargetsProvider | null {
  return getContext<MentionTargetsProvider | undefined>(MENTION_TARGETS_KEY) ?? null;
}
