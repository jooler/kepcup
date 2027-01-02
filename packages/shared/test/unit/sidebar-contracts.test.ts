import { describe, expect, it } from 'vitest';
import {
  SIDEBAR_HIDDEN_ENTRIES_MAX,
  SIDEBAR_SECTION_NAME_MAX_CHARS,
  SIDEBAR_UNASSIGNED_ID,
  sidebarLayoutSchema,
} from '../../src/domain/sidebar.js';
import { APP_METHODS, rpcMethodSchemas } from '../../src/rpc/methods.js';

/**
 * 左栏分组契约（design/12「对话分组」）：`sidebar.get` / 每次写入都返回同一份
 * 投影；名称上限与「未指定」常量在这里收口。
 */

const layout = {
  sections: [{ id: 'ssc_work', name: '工作' }],
  order: ['ssc_work', SIDEBAR_UNASSIGNED_ID],
  assignments: { conv_1: 'ssc_work' },
  collapsed: { ssc_work: true },
  hiddenEntries: { ssc_work: ['conv_1'] },
  pinned: { conv_1: true },
  leaders: { ssc_work: 'bot_leader' },
  connectItems: [],
};

describe('sidebarLayoutSchema', () => {
  it('接受完整投影', () => {
    expect(sidebarLayoutSchema.parse(layout)).toEqual(layout);
  });

  it('leaders 缺省补空对象（旧调用方兼容），输出恒带', () => {
    const { leaders: _leaders, ...withoutLeaders } = layout;
    expect(sidebarLayoutSchema.parse(withoutLeaders).leaders).toEqual({});
  });

  it('hiddenEntries 缺省补空对象（旧载荷兼容），非字符串 / 空串条目拒绝', () => {
    const { hiddenEntries: _hiddenEntries, ...withoutHidden } = layout;
    expect(sidebarLayoutSchema.parse(withoutHidden).hiddenEntries).toEqual({});
    expect(
      sidebarLayoutSchema.safeParse({ ...layout, hiddenEntries: { ssc_work: [''] } }).success,
    ).toBe(false);
    expect(
      sidebarLayoutSchema.safeParse({ ...layout, hiddenEntries: { ssc_work: [1] } }).success,
    ).toBe(false);
  });

  it('connectItems 缺省补空数组（旧载荷兼容），并校验条目字段', () => {
    const { connectItems: _connectItems, ...withoutConnectItems } = layout;
    expect(sidebarLayoutSchema.parse(withoutConnectItems).connectItems).toEqual([]);
    expect(
      sidebarLayoutSchema.parse({
        ...layout,
        connectItems: [
          {
            conversationId: 'c_im_1',
            sectionId: 'ssc_work',
            itemKind: 'human',
            title: '张三',
            lastPreview: '你好',
            unreadCount: 2,
            lastActiveAt: 123,
          },
        ],
      }).connectItems,
    ).toHaveLength(1);
    expect(
      sidebarLayoutSchema.safeParse({
        ...layout,
        connectItems: [
          {
            conversationId: 'c_im_1',
            sectionId: 'ssc_work',
            itemKind: 'alien',
            title: null,
            lastPreview: null,
            unreadCount: 0,
            lastActiveAt: null,
          },
        ],
      }).success,
    ).toBe(false);
  });

  it('拒绝空名、超长名与空键', () => {
    expect(
      sidebarLayoutSchema.safeParse({
        ...layout,
        sections: [{ id: 'ssc_work', name: '' }],
      }).success,
    ).toBe(false);
    expect(
      sidebarLayoutSchema.safeParse({
        ...layout,
        sections: [{ id: 'ssc_work', name: 'x'.repeat(SIDEBAR_SECTION_NAME_MAX_CHARS + 1) }],
      }).success,
    ).toBe(false);
  });
});

