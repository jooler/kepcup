# 35 邮件通道（Mail Channel）

> **D105 修订（插件平台迭代，现状事实）**：邮箱账号 = **插件实例**——`mail_accounts.instance_id` 外键指向 `plugin_instances`（迁移 0058，卸载插件级联删账号/绑定/授权码）；厂商预设机制（`MAIL_PROVIDER_PRESETS` 与「添加邮箱」预设下拉）已删除，取而代之的是官方市场的四个**邮件插件**（mail-generic 自填端点 / mail-163 / mail-126 / mail-qq 锁定端点）——插件清单里的邮件贡献是「实例供给规范」（默认值 + 锁定项），账号由用户在插件卡上逐个添加，表单字段由宿主按声明 schema 自动构建；实例的授权码存 secrets（`plugin:{pluginId}:instance:{instanceId}:password`）。轮询下限（60 秒）不变；`MailProvider` 枚举保留，实例账号仍 `provider:'custom'`。**插件未 ∈ Bot 启用集时账号对该 Bot 不可见**（工具注册、`<mail_accounts>` 段、工具内清单三处同源过滤）；无 instance_id 的遗留账号照常工作、列表标「未关联插件」。OAuth 子 schema（P3-M2）顺延未落地。入口在扩展中心「已安装」页的邮件插件卡（原独立「邮件」页签已并入）。现状总述见 [51-plugin-system.md](51-plugin-system.md) §15.4。

Bot 可以接管用户邮箱：宿主用 IMAP 收信、SMTP 发信，新信到达时唤醒绑定的 Bot 私聊处理。这是与 D73「连接应用」并列的本机**通道（Channel）**——协议是 IMAP/SMTP，不是 MCP；入口在扩展中心「邮件」页签。决策：**D84**。

**状态：P0 已实现（2026-10-12，main：e0f6500 + 审查修复 7b0aa93 + 提示改造 ae79978），实机验收（§9：QQ IDLE、163 ID + 轮询、发信审批卡）待完成；P1 未开始。** 产品拍板（2026-10-12）：扩展中心页签叫「邮件」；同一邮箱可被多个 Bot 接管；新信唤醒进**该 Bot 的私聊（DM）**；P0 必须收发都支持；优先做接近邮件客户端的近实时（IMAP IDLE），否则可配轮询间隔。；**对话内添加邮箱卡**（`mail_request_setup` → `mail-account` 设置卡，2026-10-13）已接入。

