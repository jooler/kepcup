import { Type } from 'typebox';
import {
  DELEGATION_TASK_MAX_CHARS,
  TASK_SOURCE_MESSAGES_MAX,
  type DelegationIntent,
} from '@kepcup/shared';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';

/**
 * 跨 Bot 委派工具（D71 v2 / D113，docs/design/27-butler-and-delegation.md §3）：
 * `delegate_to_bot` 把任务交给通讯录里的另一个 Bot（你们在专属的委托交换
 * 对话里直接沟通，B 用自己的完整工具面处理），**异步**——工具立即返回，
 * B 的结果稍后以内部通知唤醒你，由你转述给用户。
 * 与 `delegate_task`（D66，同一个 Bot 的只读子代理）不是一回事。
 * W6：`intent` 区分请求（要结果）、提问（要答复）与告知（不需要回复）；
 * request / question 下 B 派出的任务都跟随（v2.3a——「已派出」不算答复），
 * 结果（或答复）以内部通知交给 A 转述。
 */

/**
 * The slice of the host the delegation tools need. Members are async (the host
 * reads and writes the store); the tool `execute`s await them, so a tool
 * result never reports an outcome that has not been written yet.
 */
export interface DelegationToolFacade {
  /** D157: true = bot_chat wake surface (only message_bot is registered). */
  chatOnly?: boolean | undefined;
  /** D157: free-form message into the persistent pair conversation. */
  messageBot(
    identity: RunIdentity,
    input: {
      botId: string;
      message: string;
      /** 目标来源（list_bots 输出的 server=…）；省略 = 本地优先，再按 id 匹配远程来源。 */
      server?: string | undefined;
      /** 当前对话里原消息 id：宿主把原文全文与附件复制后附在 message 之后。 */
      sourceMessageIds?: string[] | undefined;
    },
  ): Promise<{ ok: boolean; message: string }>;
  delegate(
    identity: RunIdentity,
    input: {
      botId: string;
      task: string;
      intent?: DelegationIntent | undefined;
      /** 目标来源（list_bots 输出的 server=…）；省略 = 本地优先，再按 id 匹配远程来源。 */
      server?: string | undefined;
      /** 当前对话里原消息 id：宿主把原文全文与附件复制后附在 task 之后。 */
      sourceMessageIds?: string[] | undefined;
    },
  ): Promise<{ ok: boolean; message: string }>;
  /** D149: relays a user instruction into another bot's chat (no reply comes back). */
  relay(
    identity: RunIdentity,
    input: { botId: string; message: string; sourceMessageIds?: string[] | undefined },
  ): Promise<{
    ok: boolean;
    message: string;
  }>;
  cancelFromTool(
    identity: RunIdentity,
    delegationId: string,
  ): Promise<{ ok: boolean; message: string }>;
  /** D114: appends a supplement to the caller's own in-flight delegation. */
  updateFromTool(
    identity: RunIdentity,
    delegationId: string,
    message: string,
  ): Promise<{ ok: boolean; message: string }>;
  /** D114: the caller's sent + received delegations (filtered summaries). */
  listFromTool(
    identity: RunIdentity,
    input: { status?: string; botId?: string },
  ): Promise<{ ok: boolean; message: string }>;
}

function result(outcome: { ok: boolean; message: string }): ToolResult {
  return outcome.ok
    ? { ok: true, content: outcome.message }
    : { ok: false, content: outcome.message, errorCode: 'INVALID_INPUT' };
}

