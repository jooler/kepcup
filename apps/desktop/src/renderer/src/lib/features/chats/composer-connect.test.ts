import { describe, expect, it, vi } from 'vitest';
import {
  canStartVoiceInput,
  canStartVoiceMessage,
  connectVoiceInputDisabled,
  connectVoiceMessageButtonDisabled,
  isConnectSendBusy,
  isConnectTargetCurrent,
  sendConnectAttachmentBatch,
  shouldRestoreConnectDraft,
} from './composer-connect';
import { resolveComposerAction } from './key-handling';

function file(name: string): File {
  return new File(['x'], name, { type: 'text/plain' });
}

const enterBase = {
  key: 'Enter',
  meta: false,
  shift: false,
  isComposing: false,
  hasText: true,
};

describe('Connect 发送闸与目标会话（M3）', () => {
  it('发送闸合并文本发送与附件发送：任一在途都忙', () => {
    expect(isConnectSendBusy({ sending: false, attaching: false })).toBe(false);
    expect(isConnectSendBusy({ sending: true, attaching: false })).toBe(true);
    expect(isConnectSendBusy({ sending: false, attaching: true })).toBe(true);
    expect(isConnectSendBusy({ sending: true, attaching: true })).toBe(true);
  });

  it('Enter 发送 / Shift+Enter 换行；附件在途时闸关闭（不会把 caption 再发成文本）', () => {
    expect(resolveComposerAction({ ...enterBase })).toBe('send');
    expect(resolveComposerAction({ ...enterBase, shift: true })).toBe('newline');
    expect(resolveComposerAction({ ...enterBase, hasText: false })).toBe('none');
    // Connect 分支只在 action === 'send' 时调 sendCurrent；发送函数入口用闸挡住 attaching。
    expect(isConnectSendBusy({ sending: false, attaching: true })).toBe(true);
  });

  it('目标会话判定：切走后不再当前', () => {
    let selected = 'c_a';
    const target = { conversationId: 'c_a', isCurrent: () => selected === 'c_a' };
    expect(isConnectTargetCurrent(target)).toBe(true);
    selected = 'c_b';
    expect(isConnectTargetCurrent(target)).toBe(false);
  });

  it('失败回填不串会话：仅仍停留在发起会话时回填，切走后丢弃', () => {
    expect(shouldRestoreConnectDraft('c_a', 'c_a')).toBe(true);
    expect(shouldRestoreConnectDraft('c_a', 'c_b')).toBe(false);
    expect(shouldRestoreConnectDraft('c_a', null)).toBe(false);
  });

  it('多文件附件：caption 只随第一条发出，其余为空串', async () => {
    const sent: Array<{ name: string; caption: string }> = [];
    const result = await sendConnectAttachmentBatch([file('a.png'), file('b.png'), file('c.png')], {
      target: { isCurrent: () => true },
      caption: '说明文字',
      send: async (f, caption) => {
        sent.push({ name: f.name, caption });
      },
    });
    expect(result).toEqual({ sent: 3, aborted: false });
    expect(sent).toEqual([
      { name: 'a.png', caption: '说明文字' },
      { name: 'b.png', caption: '' },
      { name: 'c.png', caption: '' },
    ]);
  });

  it('多文件发送途中切会话：后续文件丢弃，不把后续文件发进新会话', async () => {
    let current = true;
    const names: string[] = [];
    const result = await sendConnectAttachmentBatch([file('a'), file('b'), file('c')], {
      target: { isCurrent: () => current },
      caption: 'cap',
      send: async (f, caption) => {
        names.push(`${f.name}:${caption}`);
        current = false;
      },
    });
    expect(result).toEqual({ sent: 1, aborted: true });
    expect(names).toEqual(['a:cap']);
  });

  it('发起时已切走：一条都不发', async () => {
    const send = vi.fn(async () => undefined);
    const result = await sendConnectAttachmentBatch([file('a')], {
      target: { isCurrent: () => false },
      caption: '',
      send,
    });
    expect(result).toEqual({ sent: 0, aborted: true });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('Connect 语音输入与发语音互斥（M4）', () => {
  it('发语音录音 / 发送在途时禁用语音输入 Mic 且不能开始录音', () => {
    expect(
      connectVoiceInputDisabled({ readOnly: false, voiceBusy: false, hostVoiceBusy: true }),
    ).toBe(true);
    expect(
      canStartVoiceInput({
        readOnly: false,
        recording: false,
        voiceBusy: false,
        hostVoiceBusy: true,
      }),
    ).toBe(false);
    expect(
      canStartVoiceInput({
        readOnly: false,
        recording: false,
        voiceBusy: false,
        hostVoiceBusy: false,
      }),
    ).toBe(true);
    expect(
      canStartVoiceInput({
        readOnly: false,
        recording: true,
        voiceBusy: false,
        hostVoiceBusy: false,
      }),
    ).toBe(false);
    expect(
      canStartVoiceInput({
        readOnly: false,
        recording: false,
        voiceBusy: true,
        hostVoiceBusy: false,
      }),
    ).toBe(false);
  });

  it('语音输入占用时禁用发语音且不能开始发语音录音；录音中按钮保持可点用于停止', () => {
    expect(
      canStartVoiceMessage({ recording: false, recordingBusy: false, voiceInputBusy: true }),
    ).toBe(false);
    expect(
      canStartVoiceMessage({ recording: false, recordingBusy: false, voiceInputBusy: false }),
    ).toBe(true);
    expect(
      connectVoiceMessageButtonDisabled({
        recordingBusy: false,
        sendingVoice: false,
        voiceInputBusy: true,
      }),
    ).toBe(true);
    expect(
      connectVoiceMessageButtonDisabled({
        recordingBusy: true,
        sendingVoice: false,
        voiceInputBusy: false,
      }),
    ).toBe(true);
    expect(
      connectVoiceMessageButtonDisabled({
        recordingBusy: false,
        sendingVoice: true,
        voiceInputBusy: false,
      }),
    ).toBe(true);
    // 录音态本身不禁用按钮（点击用于停止并发送）。
    expect(
      connectVoiceMessageButtonDisabled({
        recordingBusy: false,
        sendingVoice: false,
        voiceInputBusy: false,
      }),
    ).toBe(false);
  });

  it('异步启动窗口（等权限 / 开流）也互斥：starting 计入占用', () => {
    // 语音输入启动中：Mic 禁用、不能再次开始，且通知宿主发语音按钮禁用。
    expect(
      connectVoiceInputDisabled({
        readOnly: false,
        voiceBusy: false,
        hostVoiceBusy: false,
        starting: true,
      }),
    ).toBe(true);
    expect(
      canStartVoiceInput({
        readOnly: false,
        recording: false,
        voiceBusy: false,
        hostVoiceBusy: false,
        starting: true,
      }),
    ).toBe(false);
    // 发语音启动中：宿主 busy 等价，发语音按钮禁用、不能再开始发语音。
    expect(
      canStartVoiceMessage({
        recording: false,
        recordingBusy: false,
        voiceInputBusy: false,
        starting: true,
      }),
    ).toBe(false);
    expect(
      connectVoiceMessageButtonDisabled({
        recordingBusy: false,
        sendingVoice: false,
        voiceInputBusy: false,
        starting: true,
      }),
    ).toBe(true);
  });
});
