import { describe, expect, it } from 'vitest';
import {
  artifactNameKey,
  fallbackTaskResultText,
  needsFinalReply,
  suppressPairFinalReply,
} from '../../src/dispatch/final-reply.js';

/**
 * D95 / 2026-12 审查：结算时是否落一条可见消息。纯函数单测覆盖
 * `skip_reply` 下「附件气泡已经露过面」不补空气泡、以及写文件卡必须补位。
 */

const artifacts = (...names: string[]) => names.map((name) => ({ name }));

describe('needsFinalReply', () => {
  it('normal text reply is always needed', () => {
    expect(
      needsFinalReply({
        skipReply: false,
        text: '写好了',
        pendingArtifacts: [],
        outputAttachmentNames: new Set(),
      }),
    ).toBe(true);
  });

  it('skip_reply with no pending files needs no message', () => {
    expect(
      needsFinalReply({
        skipReply: true,
        text: '不会发出',
        pendingArtifacts: [],
        outputAttachmentNames: new Set(),
      }),
    ).toBe(false);
  });

  it('skip_reply with all files already visible as attachments needs no message', () => {
    expect(
      needsFinalReply({
        skipReply: true,
        text: '',
        pendingArtifacts: artifacts('我的 报告.docx'),
        outputAttachmentNames: new Set([artifactNameKey('我的_报告.docx')]),
      }),
    ).toBe(false);
  });

  it('skip_reply with a file that has no visible attachment still needs the card message', () => {
    expect(
      needsFinalReply({
        skipReply: true,
        text: '',
        pendingArtifacts: artifacts('report.pdf', 'data.csv'),
        outputAttachmentNames: new Set([artifactNameKey('report.pdf')]),
      }),
    ).toBe(true);
  });

  it('text empty but files pending (no skip) still needs a card-only message', () => {
    expect(
      needsFinalReply({
        skipReply: false,
        text: '',
        pendingArtifacts: artifacts('report.pdf'),
        outputAttachmentNames: new Set(),
      }),
    ).toBe(true);
  });
});

describe('suppressPairFinalReply（Bot 间配对会话不落重复的「我已回复…」最终回复）', () => {
  it('配对会话里本轮已发过回复时，最终回复不再落库', () => {
    expect(
      suppressPairFinalReply({ conversationType: 'bot_direct', replySentThisTurn: true }),
    ).toBe(true);
  });

  it('配对会话里本轮尚未发过回复时，最终回复照常落库', () => {
    expect(
      suppressPairFinalReply({ conversationType: 'bot_direct', replySentThisTurn: false }),
    ).toBe(false);
  });

  it('用户私聊 / 项目组 / 卡片不受影响（send_message 后仍可追加最终回复）', () => {
    for (const type of ['direct', 'project', 'card', 'dm']) {
      expect(suppressPairFinalReply({ conversationType: type, replySentThisTurn: true })).toBe(
        false,
      );
    }
  });
});

describe('fallbackTaskResultText（任务空文本兜底结果）', () => {
  it('没有产物时也给出一句确定性的完成说明', () => {
    expect(fallbackTaskResultText([])).toBe('任务已完成，但模型没有输出文字总结。');
  });

  it('有产物时按变更类型汇总数量并指向文件卡', () => {
    const text = fallbackTaskResultText([
      { change: 'created' },
      { change: 'modified' },
      { change: 'modified' },
      { change: 'deleted' },
    ]);
    expect(text).toContain('没有输出文字总结');
    expect(text).toContain('共产出 4 个文件');
    expect(text).toContain('新增 1 个');
    expect(text).toContain('修改 2 个');
    expect(text).toContain('删除 1 个');
    expect(text).toContain('文件卡');
    // 没有的变更类型不出现。
    expect(fallbackTaskResultText([{ change: 'created' }])).not.toContain('删除');
    // 未知变更类型归入「修改」。
    expect(fallbackTaskResultText([{}])).toContain('修改 1 个');
  });
});
