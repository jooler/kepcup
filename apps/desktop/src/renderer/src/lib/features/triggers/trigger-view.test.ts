import { describe, expect, it } from 'vitest';
import {
  firedLabel,
  triggerActions,
  triggerDisplayTitle,
  triggerKindKey,
  triggerWhen,
} from './trigger-view';

describe('trigger-view', () => {
  it('actions follow the status', () => {
    expect(triggerActions({ status: 'active' })).toEqual({
      pause: true,
      resume: false,
      cancel: true,
    });
    expect(triggerActions({ status: 'paused' })).toEqual({
      pause: false,
      resume: true,
      cancel: true,
    });
    // once 触发过（done）不能再暂停 / 恢复，但仍可删除。
    expect(triggerActions({ status: 'done' })).toEqual({
      pause: false,
      resume: false,
      cancel: true,
    });
    expect(triggerActions({ status: 'cancelled' })).toEqual({
      pause: false,
      resume: false,
      cancel: false,
    });
  });

  it('maps the source to its label key', () => {
    expect(triggerKindKey({ kind: 'app_start' })).toBe('triggers.kind.appStart');
    // 后端先落地了新源、渲染端还没升级：不错标成应用启动。
    expect(triggerKindKey({ kind: 'event' })).toBe('triggers.kind.other');
    expect(triggerKindKey({ kind: 'webhook' })).toBe('triggers.kind.other');
  });

  it('describes when the trigger fires', () => {
    expect(triggerWhen({ once: true })).toEqual({ key: 'triggers.when.appStartOnce' });
    expect(triggerWhen({ once: false })).toEqual({ key: 'triggers.when.appStart' });
  });

  it('falls back to the note when the title is empty', () => {
    expect(triggerDisplayTitle({ title: '重启后自检', note: 'x' })).toBe('重启后自检');
    expect(triggerDisplayTitle({ title: '   ', note: '重启后检查更新是否生效' })).toBe(
      '重启后检查更新是否生效',
    );
    // 换行压平 + 超长截断（与 shared triggerDisplayTitle 同口径）。
    const long = '第一行说明\n第二行说明，很长很长很长很长很长很长很长很长很长';
    const clipped = triggerDisplayTitle({ title: '', note: long });
    expect(clipped.endsWith('…')).toBe(true);
    expect(clipped.length).toBe(25);
    expect(triggerDisplayTitle({ title: '', note: '  短说明  ' })).toBe('短说明');
  });

  it('labels how many times it fired', () => {
    const time = (at: number): string => `T${at}`;
    expect(firedLabel({ fireCount: 0, lastFiredAt: null }, time)).toEqual({
      key: 'triggers.neverFired',
      params: {},
    });
    expect(firedLabel({ fireCount: 3, lastFiredAt: 1000 }, time)).toEqual({
      key: 'triggers.fired',
      params: { count: 3 },
    });
    // 计数缺失但有上次触发时间（后端异常 / 老数据）时按时间显示。
    expect(firedLabel({ fireCount: 0, lastFiredAt: 1000 }, time)).toEqual({
      key: 'triggers.lastFired',
      params: { time: 'T1000' },
    });
  });
});
