import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { QUICK_SETTING_IDS, dedupeRowsByKey, uniqueStrings } from './search-rows';

const SOURCE = readFileSync(new URL('./GlobalSearchDialog.svelte', import.meta.url), 'utf8');

describe('全局搜索快捷设置与行 key 去重', () => {
  it('高频设置清单为 8 条、无重复 id：移除定时任务 / 污点外发 / 诊断，新增远程控制 / 关于', () => {
    expect(QUICK_SETTING_IDS).toEqual([
      'settings',
      'default-models',
      'nav-remote',
      'theme-auto',
      'theme-light',
      'theme-dark',
      'profile',
      'nav-about',
    ]);
    expect(new Set(QUICK_SETTING_IDS).size).toBe(QUICK_SETTING_IDS.length);
    expect(QUICK_SETTING_IDS).toHaveLength(8);
    expect(QUICK_SETTING_IDS).not.toContain('nav-schedules');
    expect(QUICK_SETTING_IDS).not.toContain('nav-taint-guard');
    expect(QUICK_SETTING_IDS).not.toContain('nav-diagnostics');
    expect(QUICK_SETTING_IDS).not.toContain('nav-unattended');
  });

  it('GlobalSearchDialog 的设置候选含远程控制 / 关于，已移除的定时与监看候选也已删去', () => {
    expect(SOURCE).toContain("id: 'nav-remote'");
    expect(SOURCE).toContain("section: 'remote'");
    expect(SOURCE).toContain("id: 'nav-about'");
    expect(SOURCE).toContain("section: 'about'");
    expect(SOURCE).not.toContain("id: 'nav-schedules'");
    expect(SOURCE).not.toContain("section: 'schedules'");
  });

  it('uniqueStrings 保持首次出现顺序去重', () => {
    expect(uniqueStrings(['a', 'b', 'a', 'c', 'b'])).toEqual(['a', 'b', 'c']);
  });

  it('dedupeRowsByKey 按 key 去重并保留首个元素', () => {
    const rows = [
      { key: 'x', value: 1 },
      { key: 'y', value: 2 },
      { key: 'x', value: 3 },
    ];
    expect(dedupeRowsByKey(rows)).toEqual([
      { key: 'x', value: 1 },
      { key: 'y', value: 2 },
    ]);
  });

  it('GlobalSearchDialog 使用 QUICK_SETTING_IDS 并对行 key 去重（含快捷设置 / 快速 Bot / 分组结果）', () => {
    expect(SOURCE).toContain('QUICK_SETTING_IDS');
    expect(SOURCE).not.toContain("'nav-unattended'");
    expect(SOURCE).toContain('uniqueStrings(quickSettingsIds)');
    // 三处 keyed 源都经过 dedupeRowsByKey。
    expect(SOURCE).toMatch(/dedupeRowsByKey\(\s*allBots\.slice\(0, QUICK_BOT_CAP\)/);
    expect(SOURCE).toMatch(/dedupeRowsByKey\(\s*quickSettings\.map/);
    expect(SOURCE).toMatch(
      /return groups\.map\(\(group\) => \(\{\s*\.\.\.group,\s*rows: dedupeRowsByKey\(group\.rows\),?\s*\}\)\);/,
    );
  });
});
