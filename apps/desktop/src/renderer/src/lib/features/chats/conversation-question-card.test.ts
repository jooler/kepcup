import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 对话提问卡（`ask_user` 的对话轮形态）接线契约：MessageBubble 按事件分流到
 * 独立卡片，卡片提交走 `questions.answer`；任务提问卡（task_question）仍走
 * `TaskQuestionCard`，两条链路互不混用。
 */
describe('ConversationQuestionCard 接线', () => {
  it('MessageBubble 识别 conversation_question 并渲染专用卡片', () => {
    const source = readFileSync(new URL('./MessageBubble.svelte', import.meta.url), 'utf8');
    expect(source).toContain(
      "import ConversationQuestionCard from './ConversationQuestionCard.svelte';",
    );
    expect(source).toContain("message.content.event === 'conversation_question'");
    expect(source).toContain('<ConversationQuestionCard {message} {merge} />');
    // 任务提问卡保持原路径（绑定任务、点选直注任务）。
    expect(source).toContain("message.content.event === 'task_question'");
    expect(source).toContain('<TaskQuestionCard {message} />');
  });

  it('卡片提交走 questions.answer，并显示已答行', () => {
    const source = readFileSync(
      new URL('./ConversationQuestionCard.svelte', import.meta.url),
      'utf8',
    );
    expect(source).toContain('answerConversationQuestion(session.source');
    expect(source).toContain('data-testid="conversation-question-card"');
    expect(source).toContain('data-testid="conversation-question-answer"');
    expect(source).toContain('checkAskUserAnswer');
    // 只认与这张卡关联的回答消息，不能把任意后续用户文本当回答。
    expect(source).toContain('entry.replyTo !== message.id');
  });
});
