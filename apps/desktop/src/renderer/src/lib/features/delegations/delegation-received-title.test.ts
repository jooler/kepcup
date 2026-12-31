import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';
import {
  delegationReceivedTitleKey,
  type DelegationReceivedTitleKey,
} from './delegation-received-title';

/**
 * B 侧接收药丸（`delegation_received`）标题按委派状态切换：
 * 进行中「已开始处理」，终态完成 / 失败 / 取消分别显示对应文案。
 */

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('delegationReceivedTitleKey（接收药丸标题按状态切换）', () => {
  it('进行中状态保持「已开始处理」', () => {
    expect(delegationReceivedTitleKey('submitted')).toBe('delegation.receivedTitle');
    expect(delegationReceivedTitleKey('working')).toBe('delegation.receivedTitle');
    expect(delegationReceivedTitleKey('awaiting_tasks')).toBe('delegation.receivedTitle');
  });

  it('终态按语义区分：completed / failed / cancelled', () => {
    expect(delegationReceivedTitleKey('completed')).toBe('delegation.receivedTitleCompleted');
    expect(delegationReceivedTitleKey('failed')).toBe('delegation.receivedTitleFailed');
    expect(delegationReceivedTitleKey('cancelled')).toBe('delegation.receivedTitleCancelled');
  });

  it('委派行尚未加载（null）回退到进行中文案', () => {
    expect(delegationReceivedTitleKey(null)).toBe('delegation.receivedTitle');
  });
});

describe('接收药丸标题文案（真实词典）', () => {
  const zh: Record<DelegationReceivedTitleKey, string> = {
    'delegation.receivedTitle': zhCN['delegation.receivedTitle'],
    'delegation.receivedTitleCompleted': zhCN['delegation.receivedTitleCompleted'],
    'delegation.receivedTitleFailed': zhCN['delegation.receivedTitleFailed'],
    'delegation.receivedTitleCancelled': zhCN['delegation.receivedTitleCancelled'],
  };
  const en: Record<DelegationReceivedTitleKey, string> = {
    'delegation.receivedTitle': enUS['delegation.receivedTitle'],
    'delegation.receivedTitleCompleted': enUS['delegation.receivedTitleCompleted'],
    'delegation.receivedTitleFailed': enUS['delegation.receivedTitleFailed'],
    'delegation.receivedTitleCancelled': enUS['delegation.receivedTitleCancelled'],
  };

  it('中文文案：已完成 / 未能完成 / 已取消 / 已开始处理', () => {
    expect(zh['delegation.receivedTitle']).toBe('已开始处理 {name} 的委托');
    expect(zh['delegation.receivedTitleCompleted']).toBe('已完成 {name} 的委托');
    expect(zh['delegation.receivedTitleFailed']).toBe('未能完成 {name} 的委托');
    expect(zh['delegation.receivedTitleCancelled']).toBe('已取消 {name} 的委托');
  });

  it('英文文案与中文对应', () => {
    expect(en['delegation.receivedTitle']).toBe("Started handling {name}'s delegation");
    expect(en['delegation.receivedTitleCompleted']).toBe("Completed {name}'s delegation");
    expect(en['delegation.receivedTitleFailed']).toBe("Could not complete {name}'s delegation");
    expect(en['delegation.receivedTitleCancelled']).toBe("Cancelled {name}'s delegation");
  });

  it('每个标题模板都保留 {name} 槽位（头像名称药丸拆分依赖它）', () => {
    for (const template of [...Object.values(zh), ...Object.values(en)]) {
      expect(template.match(/\{name\}/g)).toHaveLength(1);
    }
  });
});

describe('DelegationCard 接线', () => {
  const card = read('./DelegationCard.svelte');

  it('接收药丸标题经 delegationReceivedTitleKey 按状态取 key', () => {
    expect(card).toContain('delegationReceivedTitleKey(delegation?.status ?? null)');
    expect(card).toContain('const receivedTitleParts = $derived(splitNameSlot(receivedTitle))');
    expect(card).not.toContain("const receivedTitle = $derived(t('delegation.receivedTitle'))");
  });
});
