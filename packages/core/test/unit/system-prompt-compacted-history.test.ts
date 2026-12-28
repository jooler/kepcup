import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildAgentSessionPrompt,
  buildSystemPrompt,
  type SystemPromptInput,
} from '../../src/agent/context/system-prompt.js';
import { buildConversationContext } from '../../src/agent/context/conversation.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * D151 P3「反查与提示词」：上下文被压缩过（有 `<summary>` / 压缩区间）时，回答
 * 历史细节前先 `search_messages` / `get_messages_around` 取原文，不凭摘要编造。
 *
 * 验收口径：
 * - 内置对话轮与任务轮**同源**注入（同一段静态文案，逐字节相同）；
 * - 规则是静态文案（不进 `<run_context>`，两次构建相等，不随易变输入变化）；
 * - 两个工具没有同时注册（宿主策略拒掉任一 / 直接调用不传开关）时不注入，
 *   提示词不点名不存在的工具；
 * - ACP 路径按 `AgentPromptTools.toolNames` 判定，工具名映射成 Agent 的写法；
 * - 工具面没有变化（没有新增反查 / 压缩工具）。
 */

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
  };
}

function prompt(loop: 'turn' | 'task', overrides: Partial<SystemPromptInput> = {}): string {
  return buildSystemPrompt({
    loop,
    bot: bot(),
    conversation: conversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
    ...overrides,
  });
}

function sectionBody(text: string, tag: string): string {
  const start = text.indexOf(`<${tag}>`);
  const end = text.indexOf(`</${tag}>`);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start + tag.length + 2, end);
}

describe('<compacted_history>（D151 P3）', () => {
  it('对话轮与任务轮都注入，且是同一份静态文案', () => {
    const turn = prompt('turn', { hasMessageLookupTools: true });
    const task = prompt('task', { hasMessageLookupTools: true });
    for (const text of [turn, task]) {
      expect(text.match(/<compacted_history>/g)).toHaveLength(1);
      expect(text.match(/<\/compacted_history>/g)).toHaveLength(1);
    }
    expect(sectionBody(turn, 'compacted_history')).toBe(sectionBody(task, 'compacted_history'));
  });

  it('写清触发条件：<summary> / 压缩区间；先反查原文，不凭摘要编造', () => {
    const body = sectionBody(prompt('task', { hasMessageLookupTools: true }), 'compacted_history');
    expect(body).toContain('<summary>');
    expect(body).toContain('压缩区间');
    expect(body).toContain('摘要只是线索');
    expect(body).toContain('先用 search_messages 或 get_messages_around 取回原文核对');
    expect(body).toContain('不要凭摘要改写或编造');
  });

  it('优先用摘要 / 覆盖区间里的消息 id 走 get_messages_around', () => {
    const body = sectionBody(prompt('turn', { hasMessageLookupTools: true }), 'compacted_history');
    expect(body).toContain('msg_…');
    expect(body).toContain('优先用 get_messages_around 按 id');
  });

  it('写清能力边界：search 默认 20 / 硬顶 50 / 按查看方过滤，around 前后各 ≤20，非字面全历史', () => {
    const body = sectionBody(prompt('turn', { hasMessageLookupTools: true }), 'compacted_history');
    expect(body).toContain('默认返回 20 条');
    expect(body).toContain('最多 50 条');
    expect(body).toContain('可见的消息');
    expect(body).toContain('前后各 ≤20 条');
    expect(body).toContain('同样只含可见消息');
    expect(body).toContain('不是字面意义的全量历史');
    expect(body).toContain('查不到就如实说没找到');
  });

  it('规则位置稳定：在 </notes> 之后、<identity> 之前，不进 <run_context>', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop, { hasMessageLookupTools: true, promptCacheStability: true });
      expect(text.indexOf('<compacted_history>')).toBeGreaterThan(text.indexOf('</notes>'));
      expect(text.indexOf('<compacted_history>')).toBeLessThan(text.indexOf('<identity>'));
      expect(text).not.toContain('<run_context>');
      expect(text.includes('\n\n\n')).toBe(false);
    }
  });

  it('规则静态：易变输入 / 时间变化时两次构建逐字节相等（P0.5 前缀稳定）', () => {
    const input = {
      hasMessageLookupTools: true,
      promptCacheStability: true,
      myState: '进行中：发布 v0.6.10',
      relevantMemories: '- [mem_1] 用户喜欢猫',
      workdir: '路径：/repo\nGit 状态：干净',
    };
    const first = prompt('turn', input);
    const second = prompt('turn', {
      ...input,
      now: new Date('2026-09-29T08:00:37Z'),
      myState: '进行中：发布 v0.6.11',
      relevantMemories: '- [mem_2] 用户养了狗',
      workdir: '路径：/repo\nGit 状态：2 个未提交文件',
    });
    expect(second).toBe(first);
    expect(first).toContain('<compacted_history>');
  });

  it('工具缺失 / 不传开关：不注入，不点名不存在的工具（逐字节现状）', () => {
    for (const loop of ['turn', 'task'] as const) {
      const omitted = prompt(loop);
      expect(omitted).not.toContain('<compacted_history>');
      expect(omitted).not.toContain('search_messages');
      expect(omitted).not.toContain('get_messages_around');
      // 显式 false 与不传等价：直接调用方的字节保持不变。
      expect(prompt(loop, { hasMessageLookupTools: false })).toBe(omitted);
    }
  });
});

