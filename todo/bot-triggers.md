# Bot 条件触发器（trigger）— 方案

> 状态：**已拍板并落地 MVP**（2026-12-01，D146）。实现范围 = §9 的 MVP（`app_start` 源 +
> `trigger_create/list/cancel` + 启动评估 + 风暴抑制 + 独立每日上限 + 设置目录 / 移交 / 生命周期清理）。
> 用户对开放问题的结论：① headless 只是无 GUI 模式，不特殊处理（D8 作废，`app_start` 一视同仁评估）；
> ② 触发器算 Bot 的个人资产（移交适配器 + 删除清理与 schedules 对齐）；③ 相对延时与提示词衔接收尾本轮不做。
>
> **2026-12-01 追加拍板（语义修正，已落地）**：触发器是 Bot 自己给自己定的「闹钟」，不是给用户看的功能——
> ① **触发时不落卡**（只有创建时落一张回执卡，暂时保留，后续按使用情况再定是否拿掉）；② **免打扰时段内
> 照常执行、Bot 正常回复**，不挂起、不排队等窗口结束，用户回来自行读未读（冷却字段随后整字段删除，见 §5 开放问题 5）；③ 上轮审查任务已补做。
> 需求原话：「需要增加一个触发器功能，按照一定的条件来触发 Bot……例如上一条对话，需要重启后，立刻检查更新效果，那么 Bot 应该自己创建一个合适的方案，在应用重启后主动触发检查，而不是等用户主动发消息，目前只有定时器，重启后触发事务似乎不能实现。」
>
> **命名提醒**：`todo/sensors.md` 是硬件传感器（麦克风 / 摄像头，D76），与本方案无关，不要复用 sensor 这个词。

## 0. 一句话结论

宿主已经有「时间触发」（schedule）和「页面条件轮询」（watch）两套唤醒，二者**共用同一条投递管道**（jobs → guard → orchestrator → mailbox → run）。缺的只是**非时间、非页面轮询的触发源**。所以不新建第三套调度器：**新增 `triggers` 表 + `TriggerService`，把所有触发源编译成一条 `trigger_fire` 持久作业**，复用 guard、jobs 去重、orchestrator 投递和 trigger reason 注入。MVP 只做 `app_start`。

## 1. 现状（代码实证）

| 能力 | 实现 | 落点 |
|---|---|---|
| 时间触发 | `schedules` 表 + `ScheduleService` 单定时器（最近一次 next_fire_at） | `packages/core/migrations/main/0011_p10_schedules.sql:1`；`schedule/service.ts:207` `start()`、`:226` `#reload()`、`:1004` `#onDue()` |
| 到期 → 作业 | `schedule_fire`，去重键 `schedule_fire:{id}:{fireAt}` | `schedule/service.ts:1026` `#enqueueFireJob()`；`dispatch/jobs-runner.ts:346` 消费分支 |
| 错过补触发 | 启动 + `power.resume` 各跑一次 `#onDue()` | `start.ts:3989`（启动）、`start.ts:4798`（power.resume） |
| 页面条件 | `watches` 表 + 独立 worker 轮询（`next_check_at`） | `watch/store.ts:264` `due()`；`watch/service.ts:266` `#runPass()` |
| 边沿语义 | 上次不满足、这次满足；`changed` 比去噪 hash | `watch/conditions.ts` `isEdge()` |
| 唤醒投递 | `deliverScheduleToBot` / `deliverEventToBot` → mailbox `deliver({reason})` | `orchestrator.ts:2390`、`:2168` |
| 已有「宿主唤醒 Bot」入口 | `PrincipalOps.wakeBot` → 内部事件 `host_wake` | `principal/ops.ts:62`、`:287` |
| 触发原因枚举 | `triggerReasonSchema`（15 个值） | `shared/src/domain/types.ts:2062` |
| 对话轮优先级 | `USER_FACING_REASONS` 之外一律优先级 1 | `scheduler/mailbox.ts:70`、`:81` |
| 护栏 | 主动开关 / 免打扰 / 每日上限 | `schedule/guard.ts` `evaluateGuard()`；常量 `shared/src/constants.ts:406`（上限 5）、`:413` |
| 作业类型 | `jobTypeSchema` 闭集 + `dedupeKey` | `shared/src/domain/types.ts:2471` |
| 启动 / 关闭钩子 | core `close()` | `start.ts:1134` |
| 桌面与服务端共用启动 | 都走 `createCoreServices` | `apps/server/src/server.ts:139` |

