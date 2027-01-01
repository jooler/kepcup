import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Conversation, Message } from '@kepcup/shared';
import {
  exchangeBotSide,
  exchangeCardOwnerBotId,
  exchangeCardRowClass,
  exchangeMessageShape,
  type ExchangeCardOwnerLookups,
} from './exchange-message';

/**
 * Bot↔Bot 配对会话（bot_direct）卡片的对齐口径：「谁拉起的就靠哪边」。
 * 配对会话两侧固定——fromBotId 在右（issuer，用户样式），toBotId 在左
 * （executor，Bot 样式）。消息气泡按 senderBotId 分侧（exchangeMessageShape），
 * 卡片 / 系统事件没有 senderBotId，改按发起方 Bot（exchangeCardOwnerBotId）
 * 所在侧决定右对齐（镜像消息行 flex-row-reverse）还是保持左对齐；
 * 没有明确发起方的卡片 / 普通会话保持现状。
 */
const pair = {
  id: 'conv_pair',
  type: 'bot_direct',
  fromBotId: 'bot_right',
  toBotId: 'bot_left',
} as unknown as Conversation;

const direct = {
  ...pair,
  type: 'direct',
  fromBotId: null,
  toBotId: null,
} as unknown as Conversation;

type Msg = Pick<Message, 'kind' | 'content' | 'taskId'>;

function card(content: Record<string, unknown>, extra: Partial<Msg> = {}): Msg {
  return {
    kind: 'card',
    content: { cardType: 'task', ...content },
    taskId: null,
    ...extra,
  } as unknown as Msg;
}

function event(content: Record<string, unknown>, extra: Partial<Msg> = {}): Msg {
  return {
    kind: 'system_event',
    content: { event: 'unknown', text: '', ...content },
    taskId: null,
    ...extra,
  } as unknown as Msg;
}

const lookups: ExchangeCardOwnerLookups = {
  taskBotId: (taskId) =>
    taskId === 'task_right'
      ? 'bot_right'
      : taskId === 'task_left'
        ? 'bot_left'
        : taskId === 'task_other'
          ? 'bot_other'
          : null,
  approvalBotId: (approvalId) =>
    approvalId === 'apr_right' ? 'bot_right' : approvalId === 'apr_left' ? 'bot_left' : null,
  delegationParties: (delegationId) =>
    delegationId === 'del_1' ? { fromBotId: 'bot_right', toBotId: 'bot_left' } : null,
  watchBotId: (watchId) =>
    watchId === 'watch_right' ? 'bot_right' : watchId === 'watch_left' ? 'bot_left' : null,
  triggerBotId: (triggerId) =>
    triggerId === 'trg_right' ? 'bot_right' : triggerId === 'trg_left' ? 'bot_left' : null,
};

/** 复合口径：发起方 Bot → 所在侧 → 行容器类。 */
function rowClassOf(
  conversation: Conversation | null | undefined,
  message: Msg,
  source: ExchangeCardOwnerLookups = lookups,
): string {
  const side = exchangeBotSide(conversation, exchangeCardOwnerBotId(message, source));
  return exchangeCardRowClass(side);
}

function textFrom(botId: string): Message {
  return {
    id: `msg_${botId}`,
    conversationId: 'conv_pair',
    senderType: 'bot',
    senderBotId: botId,
    kind: 'text',
    status: 'normal',
    seq: 1,
    runId: null,
    replyTo: null,
    batchId: null,
    taskId: null,
    mentions: [],
    attachments: [],
    createdAt: 1,
    content: { text: '你好' },
  } as unknown as Message;
}

describe('exchangeBotSide（配对会话的固定侧）', () => {
  it('fromBotId 在右（issuer），toBotId 在左（executor）', () => {
    expect(exchangeBotSide(pair, 'bot_right')).toBe('issuer');
    expect(exchangeBotSide(pair, 'bot_left')).toBe('executor');
  });

  it('不在会话双方里的 Bot / 空值 / 非 bot_direct 返回 null', () => {
    expect(exchangeBotSide(pair, 'bot_other')).toBeNull();
    expect(exchangeBotSide(pair, '')).toBeNull();
    expect(exchangeBotSide(pair, null)).toBeNull();
    expect(exchangeBotSide(pair, undefined)).toBeNull();
    expect(exchangeBotSide(direct, 'bot_right')).toBeNull();
    expect(exchangeBotSide(null, 'bot_right')).toBeNull();
  });

  it('与消息气泡的分侧同源：fromBotId 的文本消息是 issuer（右），另一方是左', () => {
    expect(exchangeBotSide(pair, 'bot_right')).toBe(
      exchangeMessageShape(pair, textFrom('bot_right'))?.side,
    );
    expect(exchangeBotSide(pair, 'bot_left')).toBe(
      exchangeMessageShape(pair, textFrom('bot_left'))?.side,
    );
  });
});