describe('ACP 会话提示词：<compacted_history> 按工具面判定', () => {
  const toolsFor = (toolNames: string[]) => ({
    toolNames,
    nativeCapabilities: {},
    toolName: (tool: string) => `mcp__kepcup__${tool}`,
  });
  const promptFor = (toolNames: string[]) =>
    buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation(),
      tools: toolsFor(toolNames),
    });

  it('两个工具都注入：规则出现，工具名用 Agent 的写法', () => {
    const text = promptFor(['send_message', 'search_messages', 'get_messages_around']);
    expect(text.match(/<compacted_history>/g)).toHaveLength(1);
    const body = sectionBody(text, 'compacted_history');
    expect(body).toContain('mcp__kepcup__search_messages');
    expect(body).toContain('mcp__kepcup__get_messages_around');
    // 映射后不再残留宿主裸名（否则 Agent 会照着一个不存在的工具名调用）。
    expect(body).not.toMatch(/(?<![A-Za-z0-9_])search_messages(?![A-Za-z0-9_])/);
    expect(body).not.toMatch(/(?<![A-Za-z0-9_])get_messages_around(?![A-Za-z0-9_])/);
    expect(body).toContain('不是字面意义的全量历史');
  });

  it('位置：<file_handling> 之后、<host_rules> / <identity> 之前', () => {
    const text = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation(),
      tools: toolsFor(['send_message', 'search_messages', 'get_messages_around']),
      hostRules: '宿主规则',
    });
    const start = text.indexOf('<compacted_history>');
    expect(start).toBeGreaterThan(text.indexOf('</file_handling>'));
    expect(start).toBeLessThan(text.indexOf('<host_rules>'));
    expect(start).toBeLessThan(text.indexOf('<identity>'));
  });

  it('只注入其中一个：整段不出现（不点名不存在的工具）', () => {
    for (const toolNames of [
      ['send_message', 'search_messages'],
      ['send_message', 'get_messages_around'],
      ['send_message'],
    ]) {
      const text = promptFor(toolNames);
      expect(text).not.toContain('<compacted_history>');
      expect(text).not.toContain('mcp__kepcup__search_messages');
      expect(text).not.toContain('mcp__kepcup__get_messages_around');
    }
  });
});

