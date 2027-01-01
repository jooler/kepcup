import { describe, expect, it } from 'vitest';
import { validateToolArguments } from '@earendil-works/pi-ai';
import {
  AppError,
  botProfileSchema,
  type Bot,
  type ChecklistFeedback,
  type ChecklistItem,
  type Conversation,
} from '@kepcup/shared';
import { buildChecklistTools, type ChecklistToolFacade } from '../../src/tools/checklist-tools.js';
import { buildSystemPrompt } from '../../src/agent/context/system-prompt.js';
import { CLASSIFIED_BUILTIN_TOOLS, effectClassOf } from '../../src/agent/effects/classify.js';
import { READ_ONLY_TOOLS, toolAnnotations } from '../../src/agent/external/capabilities.js';

/**
 * 工作台待办清单工具（所有 Bot、对话轮与任务轮）：参数校验、facade 调用（来源 / botId /
 * 主体归属）、<untrusted> 包裹、错误映射，以及 <checklist_rules> 提示词段按工具面门控。
 */

const NOW = 1_760_000_000_000;

function item(overrides: Partial<ChecklistItem> = {}): ChecklistItem {
  return {
    id: 'chk_1',
    title: '确认报销单',
    notes: '',
    done: false,
    doneAt: null,
    source: 'user',
    botId: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

interface Rig {
  facade: ChecklistToolFacade;
  calls: Array<{ method: string; args: unknown[] }>;
  state: { items: ChecklistItem[]; feedback: ChecklistFeedback[] };
}

function makeRig(initial: ChecklistItem[] = []): Rig {
  const calls: Rig['calls'] = [];
  const state: Rig['state'] = { items: [...initial], feedback: [] };
  const find = (id: string): ChecklistItem => {
    const found = state.items.find((entry) => entry.id === id);
    if (found === undefined) throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    return found;
  };
  const assertCreator = (entry: ChecklistItem, botId: string): void => {
    if (entry.source !== 'bot' || entry.botId !== botId) {
      throw new AppError('FORBIDDEN', '只有创建者可以修改，其他人可以写反馈');
    }
  };
  const facade: ChecklistToolFacade = {
    list: async (filter) => {
      calls.push({ method: 'list', args: [filter] });
      return state.items
        .filter((entry) => {
          if (filter.status === 'open' && entry.done) return false;
          if (filter.status === 'done' && !entry.done) return false;
          return true;
        })
        .map((entry) => ({
          ...entry,
          feedbackCount: state.feedback.filter((f) => f.itemId === entry.id).length,
        }));
    },
    create: async (input) => {
      calls.push({ method: 'create', args: [input] });
      const created = item({
        id: `chk_${state.items.length + 1}`,
        title: input.title,
        notes: input.notes ?? '',
        source: input.source,
        botId: input.source === 'bot' ? input.botId : null,
      });
      state.items.push(created);
      return created;
    },
    update: async (id, patch, caller) => {
      calls.push({ method: 'update', args: [id, patch, caller] });
      const current = find(id);
      assertCreator(current, caller.botId);
      const updated = { ...current, ...patch };
      state.items = state.items.map((entry) => (entry.id === id ? updated : entry));
      return updated;
    },
    setDone: async (id, done, caller) => {
      calls.push({ method: 'setDone', args: [id, done, caller] });
      const current = find(id);
      assertCreator(current, caller.botId);
      const updated = { ...current, done, doneAt: done ? NOW : null };
      state.items = state.items.map((entry) => (entry.id === id ? updated : entry));
      return updated;
    },
    delete: async (id, caller) => {
      calls.push({ method: 'delete', args: [id, caller] });
      const current = find(id);
      assertCreator(current, caller.botId);
      state.items = state.items.filter((entry) => entry.id !== id);
      state.feedback = state.feedback.filter((entry) => entry.itemId !== id);
      return current;
    },
    listFeedback: async (itemId, ownerPrincipalId) => {
      calls.push({ method: 'listFeedback', args: [itemId, ownerPrincipalId ?? null] });
      find(itemId);
      return state.feedback.filter((entry) => entry.itemId === itemId);
    },
    addFeedback: async (itemId, content, caller) => {
      calls.push({ method: 'addFeedback', args: [itemId, content, caller] });
      const current = find(itemId);
      const feedback: ChecklistFeedback = {
        id: `chkf_${state.feedback.length + 1}`,
        itemId,
        content: content.trim(),
        authorSource: 'bot',
        authorBotId: caller.botId,
        createdAt: NOW,
      };
      state.feedback.push(feedback);
      const notified =
        current.source === 'bot' && current.botId !== null && current.botId !== caller.botId;
      return { feedback, notified };
    },
  };
  return { facade, calls, state };
}

function toolsFor(rig: Rig, options: { botId?: string | null; principalId?: string | null } = {}) {
  return buildChecklistTools({
    identity: {
      runId: 'run_1',
      botId: options.botId === undefined ? 'bot_dev' : options.botId,
      conversationId: 'conv_1',
      loopType: 'turn',
    },
    checklist: rig.facade,
    ...(options.principalId !== undefined ? { principalId: options.principalId } : {}),
  });
}

async function call(
  rig: Rig,
  name: string,
  params: unknown,
  options: { botId?: string | null; principalId?: string | null } = {},
) {
  const tool = toolsFor(rig, options).find((entry) => entry.name === name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.execute(
    params as never,
    { identity: { botId: options.botId ?? 'bot_dev' } } as never,
  );
}

function validate(tool: ReturnType<typeof toolsFor>[number], args: unknown): () => unknown {
  return () =>
    validateToolArguments(
      tool as never,
      {
        type: 'toolCall',
        id: 'call_1',
        name: tool.name,
        arguments: args,
      } as never,
    );
}

describe('checklist tools registry', () => {
  it('registers seven tools for every bot with the documented names', () => {
    const rig = makeRig();
    expect(toolsFor(rig).map((tool) => tool.name)).toEqual([
      'checklist_list',
      'checklist_add',
      'checklist_update',
      'checklist_set_done',
      'checklist_delete',
      'checklist_list_feedback',
      'checklist_add_feedback',
    ]);
  });

  it('validates required parameters through the tool schema', () => {
    const tools = toolsFor(makeRig());
    const add = tools.find((tool) => tool.name === 'checklist_add')!;
    expect(validate(add, {})).toThrow();
    expect(validate(add, { title: 'ok' })).not.toThrow();
    const setDone = tools.find((tool) => tool.name === 'checklist_set_done')!;
    expect(validate(setDone, { id: 'chk_1' })).toThrow();
    expect(validate(setDone, { id: 'chk_1', done: true })).not.toThrow();
    const update = tools.find((tool) => tool.name === 'checklist_update')!;
    expect(validate(update, { id: 'chk_1' })).not.toThrow();
    const addFeedback = tools.find((tool) => tool.name === 'checklist_add_feedback')!;
    expect(validate(addFeedback, { id: 'chk_1' })).toThrow();
    expect(validate(addFeedback, { id: 'chk_1', content: '反馈' })).not.toThrow();
    const listFeedback = tools.find((tool) => tool.name === 'checklist_list_feedback')!;
    expect(validate(listFeedback, {})).toThrow();
    expect(validate(listFeedback, { id: 'chk_1' })).not.toThrow();
  });

  it('classifies effects and external read-only / destructive annotations', () => {
    for (const name of [
      'checklist_list',
      'checklist_add',
      'checklist_update',
      'checklist_set_done',
      'checklist_delete',
      'checklist_list_feedback',
      'checklist_add_feedback',
    ]) {
      expect(CLASSIFIED_BUILTIN_TOOLS).toContain(name);
    }
    expect(effectClassOf('checklist_list', {})).toBe('none');
    expect(effectClassOf('checklist_add', {})).toBe('local');
    expect(effectClassOf('checklist_update', {})).toBe('local');
    expect(effectClassOf('checklist_set_done', {})).toBe('local');
    expect(effectClassOf('checklist_delete', {})).toBe('local');
    expect(effectClassOf('checklist_list_feedback', {})).toBe('none');
    expect(effectClassOf('checklist_add_feedback', {})).toBe('local');
    expect(READ_ONLY_TOOLS.has('checklist_list')).toBe(true);
    expect(READ_ONLY_TOOLS.has('checklist_list_feedback')).toBe(true);
    expect(toolAnnotations('checklist_list').readOnlyHint).toBe(true);
    expect(toolAnnotations('checklist_delete')).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
    });
  });
});

describe('checklist tools behavior', () => {
  it('checklist_add creates a bot item attributed to the running bot and principal', async () => {
    const rig = makeRig();
    const result = await call(
      rig,
      'checklist_add',
      { title: '确认报销单', notes: '财务已发邮件' },
      { principalId: 'prf_a' },
    );
    expect(result).toMatchObject({ ok: true });
    expect(result.content).toContain('已添加待办');
    expect(rig.calls).toEqual([
      {
        method: 'create',
        args: [
          {
            title: '确认报销单',
            notes: '财务已发邮件',
            source: 'bot',
            botId: 'bot_dev',
            ownerPrincipalId: 'prf_a',
          },
        ],
      },
    ]);
  });

  it('checklist_add without a bot identity is rejected and does not write', async () => {
    const rig = makeRig();
    const result = await call(rig, 'checklist_add', { title: 'x' }, { botId: null });
    expect(result).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
    expect(rig.calls).toEqual([]);
  });

  it('checklist_list wraps the items in <untrusted>, honors status / limit and reports truncation', async () => {
    const rig = makeRig([
      item({ id: 'chk_1', title: '交水费', source: 'bot', botId: 'bot_dev' }),
      item({ id: 'chk_2', title: '取快递', done: true, doneAt: NOW }),
      item({ id: 'chk_3', title: '写周报', notes: '周五前' }),
    ]);
    const all = await call(rig, 'checklist_list', {});
    expect(all.ok).toBe(true);
    expect(all.content).toContain('共 3 条待办');
    expect(all.content).toContain('<untrusted>');
    expect(all.content).toContain('</untrusted>');
    expect(all.content).toContain('[chk_1]');
    expect(all.content).toContain('未完成');
    expect(all.content).toContain('已完成');
    expect(all.content).toContain('你创建');
    expect(all.content).toContain('用户创建');

    const open = await call(rig, 'checklist_list', { status: 'open', limit: 1 });
    expect(open.content).toContain('共 2 条待办，显示前 1 条');
    expect(open.content).toContain('[chk_1]');
    expect(open.content).not.toContain('[chk_3]');

    const done = await call(rig, 'checklist_list', { status: 'done' });
    expect(done.content).toContain('[chk_2]');
    expect(done.content).not.toContain('[chk_1]');

    const bad = await call(rig, 'checklist_list', { status: 'bogus' });
    expect(bad).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });

  it('rejects a non-string or overlong query instead of discarding it quietly', async () => {
    const rig = makeRig();
    expect(await call(rig, 'checklist_list', { query: 123 })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(await call(rig, 'checklist_list', { query: 'x'.repeat(201) })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(rig.calls).toEqual([]);
  });

  it('checklist_list reports an empty list and passes query / principal through', async () => {
    const rig = makeRig();
    const empty = await call(rig, 'checklist_list', {}, { principalId: 'prf_a' });
    expect(empty).toEqual({ ok: true, content: '待办清单是空的（没有符合条件的待办）。' });
    expect(rig.calls[0]).toEqual({
      method: 'list',
      args: [{ status: 'all', ownerPrincipalId: 'prf_a' }],
    });
    await call(rig, 'checklist_list', { query: '水费' });
    expect(rig.calls[1]).toEqual({ method: 'list', args: [{ status: 'all', query: '水费' }] });
  });

  it('checklist_update / checklist_set_done / checklist_delete forward to the facade for own items', async () => {
    const rig = makeRig([item({ id: 'chk_1', title: '旧', source: 'bot', botId: 'bot_dev' })]);
    const updated = await call(
      rig,
      'checklist_update',
      { id: 'chk_1', title: '新' },
      { principalId: 'prf_a' },
    );
    expect(updated).toMatchObject({ ok: true });
    expect(updated.content).toContain('已更新待办');
    expect(rig.calls[0]).toEqual({
      method: 'update',
      args: ['chk_1', { title: '新' }, { botId: 'bot_dev', ownerPrincipalId: 'prf_a' }],
    });

    const emptyPatch = await call(rig, 'checklist_update', { id: 'chk_1' });
    expect(emptyPatch).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });

    const done = await call(rig, 'checklist_set_done', { id: 'chk_1', done: true });
    expect(done.content).toContain('标为已完成');
    const reopened = await call(rig, 'checklist_set_done', { id: 'chk_1', done: false });
    expect(reopened.content).toContain('重新打开');

    const removed = await call(rig, 'checklist_delete', { id: 'chk_1' });
    expect(removed.content).toContain('已删除待办');
    expect(rig.state.items).toEqual([]);

    const missing = await call(rig, 'checklist_delete', { id: 'chk_1' });
    expect(missing).toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
  });

  it('rejects edits on items the bot did not create (FORBIDDEN surfaces to the model)', async () => {
    const rig = makeRig([
      item({ id: 'chk_user', title: '用户待办', source: 'user' }),
      item({ id: 'chk_other', title: '别的 Bot 待办', source: 'bot', botId: 'bot_other' }),
    ]);
    for (const [name, params] of [
      ['checklist_update', { id: 'chk_user', title: '改' }],
      ['checklist_set_done', { id: 'chk_user', done: true }],
      ['checklist_delete', { id: 'chk_user' }],
      ['checklist_update', { id: 'chk_other', title: '改' }],
      ['checklist_set_done', { id: 'chk_other', done: true }],
      ['checklist_delete', { id: 'chk_other' }],
    ] as const) {
      const result = await call(rig, name, params);
      expect(result).toMatchObject({ ok: false, errorCode: 'FORBIDDEN' });
      expect(result.content).toContain('只有创建者可以修改');
    }
    expect(rig.state.items).toHaveLength(2);
  });

  it('checklist_list marks own / other-bot items and shows feedbackCount', async () => {
    const rig = makeRig([
      item({ id: 'chk_1', title: '自己', source: 'bot', botId: 'bot_dev' }),
      item({ id: 'chk_2', title: '别人', source: 'bot', botId: 'bot_other' }),
    ]);
    await call(rig, 'checklist_add_feedback', { id: 'chk_1', content: '一条反馈' });
    const listed = await call(rig, 'checklist_list', {});
    expect(listed.content).toContain('你创建');
    expect(listed.content).toContain('数字员工创建（bot_other）');
    expect(listed.content).toContain('反馈 1');
  });

  it('checklist_add_feedback attributes to the running bot and reports notification', async () => {
    const rig = makeRig([
      item({ id: 'chk_user', title: '用户待办', source: 'user' }),
      item({ id: 'chk_other', title: '别的 Bot 待办', source: 'bot', botId: 'bot_other' }),
    ]);
    const onUser = await call(rig, 'checklist_add_feedback', {
      id: 'chk_user',
      content: '  用户看看  ',
    });
    expect(onUser).toMatchObject({ ok: true });
    expect(onUser.content).toContain('已给待办（id：chk_user）写反馈');
    expect(onUser.content).not.toContain('已通知待办作者');
    expect(rig.calls[0]).toEqual({
      method: 'addFeedback',
      args: ['chk_user', '  用户看看  ', { botId: 'bot_dev' }],
    });

    const onOther = await call(rig, 'checklist_add_feedback', {
      id: 'chk_other',
      content: '请看一下',
    });
    expect(onOther).toMatchObject({ ok: true });
    expect(onOther.content).toContain('已通知待办作者');
    expect(rig.state.feedback.at(-1)).toMatchObject({
      itemId: 'chk_other',
      authorSource: 'bot',
      authorBotId: 'bot_dev',
    });

    expect(
      await call(rig, 'checklist_add_feedback', { id: 'chk_user', content: '  ' }),
    ).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
    expect(
      await call(rig, 'checklist_add_feedback', { id: 'chk_missing', content: 'x' }),
    ).toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
    });
    expect(
      await call(rig, 'checklist_add_feedback', { id: 'chk_user', content: 'x' }, { botId: null }),
    ).toMatchObject({ ok: false, errorCode: 'INVALID_INPUT' });
  });

  it('checklist_list_feedback wraps entries in <untrusted> and reports empty threads', async () => {
    const rig = makeRig([item({ id: 'chk_1', title: '待办', source: 'bot', botId: 'bot_other' })]);
    const empty = await call(rig, 'checklist_list_feedback', { id: 'chk_1' });
    expect(empty).toEqual({ ok: true, content: '待办（id：chk_1）还没有反馈。' });
    await call(rig, 'checklist_add_feedback', { id: 'chk_1', content: '请尽快处理' });
    const listed = await call(rig, 'checklist_list_feedback', { id: 'chk_1' });
    expect(listed).toMatchObject({ ok: true });
    expect(listed.content).toContain('共 1 条反馈');
    expect(listed.content).toContain('<untrusted>');
    expect(listed.content).toContain('数字员工 bot_dev');
    expect(listed.content).toContain('请尽快处理');
  });
});