describe('exchangeCardOwnerBotId（卡片发起方 Bot）', () => {
  it('任务卡：取任务所属 Bot（content.runId 优先，回退 message.taskId）', () => {
    expect(exchangeCardOwnerBotId(card({ cardType: 'task', runId: 'task_right' }), lookups)).toBe(
      'bot_right',
    );
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'task' }, { taskId: 'task_left' }), lookups),
    ).toBe('bot_left');
    // 任务视图还没加载 / 任务不存在：null（保持左对齐）。
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'task', runId: 'task_missing' }), lookups),
    ).toBeNull();
    expect(exchangeCardOwnerBotId(card({ cardType: 'task' }), lookups)).toBeNull();
  });

  it('展示卡 / 组件卡 / 应用卡：取描述符自带的 botId；旧卡缺 botId 为 null', () => {
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'present', present: { botId: 'bot_right' } })),
    ).toBe('bot_right');
    expect(exchangeCardOwnerBotId(card({ cardType: 'present', present: {} }))).toBeNull();
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'mcp_app', appUi: { botId: 'bot_left' } })),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'bot_widget', widget: { botId: 'bot_right' } })),
    ).toBe('bot_right');
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'bot_widget', widget: { botId: null } })),
    ).toBeNull();
  });

  it('审批卡 / 监看卡 / 触发器卡：经 lookups 查所属 Bot', () => {
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'tool', approvalId: 'apr_right' }), lookups),
    ).toBe('bot_right');
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'tool', approvalId: 'apr_missing' }), lookups),
    ).toBeNull();
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'watch', watchId: 'watch_left' }), lookups),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'trigger', triggerId: 'trg_right' }), lookups),
    ).toBe('bot_right');
    // 没注入 lookups 时不抛错，按无发起方处理。
    expect(exchangeCardOwnerBotId(card({ cardType: 'watch', watchId: 'watch_left' }))).toBeNull();
  });

  it('委派卡：发出 / 存量结果归发起方 fromBotId，接收归执行方 toBotId', () => {
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'delegation_sent', delegationId: 'del_1' }), lookups),
    ).toBe('bot_right');
    expect(
      exchangeCardOwnerBotId(
        card({ cardType: 'delegation_received', delegationId: 'del_1' }),
        lookups,
      ),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(
        card({ cardType: 'delegation_result', delegationId: 'del_1' }),
        lookups,
      ),
    ).toBe('bot_right');
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'delegation_sent', delegationId: 'del_x' }), lookups),
    ).toBeNull();
  });

  it('系统事件：提问 / 定时 / 移交 / 设置卡取载荷里的 Bot id', () => {
    expect(exchangeCardOwnerBotId(event({ event: 'task_question', taskBotId: 'bot_right' }))).toBe(
      'bot_right',
    );
    expect(
      exchangeCardOwnerBotId(event({ event: 'conversation_question', questionBotId: 'bot_left' })),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(event({ event: 'schedule_created', schedule: { botId: 'bot_left' } })),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(event({ event: 'schedule_created', schedule: { botId: null } })),
    ).toBeNull();
    expect(
      exchangeCardOwnerBotId(event({ event: 'schedule_offer', offer: { botId: 'bot_right' } })),
    ).toBe('bot_right');
    expect(
      exchangeCardOwnerBotId(
        event({ event: 'bot_handover', handover: { fromBotId: 'bot_left', toBotId: 'bot_right' } }),
      ),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(
        event({ event: 'bot_handed_over', handover: { fromBotId: 'bot_right' } }),
      ),
    ).toBe('bot_right');
    expect(
      exchangeCardOwnerBotId(event({ event: 'setting_card', setting: { botId: 'bot_left' } })),
    ).toBe('bot_left');
  });

  it('写入时固化的 ownerBotId 快照优先；旧卡缺快照时回退 store / 描述符查询', () => {
    let calls = 0;
    const counting: ExchangeCardOwnerLookups = {
      taskBotId: () => {
        calls += 1;
        return 'bot_left';
      },
    };
    // 快照存在：直接采用，不调用 store 查询（冷缓存首帧就能定侧）。
    expect(
      exchangeCardOwnerBotId(
        card({ cardType: 'task', runId: 'task_left', ownerBotId: 'bot_right' }),
        counting,
      ),
    ).toBe('bot_right');
    expect(calls).toBe(0);
    // 缺快照：回退到 store 查询（行为与旧卡一致）。
    expect(exchangeCardOwnerBotId(card({ cardType: 'task', runId: 'task_left' }), counting)).toBe(
      'bot_left',
    );
    expect(calls).toBe(1);
    // 空串快照同缺省处理。
    expect(
      exchangeCardOwnerBotId(
        card({ cardType: 'task', runId: 'task_right', ownerBotId: '' }),
        lookups,
      ),
    ).toBe('bot_right');
    // 监看 / 触发器 / 委派 / 审批卡同样读快照（store 未命中也能定侧）。
    expect(
      exchangeCardOwnerBotId(
        card({ cardType: 'watch', watchId: 'watch_missing', ownerBotId: 'bot_right' }),
      ),
    ).toBe('bot_right');
    expect(
      exchangeCardOwnerBotId(
        card({ cardType: 'trigger', triggerId: 'trg_missing', ownerBotId: 'bot_left' }),
      ),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(
        card({
          cardType: 'delegation_received',
          delegationId: 'del_missing',
          ownerBotId: 'bot_left',
        }),
      ),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(
        card({ cardType: 'tool', approvalId: 'apr_missing', ownerBotId: 'bot_right' }),
      ),
    ).toBe('bot_right');
  });

  it('未知卡类型：非空 approvalId 按审批卡兜底，空 approvalId 视为无发起方', () => {
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'future_card', approvalId: 'apr_left' }), lookups),
    ).toBe('bot_left');
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'future_card', approvalId: '' }), lookups),
    ).toBeNull();
  });

  it('没有明确发起方的卡片 / 纯系统提示 / 文本消息返回 null', () => {
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'mail', mailAccountId: 'acc' }), lookups),
    ).toBeNull();
    expect(
      exchangeCardOwnerBotId(card({ cardType: 'im', imAccountId: 'acc' }), lookups),
    ).toBeNull();
    expect(exchangeCardOwnerBotId(card({ cardType: 'resolution' }), lookups)).toBeNull();
    expect(exchangeCardOwnerBotId(event({ event: 'route_suggestion' }))).toBeNull();
    expect(exchangeCardOwnerBotId(event({ event: 'episode_paused' }))).toBeNull();
    expect(
      exchangeCardOwnerBotId({ kind: 'text', content: { text: '你好' }, taskId: null }),
    ).toBeNull();
    expect(exchangeCardOwnerBotId(card({ cardType: 'tool' }), lookups)).toBeNull();
  });
});

