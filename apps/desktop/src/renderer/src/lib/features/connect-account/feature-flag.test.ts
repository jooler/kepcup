import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectEntryVisible } from './feature-flag';

const sidebarSource = readFileSync(new URL('../sidebar/AppSidebar.svelte', import.meta.url), 'utf8');
const profileSource = readFileSync(new URL('../settings/ProfileSection.svelte', import.meta.url), 'utf8');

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

  it('入口只在设置 → 个人资料：左栏不再有 KepCup Connect 入口', () => {
    expect(sidebarSource).not.toContain('connect-im-nav');
    expect(sidebarSource).not.toContain('connectEntryVisible');
    expect(profileSource).toContain('connectEntryVisible');
  });
});
