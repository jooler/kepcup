import { describe, expect, it } from 'vitest';
import type { ImUserSummary } from '@kepcup/chat-store';
import { NewConversationForm } from './connect-im-new-form.svelte';

function user(userId: string, displayName = `用户-${userId}`): ImUserSummary {
  return { userId, displayName, avatarUrl: null };
}

describe('NewConversationForm', () => {
  it('模式切换与再次点击关闭会重置字段；提交校验随模式变化', () => {
    const form = new NewConversationForm();
    expect(form.mode).toBeNull();
    expect(form.canSubmit).toBe(false);

    form.open('direct');
    expect(form.mode).toBe('direct');
    expect(form.canSubmit).toBe(false);
    form.setDirectUserId('  u-1  ');
    expect(form.directTargetId).toBe('u-1');
    expect(form.canSubmit).toBe(true);

    form.open('group');
    expect(form.mode).toBe('group');
    expect(form.directUserId).toBe('');
    expect(form.canSubmit).toBe(false);
    form.groupTitle = ' 测试群 ';
    expect(form.canSubmit).toBe(true);

    form.open('group');
    expect(form.mode).toBeNull();
    expect(form.groupTitle).toBe('');

    form.open('direct');
    form.creating = true;
    form.setDirectUserId('u-2');
    expect(form.canSubmit).toBe(false);
    form.creating = false;
    expect(form.canSubmit).toBe(true);

    form.close();
    expect(form.mode).toBeNull();
    expect(form.directUserId).toBe('');
  });

  it('单聊搜索选人与手动 UUID 互斥：输入手动 UUID / 展开手动输入会清空已选用户，选人清空手动输入', () => {
    const form = new NewConversationForm();
    form.open('direct');

    form.pickDirectUser(user('u-1'));
    expect(form.directTargetId).toBe('u-1');

    form.toggleDirectManual();
    expect(form.directManualOpen).toBe(true);
    expect(form.directUser).toBeNull();
    expect(form.directTargetId).toBe('');

    form.pickDirectUser(user('u-2'));
    expect(form.directUserId).toBe('');
    expect(form.directTargetId).toBe('u-2');

    form.setDirectUserId(' u-3 ');
    expect(form.directUser).toBeNull();
    expect(form.directTargetId).toBe('u-3');

    form.clearDirectUser();
    expect(form.directUser).toBeNull();
    expect(form.directTargetId).toBe('u-3');
  });

  it('群聊多选与手动 UUID 合并去重，移除已选不影响手动输入', () => {
    const form = new NewConversationForm();
    form.open('group');
    form.toggleGroupUser(user('u-1'));
    form.toggleGroupUser(user('u-2'));
    expect(form.groupMemberIds).toEqual(['u-1', 'u-2']);

    form.groupMembers = 'u-2, u-3\nu-1';
    expect(form.groupMemberIds).toEqual(['u-1', 'u-2', 'u-3']);

    form.removeGroupUser('u-1');
    expect(form.groupSelected.map((item) => item.userId)).toEqual(['u-2']);
    // 移除已选不影响手动输入里的 uuid。
    expect(form.groupMemberIds).toEqual(['u-2', 'u-3', 'u-1']);

    form.toggleGroupManual();
    expect(form.groupManualOpen).toBe(true);
  });
});
