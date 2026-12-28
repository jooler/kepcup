import { describe, expect, it } from 'vitest';
import { AppError } from '@kepcup/shared';
import type { RunIdentity } from '../../src/agent/types.js';
import { buildMemoryTools, type MemoryToolFacade } from '../../src/tools/memory-tools.js';
import { MODEL_ONLY_TOOLS } from '../../src/agent/extensions/kepcup-tools.js';
import { buildResponseTools } from '../../src/tools/index.js';
import {
  buildGroupLeaderTools,
  type GroupLeaderActionInput,
  type GroupLeaderToolFacade,
} from '../../src/tools/group-leader-tools.js';

/** 分组负责人 5 个工具：入参校验、门面透传、loop 门控 / 后台排除、MODEL_ONLY 登记。 */

const GROUP_LEADER_TOOLS = [
  'create_group_member',
  'delete_group_member',
  'set_member_workdir',
  'set_member_plugins',
  'enable_member_plugin',
] as const;

function identity(loopType: 'turn' | 'task'): RunIdentity {
  return { runId: 'run_gl', botId: 'bot_leader', conversationId: 'conv_gl', loopType };
}

function toolsWith(loopType: 'turn' | 'task' = 'task') {
  const calls: GroupLeaderActionInput[] = [];
  const facade: GroupLeaderToolFacade = {
    request: async (_identity, input) => {
      calls.push(input);
      return { ok: true, message: 'ok:已处理' };
    },
  };
  const tools = buildGroupLeaderTools({ identity: identity(loopType), groupLeader: facade });
  const byName = (name: string) => tools.find((tool) => tool.name === name)!;
  return { calls, tools, byName };
}

const ctx = { signal: new AbortController().signal } as never;

