import { SETTING_DIRECT_TRIGGERS, type Message, type TriggerReason } from '@kepcup/shared';

/**
 * 档位裁定的 run 上下文（todo/conversational-app-setup.md §5.3 第 1、2 条）：本 run 的触发是否
 * 来自用户本人、本 run 是否接触过不可信内容。纯函数，orchestrator 在 run 开始时 / 工具调用时用。
 */

/**
 * 触发批是否「用户本人发起」：批里每条消息都是用户本人发的普通消息——不是组件回传
 * （`origin: 'widget'`）、不是跨 Bot 代发（`origin: 'delegation'`），也没有系统事件或其他 Bot
 * 的发言（项目组里其他 Bot 的 mention / reply、邮件 / 监看 / 定时唤醒的内部事件都会让它为 false）。
 * 合并批（D75 §3.2）的每一部分的触发原因也都必须在直改白名单里。空批 = false。
 */
export function triggerFromUser(input: {
  messages: readonly Message[];
  /** 合并批各部分的触发原因（缺省 = 单批，只看 `reason`）。 */
  partReasons?: readonly TriggerReason[] | undefined;
}): boolean {
  if (input.messages.length === 0) return false;
  if (
    input.partReasons !== undefined &&
    !input.partReasons.every((r) => SETTING_DIRECT_TRIGGERS.has(r))
  ) {
    return false;
  }
  return input.messages.every((message) => {
    if (message.senderType !== 'user' || message.kind !== 'text') return false;
    return (message.content as { origin?: string } | undefined)?.origin === undefined;
  });
}

/**
 * 不会把外部内容带进本 run 的工具（§5.3 第 2 条的反面，白名单）：宿主自己的读写、出卡、发消息、
 * 记忆写入、定时等。**不在这里的一律按不可信处理**（含 `mcp_*`、`app_*` 连接工具与以后新增的
 * 工具）——新工具必须在这里或 {@link UNTRUSTED_TOOLS} 里显式登记（单测强制），默认偏严。
 */
export const TRUSTED_TOOLS: ReadonlySet<string> = new Set([
  // 对话与发消息
  'send_message',
  'skip_reply',
  'present',
  // 设置、定时、记忆写入（Bot 自己的输入，不读外部内容）
  'settings_search',
  'settings_read',
  'settings_change',
  'schedule',
  'list_schedules',
  'cancel_schedule',
  'offer_schedule',
  'watch_stop',
  'remember',
  'forget',
  'memory_feedback',
  'get_user_profile',
  'wiki_enqueue',
  // D92 T1b WP10: a hosted write registering a queued removal (receipt only).
  'wiki_remove_source',
  // 提问 / 提议（结果是用户的决定或宿主回执）
  'ask_user',
  'ask_question',
  'propose_profile_change',
  'propose_bots',
  'propose_bot',
  'propose_project',
  'propose_handover',
  'suggest_route',
  'save_profile',
  'finish_setup',
  // 任务与委派的管理动作（结果另由任务结果 / 委派结果送回，那条路径按不可信看待）
  'start_task',
  'inject_task',
  'cancel_task',
  // D123：任务间消息只回执（接收方的结果另经 wait_for_task 按不可信回来）；
  // claim / release 是宿主回执。
  'send_to_task',
  'claim',
  'release',
  'delegate_to_bot',
  // D149：代发只回执（消息落进对方对话，结果不回到本 run）；与委派同口径。
  'relay_to_bot',
  // D157：自由对话消息同样只回执（落到配对会话并唤醒对方，结果不回到本 run）。
  'message_bot',
  'cancel_delegation',
  // D114：追加补充只回执（补充内容进对方任务 loop，随委派结果按不可信回来）；
  // list_delegations 读用户自己的委派台账，同 list_* 归不可信。
  'update_delegation',
  'list_bots',
  // 工作台（D90）：写入是宿主侧的事项 / 备忘变更，只回执（list_* 读用户写的内容，在 UNTRUSTED_TOOLS）
  'create_todo',
  'update_todo',
  'close_todo',
  'create_memo',
  'update_memo',
  'delete_memo',
  // 工作台待办清单（「待办」tab）：写入是宿主侧的清单变更，只回执（list 读用户写的待办，在 UNTRUSTED_TOOLS）
  'checklist_add',
  'checklist_update',
  'checklist_set_done',
  'checklist_delete',
  'checklist_add_feedback',
  // Bot OKR（右栏任务 tab 顶部）：宿主侧本机状态变更，只回执（okr_list 读用户 / 模型写的标题，在 UNTRUSTED_TOOLS）
  'okr_create',
  'okr_update',
  'okr_delete',
  'okr_add_key_result',
  'okr_update_key_result',
  'okr_delete_key_result',
  // 宿主侧的写、申请与安装（只回执，不回外部内容）
  'write',
  'edit',
  'delete',
  'request_access',
  // D140-3：request_network 的结果只是授权回执，不带回外部内容。
  'request_network',
  'acquire_workdir_write',
  'request_environment',
  'create_skill',
  'generate_image',
  'generate_speech',
  'generate_video',
  'widget_publish',
  // D74 工作流：保存只回校验回执（不读外部内容）；列表 / 读取 / 运行在不可信清单。
  'workflow_save',
  'mail_accounts',
  'mail_request_setup',
  'mail_send',
  'app_request_connection',
  'app_local_connector_guide',
  'app_propose_local_connector',
  // 插件安装请求只记下确认卡需求（宿主校验，不读外部内容）
  'plugin_request_install',
  // 分组负责人（分组大管家）：跨成员写操作只回确认卡 / 宿主回执，不读外部内容。
  'create_group_member',
  'delete_group_member',
  'set_member_workdir',
  'set_member_plugins',
  'enable_member_plugin',
]);

