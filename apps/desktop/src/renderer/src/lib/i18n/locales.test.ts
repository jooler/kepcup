import { describe, expect, it } from 'vitest';
import { enUS } from './locales/en-US';
import { zhCN } from './locales/zh-CN';

const placeholders = (value: string): string[] => (value.match(/\{\w+\}/g) ?? []).sort();

describe('界面语言词典', () => {
  it('en-US 与 zh-CN 的 key 完全一致', () => {
    expect(Object.keys(enUS)).toEqual(Object.keys(zhCN));
  });

  it('英文词典没有空值与中文残留，占位符与中文一致', () => {
    for (const [key, value] of Object.entries(enUS) as Array<[string, string]>) {
      expect(value.trim(), key).not.toBe('');
      expect(value, key).not.toMatch(/[\u4e00-\u9fff]/);
      expect(placeholders(value), key).toEqual(placeholders(zhCN[key as keyof typeof zhCN]));
    }
  });

  it('左栏「+」菜单的新建员工条目用「数字员工」定位，不写宽泛的「员工」', () => {
    const plusMenuKeys = [
      'sidebar.createBot',
      'sidebar.startChatPlaceholder',
      'teamBot.createPrivateAction',
      'teamBot.createPublicAction',
    ] as const;
    for (const key of plusMenuKeys) {
      expect(zhCN[key], key).toContain('数字员工');
      expect(enUS[key], key).toContain('digital employee');
      expect(zhCN[key].replaceAll('数字员工', ''), key).not.toContain('员工');
      expect(enUS[key].replaceAll('digital employee', ''), key).not.toMatch(/employee/i);
    }
  });
});
