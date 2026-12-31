# 14 模型配置与浏览器工具

## 模型配置

直接复用 pi（`@earendil-works/pi-ai`）的模型能力。

### 来源

- pi 内置的厂商与模型列表（含上下文长度、价格等元数据）。
- 国内厂商（阿里云百炼、火山方舟）：对话走各家 OpenAI 兼容根（见下文「国内厂商与能力模型」）。
- 自定义接口：OpenAI 兼容接口、Ollama 等本地模型，通过 `baseUrl` 接入。
- 模型登记统一使用**输入支持 / 输出支持两区声明**（`input` / `output`，视频、音频输入当前仅元数据），能力槽位（对话 / 图像识别 / 决策 / 向量 / 重排 / 语音）由共用谓词派生；详见 [16-capability-models.md](16-capability-models.md#输入--输出两区模型2026-12-31)。
- 决策模型（`output` 含 `decision`）走统一决策中间件：协议注册表 + pi-ai 原生 classifier（TypeSafe / OpenCode System One、OpenAI Decisions 等），无可用分类协议时回退 chat-JSON；详见 [68-command-guard-and-decision-model.md](68-command-guard-and-decision-model.md)。

### API key

- 由 pi 在每次请求时通过 `CredentialStore.read(providerId)` 解析；核心服务从加密的敏感数据表中解密后提供，见 [11-storage.md](11-storage.md#敏感数据api-key-等凭据)（DEV-002）。
- 同一供应商可存多个 Key，逐个请求在**启用中**的 Key 间轮换；停用的 Key 调用时跳过，别名只影响展示。
- 有已存 Key 但**全部停用**时视为明确的停用意图：模型调用直接以 `PROVIDER_AUTH_FAILED` 失败，**不回退**环境变量凭据、也不带占位 Key 发请求（否则看起来像「停用的 Key 仍在使用」）。从未配置 Key 时保持原行为（本地兼容端点可无鉴权）。
- 不写入环境变量，也不写入 pi 自己的配置文件。

### 配置层级

| 位置 | 内容 |
|---|---|
| 设置页 | 默认主模型、默认轻量模型、并发、厂商（API key、自定义接口）、按能力的能力模型配置（见 [16-capability-models.md](16-capability-models.md)）、向量来源 |
| Bot Profile | 主模型、轻量模型（可选，覆盖默认值）；主模型位置可改选已启用的外部智能体，并设其模型、推理强度、权限档位与注入的能力包（D72） |

各类 loop 使用的模型：

| Loop | 模型 |
|---|---|
| 响应、技能生成、Wiki 维护 | 主模型 |
| 群聊判断、反思、记忆整理 | 轻量模型 |
| 画像整理（全局唯一） | 设置页中的默认主模型 |

### 外部智能体（D72，未实现）

没有 API key、只有 Claude / ChatGPT / Copilot / GLM Coding Plan 等订阅的用户，可在设置页「智能体」目录启用 Claude Agent、Codex、OpenCode 等（按需安装 + 厂商官方登录，KepCup 不接触凭据），再在 Bot 的主模型位置改选该智能体。外部智能体的模型由其自身提供，经 ACP `session/set_config_option` 选择；对话模型以外的能力（图像 / 语音 / 视频生成、图片理解、检索等）以能力包形式按 Bot 选择注入。后台 loop 在没有任何内置模型时改由外部智能体以一次性精简会话完成（更慢、默认降频；续接 L2 仲裁关闭）。详见 [28-external-agents-acp.md](28-external-agents-acp.md)。

### 并发上限与限流通知

- 设置页「并发上限」（`settings.providerConcurrency`）按厂商（`default` 为全局缺省）配置调度器同时进行的模型调用数，**任意 ≥1 的整数**（不封顶 16；`scheduler.concurrencyFor()` 不再上界夹取；非数字 / 非有限值（NaN、±Infinity、缺省）回退缺省值（缺省也非法时 `default` 回退 4、外部智能体回退 1），0 或负数按 1，小数向下取整）。外部智能体 `agent:{id}` 同样接受任意 ≥1 整数覆盖，但未声明 `features.parallelSessions` 的智能体恒为 1（fail-safe，见 28）。
- 模型请求因厂商限流 / 并发上限**最终失败**（重试耗尽或 fail-fast 终止，且不是额度耗尽）时，core 发一条 `app.notice`（`level: 'error'`，窗口不在前台时另发系统通知）：「厂商「X」触发并发/速率上限（模型 Y），请降低并发上限或稍后重试」；同一厂商 60 秒内只弹一条（`ModelRateLimitNotifier` 去重）。只做提示，不改变重试策略与失败语义；额度 / 余额耗尽仍走任务退避排队的红色通知（见 [30](30-supervisor-and-tasks.md)）。

### 用量与费用

pi 返回的每次调用用量，结合模型价格元数据，写入用量账本，用于用量展示与预算控制。外部智能体引擎的用量按订阅计（`provider='agent:{id}'`、无费用，只记智能体上报的 token），预算改以 run 级轮数 / 时长上限约束（D72）。

设置页「用量」是图表看板（`usage.stats` + `usage.summary` 两个 RPC）：

- **KPI**：累计 / 峰值 token、最长聊天时长、当前与最长连续天数、活跃天数。Token 口径为总消耗 = `input + output + cacheRead + cacheWrite`（与厂商用量口径一致，缓存读写作为其中分量在页脚与逐日明细单列）；累计费用有值时补在页脚。
- **Token 活动**：一年日历热力图（每日）；「每周」「累计」分别切换为周柱状图与累计面积图，三种口径不混塞进同一张日历。
- **所选范围**（近 7 / 30 日）：按模型的每日折线与占比环图；「使用构成」按 loop 或 Bot 拆分输入 / 输出 / 缓存。
- **视图切换**：页面顶部「统计 / 逐日明细」平级切换；明细用原「Bot / loop / 本地日期」表替换整块图表，D72 P5 的订阅 / 外部 Agent 在所属 Bot 下单列一表。

聚合全部在 SQL 里按本地日期 `localtime` 分桶（不在主进程逐行搬运账本）。「最长聊天时长」把同一会话内相邻文本消息间隔 ≤30 分钟的片段视为一次聊天，取最长跨度；「当前连续天数」今天尚无用量时从昨天起算。

### 向量模型

- 记忆检索需要向量模型（embedding），不属于对话模型，在「能力模型」的向量 section 配置（厂商 + 模型 + key），向量来源 section 决定用本地模型还是该配置。
- 本地模型已钉型号（DEV-007 已落实）：`jina-embeddings-v2-base-zh` q8 量化 ONNX 导出（768 维，中英双语，约 163MB）+ `onnxruntime-node` 运行库（约 114MB），二者合成一张环境审批卡、按需下载到应用私有 `toolchains/`（不入安装包），GPU 加速按平台自动选择（macOS CoreML / Windows DirectML，回退 CPU）。细节见 [16-capability-models.md](16-capability-models.md)「向量来源的本地实现」。
- 更换向量模型需要重建记忆的向量索引。

## 国内厂商与能力模型

国内主流平台（阿里云百炼、火山方舟）的对话接口都兼容 OpenAI `/chat/completions`；其余模型能力（向量、重排、多模态、语音、图片、视频）的配置与逐厂商适配见 [16-capability-models.md](16-capability-models.md)。要点：

- **按能力配置**：设置页每种能力一个 section（厂商 + 模型 + key），一种能力至多一条生效配置（`embedding / rerank / multimodal / asr / tts / decision` 六槽不变）；候选由模型两区声明 `input` / `output` 经共用 `matchesCapabilitySlot` 谓词筛选（再加厂商预置 id）。厂商下拉只列已适配该能力的厂商，端点差异全部下沉到适配层。
- **两层实现**：描述层（`packages/shared/src/domain/vendors.ts`）承载厂商 id、默认 baseUrl、能力矩阵与各能力预置模型，设置 UI 与 core 路由共享同一份事实；适配层（`packages/core/src/media/`）每家厂商一个 adapter，`MediaService` 按能力配置解析厂商后路由。新增厂商 = 描述符 + 适配器 + ADAPTERS 表登记一行。
- **API key 按厂商共享**：对话与各能力复用 `provider:{厂商id}` 这一条 key，在任意 section 设置后全局生效；厂商条目可覆盖 OpenAI 兼容根（如切换地域），能力配置不单独存 baseUrl。
- 暴露的 RPC：`media.generateImage / synthesizeSpeech / transcribeSpeech / generateVideo / videoStatus / rerank / understandImage`；向量能力供 memory 的向量来源（`GatewayEmbedder`）与 embedding 探测共用。

### 连通性测试按能力路由

每个能力 section 与厂商卡片都可「测试连接」（`providers.test`），按能力发一次最小真实请求（对话 = pi ping；向量 = 一次单词 embed；重排 = query + 2 条文档；多模态 = 内置纯色 PNG；图片/语音 = 最小生成；视频 = 提交即取消；决策 = 一次最小分类 / 回退探测并校验 verdict 答案，chat-JSON 回退兼容旧行为）。详见 [16-capability-models.md](16-capability-models.md#连通性测试providerstest-带-capability)。

## 浏览器工具

每个 Bot **默认具备**浏览任意网页的能力，无需安装。

### 实现

- 使用 Electron 内置的 Chromium。
- 浏览器页面由主进程托管，核心服务通过内部 IPC 控制；使用 Electron 自带的调试协议接口（`webContents.debugger`），**不开放远程调试端口**。
- 能力：打开网页、读取页面结构与文本、点击、输入、滚动、截图、下载（下载到当前 workspace）。

### 动作结局与防护（D77）

模型必须能区分「没做」「做了」「不确定」，否则一次快照失败就可能让它把已提交的表单再提交一遍。

- **结局三态**：打开网页、点击、输入、按键、滚动、后退的结果带 `outcome`：
  - `not_started`：派发前失败（参数错、ref 失效或预检不符、页面已关闭、请求被拦截等），`ok:false`，可以重试；
  - `completed`：调试协议调用已返回。之后取快照失败仍按成功返回（`ok:true`），文本写明「动作已执行，但获取页面快照失败……不要重复该动作」，模型应先 `browser_snapshot`；
  - `uncertain`：已经派发之后出错或超时（含操作中页面跳转、重载、崩溃），`ok:false`、`BROWSER_OUTCOME_UNKNOWN`，提示先快照核实，确认未生效再做，涉及提交 / 付款 / 发送时用 `ask_user` 问用户。
  - 判定依据是宿主错误上的阶段标记（`details.phase`：派发前 `pre` / 派发后 `post`）。没有阶段标记的错误：失效 ref、页面关闭、被拦截、参数错、Bot / 对话已删除、浏览器不可用按 `not_started`；其余在点击 / 输入 / 按键 / 后退上按 `uncertain`（宁可多报不确定），在打开网页与滚动上按 `not_started`（GET 导航与滚动可安全重做）。
  - 工具说明统一写明：已完成或结果不确定的动作不要重放；不确定先快照核实。
- **ref 指纹预检**：快照里的每个 ref 记下节点、角色与可访问名。点击 / 输入前重新解析节点（按键不带 ref，不做预检），检查仍在文档中、可见、未禁用，且角色与名字仍和快照一致（名字去掉短数字串后比前 40 字，快照名被截断时允许前缀匹配）；不符返回 `BROWSER_REF_STALE`（不派发，提示重新快照），元素被禁用（`disabled` 或 `aria-disabled="true"`）同样返回 `BROWSER_REF_STALE`。点击在同一 JS 回合里再校验一次，输入先确认焦点确实落在目标上，避免预检与派发之间的页面变化。
- **无进展熔断**：同一动作（动作 + 目标 + 参数）连续 `BROWSER_NO_PROGRESS_LIMIT`（3）次后页面都没变（快照文本去掉 ref 编号后的 hash，并入元素的值与勾选 / 展开等状态），第 4 次直接返回 `BROWSER_NO_PROGRESS`（不派发），提示换做法或问用户。只统计点击、输入与 Enter / Escape 键；滚动、其他按键、后退、打开网页不计数并清零。`browser_screenshot` 与上一张相同时不回图，只回一句「上一张仍有效」。两者都按 run 计：另一个 run 操作过该页面即清零。
- **敏感输入**：`browser_type` 有可选参数 `sensitive`（密码、验证码、卡号必须置 true）；目标是密码框时宿主强制按敏感处理。敏感值不进结果文本，执行记录里该参数写成 `«redacted:N chars»`，同一 run 之后落盘的步骤与续接摘要中出现的该值一并抹掉，也不进外部副作用台账（D78）。残留：模型未标注、执行中才发现的密码框，其明文在该次调用执行期间短暂存在于执行记录；外部智能体自身会话里的参数不受控。不提供按站点自动填充凭据（不经模型）。
- **元素上限**：快照最多列 150 个交互元素（`BROWSER_SNAPSHOT_MAX_ELEMENTS`），截断时在末尾提示「还有 N 个元素未列出」，可滚动或缩小范围。

### 隔离

- 每个 Bot 默认使用独立的浏览器会话（私有资料，partition `persist:bot-{botId}`）：cookie、登录状态、缓存互相隔离，与用户自己的浏览器完全无关。
- **共享浏览器资料（D77）**：用户可在 设置 › 浏览器资料 建立共享资料（`settings.browserProfiles`，id 前缀 `bpf_`），在 Bot 详情里把多个 Bot 挂上去（Bot 运行配置 `browser_profile`，`''` = 私有），它们共用同一个 partition `persist:shared-{id}`（cookie、localStorage、IndexedDB），即共用所有网站的登录状态——界面明示「其中任一 Bot 都能以你的身份操作这些网站」，挂在同一资料上的 Bot 之间不视为隔离。默认私有；网络规则、记忆、委派隔离仍按 Bot。core 按 Bot 的生效资料给每次建页带 `profileKey`（`bot:{botId}` / `shared:{id}`），主进程据此选 partition。
  - 切换 Bot 的资料须在 Bot 详情里显式确认：关闭该 Bot 的全部页面，并中断它用过浏览器的进行中任务（原因 `browser_profile_changed`；触发见 [13 §授权](13-permissions.md#授权)，「用过浏览器」的判定与中断过程见 [30 §7.4](30-supervisor-and-tasks.md#74-崩溃与恢复d49d67)）。
  - 删除共享资料：挂在上面的 Bot 先改回私有（同上），再清存储并删除其分区目录（不可复活）；「清除数据」只清存储、保留资料。删除 Bot 只清它的私有资料，共享资料不动。不提供从私有资料复制登录态。
- 需要登录的网站，由用户在该 Bot 的浏览器窗口中手动登录，登录状态保存在该 Bot 的会话中。
- 页面内容视为不可信输入，遵循信任隔离规则，见 [06-isolation-and-storage.md](06-isolation-and-storage.md#信任隔离防提示注入与记忆污染)。
- 删除 Bot 时清理其浏览器会话数据。Electron 的分区目录名是小写的（`Partitions/bot-bot_01abc…`），清理时按小写名（及原拼写）删除。

### 网络

| 目标 | 默认 |
|---|---|
| 公网任意网页 | 可访问 |
| 本机端口（localhost） | 对话绑定了 project 时可访问，用于查看和测试开发服务器 |
| 其他内网地址、链路本地地址、云服务器元数据接口 | 拦截 |

### 可见性

用户可以打开 Bot 的浏览器窗口，实时查看它正在操作的页面。

**自动接管（D77）**：每个页面（Bot + 对话）有一份控制权租约。用户在查看窗口的页面里**点击或键入**即接管——Bot 的打开网页、点击、输入、按键、滚动、后退、关闭页面返回 `BROWSER_USER_CONTROL`（未派发，可稍后重试），快照与截图仍可用；移动鼠标、滚轮、改窗口大小、不带修饰键的方向 / 翻页 / Home / End 键与复制（Ctrl/Cmd+C）不算接管。窗口顶部工具条显示当前由谁操作；交还有三种：工具条「交还给 Bot」、关闭查看窗口、`BROWSER_USER_CONTROL_IDLE_MS`（10 分钟）无任何输入。交还时，该 Bot 在该对话里用过浏览器的进行中任务收到一条注入「用户已交还浏览器控制，先 browser_snapshot 再继续」（30 秒内重复交还只注入一次；正在等问题卡回答的任务不注入）。需要登录 / 验证码时，Bot 用 `ask_user` 请用户在浏览器窗口完成（选项只是文字，没有「打开浏览器」按钮）。接管只锁定该页面，共享资料里别的 Bot 的页面不受影响。

### 监看后台页（D79）

网页监看（「盯着某个网页，变了才叫我」）的检查由宿主确定性执行，不经模型；监看模型、条件、提醒与工具见 [02 §网页监看](02-execution.md#网页监看d79)。本节只说取页。

- **后台页**：每次检查新建一个隐藏页面，键 `botId|watch:{watchId}`（与对话页面分开，不占用也不影响 Bot 在对话里的页面），使用该 Bot 当前**生效的浏览器资料**（私有或共享，复用登录状态）；载入网址后稍等页面渲染，取正文文本（给了选择器则只取该元素的文本，数值条件可再带一个元素选择器），**取完立即关闭**，不跨检查保留页面。
- **从不显示**：后台页不能打开查看窗口，不接管、不下载（下载一律取消），页面权限同样全拒。
- **网络**：与 Bot 页面相同的拦截规则——公网可访问，本机地址仅在监看所在对话绑定了 project 时可访问，内网 / 链路本地 / 元数据地址拦截；被拦截、超时（导航 30 秒、读取文本 10 秒，整次取页总时限 `WATCH_FETCH_DEADLINE_MS` 45 秒，超时也一定关页）、选择器无匹配都记为一次失败检查。正文上限 `WATCH_FETCH_TEXT_MAX_CHARS`（20 万字符）。
- **不是页面内容的情况**（都记为失败检查，走退避 / 暂停，不参与条件判断）：主框架 HTTP 状态 ≥ 400（错误页、风控页）；最终地址与请求的地址**不同站**（「页面被重定向到 X（可能需要登录）」）。同站 = 主机名相同（不分大小写，忽略开头的 `www.`）、协议相同或 http → https 升级（升级时两边都是默认端口；协议相同时端口相同）；路径、查询串随意（`/item` → `/item/`、加跟踪参数都算同站）。客户端脚本在渲染等待期间跳走同样按最终地址判断。
- **读取方式**：正文与标题在隔离的脚本环境（isolated world，非用户手势）里读取，页面自己的脚本改不了读取逻辑。
- 只访问用户（经 Bot）指定的网址；检查间隔下限、失败退避与连续失败暂停见 [02 §网页监看](02-execution.md#网页监看d79)。后台抓页可能触发反爬或登录过期，暂停后用户在 Bot 的浏览器里重新登录再点「恢复」。
- **安全边界（须知）**：`watch_create` 是只读工具、不需审批，但它让一个只读的对话轮登记了**无人值守的定时 GET**，用的是该 Bot 当前生效的浏览器资料——可能已登录（私有资料或共享资料里的登录状态）。也就是说，Bot 能让宿主在之后反复以用户的登录身份读取某个网址并把内容（作为 `<untrusted>` 数据）带回对话。限制只有：http(s) 网址、浏览器网络规则、间隔下限 5 分钟、每 Bot 20 个上限、用户可见的监看卡与随时停止。另外，浏览器网络规则按请求时的 DNS 解析判断，**DNS 重绑定**（同一域名先解析到公网、后解析到内网）是浏览器工具本来就有的已知缺口，监看会让它被反复触发；目前没有针对性防护。