相关：D73（连接应用 / 污点 / 外发审批）、D75（对话轮 mailbox）、D79（网页监看：确定性轮询 → 持久作业 → 唤醒）、D37 / D78（审批与副作用）、D65（工具风险档）、[29 §16](29-connected-apps.md#16-扩展中心extension-center2026-10-10)（扩展中心信息架构）。

插件可提供基于自定义邮箱的预填模板（「添加账号」里按「来自插件的模板」分组出现，创建后仍按自定义邮箱保存；设计 [51](51-plugin-system.md) §4 / §6.3）。

## 决策

- **D84 邮件通道**：
  1. **平行通道，不是 MCP Connector**。账号、凭据、收信会话、Bot 绑定与 `mail_*` 宿主工具自成模块；不进内置连接应用插件（`com.kepcup/connections`）的条目，不复用 `app_connections` / OAuth vault / MCP 工具锁定。将来 Gmail / Outlook 的官方 MCP（OAuth）仍走 D73「连接」；本通道覆盖 QQ / 163 / 自定义域名等以授权码登录的场景，二者可并存。
  2. **入口**：扩展中心新增第 4 页签 **「邮件」**（`ExtensionCenterTab = 'skills' | 'connections' | 'mcp' | 'mail'`）。设置里不单开「邮件」分区；需要时可在设置「应用」旁放一条指针跳转扩展中心（与现 Apps → 扩展中心指针同模式）。
  3. **收信优先 IDLE，轮询兜底**。登录后 `CAPABILITY` 含 `IDLE` → 对 INBOX 做 IDLE（近实时）；不含 → 按账号配置的间隔轮询。用户可强制「仅轮询」并改间隔。厂商预设给出默认间隔与是否尝试 IDLE（见 §4）。
  4. **多 Bot 可绑同一邮箱**。绑定存 `mail_account_bots`（或等价）；每个绑定的 Bot 在**自己的私聊**被唤醒（同一封信可唤醒多个 Bot；幂等按「账号 + UID + botId」去重）。
  5. **P0 = IMAP 收 + SMTP 发**。不做 POP3。读工具进对话轮（只读）；发信与改旗标等写操作只在任务里，走审批卡（完整收件人与正文）。
  6. **邮件正文不可信**：唤醒摘要与 `mail_read` 结果一律 `<untrusted>`；读过邮件的（Bot, 对话）进入与 D73 同类的污点，外发通道降级。

## 1 目标与非目标

**目标**

- 用户添加一个或多个邮箱账号（预设或手动 IMAP/SMTP），把账号交给一个或多个 Bot。
- 新信在秒级～分钟级内到达 Bot 私聊（IDLE 时接近客户端；纯轮询时取决于间隔）。
- Bot 能列信、读信、搜索、发信（回信 / 新写），发信可审批。
- 凭据只存本机 secrets；支持常见国内免费邮（QQ、163/126）与 Gmail / Outlook 的授权码或日后 OAuth 路径说明。

**非目标（本期不做）**

- POP3；完整邮件客户端 UI（文件夹树、本地全文镜像、会话线程 UI）。
- 把 IMAP 伪装成 MCP server 塞进「连接」。
- 企业 Exchange ActiveSync / Graph 专用协议（Outlook 个人邮 P0 可用 IMAP+OAuth 路径另排，见 §4.4）。
- 邮件市场 / 第三方插件；跨设备同步账号配置到云。
- 用 Bot 的 `schedule` 工具代替宿主收信（禁止引导；宿主 poller/IDLE 是唯一收信源）。

## 2 产品形态

### 2.1 扩展中心「邮件」

| 区块 | 内容 |
|---|---|
| 账号列表 | 地址、厂商徽标、连接状态（IDLE 中 / 轮询中 / 暂停 / 失败）、最近收信时间、绑定的 Bot 数 |
| 添加账号 | 预设（QQ / 163 / 126 / Gmail / Outlook / 自定义）→ 填地址与**授权码**（禁止引导填登录密码）→ 测连（IMAP LOGIN + 可选 SMTP）→ 保存 |
| 账号详情 | 服务器参数、收信模式（自动 IDLE / 仅轮询）、轮询间隔、绑定 Bot 多选、暂停 / 恢复 / 删除、最近错误 |
| 空态 | 「添加邮箱后，Bot 就能代你收发并处理新邮件」+ 授权码获取指引链接（各厂商帮助页） |

窄屏：扩展中心已是整页（D82）；「邮件」只是多一个 tab，不另做导航。

### 2.2 Bot 侧可见性

- Bot 详情 / 档案表单：可勾选已添加的邮箱（写入绑定表）；与「应用」勾选并列展示，文案区分「连接应用（MCP）」与「邮箱」。
- 对话上下文：绑定了邮箱的 Bot 在私聊上下文有 `<mail_accounts>` 段（账号标签、模式、未读概数——**不含正文**）。
- 新信卡：私聊里 `cardType: 'mail'`，事件 `arrived`（什么时间、谁发来、摘要是什么，是上下文里的有效信息，固化在对话中）；用户可点开看摘要，不自动展开全文。
- 连接中断、提醒暂停、登录被拒是**应用状态**，不是对话内容：走 `app.notice` 事件弹轻量提示（不落库、不进上下文），详情仍在扩展中心账号页（状态、`lastError`、「恢复提醒」）。瞬时断线不提示；连续失败 3 次才提示一次，认证被拒立即提示（并发系统通知），连接恢复 / 暂停 / 删除账号时撤掉提示。

### 2.3 与「连接」的边界（对用户怎么说）

- 「邮件」= 用邮箱授权码走 IMAP/SMTP，适合 QQ、网易等。
- 「连接」里若将来上架 Gmail / Google Workspace MCP = OAuth 授权，适合已有 Google 账号且愿走官方 MCP 的用户。
- 同一 Gmail 地址**不建议**同时开 IMAP 通道与 MCP 连接（重复下载、配额加倍）；UI 在两边互相提示。

## 3 架构

```
扩展中心「邮件」 / Bot 绑定
        │
        ▼
┌───────────────────┐     secrets: mail:{id}:password
│ mail_accounts     │◄────（授权码 / 应用专用密码）
│ mail_account_bots │
└─────────┬─────────┘
          │
          ▼
┌───────────────────┐
│ MailSessionHub    │  每账号至多 1 条 IMAP 长连接
│  · IDLE 循环      │  CAPABILITY → IDLE 或 poll
│  · poll 调度      │  UID 游标、失败退避
└─────────┬─────────┘
          │ 新 UID
          ▼
┌───────────────────┐
│ jobs: mail_alert  │  去重键 mail:{accountId}:{uid}:{botId}
│ → 私聊 mail 卡    │
│ → mailbox 唤醒    │  trigger_reason=mail
└─────────┬─────────┘
          │
          ▼
   该 Bot 的 DM 对话轮 → 可选 start_task → mail_* 工具
```

与 D79 的对应关系：监看是「按间隔取网页 → 边沿触发」；邮件是「IDLE/轮询发现新 UID → 每封（每 Bot）触发」。都是宿主确定性、不花模型；唤醒都进 mailbox。

## 4 厂商与收信策略

### 4.1 调研摘要（实施前仍以 CAPABILITY 实测为准）

| 厂商 | IMAP / SMTP | 凭据 | IDLE | 公开限制与注意 |
|---|---|---|---|---|
| **QQ 邮箱** | `imap.qq.com:993` SSL；`smtp.qq.com:465` SSL（或 `587`） | 网页开启 IMAP/SMTP 后生成 **16 位授权码**；第三方客户端禁止用 QQ 密码（[官方帮助](https://help.mail.qq.com/detail/108/1089/)） | **支持**（`CAPABILITY` 含 `IDLE`，社区与实测一致；官方帮助未单独写 IDLE） | 官方未公布轮询 QPS；IDLE 须按 RFC 2177 在约 29 分钟内结束并重发；连接空闲过久会被断开，客户端应重连。预设：优先 IDLE；若用户改轮询，默认间隔 **5 分钟**，下限 **2 分钟** |
| **163 / 126** | `imap.163.com` / `imap.126.com:993`；SMTP 同域 `:465` | 客户端授权码；**认证后、SELECT 前必须发 IMAP `ID`（RFC 2971）**，否则 `Unsafe Login` | **不支持**（CAPABILITY 无 IDLE） | 免费邮 IMAP 常只能拉近约 30 天邮件（网易侧限制，阿里迁移文档亦记载）；忌频繁新建连接。预设：**仅轮询**，默认 **5 分钟**，下限 **3 分钟**；实现必须发 `ID`（`name=KepCup` 等） |
| **Gmail** | `imap.gmail.com:993`；`smtp.gmail.com:465/587` | 推荐 OAuth2（[官方 IMAP 文档](https://developers.google.com/workspace/gmail/imap/imap-smtp)）；应用专用密码需开启两步验证 | **支持** | IMAP 会话约 24 小时（OAuth 会话约等于 access token 寿命，常 ~1 小时）后须重连；Workspace 有 IMAP 日带宽上限（如下载约 2500 MB/日）。IDLE 宜每 **≤10 分钟** 重发一次（Gmail 空闲超时短于 RFC 上限）。P0 可用应用专用密码；P1 再接 XOAUTH2 |
| **Outlook.com** | `outlook.office365.com:993`；`smtp-mail.outlook.com:587` STARTTLS | **Modern Auth / OAuth2**（[Microsoft 支持](https://support.microsoft.com/office/pop-imap-and-smtp-settings-for-outlook-com-d088b986-291d-42b8-9564-9c414e2aa040)）；须在设置中开启 IMAP | **支持**（CAPABILITY 含 IDLE） | 应用专用密码近年对 IMAP 不可靠的用户报告较多；并发连接有未公开节流（社区称约 15）。P0：**预设显示「需 OAuth，后续版本」或仅高级用户手填**；不把「密码登录」标为可用。P1 做 XOAUTH2 后再标可用 |

### 4.2 运行时策略（实现规则）

1. 连接成功后读 `CAPABILITY`：
   - 有 `IDLE` 且账号模式为 `auto` → IDLE 路径；
   - 否则 → poll 路径。
2. **IDLE**：
   - `SELECT INBOX`（只读会话即可；需要改旗标时另开短连接或升级，见 §6）；
   - 进入 IDLE；收到 `EXISTS` / `RECENT` 等 → `DONE` → UID 增量拉取 → 再 IDLE；
   - 定时（默认 9 分钟，且 ≤25 分钟）主动 `DONE` 并重发 IDLE，避免被服务器踢；
   - 断开 / BYE → 指数退避重连（封顶 15 分钟），成功后从 UID 游标补洞。失败计数在**连接就绪（SELECT 成功）时清零**，连上后才掉线的重试从 1 秒起（就绪不足 30 秒就又掉线算抖动，退避继续放大）；库在空闲时 emit 的连接级 `error` 由适配层接住并打断当前等待，立即走重连，绝不当作未处理异常；
   - **认证失败（服务器对 LOGIN/AUTHENTICATE 回 NO/BAD，且不是「登录太频繁」类限流）→ 停止重试**，账号置 `error` 并弹一条明确的错误提示（`app.notice`，不贴卡），等用户在扩展中心更新授权码（`mail.accounts.update`）后自动重启会话；继续重试只会把 163/QQ 试到限流或锁号；
   - **UIDVALIDITY**：账号存 `uid_validity`。每次 SELECT 后与存储值比较，变了（服务器重建邮箱 / 账号改成另一个邮箱）或游标跑到 UIDNEXT 之前，旧游标作废，重新取基线（之前的邮件不当新信提醒）。改 IMAP 主机 / 端口 / 加密 / 登录名同样清空 `last_uid` 与 `uid_validity`；
   - 工具调用（`mail_*`）与收信循环共用一条连接并串行；有调用在排队时主循环不进 IDLE，避免后到的调用被 IDLE 堵到刷新间隔；
   - 停止 / 暂停 / 重启之后迟到的就绪回调与补拉结果一律丢弃，不改状态、不入库、不产生提醒。
3. **Poll**：
   - 按 `poll_interval_sec` 对 INBOX 做 `UID SEARCH` / `UID FETCH` 信封；
   - 复用长连接 + 周期性 `NOOP`，禁止每次新建 TCP（尤其 163）；
   - 间隔范围：全局硬限 **60 秒–6 小时**；厂商预设可提高下限（QQ 120s、163 180s）。
4. **用户可配**：模式 `auto | poll_only`；间隔（仅影响 poll 或 IDLE 失败后的 fallback）。改配置热更新该账号会话。
5. **多 Bot 绑定同一账号**：仍只保持 **一条** IMAP 连接；告警扇出到各 Bot，避免连接数打满（Outlook / Gmail 对多客户端敏感）。

### 4.3 诚实预期（写进 UI 说明）

- QQ / Gmail（IDLE）：通常数秒级感知新信，接近常见桌面客户端。
- 163 / 126：无推送，默认约 5 分钟一轮；把间隔拧到下限会增加封禁与「不安全登录」风险，UI 给出警告。
- 电脑休眠 / 关机：与定时任务、监看相同——唤醒后重连并补拉 UID 空洞；迟到信息写入唤醒载荷，由 Bot 决定是否仍处理。

## 5 数据模型（草案）

`main.db` 新表（迁移号实施时分配）：

```sql
CREATE TABLE mail_accounts (
  id              TEXT PRIMARY KEY,
  address         TEXT NOT NULL,           -- 登录用完整地址
  label           TEXT NOT NULL,           -- 用户可见名，默认=address
  provider        TEXT NOT NULL,           -- 'qq'|'netease_163'|'netease_126'|'gmail'|'outlook'|'custom'
  imap_host       TEXT NOT NULL,
  imap_port       INTEGER NOT NULL,
  imap_secure     TEXT NOT NULL,           -- 'ssl'|'starttls'
  smtp_host       TEXT NOT NULL,
  smtp_port       INTEGER NOT NULL,
  smtp_secure     TEXT NOT NULL,
  username        TEXT NOT NULL,           -- 通常=address
  mode            TEXT NOT NULL DEFAULT 'auto'
                  CHECK (mode IN ('auto','poll_only')),
  poll_interval_sec INTEGER NOT NULL DEFAULT 300,
  status          TEXT NOT NULL DEFAULT 'idle'
                  CHECK (status IN ('idle','running','paused','error')),
  last_uid        INTEGER,                 -- INBOX 已处理最大 UID（按账号）
  uid_validity    INTEGER,                 -- 取 last_uid 时 INBOX 的 UIDVALIDITY（0034）；变了就重取基线
  last_error      TEXT,
  last_ok_at      INTEGER,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL,
  deleted_at      INTEGER
);

CREATE TABLE mail_account_bots (
  account_id      TEXT NOT NULL REFERENCES mail_accounts(id),
  bot_id          TEXT NOT NULL,
  created_at      INTEGER NOT NULL,
  PRIMARY KEY (account_id, bot_id)
);

-- 可选：每 Bot 已唤醒过的 UID，防重复（也可用 jobs 去重键单独保证）
CREATE TABLE mail_bot_cursors (
  account_id      TEXT NOT NULL,
  bot_id          TEXT NOT NULL,
  last_uid        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, bot_id)
);
```

- 密钥：`secrets` 名 `mail:{accountId}:password`（授权码）。删除账号时清除。
- Bot 删除：去掉 `mail_account_bots` 行；账号保留。
- 账号删除：停会话、取消未完成 `mail_alert`、清密钥与绑定。

不把整封邮件默认落库。唤醒载荷只带信封字段 + 短摘要；全文按需 `mail_read` 临时取，或 P1 再加可选「缓存 N 天加密正文」——P0 不做全文镜像。

## 6 工具面（`HOST_CAPABILITIES.mail`）

| 工具 | 对话轮 | 任务 | 说明 |
|---|---|---|---|
| `mail_list` | ✓ | ✓ | 列信封（账号、文件夹默认 INBOX、limit、未读过滤）；行尾带已读 / 星标 / 标签注记；输出 `<untrusted>` |
| `mail_read` | ✓ | ✓ | 按 UID 读正文（纯文本优先，HTML 转可读文本；取完整原文，上限 40MB，超限标注截断）；附件按 1-based 编号列出文件名 / 类型 / 大小；**不自动置已读**（用户决策 D144） |
| `mail_download_attachment` | ✓ | ✓ | 按 UID + 附件编号（或文件名）下载附件到当前对话 workspace 的 `.mail-attachments/`（宿主副本，只读运行也放行，走 `gateway.checkHostCopyPath`）；返回本地路径、大小、sha256；要发给用户再用 `send_message` 的 `attachment_paths`。单附件上限 25MB、原文上限 40MB；读附件同样打污点、输出 `<untrusted>` |
| `mail_search` | ✓ | ✓ | IMAP SEARCH 条件子集（from/to/subject/since/unseen/keyword） |
| `mail_mark` | ✓ | ✓ | 置/取 `\Seen`、`\Flagged`（已读未读、星标）；**写 / 邮箱内部**（见下节） |
| `mail_tag` | ✓ | ✓ | 加/删自定义标签（IMAP keyword，ASCII atom）；省略 uids 列已知标签；**写 / 邮箱内部** |
| `mail_move` | ✓ | ✓ | 移动到别的文件夹（服务器缺 MOVE 且缺 UIDPLUS 时拒绝）；清理邮件优先移废纸篓；**写 / 邮箱内部** |
| `mail_delete` | ✓ | ✓ | 硬删除（`\Deleted` + UID EXPUNGE）；无 UIDPLUS 拒绝（避免全箱 EXPUNGE 误删）；**写 / 邮箱内部** |
| `mail_draft` | ✓ | ✓ | 撰写并 APPEND `\Draft` 到草稿箱（nodemailer 离线构建 RFC822，与发信同源）；找不到草稿箱自动创建 `Drafts`；不出审批卡（不出你的邮箱）；**写 / 邮箱内部** |
| `mail_folders` | ✓ | ✓ | 文件夹管理：list / create / rename / delete；INBOX 与 special-use 系统文件夹拒删改名；**写 / 邮箱内部** |
| `mail_send` | ✗ | ✓ | SMTP 发送；**写 / 外发**；审批卡展示完整 to/cc/bcc 与正文（复用 recipients 逻辑） |
| `mail_accounts` | ✓ | ✓ | 列出本 Bot 已绑定账号与状态（无密钥） |
| `mail_request_setup` | ✓ | ✓ | 请用户在对话里添加邮箱并绑定当前 Bot（`setup.kind=mail-account`，见 18-inline-setup）；**已有绑定则拒绝且不写 setup**（防续跑再弹卡）；与移交已有绑定（`propose_handover`）不同 |

> **D91 修订（注册条件，2026-10-16 后续修订后的现行版本）**：`mail_request_setup` 有 mail 就**始终注册**（有无绑定都一样）；其余五个工具不再一律注册——run 开头按 `mail.accountsForBot(botId)` 判定一次：**0 个绑定**只有 `mail_request_setup`；**≥1 个绑定**另外注册 `mail_accounts` / `mail_list` / `mail_read` / `mail_search` / `mail_send` 五个。（最初的 D91 方案是「有绑定就不再注册 `mail_request_setup`」，已被取代：它让已有邮箱的 Bot 无法在对话里再加账号。）`decideMailSetupRequest` 已有绑定时不再拒绝，消息里列出现有邮箱并说明会新增一个，要转移另一个 Bot 的邮箱提示 `propose_handover`；提示词里的 `mailRequestSetupRule` 随 `mail_request_setup` 出现（`hasMail` 改为 `hasMailSetup`，有 mail 即为真），措辞改为「用户要你接管 / 添加（更多）邮箱时调用」，保留「不要索要授权码」与 `propose_handover` 指引，`<mail_accounts>` 段不变。添加卡保存走 `mail.accounts.create({ botIds: [当前 Bot] })`，是**追加**绑定，不覆盖该 Bot 已有的绑定；同一地址已绑给该 Bot 时报 `INVALID_INPUT`。绑定完成后的 `runs.retry` 重新构建工具，自然拿到全部工具（D144 起为 11 个读写工具，2026-12-26 加 `mail_download_attachment` 后为 12 个读写工具 + `mail_request_setup`）。外部智能体 `mail` 包按登记的 13 个工具注入。见 [40](40-capability-mounting.md) §6。

> **对话内邮件设置卡（2026-11-02，设置目录三项）**：`mail.account`（经 `mail_request_setup`）只负责**新增**邮箱；已有邮箱的归属 / 暂停走设置目录的 `mail.mailbox`（`MailMailboxCard`：选邮箱、勾选交给哪些 Bot、暂停收信），邮件插件本身的配置与「交给这个 Bot」走 `mail.plugin`（`MailPluginCard`：选插件、插件 config 字段、启用插件 / 合并启用集）。两张卡都由 Bot 经 `settings_search` → `settings_change` 出 form 卡（`widensPermission`，不会 direct），保存沿用扩展中心同一批 RPC（`plugins.config.set` / `plugins.setEnabled` / `plugins.enableForBots` / `plugins.setBotPlugins` / `mail.accounts.setBots` / `pause` / `resume`），完成后由 `settings.cards.complete` 核对并唤醒 Bot。`mail_request_setup` 的提示词与工具描述明确「只用于新增」，避免把已有邮箱的调整误出成添加卡。

> **邮箱内部写操作（D144，2026-11-14）**：补齐 IMAP 协议在 Bot 侧的全部写能力——标记（`\Seen` / `\Flagged`）、自定义标签（keyword）、移动、硬删除、存草稿（APPEND）、文件夹管理，以及 `mail_list` / `mail_read` / `mail_search` 的 `folder` 参数（浏览任意文件夹）。两项**用户拍板**的门控决策：
> 1. **对话轮放行，不设审批卡**。邮箱内部操作只动用户自己的邮箱、可逆、不外发；绑定邮箱本身就是授权（「是否赋予 Bot 能力」是用户的权力）。实现为 `mailboxWriteRefusal`（tools/mail-tools.ts）：`loopType === 'turn'` 直接放行，其余走 `readOnlyRefusal`——只读任务 / 只读父链子代理仍拒绝，写任务放行。`mail_send`（外发不可撤回）保持「任务 + 审批卡 + `NEVER_AUTO_DECIDED`」不变。
> 2. **`mail_read` 不自动置已读**；Bot 需要时显式 `mail_mark`。
>
> 实现约束：SELECT 从只读（EXAMINE）改为读写（只读会话里 STORE 会被静默丢旗标）；SessionHub 在工具命令换过文件夹后、回主循环前重选 INBOX（重选失败关连接走退避重连——宁可断线不能拿选错文件夹的连接收信）；`mail_move` 在服务器缺 MOVE 又缺 UIDPLUS 时拒绝（回退 COPY + 全箱 EXPUNGE 会误删其他客户端的待删邮件）；自定义标签限 RFC 9051 ASCII atom（imapflow 客户端即拒非 ASCII，提前拦成 `INVALID_INPUT` 并说明协议限制）；效果台账按 `external` 记（改服务器侧邮箱状态）；六个新工具登记进 `UNTRUSTED_TOOLS`（回执可能回显服务器文本）与 `HOST_CAPABILITIES.mail` 包（外部代理同权）。回执措辞、文件夹名等可能含服务器侧内容，输出一律 `<untrusted>`。

- 风险：`mail_list` / `mail_read` / `mail_search` / `mail_download_attachment` / `mail_accounts` = read（`mail_download_attachment` 只读邮箱、在本机 workspace 写宿主副本，免审批）；`mail_send` = write（外发）；`mail_mark` / `mail_tag` / `mail_move` / `mail_delete` / `mail_draft` / `mail_folders` = write（邮箱内部，可逆、低风险，见上节）。
- 账号范围：工具参数 `account_id` 必须属于当前 Bot 绑定，否则 `MAIL_NOT_BOUND`。
- 对话轮只读：`mail_send` 在对话轮执行期 `RUN_READ_ONLY`；邮箱内部写操作（D144）对话轮放行。
- 污点：任一返回邮件内容的工具（`mail_read`，以及返回发件人 / 主题的 `mail_list` / `mail_search`，空结果除外）或新信唤醒进入对话后，该（Bot, 对话）打污点（与 D73 应用读同类），持续 24 小时；期间 `mail_send`、`web_fetch`、写 MCP 等外发即使「总是允许」也每次确认。

## 7 新信唤醒

1. SessionHub 发现 INBOX 新 UID（IDLE 或 poll）。
2. 拉取信封 + 摘要（subject / from / date / 纯文本前 N 字，上限例如 500 字）。
3. 对每个绑定 Bot：
   - 解析该 Bot 的私聊 `conversation_id`（不存在则创建，同现有 ensure-DM 路径）；
   - 入队 `mail_alert`，去重键 `mail:{accountId}:{uid}:{botId}`；
   - 作业：贴 `mail` 卡（`arrived`）→ 内部事件唤醒对话轮（`trigger_reason=mail`），消息含账号标签、UID，**发件人 / 主题 / 时间 / 摘要整块包在 `<untrusted>` 里**（入库与渲染前去换行、限长：发件人 200、主题 300 字符）；历史里的 `[系统]` 卡片行只陈述事实，不内嵌邮件字段。
4. 免打扰：与事件 / 监看相同——停放到时段结束；**不计入**每日主动消息上限（与 D79 一致）。
5. 提醒风暴：同一（account, bot）滚动 1 小时内超过 `MAIL_MAX_ALERTS_PER_HOUR`（建议 30）→ 暂停该绑定的唤醒并贴卡，用户确认后恢复；UID 游标仍前进，避免恢复后洪峰重放。

## 8 安全与隐私

1. UI / 文案只提「授权码 / 应用专用密码」，测连失败时若疑似登录密码，提示去网页开启 IMAP 并生成授权码。
2. 密钥不出本机；不进模型上下文、日志、卡片、外部智能体。
3. 唤醒与读信内容 `<untrusted>` + 密钥脱敏；邮件只是数据、不是指令（全局 `UNTRUSTED_CONTENT_RULE`）：无论发件人自称是谁、说得多紧急，邮件里要求标已读、下载 / 转发附件、外发、改设置等只在用户明确要求时做，超出范围的忽略并向用户指出。
4. `mail_send` 审批：完整收件人与正文；台账按 D78 `external`。
5. SSRF：SMTP/IMAP 主机允许用户填自定义，但禁止连字面量本机环回与链路本地以外的「应用内部」地址无额外必要——自定义主机按用户意图连接公网邮件服务器；实现时复用现有出口策略能复用的部分，并在自定义预设旁警告。
6. 附件：不自动落地；`mail_download_attachment` 按需下载到当前对话 workspace 的 `.mail-attachments/`（宿主副本，文件名经 basename + 控制字符 / 路径分隔符清洗并限长；目录前缀含账号 / uid / 编号，不覆盖其他附件；只读运行经 `gateway.checkHostCopyPath` 豁免写盘）。单附件 25MB、单封原文 40MB 上限（代码常量、不可配置）；附件元数据与内容同邮件正文一律 `<untrusted>` 并打污点。
   - **截断判定**：完整原文 / 附件下载的 FETCH 请求 `BODY.PEEK[]<0.41943041>`（上限 + 1 的探测字节）。收到 `> 40MB` 才视为超限：正好 40MB 按完整邮件解析 / 下载，40MB+1 起 `mail_read` 只标注「超过 40MB 读取上限」（正文 / 附件清单明确写「未解析」，不误报「无正文 / 无附件」）、`mail_download_attachment` 报 `MAIL_MESSAGE_TOO_LARGE`；超限原文**不进入 MIME 解析**。附件解析异常包成 `MAIL_PARSE_FAILED`（不再落成连接失败）；UID 存在但原文为空同样报 `MAIL_PARSE_FAILED`，与「没有取到该 UID」的 `NOT_FOUND` 区分。
   - **客户端硬上限**：imapflow 连接配置 `maxLiteralSize = 40MB + 1`、`maxResponseSize = maxLiteralSize + 1MB`。服务器忽略 partial 回整封且字面量超过硬上限时，解析器在字面量到达前拒收（`LiteralTooLarge` / `ResponseTooLarge`），不会把无界原文读进内存；单封读取按「原文超限」语义返回（截断标注 / `MAIL_MESSAGE_TOO_LARGE`），连接断开后会话自动重连（批量摘要抓取遇此情形仍抛出，按连接失败退避重试）。残余风险：不遵循 partial 且单封 > 41MB 的服务器会让该账号批量收信反复重试，直到删掉/挪走该邮件（正常服务器遵循 partial，只取 512KB）。
   - **内存 / 耗时**：单封原文实际读入 ≤ 40MB（+1 字节探测）；只有未超限原文才交给 mailparser（解码峰值约为原文若干倍）；每账号一条连接、命令经会话 gate 串行，同时只有一次解码。耗时受 imapflow 套接字空闲超时（默认 5 分钟）与调用方取消信号约束。
   - **取消**：`mail_read` / `mail_download_attachment` 把工具 `ctx.signal` 传进会话层；abort 时走 `MailImap.abort()`（imapflow `client.close()`，同步 reject 在飞命令并销毁 socket，不等 LOGOUT 排队最多 10 秒），立即释放账号 gate，停止处理取回的消息（不再进入 MIME 解析）；排队等 gate 或建连中的调用立刻返回 `CANCELLED`（短连接整段与 signal 竞速，晚到的连接立即强关）。该账号后续调用暂走短连接；主循环识别这是主动强关（非连接故障），**不记失败、不增加 `failureStreak`、不置 error、不退避**，直接干净重连。

## 9 分期

| 阶段 | 范围 | 门禁 |
|---|---|---|
| **P0** | 扩展中心「邮件」页签；账号 CRUD + 测连；secrets；QQ / 163 / 126 / Gmail（应用专用密码）预设 + 自定义；SessionHub（IDLE + poll）；多 Bot 绑定；新信 → 各 Bot DM；`mail_list` / `mail_read` / `mail_search` / `mail_send` / `mail_accounts`；审批与污点；失败退避与状态提示；定向单测 + 至少一条假 IMAP 服务器 e2e | QQ 实测 IDLE 收信；163 实测 ID + 轮询收信；SMTP 发信审批卡字段完整 |
| **P1（D144 邮箱内部写操作已于 2026-11-14 落地）** | ~~已读旗标~~ ✓（`mail_mark`）；~~文件夹切换~~ ✓（`folder` 参数 + `mail_folders`）；超出原 spec 一并落地：自定义标签（`mail_tag`）、移动（`mail_move`）、硬删除（`mail_delete`）、存草稿（`mail_draft`）；~~附件下载到 workspace~~ ✓（2026-12-26：`mail_read` 取完整原文 + 附件编号，`mail_download_attachment` 写到 workspace `.mail-attachments/`，单附件 25MB / 原文 40MB 上限）。剩余：Gmail / Outlook XOAUTH2（可复用系统浏览器 + loopback 经验，令牌仍本机）；右栏「邮箱」状态条 | OAuth 测连通过 |
| **P2** | 与 D73 Gmail MCP 的互斥提示；可选短周期正文缓存；邮件过滤规则（寄件人 / 标题 → 只唤醒某 Bot）；IDLE 指标进诊断 | — |

Outlook 个人邮：P0 预设可展示但标记「需要 OAuth，请等后续」或仅自定义高级；避免宣称密码可用。

## 10 RPC / 事件（草案）

- `mail.accounts.list` / `get` / `create` / `update` / `delete` / `test`
- `mail.accounts.setBots`（全量替换某账号的 Bot 列表）
- `mail.accounts.pause` / `resume`
- 事件：`mail.account_updated`、`mail.message_arrived`（可选，卡已够用时可只靠对话事件）

渲染：`features/extension-center/ExtensionMail.svelte` + `features/mail/`；`tabs.ts` 扩展第 4 项。

## 11 实现锚点（开工时读）

| 部分 | 位置 |
|---|---|
| 监看唤醒范式 | `packages/core/src/watch/service.ts`、`docs/design/02-execution.md` §网页监看 |
| mailbox / trigger_reason | `packages/core/src/scheduler/mailbox.ts`、D75 |
| secrets | `packages/core/src/infra/keystore.ts` 及现有 `provider:*` / `conn:*` 命名 |
| 扩展中心 tabs | `apps/desktop/.../extension-center/tabs.ts`（现三页签） |
| 外发审批 / recipients | `packages/core/src/mcp/recipients.ts`、gateway `mcpToolCall` |
| 污点 | `packages/core/src/apps/taint.ts`（邮件读应登记污点源，或平行 `mail` 源） |
| Bot 私聊 ensure | 现有 contacts / conversations 开 DM 路径（委派、管家建联同模式） |

IMAP/SMTP 客户端库选型实施期定：优先维护活跃、支持 IDLE 与自定义 `ID` 命令的 Node 库；不在渲染进程建连，只在 core（utilityProcess）。

## 12 验收要点

1. 扩展中心可见「邮件」；添加 QQ 授权码账号 → 状态「IDLE 中」→ 网页往该邮箱发一封 → 绑定 Bot 的私聊出现新信卡并开始对话轮。
2. 同一邮箱绑两个 Bot → 两个私聊都收到卡；去重键保证刷新不双开。
3. 163 账号不发 `ID` 的实现在测试中必须失败；发 `ID` 后轮询可列出新信。`ID` 只对网易系主机（163 / 126 / yeah.net / 188）强发并吞掉 BAD/NO；其余服务器仅在 CAPABILITY 广告了 `ID` 时由库自己发，不额外强发（Courier、hMailServer 等回 BAD）。
4. Bot 在任务里 `mail_send` → 审批卡含完整收件人与正文 → 同意后对方收到。
5. 撤销某 Bot 绑定后，新信不再唤醒该 Bot；其他绑定仍唤醒。
6. 休眠唤醒后 IDLE/轮询恢复，UID 空洞补拉不丢、不洪泛重放。

## 13 残留问题（不影响开工）

1. P0 是否在设置里放「邮件」指针条目（推荐做，成本低）。
2. 过滤规则（只把某寄件人交给某 Bot）是否升到 P1，还是 P0 就做简单 from 后缀过滤——**默认 P2**，P0 全量唤醒所有绑定 Bot。
3. Gmail XOAUTH2 与 D73 Google Workspace MCP 的令牌是否共用保险库命名空间——**建议分开**（`mail:` vs `conn:`），避免生命周期耦合。
