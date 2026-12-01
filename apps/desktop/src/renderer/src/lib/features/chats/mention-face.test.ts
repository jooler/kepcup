import { describe, expect, it } from 'vitest';
import type { Bot } from '@kepcup/shared';
import { fileMentionToken, folderMentionToken } from '@kepcup/shared';
import { resolveAccentColor } from '../../avatars/presets';
import {
  buildLocalPathMentionTargets,
  buildMentionTargets,
  type MentionTarget,
} from './composer-text';
import { resolveMentionFace } from './mention-face';
import { MENTION_HREF_PREFIX, parseMentionHref } from './user-markdown';

function bot(id: string, name: string, extra: Partial<Bot> = {}): Bot {
  return {
    id,
    name,
    avatar: null,
    bio: `${name}的简介`,
    profile: {} as Bot['profile'],
    status: 'active',
    systemRole: null,
    createdAt: 0,
    updatedAt: 0,
    ...extra,
  } as Bot;
}

const bots: Bot[] = [
  bot('bot_jia', '阿甲', { avatar: 'preset:blob:red', accentColor: 'blue' }),
  bot('bot_bing', '阿丙', { avatar: 'upload:a.png' }),
  bot('bot_plain', '阿丁'),
];

const targets: MentionTarget[] = [
  ...buildMentionTargets({
    memberBots: bots,
    allBots: bots,
    projects: [{ id: 'conv_g1', title: '项目讨论组' }],
    members: [{ id: 'mem_1', displayName: '小组长', avatar: null }],
  }),
  ...buildLocalPathMentionTargets([
    fileMentionToken('/Users/me/我的 报告(终版).md'),
    folderMentionToken('/Users/me/素材'),
  ]),
];

function href(kind: string, value: string): string {
  return `${MENTION_HREF_PREFIX}${kind}:${encodeURIComponent(value)}`;
}

describe('resolveMentionFace', () => {
  it('Bot 提及解析出头像与强调色', () => {
    expect(resolveMentionFace(parseMentionHref(href('bot', 'bot_jia')), targets)).toEqual({
      kind: 'bot',
      token: 'bot_jia',
      name: '阿甲',
      avatar: 'preset:blob:red',
      accentColor: 'blue',
      path: null,
    });
  });

  it('目标没有头像 / 强调色时字段为 null（渲染层回退默认黑白与占位头像）', () => {
    const face = resolveMentionFace(parseMentionHref(href('bot', 'bot_plain')), targets);
    expect(face).toEqual({
      kind: 'bot',
      token: 'bot_plain',
      name: '阿丁',
      avatar: null,
      accentColor: null,
      path: null,
    });
    // 名称颜色回退链：无 accent、无预置头像 → 默认「黑白」。
    expect(resolveAccentColor(face?.accentColor, face?.avatar).id).toBe('mono');
  });

  it('强调色缺失时回退到预置头像内嵌色', () => {
    const presetTargets = buildMentionTargets({
      memberBots: [bot('bot_bing', '阿丙', { avatar: 'preset:orb:green' })],
      allBots: [],
      projects: [],
    });
    const face = resolveMentionFace(parseMentionHref(href('bot', 'bot_bing')), presetTargets);
    expect(face?.accentColor).toBeNull();
    expect(resolveAccentColor(face?.accentColor, face?.avatar).id).toBe('green');
  });

  it('解析不到目标 Bot 时返回 null（回退原胶囊样式）', () => {
    expect(resolveMentionFace(parseMentionHref(href('bot', 'bot_deleted')), targets)).toBeNull();
    expect(resolveMentionFace(null, targets)).toBeNull();
    expect(resolveMentionFace(parseMentionHref('https://example.com'), targets)).toBeNull();
  });

  it('项目组与团队成员按注册表解析（成员 token 是 principal:<id>）', () => {
    expect(resolveMentionFace(parseMentionHref(href('project', 'conv_g1')), targets)).toEqual({
      kind: 'project',
      token: 'project:conv_g1',
      name: '项目讨论组',
      avatar: null,
      accentColor: null,
      path: null,
    });
    // 正文里的成员提及链接按 bot 种类落地，value 是整串 token。
    expect(resolveMentionFace(parseMentionHref(href('bot', 'principal:mem_1')), targets)).toEqual({
      kind: 'member',
      token: 'principal:mem_1',
      name: '小组长',
      avatar: null,
      accentColor: null,
      path: null,
    });
  });

  it('本地文件 / 文件夹：名称取 basename，path 给完整路径', () => {
    expect(
      resolveMentionFace(parseMentionHref(href('file', '/Users/me/我的 报告(终版).md')), targets),
    ).toEqual({
      kind: 'file',
      token: fileMentionToken('/Users/me/我的 报告(终版).md'),
      name: '我的 报告(终版).md',
      avatar: null,
      accentColor: null,
      path: '/Users/me/我的 报告(终版).md',
    });
    expect(resolveMentionFace(parseMentionHref(href('folder', '/Users/me/素材')), targets)).toEqual(
      {
        kind: 'folder',
        token: folderMentionToken('/Users/me/素材'),
        name: '素材',
        avatar: null,
        accentColor: null,
        path: '/Users/me/素材',
      },
    );
  });

  it('本地路径不在注册表里（历史消息没带 token）时回退 null', () => {
    expect(
      resolveMentionFace(parseMentionHref(href('file', '/tmp/未登记.md')), targets),
    ).toBeNull();
  });
});
