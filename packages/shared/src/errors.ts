/**
 * Error codes shared across core, main and renderer.
 * Renderer maps these to user-facing Chinese messages (see 01-conventions.md, "Error handling").
 */
export const ERROR_CODES = [
  // generic
  'INVALID_INPUT',
  /** 存储清理已有一次在跑（同一时刻只允许一个 storage.cleanup / 自动维护）。 */
  'STORAGE_CLEANUP_BUSY',
  'INTERNAL',
  'NOT_IMPLEMENTED',
  'NOT_FOUND',
  'ALREADY_EXISTS',
  'TIMEOUT',
  // startup / infra
  'KEYSTORE_UNAVAILABLE',
  'MASTER_KEY_LOCKED',
  'DB_OPEN_FAILED',
  'MIGRATION_FAILED',
  /**
   * 数据库由更高版本的应用写入（user_version 超出当前迁移目标），低版本拒绝
   * 打开。与 MIGRATION_FAILED 分码：渲染层据此出「版本过低」专用提示 + 检查
   * 更新入口，而不是泛化的启动失败原因。
   */
  'DB_FROM_NEWER_VERSION',
  'MIGRATION_BACKUP_FAILED',
  // model providers
  'PROVIDER_AUTH_FAILED',
  'PROVIDER_RATE_LIMITED',
  /** 厂商配额 / 欠费（免费额度用尽、余额不足）：Key 有效但额度问题，不能归成认证失败——能力工具据此区分「未配置引导」与「生成失败」。 */
  'PROVIDER_QUOTA',
  'PROVIDER_UNAVAILABLE',
  'PROVIDER_UNREACHABLE',
  // 模型能力未配置（inline setup 引导的机器可读信号，docs/design/18-inline-setup.md）
  'CAPABILITY_NOT_CONFIGURED',
  // model / context size
  'CONTEXT_TOO_LARGE',
  /** 模型输出达到上限被截断，任务没有完成（D93）。 */
  'OUTPUT_TRUNCATED',
  // runs
  'RUN_NOT_FOUND',
  'RUN_ALREADY_FINISHED',
  /**
   * W3（D78）：中断的任务有外部副作用台账行（已完成 / 结果未知），重试前须由
   * 用户在「检查后重试」面板核实（runs.retry 带 reviewed:true）。
   */
  'REVIEW_REQUIRED',
  // conversations / messages
  'CONVERSATION_READ_ONLY',
  /** D113：`bot_direct` 交换会话只读——用户不能在 Bot 之间的委托对话里发言。 */
  'EXCHANGE_READ_ONLY',
  'MESSAGE_NOT_RECALLABLE',
  // gateway / permissions
  'APPROVAL_DENIED',
  'APPROVAL_NOT_FOUND',
  /**
   * 完全控制档下仍然硬拒绝的灾难性命令（`rm -rf /`、写裸设备、格式化磁盘等）。
   * 不弹卡、不可批准——见 docs/design/13-permissions.md「权限级别」。
   */
  'CATASTROPHIC_COMMAND',
  /**
   * D155：命令守卫拦下的非硬灾难性命令——破坏关键应用数据（数据库 / 配置 /
   * 日志 / 备份 / Bot Home 写入）或目标无法确认（`killall -9 -r`、裸
   * `xargs rm -rf`）。与 CATASTROPHIC_COMMAND 分开，便于界面区分配置 / 数据
   * 破坏与系统破坏。
   */
  'COMMAND_GUARD_BLOCKED',
  /**
   * W4（D78）：`approvals.decide` 带的 payloadHash 与服务端审批内容不符（界面
   * 显示的是过期的卡片），决定不生效。
   */
  'APPROVAL_STALE',
  /**
   * W4（D78）：同一任务链里完全相同的外部操作已经完成，审批去重门不再建卡、
   * 不再执行（工具结果的错误码）。
   */
  'DUPLICATE_EFFECT',
  'PATH_OUT_OF_SCOPE',
  'STALE_FILE',
  'LEASE_TIMEOUT',
  'LEASE_HELD',
  /**
   * D75 §2.1 / §5.1：执行期硬拒写——对话轮（loop_type='turn'）与只读任务
   * （task_writes=false）的写路径（文件写、会写入的命令）一律拒绝。
   */
  'RUN_READ_ONLY',
  /**
   * D123：任务声明了写域（`start_task.writes` 为 glob 数组），目标路径不在域内。
   * 越域需要 `ask_user` 回对话轮改派或换域，不提供运行期扩域。
   */
  'WRITE_OUT_OF_DOMAIN',
  /** D123：目标路径被另一任务的运行期认领（claim）占用，需经 `send_to_task` 协商。 */
  'WRITE_CLAIMED',
  /** D123：`send_to_task` / `wait_for_task` 找不到同（Bot, 对话）的兄弟任务。 */
  'TASK_PEER_NOT_FOUND',
  /** D123：`send_to_task` / `wait_for_task` 的目标任务已经终态。 */
  'TASK_PEER_FINISHED',
  /** D123：`wait_for_task` 会形成等待环（A 等 B、B 等 A）。 */
  'TASK_WAIT_CYCLE',
  // workdirs
  'WORKDIR_MISSING',
  'WORKDIR_SWITCH_BLOCKED',
  'GIT_CLI_MISSING',
  /** A local git write (stage / unstage / discard / commit) failed; message carries git's stderr summary. */
  'GIT_WRITE_FAILED',
  // worktree 隔离（D140，todo/agent-autonomy-and-parallel-tasks.md §3.6）
  /** worktree 创建失败：git 不可用 / workdir 不是 git 仓库 / 目标路径冲突等原因在 message。 */
  'WORKTREE_CREATE_FAILED',
  /** worktree 改动以三方合并应用回工作目录时冲突：worktree 保留，冲突文件列表在 details。 */
  'WORKTREE_APPLY_CONFLICT',
  /** 任务没有 worktree（isolation 非 worktree）或 worktree 已被回收。 */
  'WORKTREE_NOT_AVAILABLE',
  // Bot Home (D154, docs/design/67-bot-home.md §3.5)
  /** A run that is not a `cwd:'home'` write task tried to write the Bot Home. */
  'BOT_HOME_READ_ONLY',
  /** Clearing the Bot Home while a non-terminal `cwd:'home'` task still uses it. */
  'BOT_HOME_BUSY',
  /** The home path is a symlink or its realpath is not exactly `bots/{id}/home`. */
  'BOT_HOME_INVALID',
  /**
   * 污点期外网被切断（D140-3）：工具结果用（对应 `request_network`），提示模型先申请
   * 网络授权再重试。
   */
  'NETWORK_BLOCKED',
  // environment (P06)
  'ENV_ITEM_UNKNOWN',
  'ENV_ITEM_UNSUPPORTED_PLATFORM',
  'ENV_ALREADY_INSTALLED',
  'ENV_INSTALL_FAILED',
  'ENV_VERIFY_FAILED',
  'ENV_CHECKSUM_MISMATCH',
  // skills (P08)
  'SKILL_IMPORT_FAILED',
  'SKILL_VALIDATION_FAILED',
  /** 自建草稿的 `_drafts/` 目录已消失（应用外被删/回收），dangling 行已随之清理。 */
  'SKILL_DRAFT_MISSING',
  // sandbox
  'SANDBOX_UNAVAILABLE',
  'SANDBOX_POLICY_DENIED',
  // browser (P11)
  'BROWSER_UNAVAILABLE',
  'BROWSER_PAGE_CLOSED',
  'BROWSER_NAVIGATION_FAILED',
  'BROWSER_BLOCKED',
  'BROWSER_REF_UNKNOWN',
  'BROWSER_BOT_DELETED',
  'BROWSER_CONVERSATION_DELETED',
  // W1 浏览器动作确定性：ref 指纹不符（派发前）、动作结果未知（派发后出错）、
  // 同一动作反复执行页面不变（熔断）。
  'BROWSER_REF_STALE',
  'BROWSER_OUTCOME_UNKNOWN',
  'BROWSER_NO_PROGRESS',
  // W8 自动接管：用户在查看窗口里点击 / 键入后该页面归用户操作（派发前拒绝）。
  'BROWSER_USER_CONTROL',
  // W7 确定性监看：后台页上找不到监看的元素（选择器未匹配）。
  'BROWSER_SELECTOR_NOT_FOUND',
  // MCP (D65)
  'MCP_CONNECT_FAILED',
  'MCP_SECRET_MISSING',
  'MCP_TOOL_NOT_FOUND',
  'MCP_CALL_FAILED',
  'MCP_SERVER_FAILED',
  // butler & delegation (D70 / D71)
  'BOT_UNDELETABLE',
  // project team (D92 T1a, docs/design/41-project-team.md)
  'PROJECT_LEAD_REQUIRED',
  // external agents (D72)
  'NOT_SUPPORTED',
  'AGENT_UNAVAILABLE',
  'AGENT_AUTH_REQUIRED',
  'AGENT_INCOMPATIBLE',
  /** Agent 自身的 OS 沙箱起不来（如 Linux 缺 bubblewrap / socat），run 不降级。 */
  'AGENT_SANDBOX_UNAVAILABLE',
  /** Agent 会读取的用户配置会绕过宿主的逐条确认（OpenCode 放行规则等），拒绝运行。 */
  'AGENT_CONFIG_UNSAFE',
  'AGENT_PROCESS_EXITED',
  'AGENT_FAILED',
  // connected apps / MCP OAuth (D73, docs/design/29-connected-apps.md)
  /** 运行时需要（重新）授权：未连接 / 令牌失效 / 需追加 scope；不计入 MCP 连接失败次数。 */
  'APP_AUTH_REQUIRED',
  'OAUTH_FLOW_FAILED',
  'OAUTH_FLOW_CANCELLED',
  'OAUTH_FLOW_TIMEOUT',
  /** 无任何客户端注册途径（无 CIMD / DCR / 预注册），需用户手填 client id。 */
  'OAUTH_CLIENT_REQUIRED',
  'OAUTH_ISSUER_MISMATCH',
  'OAUTH_INSECURE_ENDPOINT',
  'APP_CONNECTION_NOT_FOUND',
  /** MCPB 本地包（D73 P2 §6.5）：包损坏 / 清单非法 / 路径越界 / sha256 不符 / 运行时缺失。 */
  'MCPB_INVALID',
  'MCPB_INCOMPATIBLE',
  'MCPB_RUNTIME_MISSING',
  /** MCP Apps 渲染（D73 P3 §7.5）：资源已过期 / 无效（MIME、体积）/ 界面调用了未声明给 app 的工具 / 限流。 */
  'APP_UI_EXPIRED',
  'APP_UI_INVALID',
  'APP_UI_TOOL_NOT_ALLOWED',
  'APP_UI_RATE_LIMITED',
  /** 本机连接（todo/local-connector-authoring.md）：探测 / 校验不通过（原因在 message）。 */
  'LOCAL_CONNECTOR_REJECTED',
  /** 提案不存在、已被使用或已过期，需要让 Bot 重新发起。 */
  'LOCAL_CONNECTOR_EXPIRED',
  /** @deprecated 开发者模式门禁已移除，core 不再抛出；仅为兼容旧记录保留。 */
  'DEVELOPER_MODE_REQUIRED',
  /** 授权服务器与 MCP 服务不同站点的提案，`confirm` 缺少 `acknowledgeCrossSiteIssuer`。 */
  'LOCAL_CONNECTOR_ACK_REQUIRED',
  /** Bot 自制交互组件（D81）：卡片内容损坏 / 版本缺失 / 卡片与版本 sha256 不一致。 */
  'WIDGET_INVALID',
  /** Bot 组件能力桥（D81 P1）：一次性资源凭据已过期或不存在，需重新打开卡片。 */
  'WIDGET_RESOURCE_EXPIRED',
  /** Bot 组件能力桥（D81 P1）：能力桥调用超过每秒 / 在途上限。 */
  'WIDGET_RATE_LIMITED',
  /** Bot 组件能力桥（D81 P1）：KV 超出每组件配额（总字节 / 键数）。 */
  'WIDGET_STORAGE_QUOTA',
  /**
   * Bot 组件能力桥查询（D81 P2）：调用了本组件当前版本未登记的查询模板名
   * （模板随版本声明，更新模板需 widget_update 发新版本）。
   */
  'WIDGET_QUERY_UNKNOWN',
  /** Bot 组件能力桥查询（D81 P2）：参数不符 / SQL 无法编译 / 读了作用域外的数据 / 执行出错。 */
  'WIDGET_QUERY_FAILED',
  /** Bot 组件能力桥查询（D81 审查修复）：执行超过时限或内存上限，查询子进程已被中止。 */
  'WIDGET_QUERY_TIMEOUT',
  /** Bot 组件（D81 审查修复）：带查询模板的版本未在审查态展开过 SQL 就请求加载。 */
  'WIDGET_REVIEW_REQUIRED',
  /** Bot 组件（D81 审查修复）：每 Bot 组件数 / 版本总字节配额已满。 */
  'WIDGET_LIMIT',
  /** Bot 组件制作（D87）：制作 loop 没能交付（有阻断项 / 时限 / 预算 / 被取消），回执里有原因与 craftId。 */
  'WIDGET_CRAFT_FAILED',
  /** Bot 组件制作（D87）：没有可用于制作的模型（无内置模型、也没有可用的后台 Agent）。 */
  'WIDGET_CRAFT_UNAVAILABLE',
  /** 邮件通道（D84）：账号没交给当前 Bot / 登录失败 / 连不上 / 厂商预设还不能用。 */
  'MAIL_NOT_BOUND',
  'MAIL_AUTH_FAILED',
  'MAIL_CONNECT_FAILED',
  'MAIL_PROVIDER_UNAVAILABLE',
  /** 邮件原文超过 40MB 读取上限（无法完整读出附件）。 */
  'MAIL_MESSAGE_TOO_LARGE',
  /** 单个附件超过 25MB 下载上限。 */
  'MAIL_ATTACHMENT_TOO_LARGE',
  /** 附件副本落盘失败（宿主副本目录写入 / rename）。 */
  'MAIL_ATTACHMENT_WRITE_FAILED',
  /** 邮件原文无法解析（MIME 解析失败 / 原文为空，取不出附件）。 */
  'MAIL_PARSE_FAILED',
  /** 服务器拒绝了条件搜索（SEARCH 回 NO/BAD）：不是「没有符合条件的邮件」。 */
  'MAIL_SEARCH_FAILED',
  // macOS 分享接收（D94，docs/design/44-macos-share-extension.md）
  /** manifest / 路径 / 文件 / hash / 大小非法。 */
  'SHARE_INTAKE_INVALID',
  /** Bot / 项目不存在或已删除。 */
  'SHARE_TARGET_NOT_FOUND',
  /** 目标会话只读。 */
  'SHARE_TARGET_READ_ONLY',
  /** 超过单文件 / 总量上限。 */
  'SHARE_FILE_TOO_LARGE',
  /** workspace 副本物化失败。 */
  'SHARE_MATERIALIZE_FAILED',
  // project board (D103, docs/design/50-project-board.md)
  /** A board card was mutated from outside the board. */
  'BOARD_MANAGED',
  /** The project already has BOARD_MAX_COLUMNS columns. */
  'BOARD_LIMIT_COLUMNS',
  /** The project already has BOARD_MAX_CARDS cards. */
  'BOARD_LIMIT_CARDS',
  /** The last column of a board cannot be deleted. */
  'BOARD_LAST_COLUMN',
  /** Deleting a non-empty column requires deleteCards. */
  'BOARD_COLUMN_NOT_EMPTY',
  /** Card text is empty after trim. */
  'BOARD_TEXT_EMPTY',
  /** Board cron is tighter than BOARD_CRON_MIN_INTERVAL_MS (P2). */
  'BOARD_CRON_TOO_FREQUENT',
  /** The project is read-only, so the board cannot be edited. */
  'BOARD_PROJECT_READ_ONLY',
  /** The assignee is not an active non-butler member of the project (P2). */
  'BOARD_ASSIGNEE_INVALID',
  /** An in-flight or closed card cannot change assignee or schedule (P2). */
  'BOARD_LOCKED',
  // 插件系统（D104）
  /** 清单 / 包结构 / 路径 / 哈希非法。 */
  'PLUGIN_INVALID',
  /** 投稿本地预审的独立安全审查判定不通过（含恶意代码等 block 级发现），禁止投稿。 */
  'PLUGIN_REVIEW_BLOCKED',
  /** 投稿本地预审的独立安全审查无法完成（无可用模型 / 调用失败 / 无有效结论）。 */
  'PLUGIN_REVIEW_FAILED',
  /** format_version / engines / platforms 与当前环境不兼容。 */
  'PLUGIN_INCOMPATIBLE',
  /** 与已装内容冲突（技能名 / slug / name@version / 模板 id / 插件 id）。 */
  'PLUGIN_CONFLICT',
  /** 目标由插件管理，拒绝单项删除或结构改写。 */
  'PLUGIN_MANAGED',
  /** 清单含当前版本不认识的字段 / 能力类型（D105：提示升级 KepCup，不静默忽略）。 */
  'PLUGIN_UPGRADE_REQUIRED',
  /** 能力模型条目绑定的引擎未注册（D124 安装期校验；MEDIA_ENGINES 无此 id）。 */
  'PLUGIN_ENGINE_UNKNOWN',
  /** 能力模型条目指向的插件有多个实例且条目未指定 instance（D124 运行期）。 */
  'INSTANCE_AMBIGUOUS',
  // 插件运行时（D125，docs/design/61-plugin-runtime-platform.md §5）：协议 error 帧与
  // 托管适配器错误归一的插件侧错误码。P1 只定义 / 登记；运行时消费（崩溃 / 超时 /
  // 契约违规 / 网络拒绝的判定与映射）在 P2。
  /** 插件进程崩溃或被看门狗击杀（一插件一进程，崩溃即整个运行时不可用）。 */
  'PLUGIN_CRASHED',
  /** 调用超出能力契约超时（cancel + 击杀），见 61 §3.1 看门狗。 */
  'PLUGIN_TIMEOUT',
  /** 插件输入 / 输出违反协议或能力契约 schema（不重试、不部分投递）。 */
  'PLUGIN_CONTRACT_VIOLATION',
  /** host.net.fetch 命中清单白名单之外（或 SSRF 守卫拒绝），见 61 §3.3。 */
  'PLUGIN_NETWORK_DENIED',
  // 微应用运行时（D112，设计 55）
  /** 微应用清单 micro-app.json 校验失败（字段 / 闭合枚举外的能力 / 未实现的能力）。 */
  'MICRO_APP_MANIFEST_INVALID',
  /** 清单 spec 版本当前 KepCup 不认识（提示升级，不静默降级）。 */
  'MICRO_APP_UNSUPPORTED_SPEC',
  /** 桥调用声明之外的能力（微应用未在 permissions 里声明；55 §5.3）。 */
  'MICRO_APP_CAPABILITY_NOT_DECLARED',
  /** 用户在本运行会话拒绝或已撤销该能力（文案区分「未声明」与「你已拒绝」）。 */
  'MICRO_APP_CAPABILITY_DENIED',
  /** 宿主缺少该能力的配置（模型 / ASR / TTS 等；确认卡预检与运行期同码）。 */
  'MICRO_APP_CAPABILITY_NOT_CONFIGURED',
  /** 微应用模型用量超出三级预算（会话 / 每微应用每日 / 每 Bot 每日）。 */
  'MICRO_APP_AI_QUOTA',
  /** 本实例已有模型调用在途（并发 1）。 */
  'MICRO_APP_AI_BUSY',
  /** 模型暂时不可用（厂商错误 / 未配置）；微应用应显示可读错误并保留进度。 */
  'MICRO_APP_AI_UNAVAILABLE',
  /** 宿主断开能力桥（背压超窗 / 卡片卸载 / 桥重置）；在途调用以此收口，不要自动重试。 */
  'MICRO_APP_BRIDGE_CLOSED',
  /** 微应用无响应（心跳超时，55 §9.1）；不自动重试，由用户重新打开。 */
  'MICRO_APP_UNRESPONSIVE',
  // 主体缝（62.11 D138，docs/design/62-team-server/11-core-seams.md）
  /**
   * C14：设置的授权级别超过宿主上限（CoreServicesOptions.permissionCeiling，
   * 如禁用会脱离沙箱的 bypass），设置被拒绝。
   */
  'PERMISSION_CEILING',
  /**
   * C14 / 方法策略：当前调用者无权执行——多主体下全局无人值守写入被 core
   * 拒绝；宿主方法策略拒绝也复用此码。
   */
  'FORBIDDEN',
  /** 请求频率超限（团队层硬限流，如 team.profile.push 每成员每分钟 1 次）；`details.retryAfterSec` 给出重试等待。 */
  'RATE_LIMITED',
  // 团队层（62-team-server，62.03 / 62.09）：团队服务器对成员连接的业务错误码。
  /**
   * Bot 对该成员不可见（62.03 §4 可见性撤销）：成员与它的 direct 转为只读，
   * 历史可看、不能再发。
   */
  'BOT_NOT_VISIBLE',
  /** 成员已被禁用（62.03 D127）：登录 / 握手 / 后续调用一律拒绝。 */
  'MEMBER_DISABLED',
  /** 仅项目负责人可执行（62.09 §1 双负责人制：真人负责人专属动作，如移出成员、转交）。 */
  'NOT_PROJECT_LEAD',
  /**
   * 决议已过期 / 状态已变化（62.09 §2 签署绑定版本）：对旧版本的签署落到新
   * 内容上，签署不生效，需刷新后重签。
   */
  'RESOLUTION_STALE',
  /** 决议已锁定不可变更（62.09 §2）：通过后不可修改 / 作废 / 删除，修正只能起新决议。 */
  'RESOLUTION_LOCKED',
  // 好友层（62.04 D129v2）：dm 准入 = 仅好友；私有 Bot 配额码随 D128v2 下线。
  /** 非好友之间不能互发 dm（62.04 D129v2：先加好友再聊）。 */
  'NOT_FRIEND',
  /** 对方已经是好友，无需重复申请（62.04 D129v2）。 */
  'ALREADY_FRIENDS',
  /** 对方拒绝了你的好友申请（2026-11：被拉黑时的对外话术，不暴露拉黑语义）。 */
  'FRIEND_REQUEST_DECLINED',
  /** 对方已被你拉黑，无需重复拉黑（2026-11）。 */
  'ALREADY_BLOCKED',
  /** 该成员未被拉黑，无从解除（2026-11）。 */
  'NOT_BLOCKED',
  // 成员侧 Bot 面（B 方案 member-bots，todo/member-bots）：成员自建 Bot 的
  // 配额与工作路径边界；其余场景复用 FORBIDDEN / NOT_FOUND / BOT_NOT_VISIBLE。
  /**
   * 私有 Bot 数量已达上限（B-6，设置键 max-private-bots）：创建时本人配额满、
   * 或转交时目标成员配额满，均返回此码。
   */
  'BOT_LIMIT_REACHED',
  /** 工作路径不在允许集合（B-10：管理员启用根 ∪ 本人 workdirs 子树 ∪ 自动分配的 bots 目录）。 */
  'WORKDIR_NOT_ALLOWED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export interface SerializedAppError {
  code: string;
  message: string;
  details?: unknown;
}

