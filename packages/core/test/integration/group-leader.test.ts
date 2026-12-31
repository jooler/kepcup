import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildPluginFixture,
  createTestStack,
  makeBot,
  openDirect,
  sendDrafts,
  step,
  waitFor,
  waitForEvent,
  type TestStack,
} from '@kepcup/testkit';
import {
  AppError,
  type Approval,
  type Bot,
  type Run,
  type SettingCardContent,
} from '@kepcup/shared';
import type { CoreHarness } from '@kepcup/core';
import { GroupLeaderHost, type GroupLeaderHostDeps } from '../../src/dispatch/group-leader.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * 分组负责人（分组大管家）集成：宿主审批流（载荷 / 批准后执行 / 执行前复核）、
 * 访谈中排除、RPC（sidebar.setBotLeader / sidebar.botGroup）、NEVER_AUTO_DECIDED、
 * 跨 Bot profile_change（提交前鉴权 / 目标名透传 / 通知文案）、设置宿主
 * canManageGroupMember 接入。
 */

const stacks: TestStack[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function start(env?: NodeJS.ProcessEnv): Promise<TestStack> {
  const stack = await createTestStack(env !== undefined ? { env } : {});
  stacks.push(stack);
  return stack;
}

function domainOf(core: CoreHarness) {
  const domain = core.services.domain;
  if (domain === null) throw new Error('domain services unavailable');
  return domain;
}

async function newBot(
  core: CoreHarness,
  name: string,
  kind: string | null,
  options: { interview?: boolean } = {},
): Promise<Bot> {
  return await domainOf(core).bots.create(
    { identity: { name, bio: '测试成员' } },
    {
      ...(kind !== null ? { kind } : {}),
      ...(options.interview === true ? { interview: true } : {}),
    },
  );
}

/** 建一个左栏命名分组，把成员的单聊归入其中，并可选指定负责人。 */
async function formGroup(
  core: CoreHarness,
  name: string,
  members: Bot[],
  leader?: Bot,
): Promise<{ sectionId: string; conversations: Map<string, string> }> {
  const created = (await core.rpc.call('sidebar.sections.create', { name })) as {
    sectionId: string;
  };
  const conversations = new Map<string, string>();
  for (const member of members) {
    const conv = await openDirect(core, member.id);
    conversations.set(member.id, conv.id);
    await core.rpc.call('sidebar.assign', {
      conversationId: conv.id,
      sectionId: created.sectionId,
    });
  }
  if (leader !== undefined) {
    await core.rpc.call('sidebar.setBotLeader', { botId: leader.id, enabled: true });
  }
  return { sectionId: created.sectionId, conversations };
}

function hostOf(stack: TestStack, overrides: Partial<GroupLeaderHostDeps> = {}): GroupLeaderHost {
  const services = stack.core.services;
  const domain = domainOf(stack.core);
  const workdirs = services.workdirRuntime;
  if (workdirs === null) throw new Error('workdir runtime unavailable');
  return new GroupLeaderHost({
    bots: domain.bots,
    conversations: domain.conversations,
    workdirs,
    approvals: domain.approvals,
    sidebar: domain.sidebar,
    logger: services.logger,
    publish: (event, payload) => services.events.emit(event as never, payload as never),
    ...overrides,
  });
}

async function pendingApproval(core: CoreHarness, conversationId: string): Promise<Approval> {
  return waitFor(
    async () =>
      (await domainOf(core).approvals.list(conversationId)).find(
        (approval) => approval.status === 'pending',
      ) ?? null,
    { label: 'pending approval' },
  );
}

function emptyReflection() {
  return {
    runSummary: '无新记忆',
    memories: [],
    profileProposals: [],
    wikiSuggestions: [],
    skillSuggestion: null,
  };
}

async function completedRun(core: CoreHarness, conversationId: string): Promise<Run> {
  return waitFor(
    async () => {
      const result = (await core.rpc.call('runs.list', { conversationId, limit: 20 })) as {
        runs: Run[];
      };
      return (
        result.runs.find((run) => run.status === 'completed' && run.loopType === 'turn') ?? null
      );
    },
    { label: 'completed turn run' },
  );
}

describe('GroupLeaderHost: approval flow and execution', () => {
  it('create_member: payload / describe / context line, executes after approval, joins leader sidebar group', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    await formGroup(core, '研发', [leader], leader);
    const conv = await openDirect(core, leader.id);
    const host = hostOf(stack);
    const identity: RunIdentity = {
      runId: 'run_gl_create',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };

    const pending = host.request(identity, {
      action: 'create_member',
      name: '资料员',
      bio: '整理资料',
      expertise: '检索',
      responsibilities: '归档',
    });
    const approval = await pendingApproval(core, conv.id);
    expect(approval.kind).toBe('group_leader_action');
    expect(approval.payload).toMatchObject({
      action: 'create_member',
      actorBotId: leader.id,
      targetBotName: '资料员',
    });
    const payload = approval.payload as { summary: string; details: string[] };
    expect(payload.summary).toContain('研发');
    expect(payload.summary).toContain('资料员');
    expect(payload.details).toContain('自动归入分组：研发');

    const described = await domain.approvals.describe(approval);
    expect(described).toContain('组长');
    expect(described).toContain('分组负责人');
    expect(described).toContain('资料员');
    expect(await domain.approvals.renderContextLine(approval)).toContain('等待用户确认');

    await domain.approvals.decide(approval.id, true);
    const result = await pending;
    expect(result.ok).toBe(true);
    expect(result.message).toContain('资料员');

    const created = (await domain.bots.listActive()).find((bot) => bot.name === '资料员');
    expect(created).toBeDefined();
    // 新成员不改领域分类（bot.kind）；归属由左栏分组决定。
    expect(created!.kind ?? null).toBeNull();
    expect((await domain.sidebar.botGroup(created!.id)).sectionName).toBe('研发');
    expect(created!.profile.identity.name).toBe('资料员');
  });

  it('rejects a cross-group target before a card; re-checks authority at execute time', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    const outsider = await newBot(core, '写作组', 'writing');
    await formGroup(core, '研发', [leader, peer], leader);
    await formGroup(core, '写作', [outsider]);
    const conv = await openDirect(core, leader.id);
    const host = hostOf(stack);
    const identity: RunIdentity = {
      runId: 'run_gl_recheck',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };

    const crossGroup = await host.request(identity, {
      action: 'delete_member',
      botId: outsider.id,
    });
    expect(crossGroup.ok).toBe(false);
    expect(crossGroup.message).toContain('不在你负责的分组');
    expect(
      (await domain.approvals.list(conv.id)).filter((a) => a.kind === 'group_leader_action'),
    ).toHaveLength(0);

    const pending = host.request(identity, { action: 'delete_member', botId: peer.id });
    const approval = await pendingApproval(core, conv.id);
    expect(approval.payload).toMatchObject({
      action: 'delete_member',
      actorBotId: leader.id,
      targetBotId: peer.id,
      targetBotName: '组员',
    });
    // 批准前负责人身份被取消：批准后执行时复核失败，成员不被删除。
    await domain.sidebar.setBotLeader(leader.id, false);
    await domain.approvals.decide(approval.id, true);
    const result = await pending;
    expect(result.ok).toBe(false);
    expect(result.message).toContain('只有分组负责人');
    expect(await domain.bots.get(peer.id)).not.toBeNull();
  });

  it('set_workdir binds the member direct conversation and set_plugins replaces plugin_ids', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    await formGroup(core, '研发', [leader, peer], leader);
    const conv = await openDirect(core, leader.id);
    const host = hostOf(stack);
    const identity: RunIdentity = {
      runId: 'run_gl_set',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };

    const workdir = mkdtempSync(path.join(tmpdir(), 'kepcup-gl-'));
    tempDirs.push(workdir);
    const workdirPending = host.request(identity, {
      action: 'set_workdir',
      botId: peer.id,
      path: workdir,
    });
    const workdirApproval = await pendingApproval(core, conv.id);
    expect(workdirApproval.payload).toMatchObject({
      action: 'set_workdir',
      targetBotId: peer.id,
      path: workdir,
    });
    await domain.approvals.decide(workdirApproval.id, true);
    expect((await workdirPending).ok).toBe(true);
    const peerDirect = await domain.conversations.openDirect(peer.id);
    const bound = await core.services.workdirRuntime!.boundWorkdir(
      peerDirect.conversation.id,
      peer.id,
    );
    expect(bound?.path).toBe(realpathSync(workdir));

    const fixtureDir = mkdtempSync(path.join(tmpdir(), 'kepcup-gl-plugin-'));
    tempDirs.push(fixtureDir);
    const fixture = await buildPluginFixture({
      dir: path.join(fixtureDir, 'fixture'),
      manifest: { id: 'io.test/group-leader-demo' },
      skills: [{ name: 'gl-demo', description: 'demo skill' }],
    });
    await core.rpc.call('plugins.install', {
      source: { kind: 'file', path: fixture.path },
      sha256: fixture.sha256,
      userConfig: {},
    });

    const pluginPending = host.request(identity, {
      action: 'set_plugins',
      botId: peer.id,
      pluginIds: ['io.test/group-leader-demo'],
    });
    const pluginApproval = await pendingApproval(core, conv.id);
    expect(pluginApproval.payload).toMatchObject({
      action: 'set_plugins',
      targetBotId: peer.id,
      pluginIds: ['io.test/group-leader-demo'],
    });
    await domain.approvals.decide(pluginApproval.id, true);
    expect((await pluginPending).ok).toBe(true);
    const updated = await domain.bots.get(peer.id);
    expect(updated?.profile.runtime.plugin_ids).toEqual(['io.test/group-leader-demo']);
  });

  it('excludes bots still in the setup interview (setGroupLeader, canManageGroupMember, host)', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const interviewing = await newBot(core, '访谈中', 'coding', { interview: true });
    await formGroup(core, '研发', [leader, interviewing], leader);

    await expect(domain.sidebar.setBotLeader(interviewing.id, true)).rejects.toThrow(/访谈/);
    expect(await domain.bots.canManageGroupMember(leader.id, interviewing.id)).toBe(false);

    const conv = await openDirect(core, leader.id);
    const host = hostOf(stack);
    const identity: RunIdentity = {
      runId: 'run_gl_interview',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    const refused = await host.request(identity, {
      action: 'delete_member',
      botId: interviewing.id,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('访谈');
    expect(
      (await domain.approvals.list(conv.id)).filter((a) => a.kind === 'group_leader_action'),
    ).toHaveLength(0);
  });

  it('group_leader_action：自动授权档仍挂起等用户，完全控制档按黑名单模式免卡自动批准', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    await formGroup(core, '研发', [leader, peer], leader);
    const conv = await openDirect(core, leader.id);
    await core.rpc.call('permissions.mode.set', {
      conversationId: conv.id,
      mode: 'auto',
      acknowledgeRisk: true,
    });

    const host = hostOf(stack);
    const identity: RunIdentity = {
      runId: 'run_gl_auto',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    const pending = host.request(identity, { action: 'delete_member', botId: peer.id });
    const approval = await pendingApproval(core, conv.id);
    expect(approval.kind).toBe('group_leader_action');
    expect(approval.autoApproved).toBe(false);
    expect(approval.status).toBe('pending');
    await domain.approvals.decide(approval.id, false);
    const refused = await pending;
    expect(refused.ok).toBe(false);
    expect(await domain.bots.get(peer.id)).not.toBeNull();

    // 完全控制（bypass）：黑名单模式，不建卡直接自动批准并执行。
    await core.rpc.call('permissions.mode.set', {
      conversationId: conv.id,
      mode: 'bypass',
      acknowledgeRisk: true,
    });
    const decided = await host.request(identity, {
      action: 'set_plugins',
      botId: peer.id,
      pluginIds: [],
    });
    expect(decided.ok).toBe(true);
    const auto = (await domain.approvals.list(conv.id)).find(
      (item) => item.kind === 'group_leader_action' && item.autoApproved,
    );
    expect(auto).toBeDefined();
    expect(auto!.decision).toMatchObject({ via: 'bypass' });
    expect((await domain.bots.get(peer.id))?.profile.runtime.plugin_ids).toEqual([]);
  });
});

