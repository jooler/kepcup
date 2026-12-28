import { afterEach, describe, expect, it } from 'vitest';
import { createTestStack, makeBot, openDirect, type TestStack } from '@kepcup/testkit';

/**
 * 跨实例委派 core 侧接线：平台方法 `teamDelegation.*`、平台事件
 * `platform.localBotsChanged`、以及入站委派行的权限档继承路由。
 */

const stacks: TestStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
});

async function start(options: Parameters<typeof createTestStack>[0] = {}): Promise<TestStack> {
  const stack = await createTestStack(options);
  stacks.push(stack);
  return stack;
}

function platform<T>(stack: TestStack, method: string, input?: unknown): Promise<T> {
  const spec = stack.core.services.platformMethods[method];
  if (spec === undefined) throw new Error(`missing platform method ${method}`);
  const parsedInput = spec.input.safeParse(input);
  if (!parsedInput.success) throw new Error(`invalid input for ${method}`);
  return spec.handle(parsedInput.data).then((result) => {
    const parsedOutput = spec.output.safeParse(result);
    if (!parsedOutput.success) throw new Error(`invalid output for ${method}`);
    return parsedOutput.data as T;
  });
}

describe('跨实例委派 core 平台方法与路由', () => {
  it('teamDelegation.localBots：上报 active 可发现 Bot（空壳 interviewing 排除，有有效 profile 的 interviewing 同样上报）；bot.updated/deleted 发 platform.localBotsChanged', async () => {
    const stack = await start();
    const { core } = stack;
    const a = await makeBot(core, '甲');
    const b = await makeBot(core, '乙');
    const aConv = await openDirect(core, a.id);
    const sparseInterview = await core.services.domain!.bots.create(
      { identity: { name: '访谈空壳', bio: '' } },
      { interview: true },
    );
    const validInterview = await core.services.domain!.bots.create(
      { identity: { name: '访谈中有画像', bio: '整理每日资讯' } },
      { interview: true },
    );
    const created = (await core.rpc.call('sidebar.sections.create', { name: '研发' })) as {
      sectionId: string;
    };
    await core.rpc.call('sidebar.assign', {
      conversationId: aConv.id,
      sectionId: created.sectionId,
    });
    const out = await platform<{
      bots: Array<{
        id: string;
        name: string;
        bio: string;
        expertise: string;
        responsibilities: string;
        butler: boolean;
        group?: string;
      }>;
    }>(stack, 'teamDelegation.localBots');
    expect(out.bots.map((bot) => bot.id).sort()).toEqual([a.id, b.id, validInterview.id].sort());
    expect(out.bots.find((bot) => bot.id === a.id)).toMatchObject({
      id: a.id,
      name: '甲',
      butler: false,
      group: '研发',
    });
    expect(out.bots.find((bot) => bot.id === b.id)).not.toHaveProperty('group');
    expect(out.bots.find((bot) => bot.id === validInterview.id)).toMatchObject({
      name: '访谈中有画像',
      bio: '整理每日资讯',
    });
    expect(out.bots.some((bot) => bot.id === sparseInterview.id)).toBe(false);

    const settle = (): Promise<void> => core.services.sidebarRosterSignatureSettled!();
    // 等基线 + 上述装配触发的名册签名重算全部落定，再开始计数。
    await settle();
    let changed = 0;
    const off = core.services.events.on('platform.localBotsChanged', () => {
      changed += 1;
    });
    // 只改名：名册签名（id / 分组归属 / 分组名）未变 → 不发事件。
    core.services.events.emit('bot.updated', { bot: { ...b, name: '乙二' } });
    await settle();
    expect(changed).toBe(0);
    // 真正删除 Bot：bots.delete 依次发 bot.deleted 与 sidebar.changed，但名册只在
    // 删除这一处变化 → 只发一次 platform.localBotsChanged。
    await core.rpc.call('bots.delete', { id: b.id });
    await settle();
    expect(changed).toBe(1);
    off();
  });

  it('左栏分组变化（Bot 单聊移动 / 移出 / 分组重命名 / 删除分组）发 platform.localBotsChanged；置顶 / 折叠 / 负责人 / 空分组 / 项目组 / 仅改名不发', async () => {
    const stack = await start();
    const { core } = stack;
    const a = await makeBot(core, '甲');
    const conv = await openDirect(core, a.id);
    const created = (await core.rpc.call('sidebar.sections.create', { name: '研发' })) as {
      sectionId: string;
    };
    // 名册签名重算是串行的异步链：等装配阶段（启动基线 + 建分组）全部落定再计数。
    const settle = (): Promise<void> => core.services.sidebarRosterSignatureSettled!();
    await settle();
    let changed = 0;
    const off = core.services.events.on('platform.localBotsChanged', () => {
      changed += 1;
    });
    await core.rpc.call('sidebar.assign', {
      conversationId: conv.id,
      sectionId: created.sectionId,
    });
    await settle();
    expect(changed).toBe(1);
    await core.rpc.call('sidebar.sections.rename', { id: created.sectionId, name: '研发二' });
    await settle();
    expect(changed).toBe(2);
    // 与名册 `group` 无关的布局变化不发（主进程侧另有防抖 + 快照指纹去重）：
    // 置顶 / 折叠 / 负责人、新建并重命名不含 Bot 单聊的空分组、项目组会话的归属。
    await core.rpc.call('sidebar.pin', { conversationId: conv.id, pinned: true });
    await core.rpc.call('sidebar.sections.collapse', { id: created.sectionId, collapsed: true });
    await core.rpc.call('sidebar.setBotLeader', { botId: a.id, enabled: true });
    const empty = (await core.rpc.call('sidebar.sections.create', { name: '空分组' })) as {
      sectionId: string;
    };
    await core.rpc.call('sidebar.sections.rename', { id: empty.sectionId, name: '空分组二' });
    const project = (
      (await core.rpc.call('projects.create', {
        title: '项目组',
        leadBotId: a.id,
        memberBotIds: [a.id],
        principalIds: ['mbr_test'],
      })) as { conversation: { id: string } }
    ).conversation;
    await core.rpc.call('sidebar.assign', {
      conversationId: project.id,
      sectionId: created.sectionId,
    });
    await settle();
    expect(changed).toBe(2);
    // bot.updated（仅改名，名册签名不变）落下后，后续置顶 / 折叠也不会再多发一次
    // （每次触发都刷新 lastSidebarRosterSignature，而不是先用旧签名比较）。
    core.services.events.emit('bot.updated', { bot: { ...a, name: '甲二' } });
    await settle();
    await core.rpc.call('sidebar.pin', { conversationId: conv.id, pinned: false });
    await core.rpc.call('sidebar.sections.collapse', { id: created.sectionId, collapsed: false });
    await settle();
    expect(changed).toBe(2);
    // 移出分组：名册里的 group 消失 → 发一次。
    await core.rpc.call('sidebar.unassign', { conversationId: conv.id });
    await settle();
    expect(changed).toBe(3);
    // 重新归组后再删除分组：名册里的 group 消失 → 发一次。
    await core.rpc.call('sidebar.assign', {
      conversationId: conv.id,
      sectionId: created.sectionId,
    });
    await settle();
    expect(changed).toBe(4);
    await core.rpc.call('sidebar.sections.delete', { id: created.sectionId });
    await settle();
    expect(changed).toBe(5);
    off();
    // 无团队连接时这些 RPC 本身不报错，且名册取到的是当前分组名（删分组后无 group）。
    const afterDelete = await platform<{ bots: Array<{ id: string; group?: string }> }>(
      stack,
      'teamDelegation.localBots',
    );
    expect(afterDelete.bots.find((bot) => bot.id === a.id)?.group).toBeUndefined();
    // 再建一个新分组归位，名册名片带上最新的分组名。
    const ops = (await core.rpc.call('sidebar.sections.create', { name: '运维' })) as {
      sectionId: string;
    };
    await core.rpc.call('sidebar.assign', { conversationId: conv.id, sectionId: ops.sectionId });
    await settle();
    const out = await platform<{ bots: Array<{ id: string; group?: string }> }>(
      stack,
      'teamDelegation.localBots',
    );
    expect(out.bots.find((bot) => bot.id === a.id)?.group).toBe('运维');
  });

  it('teamDelegation.pending / update / inbound 校验 / inboundCancel 幂等', async () => {
    const stack = await start();
    const { core } = stack;
    const { domain } = core.services;
    const a = await makeBot(core, '甲');
    const b = await makeBot(core, '乙');
    const aConv = (await domain!.conversations.openDirect(a.id)).conversation.id;
    const outbound = await domain!.delegations.create({
      fromBotId: a.id,
      toBotId: 'bot_team',
      fromConversationId: aConv,
      taskText: '远程任务',
      depth: 1,
      fromRunId: null,
      intent: 'request',
      remoteDirection: 'outbound',
      remoteServerId: 'srv_a',
      remoteServerName: '团队A',
      remotePeerName: '团队甲',
      remoteDelegationId: null,
    });
    await domain!.delegations.patch(outbound.id, { remoteDelegationId: outbound.id });
    await domain!.delegations.transition(outbound.id, ['submitted'], 'working');

    const pending = await platform<{
      delegations: Array<{
        id: string;
        remoteDelegationId: string;
        serverHash: string;
        status: string;
      }>;
    }>(stack, 'teamDelegation.pending', {});
    expect(pending.delegations).toEqual([
      {
        id: outbound.id,
        remoteDelegationId: outbound.id,
        serverHash: 'srv_a',
        status: 'working',
      },
    ]);
    expect(
      await platform<{ delegations: unknown[] }>(stack, 'teamDelegation.pending', {
        serverHash: 'srv_other',
      }),
    ).toEqual({ delegations: [] });

    await platform(stack, 'teamDelegation.update', {
      serverHash: 'srv_a',
      requestId: outbound.id,
      status: 'completed',
      resultExcerpt: '远程结果',
    });
    const done = await domain!.delegations.get(outbound.id);
    expect(done).toMatchObject({ status: 'completed', resultExcerpt: '远程结果' });

    await expect(
      platform(stack, 'teamDelegation.inbound', {
        serverHash: 'srv_a',
        requestId: 'req_missing',
        targetBotId: 'bot_missing',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做件事',
        intent: 'request',
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      platform(stack, 'teamDelegation.inboundCancel', {
        serverHash: 'srv_a',
        requestId: 'req_unknown',
        reason: '取消',
      }),
    ).resolves.toEqual({ ok: true });
    expect(b.id).toBeTruthy();
  });

  it('入站委派行权限档继承：bot_direct 在执行 Bot 私聊（toConversationId）上取档，不上溯远端会话', async () => {
    const stack = await start();
    const { core } = stack;
    const { domain } = core.services;
    const b = await makeBot(core, '乙');
    const bConv = (await domain!.conversations.openDirect(b.id)).conversation.id;
    const pair = await domain!.conversations.openPair(
      'bot_remote',
      b.id,
      null,
      undefined,
      'inbound:srv_a',
    );
    const row = await domain!.delegations.create({
      fromBotId: 'bot_remote',
      toBotId: b.id,
      fromConversationId: 'conv_remote_scope',
      taskText: '权限档继承',
      depth: 1,
      fromRunId: null,
      intent: 'request',
      remoteDirection: 'inbound',
      remoteServerId: 'srv_a',
      remotePeerName: '团队甲',
      remoteDelegationId: 'req_scope_1',
    });
    await domain!.delegations.transition(row.id, ['submitted'], 'working', {
      exchangeConversationId: pair.id,
      toConversationId: bConv,
      runId: 'run_in_scope',
    });
    await domain!.permissionMode.set({
      conversationId: bConv,
      mode: 'auto',
      acknowledgeRisk: true,
    });
    const effective = await domain!.permissionMode.effective(pair.id, {
      runId: 'run_in_scope',
      botId: b.id,
    });
    expect(effective.mode).toBe('auto');
    expect(effective.inheritedFrom).toBe(bConv);
    expect(effective.inheritedFrom).not.toBe('conv_remote_scope');
  });
});