结论：管道齐全，缺的是 **`app_start` 这类「非时间源」的语义**（每次启动只触发一次、重启风暴抑制、错过是否补触发）。

## 2. 决策（需要拍板的点）

| # | 决策 | 理由 |
|---|---|---|
| D1 | **独立 `triggers` 表**，不塞进 `schedules` | `schedules.kind` 的 CHECK 只有 `once` / `cron`（`0011_p10_schedules.sql`），语义是「时间点 + `next_fire_at`」；把 `app_start` 塞进去会把定时器、`earliestActive()`、cron 推进全部搅乱 |
| D2 | **「一次性延时」不做成触发器**，继续用 `schedule(kind='once')` | 延时就是绝对时间，Bot 自己算 ISO 即可，已有实现（`schedule/service.ts:274` `createOnce`）。再写一套相对延时等于两份定时器。→ 与派单里「MVP 含一次性延时」不同，这条按「不重复实现」取舍；若日后确实要「从某事件起算 N 分钟」，作为 P2 的 `delay` 源（依赖事件源） |
| D3 | 触发 → 唤醒统一走 **jobs（`trigger_fire`）** | 与 `schedule_fire` 同构：入队即持久、崩溃可恢复、`dedupeKey` 天然幂等（`jobs-runner.ts:346` 模式） |
| D4 | 新增 trigger reason **`'trigger'`**，不进 `USER_FACING_REASONS` | 和 `scheduled` 同档（优先级 1，`orchestrator.ts:3331`），不抢用户消息的 slot |
| D5 | 护栏：**复用主动开关 + 免打扰，但每日上限独立计数**（`TRIGGER_MAX_PER_DAY` 默认 5） | 触发器是 Bot 自己的巡检；挤掉用户提醒的配额（`MAX_PROACTIVE_PER_DAY = 5`）本末倒置。实现照 `sentProactiveCount`（`schedule/service.ts:1217`）按 `trigger_reason='trigger'` 另算 |
| D6 | `app_start` 语义：**每次进程启动评估一次，同一触发器每次启动最多一次** | 需求原文就是「重启后立刻检查」。同一启动内的重复求值由「评估只跑一次」+ 作业 `dedupeKey` 双保险 |
| D7 | **重启风暴抑制** | 开发期重启很频繁、崩溃会循环重启；没有抑制就是刷屏。规则见 §3.1 |
| D8 | `app_start` 只在**交互式宿主**评估（desktop），headless `apps/server` 默认不评估 | 服务端重启多由部署触发，会无故打扰成员；后续如需要，由团队管理员显式开关（开放问题 ①） |
| D9 | 页面条件**不做成触发器** | `watch` 已经覆盖（轮询 + 边沿 + 提醒上限），两套轮询没有意义。P3 的 `condition` 只针对**内置信号**（任务终态、连接失效、设置变更），不是网页 |
| D10 | `webhook` 最后做且默认关闭 | 外网入口 + 鉴权 + 速率限制是独立工程量；先验证前三种源有真实使用 |

## 3. 触发源类型与语义

### 3.1 `app_start`（MVP）

- **判定**：进程启动、core 服务装配完成、`jobsRunner.start()` 之后评估一次（时机见 §5.2）。
- **去重 / 幂等**：`dedupeKey = trigger_fire:{triggerId}:boot:{bootId}`；`#fire` 里再校一次 `last_fired_at >= boot.startedAt` 就跳过（崩溃重放安全）。
- **错过补触发**：无此概念——重启本身就是事件。应用关着期间没有任何 `app_start`。
- **冷却**：**已删除**（2026-12-01 二次拍板，main 0087 迁移删列）。原来「防同一分钟两次重启」的停放分支先被删（同一个触发器每次启动最多触发一次，冷却对 `app_start` 本无约束力），`cooldown_sec` 退化成纯展示字段；既然不约束执行就不该出现在契约、`trigger_create` 参数与面板里，已从这些地方一并拿掉。`next_eligible_at` 保留，只由失败退避写入。
- **重启风暴抑制**（D7）：`host_boots` 记每次启动；**10 分钟内 ≥3 次启动**判定为崩溃循环，本轮 `app_start` 全部抑制，并且要**稳定运行满 10 分钟**才恢复评估（不是下次启动就恢复）。抑制本身写日志 + 一条轻量提示（不落对话），避免静默失效。
- **`once`**：`once=1` 的触发器首次触发后置 `done`。「重启后自检一次」就是这种用法。

