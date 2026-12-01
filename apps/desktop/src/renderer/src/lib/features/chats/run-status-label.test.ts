import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { runStatusLabel, runStatusShimmers } from './run-status-label';

const base = {
  queued: false,
  narration: '',
  progress: '',
  toolName: '',
  pleaseWait: '请稍等…',
  queuedText: '排队中',
  verbLabel: (verb: string) => `正在${verb}`,
  toolLabel: (tool: string) => `正在调用 ${tool}`,
  verbOf: (toolName: string) => (toolName === 'search_messages' ? '检索' : null),
};

describe('runStatusLabel', () => {
  it('排队优先于 narration、工具自报和工具名', () => {
    expect(
      runStatusLabel({
        ...base,
        queued: true,
        narration: '我先查一下',
        progress: '正在执行',
        toolName: 'search_messages',
      }),
    ).toBe('排队中');
  });

  it('narration 优先于工具自报、动词和请稍等', () => {
    expect(
      runStatusLabel({
        ...base,
        narration: '我先查一下',
        progress: '正在执行',
        toolName: 'search_messages',
      }),
    ).toBe('我先查一下');
    expect(runStatusLabel({ ...base, progress: '正在执行', toolName: 'search_messages' })).toBe(
      '正在执行',
    );
    expect(runStatusLabel({ ...base, toolName: 'search_messages' })).toBe('正在检索');
    expect(runStatusLabel({ ...base, toolName: 'custom_tool' })).toBe('正在调用 custom_tool');
    expect(runStatusLabel(base)).toBe('请稍等…');
  });
});

describe('runStatusShimmers', () => {
  it('租约等待不流光，其余状态文案流光', () => {
    expect(runStatusShimmers(true)).toBe(false);
    expect(runStatusShimmers(false)).toBe(true);
  });
});

describe('RunStatusLine source', () => {
  const source = readFileSync(new URL('./RunStatusLine.svelte', import.meta.url), 'utf8');

  it('去掉绿点，状态文字流光，租约分支不加 text-shimmer', () => {
    expect(source).not.toContain('animate-ping');
    expect(source).toContain('data-testid="run-status"');
    expect(source).toContain('data-testid="run-status-text"');
    expect(source).toContain('data-run-id={run.id}');
    expect(source).toContain('class:text-shimmer={shimmer}');
    expect(source).toContain('runStatusShimmers(lease !== undefined)');
    expect(source).toContain('class={statusTextClass(lease !== undefined)}');
    expect(source).toContain('<LeaseWaitingText name={holderName} reason={lease.holderReason} />');
    expect(source).toContain('title={lease === undefined ? label : undefined}');
  });
});
