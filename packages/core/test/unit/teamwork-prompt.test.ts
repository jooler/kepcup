import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildAgentSessionPrompt,
  buildSystemPrompt,
  type SystemPromptInput,
} from '../../src/agent/context/system-prompt.js';

/**
 * 用户 2026-12-30 要求：全局提示词里简短组装一份团队成员说明，鼓励数字员工之间
 * 主动、合理地分工协作，同时提醒只有「交给其他员工执行更合适」时才发起协作 / 委托，
 * 不能刻意把任务外发。
 *
 * 验收口径：
 * - `<teamwork_rules>` 在对话轮与任务轮都注入（访谈期间不注入），ACP 路径不注入；
 * - 协作渠道按实际工具面（`availableToolNames`）+ 会话类型生成，不点名本轮没有、
 *   或宿主执行层会拒绝的工具：委派 / 代发只在 `direct` 算渠道；`bot_direct` 与
 *   `card` 无论 facade 是否注册都只列 `message_bot` / `propose_handover`；
 *   后台对话轮裁掉全部跨员工工具；项目组里优先 @ 成员；
 * - `list_bots` / `delegate_task` 同样按工具面门控；
 * - 分工引导按轮次拆文案：任务轮不出「主动发起协作或委托 / 不要自己硬做」；
 * - 位置在 `<self_management>` / `<background_context>` 之后、`<user_profile>` 之前；
 * - 不引入多余空行。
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

function conversation(type: Conversation['type'] = 'direct'): Conversation {
  return {
    id: type === 'bot_direct' ? 'conv_pair_1' : 'conv_1',
    type,
    title: type === 'project' ? '项目组' : null,
    directBotId: type === 'direct' ? 'bot_1' : null,
    leadBotId: type === 'project' ? 'bot_1' : null,
    parentProjectId: null,
    cardTodoId: null,
    ...(type === 'bot_direct'
      ? { fromBotId: 'bot_a', toBotId: 'bot_b', pairKey: 'owner:|bot_a:bot_b' }
      : {}),
    workdirId: null,
    readOnly: false,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 0,
  } as Conversation;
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
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf(`</${tag}>`, start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start + tag.length + 2, end);
}

const TURN_UNAVAILABLE_IN_TASK = [
  'delegate_to_bot',
  'message_bot',
  'relay_to_bot',
  'propose_handover',
  'mention_bot_ids',
] as const;

const FULL_TURN_TOOLS = [
  'send_message',
  'message_bot',
  'delegate_to_bot',
  'relay_to_bot',
  'propose_handover',
  'list_bots',
] as const;

const CHAT_ONLY_TURN_TOOLS = [
  'send_message',
  'message_bot',
  'propose_handover',
  'list_bots',
] as const;

describe('<teamwork_rules>（成员说明与协作分工）', () => {
  it('对话轮与任务轮都注入一次：成员说明 + 合理分工 + 不刻意外发的边界', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop);
      expect(text.match(/<teamwork_rules>/g)).toHaveLength(1);
      const body = sectionBody(text, 'teamwork_rules');
      // 成员说明：团队一员 + list_bots 查名片 + 不凭记忆编造。
      expect(body).toContain('你是数字员工团队中的一员');
      expect(body).toContain('list_bots');
      expect(body).toContain('凭记忆编造 bot_id 或职责');
      expect(body).toContain('各有专长');
      // 鼓励合理的分工协作。
      expect(body).toContain('鼓励');
      expect(body).toContain('更适合其他员工');
      expect(body).toContain('专长');
      // 边界：只有更合适才发起 / 提出，不为了分工而分工，不刻意外发。
      expect(body).toContain('「交给其他员工执行更合适」');
      expect(body).toContain('更快');
      expect(body).toContain('不要为了');
      // 全文无三连换行。
      expect(text.includes('\n\n\n')).toBe(false);
    }
  });

  it('对话轮（默认全量工具面）：点名实际存在的协作工具，并要求发起前确认与写清上下文', () => {
    const body = sectionBody(prompt('turn'), 'teamwork_rules');
    expect(body).toContain('协作渠道：');
    expect(body).toContain('message_bot');
    expect(body).toContain('delegate_to_bot');
    expect(body).toContain('relay_to_bot');
    expect(body).toContain('propose_handover');
    expect(body).toContain('主动发起协作或委托');
    expect(body).toContain('先按本角色规则来');
    expect(body).toContain('如管家先出建议卡');
    expect(body).toContain('目标、背景、已完成部分与交付物');
    // 非项目组不点名 @ 提及。
    expect(body).not.toContain('mention_bot_ids');
  });

  it('项目组对话轮：优先 @ 成员、不走委派 / 代发，且仍引导按管家等角色规则发起', () => {
    const body = sectionBody(
      prompt('turn', {
        conversation: conversation('project'),
        availableToolNames: FULL_TURN_TOOLS,
      }),
      'teamwork_rules',
    );
    expect(body).toContain('当前是项目组');
    expect(body).toContain('@ 合适的成员');
    expect(body).toContain('不走委派 / 代发');
    expect(body).toContain('message_bot');
    expect(body).toContain('propose_handover（长期移交归属）');
    // 项目组里不推荐委派 / 代发，不点名这两个工具，也不重复平台规则的 @ 参数写法。
    expect(body).not.toContain('delegate_to_bot');
    expect(body).not.toContain('relay_to_bot');
    expect(body).not.toContain('mention_bot_ids');
    expect(body).toContain('先按本角色规则来');
    expect(body).toContain('如管家先出建议卡');
  });

  it('任务轮：不点名跨员工工具，也不出现「主动发起协作或委托 / 不要自己硬做」，改为写进任务结果由对话轮决定', () => {
    const body = sectionBody(prompt('task'), 'teamwork_rules');
    for (const tool of TURN_UNAVAILABLE_IN_TASK) {
      expect(body, tool).not.toContain(tool);
    }
    expect(body).toContain('任务轮不能 @ 成员，也没有跨员工的协作工具');
    expect(body).toContain('delegate_task 是同一 Bot 的只读子代理，不是其他员工');
    expect(body).toContain('仍可用 list_bots 只读查看同团队名片');
    expect(body).toContain('在任务结果里写清更适合谁做什么');
    expect(body).toContain('由对话轮决定是否发起协作');
    expect(body).not.toContain('主动发起协作或委托');
    expect(body).not.toContain('不要自己硬做');
    expect(body).toContain('只有「交给其他员工执行更合适」时才值得提出分工');
    expect(body).not.toContain('主动发起协作 / 委托');
  });

  it('任务轮按工具面门控 list_bots / delegate_task：没有就不点名', () => {
    const noList = sectionBody(prompt('task', { availableToolNames: ['send_message'] }), 'teamwork_rules');
    expect(noList).not.toContain('list_bots');
    expect(noList).not.toContain('delegate_task');
    expect(noList).toContain('任务轮不能 @ 成员，也没有跨员工的协作工具');

    const onlyList = sectionBody(
      prompt('task', { availableToolNames: ['send_message', 'list_bots'] }),
      'teamwork_rules',
    );
    expect(onlyList).toContain('list_bots');
    expect(onlyList).not.toContain('delegate_task');

    const onlySubagent = sectionBody(
      prompt('task', { availableToolNames: ['send_message', 'delegate_task'] }),
      'teamwork_rules',
    );
    expect(onlySubagent).not.toContain('list_bots');
    expect(onlySubagent).toContain('delegate_task 是同一 Bot 的只读子代理，不是其他员工');
  });

  it('bot_direct 对话轮（chatOnly 面）：有 message_bot 与 propose_handover，不点名委派 / 代发工具', () => {
    for (const text of [
      prompt('turn', { conversation: conversation('bot_direct') }),
      prompt('turn', {
        conversation: conversation('bot_direct'),
        availableToolNames: CHAT_ONLY_TURN_TOOLS,
      }),
    ]) {
      const body = sectionBody(text, 'teamwork_rules');
      expect(body).toContain('当前是员工间对话');
      expect(body).toContain('message_bot');
      expect(body).toContain('主动用 message_bot 和对方沟通协作');
      // 配对会话同样拿到 propose_handover（真实工具面），如实列出并标明是长期移交。
      expect(body).toContain('协作渠道：message_bot、propose_handover（长期移交归属）');
      expect(body).toContain('不能委派或代发');
      expect(body).not.toContain('主动发起协作或委托');
      for (const tool of ['delegate_to_bot', 'relay_to_bot', 'mention_bot_ids']) {
        expect(body, tool).not.toContain(tool);
      }
    }
  });

  it('bot_direct + propose_handover（没有 message_bot）：只点名 propose_handover，不出现「主动发起协作或委托」', () => {
    const body = sectionBody(
      prompt('turn', {
        conversation: conversation('bot_direct'),
        availableToolNames: ['send_message', 'propose_handover', 'list_bots'],
      }),
      'teamwork_rules',
    );
    expect(body).toContain('当前是员工间对话');
    expect(body).toContain('协作渠道：propose_handover（长期移交归属）；不能委派或代发');
    // bot_direct 没有用户在场：分工引导不提「用户」/「对话轮决定」。
    expect(body).not.toContain('给用户的结论');
    expect(body).not.toContain('由用户或对话轮决定');
    expect(body).toContain('在最终回复里写清需要对方做什么');
    expect(body).not.toContain('message_bot');
    expect(body).not.toContain('delegate_to_bot');
    expect(body).not.toContain('relay_to_bot');
    expect(body).not.toContain('主动发起协作或委托');
    expect(body).not.toContain('不要自己硬做');
  });

  it('配对会话即使注册了完整 delegation facade（reason=task 等非 bot_chat 触发）：仍不点名委派 / 代发（宿主会拒绝）', () => {
    const body = sectionBody(
      prompt('turn', {
        conversation: conversation('bot_direct'),
        availableToolNames: FULL_TURN_TOOLS,
      }),
      'teamwork_rules',
    );
    expect(body).toContain('当前是员工间对话');
    expect(body).toContain('message_bot');
    expect(body).toContain('propose_handover（长期移交归属）');
    expect(body).toContain('不能委派或代发');
    expect(body).toContain('主动用 message_bot 和对方沟通协作');
    for (const tool of ['delegate_to_bot', 'relay_to_bot']) {
      expect(body, tool).not.toContain(tool);
    }
    expect(body).not.toContain('主动发起协作或委托');
  });

  it('card 对话：不能委派 / 代发（其他成员看不到这条对话），可用 message_bot，不点名委派 / 代发工具', () => {
    for (const text of [
      prompt('turn', { conversation: conversation('card') }),
      prompt('turn', {
        conversation: conversation('card'),
        availableToolNames: FULL_TURN_TOOLS,
      }),
    ]) {
      const body = sectionBody(text, 'teamwork_rules');
      expect(body).toContain('当前是卡片对话（其他成员看不到这条对话）');
      expect(body).toContain('不能委派或代发');
      expect(body).toContain('message_bot');
      expect(body).toContain('propose_handover（长期移交归属）');
      expect(body).toContain('主动用 message_bot 和对方沟通协作');
      for (const tool of ['delegate_to_bot', 'relay_to_bot', 'mention_bot_ids']) {
        expect(body, tool).not.toContain(tool);
      }
      expect(body).not.toContain('主动发起协作或委托');
    }
    // 最窄面：没有 message_bot / propose_handover 时只给限制说明。
    const bare = sectionBody(
      prompt('turn', {
        conversation: conversation('card'),
        availableToolNames: ['send_message', 'list_bots'],
      }),
      'teamwork_rules',
    );
    expect(bare).toContain('不能委派或代发，本轮也没有跨员工的消息 / 移交工具');
    expect(bare).not.toContain('message_bot');
    expect(bare).not.toContain('propose_handover');
    expect(bare).not.toContain('delegate_to_bot');
    expect(bare).not.toContain('relay_to_bot');
  });

  it('被委派 / 被代发触发的对话轮（orchestrator 不传 delegation facade）：不点名 message_bot / delegate_to_bot / relay_to_bot，也不要求主动发起', () => {
    const direct = sectionBody(
      prompt('turn', {
        availableToolNames: ['send_message', 'propose_handover', 'list_bots'],
      }),
      'teamwork_rules',
    );
    expect(direct).toContain('本轮没有跨员工的消息 / 委派 / 代发工具');
    expect(direct).toContain('propose_handover');
    for (const tool of ['message_bot', 'delegate_to_bot', 'relay_to_bot']) {
      expect(direct, tool).not.toContain(tool);
    }
    expect(direct).not.toContain('主动发起协作或委托');
    expect(direct).not.toContain('不要自己硬做');
    expect(direct).not.toContain('mention_bot_ids');

    // 项目组里被委派 / 被代发：@ 提及仍在，但委派 / 代发 / message_bot 都不点名，
    // 也不引导「委托」。
    const project = sectionBody(
      prompt('turn', {
        conversation: conversation('project'),
        availableToolNames: ['send_message', 'propose_handover', 'list_bots'],
      }),
      'teamwork_rules',
    );
    expect(project).toContain('当前是项目组');
    expect(project).toContain('@ 合适的成员');
    expect(project).toContain('在项目组里 @ 合适的成员并写清交付物');
    expect(project).not.toContain('mention_bot_ids');
    expect(project).toContain('propose_handover');
    for (const tool of ['message_bot', 'delegate_to_bot', 'relay_to_bot']) {
      expect(project, tool).not.toContain(tool);
    }
    expect(project).not.toContain('委托');

    // 连 propose_handover 也没有时只给通用说明。
    const bare = sectionBody(
      prompt('turn', { availableToolNames: ['send_message', 'list_bots'] }),
      'teamwork_rules',
    );
    expect(bare).toContain('不要委托或转交其他员工');
    for (const tool of TURN_UNAVAILABLE_IN_TASK) {
      expect(bare, tool).not.toContain(tool);
    }

    // bot_direct 里被委派 / 被代发触发：message_bot 与 handover 也都不在（最窄面）。
    const botDirect = sectionBody(
      prompt('turn', {
        conversation: conversation('bot_direct'),
        availableToolNames: ['send_message', 'list_bots'],
      }),
      'teamwork_rules',
    );
    expect(botDirect).toContain('当前是员工间对话');
    expect(botDirect).toContain('本轮没有跨员工的消息 / 移交工具；不能委派或代发');
    expect(botDirect).not.toContain('给用户的结论');
    expect(botDirect).not.toContain('由用户或对话轮决定');
    expect(botDirect).toContain('在最终回复里写清需要对方做什么');
    expect(botDirect).not.toContain('message_bot');
    expect(botDirect).not.toContain('主动发起协作或委托');
  });

  it('后台对话轮（D153）：跨员工工具全部裁掉，不点名 message_bot 等，也不要求主动协作', () => {
    const text = prompt('turn', {
      background: true,
      availableToolNames: ['send_message', 'list_bots', 'start_task', 'ask_user'],
    });
    const body = sectionBody(text, 'teamwork_rules');
    expect(body).toContain('后台事务没有跨员工的协作 / 委派 / 移交工具');
    expect(body).toContain('由前台对话轮发起');
    expect(body).not.toContain('主动发起协作或委托');
    for (const tool of [...TURN_UNAVAILABLE_IN_TASK, 'message_bot']) {
      expect(body, tool).not.toContain(tool);
    }
    // 未传工具名时的默认后台口径同样没有跨员工工具。
    const defaultBody = sectionBody(prompt('turn', { background: true }), 'teamwork_rules');
    expect(defaultBody).toBe(body);
    // list_bots 也被裁掉时同样不点名。
    const noList = sectionBody(
      prompt('turn', { background: true, availableToolNames: [] }),
      'teamwork_rules',
    );
    expect(noList).not.toContain('list_bots');
    expect(noList).not.toContain('send_message 也不解析');
    const noSend = sectionBody(
      prompt('turn', { background: true, availableToolNames: ['list_bots'] }),
      'teamwork_rules',
    );
    expect(noSend).toContain('list_bots');
    expect(noSend).not.toContain('send_message 也不解析');
    // 后台任务：与前台任务轮同一份文案（本段不点名 send_message 等被裁掉的工具）。
    const taskBody = sectionBody(prompt('task', { background: true }), 'teamwork_rules');
    expect(taskBody).toBe(sectionBody(prompt('task'), 'teamwork_rules'));
  });

  it('位置：在 <self_management> / <background_context> 之后、<user_profile> 之前', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop, { userProfile: '用户画像正文' });
      expect(text.indexOf('<self_management>')).toBeLessThan(text.indexOf('<teamwork_rules>'));
      expect(text.indexOf('</teamwork_rules>')).toBeLessThan(text.indexOf('<user_profile>\n'));
    }
    const background = prompt('turn', { background: true, userProfile: '用户画像正文' });
    expect(background.indexOf('</background_context>')).toBeLessThan(
      background.indexOf('<teamwork_rules>'),
    );
  });

  it('访谈期间不注入（对话轮与任务轮都不注入）', () => {
    for (const loop of ['turn', 'task'] as const) {
      const interviewing = bot();
      interviewing.setupState = 'interviewing';
      const text = prompt(loop, { bot: interviewing });
      expect(text).not.toContain('<teamwork_rules>');
      expect(text).not.toContain('你是数字员工团队中的一员');
    }
  });

  it('ACP 外部智能体路径不注入', () => {
    const text = buildAgentSessionPrompt({
      bot: bot(),
      conversation: conversation(),
      tools: {
        toolNames: ['send_message'],
        nativeCapabilities: {},
        toolName: (tool: string) => `mcp__kepcup__${tool}`,
      },
    });
    expect(text).not.toContain('<teamwork_rules>');
    expect(text).not.toContain('你是数字员工团队中的一员');
  });
});
