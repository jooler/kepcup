import type { AskUserValues } from '@kepcup/shared';
import { connections, type SourceId } from '$lib/rpc/connections.svelte';

/**
 * 对话提问卡作答的来源路由（与 interview-routing 同口径）：`local` 经本机
 * core 单例，团队来源经该来源连接（服务端按会话归属校验）。卡片是消息列表
 * 里的普通条目，提交后由 core 写回 `answer` 并唤醒发问的 Bot。
 */
export async function answerConversationQuestion(
  source: SourceId,
  messageId: string,
  answer: string,
  values?: AskUserValues,
): Promise<void> {
  await connections.get(source).call('questions.answer', {
    messageId,
    answer,
    ...(values !== undefined ? { values } : {}),
  });
}
