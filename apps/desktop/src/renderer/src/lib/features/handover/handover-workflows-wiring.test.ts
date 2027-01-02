import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { zhCN } from '../../i18n/locales/zh-CN';
import { enUS } from '../../i18n/locales/en-US';

/**
 * D74 P2：移交卡的 workflow 资产展示接线：
 * - 卡片按 `handover.group.<assetType>` 渲染分组标题，workflow 资产需要对应文案；
 * - 退役提示的 remaining 计数包含 workflows（与 memory / skills / widgets 同口径）；
 * - 资产动作由后端 `item.action` 驱动（workflow 适配器只给 move），UI 不写死 copy/share。
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('移交卡：workflow 资产', () => {
  it('中英文都有 workflow 分组与 remaining 文案', () => {
    expect(zhCN['handover.group.workflow' as keyof typeof zhCN]).toBe('工作流');
    expect(enUS['handover.group.workflow' as keyof typeof enUS]).toBe('Workflows');
    expect(zhCN['handover.remaining.workflows' as keyof typeof zhCN]).toContain('{count}');
    expect(enUS['handover.remaining.workflows' as keyof typeof enUS]).toContain('{count}');
  });

  it('HandoverCard 按分组类型查文案并给退役提示兜底 workflows 计数', () => {
    const card = read('./HandoverCard.svelte');
    expect(card).toContain('t(`handover.group.${type}` as MessageKey)');
    expect(card).toContain('workflows: 0');
  });

  it('RetireBotButton 的 remaining 包含 workflows', () => {
    const button = read('./RetireBotButton.svelte');
    expect(button).toContain('workflows?: number');
    expect(button).toContain("['workflows', remaining.workflows ?? 0]");
    expect(button).toContain('handover.remaining.${kind}');
  });
});
