import { describe, expect, it } from 'vitest';
import type { SidebarLayout } from '@kepcup/shared';
import {
  botGroupAfterLeaderToggle,
  groupLeaderGroupLabel,
  groupLeaderRowState,
  groupLeaderToggleToast,
  isUnknownRpcMethodError,
  shouldRefetchBotGroupAfterFailure,
  shouldRetryBotGroupAfterFailure,
  shouldShowGroupLeaderRetry,
  type GroupLeaderRowInput,
} from './group-leader-config';

const base: GroupLeaderRowInput = {
  teamConversation: false,
  isButler: false,
  botActive: true,
  interviewing: false,
  groupLoaded: true,
  groupName: '研发',
  groupLeader: false,
  otherGroupLeaderName: null,
};

describe('groupLeaderRowState（右栏设为分组负责人开关）', () => {
  it('未指定分组（no named sidebar group）is disabled with a reason', () => {
    expect(groupLeaderRowState({ ...base, groupName: null })).toEqual({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.noGroup',
      hintParams: {},
    });
  });

  it('disables for team conversations, butler, inactive bots, interviewing bots and loading', () => {
    expect(groupLeaderRowState({ ...base, teamConversation: true }).hintKey).toBe(
      'rightPanel.groupLeader.teamDisabled',
    );
    expect(groupLeaderRowState({ ...base, isButler: true }).hintKey).toBe(
      'rightPanel.groupLeader.butlerDisabled',
    );
    expect(groupLeaderRowState({ ...base, botActive: false })).toMatchObject({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.inactiveDisabled',
    });
    expect(groupLeaderRowState({ ...base, interviewing: true })).toMatchObject({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.interviewingDisabled',
    });
    expect(groupLeaderRowState({ ...base, groupLoaded: false })).toMatchObject({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.loading',
    });
    expect(
      groupLeaderRowState({ ...base, groupName: null, groupLoaded: false, groupFailed: true }),
    ).toMatchObject({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.loadFailed',
    });
    // 读取失败时 botGroupLoaded 仍可能为 true（归属 id 匹配），不得误落到「未指定」。
    expect(
      groupLeaderRowState({ ...base, groupName: null, groupLoaded: true, groupFailed: true }),
    ).toMatchObject({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.loadFailed',
    });
  });

  it('旧 core 缺 RPC 方法导致读取失败时提示重启应用，其它失败仍提示稍后重试', () => {
    expect(groupLeaderRowState({ ...base, groupFailed: true, groupStaleCore: true })).toEqual({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.loadFailedRestart',
      hintParams: {},
    });
    expect(groupLeaderRowState({ ...base, groupFailed: true, groupStaleCore: false })).toEqual({
      disabled: true,
      hintKey: 'rightPanel.groupLeader.loadFailed',
      hintParams: {},
    });
  });

  it('enables and names the current sidebar group when off / on / replacing', () => {
    expect(groupLeaderRowState(base)).toEqual({
      disabled: false,
      hintKey: 'rightPanel.groupLeader.offHint',
      hintParams: { group: '研发' },
    });
    expect(groupLeaderRowState({ ...base, groupLeader: true })).toEqual({
      disabled: false,
      hintKey: 'rightPanel.groupLeader.onHint',
      hintParams: { group: '研发' },
    });
    expect(groupLeaderRowState({ ...base, otherGroupLeaderName: '知远' })).toEqual({
      disabled: false,
      hintKey: 'rightPanel.groupLeader.replaceHint',
      hintParams: { group: '研发', name: '知远' },
    });
  });
});

describe('groupLeaderGroupLabel（所在分组标题）', () => {
  it('加载中与失败时都显示省略号，不误报「未指定」', () => {
    expect(
      groupLeaderGroupLabel({ groupName: '研发', groupLoaded: false, groupFailed: false }),
    ).toEqual({ kind: 'loading' });
    expect(
      groupLeaderGroupLabel({ groupName: null, groupLoaded: true, groupFailed: true }),
    ).toEqual({ kind: 'failed' });
    expect(
      groupLeaderGroupLabel({ groupName: '研发', groupLoaded: true, groupFailed: true }),
    ).toEqual({ kind: 'failed' });
  });

  it('已加载区分「未指定」与命名分组', () => {
    expect(
      groupLeaderGroupLabel({ groupName: null, groupLoaded: true, groupFailed: false }),
    ).toEqual({ kind: 'unassigned' });
    expect(
      groupLeaderGroupLabel({ groupName: '研发', groupLoaded: true, groupFailed: false }),
    ).toEqual({ kind: 'named', name: '研发' });
  });
});

