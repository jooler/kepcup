import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectEntryVisible } from './feature-flag';

const sidebarSource = readFileSync(
  new URL('../sidebar/AppSidebar.svelte', import.meta.url),
  'utf8',
);
const profileSource = readFileSync(
  new URL('../settings/ProfileSection.svelte', import.meta.url),
  'utf8',
);

describe('connectEntryVisible', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('开发环境（import.meta.env.DEV = true）显示入口', () => {
    vi.stubEnv('DEV', true);
    expect(connectEntryVisible()).toBe(true);
  });

  it('生产环境（import.meta.env.DEV = false）隐藏入口，且 localStorage 无法覆盖', () => {
    vi.stubEnv('DEV', false);
    vi.stubGlobal('localStorage', { getItem: () => '1' });
    expect(connectEntryVisible()).toBe(false);
  });

  it('入口在设置 → 个人资料与左栏（Connect 入口 + 混排会话），均受开关控制', () => {
    expect(sidebarSource).toContain('connect-im-nav');
    expect(sidebarSource).toContain('connectEntryVisible');
    expect(sidebarSource).toContain('connectRow');
    expect(profileSource).toContain('connectEntryVisible');
  });
});
