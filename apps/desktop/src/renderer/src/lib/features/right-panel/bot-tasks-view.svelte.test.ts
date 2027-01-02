import { flushSync } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { SourceId } from '$lib/rpc/connections.svelte';
import {
  BotTasksViewState,
  shouldAutoLoadMore,
  shouldClearLoadMoreFailure,
} from './bot-tasks-view.svelte';

/**
 * 右栏「任务」tab 的视图状态（BotTasksViewState）：主列表（进行中 + 「已完成」
 * 总数条目）→ 「已完成」二级列表（懒加载分页）→ 返回、换 Bot / 换来源复位回
 * 主列表（键未变不重置）。
 */

const stops: Array<() => void> = [];

function mount(initial: { botId: string; source?: SourceId }) {
  const props = $state({ botId: initial.botId, source: initial.source ?? ('local' as SourceId) });
  const view = new BotTasksViewState({ botId: () => props.botId, source: () => props.source });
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

describe('BotTasksViewState', () => {
  it('默认停在主列表；点「已完成」进二级列表，返回回到主列表', () => {
    const { view } = mount({ botId: 'bot_1' });
    expect(view.view).toBe('main');
    view.openDone();
    expect(view.view).toBe('done');
    view.backToMain();
    expect(view.view).toBe('main');
    view.openDone();
    expect(view.view).toBe('done');
  });

  it('同 Bot / 同来源重复 sync 不重置（停留在「已完成」）', () => {
    const { view } = mount({ botId: 'bot_1' });
    view.openDone();
    view.sync();
    expect(view.view).toBe('done');
  });

  it('换 Bot 复位回主列表（避免带着 Bot A 的二级页看 Bot B）', () => {
    const { view, props } = mount({ botId: 'bot_1' });
    view.openDone();
    props.botId = 'bot_2';
    flushSync();
    expect(view.view).toBe('main');
  });

  it('换来源（团队来源）同样复位回主列表', () => {
    const { view, props } = mount({ botId: 'bot_1' });
    view.openDone();
    props.source = 'team:abc' as SourceId;
    flushSync();
    expect(view.view).toBe('main');
  });

  it('换 Bot 后再次进入二级列表，再换回原 Bot 仍复位', () => {
    const { view, props } = mount({ botId: 'bot_1' });
    view.openDone();
    props.botId = 'bot_2';
    flushSync();
    expect(view.view).toBe('main');
    view.openDone();
    props.botId = 'bot_1';
    flushSync();
    expect(view.view).toBe('main');
  });

  it('未挂载 sync 的实例初始即主列表，直接 openDone 生效', () => {
    const view = new BotTasksViewState({ botId: () => 'bot_1', source: () => 'local' });
    expect(view.view).toBe('main');
    view.openDone();
    expect(view.view).toBe('done');
  });
});
describe('shouldAutoLoadMore：续拉下一页的放行条件', () => {
  it('主列表无条件续拉（哨兵是否进视野都不影响）', () => {
    expect(shouldAutoLoadMore({ view: 'main', sentinelVisible: false, ready: true })).toBe(true);
    expect(shouldAutoLoadMore({ view: 'main', sentinelVisible: true, ready: true })).toBe(true);
  });

  it('二级列表（已完成）只在哨兵进视野（滚动触底）时续拉', () => {
    expect(shouldAutoLoadMore({ view: 'done', sentinelVisible: false, ready: true })).toBe(false);
    expect(shouldAutoLoadMore({ view: 'done', sentinelVisible: true, ready: true })).toBe(true);
  });

  it('ready 为 false（无更多 / 在途 / 上次失败）一律不拉', () => {
    expect(shouldAutoLoadMore({ view: 'main', sentinelVisible: true, ready: false })).toBe(false);
    expect(shouldAutoLoadMore({ view: 'done', sentinelVisible: true, ready: false })).toBe(false);
  });

  it('二级列表首屏为空但还有下一页（团队端可见性整页滤空）时无条件续拉，避免死路', () => {
    // 列表与哨兵都没渲染（sentinelVisible=false），但空首屏 + doneHasMore 仍要拉。
    expect(
      shouldAutoLoadMore({
        view: 'done',
        sentinelVisible: false,
        ready: true,
        emptyDoneList: true,
      }),
    ).toBe(true);
    // 仍在途 / 上次失败（ready=false）时不拉。
    expect(
      shouldAutoLoadMore({
        view: 'done',
        sentinelVisible: false,
        ready: false,
        emptyDoneList: true,
      }),
    ).toBe(false);
    // 已有条目（emptyDoneList=false）时仍需滚动触底。
    expect(
      shouldAutoLoadMore({
        view: 'done',
        sentinelVisible: false,
        ready: true,
        emptyDoneList: false,
      }),
    ).toBe(false);
  });
});

describe('shouldClearLoadMoreFailure：失败标记自动清理', () => {
  it('主列表不自动清（无条件续拉会成环），由用户点提示重试', () => {
    expect(shouldClearLoadMoreFailure('main', false)).toBe(false);
    expect(shouldClearLoadMoreFailure('main', true)).toBe(false);
  });

  it('二级列表在哨兵离开底部时清，进视野时保留着等重试结果', () => {
    expect(shouldClearLoadMoreFailure('done', false)).toBe(true);
    expect(shouldClearLoadMoreFailure('done', true)).toBe(false);
  });

  it('列表未渲染（空首屏自动续拉时没有哨兵）不自动清：失败后由用户点重试，避免原地重试成环', () => {
    expect(shouldClearLoadMoreFailure('done', false, false)).toBe(false);
    expect(shouldClearLoadMoreFailure('done', true, false)).toBe(false);
    expect(shouldClearLoadMoreFailure('done', false, true)).toBe(true);
  });
});