export class AppError extends Error {
  readonly code: ErrorCode | string;
  readonly details?: unknown;

  constructor(code: ErrorCode | string, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }

  toJSON(): SerializedAppError {
    return { code: this.code, message: this.message, details: this.details };
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}

/**
 * 结构化错误标记（`AppError.details`，2026-12 修订）：失败来自外部来源本身不可得
 * （远端抓取失败 / 内容不符合入库条件 / 沙箱不可用 / 来源已删除或撤回等「不可抗力」）。
 * 调用方（wiki 入库终态失败）据此静默留痕，不再发 `app.notice` 通知。
 * 用 details 标记而非新增错误码：既有错误码映射与调用方零影响。
 */
export const APP_ERROR_EXTERNAL_UNAVAILABLE = 'externalUnavailable';

function withUnavailableFlag(details: unknown): Record<string, unknown> {
  const base =
    typeof details === 'object' && details !== null && !Array.isArray(details)
      ? (details as Record<string, unknown>)
      : {};
  return { ...base, [APP_ERROR_EXTERNAL_UNAVAILABLE]: true };
}

/** 新建一条带「外部来源不可抗力」标记的 AppError。 */
export function externalUnavailableError(
  code: ErrorCode | string,
  message: string,
  details?: unknown,
): AppError {
  return new AppError(code, message, withUnavailableFlag(details));
}

/** 给已有 AppError 打上「外部来源不可抗力」标记（保留 code / message / details）。 */
export function markExternalUnavailable(error: AppError): AppError {
  return new AppError(error.code, error.message, withUnavailableFlag(error.details));
}

/** 是否为带「外部来源不可抗力」标记的错误。 */
export function isExternalUnavailableError(error: unknown): boolean {
  if (!(error instanceof AppError)) return false;
  const details = error.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    (details as Record<string, unknown>)[APP_ERROR_EXTERNAL_UNAVAILABLE] === true
  );
}