describe('exchangeCardRowClass（卡片行容器类）', () => {
  it('左对齐 / 无法判定：保持原有左对齐类（full 变体带 w-full）', () => {
    expect(exchangeCardRowClass(null)).toBe('flex gap-2 py-1');
    expect(exchangeCardRowClass('executor')).toBe('flex gap-2 py-1');
    expect(exchangeCardRowClass(null, { full: true })).toBe('flex w-full gap-2 py-1');
    expect(exchangeCardRowClass('executor', { full: true })).toBe('flex w-full gap-2 py-1');
  });

  it('fromBotId 侧（右）：镜像消息行 flex-row-reverse，头像列在右', () => {
    expect(exchangeCardRowClass('issuer')).toBe('flex w-full flex-row-reverse gap-2 py-1');
    expect(exchangeCardRowClass('issuer', { full: true })).toBe(
      'flex w-full flex-row-reverse gap-2 py-1',
    );
  });
});

describe('「谁拉起的就靠哪边」端到端口径', () => {
  it('配对会话：右侧 Bot 拉起的任务 / 展示卡靠右，左侧 Bot 的保持靠左', () => {
    expect(rowClassOf(pair, card({ cardType: 'task', runId: 'task_right' }))).toBe(
      'flex w-full flex-row-reverse gap-2 py-1',
    );
    expect(rowClassOf(pair, card({ cardType: 'task', runId: 'task_left' }))).toBe(
      'flex gap-2 py-1',
    );
    expect(rowClassOf(pair, card({ cardType: 'present', present: { botId: 'bot_right' } }))).toBe(
      'flex w-full flex-row-reverse gap-2 py-1',
    );
    expect(rowClassOf(pair, card({ cardType: 'present', present: { botId: 'bot_left' } }))).toBe(
      'flex gap-2 py-1',
    );
  });

  it('非会话成员 / 无发起方 / 非 bot_direct：一律保持现状左对齐', () => {
    expect(rowClassOf(pair, card({ cardType: 'task', runId: 'task_other' }))).toBe(
      'flex gap-2 py-1',
    );
    expect(rowClassOf(pair, card({ cardType: 'mail', mailAccountId: 'acc' }))).toBe(
      'flex gap-2 py-1',
    );
    expect(rowClassOf(direct, card({ cardType: 'task', runId: 'task_right' }))).toBe(
      'flex gap-2 py-1',
    );
  });
});

