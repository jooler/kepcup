import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');

const memberAvatar = read('../team/MemberAvatar.svelte');
const userSearch = read('./ConnectUserSearch.svelte');
const groupPanel = read('./ConnectGroupPanel.svelte');
const friendsSection = read('../contacts/ConnectFriendsSection.svelte');
const contactsSection = read('../contacts/ContactsSection.svelte');
const contactEditView = read('../contacts/ContactEditView.svelte');
const avatarEditButton = read('../../avatars/AvatarEditButton.svelte');
const messageItem = read('./ConnectMessageItem.svelte');
const chatWindow = read('./ConnectChatWindow.svelte');
const searchDialog = read('../search/GlobalSearchDialog.svelte');

/**
 * 真人好友默认（无头像）占位：圆形反色背景 `bg-foreground text-background`
 * ——亮色主题深底浅字、暗色主题浅底深字，随明暗风格自动反色，避免 `bg-muted`
 * 占位融进背景不显眼。Bot / 项目 / 当前用户专用头像组件（BotAvatar / UserAvatar 等）不动。
 */
describe('真人默认头像占位：圆形反色背景（随明暗自动反色）', () => {
  it('MemberAvatar 首字母占位统一反色（Connect 消息 / 药丸 / 联系人面板 / 通讯录成员卡共用）', () => {
    const fallback = memberAvatar.slice(
      memberAvatar.indexOf('{:else}'),
      memberAvatar.indexOf('{/if}', memberAvatar.indexOf('{:else}')),
    );
    expect(fallback).toContain('rounded-full');
    expect(fallback).toContain('bg-foreground text-background');
    expect(fallback).not.toContain('bg-muted');
    // 真人消息双方头像、顶栏药丸头像都走 MemberAvatar，自动继承反色占位。
    expect(messageItem).toContain('<MemberAvatar');
    expect(chatWindow).toContain('<MemberAvatar');
  });

  it('Connect 用户搜索 / 群成员占位头像反色，非头像的 bg-muted 徽标不受影响', () => {
    // 用户搜索（加好友 / 建群拉人）：首字母圆形占位。
    const searchAvatar = userSearch.slice(
      userSearch.indexOf('{userInitial(user)}') - 260,
      userSearch.indexOf('{userInitial(user)}'),
    );
    expect(searchAvatar).toContain('rounded-full');
    expect(searchAvatar).toContain('bg-foreground');
    expect(searchAvatar).toContain('text-background');
    expect(searchAvatar).not.toContain('bg-muted');

    // 群成员列表：首字母圆形占位反色；角色徽标（bg-muted）保持不动。
    const memberAvatarBlock = groupPanel.slice(
      groupPanel.indexOf('{contactInitial(memberName(member))}') - 260,
      groupPanel.indexOf('{contactInitial(memberName(member))}'),
    );
    expect(memberAvatarBlock).toContain('rounded-full');
    expect(memberAvatarBlock).toContain('bg-foreground');
    expect(memberAvatarBlock).toContain('text-background');
    expect(memberAvatarBlock).not.toContain('bg-muted');
    expect(groupPanel).toContain("'bg-muted text-muted-foreground'");
  });

  it('通讯录好友请求 / 搜索注册用户占位头像反色', () => {
    // 三处：收到的好友请求、发出的好友请求、搜索注册用户结果行。
    const placeholders = friendsSection.match(/rounded-full bg-foreground[^"']*text-background/gu);
    expect(placeholders?.length).toBe(3);
    expect(friendsSection).not.toMatch(
      /rounded-full bg-muted text-xs font-medium text-muted-foreground/,
    );
  });

  it('通讯录真人联系人卡片占位头像反色', () => {
    // 联系人卡片占位在同条目的 else 分支（图片分支之后），首字母圆形反色。
    const cardStart = contactsSection.indexOf('data-testid={`contact-card-${contact.userId}`}');
    const card = contactsSection.slice(
      cardStart,
      contactsSection.indexOf('data-testid={`contact-card-name`}'),
    );
    expect(card).toContain('rounded-full bg-foreground text-sm font-medium text-background');
    expect(card).not.toContain('rounded-full bg-muted text-sm font-medium text-muted-foreground');
  });

  it('全局搜索真人成员结果占位头像反色（群组等非真人占位不受影响）', () => {
    const start = searchDialog.indexOf("{:else if row.kind === 'connect-member'}");
    const end = searchDialog.indexOf("{:else if row.kind === 'connect-group'}", start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const memberBlock = searchDialog.slice(start, end);
    expect(memberBlock).toContain('rounded-full bg-foreground');
    expect(memberBlock).toContain('text-background');
    expect(memberBlock).toContain('{contactInitial(row.member.displayName)}');
    expect(memberBlock).not.toContain('bg-muted text-muted-foreground');
  });

  it('消息发送者名 / 头像首字母与左栏真人占位取备注名优先显示名', () => {
    // 消息条目：发送者名走 contactDisplayNameForUser，头像 name 用同一 senderName / avatarName。
    expect(messageItem).toContain('contactDisplayNameForUser(');
    expect(messageItem).toContain('name={avatarName}');
    expect(messageItem).toContain('{senderName}');
    // 群成员面板首字母占位取 memberName（备注名优先）。
    expect(groupPanel).toContain('{contactInitial(memberName(member))}');
    // 左栏 1:1 真人好友无头像：备注名优先的 view.title 首字符占位（title 已在
    // buildConnectSidebarViews 用 conversationTitle(… contacts) 解析备注名）。
    const sidebarSource = read('../sidebar/AppSidebar.svelte');
    const snippet = sidebarSource.slice(
      sidebarSource.indexOf('{#snippet connectAvatar'),
      sidebarSource.indexOf('{#snippet connectRow'),
    );
    expect(snippet).toContain("view.conversationType === 'direct'");
    expect(snippet).toContain('{contactInitial(view.title)}');
  });

  it('联系人编辑页：自己条目头像占位与备注头像编辑组件占位都反色', () => {
    const selfAvatar = contactEditView.slice(
      contactEditView.indexOf('data-testid="contact-edit-avatar"') - 320,
      contactEditView.indexOf('data-testid="contact-edit-avatar"') + 40,
    );
    expect(selfAvatar).toContain('rounded-full');
    expect(selfAvatar).toContain('bg-foreground');
    expect(selfAvatar).toContain('text-background');
    expect(selfAvatar).not.toContain('bg-muted');
    // 非自己条目的备注头像走公用 AvatarEditButton：无 src 的首字母占位同样反色。
    expect(avatarEditButton).toContain('bg-foreground text-background');
    expect(avatarEditButton).not.toContain('bg-muted');
  });
});
