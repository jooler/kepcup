/**
 * Tunable parameters (initial values from docs/dev/01-conventions.md, "Tunable parameters").
 * These constants must not be duplicated elsewhere in code.
 */

import type { TriggerReason } from './domain/types.js';

/** Max number of recent messages injected into context. */
export const RECENT_MESSAGES_MAX = 30;
/** Token budget for injected recent messages. */
export const RECENT_MESSAGES_TOKEN_BUDGET = 4000;
/**
 * Update the rolling summary when unsummarized messages exceed this count.
 * @deprecated D151：对话压缩改按「用户轮」计数触发（{@link COMPACTION_ROUNDS_THRESHOLD}）；
 * 该常量仅保留给升级期遗留的 `conversation_summary` job。
 */
export const SUMMARY_TRIGGER_UNSUMMARIZED = 50;
/** D151：未被压缩覆盖的用户轮数达到该值时触发对话压缩（与占比阈值先到先触发）。 */
export const COMPACTION_ROUNDS_THRESHOLD = 50;
/** D151：最近 turn run 的 prompt tokens / 模型窗口达到该占比时触发对话压缩。 */
export const COMPACTION_CONTEXT_RATIO = 0.5;
/** D151：一次压缩后滚动摘要的最大字符数（超出硬截并标 partial）。 */
export const COMPACTION_SUMMARY_MAX_CHARS = 1600;
/** D151：最早一条未闭环轮超过该时长仍未闭环即视为放弃，随压缩一起移出尾部。 */
export const COMPACTION_ABANDONED_ROUND_MS = 24 * 60 * 60 * 1000;
/** D151：单次压缩结构化调用的超时；超时 / 失败不落库、不推进标记位。 */
export const COMPACTION_SUMMARY_TIMEOUT_MS = 60_000;
/** D151：单次压缩最多交给模型处理多少轮；更早轮次用确定性摘录兜底（标 partial）。 */
export const COMPACTION_MAX_ROUNDS_PER_JOB = 50;
/** D151：装配期安全硬顶——尾部估算超过窗口该比例时兜底裁剪（P2）。 */
export const COMPACTION_SAFETY_RATIO = 0.9;
/**
 * Circuit breaker of one collaboration episode (D92 T1a): at most this many
 * bot-initiated triggers are delivered per round; the next one pauses the
 * episode (the pending trigger is kept, not dropped).
 */
export const EPISODE_HOP_BREAKER = 12;
/**
 * Same-pair breaker: at most this many bot-initiated triggers between one
 * unordered bot pair per round (≈ 4 ping-pong rounds); the next one pauses.
 */
export const EPISODE_PINGPONG_BREAKER = 8;
/** Group-chat triage timeout in ms. */
export const TRIAGE_TIMEOUT_MS = 20_000;
/** Recent messages considered by group-chat triage. */
export const TRIAGE_RECENT_MESSAGES = 10;
/** Number of relevant memory entries injected. */
export const MEMORY_TOPK = 8;
/** RRF parameter for hybrid retrieval. */
export const RRF_K = 60;
/** Profile card token budget. */
export const PROFILE_CARD_TOKEN_BUDGET = 400;
/** Persona token budget. */
export const PERSONA_TOKEN_BUDGET = 800;
/** "My state" token budget. */
export const MY_STATE_TOKEN_BUDGET = 300;
/** Relevant-memory token budget. */
export const RELEVANT_MEMORY_TOKEN_BUDGET = 600;
/**
 * 重排（rerank）入参上限（成本控制，docs/design/16-capability-models.md「重排（rerank）」）：
 * query 是整轮消息 + 最近上下文的拼接，documents 是记忆条目全文（单条可达 2000 字）；
 * 不截断时单次 rerank 的 token 会被放大数倍，而长文本对相关性排序的边际收益很低。
 * 单一事实源：`media.rerank` RPC 的入参 schema 直接拒绝越界值；进程内调用方
 * （记忆检索 / 显式 memory.rerank）由 `MediaService.rerank` 按同值截断 / 封顶。
 */
export const RERANK_QUERY_MAX_CHARS = 512;
export const RERANK_DOCUMENT_MAX_CHARS = 300;
/** 单次送入重排的候选文档上限（检索侧候选上限 RETRIEVAL_RERANK_CANDIDATES 同为 20）。 */
export const RERANK_MAX_DOCUMENTS = 20;
/** 单次返回（top_n）上限，与注入记忆的 top-K（MEMORY_TOPK）对齐。 */
export const RERANK_MAX_TOP_N = 8;
/** Wiki topic index token budget. */
export const WIKI_TOPICS_TOKEN_BUDGET = 200;
/** Skills list token budget. */
export const SKILLS_LIST_TOKEN_BUDGET = 500;
/** Workdir info budget (incl. AGENTS.md). */
export const WORKDIR_CONTEXT_TOKEN_BUDGET = 1500;
/** Max characters of a single tool output returned to the model. */
export const TOOL_OUTPUT_MAX_CHARS = 30_000;
/** D93 P3：workspace 下的溢写目录（`<workspace>/.tool-output/<runId>/<seq>.txt`）。 */
export const TOOL_OUTPUT_SPILL_DIR = '.tool-output';
/** 溢写摘要保留的头部字符数（完整内容在文件里）。 */
export const TOOL_OUTPUT_SPILL_HEAD_CHARS = 8_000;
/** 溢写摘要保留的尾部字符数（错误 / 收尾信息通常在尾部）。 */
export const TOOL_OUTPUT_SPILL_TAIL_CHARS = 8_000;
/** get_run_steps 默认返回的步骤数。 */
export const GET_RUN_STEPS_DEFAULT_LIMIT = 20;
/** get_run_steps 单次最多返回的步骤数。 */
export const GET_RUN_STEPS_MAX_LIMIT = 50;
/**
 * Max turns of a single non-task run that still uses a step ceiling
 * (wiki / skill authoring / similar). Task Agent loops do **not** use this:
 * see TASK_MAX_TURNS (0 = unlimited; wall clock + token budget remain).
 */
export const RUN_MAX_TURNS = 60;

// --- Host SubAgent (delegate_task, docs/design/23-mcp-and-subagent.md D66) ------

/** Max turns of one delegated subagent run. */
export const SUBAGENT_MAX_TURNS = 20;
/** Hard wall-clock budget of one delegated subagent run; over-budget aborts and compresses what exists. */
export const SUBAGENT_TIMEOUT_MS = 600_000;
/** Max characters of the compressed conclusion returned to the main loop. */
export const SUBAGENT_RESULT_MAX_CHARS = 4_000;
/** Max delegations a single response run may perform (serial execution). */
export const SUBAGENT_MAX_PER_RUN = 3;
/** Light-model compression call timeout; failure falls back to truncation. */
export const SUBAGENT_COMPRESS_TIMEOUT_MS = 20_000;
/**
 * Max lanes one `delegate_task({ tasks })` fan-out call may start (D66 mode C,
 * docs/design/23-mcp-and-subagent.md); a larger request is rejected outright.
 */
export const SUBAGENT_FANOUT_MAX = 4;
/**
 * Max simultaneously *running* background branches per parent run (D66 mode B;
 * D75 §1.2: branches live inside the parent run — conversation-level
 * concurrency belongs to the task layer). Foreground fan-out lanes must also
 * fit under this cap: N + the parent's running background branches ≤ this.
 */
export const SUBAGENT_BACKGROUND_CONCURRENCY = 4;
/**
 * How long a parent run's end (`close()`) waits for its aborted sub runs to
 * settle before moving on (lease release, settle). A sub run that ignores the
 * abort keeps unwinding on its own; its writes are already refused once the
 * parent is terminal / released its lease (D75 writeDenial).
 */
export const SUBAGENT_CLOSE_GRACE_MS = 10_000;

// --- Butler & cross-bot delegation (D70 / D71, docs/design/27-butler-and-delegation.md) ---

/**
 * Max delegation depth (D71). First release is single-hop for every initiator
 * — the butler included: a delegated run may not delegate again (a 2-hop
 * chain would paste B's "已委托给 C" as A's result before C finishes).
 */
export const DELEGATION_MAX_DEPTH = 1;
/** Max characters of the task text one delegate_to_bot call may carry. */
export const DELEGATION_TASK_MAX_CHARS = 4000;
/**
 * system_event name of the follow-up injected into A when a delegation ends
 * (D71). (D66's former `delegate_result` injection is gone since D75: older
 * conversations may still hold such internal system messages.)
 */
export const DELEGATION_FOLLOWUP_EVENT = 'delegation_result';
/**
 * D157 follow-up: system_event name of the internal event delivered back into
 * the asker's origin conversation when the peer replies to a `message_bot`
 * chat (its ordinary final reply or a `message_bot` reply). Carries the reply
 * text, the pair conversation id / reply message id and the origin
 * (conversation + triggering message id).
 */
export const BOT_REPLY_EVENT = 'bot_reply';
/**
 * system_event name of the internal follow-up injected into the delegatee's
 * home chat when a delegation it received reaches a terminal state and the
 * user has spoken there since the received pill (so follow-up instructions
 * left in the delegatee's own conversation can resume).
 */
