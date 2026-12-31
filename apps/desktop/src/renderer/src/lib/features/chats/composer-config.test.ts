import { describe, expect, it } from 'vitest';
import {
  COMPOSER_BUTTON_IDS,
  SCENE_BUTTON_VISIBILITY,
  resolveComposerButtons,
  resolveComposerScene,
} from './composer-config';

describe('resolveComposerButtons', () => {
  it('每个场景都给出完整五个按钮的默认可见性', () => {
    for (const scene of ['bot', 'project', 'team-dm', 'connect', 'task-inject'] as const) {
      for (const id of COMPOSER_BUTTON_IDS) {
        expect(typeof SCENE_BUTTON_VISIBILITY[scene][id], `${scene}.${id}`).toBe('boolean');
      }
    }
  });

  it('场景预设：私聊 / team-dm 有语音对话，项目组 / Connect / 任务直注没有', () => {
    const bot = resolveComposerButtons('bot');
    expect(bot.voiceChat.visible).toBe(true);
    expect(bot.attach.visible).toBe(true);
    expect(bot.emoji.visible).toBe(true);
    expect(bot.voiceInput.visible).toBe(true);
    expect(bot.send.visible).toBe(true);

    expect(resolveComposerButtons('team-dm').voiceChat.visible).toBe(true);
    expect(resolveComposerButtons('project').voiceChat.visible).toBe(false);
    expect(resolveComposerButtons('connect').voiceChat.visible).toBe(false);
    expect(resolveComposerButtons('task-inject').voiceChat.visible).toBe(false);

    // 非语音对话场景仍保留语音输入（connect 的语音输入 / 任务直注的 ASR）。
    for (const scene of ['project', 'connect', 'task-inject'] as const) {
      expect(resolveComposerButtons(scene).voiceInput.visible, scene).toBe(true);
    }
  });

  it('运行时硬禁用不能被 overrides 解除；运行时禁用 / 提示原样保留', () => {
    const resolved = resolveComposerButtons(
      'bot',
      {
        attach: { disabled: true, hint: '桌面端可用' },
        send: { disabled: true },
      },
      { attach: { disabled: false }, send: { disabled: false } },
    );
    expect(resolved.attach.disabled).toBe(true);
    expect(resolved.attach.hint).toBe('桌面端可用');
    expect(resolved.send.disabled).toBe(true);
  });

  it('overrides 可隐藏 / 禁用按钮并覆盖提示；硬可见性为 false 时 override 可决定最终可见', () => {
    const hidden = resolveComposerButtons('project', {}, { attach: { visible: false } });
    expect(hidden.attach.visible).toBe(false);
    expect(hidden.emoji.visible).toBe(true);

    const disabled = resolveComposerButtons(
      'connect',
      {},
      { send: { disabled: true, hint: '发送中' } },
    );
    expect(disabled.send.disabled).toBe(true);
    expect(disabled.send.hint).toBe('发送中');

    const overrideHint = resolveComposerButtons(
      'bot',
      { voiceInput: { hint: '运行时提示' } },
      { voiceInput: { hint: '调用方提示' } },
    );
    expect(overrideHint.voiceInput.hint).toBe('调用方提示');
  });

  it('运行时硬可见性为 false 时不可被 override 强行点亮；场景预设为 false 时可显式覆写', () => {
    const runtimeHidden = resolveComposerButtons('bot', { voiceInput: { visible: false } });
    expect(runtimeHidden.voiceInput.visible).toBe(false);
    const overridden = resolveComposerButtons(
      'bot',
      { voiceInput: { visible: false } },
      { voiceInput: { visible: true } },
    );
    expect(overridden.voiceInput.visible).toBe(false);

    const presetHidden = resolveComposerButtons('project', {}, { voiceChat: { visible: true } });
    expect(presetHidden.voiceChat.visible).toBe(true);
  });
});

describe('resolveComposerScene', () => {
  it('按运行上下文推导场景', () => {
    expect(
      resolveComposerScene({
        injectMode: true,
        connectMode: false,
        conversationType: null,
        source: null,
      }),
    ).toBe('task-inject');
    expect(
      resolveComposerScene({
        injectMode: false,
        connectMode: true,
        conversationType: null,
        source: null,
      }),
    ).toBe('connect');
    expect(
      resolveComposerScene({
        injectMode: false,
        connectMode: false,
        conversationType: 'project',
        source: 'local',
      }),
    ).toBe('project');
    expect(
      resolveComposerScene({
        injectMode: false,
        connectMode: false,
        conversationType: 'dm',
        source: 'team:abc',
      }),
    ).toBe('team-dm');
    expect(
      resolveComposerScene({
        injectMode: false,
        connectMode: false,
        conversationType: 'dm',
        source: 'local',
      }),
    ).toBe('bot');
    expect(
      resolveComposerScene({
        injectMode: false,
        connectMode: false,
        conversationType: 'direct',
        source: 'team:abc',
      }),
    ).toBe('bot');
  });
});