### 3.2 `event`（P2）

- **判定**：`source_json = { event: 'task_settled' | 'connection_expired' | 'setting_changed' | ..., filter: {...} }`，由事件产生方调用 `TriggerService.onEvent(event, payload)` 求值。
- **去重**：`dedupeKey` 由事件方给（如 `task_settled:{runId}`、`connection_expired:{connectionId}`），重复投递不会二次唤醒。
- **错过补触发**：默认**不补**（关闭期间发生的事件已失去意义）；对「结果必须送达」的事件（`task_settled`）在 `source_json.catchUp=true` 时，启动时按 `since` 回扫一次——回扫的数据源必须是持久表（runs / jobs），不能靠内存事件。
- **冷却**：默认 300s，同类事件密集时合并（cooldown 内只保留第一次）。
- **环风险**：`message_received` 这类源**不做**（Bot 回复会再触发，形成互相唤醒的环）。若将来要做，必须带 hop 计数和「同一对话同一条消息只触发一次」的强约束。

### 3.3 `condition`（P3）

- **判定**：`source_json = { signal: 'task_failed' | 'connection_invalid' | 'setting_missing' | ..., predicate: {...} }`，由 `TriggerService` 的单定时器（照 `ScheduleService.#reload` / `#arm` 的写法，`schedule/service.ts:226-272`）周期性求值。
- **边沿**：复用 `isEdge()` 的语义（上次不满足、这次满足才触发），状态存 `last_matched` 列（与 `watches.last_matched` 对齐，避免状态藏在 JSON 里）。
- **错过补触发**：不补（条件当前仍满足就在下一次求值时触发，天然自愈）。
- **冷却**：默认 3600s，评估间隔最小 5 分钟（与 `WATCH_MIN_INTERVAL_SEC = 300` 一致，`constants.ts:535`）。

### 3.4 `webhook`（P4，可选）

- **判定**：本地 HTTP 入口（`POST /trigger/:id`，token 头鉴权，token 只存 hash）。
- **去重**：调用方给 `Idempotency-Key`，缺省用 body hash + 时间窗。
- **错过补触发**：不补。
- **冷却**：默认 60s；入口限速（如 10 次/分钟），超限丢弃并记日志。
- **默认关闭**，需在设置目录里显式开启（属于入站通道，按现有连接应用的安全口径处理）。

## 4. 数据模型（迁移 `0085_bot_triggers.sql`，当前最新为 `0084_ai_reporting.sql`）

```sql
CREATE TABLE triggers (
  id                 TEXT PRIMARY KEY,              -- trg_...
  bot_id             TEXT NOT NULL,
  conversation_id    TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  kind               TEXT NOT NULL CHECK (kind IN ('app_start','event','condition','webhook')),
  source_json        TEXT NOT NULL,                 -- 判定参数（app_start 为 {}）
  title              TEXT NOT NULL DEFAULT '',      -- 给用户看的短名
  note               TEXT NOT NULL,                 -- 触发时给 Bot 的指令（同 schedule.note）
  once               INTEGER NOT NULL DEFAULT 0,    -- 1 = 首次触发后 done
  expires_at         INTEGER,                       -- 过期后不再触发
  status             TEXT NOT NULL CHECK (status IN ('active','paused','done','cancelled')),
  fire_count         INTEGER NOT NULL DEFAULT 0,
  last_fired_at      INTEGER,
  next_eligible_at   INTEGER,                       -- 失败退避到期时刻（0087 起只由退避写）
  last_matched       INTEGER,                       -- condition 源的边沿基线
  failures           INTEGER NOT NULL DEFAULT 0,
  last_error         TEXT,
  owner_principal_id TEXT,                          -- 62.11 C13 口径（NULL = 单用户现状）
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
CREATE INDEX triggers_active ON triggers(status, kind);
CREATE INDEX triggers_bot    ON triggers(bot_id, conversation_id, status);
CREATE INDEX triggers_owner  ON triggers(owner_principal_id);

-- 启动记录（D7 风暴抑制；audit_log 是工具副作用审计，语义不同，不复用）
CREATE TABLE host_boots (
  id          TEXT PRIMARY KEY,
  started_at  INTEGER NOT NULL,
  version     TEXT,
  clean_exit  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX host_boots_started ON host_boots(started_at);
```

