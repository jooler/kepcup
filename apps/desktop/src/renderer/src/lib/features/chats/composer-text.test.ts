import { describe, expect, it } from 'vitest';
import type { Bot } from '@kepcup/shared';
import { fileMentionToken, folderMentionToken, projectMentionToken } from '@kepcup/shared';
import {
  buildComposerMentionInput,
  buildLocalPathMentionTargets,
  buildMentionTargets,
  localPathName,
  resolveMentionTokens,
  segmentComposerText,
} from './composer-text';

function bot(id: string, name: string, systemRole: Bot['systemRole'] = null): Bot {
  return {
    id,
    name,
    avatar: null,
    bio: `${name}的简介`,
    profile: {} as Bot['profile'],
    status: 'active',
    systemRole,
    createdAt: 0,
    updatedAt: 0,
  } as Bot;
}

const targets = buildMentionTargets({
  memberBots: [bot('bot_jia', '阿甲')],
  allBots: [bot('bot_jia', '阿甲'), bot('bot_bing', '阿丙'), bot('bot_long', '很长很长的名字')],
  projects: [
    { id: 'conv_g1', title: '项目讨论组' },
    { id: 'conv_self', title: '当前项目组' },
  ],
  currentConversationId: 'conv_self',
});

describe('buildMentionTargets', () => {
  it('成员优先、去重、排除当前会话', () => {
    expect(targets.map((t) => t.token)).toEqual([
      'bot_jia',
      'bot_bing',
      'bot_long',
      projectMentionToken('conv_g1'),
    ]);
    expect(targets.map((t) => t.kind)).toEqual(['bot', 'bot', 'bot', 'project']);
  });

  it('同名先到先得（成员优先于同名外部 Bot）', () => {
    const merged = buildMentionTargets({
      memberBots: [bot('m1', '同名')],
      allBots: [bot('a1', '同名')],
      projects: [{ id: 'g1', title: '同名' }],
    });
    expect(merged).toEqual([
      { token: 'm1', name: '同名', kind: 'bot', bio: '同名的简介', butler: false },
    ]);
  });

  it('Bot 候选带头像值（无头像不产生空字段）', () => {
    const withAvatar = buildMentionTargets({
      memberBots: [{ ...bot('m1', '带头像'), avatar: 'preset:orb:red' }],
      allBots: [bot('a1', '无头像')],
      projects: [],
    });
    expect(withAvatar[0]).toMatchObject({ token: 'm1', avatar: 'preset:orb:red' });
    expect('avatar' in withAvatar[1]!).toBe(false);
  });

  it('butler Bot 带 butler 标记（弹层加分区线用）', () => {
    const withButler = buildMentionTargets({
      memberBots: [bot('bot_butler', '管家', 'butler'), bot('bot_jia', '阿甲')],
      allBots: [],
      projects: [],
    });
    expect(withButler.map((t) => t.butler)).toEqual([true, false]);
  });

  it('excludeBotIds 排除指定 Bot（单聊里排除当前对话的 Bot 自己）', () => {
    const filtered = buildMentionTargets({
      memberBots: [],
      allBots: [bot('bot_self', '管家'), bot('bot_other', '阿丙')],
      projects: [],
      excludeBotIds: ['bot_self'],
    });
    expect(filtered.map((t) => t.token)).toEqual(['bot_other']);
  });

  // --- T5：团队在册成员候选（令牌 principal:<id>，@ 人 = 通知）-----------------

  it('团队在册成员进候选：token 用 principal: 前缀、kind 为 member', () => {
    const withMembers = buildMentionTargets({
      memberBots: [],
      allBots: [],
      projects: [{ id: 'g1', title: '项目组' }],
      members: [
        { id: 'mbr_1', displayName: '阿甲' },
        { id: 'mbr_2', displayName: '阿乙' },
      ],
    });
    expect(withMembers.map((t) => [t.token, t.kind, t.name])).toEqual([
      [projectMentionToken('g1'), 'project', '项目组'],
      ['principal:mbr_1', 'member', '阿甲'],
      ['principal:mbr_2', 'member', '阿乙'],
    ]);
  });

  it('非团队上下文 members 缺省 / 空数组：候选与现状一致', () => {
    const baseline = buildMentionTargets({
      memberBots: [],
      allBots: [bot('bot_a', '阿甲')],
      projects: [],
    });
    const empty = buildMentionTargets({
      memberBots: [],
      allBots: [bot('bot_a', '阿甲')],
      projects: [],
      members: [],
    });
    expect(empty).toEqual(baseline);
  });

  it('成员与同名 Bot / 项目组同名先到先得（Bot 与项目组优先注册）', () => {
    const merged = buildMentionTargets({
      memberBots: [bot('bot_a', '阿甲')],
      allBots: [],
      projects: [],
      members: [{ id: 'mbr_1', displayName: '阿甲' }, { id: 'mbr_2', displayName: '阿乙' }],
    });
    expect(merged.map((t) => [t.token, t.kind])).toEqual([
      ['bot_a', 'bot'],
      ['principal:mbr_2', 'member'],
    ]);
  });

  it('@成员名 命中 member 候选（正则按名字匹配，token 带 principal: 前缀）', () => {
    const memberTargets = buildMentionTargets({
      memberBots: [],
      allBots: [],
      projects: [],
      members: [{ id: 'mbr_1', displayName: '阿甲' }],
    });
    const segments = segmentComposerText('请问 @阿甲 怎么看', memberTargets);
    expect(segments).toEqual([
      { kind: 'text', text: '请问 ' },
      { kind: 'mention', text: '@阿甲', target: memberTargets[0] },
      { kind: 'text', text: ' 怎么看' },
    ]);
    expect(resolveMentionTokens('@阿甲', memberTargets)).toEqual(['principal:mbr_1']);
  });
});

