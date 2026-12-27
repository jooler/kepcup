import { describe, expect, it } from 'vitest';
import { zhCN } from '../../i18n/locales/zh-CN';
import { enUS } from '../../i18n/locales/en-US';
import { aboutUpdateView, type AboutUpdateView } from './about-view';

describe('aboutUpdateView（关于页更新状态映射）', () => {
  it('platform.info 未返回：不渲染更新状态与入口', () => {
    expect(aboutUpdateView(undefined, { phase: 'idle' })).toMatchObject({
      show: false,
      managed: null,
      action: 'none',
      labelKey: null,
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
        labelKey: null,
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
    // 已下载完成（ready-to-install）→ 重启按钮，不再是「更新到 vX」。
    expect(action('ready-to-install')).toBe('restart');
    expect(action('awaiting-user')).toBe('interrupt');
    expect(action('available-skipped')).toBe('download-skipped');
    expect(action('downloading')).toBe('none');
    expect(action('waiting-runs')).toBe('none');
    expect(action('installing')).toBe('none');
  });

  it('右上角主按钮文案 key 随状态切换：下载完成 → 重启并应用更新', () => {
    const labelKey = (phase: Parameters<typeof aboutUpdateView>[1]['phase']) =>
      aboutUpdateView(null, { phase, version: '9.9.9' }).labelKey;
    expect(labelKey('idle')).toBe('update.checkNow');
    expect(labelKey('error')).toBe('update.checkNow');
    expect(labelKey('checking')).toBe('update.checking');
    expect(labelKey('ready-to-install')).toBe('update.applyNow');
    expect(labelKey('awaiting-user')).toBe('update.installAnyway');
    expect(labelKey('available-skipped')).toBe('update.downloadSkipped');
    expect(labelKey('downloading')).toBeNull();
    expect(labelKey('waiting-runs')).toBeNull();
    expect(labelKey('installing')).toBeNull();
  });

  it('ready-to-install 无论是否带版本号都给出重启动作与重启文案', () => {
    expect(aboutUpdateView(null, { phase: 'ready-to-install', version: '0.6.32' })).toMatchObject({
      action: 'restart',
      labelKey: 'update.applyNow',
      phase: 'ready-to-install',
      version: '0.6.32',
    });
    expect(aboutUpdateView(null, { phase: 'ready-to-install' })).toMatchObject({
      action: 'restart',
      labelKey: 'update.applyNow',
      version: null,
    });
    // 文案必须是「重启」语义（中英文同步），不是「更新到 vX」。
    const view = aboutUpdateView(null, { phase: 'ready-to-install', version: '0.6.32' });
    if (view.action !== 'restart') throw new Error('ready-to-install 应为 restart 动作');
    expect(zhCN[view.labelKey]).toContain('重启');
    expect(enUS[view.labelKey]).toMatch(/restart/i);
  });

  it('动作与文案 key 判别联合绑定：none 必无文案，其余动作必带非空 key', () => {
    const phases: Parameters<typeof aboutUpdateView>[1]['phase'][] = [
      'idle',
      'checking',
      'error',
      'downloading',
      'waiting-runs',
      'ready-to-install',
      'awaiting-user',
      'available-skipped',
      'installing',
    ];
    for (const phase of phases) {
      const view = aboutUpdateView(null, { phase, version: '9.9.9' });
      if (view.action === 'none') {
        expect(view.labelKey, phase).toBeNull();
      } else {
        expect(view.labelKey, phase).not.toBeNull();
      }
    }
    const restart = aboutUpdateView(null, { phase: 'ready-to-install', version: '9.9.9' });
    // @ts-expect-error restart 必须配 update.applyNow 文案，不能为 null
    const invalid: AboutUpdateView = { ...restart, labelKey: null };
    expect(invalid).toBeDefined();
  });

  it('透传版本 / 进度 / 在途执行数 / 错误信息，checking 标记正确', () => {
    expect(
      aboutUpdateView(null, { phase: 'downloading', version: '9.9.9', percent: 42 }),
    ).toMatchObject({
      show: true,
      managed: null,
      action: 'none',
      labelKey: null,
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
      labelKey: 'update.checking',
      checking: true,
      version: null,
      percent: null,
      activeRuns: null,
      message: null,
    });
    expect(aboutUpdateView(null, { phase: 'error', message: 'offline' })).toMatchObject({
      action: 'check',
      labelKey: 'update.checkNow',
      message: 'offline',
    });
  });
});