状态机：`active` ⇄ `paused`（连续失败 / 频率超限 / 用户暂停）；`active → done`（`once` 触发后，或 `expires_at` 过期）；`active|paused → cancelled`（用户取消 / 目标失效）。删除级联照 `SchedulesStore.deleteForConversation` / `deleteForBot`（`schedule/store.ts` 末尾两个方法）。

## 5. 宿主实现落点

### 5.1 新文件

- `packages/core/src/trigger/store.ts`：`TriggersStore`（照 `SchedulesStore`：`insert` / `get` / `listActive*` / `update` / `deleteFor*`；没有 `due()`——触发器不靠时间轮询，只有启动评估与事件回调）。
- `packages/core/src/trigger/service.ts`：`TriggerService`
  - `start()` / `stop()`
  - `evaluateAppStart(bootId)`：启动时求值全部 `kind='app_start' and status='active'` 的行
  - `onEvent(event, payload)`：P2
  - `runFireJob(job)`：jobs-runner 的 `trigger_fire` 分支（照 `schedule/service.ts:1039` `runFireJob`）
  - `#fire(row, dedupeKey)`：护栏 → `orchestrator.deliverTriggerToBot(...)`
  - `contextSection(botId, conversationId)`：`<triggers>` 段（照 `schedule/service.ts:718`）
- `packages/core/src/tools/trigger-tools.ts`：`trigger_create` / `trigger_list` / `trigger_cancel`（照 `tools/watch-tools.ts`）

### 5.2 启动评估时机

在 `start.ts` 里 `schedules.catchUpMissed()`（`:3989`）之后、`schedules.start()`（`:3996`）同一段：

```
jobsRunner.start();                   // :3970 —— 作业执行器已武装
...
schedules.catchUpMissed();            // :3989
triggers.evaluateAppStart(bootId);    // ← 新增，与 catch-up 并列
schedules.start();                    // :3996
watches.start();                      // :4001
```

理由：更早（装配期）Bot / 对话服务还没恢复完，`#assertFireable` 式的目标校验会误判；更晚（如 `appSkills.start()` 之后）会拖慢启动。评估只**入队作业**，不阻塞启动；真正的唤醒由 jobs-runner 异步执行。评估本身整体 try/catch + warn，照 `catchUpMissed` 的写法，失败不影响启动。

`power.resume`（`start.ts:4798`）**不**评估 `app_start`（那是同一次启动），但要 `triggers.onResume()` 唤醒 P2/P3 的补触发扫描。

关闭时：`close()`（`start.ts:1134`）回写 `host_boots.clean_exit = 1`，并 `triggers.stop()`（取消定时器）。

### 5.3 投递

新增 `orchestrator.deliverTriggerToBot(input)`，实现与 `deliverScheduleToBot`（`orchestrator.ts:2390`）同构：

- 内部系统消息（`internal: true`，不进用户可见对话，同定时任务口径）
- `mailbox.deliver({ reason: 'trigger', extraAttributes: { trigger_id, trigger_kind } })`
- 归属主体随批次走（`principalId`，同 62.11 C13 写法）

不复用 `deliverEventToBot`：那条路径的 `event` 会进 `<trigger reason="event" event="...">`，与「事件型触发源」这个术语撞车，且它的免打扰停放是给外部事件用的。触发器走自己的一条（约 15 行），语义更清楚。

### 5.4 崩溃恢复与幂等

- 入队即持久（`jobs.enqueue`），崩溃后按 `dedupeKey` 恢复；`#fire` 前重读行，`status !== 'active'` 或 `last_fired_at >= boot.startedAt` 直接返回。
- 作业抛错：`failures += 1`、`last_error`、指数退避（照 `watch/conditions.ts` `failureBackoffMs`：5/5/8/16/32/60 分钟），连续 5 次 `paused` + 一条轻量提示（`#noticePaused` 模式，`watch/service.ts:776`）。

### 5.5 频率与免打扰