describe('botGroupAfterLeaderToggle（开关成功后即时回填）', () => {
  const current = { sectionId: 'sec_a', sectionName: '研发', leaderBotId: null };
  const layout = {
    sections: [{ id: 'sec_a', name: '研发（新）' }],
    leaders: { sec_a: 'bot_a' },
  };

  it('开启后按返回的 layout 找到该 Bot 负责的分组并回填负责人', () => {
    expect(botGroupAfterLeaderToggle(current, 'bot_a', true, layout)).toEqual({
      sectionId: 'sec_a',
      sectionName: '研发（新）',
      leaderBotId: 'bot_a',
    });
  });

  it('关闭后保留分组并清掉负责人', () => {
    expect(
      botGroupAfterLeaderToggle({ ...current, leaderBotId: 'bot_a' }, 'bot_a', false, {
        sections: [],
        leaders: {},
      }),
    ).toEqual({ sectionId: 'sec_a', sectionName: '研发', leaderBotId: null });
  });

  it('当前未知分组时不凭空造值', () => {
    expect(botGroupAfterLeaderToggle(null, 'bot_a', true, layout)).toBeNull();
  });

  it('layout 缺 leaders / sections 时不抛错，保留当前分组', () => {
    expect(
      botGroupAfterLeaderToggle(
        current,
        'bot_a',
        true,
        {} as unknown as Pick<SidebarLayout, 'sections' | 'leaders'>,
      ),
    ).toEqual({ ...current, leaderBotId: 'bot_a' });
    expect(botGroupAfterLeaderToggle(current, 'bot_a', true, undefined)).toEqual({
      ...current,
      leaderBotId: 'bot_a',
    });
  });
});

describe('isUnknownRpcMethodError（旧 core 缺 RPC 方法的识别）', () => {
  it('匹配 sidebar.botGroup 的 birpc function not found 错误（Error / AppError / 结构化克隆对象 / 字符串）', () => {
    const message = '[birpc] function "sidebar.botGroup" not found';
    expect(isUnknownRpcMethodError(new Error(message))).toBe(true);
    expect(isUnknownRpcMethodError(Object.assign(new Error(message), { code: 'INTERNAL' }))).toBe(
      true,
    );
    expect(isUnknownRpcMethodError({ message })).toBe(true);
    expect(isUnknownRpcMethodError(message)).toBe(true);
    // 允许单引号与前置前缀（不同封装 / 序列化实现）。
    expect(
      isUnknownRpcMethodError(new Error("INTERNAL: [birpc] function 'sidebar.botGroup' not found")),
    ).toBe(true);
  });

  it('不误判其它错误、也不把别的方法名当成旧 core 缺 sidebar.botGroup', () => {
    expect(
      isUnknownRpcMethodError(new Error('[birpc] timeout on calling "sidebar.botGroup"')),
    ).toBe(false);
    expect(isUnknownRpcMethodError(new Error('Invalid input for sidebar.botGroup'))).toBe(false);
    expect(isUnknownRpcMethodError(Object.assign(new Error('boom'), { code: 'INTERNAL' }))).toBe(
      false,
    );
    expect(isUnknownRpcMethodError(new Error('sidebar.botGroup not found'))).toBe(false);
    expect(isUnknownRpcMethodError(new Error('[birpc] function "sidebar.other" not found'))).toBe(
      false,
    );
    expect(
      isUnknownRpcMethodError(new Error('[birpc] function "sidebar.botGroupExtra" not found')),
    ).toBe(false);
    expect(isUnknownRpcMethodError(null)).toBe(false);
    expect(isUnknownRpcMethodError(undefined)).toBe(false);
    expect(isUnknownRpcMethodError({ code: 'INTERNAL' })).toBe(false);
  });
});