/**
 * 显式登记为不可信的内置工具：网页、邮件、浏览器、附件、文件与命令输出、知识库 / 记忆 / 历史
 * 消息（可能夹带外部内容）、任务与子代理的结果、连接应用。与 {@link TRUSTED_TOOLS} 不相交；
 * 两者之外的名字（MCP / 连接应用的动态工具、未来新增的工具）同样按不可信处理。
 */
export const UNTRUSTED_TOOLS: ReadonlySet<string> = new Set([
  // 插件检索返回市场索引里的文案（外部内容）
  'plugin_search',
  'web_search',
  'web_fetch',
  'mail_list',
  'mail_read',
  'mail_search',
  'mail_download_attachment',
  // D144：写操作回执可能回显服务器错误文本与服务器侧文件夹名（外部内容），按不可信处理。
  'mail_mark',
  'mail_tag',
  'mail_move',
  'mail_delete',
  'mail_draft',
  'mail_folders',
  // D152：SSH 主机清单（用户 / 远端文本）、远程命令输出与 SFTP 远端目录 / 路径都是外部内容。
  'ssh_hosts',
  'ssh_exec',
  'ssh_sftp_list',
  'ssh_sftp_read',
  'ssh_sftp_write',
  'get_attachment',
  'understand_image',
  'transcribe_audio',
  'read',
  'ls',
  'find',
  'grep',
  'bash',
  'request_unsandboxed',
  'git_remote',
  'search_messages',
  'get_messages_around',
  'list_my_conversations',
  'list_my_runs',
  'get_run',
  'get_run_steps',
  // 任务完整轨迹（工具参数 / 输出 / 模型文本），按不可信数据处理。
  'inspect_task_process',
  'list_tasks',
  // D114：委派台账带对方 Bot 的任务 / 结果摘要（外部内容）
  'list_delegations',
  'list_todos',
  'list_memos',
  'checklist_list',
  'checklist_list_feedback',
  'okr_list',
  'recall_memory',
  'list_commitments',
  'wiki_search',
  'wiki_read',
  'watch_create',
  'watch_list',
  'delegate_task',
  'collect_delegate_results',
  // D123：兄弟任务的结果摘要同样是任务输出（外部内容）。
  'wait_for_task',
  'widget_craft',
  'widget_read_state',
  // D74 工作流：列表 / 定义原文 / 运行输出都按不可信数据处理。
  'workflow_list',
  'workflow_get',
  'workflow_delete',
  'workflow_run',
  'widget_check',
  'widget_template',
  'stage_done',
  'submit_review',
  // D112：微应用诊断只读工具（任务面）与 SDK 契约自省（制作 loop）——只读，输出当数据。
  'micro_app_diagnostics_read',
  'micro_app_sdk_inspect',
  'inspect_bot_assets',
  'capability_search',
  'capability_call',
  'browser_open',
  'browser_snapshot',
  'browser_screenshot',
  'browser_scroll',
  'browser_back',
  'browser_close',
  'browser_clear_data',
  'browser_click',
  'browser_type',
  'browser_press',
]);

/** 这次工具调用会不会把不可信内容带进本 run：不在可信白名单里的都算（未知工具默认不可信）。 */
export function isUntrustedReadTool(toolName: string): boolean {
  return !TRUSTED_TOOLS.has(toolName);
}

/**
 * 触发批本身带不可信内容（§5.3 第 2 条「附件正文」）：带附件的消息（图片会直接进视觉通道、
 * 其余附件模型可随时读取）——本 run 从一开始就按读过不可信内容处理。
 */
export function triggerCarriesUntrusted(messages: readonly Message[]): boolean {
  return messages.some((message) => message.attachments.length > 0);
}