- `evaluateGuard({ behavior, now, timeZone, sentToday: triggerCountToday(botId, owner), isEvent: true })`——`isEvent: true` 表示不吃主动消息的每日上限（D5 用独立计数）；**只采信「主动开关关闭」这一种 defer**（用户显式关掉主动消息 = 不要 Bot 自己开口）。
- **免打扰不阻止触发**（2026-12-01 修正）：静音时段内的 `app_start` 触发照常唤醒、Bot 正常回复，不落 `:park:` 停放作业、不等窗口结束，用户回来自行读未读。放弃原「像 `event_delivery` 那样停放到免打扰结束」的方案——那是给外部事件用的，Bot 自己的闹钟不该被静音时段推迟。
- 全局限速：同一 Bot 每小时最多 `TRIGGER_MAX_PER_HOUR`（默认 6）次，超限丢弃并记日志。

## 6. Bot 工具面

| 工具 | 参数 | 说明 |
|---|---|---|
| `trigger_create` | `kind`（`app_start` / `event`；P3 起 `condition`）、`title`、`note`、`once?`、`expires_at?`、`event?`（`cooldown_minutes` 已于 2026-12-01 删除） | 只建到当前对话；返回 id + 人话说明 + 护栏提示（主动消息已关） |
| `trigger_list` | — | 列出当前对话的触发器（进行中与已暂停） |
| `trigger_cancel` | `trigger_id` | 只能取消自己的 |

工具描述必须写清**什么时候用**：「应用重启后要做一次的事」用 `trigger_create(kind='app_start', once=true)`；「到某个时间点」用 `schedule`；「盯着网页」用 `watch_create`。三句都进描述，否则模型会拿 `schedule` 去凑。

触发时的注入文案（`<trigger reason="trigger" trigger_kind="app_start">`）：

> 触发原因 trigger 时，是你自己设的触发器到了条件：应用刚重启 / 你关注的事件发生了。触发消息里有触发器的标题与你要做的事（不是用户的话）。按 note 执行，用结果说话；不需要复述「我被触发了」。如果这件事已经不再需要（比如改动早已验证过），把对应触发器取消掉，别让它下次重启再跑。

这段写进 `agent/context/system-prompt.ts` 的 `HOST_POLICY_LINES`（与 `:607` 的 watch 条款并列）。

## 7. 设置目录登记（AGENTS.md「设置只走设置目录」）

1. `packages/shared/src/settings-catalog/items.ts` 新增条目（放在 `schedules.schedule` / `schedules.watch` 旁边，`:807` / `:820`）：

```ts
item({
  id: 'triggers.trigger',
  group: 'schedules',            // 复用现有分组，不新增 group 定义
  title: '条件触发器',
  summary: '应用重启或指定事件发生时让 Bot 主动做一件事',
  enables: ['重启后自检', '事件驱动巡检'],
  keywords: ['触发器', '重启', '触发', 'trigger', '启动'],
  scope: 'bot',
  write: viaTool('trigger_create', 'confirm'),
  card: null,
  deepLink: { surface: 'bot-panel', section: 'schedules' },
  store: { kind: 'none' },
}),
```

2. **适配器必须补**，否则 `settings-adapters-coverage.test.ts` 红：在 `packages/core/src/settings/contributions/legacy.ts:51` 旁边加 `'triggers.trigger': triggerCountAdapter`，实现放 `settings/adapters.ts`（照 `scheduleCountAdapter` / `watchCountAdapter`，返回有效触发器条数）。
3. 不需要新卡片（`card: null`），也不需要设置页新锚点（复用右栏 `schedules` 段）。

## 8. UI 与用户可见性

- **回执卡**：只创建时落一张（`TRIGGER_CARD_TYPE='trigger'` + `triggerEvent='created'`，照监看卡同款）；停用 / 恢复 / 删除 / 触发都不再回写卡片，靠 `triggers.changed` 事件 + `triggers.get` 刷新。**触发本身不落卡**（2026-12-01 拍板）：Bot 有结果就正常回复。
- **触发记录**：触发本身在对话里留内部消息（`internal: true`，用户看不到），结果由 Bot 正常回复呈现——与定时任务一致，避免「幽灵消息」。
- **右栏**：并入现有「定时与监看」面板（`features/watches/WatchesPanel.svelte` 同款列表 + `watch-view.ts` 的视图模型），一行一个触发器，可暂停 / 恢复 / 删除。
- **RPC**：`triggers.list` / `triggers.get` / `triggers.pause` / `triggers.resume` / `triggers.cancel`（`shared/src/rpc/methods.ts:3459` 附近，照 `schedules.*` / `watches.*`），事件 `triggers.changed { conversationId }`（照 `schedules.changed`，`rpc/events.ts:501`）。

