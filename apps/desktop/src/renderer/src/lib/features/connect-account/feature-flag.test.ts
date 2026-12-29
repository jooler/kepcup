import { afterEach, describe, expect, it, vi } from 'vitest';
import { connectEntryVisible } from './feature-flag';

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
});