export const DELEGATION_DELEGATEE_FOLLOWUP_EVENT = 'delegation_delegatee_result';
/** Bounds of a butler `propose_bots` proposal (D70; D92 T1a renamed the tool). */
export const PROPOSE_BOTS_MIN = 3;
export const PROPOSE_BOTS_MAX = 5;
/** system_event name of the butler's route card (D70 suggest_route). */
export const ROUTE_SUGGESTION_EVENT = 'route_suggestion';
/** system_event name of the follow-up injected into the butler after a proposal is decided (D70). */
export const BUTLER_PROPOSAL_FOLLOWUP_EVENT = 'butler_proposal_result';
/** D88 资产移交：接手方 B 私聊里的「交接说明」系统事件。 */
export const BOT_HANDOVER_EVENT = 'bot_handover';
/** D88 资产移交：移交方 A 私聊里的「已移交」系统事件。 */
export const BOT_HANDED_OVER_EVENT = 'bot_handed_over';
/** D88：移交卡决定 / 执行完毕后注入发起方对话的 internal follow-up。 */
export const BOT_HANDOVER_FOLLOWUP_EVENT = 'bot_handover_result';
/** D88：一张移交卡最多的资产条目数（记忆条目另计，见 HANDOVER_MEMORY_MAX_ITEMS）。 */
export const HANDOVER_ITEMS_MAX = 100;
/** D88：交接要点（写进 B 的私聊）的字数上限。 */
export const HANDOVER_NOTE_MAX_CHARS = 2000;
/** D88 P1：一次移交最多复制的记忆条目数。 */
export const HANDOVER_MEMORY_MAX_ITEMS = 200;
/** D88 P1：`inspect_bot_assets` 的 memory_query 一次最多列出的候选记忆条数。 */
export const HANDOVER_MEMORY_QUERY_LIMIT = 50;
/**
 * `inspect_bot_assets` 的 `wiki_query` 一次最多列出的页（D88 P2）。整本或整个目录用目录条目
 * （`wiki:pages/`、`wiki:pages/{目录}/`）一项复制，不受它限制。
 */
export const HANDOVER_WIKI_QUERY_LIMIT = 100;
/**
 * 一次 Wiki 移交复制的总字节上限（D88 P2 独立审查 #6）：页 + 引用的原件 + D85 资产（含仓外
 * 二进制）。超过时条目在卡上置灰并写明大小，分目录 / 按页分几张卡移交。
 */
export const HANDOVER_WIKI_COPY_MAX_BYTES = 1024 * 1024 * 1024;
/**
 * system_event name of the follow-up injected into a bot after the user
 * decided on the propose_profile_change card a supervisor turn submitted
 * without waiting (D75 审查 M4).
 */
export const PROFILE_CHANGE_FOLLOWUP_EVENT = 'profile_change_result';

// --- Connected apps / MCP OAuth (D73, docs/design/29-connected-apps.md) ----------

/** KepCup 的 OAuth 客户端身份：CIMD 文档 URL 即 client_id，**永不更改**（设计 29 §5.2）。 */
export const KEPCUP_OAUTH_CLIENT_ID = 'https://kepcup.com/oauth/client.json';
/**
 * 本机 OAuth 回调的 3 个固定候选端口（RFC 8252 回环重定向，按序尝试；全占用再随机）。
 * 47615–47617 位于 IANA 用户端口段，未被 IANA 分配，也不在常见开发工具的默认端口内。
 */
export const OAUTH_CALLBACK_PORTS = [47615, 47616, 47617] as const;
export const OAUTH_CALLBACK_PATH = '/callback';
/** 一次交互授权流程的总时限。 */
export const OAUTH_FLOW_TIMEOUT_MS = 5 * 60_000;
/** access token 距过期不足该时长时 `token()` 主动刷新。 */
export const OAUTH_REFRESH_SKEW_MS = 60_000;
/** 发现 / 令牌端点响应体上限（防超大响应）。 */
export const OAUTH_METADATA_MAX_BYTES = 64 * 1024;

// --- MCP (D65, docs/design/23-mcp-and-subagent.md) -------------------------------

/**
 * 宿主「实例登录」临时进程标记（MCPB 包内 `kepcup.instanceLogin` 的配合约定）：
 * 插件管理界面的登录动作拉起临时进程时由宿主注入 `=1`；普通实例进程不带它，
 * 插件应据此只暴露内容工具、不暴露发码 / 登录工具（Bot 的工具面看不到登录）。
 */
export const PLUGIN_INSTANCE_LOGIN_ENV = 'KEPCUP_INSTANCE_LOGIN';

/**
 * 宿主支持「管理界面实例登录」的标记：实例的普通 MCPB 进程也会带 `=1`。插件据此
 * 在普通进程里隐藏发码 / 登录工具（登录只能走管理界面）；没有这个标记的旧宿主上，
 * 插件应继续暴露登录工具，让 Bot 仍能代登录。
 */
export const PLUGIN_INSTANCE_LOGIN_UI_ENV = 'KEPCUP_INSTANCE_LOGIN_UI';

/**
 * 宿主支持「账号 + 密码」实例登录的标记：普通 MCPB 实例进程与登录临时进程都带 `=1`。
 * 插件据此判断管理界面能否完成密码登录；旧宿主（只有 `LOGIN_UI` 标记）没有它时，
 * 插件应继续把 `login_with_password` 暴露给 Bot，保证仍能在对话里登录。
 */
export const PLUGIN_INSTANCE_PASSWORD_LOGIN_UI_ENV = 'KEPCUP_INSTANCE_PASSWORD_LOGIN_UI';

/** Single MCP tool call timeout (callTool). */
export const MCP_CALL_TIMEOUT_MS = 60_000;
/** MCP connect + tools/list budget for one (re)connect attempt. */
export const MCP_CONNECT_TIMEOUT_MS = 15_000;
/** Per-server tool cap (防失控工具面；与模型侧 64 字符工具名上限对齐的整数). */
export const MCP_TOOLS_PER_SERVER_MAX = 64;
/**
 * 插件清单 `contributions.mcp[].maxTools` 的硬顶：官方大型集成（如 NocoBase 全量插件
 * 接口）可在插件来源的 server 上放宽每服务器工具数上限，但不得无限放大工具面。
 * `McpServer.maxTools` 只在缺省 64 之外做覆盖，不影响任何权限判断。
 */
export const MCP_TOOLS_PER_SERVER_OVERRIDE_MAX = 1024;
/**
 * 连接应用工具名（`app_{slug}_{tool}`）长度上限（D73，design 29 §7）：外部智能体经宿主桥看到
 * `mcp__kepcup__{name}`（再留 13 字符），部分厂商工具名上限 64。
 */
export const APP_TOOL_NAME_MAX = 50;
/**
 * 污点外发控制（D73 P2，design 29 §8.3）：(Bot, 对话) 读取过连接应用数据后的污点时长；
 * 每次成功读取续期。D140-3 起为 60 分钟滑动（污点期改为切断外网而非逐命令弹卡，
 * 见 `request_network`）。
 */
export const APP_TAINT_TTL_MS = 60 * 60_000;
/** 污点外发卡片的外发内容全文上限（字符；超出截断并注明）。 */
export const EGRESS_TARGET_MAX_CHARS = 20_000;
/** 提示词 `<available_apps>` 最多列出的未连接目录应用数。 */
export const AVAILABLE_APPS_MAX = 30;
/** `<available_apps>` 里为本机连接保留的位置（其余由预置 / 目录条目补满 {@link AVAILABLE_APPS_MAX}）。 */
export const AVAILABLE_LOCAL_MAX = 10;
/**
 * 外部工具内联阈值（D91，由 D73 P2 §6.3 的 `APP_TOOLS_INLINE_MAX` 改名）：任务面上被挂载的
 * 应用工具总数超过它时，这些工具不再逐个放进工具列表，改走两件套 `capability_search` /
 * `capability_call`（run 内工具列表不变）。
 */
export const EXTERNAL_TOOLS_INLINE_MAX = 40;
/** `capability_search` 一次最多返回的工具数（D91，由 `APP_SEARCH_RESULTS_MAX` 改名）。 */
export const CAPABILITY_SEARCH_RESULTS_MAX = 20;
/**
 * `capability_search` 懒解析能力工具列表时单次调用最多等多久（D91）。超时的能力在结果里列为
 * 「暂时不可达」，连接在后台继续，下一次搜索命中缓存。
 */
export const CAPABILITY_RESOLVE_TIMEOUT_MS = 10_000;
/**
 * 某个能力列工具失败（连不上 / 超时）后，同一 run 内多久不再为它重连（D91 评审 p1）：冷却期内
 * `capability_search` 直接报「暂时不可达」。`McpService` 对对话轮（countFailure:false）的失败既不计预算
 * 也不退避，永久不可达的服务器会让每次 search 都重连、白等一轮连接超时。
 */
export const CAPABILITY_UNREACHABLE_COOLDOWN_MS = 30_000;
/** `start_task.capabilities` 去重后的数量上限（D91）。 */
export const TASK_CAPABILITIES_MAX = 8;
/**
 * 权限追加（step-up）计数窗口（D73 P2 §6.1，design 29 §5.4）：（对话, 连接）在该窗口内至多
 * 出一张 step-up 卡，超出时工具结果为普通失败文本。
 */