describe('<summary> 元信息行与工具面同口径（D151 P3 交叉修复）', () => {
  const renderOptions = {
    selfBotId: null,
    timeZone: 'Asia/Shanghai',
    botNames: new Map<string, string>(),
  };
  const range = { startMessageId: 'msg_a', endMessageId: 'msg_b' };
  const context = (input: {
    summaryRange?: { startMessageId: string; endMessageId: string } | null;
    messageLookupTools?: boolean;
  }) =>
    buildConversationContext({
      summary: '早前聊过发布计划',
      summaryRange: range,
      recent: [],
      options: renderOptions,
      ...input,
    });

  it('缺省 / 显式可用：保持 P2 的逐字节元信息行', () => {
    for (const text of [context({}), context({ messageLookupTools: true })]) {
      expect(text).toContain(
        '（以上摘要本次新增覆盖 msg_a..msg_b；更早的细节可用 search_messages / get_messages_around 按 id 查原文）',
      );
    }
    expect(context({ summaryRange: null })).toContain(
      '（以上是此前对话的摘要；更早的细节可用 search_messages / get_messages_around 反查）',
    );
  });

  it('工具不可用：元信息行不点名工具、不承诺可查', () => {
    const ranged = context({ messageLookupTools: false });
    expect(ranged).toContain('（以上摘要本次新增覆盖 msg_a..msg_b）');
    expect(ranged).not.toContain('search_messages');
    expect(ranged).not.toContain('get_messages_around');

    const mirror = context({ summaryRange: null, messageLookupTools: false });
    expect(mirror).toContain('（以上是此前对话的摘要）');
    expect(mirror).not.toContain('search_messages');
    expect(mirror).not.toContain('get_messages_around');
  });
});

describe('工具面未变化（D151 P3 验收）', () => {
  const BASE = { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1' } as const;
  const turn: RunIdentity = { ...BASE, loopType: 'turn' };
  const task: RunIdentity = { ...BASE, loopType: 'task' };

  function deps(): ResponseToolDeps {
    return {
      messages: {},
      attachments: {},
      runs: {},
      secrets: { redact: (text: string) => text },
      renderOptions: {},
      gateway: {
        writeDenial: () => null,
        readOnlyDownloadsDir: () => '/tmp/none-downloads',
        egressCheck: async () => null,
      } as unknown as ResponseToolDeps['gateway'],
      workspacePath: '/tmp/none',
      workdirPath: null,
      workdirs: {} as ResponseToolDeps['workdirs'],
      network: { mode: 'none', allowDomains: [] },
      fsState: {} as ResponseToolDeps['fsState'],
      onBotMessage: () => {},
      environment: {} as ResponseToolDeps['environment'],
      subagent: {
        delegate: async () => ({ ok: true, content: '' }),
        collect: async () => ({ ok: true, content: '' }),
        abortSubRun: () => false,
        release: async () => {},
      } as unknown as ResponseToolDeps['subagent'],
    } as unknown as ResponseToolDeps;
  }

  it('两个消息查询工具各只有一个，描述未改，且没有新增压缩 / 反查工具', async () => {
    for (const identity of [turn, task]) {
      const tools = await buildResponseTools({ identity, deps: deps() });
      const names = tools.map((tool) => tool.name);
      expect(names.filter((name) => name === 'search_messages')).toHaveLength(1);
      expect(names.filter((name) => name === 'get_messages_around')).toHaveLength(1);
      expect(names.filter((name) => /compaction/i.test(name))).toEqual([]);
      expect(names).not.toContain('list_conversation_compactions');
      // 2026-12-28：独立主体跨对话读取上线后，两个反查工具的描述改为说明
      // `conversation_id` 可读本 Bot 参与的其他对话（仍不新增压缩 / 反查工具）。
      const descriptions = new Map(tools.map((tool) => [tool.name, tool.description]));
      const searchDescription = descriptions.get('search_messages') ?? '';
      expect(searchDescription).toContain('按关键词搜索');
      expect(searchDescription).toContain('conversation_id');
      expect(searchDescription).toContain('list_my_conversations');
      const aroundDescription = descriptions.get('get_messages_around') ?? '';
      expect(aroundDescription).toContain('获取某条消息前后各 N 条消息（N ≤ 20），用于了解上下文');
      expect(aroundDescription).toContain('conversation_id');
      expect(aroundDescription).toContain('你参与');
    }
  });
});
