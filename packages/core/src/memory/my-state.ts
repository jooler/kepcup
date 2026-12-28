import { MY_STATE_COMMITMENT_HORIZON_MS, type Conversation, type Run } from '@kepcup/shared';
import {
  passesAudience,
  prefetchProjectScopes,
  projectScopeIdsOf,
  type ProjectScopeResolver,
  type RetrievalAudience,
} from './retrieve.js';
import type { MemoryStore } from './store.js';

export interface MyStateInput {
  botId: string;
  /** The conversation being rendered; its own runs are excluded. */
  currentConversationId: string | null;
  now: number;
  store: MemoryStore;
  /** Active runs of the bot (status filter applied here). */
  activeRuns: Run[];
  /** Loads a conversation (null = deleted). */
  getConversation(id: string): Promise<Conversation | null>;
  /** Loads a trigger message of a run (for the 30-char preview). */
  getMessage(id: string): Promise<{ content: unknown } | null>;
  /**
   * C12 audience (62.05 §3): commitments are filtered by the same audience
   * rule as retrieval, and in-flight runs are narrowed to conversations inside
   * the current audience — a direct chat lists only this conversation's runs,
   * a project lists the project and its card / task conversations. Absent =
   * single-user status quo (no narrowing).
   */
  audience?: RetrievalAudience;
  /**
   * Maps a conversation id to its project (card → parent); used for run
   * narrowing. Reads the conversation, so it is awaited.
   */
  resolveProjectScope?: ProjectScopeResolver;
}

/**
 * <my_state> assembly (docs/dev/phases/P07-memory.md 任务 10): commitments of
 * the next 7 days + this bot's running / waiting runs in OTHER conversations
 * (conversation name + first 30 chars of the trigger message — titles only,
 * never content, docs/design/04-memory.md "自我状态").
 */
export async function buildMyState(input: MyStateInput): Promise<string[]> {
  const lines: string[] = [];
  const horizon = input.now + MY_STATE_COMMITMENT_HORIZON_MS;
  const audience = input.audience;
  const due = (await input.store.commitments()).filter(
    (item) => item.dueAt !== null && item.dueAt > input.now && item.dueAt <= horizon,
  );
  // The audience rule reads the project of an entry's origin conversation (a
  // database access): read every scope first, then filter in one pass.
  const scopeOf =
    audience === undefined || input.resolveProjectScope === undefined
      ? undefined
      : await prefetchProjectScopes(projectScopeIdsOf(due), input.resolveProjectScope);
  const commitments = due
    .filter((item) => (audience === undefined ? true : passesAudience(item, audience, scopeOf)))
    .sort((a, b) => (a.dueAt ?? 0) - (b.dueAt ?? 0));
  for (const item of commitments) {
    const dueDate = new Date(item.dueAt!).toISOString().slice(0, 10);
    lines.push(`- 承诺（${dueDate} 前）：${item.content}`);
  }

  const elsewhere = input.activeRuns.filter(
    (run) =>
      run.botId === input.botId &&
      run.conversationId !== null &&
      run.conversationId !== input.currentConversationId &&
      (run.status === 'running' ||
        run.status === 'waiting_approval' ||
        run.status === 'waiting_lease'),
  );
  // C12 run narrowing: only when a principal is actually in play (the audience
  // carries a principal id) — otherwise the cross-conversation listing stays
  // exactly as before (dormancy).
  const inAudience = async (conversationId: string): Promise<boolean> => {
    if (audience === undefined) return true;
    // fail-closed（团队无主体运行）：#audienceFor 返回 principalId === '' 的
    // 共享态，不再跨对话列出其它会话的进行中 run。
    if (audience.principalId === null || audience.principalId === '') return false;
    if (audience.projectConversationId !== null) {
      const scope = (await input.resolveProjectScope?.(conversationId)) ?? conversationId;
      return scope === audience.projectConversationId;
    }
    // Direct chat: the audience conversation itself.
    return conversationId === audience.conversationId;
  };
  for (const run of elsewhere) {
    const conversationId = run.conversationId;
    if (conversationId === null || !(await inAudience(conversationId))) continue;
    const conversation = await input.getConversation(conversationId);
    if (conversation === null) continue;
    const name =
      conversation.type === 'project'
        ? (conversation.title ?? '项目组')
        : conversation.type === 'card'
          ? '项目组卡片对话'
          : conversation.type === 'bot_direct'
            ? '与其他员工的委托对话'
            : '与用户的单聊';
    // The first trigger message that still exists gives the preview.
    let trigger: { content: unknown } | null = null;
    for (const id of run.triggerMessageIds) {
      const message = await input.getMessage(id);
      if (message !== null) {
        trigger = message;
        break;
      }
    }
    const preview = first30(triggerText(trigger));
    const statusLabel = run.status === 'running' ? '进行中' : '等待中';
    lines.push(`- ${statusLabel}：${name} — ${preview}`);
  }
  return lines;
}

function triggerText(message: { content: unknown } | null): string {
  if (message === null) return '';
  const content = message.content as { text?: string } | undefined;
  return content?.text ?? '';
}

export function first30(text: string): string {
  return text.length > 30 ? `${text.slice(0, 30)}…` : text;
}

/** `<my_state>` 段的正文；外层标签由 system-prompt 的 `section('my_state', …)` 加。 */
export function formatMyState(lines: string[]): string {
  if (lines.length === 0) return '';
  return lines.join('\n');
}