export const APP_STEP_UP_WINDOW_MS = 30 * 60_000;
/** stdio server crash retry cap before the server is marked failed. */
export const MCP_RECONNECT_MAX = 3;
/** Tools list cache TTL for HTTP servers that announce tool-list-change poorly. */
export const MCP_TOOL_LIST_CACHE_MS = 5 * 60_000;
/**
 * W5 / D91：只读子代理工具面最多内联多少个只读 MCP 工具（按 server 顺序取前 N 个；其余经
 * 子代理的 `capability_search` / `capability_call` 取用）。每次请求都带这些 schema。
 * 对话轮不再内联外部工具（D91），所以只有任务内的子代理用到它。
 */
export const SUBAGENT_MCP_READ_TOOLS_MAX = 20;

// --- SSH 运维（D152，docs/design/65-ssh-ops.md §7.1–§7.2 / §9.2 / §4.2）--------

/** 单次建连（含勾手 / 认证）预算；超时按 `SSH_CONNECT_FAILED` / `SSH_TIMEOUT` 失败。 */
export const SSH_CONNECT_TIMEOUT_MS = 15_000;
/** keepalive 间隔：每条连接每 30s 发一次，连续失败 {@link SSH_KEEPALIVE_COUNT_MAX} 次断开。 */
export const SSH_KEEPALIVE_INTERVAL_MS = 30_000;
/** keepalive 连续未响应上限（ssh2 `keepaliveCountMax`）。 */
export const SSH_KEEPALIVE_COUNT_MAX = 3;
/** 空闲会话回收：15 分钟无执行即断开，下次调用重连（重连前复检绑定 / verified_at）。 */
export const SSH_IDLE_TIMEOUT_MS = 15 * 60_000;
/** `ssh_exec` 默认超时（工具参数可调，宿主按 {@link SSH_EXEC_MAX_TIMEOUT_MS} 钳制）。 */
export const SSH_EXEC_DEFAULT_TIMEOUT_MS = 120_000;
/** `ssh_exec` 最大超时：工具参数超过即钳到这个值，不报错。 */
export const SSH_EXEC_MAX_TIMEOUT_MS = 600_000;
/** 原始输出上限（字节）：达到即销毁 channel 并标记 truncated；不是截断后继续收。 */
export const SSH_OUTPUT_MAX_BYTES = 256 * 1024;
/** 命令最大字符数（16 KiB）；超过 `SSH_COMMAND_TOO_LONG`，不建卡、不执行。 */
export const SSH_COMMAND_MAX_CHARS = 16 * 1024;
/** 命令级持续授权有效期（固定 7 天；到期视为无效，行保留到清理）。 */
export const SSH_GRANT_TTL_MS = 7 * 24 * 60 * 60_000;
/** ProxyJump 链最大深度（P1；含最终主机之外的跳板数上限）。 */
export const SSH_MAX_JUMP_DEPTH = 4;
/** 宿主同时保活的 SSH 会话上限（会话键 (botId, hostId)；每会话并发 1）。 */
export const SSH_MAX_SESSIONS = 16;
/**
 * SFTP 单文件传输上限（32 MiB）。下载时远端 `stat` 超限即拒绝；流式读取期间
 * 超过上限会中止并删除部分文件（`SSH_OUTPUT_LIMIT`）。上传的本地文件同样受此限制。
 */
export const SSH_SFTP_MAX_FILE_BYTES = 32 * 1024 * 1024;
/**
 * SFTP 单次操作超时（打开子系统 / stat / readdir / rename / unlink）：超时销毁
 * 该 SFTP channel 并释放会话队列，工具返回 `SSH_TIMEOUT`；不自动重试。
 */
export const SSH_SFTP_OP_TIMEOUT_MS = 120_000;
/** SFTP 目录列表最多返回的条目数；超出截断并在结果 / 审计标记 `truncated`。 */
export const SSH_SFTP_LIST_MAX_ENTRIES = 5_000;
/**
 * SFTP 下载目录（任务工作区下的隐藏目录）：每次下载落到
 * `<workspace>/.ssh-transfers/<runId>/<safe basename>`，目录 0700、文件 0600。
 */
export const SSH_SFTP_TRANSFER_DIR = '.ssh-transfers';

// --- Status overlay (D148, todo/bot-speech-model.md §10) -----------------------

/**
 * Upper bound for the full task status text kept on the run for the task
 * card's hover tooltip (`TaskView.lastProgressFull`). The card body and the
 * status line still show the {@link NARRATION_MAX_CHARS} clipped line.
 */
export const INTERIM_TEXT_MAX_CHARS = 2_000;
/**
 * Single status line (turn narration, `run.progress.text` and task card /
 * status line `TaskView.lastProgress`). Longer text is cut and gains 「…」.
 * Matches the task card's existing 120-character line. Task rows additionally
 * keep the full text (up to {@link INTERIM_TEXT_MAX_CHARS}) for the card
 * tooltip; readers clip it back to this limit.
 */
export const NARRATION_MAX_CHARS = 120;

// --- Bot speech (D147 P0 / D148) ------------------------------------------------

/** Max `send_message` calls permitted in a single direct/private turn run. */
export const SEND_MESSAGE_MAX_PER_RUN = 8;
/** Max `send_message` calls permitted in a single project-group turn run. */
export const SEND_MESSAGE_MAX_PER_RUN_GROUP = 4;

// --- Loop continuation (Loop 续接, docs/design/02-execution.md "Loop 续接") ------

/**
 * A new batch replays the previous terminal response run's process record
 * without any model call when the run ended at most this long ago. The anchor
 * is the run's endedAt, not the message gap (a long task may have started
 * long before its end).
 */
export const CONTINUATION_WINDOW_MS = 30 * 60_000;
/** Token budget for the whole <continuation> segment (all replayed runs). */
export const CONTINUATION_REPLAY_TOKEN_BUDGET = 3_000;
/** Tool results longer than this render as "（已省略）" in the replay digest. */
export const CONTINUATION_TOOL_RESULT_INLINE_MAX_CHARS = 200;
/** Truncation length for assistant prose and steer/progress texts in the digest. */
export const CONTINUATION_TEXT_MAX_CHARS = 160;

// --- Project team (D92 T1a, docs/design/41-project-team.md) ----------------------

/** 项目目标（conversations.goal）的长度上限（projects.create / projects.update）。 */
export const PROJECT_GOAL_MAX_CHARS = 4000;
/**
 * 「上一位回话者」P 的连续窗口（D92 T1a 路由）：P 的最近一条可见 Bot 回复距今
 * 超过它就不做续接判断，直接进负责人网关。
 */
export const ROUTING_CONTINUATION_WINDOW_MS = 30 * 60_000;
/** 续接判断的认领阈值：P 说 respond 且置信度 ≥ 它才算续接（初值，待实测）。 */
export const ROUTING_CONTINUATION_MIN_CONFIDENCE = 0.6;
/** 负责人网关 `route` 一次最多路由到的成员数（超出截断）。 */
export const ROUTING_ROUTE_TARGETS_MAX = 3;
/** 必答原因（D92 T1a 路由）：该轮工具面摘掉 skip_reply，宿主保证必有可见回复或失败态。 */
export const MUST_REPLY_REASONS: readonly TriggerReason[] = ['routed', 'lead_fallback'];

// --- Conversational bot setup (setup interview) ---------------------------------

/** system_event name of a setup-interview question card (options carry the candidates). */
export const SETUP_QUESTION_EVENT = 'bot_setup_question';
/**
 * 对话轮向用户提问的卡片事件（`ask_user`，与任务提问卡的 `task_question`
 * 区分）：卡片落共享时间线，用户作答后落一条带 `questionAnswer` 标记的用户
 * 消息并唤醒发问的 Bot。对话轮不阻塞——本轮发出卡片即结束。
 */
export const CONVERSATION_QUESTION_EVENT = 'conversation_question';
/**
 * system_event name of the deterministic work-directory question inserted right
 * after the first interview answer, before any LLM call (docs/design/19,
 * D59): the direct-chat delivery gate holds every user message until this
 * card is answered (directory chosen or skipped).
 */
export const BOT_SETUP_PATH_QUESTION_EVENT = 'bot_setup_path_question';
/**
 * 插件激活变化内部事件名（发送侧与测试共用的单一常量）。用户在 Bot 详情 / 账号绑定 /
 * 扩展中心操作插件后，core 合并 30 秒再发给 Bot（51 号文档 §15.8）。
 */
export const PLUGIN_ACTIVATION_EVENT = 'plugin_activation_changed';

/**
 * Bot 内部事务事件名集合（docs/design/01-conversation.md 消息原则）：这些事件
 * 只服务 Bot 自己的执行与知识/环境管理，不是对话内容——消息写入侧带
 * `internal` 标记，读取侧按标记或本集合（历史存量行没有标记）一起过滤。
 */
