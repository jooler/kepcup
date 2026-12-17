import { describe, expect, it } from 'vitest';
import { aboutUpdateView } from './about-view';

describe('aboutUpdateView（关于页更新状态映射）', () => {
  it('platform.info 未返回：不渲染更新状态与入口', () => {
    expect(aboutUpdateView(undefined, { phase: 'idle' })).toMatchObject({
      show: false,
      managed: null,
      action: 'none',
    });
    expect(aboutUpdateView(undefined, { phase: 'ready-to-install', version: '1.2.3' }).show).toBe(
      false,
    );
  });

  it('商店 / Flatpak / Snap 渠道：显示归属说明，不给任何应用内动作', () => {
    for (const channel of ['microsoft-store', 'mac-app-store', 'flatpak', 'snap'] as const) {
      expect(aboutUpdateView(channel, { phase: 'downloading', version: '9.9.9' })).toEqual({
        show: true,
        managed: channel,
        action: 'none',
        checking: false,
        phase: 'managed',
        version: null,
        percent: null,
        activeRuns: null,
        message: null,
      });
    }
  });

  it('应用内更新：动作随相位映射', () => {
    const action = (phase: Parameters<typeof aboutUpdateView>[1]['phase']) =>
      aboutUpdateView(null, { phase, version: '9.9.9' }).action;
    expect(action('idle')).toBe('check');
    expect(action('checking')).toBe('check');
    expect(action('error')).toBe('check');
    expect(action('ready-to-install')).toBe('apply');
    expect(action('awaiting-user')).toBe('interrupt');
    expect(action('available-skipped')).toBe('download-skipped');
    expect(action('downloading')).toBe('none');
    expect(action('waiting-runs')).toBe('none');
    expect(action('installing')).toBe('none');
  });

  it('透传版本 / 进度 / 在途执行数 / 错误信息，checking 标记正确', () => {
    expect(
      aboutUpdateView(null, { phase: 'downloading', version: '9.9.9', percent: 42 }),
    ).toMatchObject({
      show: true,
      managed: null,
      action: 'none',
      checking: false,
      phase: 'downloading',
      version: '9.9.9',
      percent: 42,
    });
    expect(
      aboutUpdateView(null, { phase: 'awaiting-user', version: '9.9.9', activeRuns: 2 }),
    ).toMatchObject({ action: 'interrupt', activeRuns: 2, version: '9.9.9' });
    expect(aboutUpdateView(null, { phase: 'checking' })).toMatchObject({
      action: 'check',
      checking: true,
      version: null,
      percent: null,
      activeRuns: null,
      message: null,
    });
    expect(aboutUpdateView(null, { phase: 'error', message: 'offline' })).toMatchObject({
      action: 'check',
      message: 'offline',
    });
  });
});