export function buildDelegationTools(input: {
  identity: RunIdentity;
  delegation: DelegationToolFacade;
  chatOnly?: boolean;
}): ToolDefinition[] {
  const { identity, delegation } = input;
  const chatOnly = input.chatOnly === true || delegation.chatOnly === true;

  const delegateToBot: ToolDefinition<{
    bot_id: string;
    task: string;
    intent?: DelegationIntent;
    server?: string;
    source_message_ids?: string[];
    continue_turn?: boolean;
  }> = {
    name: 'delegate_to_bot',
    description:
      '把一件事转交给通讯录里更合适的另一个员工（用 list_bots 查 bot_id）：你们会在一个专属的委托对话里直接沟通（用户可点开查看往来），它用它自己的能力处理；用户留在当前对话。' +
      'intent 说明你要什么：request（默认）——请它办事并要结果，它的回复、或它为此派出的任务（异步执行）完成后的结果，会以内部通知告诉你，由你转述给用户；question——向它提问，它的答复（或它为此派出的任务（异步执行）的结果）以内部通知告诉你，由你转述给用户；fyi——只是告知，不需要回复，送达即结束，不会有结果贴回。' +
      '需要对方动手、跑命令、查数据才有的结果一律用 request（哪怕表述成问题）；question 只用于对方看一眼就能直接回答的咨询。' +
      '适合：事情明显属于另一个员工的专长、用户希望留在当前对话看结果，或需要让它知道某件事。不适合：项目组里（直接 @ 成员）、你自己能做的事（用 start_task 派任务）。' +
      '在回复里写「我已经告诉 B 了」不会发给 B；要发给 B 必须调用 delegate_to_bot。' +
      '如果目标员工来自团队服务器或其它来源（list_bots 输出里带 server=…），可以传 server 指定来源（如 server="local" 或团队服务器标识）；省略时优先本地 / 本服务器员工，再按 id 在可见来源中匹配，多个来源同 id 时必须指定 server。跨实例支持 delegate_to_bot 与 message_bot（relay_to_bot 仅限本地员工）。' +
      '委派不会改变谁负责什么：要把邮箱、连接应用、定时任务等长期交给对方负责，是移交（管家用 propose_handover），不是委派。' +
      `task 要写成可以直接交给对方的完整内容（背景、要什么结果、约束），≤ ${DELEGATION_TASK_MAX_CHARS} 字。` +
      `用户原话 / 带附件的消息要原样转述给对方时，传 source_message_ids（当前对话里的原消息 id，≤ ${TASK_SOURCE_MESSAGES_MAX} 条）：宿主会把原文全文与附件原样附在 task 之后交给对方（不截断、不计入 ${DELEGATION_TASK_MAX_CHARS} 字上限），task 里写你自己的引导语即可，不要重复抄原文。跨实例目标暂不支持携带附件，且「task 引导语 + 源消息原文」合计需 ≤ ${DELEGATION_TASK_MAX_CHARS} 字（超出会被拒绝，请缩短引导语、改用本地委派或把内容先落成文件路径）。` +
      '这是异步的：调用前的状态句会临时显示，用来简短告诉用户要转给谁（不要复述委派全文、不要预告对方的计划；这句不留在对话里）。调用成功后本轮会自动结束、不再重复。同一条消息里还有要直接回答用户的内容，先用 send_message 说完再转交；同一条回复里只要还有不结束本轮的工具，本轮就不会结束。会分成前后多次调用、后面还有事要做时，把 continue_turn 填 true，否则先转交的这次会把后面的调用丢掉。不要等待、不要轮询、不要对同一件事重复委派，也不要自己另派任务做同样的事——对方的结果会自动回传。' +
      '结果通知里是对方的完整回复 / 任务结果（不截断）；需要更早的往来或原文时，用 get_messages_around 传通知里的 conversation_id 回读你们的配对对话。' +
      '收到结果通知后向用户转述时，只给最终结论与关键信息（一两句 + 必要的证据），不要叙述你们之间的委派往来、中间轮次、对方派了什么任务，也不要出现 delegation_id / run id 这类内部编号。',
    parameters: Type.Object(
      {
        bot_id: Type.String({ description: '接手的员工的 id（list_bots 查到的 bot_…）' }),
        task: Type.String({ description: '交给对方的完整请求 / 问题 / 告知内容' }),
        intent: Type.Optional(
          Type.Union([Type.Literal('request'), Type.Literal('question'), Type.Literal('fyi')], {
            description:
              'request（默认）：请它办事并要结果；question：向它提问、要答复；fyi：只是告知，不需要回复',
          }),
        ),
        server: Type.Optional(
          Type.String({
            description:
              '目标员工所在来源（list_bots 输出里的 server=…）；省略时优先本地 / 本服务器员工，再按 id 匹配其它可见来源，多个来源同 id 时必须指定',
          }),
        ),
        source_message_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: `当前对话里的原消息 id（msg_…，最多 ${TASK_SOURCE_MESSAGES_MAX} 条）：宿主把原文全文与附件原样附在 task 之后（不截断、不计入字数上限），task 里不要重复抄原文`,
          }),
        ),
        continue_turn: Type.Optional(
          Type.Boolean({
            description:
              '转交后你还要继续本轮（再派任务、回答同一条消息里的其他问题）时填 true；省略 = 转交成功后本轮自动结束',
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params) => {
      const outcome = await delegation.delegate(identity, {
        botId: params.bot_id,
        task: params.task,
        intent: params.intent,
        ...(params.server !== undefined ? { server: params.server } : {}),
        ...(params.source_message_ids !== undefined
          ? { sourceMessageIds: params.source_message_ids }
          : {}),
      });
      // D148：转交成功即结束本轮（pi 原生 terminate，同 skip_reply）：没有第二次请求，
      // 也就没有「已经转交给 B 了」这类多余回复；委托药丸会即时出现在对话里。
      return outcome.ok && params.continue_turn !== true
        ? { ...result(outcome), terminate: true }
        : result(outcome);
    },
  };

  const relayToBot: ToolDefinition<{
    bot_id: string;
    message: string;
    source_message_ids?: string[];
  }> = {
    name: 'relay_to_bot',
    description:
      '代用户把一条消息直接发给通讯录里另一个员工（用 list_bots 查 bot_id）：消息出现在它的私聊里，外观和用户自己发的一样（底部标「由你代发」，用户看到的是你的名字），它按正常用户指令处理；结果留在它的对话里，**不会回传给你**，用户自己去看。' +
      '适合：用户明确让你转告 / 让 B 去办，后续要在 B 的对话里继续；或要交代的内容本就是你与用户对话里的上下文，由你写清楚比用户自己重述更省事。' +
      '判断边界——执行结果要回到当前对话、成为后续对话的依据 → 用 delegate_to_bot；只是让 B 办、用户自己看结果 → 用 relay_to_bot。前提：用户明确要求你转告，或内容明确属于对方职责；不要自作主张替用户给别人派活。' +
      'message 写成可直接交给 B 的完整内容（背景、要做什么、约束），≤ ' +
      DELEGATION_TASK_MAX_CHARS +
      ' 字。当前对话是项目组时直接用 @，不能代发。同一条消息这一轮对同一员工最多 3 条、相同内容不会重复发送。' +
      `用户原话 / 带附件的消息要原样转给对方时，传 source_message_ids（当前对话里的原消息 id，≤ ${TASK_SOURCE_MESSAGES_MAX} 条）：宿主会把原文全文与附件复制到 B 的对话并原样附在 message 之后（不截断、不计入 ${DELEGATION_TASK_MAX_CHARS} 字上限），message 里写你自己的引导语即可，不要重复抄原文。` +
      '调用成功后不要再重复内容，最终回复一句「已代您转发给 B，请您在 B 的对话中继续处理」即可；不要等待、不要轮询。',
    parameters: Type.Object(
      {
        bot_id: Type.String({ description: '收件员工的 id（list_bots 查到的 bot_…）' }),
        message: Type.String({ description: '要代发的完整内容（背景 + 要做什么 + 约束）' }),
        source_message_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: `当前对话里的原消息 id（msg_…，最多 ${TASK_SOURCE_MESSAGES_MAX} 条）：宿主把原文全文与附件原样附在 message 之后（不截断、不计入字数上限），message 里不要重复抄原文`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      result(
        await delegation.relay(identity, {
          botId: params.bot_id,
          message: params.message,
          ...(params.source_message_ids !== undefined
            ? { sourceMessageIds: params.source_message_ids }
            : {}),
        }),
      ),
  };

  const cancelDelegation: ToolDefinition<{ delegation_id: string }> = {
    name: 'cancel_delegation',
    description:
      '取消你发起的、还没完成的委派（例如用户改主意了）。对方正在处理时会被中止，它为此派出的任务也会一并停止。',
    parameters: Type.Object(
      {
        delegation_id: Type.String({
          description: 'delegate_to_bot 返回的 delegation_id（dlg_…）',
        }),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      result(await delegation.cancelFromTool(identity, params.delegation_id)),
  };

  const updateDelegation: ToolDefinition<{ delegation_id: string; message: string }> = {
    name: 'update_delegation',
    description:
      '向你发起的、还没结束的委派追加补充（用户改了需求、补充了材料或约束）。' +
      '对方正在执行的任务会直接收到注入（即时生效）；没有在跑的任务时，补充会在它当前步骤结束后专门处理一轮（必要时它会派新任务），委派要等补充处理完才给出最终结果。' +
      '排队中（免打扰）的委派会把补充并进任务内容一起送达。已经结束的委派不能追加：用 list_delegations 查看结果后发起新委派。' +
      '补充合并成一条说清楚，不要连续多条；在最终回复里简短告诉用户即可，不要等待。',
    parameters: Type.Object(
      {
        delegation_id: Type.String({
          description: 'delegate_to_bot 返回的 delegation_id（dlg_…）',
        }),
        message: Type.String({
          description: `补充内容（要改什么 / 补充什么），≤ ${DELEGATION_TASK_MAX_CHARS} 字`,
        }),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      result(await delegation.updateFromTool(identity, params.delegation_id, params.message)),
  };

  const listDelegations: ToolDefinition<{ status?: 'active' | 'done' | 'all'; bot_id?: string }> = {
    name: 'list_delegations',
    description:
      '列出与你有关的委派（你发出的和你收到的，最多 20 条、新→旧）：id、方向、对方、状态、时间、任务摘要、结果摘要。' +
      '用途：回答「我委托过谁做过什么」、拿 delegation_id 做追加（update_delegation）/ 取消（cancel_delegation）、' +
      '根据历史结果发起新委派（把需要的上下文写进新 task）。',
    parameters: Type.Object(
      {
        status: Type.Optional(
          Type.Union([Type.Literal('active'), Type.Literal('done'), Type.Literal('all')], {
            description: 'active=进行中；done=已结束；all=全部（默认）',
          }),
        ),
        bot_id: Type.Optional(Type.String({ description: '只看与这个员工之间的委派（可选）' })),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      result(
        await delegation.listFromTool(identity, {
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.bot_id !== undefined ? { botId: params.bot_id } : {}),
        }),
      ),
  };

  const messageBot: ToolDefinition<{
    bot_id: string;
    message: string;
    server?: string;
    source_message_ids?: string[];
  }> = {
    name: 'message_bot',
    description:
      '给通讯录里另一个员工发一条自由对话消息（用 list_bots 查 bot_id）：消息落在你们之间的持续对话里并唤醒对方。' +
      '与 delegate_to_bot 不同——不建委派任务、不出药丸、没有结果回执；适合对齐信息、补充上下文、追问或自由交流。' +
      '对方的回复（它的普通最终回复，或它调用的 message_bot）会自动回传并唤醒你；你在本轮结束时的普通最终回复也会自动回传并唤醒对方（跨实例目标例外：对方普通最终回复不会自动回传，需靠 message_bot 回话）。' +
      '如果目标员工来自团队服务器或其它来源（list_bots 输出里带 server=…），可以传 server 指定来源（如 server="local" 或团队服务器标识）；省略时优先本地 / 本服务器员工，再按 id 在可见来源中匹配，多个来源同 id 时必须指定 server。跨实例目标也可直接用本工具发消息。' +
      `message 写成对方能直接读懂的完整内容，≤ ${DELEGATION_TASK_MAX_CHARS} 字。` +
      `用户原话 / 带附件的消息要原样转给对方时，传 source_message_ids（当前对话里的原消息 id，≤ ${TASK_SOURCE_MESSAGES_MAX} 条）：宿主会把原文全文与附件复制到你们的配对会话并原样附在 message 之后（不截断、不计入 ${DELEGATION_TASK_MAX_CHARS} 字上限），message 里写你自己的引导语即可，不要重复抄原文（跨实例目标暂不支持携带附件）。` +
      '同一对员工之间连续往返过多会被自动暂停（冷却约 10 分钟）：不要用它来循环对刷，不要等待、不要轮询，发完本轮即可结束。',
    parameters: Type.Object(
      {
        bot_id: Type.String({ description: '收件员工的 id（list_bots 查到的 bot_…）' }),
        message: Type.String({ description: '要发给对方的内容（完整、可直接阅读）' }),
        server: Type.Optional(
          Type.String({
            description:
              '目标员工所在来源（list_bots 输出里的 server=…）；省略时优先本地 / 本服务器员工，再按 id 匹配其它可见来源，多个来源同 id 时必须指定',
          }),
        ),
        source_message_ids: Type.Optional(
          Type.Array(Type.String(), {
            description: `当前对话里的原消息 id（msg_…，最多 ${TASK_SOURCE_MESSAGES_MAX} 条）：宿主把原文全文与附件原样附在 message 之后（不截断、不计入字数上限），message 里不要重复抄原文`,
          }),
        ),
      },
      { additionalProperties: false },
    ),
    execute: async (params) =>
      result(
        await delegation.messageBot(identity, {
          botId: params.bot_id,
          message: params.message,
          ...(params.server !== undefined ? { server: params.server } : {}),
          ...(params.source_message_ids !== undefined
            ? { sourceMessageIds: params.source_message_ids }
            : {}),
        }),
      ),
  };

  if (chatOnly) return [messageBot] as ToolDefinition[];

  return [
    delegateToBot,
    relayToBot,
    messageBot,
    cancelDelegation,
    updateDelegation,
    listDelegations,
  ] as ToolDefinition[];
}