describe('<checklist_rules>（按工具面门控）', () => {
  function bot(): Bot {
    return {
      id: 'bot_1',
      name: '助手',
      avatar: null,
      bio: '',
      profile: botProfileSchema.parse({
        identity: { name: '助手', bio: '' },
        persona: { personality: '' },
        role: { expertise: '' },
        boundaries: [],
        runtime: { model: '', light_model: '' },
      }),
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
    };
  }

  function conversation(): Conversation {
    return {
      id: 'conv_1',
      type: 'direct',
      title: '助手',
      directBotId: 'bot_1',
      leadBotId: null,
      parentProjectId: null,
      cardTodoId: null,
      workdirId: null,
      readOnly: false,
      summary: null,
      summaryUptoSeq: 0,
      lastSeq: 0,
      lastReadSeq: 0,
      lastMessageAt: null,
      createdAt: 0,
    } as unknown as Conversation;
  }

  it('is omitted without checklist tools and present when they are injected', () => {
    const base = buildSystemPrompt({
      loop: 'task',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
    });
    expect(base).not.toContain('<checklist_rules>');

    const withoutTools = buildSystemPrompt({
      loop: 'task',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      availableToolNames: ['read', 'write'],
    });
    expect(withoutTools).not.toContain('<checklist_rules>');

    const withTools = buildSystemPrompt({
      loop: 'turn',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      availableToolNames: [
        'checklist_list',
        'checklist_add',
        'checklist_update',
        'checklist_set_done',
        'checklist_delete',
        'checklist_list_feedback',
        'checklist_add_feedback',
      ],
    });
    expect(withTools).toContain('<checklist_rules>');
    expect(withTools).toContain('工作台左侧');
    expect(withTools).toContain('checklist_add');
    expect(withTools).toContain('checklist_set_done');
    expect(withTools).toContain('需要用户本人配合、确认或后续处理');
    expect(withTools).toContain('作者权限');
    expect(withTools).toContain('checklist_add_feedback');
    expect(withTools).toContain('checklist_list_feedback');
    // 普通 Bot 没有事项工具：不点名 create_todo。
    expect(withTools).not.toContain('create_todo 建事项');
  });

  it('mentions 事项 only when the bot also has create_todo', () => {
    const butler = buildSystemPrompt({
      loop: 'turn',
      bot: bot(),
      conversation: conversation(),
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      availableToolNames: ['checklist_list', 'checklist_add', 'create_todo'],
    });
    expect(butler).toContain('<checklist_rules>');
    expect(butler).toContain('create_todo 建事项');
  });
});