export const INTERNAL_SYSTEM_EVENTS: ReadonlySet<string> = new Set([
  'wiki_ingested',
  'wiki_ingest_failed',
  'environment_pending_download',
  'environment_pending_system',
  'environment_install_denied',
  'environment_install_cancelled',
  'environment_installed',
  'environment_install_failed',
  'skill_imported',
  'skill_import_failed',
  'credential_warning',
  'schedule_fired',
  // W7：监看命中唤醒 Bot 的触发消息（用户看到的是监看卡）。
  'watch_alert',
  // D84：新邮件唤醒 Bot 的触发消息（用户看到的是邮件卡）。
  'mail_alert',
  // D109（54 号文档）：IM 入站唤醒 Bot 的触发消息（用户看到的是 IM 卡）。
  'im_alert',
  // D92 T1a：用户停止了协作回合（episode_stopped）——只进 Bot 的上下文，
  // 用户看到的是自己点过的停止按钮，不再需要一条消息。
  'episode_stopped',
  // Bot OKR 空闲提醒（docs/design/75-bot-okr.md）：任务清零 30 秒后注入 Bot 的内部事件。
  'okr_reminder',
  // 工作台待办清单：待办收到反馈时唤醒其 Bot 作者（docs/design/39-workbench.md §2.5）。
  'checklist_feedback',
  // D157 回传：配对会话里的回复回到发起方最初发问的对话（内部事件，用户不直接看到，
  // 发起方据此在用户对话里反馈）。
  BOT_REPLY_EVENT,
  // 插件激活变化（51 号文档 §15.8）：用户在 Bot 详情 / 账号绑定 / 扩展中心操作插件，
  // 30 秒合并后把「启用集 + 各插件启用说明 + 就绪状态」发给 Bot；全部就绪时 Bot
  // 应 skip_reply 静默，存在遗漏时才主动提醒。
  PLUGIN_ACTIVATION_EVENT,
]);

/** Hard cap of questions one setup interview may ask (soft target: 3~5). */
export const SETUP_MAX_QUESTIONS = 5;
/** Min/max candidate answers a setup question offers; the UI always adds a free-text custom answer on top. */
export const SETUP_QUESTION_OPTIONS_MIN = 2;
export const SETUP_QUESTION_OPTIONS_MAX = 4;
/** Default sandboxed-command timeout (docs/dev/phases/P02-sandbox-and-tools.md). */
export const BASH_TIMEOUT_DEFAULT_MS = 600_000;
/** Successes of the same kind of task before suggesting authoring a skill. */
export const SKILL_AUTHOR_REPEAT_THRESHOLD = 2;
/** Agent Skills spec cap for a skill description; longer ones are truncated (P08). */
export const SKILL_DESCRIPTION_MAX_CHARS = 1024;
/**
 * Presentation cap for a description inside the <skills> prompt section
 * (BR-P08-005): the parse/storage layer caps at SKILL_DESCRIPTION_MAX_CHARS,
 * but CJK costs ~1 token per char, so one 1024-char description alone could
 * eat the whole SKILLS_LIST_TOKEN_BUDGET and crowd later skills out of the
 * progressive-disclosure index. The full text stays readable via SKILL.md.
 */
export const SKILL_PROMPT_DESCRIPTION_MAX_CHARS = 200;
/**
 * scan_json.files cap (BR-P08-010): the task doc scopes `files` to the script
 * list; a hostile repository must not be able to balloon the approval
 * payload / database row, so the list is scripts-only and bounded.
 */
export const SKILL_SCAN_FILES_MAX = 200;
/** Checkpoint retention in days. */
export const CHECKPOINT_RETENTION_DAYS = 30;
/** Default per-workdir protection rules (docs/dev/phases/P04-project.md). */
export const WORKDIR_DEFAULT_PROTECT_RULES = {
  denyRead: ['.env', '.env.*', '*.pem', '*.key', '*.p12', 'id_rsa*'],
  denyWrite: [],
} as const;

/**
 * Standard `.env` template file names (by name, any depth, tracked or not) that
 * never carry credentials. They match the broad built-in `.env.*` deny rule but
 * must stay readable so tooling (`git status` lstats every tracked file) and
 * the file tools can see them. Real env files (`.env`, `.env.local`,
 * `.env.production`, ...) stay denied. Deny-then-allow on top of the built-in
 * deny rules only: an explicit user deny rule still wins.
 */
export const WORKDIR_PROTECT_READ_ALLOW = [
  '.env.example',
  '.env.*.example',
  '.env.sample',
  '.env.template',
  '.env.dist',
] as const;

/** Delay before the profile curation job runs, to batch proposals (P07 任务 8). */
export const PROFILE_CURATION_DELAY_MS = 60_000;
/** Token budget of the deterministic <hard_constraints> section (docs 04). */
export const HARD_CONSTRAINT_TOKEN_BUDGET = 200;
/**
 * Max hard-constraint entries injected (docs 04). Kept consistent with the
 * token budget: one CJK entry may use up to ~120 chars ≈ 100+ tokens, so a
 * 200-token budget holds roughly 4-6 entries — a 12-entry cap would routinely
 * be truncated away.
 */
export const HARD_CONSTRAINT_MAX_ITEMS = 6;
/** A turn-only conversation registers at most one reflection per window. */
export const REFLECTION_TURN_DEBOUNCE_MS = 10 * 60_000;
/** The window flushes early once this many turn reflections accumulated. */
export const REFLECTION_TURN_DEBOUNCE_MAX_RUNS = 6;
/** Commitments due within this horizon appear in <my_state> (P07 任务 10). */
export const MY_STATE_COMMITMENT_HORIZON_MS = 7 * 24 * 60 * 60 * 1000;
/** Max simultaneously open per-bot memory.db connections (LRU-evicted, P07). */
export const MEMORY_DB_POOL_MAX = 8;
/** Consolidation runs once per local day after this hour (P07 任务 9). */
export const CONSOLIDATION_LOCAL_HOUR = 3;
/** Items per consolidation batch (docs/dev/04-agent-runtime.md "记忆整理"). */
export const MEMORY_CONSOLIDATION_BATCH = 50;
/** Cap for the <workdir> context top-level listing (two levels). */
export const WORKDIR_CONTEXT_MAX_ENTRIES = 200;
/** Max recent workdirs shown in the selector. */
export const WORKDIRS_RECENT_LIMIT = 10;
/** Max changed-file entries returned by `git.status` (Bot detail Git tab). */
export const GIT_STATUS_MAX_FILES = 500;
/** Max unified-diff bytes returned by `git.diff` / `git.commitDiff` (Bot detail Git diff view). */
export const GIT_DIFF_MAX_BYTES = 512 * 1024;
/** Graph page size range for `git.log` (VS Code Source Control Graph parity). */
export const GIT_LOG_DEFAULT_LIMIT = 50;
export const GIT_LOG_MAX_LIMIT = 200;
export const GIT_LOG_MAX_SKIP = 10_000;
/** Max commit file entries returned by `git.commitFiles`. */
export const GIT_COMMIT_FILES_MAX = 500;
/** Max paths accepted by one git stage/unstage/discard call. */
export const GIT_MUTATION_MAX_PATHS = 500;
/** Max commit message length (chars) accepted by `git.commit`. */
export const GIT_COMMIT_MESSAGE_MAX_CHARS = 10_000;
/** Max commit message bytes kept on one graph item. */
export const GIT_COMMIT_MESSAGE_MAX_BYTES = 8 * 1024;

// --- Bot Home (D154, docs/design/67-bot-home.md) ---------------------------------

/** Max files visited by one Bot Home scan before it reports `truncated`. */
export const BOT_HOME_SCAN_MAX_FILES = 50_000;
/** Max wall-clock time of one Bot Home scan before it reports `truncated`. */
export const BOT_HOME_SCAN_MAX_MS = 2_000;
/** Max top-level entries returned by `bots.home.info`. */
export const BOT_HOME_ENTRY_LIST_MAX = 100;

/** Max proactive messages per bot per day (Profile may override). */
export const MAX_PROACTIVE_PER_DAY = 5;
/**
 * A scheduled fire blocked by the guardrails retries after this long when the
 * block is not tied to a wall-clock boundary (P10: behavior.proactive=false
 * keeps the task alive and re-checks periodically; quiet hours defer to the
 * quiet end and the daily cap to the next local midnight instead).
 */
export const SCHEDULE_GUARD_RETRY_MS = 15 * 60 * 1000;
/** late_by is only reported to the bot above this threshold (P10 任务 4). */
export const SCHEDULE_LATE_BY_MIN_MS = 60_000;
/** system_event name of the visible schedule receipt card (D80). */
export const SCHEDULE_CREATED_EVENT = 'schedule_created';
/** system_event name of the schedule offer card (D80 offer_schedule). */
export const SCHEDULE_OFFER_EVENT = 'schedule_offer';
/**
 * Offer back-off (D80): once the user declined this many offers of one bot in
 * one conversation within the window, offer_schedule refuses until the user
 * asks for a schedule themselves.
 */
