import { cardPreviewText } from '@kepcup/shared';
import { describe, expect, it } from 'vitest';
import { parseConversationPreview } from './conversation-preview';
import { stripMarkdown } from './strip-markdown';

describe('parseConversationPreview', () => {
  it('把 shared 生成的任务卡预览识别为 task 形态并剥掉 emoji', () => {
    const raw = stripMarkdown(cardPreviewText({ cardType: 'task' }));
    expect(raw).toBe('📋 任务');
    expect(parseConversationPreview(raw)).toEqual({ kind: 'task', text: '任务' });
  });

  it('容忍预览首尾空白', () => {
    expect(parseConversationPreview(' 📋 任务 \n')).toEqual({ kind: 'task', text: '任务' });
  });

  it('普通文本与其他卡片 emoji 预览原样透传', () => {
    expect(parseConversationPreview('你好，世界')).toEqual({ kind: 'text', text: '你好，世界' });
    expect(parseConversationPreview('✉️ 新邮件 发件人 · 主题')).toEqual({
      kind: 'text',
      text: '✉️ 新邮件 发件人 · 主题',
    });
    expect(parseConversationPreview('🤝 已转交任务')).toEqual({
      kind: 'text',
      text: '🤝 已转交任务',
    });
  });

  it('不以 📋 开头或只是形似的普通消息不改写', () => {
    expect(parseConversationPreview('📋 会议纪要')).toEqual({ kind: 'text', text: '📋 会议纪要' });
    expect(parseConversationPreview('📋 任务 正在整理本周待办')).toEqual({
      kind: 'text',
      text: '📋 任务 正在整理本周待办',
    });
    expect(parseConversationPreview('📋')).toEqual({ kind: 'text', text: '📋' });
    expect(parseConversationPreview('任务 已完成')).toEqual({ kind: 'text', text: '任务 已完成' });
  });

  it('空串透传', () => {
    expect(parseConversationPreview('')).toEqual({ kind: 'text', text: '' });
  });
});