describe('group leader tools: input validation', () => {
  it('create_group_member rejects empty / over-long names and trims optional fields', async () => {
    const { byName, calls } = toolsWith();
    const tool = byName('create_group_member');
    expect(await tool.execute({ name: '   ' }, ctx)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(await tool.execute({ name: 'x'.repeat(41) }, ctx)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(calls).toHaveLength(0);

    const ok = await tool.execute(
      {
        name: ' 小新 ',
        bio: '  简介  ',
        expertise: ' 研究 ',
        responsibilities: ' 整理 ',
      },
      ctx,
    );
    expect(ok).toMatchObject({ ok: true, content: 'ok:已处理' });
    expect(calls).toEqual([
      {
        action: 'create_member',
        name: '小新',
        bio: '简介',
        expertise: '研究',
        responsibilities: '整理',
      },
    ]);
  });

  it('delete_group_member rejects empty bot_id', async () => {
    const { byName, calls } = toolsWith();
    expect(await byName('delete_group_member').execute({ bot_id: '  ' }, ctx)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(calls).toHaveLength(0);
    await byName('delete_group_member').execute({ bot_id: ' bot_peer ' }, ctx);
    expect(calls).toEqual([{ action: 'delete_member', botId: 'bot_peer' }]);
  });

  it('set_member_workdir rejects empty bot_id / path', async () => {
    const { byName, calls } = toolsWith();
    const tool = byName('set_member_workdir');
    expect(await tool.execute({ bot_id: '', path: '/a' }, ctx)).toMatchObject({ ok: false });
    expect(await tool.execute({ bot_id: 'bot_peer', path: '  ' }, ctx)).toMatchObject({
      ok: false,
    });
    expect(calls).toHaveLength(0);
    await tool.execute({ bot_id: ' bot_peer ', path: ' /tmp/wd ' }, ctx);
    expect(calls).toEqual([{ action: 'set_workdir', botId: 'bot_peer', path: '/tmp/wd' }]);
  });

  it('set_member_plugins rejects empty bot_id and dedupes / trims plugin ids', async () => {
    const { byName, calls } = toolsWith();
    const tool = byName('set_member_plugins');
    expect(await tool.execute({ bot_id: '', plugin_ids: [] }, ctx)).toMatchObject({
      ok: false,
    });
    expect(calls).toHaveLength(0);
    await tool.execute({ bot_id: 'bot_peer', plugin_ids: [' a ', 'b', 'a', '  '] }, ctx);
    expect(calls).toEqual([{ action: 'set_plugins', botId: 'bot_peer', pluginIds: ['a', 'b'] }]);
  });

  it('enable_member_plugin rejects empty bot_id / plugin_id and passes through', async () => {
    const { byName, calls } = toolsWith();
    const tool = byName('enable_member_plugin');
    expect(await tool.execute({ bot_id: '', plugin_id: 'p' }, ctx)).toMatchObject({ ok: false });
    expect(await tool.execute({ bot_id: 'bot_peer', plugin_id: ' ' }, ctx)).toMatchObject({
      ok: false,
    });
    expect(calls).toHaveLength(0);
    await tool.execute({ bot_id: ' bot_peer ', plugin_id: ' p1 ' }, ctx);
    expect(calls).toEqual([{ action: 'enable_plugin', botId: 'bot_peer', pluginId: 'p1' }]);
  });

  it('maps a facade refusal to an ok:false result carrying the reason', async () => {
    const tools = buildGroupLeaderTools({
      identity: identity('task'),
      groupLeader: { request: async () => ({ ok: false, message: '不在组里' }) },
    });
    const tool = tools.find((entry) => entry.name === 'delete_group_member')!;
    expect(await tool.execute({ bot_id: 'bot_x' }, ctx)).toMatchObject({
      ok: false,
      content: '不在组里',
      errorCode: 'INVALID_INPUT',
    });
  });
});

describe('group leader tools: loop gating, background exclusion, model-only', () => {
  async function surfaceNames(
    loopType: 'turn' | 'task',
    options: { background?: boolean } = {},
  ): Promise<string[]> {
    const tools = await buildResponseTools({
      identity: identity(loopType),
      deps: {
        gateway: {} as never,
        groupLeader: { request: async () => ({ ok: true, message: 'ok' }) },
      } as never,
      ...(options.background !== undefined ? { background: options.background } : {}),
    });
    return tools.map((tool) => tool.name);
  }

  it('registers on the task surface only (not turn)', async () => {
    const task = await surfaceNames('task');
    for (const name of GROUP_LEADER_TOOLS) expect(task).toContain(name);

    const turn = await surfaceNames('turn');
    for (const name of GROUP_LEADER_TOOLS) expect(turn).not.toContain(name);
  });

  it('D153: a background task surface drops all five group leader tools', async () => {
    const background = await surfaceNames('task', { background: true });
    for (const name of GROUP_LEADER_TOOLS) expect(background).not.toContain(name);
    // 对照：普通任务面确实注册了它们。
    const normal = await surfaceNames('task');
    for (const name of GROUP_LEADER_TOOLS) expect(normal).toContain(name);
  });

  it('registers all five in MODEL_ONLY_TOOLS (they produce blocking confirmation cards)', () => {
    for (const name of GROUP_LEADER_TOOLS) expect(MODEL_ONLY_TOOLS.has(name)).toBe(true);
  });
});

describe('propose_profile_change: turn-branch target validation (P2-1)', () => {
  function proposeTool(submit: MemoryToolFacade['submitProfileChange']) {
    const tools = buildMemoryTools({
      identity: identity('turn'),
      memory: { submitProfileChange: submit } as MemoryToolFacade,
    });
    return tools.find((tool) => tool.name === 'propose_profile_change')!;
  }

  const changes = [{ field: 'persona.tone', value: '更简洁' }];

  it('forwards bot_id and waits for async validation; rejects map to tool error codes', async () => {
    let seen: string | undefined;
    let settled = false;
    const tool = proposeTool(async (_ident, _changes, _reason, targetBotId) => {
      seen = targetBotId;
      await Promise.resolve();
      settled = true;
      throw new AppError(
        'INVALID_INPUT',
        '只能修改自己的 Profile，或管理本分组成员（分组负责人 / 管家）',
      );
    });
    const result = await tool.execute({ changes, reason: '跨成员', bot_id: ' bot_peer ' }, ctx);
    expect(settled).toBe(true);
    expect(seen).toBe('bot_peer');
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(String(result.content)).toContain('只能修改自己的 Profile');
  });

  it('maps NOT_FOUND to NOT_FOUND and treats a sync void facade as submitted', async () => {
    const notFoundTool = proposeTool(() => {
      throw new AppError('NOT_FOUND', '员工 bot_missing 不存在或已删除');
    });
    expect(
      await notFoundTool.execute({ changes, reason: '不存在', bot_id: 'bot_missing' }, ctx),
    ).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });

    let called = false;
    const okTool = proposeTool(() => {
      called = true;
    });
    const ok = await okTool.execute({ changes, reason: '自己改自己' }, ctx);
    expect(called).toBe(true);
    expect(ok).toMatchObject({ ok: true });
  });
});