export const SCHEDULE_OFFER_DECLINE_MAX = 2;
export const SCHEDULE_OFFER_DECLINE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** Active schedules listed in the <schedules> context section (D80). */
export const SCHEDULE_CONTEXT_MAX = 8;
/** Routines per proposed bot (D80, butler proposals). */
export const BUTLER_ROUTINES_PER_BOT_MAX = 3;
/**
 * Terminal jobs (done / failed / cancelled) are purged after this long
 * (BR-P10-008): every scheduled fire and every 15-minute guard retry leaves a
 * terminal row, so an unpurged jobs table would grow without bound. Pending
 * and running rows are never touched.
 */
export const JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Wiki lint runs once per bot per week since the last maintenance (P09). */
export const WIKI_LINT_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Cap for one wiki ingest source (attachment / file / fetched URL, P09): the
 * material feeds an LLM loop, so multi-hundred-MB inputs are refused outright.
 */
export const WIKI_SOURCE_MAX_BYTES = 10_000_000;
/** Inline cap for source text embedded into the maintenance-loop prompt (P09). */
export const WIKI_SOURCE_INLINE_MAX_CHARS = 20_000;
/**
 * Cap for a user-pasted `text` source (D92 T1b WP10): the body rides inside the
 * RPC input / job payload, so it gets a char cap instead of the byte cap.
 */
export const WIKI_TEXT_SOURCE_MAX_CHARS = 200_000;

/** Per-provider model-call concurrency limit (adjustable in settings). */
export const PROVIDER_CONCURRENCY_DEFAULT = 4;
/** Global concurrency limit for background loops. */
export const BACKGROUND_LOOP_CONCURRENCY = 2;

/** Grace period for the core service to shut down before being killed. */
export const CORE_SHUTDOWN_TIMEOUT_MS = 5_000;
/**
 * RPC 单次调用的默认超时（渲染进程 ↔ core 的端口 A、主进程 ↔ core 的端口 B
 * 都用它）。技能导入要 clone 外部仓库、环境安装要下载，birpc 自带的 60 秒
 * 不够；真正的进度/失败由各自的事件与日志透出，这里只兜底防止悬挂。
 */
export const RPC_CALL_TIMEOUT_MS = 30 * 60_000;
/** Backoff schedule for restarting the core service after a crash. */
export const CORE_RESTART_BACKOFF_MS = [1_000, 2_000, 5_000] as const;
/** Restart failures within this window count towards giving up. */
export const CORE_RESTART_FAILURE_WINDOW_MS = 60_000;
/** Consecutive restart failures before giving up. */
export const CORE_RESTART_MAX_FAILURES = 5;

// --- Browser (P11) -------------------------------------------------------------

/** Host viewport of a bot browser page (also the screenshot bounds). */
export const BROWSER_VIEWPORT_WIDTH = 1280;
export const BROWSER_VIEWPORT_HEIGHT = 800;
/**
 * Interactive elements listed per snapshot and page-text characters included
 * (both truncated with a note): a locally measured complex page exposes
 * ~1200 interactive nodes / 15k text characters — far beyond a useful prompt.
 */
export const BROWSER_SNAPSHOT_MAX_ELEMENTS = 150;
export const BROWSER_SNAPSHOT_MAX_TEXT_CHARS = 4000;
/** Base64 cap for one screenshot (a 1280x800 PNG stays far below this). */
export const BROWSER_SCREENSHOT_MAX_BASE64_CHARS = 4_000_000;
/** DNS results are cached per bot session before the interception decision. */
export const BROWSER_DNS_CACHE_TTL_MS = 60_000;
/** Failed lookups are negatively cached shortly (fail-closed in between). */
export const BROWSER_DNS_NEGATIVE_TTL_MS = 10_000;
/** One navigation may take at most this long before the tool reports failure. */
export const BROWSER_NAVIGATION_TIMEOUT_MS = 30_000;
/** Keys browser_press accepts (mapped to CDP Input.dispatchKeyEvent). */
export const BROWSER_PRESS_KEYS = [
  'Enter',
  'Tab',
  'Escape',
  'Backspace',
  'Delete',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
] as const;
export type BrowserPressKey = (typeof BROWSER_PRESS_KEYS)[number];
/**
 * W1 重复动作熔断：同一动作签名连续这么多次执行后页面快照都没变，下一次同签名
 * 动作直接拒绝（BROWSER_NO_PROGRESS），提示换做法或 ask_user。
 */
export const BROWSER_NO_PROGRESS_LIMIT = 3;
/**
 * W8 自动接管：用户在查看窗口里点击 / 键入后页面归用户操作；用户这么久没有
 * 任何输入即自动交还给 Bot（与「交还给 Bot」按钮、关闭查看窗口同样通知任务）。
 */
export const BROWSER_USER_CONTROL_IDLE_MS = 600_000;
/**
 * @deprecated Bot 级页面跨任务继承需常驻（DOM / URL / SPA 状态不能因空闲丢失），
 * 宿主不再按空闲时间自动关页；页面只由显式 browser_close、Bot 删除、资料切换
 * 或应用退出释放。保留常量仅为兼容旧引用。
 */
export const BROWSER_PAGE_IDLE_RELEASE_MS = 600_000;
/** W8: a task gets at most one handback notice per this window (repeated takeovers). */
export const BROWSER_HANDBACK_COALESCE_MS = 30_000;
/** W8 共享浏览器资料：名称长度上限。 */
export const BROWSER_PROFILE_NAME_MAX_CHARS = 40;

// --- 确定性监看（W7，D79） ----------------------------------------------------

/** 监看检查间隔下限（秒）：后台抓页可能触发反爬，最短 5 分钟。 */
export const WATCH_MIN_INTERVAL_SEC = 300;
/** 监看检查间隔上限（秒）：7 天。 */
export const WATCH_MAX_INTERVAL_SEC = 7 * 24 * 60 * 60;
/** 每个 Bot 未停止（active + paused）的监看上限。 */
export const WATCH_MAX_PER_BOT = 20;
/** 全局未停止（active + paused）的监看上限。 */
export const WATCH_MAX_GLOBAL = 100;
/** 连续失败这么多次后监看自动暂停，并在对话里发一张可「恢复」的卡片。 */
export const WATCH_PAUSE_AFTER_FAILURES = 5;
/**
 * 失败退避上限（分钟）：next_check_at = now + max(间隔下限 5 分钟, min(60, 2^failures) 分钟)，
 * 即 5 / 5 / 8 / 16 / 32 / 60 分钟（复查后：重试不早于 WATCH_MIN_INTERVAL_SEC）。
 */
export const WATCH_BACKOFF_MAX_MINUTES = 60;
/**
 * 浏览器宿主未连接（启动时端口 B 尚未绑定、宿主断开）时的重试间隔（毫秒）：不计失败、
 * 不写 last_error，端口重新绑定后立即重查。
 */
export const WATCH_HOST_UNAVAILABLE_RETRY_MS = 60_000;
/**
 * 每个监看滚动 24 小时内最多提醒几次；再次触发时不唤醒，改为暂停监看并发卡片
 * （「提醒过于频繁」，用户放宽条件或延长间隔后恢复）。
 */
export const WATCH_MAX_ALERTS_PER_DAY = 24;
/**
 * 后台页一次取正文的总时限（毫秒，宿主侧）：导航 30 秒 + 渲染等待 + 读取文本都算在内，
 * 超时即关页（保证 finally 一定关掉后台页），按失败计。远小于端口 B 的 RPC 超时（RPC_CALL_TIMEOUT_MS）。
 */
export const WATCH_FETCH_DEADLINE_MS = 45_000;
/** 唤醒消息里页面增删改摘要的长度上限（字符）。 */
export const WATCH_DIFF_SUMMARY_MAX_CHARS = 1500;
/** 后台页返回的页面文本上限（字符，超出截断）。 */
export const WATCH_FETCH_TEXT_MAX_CHARS = 200_000;
/** 为下次做行 diff 而保存的上一版页面文本上限（字符，main.db watches.last_text）。 */
export const WATCH_STORED_TEXT_MAX_CHARS = 50_000;
/** contains / not_contains 条件文本与选择器的长度上限。 */
export const WATCH_CONDITION_TEXT_MAX_CHARS = 200;
export const WATCH_SELECTOR_MAX_CHARS = 300;

// --- Bot 条件触发器（D146，todo/bot-triggers.md） -------------------------------

/**
 * 每个 Bot 滚动 24 小时内最多由触发器唤醒几次（D5：独立计数，不挤占主动消息
 * 的 MAX_PROACTIVE_PER_DAY 配额——触发器是 Bot 自己的巡检）。
 */
export const TRIGGER_MAX_PER_DAY = 5;
/** 每个 Bot 滚动 1 小时内最多由触发器唤醒几次（全局限速，超限丢弃并记日志）。 */
export const TRIGGER_MAX_PER_HOUR = 6;
/** 每个 Bot 未结束（active + paused）的触发器上限。 */
export const TRIGGER_MAX_PER_BOT = 20;
/** 触发时给 Bot 的指令（note）与短名的长度上限。 */
export const TRIGGER_NOTE_MAX_CHARS = 500;
export const TRIGGER_TITLE_MAX_CHARS = 40;
/** `<triggers>` 上下文段最多列出的条数。 */
export const TRIGGER_CONTEXT_MAX = 8;
/** 连续失败这么多次后触发器自动暂停（照 WATCH_PAUSE_AFTER_FAILURES）。 */
export const TRIGGER_PAUSE_AFTER_FAILURES = 5;
/** 失败退避上限（分钟）：next_eligible_at = now + max(60s, min(60, 2^failures) 分钟)。 */
export const TRIGGER_BACKOFF_MAX_MINUTES = 60;
/**
 * 重启风暴抑制（D7）：窗口内启动次数达到阈值判为崩溃循环——本轮的 app_start
 * 全部抑制；并且要稳定运行满窗口时长才恢复评估（同一 boot 内补评一次）。
 */
