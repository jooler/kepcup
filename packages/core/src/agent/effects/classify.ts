import { stripMentionNoise } from '@kepcup/shared';

import type { ToolRisk } from '../../mcp/risk.js';

/**
 * 工具调用的副作用类别（W2 外部副作用台账，todo/borrowings-from-personal-agents.md；
 * 与 D67 docs/design/24-durable-execution.md 的 replay 分类对齐）：
 *
 * - `none`：只读 / 无副作用，重做安全（D67 `safe`）——不进台账。
 * - `local`：只改本机或应用内状态，且可撤销 / 可重做（write / edit 有 revert；
 *   记忆、定时、应用内消息、任务；沙箱内的 bash）——不进台账。
 * - `external`：离开本机或不可撤销（D67 `unsafe`）：浏览器的点击 / 输入 / 按键、
 *   非只读 MCP 工具、git 远程、沙箱外命令、委派给其他 Bot、@ 其他 Bot 的消息——
 *   执行前写 `executing`，结束后结。
 *
 * 词表即全部内置工具名（tool-effects 单测断言没有遗漏）；**未登记的工具名一律
 * 按 external**（保守：只多记一行，不改变行为）。
 */
export type EffectClass = 'none' | 'local' | 'external';

export interface EffectClassContext {
  /** W5 风险档：给出即按 MCP 工具分类（read → none，write / destructive → external）。 */
  mcpRisk?: ToolRisk;
  /**
   * 该调用已确定在沙箱外执行（网关在执行已批准的命令前经 tool-call scope 报告，
   * 见 recorder 的 escalate）。
   */
  unsandboxed?: boolean;
}

type Rule = EffectClass | ((params: Record<string, unknown>) => EffectClass);

/**
 * 正文里是否有「像一次 @」的片段（send_message 的台账判定用）。
 *
 * 分类发生在工具网关（recorder 的 begin），此刻拿不到项目组成员候选——成员列表只在
 * orchestrator 侧——所以不能用 shared 的 resolveTextMentions 精确解析。退化口径：用同一个
 * stripMentionNoise 剥掉代码块与「>」引用行（不复制解析器的正则），再看剩下文字里有没有
 * 落在提及边界上的 @（邮箱 a@b.com 的 @ 前是字母 / 数字，排除）。
 *
 * 取舍：这是 resolveTextMentions 的**保守超集**——正文里写了 @某名字 但那个名字不是本项目组
 * 成员时也会记一行 external。台账只多记一行（与「未登记工具名一律按 external」同口径），
 * 不改变投递行为；宁可多记，不漏记对外投递。
 */
export function hasTextMention(text: unknown): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  return /(?<=^|[^\p{L}\p{N}_@-])@/u.test(stripMentionNoise(text));
}

/**
 * 内置工具词表（tools/**、wiki/maintenance-tools.ts、skills/authoring-tools.ts、widgets/craft/tools.ts 的
 * 全部 ToolDefinition 名；pi-coding-agent 的 read / write / edit / ls / find /
 * grep / bash）。新增内置工具必须在这里登记。
 */
/** D90：`when` 是 now（立即派发给执行者；与 core 的 parseWhen 同口径，忽略大小写与首尾空白）→ external，其余 local。 */
const whenNow: Rule = (params) => {
  const when = params['when'];
  return typeof when === 'string' && when.trim().toLowerCase() === 'now' ? 'external' : 'local';
};

