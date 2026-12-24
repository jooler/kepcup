import { describe, expect, it } from 'vitest';
import {
  closeActionFor,
  swipeUnderlayKind,
  topSwipeLayerKind,
  type LayerFlags,
} from './layer-stack';

/**
 * 移动端返回栈（左缘跟手返回 / 系统返回 / UI 返回共用）：
 * 会话内打开的任务详情等二级页必须先关闭回对话，而不是把整层会话详情关掉退回列表。
 */

const base: LayerFlags = {
  narrow: true,
  searchOpen: false,
  narrowSettingsOpen: false,
  botDetailOpen: false,
  detailLayerOpen: true,
  gitDiffOpen: false,
  taskDetailOpen: false,
  delegationDetailOpen: false,
  composingProject: false,
  teamBotCreate: false,
  hasCurrentConversation: true,
};

describe('topSwipeLayerKind / swipeUnderlayKind', () => {
  it('任务详情打开时，手势目标是任务详情，底层是对话内容', () => {
    const flags = { ...base, taskDetailOpen: true };
    expect(topSwipeLayerKind(flags)).toBe('taskDetail');
    expect(swipeUnderlayKind('taskDetail', flags)).toBe('chat');
  });

  it('没有二级页时，手势目标仍是会话详情层，底层是对话列表', () => {
    expect(topSwipeLayerKind(base)).toBe('chatDetail');
    expect(swipeUnderlayKind('chatDetail', base)).toBe('chatList');
  });

  it('委派详情里的任务详情：底层回到委派详情，再关委派详情才回对话', () => {
    const flags = { ...base, delegationDetailOpen: true, taskDetailOpen: true };
    expect(topSwipeLayerKind(flags)).toBe('taskDetail');
    expect(swipeUnderlayKind('taskDetail', flags)).toBe('delegationDetail');
    expect(swipeUnderlayKind('delegationDetail', flags)).toBe('chat');
  });

  it('Git diff 叠在任务详情 / 委派详情之上，关闭后逐层回落', () => {
    const onTask = { ...base, taskDetailOpen: true, gitDiffOpen: true };
    expect(topSwipeLayerKind(onTask)).toBe('gitDiff');
    expect(swipeUnderlayKind('gitDiff', onTask)).toBe('taskDetail');

    const onDelegation = { ...base, delegationDetailOpen: true, gitDiffOpen: true };
    expect(swipeUnderlayKind('gitDiff', onDelegation)).toBe('delegationDetail');

    const chatOnly = { ...base, gitDiffOpen: true };
    expect(swipeUnderlayKind('gitDiff', chatOnly)).toBe('chat');
  });

  it('全局浮层仍然优先于会话内二级页', () => {
    const flags = {
      ...base,
      searchOpen: true,
      narrowSettingsOpen: true,
      botDetailOpen: true,
      taskDetailOpen: true,
    };
    expect(topSwipeLayerKind(flags)).toBe('search');
    expect(topSwipeLayerKind({ ...flags, searchOpen: false })).toBe('settings');
    expect(topSwipeLayerKind({ ...flags, searchOpen: false, narrowSettingsOpen: false })).toBe(
      'botDetail',
    );
  });

  it('宽屏 / 无层打开时不返回手势目标', () => {
    expect(topSwipeLayerKind({ ...base, narrow: false, taskDetailOpen: true })).toBeNull();
    expect(
      topSwipeLayerKind({ ...base, detailLayerOpen: false, hasCurrentConversation: false }),
    ).toBeNull();
  });

  it('新建项目等占位态仍把整层会话详情作为手势目标（由关闭动作取消占位）', () => {
    const flags = {
      ...base,
      composingProject: true,
      hasCurrentConversation: false,
    };
    expect(topSwipeLayerKind(flags)).toBe('chatDetail');
  });
});

describe('closeActionFor', () => {
  it('任务详情打开的会话：先关任务详情（与左上角返回一致），不是离开会话', () => {
    const flags = { ...base, taskDetailOpen: true };
    expect(closeActionFor(flags)).toBe('taskDetail');
  });

  it('任务详情 → 委派详情 → 会话详情逐层关闭', () => {
    const taskOnDelegation = { ...base, delegationDetailOpen: true, taskDetailOpen: true };
    expect(closeActionFor(taskOnDelegation)).toBe('taskDetail');
    expect(closeActionFor({ ...taskOnDelegation, taskDetailOpen: false })).toBe('delegationDetail');
    expect(
      closeActionFor({
        ...taskOnDelegation,
        taskDetailOpen: false,
        delegationDetailOpen: false,
      }),
    ).toBe('leaveConversation');
  });

  it('Git diff 最优先，其次任务详情、委派详情', () => {
    const flags = {
      ...base,
      gitDiffOpen: true,
      taskDetailOpen: true,
      delegationDetailOpen: true,
    };
    expect(closeActionFor(flags)).toBe('gitDiff');
    expect(closeActionFor({ ...flags, gitDiffOpen: false })).toBe('taskDetail');
    expect(closeActionFor({ ...flags, gitDiffOpen: false, taskDetailOpen: false })).toBe(
      'delegationDetail',
    );
  });

  it('搜索 / 设置 / Bot 详情优先于会话内二级页', () => {
    expect(closeActionFor({ ...base, searchOpen: true, taskDetailOpen: true })).toBe('search');
    expect(closeActionFor({ ...base, narrowSettingsOpen: true, taskDetailOpen: true })).toBe(
      'settings',
    );
    expect(closeActionFor({ ...base, botDetailOpen: true, taskDetailOpen: true })).toBe(
      'botDetail',
    );
  });

  it('没有二级页时保持原行为：先取消占位，再离开会话', () => {
    expect(closeActionFor({ ...base, composingProject: true })).toBe('cancelProjectCompose');
    expect(closeActionFor({ ...base, teamBotCreate: true })).toBe('cancelTeamBotCreate');
    expect(closeActionFor(base)).toBe('leaveConversation');
    expect(closeActionFor({ ...base, hasCurrentConversation: false })).toBeNull();
  });
});
