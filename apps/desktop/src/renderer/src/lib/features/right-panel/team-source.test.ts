import { describe, expect, it } from 'vitest';
import type { TaskView } from '@kepcup/shared';
import {
  failedModelOptionsView,
  modelOptionsViewOf,
  panelProfileWriteRoute,
  teamActiveTaskCount,
  teamReadOnlyOf,
} from './team-source';
import type { BotPanelEditAction } from '$lib/features/team/team-bot-dialogs.svelte';
import type { TeamBotView } from '@kepcup/shared';

/**
 * 右栏团队来源判定（62.08 桌面融合）：模型 / 任务引擎只来自服务端选项，团队
 * 来源下的写入只允许所有者走 `team.bots.update`，其余一律只读、绝不回落本机。
 */

const OWNER_VIEW: TeamBotView = {
  id: 'bot_1',
  name: '我的员工',
  mode: 'private',
  ownerMemberId: 'mbr_me',
  canEdit: true,
  canDelete: true,
};

describe('modelOptionsViewOf / failedModelOptionsView', () => {
  it('服务端负载 → 表单选项（含任务引擎 / 默认引擎）', () => {
    expect(
      modelOptionsViewOf({
        models: [{ id: 'p/m1', label: 'M1' }],
        taskEngines: [{ id: 'claude', name: 'Claude Code', status: 'ready', defaultModel: 'x' }],
        defaultTaskEngine: 'claude',
      }),
    ).toEqual({
      models: [{ ref: 'p/m1', label: 'M1' }],
      taskEngines: [{ id: 'claude', name: 'Claude Code', status: 'ready', defaultModel: 'x' }],
      defaultTaskEngine: 'claude',
      failed: false,
    });
  });

  it('老服务端不返回 taskEngines / defaultTaskEngine：按缺省处理（不回落本机）', () => {
    expect(modelOptionsViewOf({ models: [{ id: 'p/m1', label: 'M1' }] })).toEqual({
      models: [{ ref: 'p/m1', label: 'M1' }],
      taskEngines: [],
      defaultTaskEngine: null,
      failed: false,
    });
  });

  it('失败视图：models 为 null（表单只显示当前值 + 提示）', () => {
    expect(failedModelOptionsView()).toEqual({
      models: null,
      taskEngines: [],
      defaultTaskEngine: null,
      failed: true,
    });
  });
});

describe('teamReadOnlyOf / panelProfileWriteRoute', () => {
  const owner: BotPanelEditAction = { kind: 'team', source: 'team:h1', view: OWNER_VIEW };
  const readonly: BotPanelEditAction = { kind: 'team-readonly', source: 'team:h1' };

  it('团队来源所有者：可编辑，写入走 team.bots.update（该来源）', () => {
    expect(teamReadOnlyOf(true, owner)).toBe(false);
    expect(panelProfileWriteRoute(true, owner)).toEqual({ kind: 'team', source: 'team:h1' });
  });

  it('团队来源只读（非所有者 / 清单未加载 / 加载失败）：只读，写入被拒绝不落本机', () => {
    expect(teamReadOnlyOf(true, readonly)).toBe(true);
    expect(panelProfileWriteRoute(true, readonly)).toEqual({ kind: 'readonly' });
    // 团队来源却拿到 local 判定（防御）：同样只读，不能走本机写入。
    expect(teamReadOnlyOf(true, { kind: 'local' })).toBe(true);
    expect(panelProfileWriteRoute(true, { kind: 'local' })).toEqual({ kind: 'readonly' });
  });

  it('本机来源：保持现状（local 写入链路，不因团队只读判定受影响）', () => {
    expect(teamReadOnlyOf(false, { kind: 'local' })).toBe(false);
    expect(panelProfileWriteRoute(false, { kind: 'local' })).toEqual({ kind: 'local' });
  });
});

describe('teamActiveTaskCount', () => {
  const task = (taskId: string, state: string) =>
    ({ taskId, state, status: state, createdAt: 1 }) as unknown as TaskView;

  it('只统计归属当前 Bot 的进行中条目；未加载 / 别的 Bot 计 0', () => {
    const slice = {
      botId: 'bot_1',
      items: [task('t1', 'running'), task('t2', 'completed'), task('t3', 'submitted')],
    };
    expect(teamActiveTaskCount(slice, 'bot_1')).toBe(2);
    expect(teamActiveTaskCount(slice, 'bot_2')).toBe(0);
    expect(teamActiveTaskCount({ botId: null, items: [] }, 'bot_1')).toBe(0);
  });
});