describe('MessageBubble 接线（卡片按发起方对齐）', () => {
  const bubble = readFileSync(new URL('./MessageBubble.svelte', import.meta.url), 'utf8');

  function branchOf(head: string, next: string): string {
    const start = bubble.indexOf(head);
    const end = bubble.indexOf(next, start);
    return bubble.slice(start, end);
  }

  it('解析发起方并用 exchangeCardRowClass 生成行容器类', () => {
    expect(bubble).toContain('exchangeCardOwnerBotId(message, {');
    expect(bubble).toContain(
      'taskBotId: (taskId) => tasks.viewOf(taskId, session.viewSource)?.botId ?? null',
    );
    expect(bubble).toContain(
      'approvalBotId: (approvalId) => permissions.approvals[approvalId]?.botId ?? null',
    );
    expect(bubble).toContain('delegations.byId[delegationId]');
    expect(bubble).toContain(
      'watchBotId: (watchId) => watches.get(watchId, session.viewSource)?.botId ?? null',
    );
    expect(bubble).toContain(
      'triggerBotId: (triggerId) => triggers.get(triggerId, session.viewSource)?.botId ?? null',
    );
    expect(bubble).toContain('exchangeBotSide(session.view?.conversation, exchangeCardOwner)');
    expect(bubble).toContain(
      'const exchangeCardRow = $derived(exchangeCardRowClass(exchangeCardSide))',
    );
    expect(bubble).toContain(
      'const exchangeCardRowFull = $derived(exchangeCardRowClass(exchangeCardSide, { full: true }))',
    );
    expect(bubble).toContain("const exchangeCardRight = $derived(exchangeCardSide === 'issuer')");
    // 只在 bot_direct 会话里查（普通会话不读 store、样式不变）。
    expect(bubble).toContain('? exchangeCardOwnerBotId(message, {');
  });

  it('任务卡 / 展示卡等动态对齐；邮件卡 / 系统提示 / 决议卡保持静态左对齐', () => {
    expect(branchOf('{:else if taskCardId !== null}', '{:else if isResolutionCard}')).toContain(
      '<div class={exchangeCardRow} data-testid="card-message">',
    );
    const present = branchOf('{:else if presentCard !== null}', '{:else if watchCard !== null}');
    expect(present).toContain(
      "class=\"{exchangeCardRow} {isReportCard ? 'group w-full rounded-md' : ''}\"",
    );
    expect(present).toContain(
      '<ReportCardActions {message} alignEnd={exchangeCardRight} bind:menuPos={reportMenuPos} />',
    );
    expect(branchOf('{:else if appUiCard !== null}', '{:else if widgetCard !== null}')).toContain(
      'class={exchangeCardRow}',
    );
    expect(branchOf('{:else if widgetCard !== null}', '{:else if presentCard !== null}')).toContain(
      'class={exchangeCardRow}',
    );
    expect(branchOf('{:else if watchCard !== null}', '{:else if mailCard !== null}')).toContain(
      'class={exchangeCardRow}',
    );
    expect(
      branchOf('{:else if delegationCard !== null}', '{:else if appUiCard !== null}'),
    ).toContain('class={exchangeCardRow}');
    expect(branchOf('{:else if isCard}', '{:else if isSetupQuestion}')).toContain(
      'class={exchangeCardRow}',
    );
    expect(branchOf('{:else if isTriggerCard}', '{:else if isScheduleCard}')).toContain(
      'class={exchangeCardRow}',
    );
    for (const [head, next] of [
      ['{:else if isTaskQuestion}', '{:else if isConversationQuestion}'],
      ['{:else if isConversationQuestion}', '{:else if isRouteCard}'],
      ['{:else if isScheduleCard}', '{:else if isWorkbenchDispatch}'],
      ['{:else if isHandoverNote}', '{:else if isSettingCard}'],
      ['{:else if isSettingCard}', '{:else if isEpisodePaused}'],
    ] as const) {
      expect(branchOf(head, next), head).toContain('class={exchangeCardRowFull}');
    }
    // 外部入站（邮件）/ 系统提示类保持现状：不参与按发起方对齐。
    expect(branchOf('{:else if mailCard !== null}', '{:else if imCard !== null}')).toContain(
      'class="flex {EXCHANGE_ROW_GAP_CLASS} py-1"',
    );
    expect(branchOf('{:else if isResolutionCard}', '{:else if isCard}')).toContain(
      'class="flex {EXCHANGE_ROW_GAP_CLASS} py-1"',
    );
    expect(branchOf('{:else if isSystem}', '{:else}')).toContain(
      'class="flex w-full items-start {EXCHANGE_ROW_GAP_CLASS} py-1"',
    );
  });

  it('报告卡工具栏在右对齐行里镜像边距与顺序', () => {
    const actions = readFileSync(
      new URL('../present/ReportCardActions.svelte', import.meta.url),
      'utf8',
    );
    expect(actions).toContain('alignEnd = false');
    expect(actions).toMatch(/alignEnd\s*\?\s*'mr-1 flex-row-reverse'\s*:\s*'ml-1'/);
    expect(actions).toMatch(/alignEnd\s*\?\s*'mr-1'\s*:\s*'ml-1'/);
  });
});