describe('sidebar RPC inputs', () => {
  it('建组名称去空白并可带 conversationId', () => {
    expect(
      rpcMethodSchemas['sidebar.sections.create'].input.parse({
        name: '  工作  ',
        conversationId: 'conv_1',
      }),
    ).toEqual({ name: '工作', conversationId: 'conv_1' });
  });

  it('归属允许 null（移回未指定）；置顶是显式布尔', () => {
    expect(
      rpcMethodSchemas['sidebar.assign'].input.parse({
        conversationId: 'conv_1',
        sectionId: null,
      }),
    ).toEqual({ conversationId: 'conv_1', sectionId: null });
    expect(
      rpcMethodSchemas['sidebar.pin'].input.safeParse({ conversationId: 'conv_1' }).success,
    ).toBe(false);
  });

  it('导入只接受完整投影；输出带 imported 标志', () => {
    expect(rpcMethodSchemas['sidebar.import'].input.parse({ layout })).toEqual({ layout });
    expect(rpcMethodSchemas['sidebar.import'].output.parse({ layout, imported: true })).toEqual({
      layout,
      imported: true,
    });
  });

  it('负责人 RPC：setBotLeader 入参 / 出参，botGroup 出参', () => {
    expect(
      rpcMethodSchemas['sidebar.setBotLeader'].input.parse({ botId: 'bot_1', enabled: true }),
    ).toEqual({ botId: 'bot_1', enabled: true });
    expect(
      rpcMethodSchemas['sidebar.setBotLeader'].input.safeParse({ botId: 'bot_1' }).success,
    ).toBe(false);
    expect(
      rpcMethodSchemas['sidebar.setBotLeader'].output.parse({
        layout,
        replacedBotId: 'bot_old',
      }),
    ).toEqual({ layout, replacedBotId: 'bot_old' });
    expect(rpcMethodSchemas['sidebar.botGroup'].input.parse({ botId: 'bot_1' })).toEqual({
      botId: 'bot_1',
    });
    expect(
      rpcMethodSchemas['sidebar.botGroup'].output.parse({
        sectionId: 'ssc_work',
        sectionName: '工作',
        leaderBotId: null,
      }),
    ).toEqual({ sectionId: 'ssc_work', sectionName: '工作', leaderBotId: null });
  });

  it('折叠 RPC：hidden 可选（缺省 = 空），过长列表拒绝', () => {
    expect(
      rpcMethodSchemas['sidebar.sections.collapse'].input.parse({
        id: 'ssc_work',
        collapsed: true,
      }),
    ).toEqual({ id: 'ssc_work', collapsed: true });
    expect(
      rpcMethodSchemas['sidebar.sections.collapse'].input.parse({
        id: 'ssc_work',
        collapsed: true,
        hidden: ['conv_1'],
      }),
    ).toEqual({ id: 'ssc_work', collapsed: true, hidden: ['conv_1'] });
    expect(
      rpcMethodSchemas['sidebar.sections.collapse'].input.safeParse({
        id: 'ssc_work',
        collapsed: true,
        hidden: Array.from({ length: SIDEBAR_HIDDEN_ENTRIES_MAX + 1 }, (_, i) => `c${i}`),
      }).success,
    ).toBe(false);
  });

  it('旧的 bots.setGroupLeader / bots.kind.set 方法已移除；sidebar 本机方法不进 APP_METHODS', () => {
    expect('bots.setGroupLeader' in rpcMethodSchemas).toBe(false);
    expect('bots.kind.set' in rpcMethodSchemas).toBe(false);
    expect(APP_METHODS).not.toContain('bots.setGroupLeader');
    expect(APP_METHODS).not.toContain('bots.kind.set');
    expect(rpcMethodSchemas['sidebar.setBotLeader']).toBeDefined();
    expect(rpcMethodSchemas['sidebar.botGroup']).toBeDefined();
    expect(APP_METHODS).not.toContain('sidebar.setBotLeader');
    expect(APP_METHODS).not.toContain('sidebar.botGroup');
  });

  it('Connect 侧栏映射 RPC：sync 入参校验与 assign 允许 null（移回未指定）', () => {
    expect(
      rpcMethodSchemas['sidebar.connect.sync'].input.parse({
        items: [
          {
            conversationId: 'c_im_1',
            itemKind: 'official',
            title: '官方',
            lastPreview: '最新消息',
            unreadCount: 1,
            lastActiveAt: 100,
          },
        ],
      }),
    ).toEqual({
      items: [
        {
          conversationId: 'c_im_1',
          itemKind: 'official',
          title: '官方',
          lastPreview: '最新消息',
          unreadCount: 1,
          lastActiveAt: 100,
        },
      ],
    });
    expect(
      rpcMethodSchemas['sidebar.connect.sync'].input.safeParse({
        items: [{ conversationId: 'c_im_1', itemKind: 'unknown' }],
      }).success,
    ).toBe(false);
    expect(
      rpcMethodSchemas['sidebar.connect.assign'].input.parse({
        conversationId: 'c_im_1',
        sectionId: null,
      }),
    ).toEqual({ conversationId: 'c_im_1', sectionId: null });
    // assign 与 sync 的 conversationId 同口径限长 128（超长直接拒绝，不静默重试）
    expect(
      rpcMethodSchemas['sidebar.connect.assign'].input.safeParse({
        conversationId: 'c'.repeat(129),
        sectionId: null,
      }).success,
    ).toBe(false);
    expect(
      rpcMethodSchemas['sidebar.connect.sync'].input.safeParse({
        items: [{ conversationId: 'c_im_1', itemKind: 'human', title: 't'.repeat(501) }],
      }).success,
    ).toBe(false);
    expect(APP_METHODS).not.toContain('sidebar.connect.sync');
    expect(APP_METHODS).not.toContain('sidebar.connect.assign');
  });
});
