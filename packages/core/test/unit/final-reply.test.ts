import { describe, expect, it } from 'vitest';
import { artifactNameKey, needsFinalReply } from '../../src/dispatch/final-reply.js';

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