export const TRIGGER_STORM_WINDOW_MS = 10 * 60 * 1000;
export const TRIGGER_STORM_BOOT_THRESHOLD = 3;

// --- Auto-update gate (P13 任务 2) ----------------------------------------------

/**
 * How often the update gate re-queries in-flight executions while waiting for
 * them to drain (docs/dev/phases/P13-release.md: 更新不得中断进行中的执行).
 */
export const UPDATE_ACTIVE_RUNS_POLL_MS = 5_000;
/**
 * Max time the gate waits for in-flight executions to drain after a download.
 * Not a deadline to interrupt: on expiry the gate parks in `awaiting-user` and
 * only an explicit user confirmation may cancel runs and install.
 */
export const UPDATE_WAIT_RUNS_TIMEOUT_MS = 30 * 60 * 1000;
/**
 * After the user confirms an interrupt: how long cancelActive has to make all
 * runs terminal before the gate reports failure instead of installing.
 */
export const UPDATE_CANCEL_SETTLE_TIMEOUT_MS = 15_000;
/** First update check after launch (let the core reach ready state first). */
export const UPDATE_CHECK_INITIAL_DELAY_MS = 30_000;
/** Periodic re-check interval. */
export const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
/**
 * Bounded waits around update.cancelActive: per attempt grace + attempts
 * (runs unwind asynchronously; each failed attempt backs off).
 */
export const UPDATE_CANCEL_SETTLE_POLL_MS = 500;

// --- Migration backup (P13 任务 5) ----------------------------------------------

/** Backup copies of main.db kept before data migrations (P13 任务 5). */
export const MAIN_DB_BACKUPS_TO_KEEP = 3;

// --- External agents (D72, docs/design/28-external-agents-acp.md) --------------

/**
 * Upper bound of one external-agent prompt turn (session/prompt). On expiry the
 * engine sends session/cancel and settles the run failed (TIMEOUT).
 */
export const AGENT_RUN_TIMEOUT_MS = 60 * 60_000;
/**
 * An agent process with no active session exits after this long. Kept ≥
 * CONTINUATION_WINDOW_MS so a session reused within the continuation window
 * (P5) still finds its process alive.
 */
export const AGENT_IDLE_SHUTDOWN_MS = 35 * 60_000;
/** Spawn + ACP `initialize` must complete within this long. */
export const AGENT_INIT_TIMEOUT_MS = 60_000;
/**
 * Upper bound of one session-setup call before the prompt (`session/set_mode`,
 * `session/set_config_option`): an agent that does not answer is not trusted
 * with the session (P5-2 复审 #10).
 */
export const AGENT_SESSION_CALL_TIMEOUT_MS = 30_000;
/**
 * Upper bound of opening a session (`session/new` / `session/resume` /
 * `session/load`; agents connect their MCP servers and may replay history
 * meanwhile): no answer → the run fails TIMEOUT and the lease is released
 * (P5-2 第三轮审查 #10).
 */
export const AGENT_SESSION_OPEN_TIMEOUT_MS = 120_000;
/**
 * Minimum time a follow-up prompt gets when the run's own deadline
 * (AGENT_RUN_TIMEOUT_MS from the run start) is close or already past — e.g.
 * the single follow-up reporting timed-out background tools (P5-2 复审 #4).
 */
export const AGENT_FOLLOW_UP_MIN_MS = 5 * 60_000;
/** After session/cancel, how long to wait for the cancelled prompt response. */
export const AGENT_CANCEL_GRACE_MS = 10_000;
/**
 * Scheduler concurrency for `agent:{id}` when providerConcurrency has no override (P5);
 * only for agents whose provider declares `features.parallelSessions` (others: 1).
 */
export const AGENT_DEFAULT_CONCURRENCY = 2;
/**
 * Bookkeeping value for one external-agent model round that reported no
 * tokens (subscription agents often report none, P5): the agent engine's
 * zero-usage rows charge one round at this value. It is not a budget of any
 * kind — episode breakers (D92 T1a) count triggers, not tokens.
 */
export const AGENT_TURN_BUDGET_TOKENS = 10_000;
/**
 * A host-bridge tool call still running after this long is answered with a
 * "moved to the background" result and keeps running; its result reaches the
 * agent as a follow-up (P5). Below Codex's ~60 s MCP tool timeout, which ACP
 * cannot raise — tools waiting for the user's approval or generating a video
 * would otherwise be cut off (and their approval card cancelled).
 */
export const AGENT_BRIDGE_TOOL_DETACH_MS = 45_000;
/** After SIGTERM to an agent's process group, SIGKILL follows after this long. */
export const AGENT_KILL_GRACE_MS = 5_000;
/** Cap of a partial (newline-less) agent stderr line kept between chunks. */
export const AGENT_STDERR_TAIL_MAX_CHARS = 4_096;
/**
 * Upper bound of one agent stdout line (D118): the ACP SDK's `ndJsonStream`
 * buffers a whole line to parse it and imposes no cap — a runaway agent (or a
 * corrupted stream) could otherwise grow the host's memory without bound. The
 * connection is closed (the run fails) when the limit is exceeded.
 */
export const AGENT_STDOUT_LINE_MAX_BYTES = 256 * 1024 * 1024;
/**
 * A prompt in flight with no `session/update` for this long is stalled (D118):
 * cancelled and failed instead of burning the run's whole time limit. A pending
 * permission request (waiting for the user) pauses the watchdog.
 */
export const AGENT_TURN_STALL_MS = 5 * 60_000;

// --- Supervisor turns & tasks (D75, docs/design/30-supervisor-and-tasks.md) -----

/**
 * Max model turns of one supervisor turn (`loop_type='turn'`). `0` = no step
 * ceiling: whether to `start_task` is prompt guidance. The host does not fail
 * a turn for taking more steps, whether or not it already dispatched a task.
 * pi-engine and Claude treat maxTurns ≤ 0 as unlimited.
 */
export const TURN_MAX_TURNS = 0;
/**
 * Max model turns of one task Agent loop (`loop_type='task'`). `0` = no step
 * ceiling: coding / long Agent work is bounded by TASK_MAX_WALL_MS only
 * (pi-engine and Claude omit maxTurns when ≤ 0).
 */
export const TASK_MAX_TURNS = 0;

// --- Task loop harness (D93, docs/design/43-task-loop-harness.md) -----------------

/**
 * 上下文占用达到模型窗口的这一比例时触发自动压缩（D145 Phase D 起：经
 * `compactionThresholdsForWindow` 换算为 pi 内建 compaction 的绝对
 * reserveTokens = 窗口 × (1 − 本值)，阈值 = 窗口 − reserveTokens）。
 */
export const TASK_CONTEXT_COMPACT_RATIO = 0.75;
/**
 * 压缩后至少保留的最近上下文占窗口的比例（pi keepRecentTokens = 窗口 × 本值；
 * 阶段 A 触发后的完整工具输出保留窗口同口径；阶段 A 触发门槛与 pi 压缩阈值同口径，
 * 见 TASK_CONTEXT_COMPACT_RATIO）。
 */
export const TASK_CONTEXT_KEEP_RECENT_RATIO = 0.3;
/** 单次摘要请求的输入上限（估算 token）。 */
export const TASK_CONTEXT_SUMMARY_INPUT_TOKENS = 2_000;
/** 单次摘要请求的输出上限。 */
export const TASK_CONTEXT_SUMMARY_OUTPUT_TOKENS = 1_200;
/** 摘要模型调用超时；超时退化为确定性摘录。 */
export const TASK_CONTEXT_COMPACT_TIMEOUT_MS = 30_000;

/** update_plan：计划项上限。 */
export const TASK_PLAN_MAX_STEPS = 20;
/** update_plan：单个步骤文本上限。 */
export const TASK_PLAN_STEP_MAX_CHARS = 200;
/** update_plan：本次更新说明上限。 */
export const TASK_PLAN_EXPLANATION_MAX_CHARS = 300;

/** 任务软预算默认值（0 = 关闭）；设置里可开启并调整。 */
export const TASK_TOKEN_SOFT_BUDGET = 0;
/** 空转检测：默认提醒阈值。 */
export const TASK_IDLE_WARN_AFTER = 3;
/** 空转检测：默认阻止阈值。 */
export const TASK_IDLE_STOP_AFTER = 6;
/** 空转检测：默认检测窗口（最近多少次工具调用）。 */
export const TASK_IDLE_WINDOW_CALLS = 12;

