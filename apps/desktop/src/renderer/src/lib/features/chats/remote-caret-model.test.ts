import { describe, expect, it } from 'vitest';
import type { CollabPresenceEntry } from '@kepcup/shared';
import {
  remoteCaretFrom,
  remoteCaretInRange,
  remoteCaretInline,
  shouldReportRemoteSelection,
} from './remote-caret-model';

/** D121 远端光标：只有 owner 的 selection 且 docVersion 一致才显示。 */

function entry(overrides: Partial<CollabPresenceEntry> = {}): CollabPresenceEntry {
  return {
    clientId: 'owner',
    clientName: 'Owner',
    color: '#0284c7',
    connectionId: 'conn-owner',
    conversationId: 'conv-1',
    state: 'typing',
    selection: { anchor: 3, head: 5, docVersion: 7 },
    updatedAt: 1,
    ...overrides,
  };
}

describe('remoteCaretFrom', () => {
  it('returns the caret when owner selection matches the rendered version', () => {
    expect(remoteCaretFrom([entry()], 'owner', 7)).toEqual({
      anchor: 3,
      head: 5,
      name: 'Owner',
      color: '#0284c7',
    });
  });

  it('hides the caret on a version mismatch, missing selection or missing owner', () => {
    expect(remoteCaretFrom([entry()], 'owner', 6)).toBeNull();
    expect(remoteCaretFrom([entry({ selection: null })], 'owner', 7)).toBeNull();
    expect(remoteCaretFrom([entry()], 'someone-else', 7)).toBeNull();
    expect(remoteCaretFrom([], 'owner', 7)).toBeNull();
  });
});

describe('remoteCaretInRange', () => {
  const caret = { anchor: 1, head: 1, name: 'Owner', color: '#0284c7' };

  it('accepts inline positions of the current document', () => {
    // 空段落 doc.content.size = 2：唯一有效光标位是 1。
    expect(remoteCaretInRange(caret, 2)).toBe(true);
    expect(remoteCaretInRange({ ...caret, head: 4 }, 5)).toBe(true);
  });

  it('rejects block boundaries and positions past the synced document', () => {
    // 0 / doc.content.size 是块边界；widget 画在这里会另起一行（IME 组合期
    // 编辑端 submit 的是「未来文档」的位置，正是这个场景）。
    expect(remoteCaretInRange({ ...caret, anchor: 0, head: 0 }, 2)).toBe(false);
    expect(remoteCaretInRange(caret, 1)).toBe(false);
    expect(remoteCaretInRange({ ...caret, head: 2 }, 2)).toBe(false);
    expect(remoteCaretInRange({ ...caret, head: 99 }, 5)).toBe(false);
  });
});

describe('remoteCaretInline', () => {
  const doc = {
    resolve: (pos: number) => {
      if (pos <= 0 || pos >= 10) throw new Error('out of range');
      return { parent: { inlineContent: pos >= 1 && pos <= 4 } };
    },
  };

  it('accepts positions inside a textblock and rejects block boundaries', () => {
    expect(remoteCaretInline(doc, 1)).toBe(true);
    expect(remoteCaretInline(doc, 4)).toBe(true);
    // 两个段落之间的块边界 / 越界位置都不算内联位置。
    expect(remoteCaretInline(doc, 0)).toBe(false);
    expect(remoteCaretInline(doc, 10)).toBe(false);
  });
});

describe('shouldReportRemoteSelection', () => {
  const base = { owner: true, composing: false, hasPendingChanges: false };

  it('only the owner with a synced document outside IME reports', () => {
    expect(shouldReportRemoteSelection(base)).toBe(true);
    expect(shouldReportRemoteSelection({ ...base, owner: false })).toBe(false);
    expect(shouldReportRemoteSelection({ ...base, composing: true })).toBe(false);
    expect(shouldReportRemoteSelection({ ...base, hasPendingChanges: true })).toBe(false);
  });
});