describe('segmentComposerText', () => {
  it('切出提及片段，其余为纯文本，拼接还原原文', () => {
    const text = '请问 @阿甲 和 @项目讨论组 怎么看？';
    const segments = segmentComposerText(text, targets);
    expect(segments).toEqual([
      { kind: 'text', text: '请问 ' },
      { kind: 'mention', text: '@阿甲', target: targets[0] },
      { kind: 'text', text: ' 和 ' },
      { kind: 'mention', text: '@项目讨论组', target: targets[3] },
      { kind: 'text', text: ' 怎么看？' },
    ]);
    expect(segments.map((s) => s.text).join('')).toBe(text);
  });

  it('名单内最长的名字优先命中', () => {
    const segments = segmentComposerText('@很长很长的名字', targets);
    expect(segments[0]?.kind).toBe('mention');
    expect((segments[0] as { target?: { token: string } }).target?.token).toBe('bot_long');
  });

  it('邮箱与无边界拼写不误判', () => {
    const segments = segmentComposerText('邮箱a@阿甲x 和 a@阿甲', targets);
    expect(segments).toEqual([{ kind: 'text', text: '邮箱a@阿甲x 和 a@阿甲' }]);
  });

  it('没有提及的文本整段是纯文本（列表标记交给 markdown 渲染）', () => {
    const text = '- 项目一\n普通-文本\n2. 第二项';
    expect(segmentComposerText(text, targets)).toEqual([{ kind: 'text', text }]);
  });

  it('空注册表时整段为纯文本', () => {
    const segments = segmentComposerText('@阿甲 - x', []);
    expect(segments).toEqual([{ kind: 'text', text: '@阿甲 - x' }]);
  });
});

describe('resolveMentionTokens', () => {
  it('手动输入的全名解析为 token', () => {
    const tokens = resolveMentionTokens('@阿甲 @项目讨论组 看看', targets);
    expect(tokens).toEqual(['bot_jia', projectMentionToken('conv_g1')]);
  });

  it('无命中返回空', () => {
    expect(resolveMentionTokens('普通文本', targets)).toEqual([]);
  });
});

