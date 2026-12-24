import { describe, expect, test } from 'vitest';
import { COLLAB_DRAFT_MAX_BYTES } from '@kepcup/shared';
import { exceedsCollabDraftLimits } from './shared-draft-limits';

function textDoc(text: string): unknown {
  return {
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  };
}

describe('exceedsCollabDraftLimits（共享草稿服务端上限的前置下界检查）', () => {
  test('普通小草稿不超限', () => {
    expect(
      exceedsCollabDraftLimits({
        doc: textDoc('hello'),
        mentions: ['bot_1'],
        replyTo: 'msg_1',
        attachments: [],
      }),
    ).toBe(false);
    expect(exceedsCollabDraftLimits({ doc: textDoc('标题\n正文') })).toBe(false);
  });

  test('几十万字符的大文本确定超限（256KB）', () => {
    // 下界按字符长度估算；256KB 上限下 300k ASCII 字符必然超限。
    expect(exceedsCollabDraftLimits({ doc: textDoc('x'.repeat(300_000)) })).toBe(true);
    expect(exceedsCollabDraftLimits({ doc: textDoc('x'.repeat(100_000)) })).toBe(false);
  });

  test('恰好不超过服务端字节上限的草稿不会被误判超限', () => {
    const overhead = Buffer.byteLength(
      JSON.stringify({ doc: textDoc(''), mentions: [], replyTo: null, attachments: [] }),
    );
    const payload = {
      doc: textDoc('x'.repeat(COLLAB_DRAFT_MAX_BYTES - overhead)),
      mentions: [],
      replyTo: null,
      attachments: [],
    };
    expect(Buffer.byteLength(JSON.stringify(payload))).toBe(COLLAB_DRAFT_MAX_BYTES);
    expect(exceedsCollabDraftLimits(payload)).toBe(false);
  });

  test('节点数超过上限（20,000）', () => {
    const paragraphs = new Array(20_001).fill({ type: 'paragraph' });
    expect(exceedsCollabDraftLimits({ doc: { type: 'doc', content: paragraphs } })).toBe(true);
    const small = new Array(10_000).fill({ type: 'paragraph' });
    expect(exceedsCollabDraftLimits({ doc: { type: 'doc', content: small } })).toBe(false);
  });

  test('嵌套深度超过上限（100）', () => {
    let node: unknown = { type: 'text', text: 'x' };
    for (let i = 0; i < 102; i += 1) node = { type: 'paragraph', content: [node] };
    expect(exceedsCollabDraftLimits({ doc: { type: 'doc', content: [node] } })).toBe(true);
  });

  test('mentions / replyTo / attachments 字段超限', () => {
    expect(exceedsCollabDraftLimits({ doc: textDoc('x'), mentions: ['x'.repeat(4097)] })).toBe(
      true,
    );
    expect(exceedsCollabDraftLimits({ doc: textDoc('x'), replyTo: 'r'.repeat(129) })).toBe(true);
    expect(
      exceedsCollabDraftLimits({ doc: textDoc('x'), attachments: new Array(51).fill({}) }),
    ).toBe(true);
  });
});