/** Max simultaneously running tasks per conversation (§2.2); more wait as `queued` (submitted). */
export const TASK_CONCURRENCY_PER_CONVERSATION = 6;
/** Max simultaneously running tasks across all conversations (§2.2). */
export const TASK_CONCURRENCY_GLOBAL = 8;
/** 任务并发上限的可配置范围（设置目录条目 `general.task-concurrency`）。 */
export const TASK_CONCURRENCY_MIN = 1;
export const TASK_CONCURRENCY_MAX = 64;
/** Max tasks one supervisor turn may start (§4.1, counted by `origin_run_id`). */
export const TASK_START_MAX_PER_TURN = 4;
/** Wall-clock cap of one task (§3.2 reaper): a running task over it is forced to `failed`. */
export const TASK_MAX_WALL_MS = 4 * 60 * 60_000;
/**
 * Settlement reconciliation period (§3.2): the reaper re-delivers terminal,
 * unconsumed task results and enforces TASK_MAX_WALL_MS.
 */
export const TASK_SETTLE_SWEEP_MS = 60_000;
/**
 * Truncation of task progress / older task_event rows in the recent-message
 * window (§2.4.4); the full text stays reachable via get_messages_around.
 */
export const TASK_EVENT_CONTEXT_MAX_CHARS = 600;
/**
 * Hard cap of a task result rendered in full into the trigger segment of the
 * waking turn (§2.4.4, §12 item 6); beyond it the turn gets the head plus a
 * hint that the full report is on the task card.
 */
export const TASK_TRIGGER_RESULT_MAX_CHARS = 12_000;
/**
 * Absolute lifetime of a one-time ("仅这一次") grant (D37 tightened, §7.3):
 * a backstop on top of "expires after the single tool call".
 */
export const GRANT_ABSOLUTE_TTL_MS = 10 * 60_000;
/**
 * Token budget of the process digest (`buildRunDigest`, tail kept) appended to
 * a task's failure entry (D75 §2.4.1): the last steps before it failed /
 * was cancelled / was interrupted.
 */
export const TASK_FAILURE_DIGEST_TOKEN_BUDGET = 600;
/** list_tasks (§4.1): settled tasks ended within this window are listed with the live ones. */
export const TASK_LIST_SETTLED_WINDOW_MS = 24 * 60 * 60_000;
/** start_task title cap (§4.1; the card / <tasks> line shows it). */
export const TASK_TITLE_MAX_CHARS = 80;
/** start_task / inject_task instruction cap (§4.1). */
export const TASK_INSTRUCTION_MAX_CHARS = 8_000;
/** Max source_message_ids per start_task / inject_task (§2.4.5 verbatim originals). */
export const TASK_SOURCE_MESSAGES_MAX = 20;
/** Max attachment_paths per inject_task / send_to_task (path uploads into the task). */
export const TASK_ATTACHMENTS_MAX = 8;
/**
 * 任务来源注入（P0-A `<task_origin>`）：来源用户原话与来源轮摘要的 token 预算。
 * 触发段用全量预算（来源原话 + 来源轮摘要合计约 700–900 token）；最近窗口上下文
 * 模式用紧凑预算，避免每个历史终态条目都带一整块来源。
 */
export const TASK_ORIGIN_SOURCE_TOKEN_BUDGET = 250;
export const TASK_ORIGIN_DIGEST_TOKEN_BUDGET = 450;
export const TASK_ORIGIN_CONTEXT_SOURCE_TOKEN_BUDGET = 120;
export const TASK_ORIGIN_CONTEXT_DIGEST_TOKEN_BUDGET = 160;
/** 未收尾任务链段（`<task_chain>`）的展示上限。 */
export const TASK_CHAIN_MAX_SHOWN = 4;
export const TASK_CHAIN_TITLE_MAX_CHARS = 80;
export const TASK_CHAIN_TEXT_MAX_CHARS = 180;
/**
 * 任务结果消费门（P1）：结果唤醒轮未接续也未显式宣告时，先用对账延迟提醒一次；
 * 达到该上限仍未消费则强制消费并记日志（避免反复重投 / 死循环）。
 */
export const TASK_RESULT_GATE_MAX_DEFERRALS = 1;
/** Per-call total source-attachment copy budget for cross-bot source_message_ids. */
export const SOURCE_ATTACHMENT_COPY_MAX_BYTES = 100 * 1024 * 1024;
/**
 * A delivered task result whose consuming turn never reached a terminal state
 * (the delivery got lost in-process) is re-delivered by the reaper after this
 * long (§3.2 at-least-once).
 */
export const TASK_REDELIVER_AFTER_MS = 10 * 60_000;
/**
 * A delivered task result is handed to the bot at most this many times
 * (D75 审查 M4): turns that keep failing before they handle it (e.g. a throw
 * while building the context) would otherwise be woken every
 * TASK_REDELIVER_AFTER_MS forever. Past the cap the result is consumed with a
 * visible notice in the conversation.
 */
export const TASK_REDELIVER_MAX_ATTEMPTS = 5;
/**
 * 终态条目里「任务已作为消息附件发进对话」的文件名收集上限（shownAttachments）：
 * 只是条目体积的护栏——文件名很短，这个量级足以覆盖正常任务；超出的文件不再
 * 收集，宿主备注也就无法覆盖它们（备注只是免重发的信号，不是完整清单）。
 * 与展示上限（{@link TASK_SHOWN_ATTACHMENTS_NOTE_MAX}）解耦：收集多、展示少。
 */
export const TASK_SHOWN_ATTACHMENT_NAMES_MAX = 64;
/**
 * 模型侧宿主备注里逐个列出的文件名上限：超出的收成「等 N 个文件」（N 是
 * shownAttachments 的真实条数，语义为真）。
 */
export const TASK_SHOWN_ATTACHMENTS_NOTE_MAX = 8;
/**
 * Failed task auto-retry backoff（任务失败自动重试）：a task that settles as
 * `failed`（缺 setup 的失败、interrupted、cancelled 除外）is re-queued and
 * re-executed after these delays, in order — the N-th failure waits
 * `TASK_AUTO_RETRY_DELAYS_MS[N - 1]`（N 从 1 计）. Eight retries total（连同
 * 首次执行共 9 次）；every later failure settles for real（failure entry +
 * wake）only after the last retry failed. Persisted on the run row
 * (`task_retry_attempts` / `task_retry_at`) so restarts resume the schedule.
 */
export const TASK_AUTO_RETRY_DELAYS_MS = [1, 2, 3, 5, 8, 13, 21, 34].map(
  (minutes) => minutes * 60_000,
);
/**
 * How long a task waits on its open `ask_user` question (design 30 §2.4.6,
 * D75 审查 M3). The wait gives its provider slot back and does not count
 * toward TASK_MAX_WALL_MS; after this long the task is told 「用户未回答」 and
 * continues on its own judgement.
 */
export const TASK_QUESTION_TTL_MS = 24 * 60 * 60_000;
/**
 * How long a run waits on a blocking approval card (access / command / MCP /
 * egress / mail …). After this the approval is cancelled and the tool gets an
 * explicit denial, so a card the user never saw can neither hang the run nor
 * keep a task's wall clock running forever. `request_environment` and other
 * non-blocking submissions keep their card (they never hold a run).
 */
export const APPROVAL_TTL_MS = 30 * 60_000;
/** Max characters of one ask_user candidate answer (the card renders each as a button). */
export const ASK_USER_OPTION_MAX_CHARS = 200;
/**
 * Cancel card of a workspace write task (D75 W3, design 30 §5.2): at most this
 * many changed files are listed (the workspace has no checkpoint, so the card
 * lists what the task's file tools wrote instead of offering a revert).
 */
export const TASK_CHANGED_FILES_SHOWN = 20;

// --- Workbench (D90, docs/design/39-workbench.md) ---------------------------------
/** Max characters of a todo title. */
export const TODO_TITLE_MAX_CHARS = 120;
/** Max characters of a todo's notes (handed to the executor on dispatch). */
export const TODO_NOTES_MAX_CHARS = 4000;
/** Max characters of a memo body (plain text). */
export const MEMO_BODY_MAX_CHARS = 10_000;
/** Max characters of a memo group title (code points). */
export const MEMO_GROUP_TITLE_MAX_CHARS = 60;
/** A memo in 最近删除 is purged for good after this long (checked at startup). */
export const MEMO_TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
/** Gap between freshly inserted or renumbered workbench positions (memo groups, memos, todos). */
export const WORKBENCH_POSITION_STEP = 1024;
/** Neighbor gap below which a workbench position list is renumbered. */
export const WORKBENCH_POSITION_MIN_GAP = 1e-3;
/** todos.list hides done / cancelled todos closed longer ago than this (unless includeClosed). */
export const TODO_CLOSED_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;

// --- 工作台待办清单（待办 tab，独立于事项 todos） ----------------------------------
/** Max characters of a checklist item title. */
export const CHECKLIST_TITLE_MAX_CHARS = 200;
/** Max characters of a checklist item notes. */
export const CHECKLIST_NOTES_MAX_CHARS = 2000;
/** Max characters of the checklist list search query (same cap as message search). */
export const CHECKLIST_QUERY_MAX_CHARS = 200;
/** Max characters of one checklist feedback entry (same scale as notes). */
export const CHECKLIST_FEEDBACK_MAX_CHARS = 2000;

