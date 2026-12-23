import { describe, expect, it } from 'vitest';
import { pendingCardCountLabel } from './pending-card-badge';

describe('pendingCardCountLabel', () => {
  it('显示 1~99 的实际待确认数量', () => {
    expect(pendingCardCountLabel(1)).toBe('1');
    expect(pendingCardCountLabel(12)).toBe('12');
    expect(pendingCardCountLabel(99)).toBe('99');
  });

  it('超过 99 收敛为 99+，避免头像角卡片被撑破', () => {
    expect(pendingCardCountLabel(100)).toBe('99+');
    expect(pendingCardCountLabel(1234)).toBe('99+');
  });

  it('非正数或非法值返回空串（正常不会渲染徽标）', () => {
    expect(pendingCardCountLabel(0)).toBe('');
    expect(pendingCardCountLabel(-3)).toBe('');
    expect(pendingCardCountLabel(Number.NaN)).toBe('');
    expect(pendingCardCountLabel(Number.POSITIVE_INFINITY)).toBe('');
  });

  it('小数向下取整', () => {
    expect(pendingCardCountLabel(2.9)).toBe('2');
  });
});
