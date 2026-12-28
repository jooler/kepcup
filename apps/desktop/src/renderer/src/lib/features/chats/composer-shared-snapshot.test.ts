import { describe, expect, it } from 'vitest';
import {
  decideSharedSnapshot,
  shouldProtectEditorFromEmptySnapshot,
  type SharedSnapshotInput,
} from './composer-shared-snapshot.js';

const base: SharedSnapshotInput = {
  revision: 3,
  seenRevision: 3,
  composing: false,
  injectMode: false,
  hasEditor: true,
  loaded: true,
  docConversationId: 'conv-1',
  conversationId: 'conv-1',
  dirty: false,
};

describe('共享草稿快照写回判定', () => {
  it('新快照（revision 推进）才写回编辑器，处理后记下 revision', () => {
    expect(decideSharedSnapshot({ ...base, seenRevision: 2 })).toEqual({
      apply: true,
      seenRevision: 3,
    });
  });

  it('组合结束重跑时没有新快照：不写回（中文选词后输入框被清空的回归）', () => {
    // 场景：发送清空后 store.doc 是空文档、revision 已处理过；用户拼音选词
    // 按空格确认，compositionend 推进 compositionEpoch 让 effect 重跑。
    expect(decideSharedSnapshot({ ...base, seenRevision: 3 })).toEqual({
      apply: false,
      seenRevision: 3,
    });
  });

  it('组合进行中不写回也不标记，组合结束后同一份新快照仍会应用', () => {
    const composing = decideSharedSnapshot({
      ...base,
      seenRevision: 2,
      composing: true,
    });
    expect(composing).toEqual({ apply: false, seenRevision: 2 });
    // compositionend 后 composing=false，revision 仍未被处理 → 补应用。
    expect(decideSharedSnapshot({ ...base, seenRevision: composing.seenRevision })).toEqual({
      apply: true,
      seenRevision: 3,
    });
  });

  it('本机有未确认编辑时以本地为准，但该快照记为已处理，不能再灌回来', () => {
    const dirty = decideSharedSnapshot({ ...base, seenRevision: 2, dirty: true });
    expect(dirty).toEqual({ apply: false, seenRevision: 3 });
    // 推送成功（dirty 复位）后的下一次组合结束：同一份旧快照不得再应用。
    expect(decideSharedSnapshot({ ...base, seenRevision: dirty.seenRevision })).toEqual({
      apply: false,
      seenRevision: 3,
    });
  });

  it('任务直注模式、编辑器未挂载、revision 为 0 时不动编辑器', () => {
    expect(decideSharedSnapshot({ ...base, seenRevision: 2, injectMode: true }).apply).toBe(false);
    expect(decideSharedSnapshot({ ...base, seenRevision: 2, hasEditor: false }).apply).toBe(false);
    expect(decideSharedSnapshot({ ...base, revision: 0, seenRevision: 0 }).apply).toBe(false);
  });

  it('会话未落定或快照属于别的会话时不应用，也不标记', () => {
    expect(decideSharedSnapshot({ ...base, seenRevision: 2, conversationId: null })).toEqual({
      apply: false,
      seenRevision: 2,
    });
    expect(
      decideSharedSnapshot({ ...base, seenRevision: 2, docConversationId: 'conv-other' }),
    ).toEqual({ apply: false, seenRevision: 2 });
    expect(decideSharedSnapshot({ ...base, seenRevision: 2, loaded: false })).toEqual({
      apply: false,
      seenRevision: 2,
    });
  });
});

describe('空服务端快照保护', () => {
  it('普通空快照不覆盖编辑器里已恢复的本地正文', () => {
    expect(
      shouldProtectEditorFromEmptySnapshot({
        docEmpty: true,
        editorEmpty: false,
        authoritativeClear: false,
      }),
    ).toBe(true);
  });

  it('发送 / 远端发送清空是权威空：编辑器即使有迟到的旧正文也要清掉', () => {
    expect(
      shouldProtectEditorFromEmptySnapshot({
        docEmpty: true,
        editorEmpty: false,
        authoritativeClear: true,
      }),
    ).toBe(false);
  });

  it('编辑器已空或快照非空时不需要保护', () => {
    expect(
      shouldProtectEditorFromEmptySnapshot({
        docEmpty: true,
        editorEmpty: true,
        authoritativeClear: false,
      }),
    ).toBe(false);
    expect(
      shouldProtectEditorFromEmptySnapshot({
        docEmpty: false,
        editorEmpty: false,
        authoritativeClear: false,
      }),
    ).toBe(false);
  });
});
