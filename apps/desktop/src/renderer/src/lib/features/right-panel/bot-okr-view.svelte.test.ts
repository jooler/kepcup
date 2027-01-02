import { flushSync } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourceId } from '$lib/rpc/connections.svelte';
import { BotOkrViewState } from './bot-okr-view.svelte';

/**
 * 右栏「任务」tab 里 OKR 区的视图状态（BotOkrViewState）：主态 → 进行中目标的
 * 关键结果页 / 已完成目标列表 → 已完成目标的关键结果页 → 返回；换 Bot / 换来源
 * 复位回主态（键未变不重置）。
 */

const stops: Array<() => void> = [];

function mount(initial: { botId: string; source?: SourceId }) {
  const props = $state({ botId: initial.botId, source: initial.source ?? ('local' as SourceId) });
  const view = new BotOkrViewState({ botId: () => props.botId, source: () => props.source });
  const stop = $effect.root(() => {
    $effect(() => view.sync());
  });
  stops.push(stop);
  flushSync();
  return { view, props };
}

afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

describe('BotOkrViewState', () => {
  it('默认主态；点进行中目标进关键结果页，返回回主态', () => {
    const { view } = mount({ botId: 'bot_1' });
    expect(view.view).toBe('main');
    expect(view.goalId).toBeNull();
    view.openGoal('okr_1');
    expect(view.view).toBe('goal');
    expect(view.goalId).toBe('okr_1');
    view.back();
    expect(view.view).toBe('main');
    expect(view.goalId).toBeNull();
  });

  it('已完成目标：主态 → 已完成列表 → 目标只读页 → 返回列表 → 返回主态', () => {
    const { view } = mount({ botId: 'bot_1' });
    view.openDone();
    expect(view.view).toBe('done');
    expect(view.goalId).toBeNull();
    view.openDoneGoal('okr_done');
    expect(view.view).toBe('doneGoal');
    expect(view.goalId).toBe('okr_done');
    view.back();
    expect(view.view).toBe('done');
    expect(view.goalId).toBeNull();
    view.back();
    expect(view.view).toBe('main');
  });

  it('从已完成列表直接点另一个目标：goalId 更新', () => {
    const { view } = mount({ botId: 'bot_1' });
    view.openDone();
    view.openDoneGoal('okr_a');
    view.back();
    view.openDoneGoal('okr_b');
    expect(view.view).toBe('doneGoal');
    expect(view.goalId).toBe('okr_b');
  });

  it('同 Bot / 同来源重复 sync 不重置（停留在二级页）', () => {
    const { view } = mount({ botId: 'bot_1' });
    view.openGoal('okr_1');
    view.sync();
    expect(view.view).toBe('goal');
    expect(view.goalId).toBe('okr_1');
  });

  it('换 Bot 复位回主态并清掉 goalId', () => {
    const { view, props } = mount({ botId: 'bot_1' });
    view.openGoal('okr_1');
    props.botId = 'bot_2';
    flushSync();
    expect(view.view).toBe('main');
    expect(view.goalId).toBeNull();
  });

  it('换来源（团队来源）同样复位回主态', () => {
    const { view, props } = mount({ botId: 'bot_1' });
    view.openDone();
    props.source = 'team:abc' as SourceId;
    flushSync();
    expect(view.view).toBe('main');
  });

  it('未挂载 sync 的实例初始即主态，直接 openGoal 生效', () => {
    const view = new BotOkrViewState({ botId: () => 'bot_1', source: () => 'local' });
    expect(view.view).toBe('main');
    view.openGoal('okr_1');
    expect(view.view).toBe('goal');
    expect(view.goalId).toBe('okr_1');
  });
});