describe('sidebar.setBotLeader / sidebar.botGroup RPC', () => {
  it('sets / replaces leaders in the named sidebar section and broadcasts sidebar.changed', async () => {
    const stack = await start();
    const { core } = stack;
    const first = await newBot(core, '一号', 'coding');
    const second = await newBot(core, '二号', 'coding');
    const { sectionId } = await formGroup(core, '研发', [first, second]);
    // formGroup 未指定负责人：先清掉 leader，再测替换流程。
    const firstEvent = waitForEvent<{ layout: { leaders: Record<string, string> } }>(
      core,
      'sidebar.changed',
      (payload) => payload.layout.leaders[sectionId] === first.id,
    );
    const firstSet = (await core.rpc.call('sidebar.setBotLeader', {
      botId: first.id,
      enabled: true,
    })) as { layout: { leaders: Record<string, string> }; replacedBotId?: string };
    expect(firstSet.layout.leaders[sectionId]).toBe(first.id);
    expect(firstSet.replacedBotId).toBeUndefined();
    await firstEvent;

    const secondSet = (await core.rpc.call('sidebar.setBotLeader', {
      botId: second.id,
      enabled: true,
    })) as { layout: { leaders: Record<string, string> }; replacedBotId?: string };
    expect(secondSet.layout.leaders[sectionId]).toBe(second.id);
    expect(secondSet.replacedBotId).toBe(first.id);

    const group = (await core.rpc.call('sidebar.botGroup', { botId: second.id })) as {
      sectionId: string;
      sectionName: string | null;
      leaderBotId: string | null;
    };
    expect(group).toEqual({ sectionId, sectionName: '研发', leaderBotId: second.id });

    const off = (await core.rpc.call('sidebar.setBotLeader', {
      botId: second.id,
      enabled: false,
    })) as { layout: { leaders: Record<string, string> } };
    expect(off.layout.leaders[sectionId]).toBeUndefined();

    // 未指定分组的 Bot 不能设负责人；旧的 bots.setGroupLeader / bots.kind.set 方法已移除。
    const bare = await newBot(core, '未入组', null);
    await expect(
      core.rpc.call('sidebar.setBotLeader', { botId: bare.id, enabled: true }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect('bots.setGroupLeader' in core.services.appMethods).toBe(false);
    expect('bots.kind.set' in core.services.appMethods).toBe(false);
    await expect(core.rpc.call('sidebar.botGroup', { botId: 'bot_missing' })).rejects.toMatchObject(
      { code: 'NOT_FOUND' },
    );
  });

  it('deleting the bot direct conversation clears the leader', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const { conversations } = await formGroup(core, '研发', [leader], leader);
    const convId = conversations.get(leader.id)!;
    expect((await domain.sidebar.layout()).leaders).toMatchObject({
      [await sectionIdOf(domain, leader.id)]: leader.id,
    });
    await core.rpc.call('conversations.delete', { id: convId });
    expect(Object.values((await domain.sidebar.layout()).leaders)).not.toContain(leader.id);
  });
});

async function sectionIdOf(
  domain: { sidebar: { botGroup(id: string): Promise<{ sectionId: string }> } },
  botId: string,
): Promise<string> {
  return (await domain.sidebar.botGroup(botId)).sectionId;
}

describe('cross-bot profile_change (P2-1 / P2-2 / P3-7)', () => {
  it('task-loop blocking request: validates target, carries botId + botName, shows target in describe/context, writes target only', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const memory = core.services.memory!;
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    const outsider = await newBot(core, '写作组', 'writing');
    await formGroup(core, '研发', [leader, peer], leader);
    await formGroup(core, '写作', [outsider]);
    const conv = await openDirect(core, leader.id);
    const identity: RunIdentity = {
      runId: 'run_pc_task',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    const changes = [{ field: 'persona.tone', value: '更沉稳' }];

    const pending = memory.requestProfileChange(identity, changes, '统一语气', undefined, peer.id);
    const approval = await pendingApproval(core, conv.id);
    expect(approval.kind).toBe('profile_change');
    expect(approval.payload).toMatchObject({ botId: peer.id, botName: '组员' });

    const described = await domain.approvals.describe(approval);
    expect(described).toContain('组长');
    expect(described).toContain('修改成员「组员」');
    const contextLine = await domain.approvals.renderContextLine(approval);
    expect(contextLine).toContain('修改成员「组员」的 Profile');
    expect(contextLine).not.toContain('修改自己的 Profile');

    await domain.approvals.decide(approval.id, true);
    const outcome = await pending;
    expect(outcome.approved).toBe(true);
    expect(outcome.note).toContain('组员');
    expect((await domain.bots.get(peer.id))?.profile.persona.tone).toBe('更沉稳');
    expect((await domain.bots.get(leader.id))?.profile.persona.tone).not.toBe('更沉稳');

    // 非本组成员：提交前即拒绝，不出卡。
    const before = (await domain.approvals.list(conv.id)).length;
    await expect(
      memory.requestProfileChange(identity, changes, '跨组', undefined, outsider.id),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect((await domain.approvals.list(conv.id)).length).toBe(before);
  });

  it('turn-loop submit validates before creating a card; no identity is fail-closed; cross-bot note carries the target', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const memory = core.services.memory!;
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    const outsider = await newBot(core, '写作组', 'writing');
    const plain = await newBot(core, '普通成员', 'coding');
    await formGroup(core, '研发', [leader, peer, plain], leader);
    await formGroup(core, '写作', [outsider]);
    const conv = await openDirect(core, leader.id);
    const turn = (botId: string | null): RunIdentity => ({
      runId: 'run_pc_turn',
      botId,
      conversationId: conv.id,
      loopType: 'turn',
    });
    const changes = [{ field: 'persona.style', value: '简洁' }];
    const noop = () => undefined;

    // 普通成员 / 跨组 / 已删除 / 无 Bot 身份：提交前拒绝，均不出卡。
    const before = (await domain.approvals.list(conv.id)).length;
    await expect(
      memory.submitProfileChange(turn(plain.id), changes, '越权', noop, peer.id),
    ).rejects.toBeInstanceOf(AppError);
    await expect(
      memory.submitProfileChange(turn(leader.id), changes, '跨组', noop, outsider.id),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      memory.submitProfileChange(turn(leader.id), changes, '不存在', noop, 'bot_missing'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(
      memory.submitProfileChange(turn(null), changes, '无身份', noop, peer.id),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect((await domain.approvals.list(conv.id)).length).toBe(before);

    // 合法跨成员：载荷带 botId/botName；批准后写入目标并回调通知带目标成员。
    const decided = new Promise<{ approved: boolean; note: string }>((resolve) => {
      void memory.submitProfileChange(turn(leader.id), changes, '统一风格', resolve, peer.id);
    });
    const approval = await pendingApproval(core, conv.id);
    expect(approval.payload).toMatchObject({ botId: peer.id, botName: '组员' });
    await domain.approvals.decide(approval.id, true);
    const outcome = await decided;
    expect(outcome).toMatchObject({ approved: true });
    expect(outcome.note).toContain('组员');
    expect((await domain.bots.get(peer.id))?.profile.persona.style).toBe('简洁');
  });

  it('turn tool path: unauthorized bot_id returns INVALID_INPUT without creating a card; leader target is accepted', async () => {
    const stack = await start({
      KEPCUP_PROFILE_CURATION_DELAY_MS: '50',
      KEPCUP_REFLECTION_DEBOUNCE_MS: '0',
    });
    const { core, llm } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    const plain = await makeBot(core, '普通成员');
    await formGroup(core, '研发', [leader, peer, plain], leader);
    const conv = await openDirect(core, plain.id);

    llm.script('mock-main', [
      step().replyToolCall('propose_profile_change', {
        changes: [{ field: 'persona.tone', value: '更正式' }],
        reason: '越权改别人',
        bot_id: peer.id,
      }),
      step()
        .expect((req) =>
          JSON.stringify(req.body.messages).includes('只能修改自己的 Profile，或管理本分组成员'),
        )
        .replyText('没有权限修改别的成员'),
    ]);
    llm.script('mock-light', [
      step().replyJson(emptyReflection()),
      step().replyJson(emptyReflection()),
    ]);
    await sendDrafts(core, conv.id, [{ text: '把组员的语气改成正式' }]);
    await completedRun(core, conv.id);
    expect(
      (await domain.approvals.list(conv.id)).filter((a) => a.kind === 'profile_change'),
    ).toHaveLength(0);

    // 分组负责人跨成员提交：出卡带目标成员名。
    const leaderConv = await openDirect(core, leader.id);
    llm.script('mock-main', [
      step().replyToolCall('propose_profile_change', {
        changes: [{ field: 'persona.tone', value: '更正式' }],
        reason: '统一组内语气',
        bot_id: peer.id,
      }),
      step()
        .expect((req) => JSON.stringify(req.body.messages).includes('修改建议已作为审批卡发给用户'))
        .replyText('已提交成员资料修改建议'),
    ]);
    llm.script('mock-light', [
      step().replyJson(emptyReflection()),
      step().replyJson(emptyReflection()),
    ]);
    await sendDrafts(core, leaderConv.id, [{ text: '帮组员把语气调正式' }]);
    await completedRun(core, leaderConv.id);
    const approval = (await domain.approvals.list(leaderConv.id)).find(
      (a) => a.kind === 'profile_change',
    );
    expect(approval?.payload).toMatchObject({ botId: peer.id, botName: '组员' });
  }, 60_000);

  it('re-checks cross-bot authority after approval on blocking and non-blocking paths', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const memory = core.services.memory!;
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    await formGroup(core, '研发', [leader, peer], leader);
    const conv = await openDirect(core, leader.id);
    const identity: RunIdentity = {
      runId: 'run_pc_recheck_auth',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    const changes = [{ field: 'persona.tone', value: '被撤换后的修改' }];

    // 阻塞路径：提交时有权，批准前负责人被撤换 → 批准后复核失败，不写入。
    const pending = memory.requestProfileChange(
      identity,
      changes,
      '等待期间被撤换',
      undefined,
      peer.id,
    );
    const approval = await pendingApproval(core, conv.id);
    await domain.sidebar.setBotLeader(leader.id, false);
    await domain.approvals.decide(approval.id, true);
    const blocked = await pending;
    expect(blocked).toEqual({ approved: false, note: '无权修改该成员的 Profile' });
    expect((await domain.bots.get(peer.id))?.profile.persona.tone).not.toBe('被撤换后的修改');

    // 非阻塞路径（turn）：同样在等待决定期间被撤换 → 回调收到 approved:false。
    await domain.sidebar.setBotLeader(leader.id, true);
    const decided = new Promise<{ approved: boolean; note: string }>((resolve) => {
      void memory.submitProfileChange(
        { ...identity, loopType: 'turn' },
        changes,
        'turn 等待期间被撤换',
        resolve,
        peer.id,
      );
    });
    const turnCard = await pendingApproval(core, conv.id);
    await domain.sidebar.setBotLeader(leader.id, false);
    await domain.approvals.decide(turnCard.id, true);
    expect(await decided).toEqual({ approved: false, note: '无权修改该成员的 Profile' });
    expect((await domain.bots.get(peer.id))?.profile.persona.tone).not.toBe('被撤换后的修改');

    // 目标成员在批准前被删除：approved:false + note 说明未写入（不是 approved:true）。
    await domain.sidebar.setBotLeader(leader.id, true);
    const deletedPending = memory.requestProfileChange(
      identity,
      changes,
      '目标已被删除',
      undefined,
      peer.id,
    );
    const deletedCard = await pendingApproval(core, conv.id);
    await domain.bots.markDeleted(peer.id);
    await domain.approvals.decide(deletedCard.id, true);
    const deleted = await deletedPending;
    expect(deleted.approved).toBe(false);
    expect(deleted.note).toMatch(/无权|不存在/);
  });

  it('rejects profile_change and host actions when the leader itself is back in the setup interview', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const memory = core.services.memory!;
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    await formGroup(core, '研发', [leader, peer], leader);
    const conv = await openDirect(core, leader.id);
    const mainDb = core.services.mainDb;
    if (mainDb === null) throw new Error('main db unavailable');
    await mainDb
      .prepare("update bots set setup_state = 'interviewing' where id = ?")
      .run(leader.id);

    const identity: RunIdentity = {
      runId: 'run_pc_leader_interview',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    const changes = [{ field: 'persona.tone', value: '访谈中修改' }];
    await expect(
      memory.requestProfileChange(identity, changes, '访谈中', undefined, peer.id),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    await expect(
      memory.submitProfileChange(
        { ...identity, loopType: 'turn' },
        changes,
        '访谈中',
        () => undefined,
        peer.id,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const host = hostOf(stack);
    const refused = await host.request(identity, { action: 'delete_member', botId: peer.id });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('访谈');
    expect(
      (await domain.approvals.list(conv.id)).filter(
        (a) => a.kind === 'profile_change' || a.kind === 'group_leader_action',
      ),
    ).toHaveLength(0);
  });

  it('submitProfileChange awaits card submission: card insert failure rejects instead of claiming sent', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const memory = core.services.memory!;
    const leader = await newBot(core, '组长', 'coding');
    await formGroup(core, '研发', [leader], leader);
    const conv = await openDirect(core, leader.id);
    const identity: RunIdentity = {
      runId: 'run_pc_card_fail',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'turn',
    };
    const before = (await domain.approvals.list(conv.id)).length;
    const original = domain.approvals.submitNonBlocking.bind(domain.approvals);
    domain.approvals.submitNonBlocking = async () => {
      throw new AppError('INTERNAL', '审批卡写入失败');
    };
    try {
      let decided = false;
      await expect(
        memory.submitProfileChange(
          identity,
          [{ field: 'persona.tone', value: '未提交' }],
          '卡片写入失败',
          () => {
            decided = true;
          },
        ),
      ).rejects.toThrow('审批卡写入失败');
      expect(decided).toBe(false);
      expect((await domain.approvals.list(conv.id)).length).toBe(before);
    } finally {
      domain.approvals.submitNonBlocking = original;
    }
  });
});

describe('GroupLeaderHost: ownerPrincipalOf resolution', () => {
  it('passes the resolved principal to openDirect (set_workdir)', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    await formGroup(core, '研发', [leader, peer], leader);
    const conv = await openDirect(core, leader.id);
    const workdir = mkdtempSync(path.join(tmpdir(), 'kepcup-gl-owner-'));
    tempDirs.push(workdir);
    const host = hostOf(stack, { ownerPrincipalOf: () => 'mbr_leader_1' });
    const identity: RunIdentity = {
      runId: 'run_gl_owner_ok',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };
    const pending = host.request(identity, {
      action: 'set_workdir',
      botId: peer.id,
      path: workdir,
    });
    const approval = await pendingApproval(core, conv.id);
    await domain.approvals.decide(approval.id, true);
    expect((await pending).ok).toBe(true);

    const opened = await domain.conversations.openDirect(peer.id, {
      ownerPrincipalId: 'mbr_leader_1',
    });
    expect(opened.created).toBe(false);
    expect(opened.conversation.ownerPrincipalId).toBe('mbr_leader_1');
    const bound = await core.services.workdirRuntime!.boundWorkdir(opened.conversation.id, peer.id);
    expect(bound?.path).toBe(realpathSync(workdir));
  });

  it('single-user lookup failure degrades to owner=NULL; multi-principal fails closed before a card', async () => {
    const stack = await start();
    const { core } = stack;
    const domain = domainOf(core);
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    await formGroup(core, '研发', [leader, peer], leader);
    const conv = await openDirect(core, leader.id);
    const identity: RunIdentity = {
      runId: 'run_gl_owner_fail',
      botId: leader.id,
      conversationId: conv.id,
      loopType: 'task',
    };

    // 单用户（未配置 principals）：查找异常降级为 null，沿用旧行为建 owner=NULL 直聊。
    const legacyDir = mkdtempSync(path.join(tmpdir(), 'kepcup-gl-owner-legacy-'));
    tempDirs.push(legacyDir);
    const legacyHost = hostOf(stack, {
      ownerPrincipalOf: () => {
        throw new Error('lookup failed');
      },
    });
    const legacyPending = legacyHost.request(identity, {
      action: 'set_workdir',
      botId: peer.id,
      path: legacyDir,
    });
    const legacyCard = await pendingApproval(core, conv.id);
    await domain.approvals.decide(legacyCard.id, true);
    expect((await legacyPending).ok).toBe(true);
    const legacyConv = await domain.conversations.openDirect(peer.id);
    expect(legacyConv.created).toBe(false);
    expect(legacyConv.conversation.ownerPrincipalId ?? null).toBeNull();

    // 多主体部署（principalScoped）：查找异常 fail-closed——不出卡、不建孤儿直聊。
    const peer2 = await newBot(core, '组员二', 'coding');
    const peer2Conv = await openDirect(core, peer2.id);
    await core.rpc.call('sidebar.assign', {
      conversationId: peer2Conv.id,
      sectionId: (await domain.sidebar.botGroup(leader.id)).sectionId,
    });
    const scopedDir = mkdtempSync(path.join(tmpdir(), 'kepcup-gl-owner-scoped-'));
    tempDirs.push(scopedDir);
    const scopedHost = hostOf(stack, {
      principalScoped: true,
      ownerPrincipalOf: async () => {
        throw new Error('lookup failed');
      },
    });
    const before = (await domain.approvals.list(conv.id)).length;
    const refused = await scopedHost.request(identity, {
      action: 'set_workdir',
      botId: peer2.id,
      path: scopedDir,
    });
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('成员主体');
    expect((await domain.approvals.list(conv.id)).length).toBe(before);
    expect(await core.services.workdirRuntime!.boundWorkdir(peer2Conv.id, peer2.id)).toBeNull();

    // 多主体部署下解析出空主体同样 fail-closed。
    const emptyHost = hostOf(stack, { principalScoped: true, ownerPrincipalOf: () => null });
    const emptyRefused = await emptyHost.request(identity, {
      action: 'set_workdir',
      botId: peer2.id,
      path: scopedDir,
    });
    expect(emptyRefused.ok).toBe(false);
    expect((await domain.approvals.list(conv.id)).length).toBe(before);
    expect(await core.services.workdirRuntime!.boundWorkdir(peer2Conv.id, peer2.id)).toBeNull();
  });
});

describe('SettingsCatalogHost: canManageGroupMember wiring', () => {
  it('group leader may read / propose settings for same-group members; others refused', async () => {
    const stack = await start();
    const { core } = stack;
    await core.rpc.call('providers.setKey', { provider: 'custom:mock', key: 'sk-test' });
    const domain = domainOf(core);
    const settings = core.services.settingsCatalog!;
    const leader = await newBot(core, '组长', 'coding');
    const peer = await newBot(core, '组员', 'coding');
    const outsider = await newBot(core, '写作组', 'writing');
    const plain = await newBot(core, '普通成员', 'coding');
    await formGroup(core, '研发', [leader, peer, plain], leader);
    await formGroup(core, '写作', [outsider]);
    const conv = await openDirect(core, leader.id);

    const facadeFor = (actor: Bot) =>
      settings.forRun({
        identity: {
          runId: 'run_gl_settings',
          botId: actor.id,
          conversationId: conv.id,
          loopType: 'task',
        },
        triggerReason: 'direct',
        triggerFromUser: true,
        isProject: false,
        isButler: false,
        canManageGroupMember: async (targetBotId) =>
          await domain.bots.canManageGroupMember(actor.id, targetBotId),
        touchedUntrusted: () => false,
      });

    // 普通成员看 / 改别人的设置：拒绝。
    const plainFacade = facadeFor(plain);
    const plainRead = await plainFacade.read('bot.model', peer.id);
    expect(plainRead.ok).toBe(false);
    expect(plainRead.content).toContain('只能查看你自己的配置');
    const plainChange = await plainFacade.change({
      id: 'bot.model',
      botId: peer.id,
      values: { model: 'custom:mock/mock-light' },
      reason: '换模型',
    });
    expect(plainChange.ok).toBe(false);
    expect(plainChange.content).toContain('不能修改');

    // 负责人：同组成员可读、可提议（至少 confirm → 设置卡，不直接改）。
    const leaderFacade = facadeFor(leader);
    const leaderRead = await leaderFacade.read('bot.model', peer.id);
    expect(leaderRead.ok).toBe(true);
    const leaderChange = await leaderFacade.change({
      id: 'bot.model',
      botId: peer.id,
      values: { model: 'custom:mock/mock-light' },
      reason: '同组统一模型',
    });
    expect(leaderChange.ok).toBe(true);
    expect(leaderChange.content).toContain('设置卡');
    expect((await domain.bots.get(peer.id))?.profile.runtime.model).not.toBe(
      'custom:mock/mock-light',
    );

    // 跨组成员：连读都不行。
    const outsideRead = await leaderFacade.read('bot.model', outsider.id);
    expect(outsideRead.ok).toBe(false);
    const outsideChange = await leaderFacade.change({
      id: 'bot.model',
      botId: outsider.id,
      values: { model: 'custom:mock/mock-light' },
      reason: '跨组',
    });
    expect(outsideChange.ok).toBe(false);

    // 卡片落在负责人对话里，目标是成员。
    const messages = (await core.rpc.call('messages.list', {
      conversationId: conv.id,
      limit: 50,
    })) as { messages: Array<{ content: { event?: string; setting?: SettingCardContent } }> };
    const card = messages.messages.find((m) => m.content.event === 'setting_card')?.content.setting;
    expect(card).toMatchObject({ itemId: 'bot.model', botId: leader.id, mode: 'confirm' });
    expect(card?.target?.botId).toBe(peer.id);
  }, 60_000);
});