const BUILTIN_EFFECTS: Readonly<Record<string, Rule>> = {
  // --- 文件与命令（coding-tools；wiki 维护 / 技能生成各有同名的受限版本）---
  read: 'none',
  ls: 'none',
  find: 'none',
  grep: 'none',
  write: 'local',
  edit: 'local',
  /** wiki 维护 loop 删除 Wiki 页面（Bot 自己的 wiki 目录，git 版本可恢复）。 */
  delete: 'local',
  /**
   * 沙箱内执行 → local（沙箱外由网关 escalate，见 EffectClassContext.unsandboxed）。
   * 确认模式（沙箱不可用）下：白名单只读命令 → 仍 local；需批准的命令在执行前
   * escalate → external。技能生成 loop 的 bash 只在沙箱里跑（fail-closed）。
   *
   * 已定（W2 复查）：沙箱内**联网**的命令（curl POST、npm publish、git push
   * 走 https 等）同样按 local、不进台账——逐条记录会让几乎每个编程任务都触发
   * W3-P1 的「检查后重试」门。所以台账不覆盖沙箱内命令；W3-P1 面板文案须写明
   * 「沙箱内执行的命令不在此清单中，请查看执行记录」。
   */
  bash: 'local',
  /** 用户逐条批准后在沙箱外执行。 */
  request_unsandboxed: 'external',
  /** git push / pull / fetch / clone…：沙箱外、用用户凭据访问远端。 */
  git_remote: 'external',
  /** D152 SSH 运维：列已绑定主机是只读查询；远程执行在用户的目标主机上运行 → external。 */
  ssh_hosts: 'none',
  ssh_exec: 'external',
  /** D152 Phase 5B SFTP：列远端目录只读；下载 / 上传跨主机边界 → external。 */
  ssh_sftp_list: 'none',
  ssh_sftp_read: 'external',
  ssh_sftp_write: 'external',
  request_access: 'local',
  /** D140-3：`request_network` 只提交网络授权卡（回执），无外部副作用——与 request_access 同类。 */
  request_network: 'local',
  acquire_workdir_write: 'local',
  request_environment: 'local',
  /** 连接应用（D73）：只记下本 run 的 setup 需求（run 中断、对话出连接卡），与 request_* 同类。 */
  app_request_connection: 'local',
  /** 插件市场（D104 P1-3）：检索只读；安装请求只记下确认卡需求（run 中断），Bot 侧无外部副作用。 */
  plugin_search: 'none',
  plugin_request_install: 'local',
  /** 能力按需发现（D91，由 D73 P2 §6.3 泛化）：只在本 run 的能力范围里搜索，无副作用。 */
  capability_search: 'none',
  /**
   * 分发器：被调工具的风险只有调用时才知道（静态词表无从分级）→ 按外部副作用保守登记；
   * 真实工具返回的回执 / 不确定结果照常进台账（经 `mcpOf` 按被调工具细分）。
   */
  capability_call: 'external',
  /** 本机连接：手册只读；提案只记下确认卡需求，落库须用户确认，Bot 侧无外部副作用。 */
  app_local_connector_guide: 'none',
  app_propose_local_connector: 'local',

  // --- 浏览器（W1）：GET 导航可安全重做（与 W1 一致：browser_open 失败按 not_started）---
  browser_open: 'none',
  browser_snapshot: 'none',
  browser_screenshot: 'none',
  browser_scroll: 'none',
  browser_back: 'none',
  browser_close: 'none',
  /** 只清本 Bot 自己浏览器资料里的本地存储与缓存（应用内状态，可重做）。 */
  browser_clear_data: 'local',
  browser_click: 'external',
  browser_type: 'external',
  browser_press: 'external',

  // --- 对话与消息 ---
  /**
   * 应用内消息（本机对话，无外部渠道）→ local；@ 了其他 Bot 时会触发它们执行
   * （与委派同类）→ external。两种 @ 都算：显式 mention_bot_ids，以及正文里的
   * @成员名（Bot 打不出结构化 token，core 用 resolveTextMentions 解析正文补齐，
   * 见 tools/index.ts 与 shared 的 mentions.ts）。
   */
  send_message: (params) => {
    const mentions = params['mention_bot_ids'];
    if (Array.isArray(mentions) && mentions.length > 0) return 'external';
    return hasTextMention(params['text']) ? 'external' : 'local';
  },
  skip_reply: 'none',
  search_messages: 'none',
  get_messages_around: 'none',
  list_my_conversations: 'none',
  /** 非文本附件会复制进 workspace。 */
  get_attachment: 'local',
  list_my_runs: 'none',
  get_run: 'none',
  get_run_steps: 'none',
  inspect_task_process: 'none',
  ask_user: 'none',
  ask_question: 'none',

  // --- 任务、SubAgent、委派 ---
  start_task: 'local',
  inject_task: 'local',
  cancel_task: 'local',
  list_tasks: 'none',
  /** D123：给兄弟任务发消息（写入接收方私有时间线，可能改变它的后续动作）。 */
  send_to_task: 'local',
  /** D123：等待兄弟任务终态（只读它的结果摘要）。 */
  wait_for_task: 'none',
  /** D123：运行期路径认领 / 释放（纯内存协调状态）。 */
  claim: 'none',
  release: 'none',
  /** 宿主 SubAgent（D66）：子 run 自己的外部调用按子 run 入账。 */
  delegate_task: 'local',
  collect_delegate_results: 'none',
  /** 跨 Bot 委派（D71）：另一个 Bot 会据此执行（可能有它自己的外部动作）。 */
  delegate_to_bot: 'external',
  /** D149：代发会把一条用户消息落进另一个 Bot 的对话并触发它执行 → external。 */
  relay_to_bot: 'external',
  /** D157：Bot 间自由对话（配对会话）会唤醒另一个 Bot 执行 → external。 */
  message_bot: 'external',
  cancel_delegation: 'local',
  /** D114：追加补充（可能被注入对方在跑的任务 loop，随任务执行）。 */
  update_delegation: 'external',
  list_delegations: 'none',

  // --- 记忆、画像、Wiki、定时 ---
  remember: 'local',
  recall_memory: 'none',
  get_user_profile: 'none',
  list_commitments: 'none',
  memory_feedback: 'local',
  forget: 'local',
  propose_profile_change: 'local',
  wiki_search: 'none',
  wiki_read: 'none',
  wiki_enqueue: 'local',
  /** D92 T1b WP10: queues a host-side removal job (receipt only, reversible via git). */
  wiki_remove_source: 'local',
  schedule: 'local',
  list_schedules: 'none',
  cancel_schedule: 'local',
  /** D80: posts a visible card (in-app, like a message); the click creates the schedule. */
  offer_schedule: 'local',
  /** W7: the host fetches the page later (read-only GET of a user-given URL). */
  watch_create: 'local',
  watch_list: 'none',
  watch_stop: 'local',
  /** D84：读邮箱不改外部状态。 */
  mail_list: 'none',
  mail_read: 'none',
  mail_search: 'none',
  mail_accounts: 'none',
  /** 读取远程邮件附件并在本机 workspace 写一份宿主副本：本机状态，可重下。 */
  mail_download_attachment: 'local',
  /** 对话内请用户添加邮箱（不改外部状态，只中断等设置）。 */
  mail_request_setup: 'local',
  /** 发出去的信收不回来。 */
  mail_send: 'external',
  /**
   * D144 邮箱内部写操作：改的是用户自己邮箱在服务器上的状态（已读旗标、标签、
   * 位置、文件夹）。可逆但确实改了外部状态，按 external 记台账。
   */
  mail_mark: 'external',
  mail_tag: 'external',
  mail_move: 'external',
  mail_delete: 'external',
  mail_draft: 'external',
  mail_folders: 'external',

  // --- 联网读取与媒体（调用云端服务，但不改外部状态；重做只多花费用）---
  web_search: 'none',
  web_fetch: 'none',
  understand_image: 'none',
  transcribe_audio: 'none',
  generate_image: 'local',
  generate_speech: 'local',
  generate_video: 'local',

  // --- Bot 组件（D81 / D87）：本机库写入 + 发卡；制作 loop 的工具只动草稿目录 ---
  widget_craft: 'local',
  present: 'local',
  widget_publish: 'local',
  widget_read_state: 'none',
  widget_check: 'none',
  // D112：微应用诊断只读工具（任务面）与 SDK 契约自省（制作 loop，只读）。
  micro_app_diagnostics_read: 'none',
  micro_app_sdk_inspect: 'none',
  widget_template: 'local',
  stage_done: 'none',
  submit_review: 'none',

  // --- 工作流（D74 docs/design/74-bot-workflows.md）：定义读写是 Bot 自己的文件；运行 = 步骤各自记账 ---
  workflow_list: 'none',
  workflow_get: 'none',
  workflow_save: 'local',
  workflow_delete: 'local',
  workflow_run: 'local',

  // --- 技能、引导、管家 ---
  create_skill: 'local',
  save_profile: 'local',
  finish_setup: 'local',
  list_bots: 'none',
  suggest_route: 'none',
  propose_bots: 'local',
  propose_bot: 'local',
  propose_project: 'local',
  /** D88：只读盘点；移交卡只提交审批，执行在用户确认后由宿主完成。 */
  inspect_bot_assets: 'none',
  propose_handover: 'local',
  // 分组负责人（分组大管家）：跨成员写操作（确认卡后由宿主确定性执行）——应用内状态。
  create_group_member: 'local',
  delete_group_member: 'local',
  set_member_workdir: 'local',
  set_member_plugins: 'local',
  enable_member_plugin: 'local',

  /**
   * D90 工作台（仅管家、仅对话轮）：事项 / 备忘都是应用内状态且可撤销（事项「已取消」可重新打开、
   * 备忘软删可恢复）；派发消息由宿主在目标对话里追加，不离开本机。`list_*` 只读 = none
   * （与 external/capabilities.ts 的 READ_ONLY_TOOLS 一致，tool-effects 单测强制）。
   */
  list_todos: 'none',
  /**
   * `when: 'now'` 让另一个 Bot 立刻动起来（宿主追加一条派发消息并触发它的一轮）→ external：崩溃重放
   * 时要避免重复派发（同 send_message 带 @ 的口径）；草案 / 排期（到点才派发）仍是 local。
   */
  create_todo: whenNow,
  update_todo: whenNow,
  close_todo: 'local',
  list_memos: 'none',
  create_memo: 'local',
  update_memo: 'local',
  delete_memo: 'local',
  /**
   * 工作台待办清单（「待办」tab，所有 Bot、对话轮与任务轮）：应用内状态，写入 = 本机清单
   * 变更（含 Bot 创建时自动打开「显示工作台」的本地设置写入），不离开本机。
   */
  checklist_list: 'none',
  checklist_add: 'local',
  checklist_update: 'local',
  checklist_set_done: 'local',
  checklist_delete: 'local',
  checklist_list_feedback: 'none',
  checklist_add_feedback: 'local',
  /**
   * Bot OKR（右栏任务 tab 顶部，docs/design/75-bot-okr.md）：本机清单状态，不离开本机。
   */
  okr_list: 'none',
  okr_create: 'local',
  okr_update: 'local',
  okr_delete: 'local',
  okr_add_key_result: 'local',
  okr_update_key_result: 'local',
  okr_delete_key_result: 'local',

  // --- 对话内应用设置：查目录只读；修改 = 本机设置写入 / 出卡（回执卡可撤销）---
  settings_search: 'none',
  settings_read: 'none',
  settings_change: 'local',
};

/** All built-in tool names registered in the classifier (tests assert coverage). */
export const CLASSIFIED_BUILTIN_TOOLS: readonly string[] = Object.keys(BUILTIN_EFFECTS);

/** Whether `toolName` is a registered built-in tool name. */
export function isClassifiedBuiltin(toolName: string): boolean {
  return Object.hasOwn(BUILTIN_EFFECTS, toolName);
}

/**
 * The effect class of one call. MCP tools (risk given) go by their W5 risk;
 * built-ins by the table (some look at params); an unsandboxed escalation
 * makes any call external; unknown names are external (conservative).
 */
export function effectClassOf(
  toolName: string,
  params: unknown,
  ctx: EffectClassContext = {},
): EffectClass {
  if (ctx.unsandboxed === true) return 'external';
  if (ctx.mcpRisk !== undefined) return ctx.mcpRisk === 'read' ? 'none' : 'external';
  if (!Object.hasOwn(BUILTIN_EFFECTS, toolName)) return 'external';
  const rule = BUILTIN_EFFECTS[toolName]!;
  if (typeof rule === 'string') return rule;
  const record =
    params !== null && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  return rule(record);
}
