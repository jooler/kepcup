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

  it('设置 → 个人资料的 Connect 条目不再受开发环境开关限制；开发环境开关只控制左栏 Connect IM 入口', () => {
    expect(sidebarSource).not.toContain('connect-im-nav');
    expect(sidebarSource).toContain('connectEntryVisible');
    expect(sidebarSource).toContain('connectRow');
    expect(profileSource).not.toContain('connectEntryVisible');
  });
});