// --- Bot OKR（右栏任务 tab 的目标 / 关键结果，docs/design/75-bot-okr.md） -------
/** Max characters of an OKR goal title (code points). */
export const OKR_GOAL_TITLE_MAX_CHARS = 200;
/** Max characters of an OKR key result title (code points). */
export const OKR_KEY_RESULT_TITLE_MAX_CHARS = 200;
/** Max key results attached to one goal. */
export const OKR_KEY_RESULTS_MAX = 20;
/** Idle delay after a bot's task queue clears before checking its unfinished OKR. */
export const OKR_IDLE_REMINDER_DELAY_MS = 30_000;

// --- Project board (D103, docs/design/50-project-board.md §5) -------------------
/** Columns per project. */
export const BOARD_MAX_COLUMNS = 20;
/** Cards per project. */
export const BOARD_MAX_CARDS = 500;
/** Card text, stored in `todos.notes` (code points). */
export const BOARD_CARD_TEXT_MAX_CHARS = 4000;
/** Column title length (code points). */
export const BOARD_COLUMN_TITLE_MAX_CHARS = 60;
/** Gap between freshly seeded or renumbered positions. */
export const BOARD_POSITION_STEP = 1024;
/** Neighbor gap below which the column (or the project's columns) is renumbered. */
export const BOARD_POSITION_MIN_GAP = 1e-3;
/** Minimum cron interval for a board card schedule (P2 enforces this). */
export const BOARD_CRON_MIN_INTERVAL_MS = 3_600_000;

// --- 多客户端协作（D119，docs/design/57-multi-client-collaboration.md §3） ---
/** 在线状态心跳间隔。 */
export const COLLAB_PRESENCE_HEARTBEAT_MS = 20_000;
/**
 * 在线状态 TTL：必须大于浏览器后台标签页的定时器节流上限（Chrome 可降到
 * 1 分钟一次）；`away` 由 visibilitychange 立即上报，不依赖 TTL 表达状态。
 */
export const COLLAB_PRESENCE_TTL_MS = 90_000;
/** 同一会话 presence 事件的合流周期。 */
export const COLLAB_PRESENCE_BROADCAST_MS = 200;
/**
 * 客户端输入框活动（内容变化 / 光标进入 / 光标移动）后多久降回 viewing
 * （正在输入提示）。3 分钟：任何活动立刻回到 typing，长时间没动才算「正在查看」。
 */
export const COLLAB_TYPING_IDLE_MS = 180_000;
/** 服务端过期清扫周期。 */
export const COLLAB_PRESENCE_SWEEP_MS = 5_000;

/** 草稿编辑权租约：编辑与持有者心跳续期，过期后任何人可 claim。 */
export const COLLAB_DRAFT_LEASE_MS = 20_000;
/** 草稿变更事件的服务端合流周期。 */
export const COLLAB_DRAFT_BROADCAST_MIN_MS = 300;
/** 单份草稿序列化上限：必须显著低于 RPC 帧上限（512KB），给 JSON-RPC 包装留余量。 */
export const COLLAB_DRAFT_MAX_BYTES = 256 * 1024;
/** 大草稿广播降频阈值（>64KB → 1s，>128KB → 2s）。 */
export const COLLAB_DRAFT_LARGE_BYTES = 64 * 1024;
export const COLLAB_DRAFT_HUGE_BYTES = 128 * 1024;
/** 草稿文档深度 / 节点数上限，防递归解析打爆渲染层。 */
export const COLLAB_DRAFT_MAX_DEPTH = 100;
export const COLLAB_DRAFT_MAX_NODES = 20_000;
/** mention token / 引用 id 的单条长度上限。 */
export const COLLAB_DRAFT_MENTION_MAX_CHARS = 4096;
export const COLLAB_DRAFT_REPLY_ID_MAX_CHARS = 128;
/** 租约过期清扫周期。 */
export const COLLAB_DRAFT_LEASE_SWEEP_MS = 5_000;
/** RPC 限流（按客户端；超限丢更新 / 回 RATE_LIMITED，不断开连接）。 */
export const COLLAB_PRESENCE_MAX_HZ = 10;
export const COLLAB_DRAFT_UPDATE_MAX_HZ = 5;
export const COLLAB_DRAFT_CLAIM_MAX_HZ = 2;

// --- 并行写任务与任务间协调（D123，docs/design/59-parallel-tasks-and-coordination.md §2） ---
/** `start_task.writes` 数组去重后的写域模式数上限（设计 §2）。 */
export const TASK_WRITE_DOMAINS_MAX = 8;
/** 单条写域模式的字符上限（设计 §2）。 */
export const TASK_WRITE_DOMAIN_PATTERN_MAX = 200;
/** `send_to_task` 文本上限；与 `DELEGATION_TASK_MAX_CHARS` 对齐（设计 §4.2）。 */
export const TASK_PEER_MESSAGE_MAX_CHARS = 4000;
/** 单个 run 内 `send_to_task` 的发送条数上限，防刷屏（设计 §4.2）。 */
export const TASK_PEER_SEND_MAX_PER_RUN = 10;
/** `wait_for_task` 缺省超时（设计 §4.3）。 */
export const TASK_PEER_WAIT_TTL_MS = 30 * 60_000;
/** `wait_for_task` 的 `timeout_minutes` 上限（设计 §4.3）。 */
export const TASK_PEER_WAIT_TTL_MAX_MS = 120 * 60_000;
/** `wait_for_task` 返回的结果摘要截断长度（设计 §4.3）。 */
export const TASK_PEER_WAIT_RESULT_MAX_CHARS = 4000;
/** 单次 `claim` 的路径模式数上限（设计 §5）。 */
export const TASK_CLAIM_PATHS_MAX = 16;

// --- Agent 自主性与任务并行（D140，todo/agent-autonomy-and-parallel-tasks.md） ---
/**
 * worktree 隔离根目录名：workdir 的同级 `<workdir 父目录>/.worktree/`（每个任务一个
 * `git worktree`，D140-4）。首次创建时写入内容为 `*` 的 .gitignore 并置 0700。
 */
export const WORKTREE_DIR_NAME = '.worktree';
/**
 * workdir 根下的忽略文件复制清单（gitignore 语法，D140-4）：创建 worktree 时把列出的
 * 被忽略文件复制进去（只复制存在且非符号链接的，不覆盖已有文件）。
 */
export const WORKTREE_INCLUDE_FILE = '.worktreeinclude';
/**
 * 孤儿 worktree 回收期：每日 reaper 扫 `.worktree/` 下无对应非终态任务、且 mtime 超过
 * 该时长的目录（先确认不是任何 workdir 的已注册挂载才删除）。
 */
export const WORKTREE_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** worktree 路径长度上限：超过视为创建失败（WORKTREE_CREATE_FAILED），不截断。 */
export const WORKTREE_PATH_MAX = 200;
/**
 * 单个 run 的文件级自动认领上限（D140-1）：任务经网关的文件写入首次触及某路径时登记
 * 认领；超过该数量后不再登记新路径（其余任务仍会得到 WRITE_CLAIMED 之外的实际写入
 * 冲突由结算时改动交集兜底）。只防清单无界增长，不是正常流控值。
 */
export const TASK_AUTO_CLAIM_MAX = 5000;

// --- 存储维护（设置「存储管理」）---------------------------------------------
/**
 * 请求存档保留期（天）：终态 run 的 `run_steps.request` 载荷文件超过该时长由自动维护
 * 清理（行保留，读取降级为 unavailable）。2026-12-30 实测后由 14 天改为 7 天：本机可回收
 * 约 10.6 GiB，同时保留一周的完整请求体排查窗口。
 */
export const STORAGE_REQUEST_PAYLOAD_RETENTION_DAYS = 7;
/** 孤儿请求存档宽限期：未被任何 run_steps.request 行引用且 mtime 早于 24h 才删除。 */
export const STORAGE_ORPHAN_GRACE_MS = 24 * 60 * 60 * 1000;
/** 未被任何剩余请求存档引用的抽取图片宽限期（天）。 */
export const STORAGE_EXTRACTED_MEDIA_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * 未引用组件海报宽限期：组件服务先落海报文件、后事务写 widget_versions，
 * 刚写完的文件在 DB 提交前看起来「未引用」，因此 mtime 未超过该宽限期不删。
 */
export const STORAGE_WIDGET_POSTER_GRACE_MS = 24 * 60 * 60 * 1000;
/** 手动「压缩历史请求存档」默认只压 mtime 早于 N 天的现存 .json 文件。 */
export const STORAGE_COMPRESS_OLD_REQUESTS_DEFAULT_DAYS = 1;
/** 手动「清理旧执行记录」默认删除终态且早于 N 天的 runs 行。 */
export const STORAGE_OLD_RUNS_PRUNE_DEFAULT_DAYS = 7;
/** 手动「清理旧备份」默认保留最新的 N 份 main.db 备份（与启动迁移备份的 3 份独立）。 */
export const STORAGE_BACKUPS_KEEP_DEFAULT = 2;
/** 自动存储维护（孤儿/超期请求存档/未引用媒体）每日执行一次。 */
export const STORAGE_MAINTENANCE_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