describe('shouldRefetchBotGroupAfterFailure（失败后是否需显式重试）', () => {
  it('layout 引用变化时由 effect 自动重拉，不再手动重试；引用未变才重试', () => {
    const before = { sections: [] };
    expect(shouldRefetchBotGroupAfterFailure(before, before)).toBe(true);
    expect(shouldRefetchBotGroupAfterFailure(before, { sections: [] })).toBe(false);
    expect(shouldRefetchBotGroupAfterFailure(null, { sections: [] })).toBe(false);
    expect(shouldRefetchBotGroupAfterFailure(null, null)).toBe(true);
  });
});

describe('shouldRetryBotGroupAfterFailure（切换 Bot 后不替新 Bot 重试）', () => {
  it('仍停在发起请求的 Bot 且 layout 未替换才重试', () => {
    const layout = { sections: [] };
    expect(
      shouldRetryBotGroupAfterFailure({
        currentBotId: 'bot_a',
        activeBotId: 'bot_a',
        layoutBefore: layout,
        layoutAfter: layout,
      }),
    ).toBe(true);
    expect(
      shouldRetryBotGroupAfterFailure({
        currentBotId: 'bot_a',
        activeBotId: 'bot_b',
        layoutBefore: layout,
        layoutAfter: layout,
      }),
    ).toBe(false);
    expect(
      shouldRetryBotGroupAfterFailure({
        currentBotId: 'bot_a',
        activeBotId: null,
        layoutBefore: layout,
        layoutAfter: layout,
      }),
    ).toBe(false);
    expect(
      shouldRetryBotGroupAfterFailure({
        currentBotId: 'bot_a',
        activeBotId: 'bot_a',
        layoutBefore: layout,
        layoutAfter: { sections: [] },
      }),
    ).toBe(false);
  });
});

describe('shouldShowGroupLeaderRetry（重试按钮可见性）', () => {
  it('失败且不是旧 core、且有重试回调才显示', () => {
    expect(
      shouldShowGroupLeaderRetry({
        groupFailed: true,
        groupStaleCore: false,
        hasRetryHandler: true,
      }),
    ).toBe(true);
    expect(
      shouldShowGroupLeaderRetry({
        groupFailed: true,
        groupStaleCore: true,
        hasRetryHandler: true,
      }),
    ).toBe(false);
    expect(
      shouldShowGroupLeaderRetry({
        groupFailed: false,
        groupStaleCore: false,
        hasRetryHandler: true,
      }),
    ).toBe(false);
    expect(
      shouldShowGroupLeaderRetry({
        groupFailed: true,
        groupStaleCore: false,
        hasRetryHandler: false,
      }),
    ).toBe(false);
  });
});

describe('groupLeaderToggleToast（成功提示文案）', () => {
  it('替换旧负责人时带上旧负责人名字', () => {
    expect(
      groupLeaderToggleToast({
        enabled: true,
        botName: '知远',
        replacedBotId: 'bot_old',
        lookupBotName: (id) => (id === 'bot_old' ? '先知' : undefined),
      }),
    ).toEqual({
      key: 'rightPanel.groupLeader.toastReplaced',
      params: { name: '知远', replaced: '先知' },
    });
  });

  it('通讯录查不到名字时回退到 id；开启 / 取消分别对应文案', () => {
    expect(
      groupLeaderToggleToast({
        enabled: true,
        botName: '知远',
        replacedBotId: 'bot_old',
        lookupBotName: () => undefined,
      }),
    ).toEqual({
      key: 'rightPanel.groupLeader.toastReplaced',
      params: { name: '知远', replaced: 'bot_old' },
    });
    expect(
      groupLeaderToggleToast({ enabled: true, botName: '知远', lookupBotName: () => undefined }),
    ).toEqual({
      key: 'rightPanel.groupLeader.toastOn',
      params: { name: '知远' },
    });
    expect(
      groupLeaderToggleToast({ enabled: false, botName: '知远', lookupBotName: () => undefined }),
    ).toEqual({
      key: 'rightPanel.groupLeader.toastOff',
      params: { name: '知远' },
    });
  });
});
