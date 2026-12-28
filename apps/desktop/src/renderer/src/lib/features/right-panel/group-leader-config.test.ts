import { describe, expect, it } from 'vitest';
import { groupLeaderRowState, type GroupLeaderRowInput } from './group-leader-config';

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
