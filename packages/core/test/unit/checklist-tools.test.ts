import { describe, expect, it } from 'vitest';
import { validateToolArguments } from '@earendil-works/pi-ai';
import {
  AppError,
  botProfileSchema,
  type Bot,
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
  state: { items: ChecklistItem[] };
}

function makeRig(initial: ChecklistItem[] = []): Rig {
  const calls: Rig['calls'] = [];
  const state = { items: [...initial] };
  const find = (id: string): ChecklistItem => {
    const found = state.items.find((entry) => entry.id === id);
    if (found === undefined) throw new AppError('NOT_FOUND', `待办 ${id} 不存在`);
    return found;
  };
  const facade: ChecklistToolFacade = {
    list: async (filter) => {
      calls.push({ method: 'list', args: [filter] });
      return state.items.filter((entry) => {
        if (filter.status === 'open' && entry.done) return false;
        if (filter.status === 'done' && !entry.done) return false;
        return true;
      });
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
    update: async (id, patch, ownerPrincipalId) => {
      calls.push({ method: 'update', args: [id, patch, ownerPrincipalId ?? null] });
      const current = find(id);
      const updated = { ...current, ...patch };
      state.items = state.items.map((entry) => (entry.id === id ? updated : entry));
      return updated;
    },
    setDone: async (id, done, ownerPrincipalId) => {
      calls.push({ method: 'setDone', args: [id, done, ownerPrincipalId ?? null] });
      const current = find(id);
      const updated = { ...current, done, doneAt: done ? NOW : null };
      state.items = state.items.map((entry) => (entry.id === id ? updated : entry));
      return updated;
    },
    delete: async (id, ownerPrincipalId) => {
      calls.push({ method: 'delete', args: [id, ownerPrincipalId ?? null] });
      const current = find(id);
      state.items = state.items.filter((entry) => entry.id !== id);
      return current;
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
  it('registers five tools for every bot with the documented names', () => {
    const rig = makeRig();
    expect(toolsFor(rig).map((tool) => tool.name)).toEqual([
      'checklist_list',
      'checklist_add',
      'checklist_update',
      'checklist_set_done',
      'checklist_delete',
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
  });

  it('classifies effects and external read-only / destructive annotations', () => {
    for (const name of [
      'checklist_list',
      'checklist_add',
      'checklist_update',
      'checklist_set_done',
      'checklist_delete',
    ]) {
      expect(CLASSIFIED_BUILTIN_TOOLS).toContain(name);
    }
    expect(effectClassOf('checklist_list', {})).toBe('none');
    expect(effectClassOf('checklist_add', {})).toBe('local');
    expect(effectClassOf('checklist_update', {})).toBe('local');
    expect(effectClassOf('checklist_set_done', {})).toBe('local');
    expect(effectClassOf('checklist_delete', {})).toBe('local');
    expect(READ_ONLY_TOOLS.has('checklist_list')).toBe(true);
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
    expect(all.content).toContain('Bot 创建');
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

  it('checklist_update / checklist_set_done / checklist_delete forward to the facade', async () => {
    const rig = makeRig([item({ id: 'chk_1', title: '旧' })]);
    const updated = await call(rig, 'checklist_update', { id: 'chk_1', title: '新' });
    expect(updated).toMatchObject({ ok: true });
    expect(updated.content).toContain('已更新待办');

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
      ],
    });
    expect(withTools).toContain('<checklist_rules>');
    expect(withTools).toContain('工作台左侧');
    expect(withTools).toContain('checklist_add');
    expect(withTools).toContain('checklist_set_done');
    expect(withTools).toContain('需要用户本人配合、确认或后续处理');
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