## 9. 分期落地

| 期 | 范围 | 改动面 | 量级 | 风险 |
|---|---|---|---|---|
| **MVP** | `app_start` + `trigger_create/list/cancel` + 回执卡 + 启动评估 + 风暴抑制 + 独立每日上限 | 迁移 1、shared 类型/常量/目录 3、core 新文件 3 + orchestrator / start / jobs-runner / mailbox 各一处、tools 注册、renderer 卡与面板、测试 | 约 15–20 个文件，1.5–2 天 | 中：启动路径改动必须保证「评估失败不影响启动」（try/catch + warn） |
| **P2** | `event` 源（`task_settled` / `connection_expired` / `setting_changed`）+ `catchUp` 白名单 + `delay` 源 | 各事件产生方挂 `onEvent`：runs 结算、连接状态、设置写入 | 8–12 个文件，2–3 天 | 中高：事件源容易写出环（互相唤醒），必须逐源评审 |
| **P3** | `condition` 源（内置信号边沿）+ 单定时器 + `last_matched` | 迁移 1 列、服务 1 段、设置目录 1 条 | 5–8 个文件，1–2 天 | 低 |
| **P4** | `webhook`（本地入口 + token + 限速，默认关闭） | core 网关 + 设置条目 + 安全评审 | 5–8 个文件，2 天 | 高：入站入口，需与「连接应用」的安全口径对齐 |

## 10. 明确不做 / 开放问题

**不做**：

- 页面条件触发器（`watch` 已覆盖，D9）。
- `message_received` 类触发源（唤醒环风险，§3.2）。
- cron 触发器（`schedule` 已覆盖）。
- 跨对话触发器（只能建到当前对话，同 `schedule` / `watch` 口径）。

**开放问题**：

1. ~~**headless `apps/server` 是否评估 `app_start`**~~：**已拍板（2026-12-01）**——headless 只是无 GUI 模式，不是服务端语义，`app_start` 一视同仁评估（D8 作废）。
2. ~~**触发器算不算「个人资产」**~~：**已拍板（2026-12-01）**——算。移交适配器与删除清理已落地。
3. **相对延时**（「从事件起算 N 分钟后」）：P2 再定，依赖事件源先落地（本轮不做）。
4. **与提示词任务的衔接**：本次并行的提示词任务写「主动管理个人资产」时，应补一句「需要重启后验证的事，用 `trigger_create` 建一个一次性 `app_start` 触发器，而不是让用户来提醒你」。属于提示词任务的收尾项，不在本方案里改（本轮不做）。
5. ~~**冷却字段是否彻底删掉**~~：**已拍板并落地（2026-12-01）**——删掉。契约（`Trigger.cooldownSec`）、工具参数（`cooldown_minutes`）、服务层归一化、渲染端「冷却 N 秒」文案与 i18n、`triggers.cooldown_sec` 列（main 0087）全部移除；`next_eligible_at` 保留并收敛为「失败退避到期时刻」。

## 附：调研中发现的相关事实（实现时避坑）

- `schedule/service.ts:207` 的 `start()` 只 arm 定时器，不求值；求值靠 `#onDue()`，由定时器 / 启动 / `power.resume` 三处触发。触发器照这个结构，但没有「到期」概念，只有「评估」。
- `watches` 的 worker 有 `host_unavailable` 专门分支（`watch/service.ts:266` 的 `#runPass` 返回值），启动早期浏览器端口未绑定时不记失败。触发器若将来接浏览器，也要有同款「宿主未就绪」语义。
- `jobTypeSchema`（`types.ts:2471`）是闭集，新增 `trigger_fire` 必须同时更新 `jobs-runner.ts` 的消费分支与 `:494` 附近的「响应触发」列表，否则作业会被当成后台 loop 排队。
- `schedules` 没有 `paused` 状态，`triggers` 引入 `paused` 后，面板视图模型不能直接复用 `schedule-view`，要按 `watch-view.ts` 写。
- 迁移号：当前最新 `0084_ai_reporting.sql`，本方案占 `0085`（写迁移前再确认没被别的分支占用）。