describe('本地文件/文件夹提及', () => {
  it('localPathName 取 basename（兼容 / 与 \\）', () => {
    expect(localPathName('/Users/me/报告.md')).toBe('报告.md');
    expect(localPathName('C:\\Users\\me\\报告.md')).toBe('报告.md');
    expect(localPathName('/')).toBe('/');
  });

  it('从消息 mentions 还原 file/folder 目标，忽略 Bot/项目组 token', () => {
    expect(
      buildLocalPathMentionTargets([
        fileMentionToken('/Users/me/报告.md'),
        'bot_jia',
        folderMentionToken('/Users/me/素材'),
        projectMentionToken('conv_g1'),
        fileMentionToken('/Users/me/报告.md'),
      ]),
    ).toEqual([
      {
        token: fileMentionToken('/Users/me/报告.md'),
        name: '/Users/me/报告.md',
        kind: 'file',
        path: '/Users/me/报告.md',
      },
      {
        token: folderMentionToken('/Users/me/素材'),
        name: '/Users/me/素材',
        kind: 'folder',
        path: '/Users/me/素材',
      },
    ]);
  });

  it('正文里的 @绝对路径 字面命中（紧贴中文也能切开）', () => {
    const fileTarget = buildLocalPathMentionTargets([fileMentionToken('/tmp/a.md')])[0]!;
    const segments = segmentComposerText('看@/tmp/a.md 和 @阿甲', [...targets, fileTarget]);
    expect(segments).toEqual([
      { kind: 'text', text: '看' },
      { kind: 'mention', text: '@/tmp/a.md', target: fileTarget },
      { kind: 'text', text: ' 和 ' },
      { kind: 'mention', text: '@阿甲', target: targets[0] },
    ]);
  });
});

describe('buildComposerMentionInput', () => {
  const input = {
    memberBots: [bot('bot_jia', '阿甲'), bot('bot_yi', '阿乙')],
    allBots: [bot('bot_jia', '阿甲'), bot('bot_bing', '阿丙')],
    projects: [{ id: 'conv_g2', title: '另一个项目组' }],
    members: [{ id: 'mbr_1', displayName: '阿丁' }],
    currentConversationId: 'conv_self',
    excludeBotIds: ['bot_other'],
  };

  it('项目组：@ 候选只含本项目成员（其余 Bot / 项目组 / 团队成员都不进候选）', () => {
    const targets = buildMentionTargets(buildComposerMentionInput({ ...input, isProject: true }));
    expect(targets.map((t) => t.token)).toEqual(['bot_jia', 'bot_yi']);
    expect(targets.every((t) => t.kind === 'bot')).toBe(true);
  });

  it('项目组：成员名与外部 Bot / 项目组同名时不会被外部候选顶替', () => {
    const targets = buildMentionTargets(
      buildComposerMentionInput({
        ...input,
        isProject: true,
        allBots: [bot('bot_a', '阿丙')],
        projects: [{ id: 'conv_g3', title: '阿甲' }],
        members: [{ id: 'mbr_2', displayName: '阿乙' }],
      }),
    );
    expect(targets.map((t) => t.token)).toEqual(['bot_jia', 'bot_yi']);
  });

  it('项目组：发送解析只把成员识别成 mention（非成员名字是纯文本）', () => {
    const targets = buildMentionTargets(buildComposerMentionInput({ ...input, isProject: true }));
    expect(segmentComposerText('@阿丙 @阿丁 @另一个项目组', targets)).toEqual([
      { kind: 'text', text: '@阿丙 @阿丁 @另一个项目组' },
    ]);
    expect(segmentComposerText('@阿乙', targets)).toEqual([
      { kind: 'mention', text: '@阿乙', target: targets[1] },
    ]);
  });

  it('单聊：候选保持全量（成员 + 其余活跃 Bot + 项目组 + 团队成员）', () => {
    const targets = buildMentionTargets(buildComposerMentionInput({ ...input, isProject: false }));
    expect(targets.map((t) => t.token)).toEqual([
      'bot_jia',
      'bot_yi',
      'bot_bing',
      projectMentionToken('conv_g2'),
      'principal:mbr_1',
    ]);
  });

  it('单聊：排除项原样往下传（当前对话的 Bot 自己不作候选）', () => {
    const targets = buildMentionTargets(
      buildComposerMentionInput({
        isProject: false,
        memberBots: [],
        allBots: [bot('bot_self', '阿丙'), bot('bot_a', '阿甲')],
        projects: [],
        excludeBotIds: ['bot_self'],
      }),
    );
    expect(targets.map((t) => t.token)).toEqual(['bot_a']);
  });
});
