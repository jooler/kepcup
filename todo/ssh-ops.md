# SSH 运维实施计划（D152）

> 设计：[docs/design/65-ssh-ops.md](../docs/design/65-ssh-ops.md)（已定稿，实施以它为准）
> 状态：**已完成（2026-12-08）：P0 + P1 桌面版落地；P2 未做** · 范围：P0 + P1；P2 不在本次
> 分支：从当前基线新建 `feat/ssh-ops`；阶段提交，不 push
> 执行方式：编码主代理只调度、不写代码；每阶段「编码子代理 → 独立审查 → 修正 → 阶段提交」循环

## 0. 当前代码现状

### 0.1 已存在、可直接复用的模式

| 领域 | 现成模式 | 位置 |
|---|---|---|
| 插件实例 | mail / mcp / im / capability-model 的 kind 适配器、materializer、实例表单、摘要 counts | `packages/core/src/plugins/kinds.ts`、`instances.ts`、`materializers/`、`projectors/` |
| 邮件按 Bot 绑定 | `mail_accounts.instance_id` + `mail_account_bots`；实例删除软删账号、解绑、删 secret、停会话 | `packages/core/src/mail/service.ts`、`packages/core/schema/model.ts` |
| 远程操作审批 | `git_remote` 的审批卡、standing grant、审计、`NEVER_AUTO_DECIDED`、`readOnlyRefusal` | `packages/core/src/gateway/index.ts`、`permissions/git-remote-grants.ts`、`tools/index.ts` |
| 撤销即中断 | `PermissionRevocations` + `dispatch/tasks.ts` 中断原因 | `packages/core/src/permissions/revocations.ts` |
| 状态事件 | `mcp.server_status` payload / 事件注册 / UI 订阅 | `packages/shared/src/rpc/events.ts`、`packages/core/src/mcp/service.ts` |
| 系统提示上下文段 | `<mail_accounts>` 的装配 / 渲染 | `packages/core/src/agent/context/system-prompt.ts`、`dispatch/orchestrator.ts` |
| 插件实例 UI | 扩展中心按 kind 的实例管理组件 | `apps/desktop/src/renderer/src/lib/features/extension-center/ExtensionMail.svelte`、`ExtensionMcpInstances.svelte`、`ExtensionCapabilityModels.svelte` |
| 审批卡 | `ApprovalCard.svelte` 的 kind 分支 / duration / payload hash | `apps/desktop/src/renderer/src/lib/features/approvals/ApprovalCard.svelte` |
| Bot 插件设置 | `BotPluginsSection.svelte` 的插件卡 / 实例勾选 | `apps/desktop/src/renderer/src/lib/features/bot-panel/BotPluginsSection.svelte` |
| schema 流程 | `CORE_SCHEMA`、不可变 spec、generate / parity / frozen | `packages/core/schema/model.ts`、`migrations-src/`、`packages/schema/scripts/` |

### 0.2 现状缺口（本计划要补的）

1. **没有任何 SSH 实现**：`ssh2` 不在依赖；没有 `ssh_hosts` / `ssh_host_jumps` / `ssh_host_bots` / `ssh_known_hosts` / `ssh_host_grants`；没有 broker / host key / grants / 工具 / RPC / UI。
2. **围栏不存在，且现有通道可绕过审批**：
   - 无人值守 → `permissionMode.effective` 返回 `mode:'bypass'`（`packages/core/src/permissions/mode.ts`）。
   - `bypass` 下 `tierAutoDecides` 对所有 kind 返回 true（`packages/core/src/permissions/tiers.ts`），`NEVER_AUTO_DECIDED` 不含 `unsandboxed` / `access`（`packages/core/src/permissions/approvals.ts`）。
   - `NETWORK_PROGRAMS` 命中 `ssh/scp/sftp/rsync` 只是让命令无法被沙箱静态检查，随后走 `unsandboxed` 审批（`packages/core/src/permissions/confined-command.ts`）；无人值守下自动批准。
   - `~/.ssh` 在网关是「敏感位置需授权」（`packages/core/src/gateway/index.ts`），`access` 卡无人值守下自动批准；`read` 工具走 `checkPath`（`packages/core/src/tools/coding-tools.ts`）。
   - 因此 `ssh_exec` 的 `NEVER_AUTO` 本身不足以阻止 Bot 用 `bash ssh` 或读 key。Phase 3 必须先落围栏，再做端到端验收。
3. **插件实例 kind 是固定联合**：`PLUGIN_INSTANCE_KINDS`、`ProjectedKind`、`CAPABILITY_KINDS`、`ConsentItems`、`CapabilityConsentKey`、`PluginSummary.instanceCounts`、`instances.countsOf`、`plugin_instances` CHECK、扩展中心筛选/组件都要动；只加枚举会抛 `capability kind not registered`。
4. **审批 kind 是 DB CHECK**：`approvals.kind` 在 `packages/core/schema/model.ts` 有 CHECK；新增 `ssh_exec` / `ssh_sftp` 必须重建表。`plugin_instances.kind` 同样要重建。
5. **schema spec 目录目前为空**：`migrations-src/core/main/` 只有 `.gitkeep`；本次会写第一个真实 spec（0091），需要自己保证版本、frozen、generate / parity 全绿。
6. **没有命令级 grant 现成实现**：`git_remote_grants` 的键是 `(bot, operation, remote)`，且只对 push/pull/fetch 且无选项参数生效；不能用它直接做 SSH 的 `verb=exec`。
7. **审批去重默认开启**：`approvals.request` 会按 effect ledger 对「已完成 / 已拒绝」去重；`ssh_exec` 必须像 `egress` 一样跳过，否则重复命令会被直接回答而不执行。
8. **部署门禁不存在**：core 也装配在 `apps/server` / `apps/team-server`；`apps/server` 支持 `--keystore file`（0600 明文主密钥）。P0 必须在装配层禁用 headless / team 的 SSH 服务。

### 0.3 关键事实（写代码前必须记住）

- `SecretsService` 是唯一密钥落点；实例 secret 名是 `plugin:{pluginSecretScope(pluginId)}:instance:{instanceId}:{fieldKey}`；`pluginSecretScope('io.kepcup/ssh-ops')` = `plugin:io_dkepcup_sssh-ops`（不是笔误）。
- 审批 `request` 是阻塞的，TTL `APPROVAL_TTL_MS = 30 分钟`；`SURVIVES_RUN` 只对非阻塞卡有意义。SSH 用阻塞 + TTL，文档已固定。
- `SecretsService.redact` 只认识本地已知 secret；远端输出里的远端密钥不在覆盖范围，文档已把该限制写死。
- Bot 是软删（`bots.markDeleted` 清空 profile、`status='deleted'`）；`bot_id` 外键不会触发，绑定 / grant / 会话必须在服务层清理。
- `mail_accounts` 的实例删除是「软删 + 解绑 + 删 secret + 停会话」，不是硬级联；SSH 按同一模式。
- `PluginField` 目前没有 `options` / `maxLength` / `multiline`；SSH 表单需要它们，Phase 0 先加。
- `plugin_items` 不需要加 `ssh-host`：主机是实例，不进插件条目账本；NoopProjector 只满足注册表接口。

## 1. 执行协议（编码主代理必须遵守）

### 1.1 角色

- **主代理**：只做调度、读 diff、跑测试、跑 git、更新本文件的进度 / 决策记录。**不写业务代码**。
- **编码子代理**：每个阶段按任务拆分，使用 `general-purpose`（或等价可写子代理）。给足设计 §、文件边界、验收命令、禁止事项。
- **审查子代理**：必须是独立上下文，不能是刚写代码的那个子代理。优先用只读 `Explore` 做审查；发现需要修的，交回一个新的 fixer 子代理（或原编码子代理在独立审查意见下修，但不得由审查者自己写代码后自审）。
- **复审**：fixer 修完后，同一审查子代理（保留上下文）复审；直到没有 P0/P1 发现。

### 1.2 每阶段循环

1. 主代理把阶段目标、设计 §、文件所有权、验收命令写给编码子代理。
2. 编码子代理实现；主代理只读 diff、跑定向测试，不代写。
3. 独立审查子代理按「设计符合性 / 安全不变量 / 测试缺口 / 迁移风险」审查；输出 `file:line` + 严重级 + 修复建议。
4. fixer 修全部 P0/P1；审查子代理复审。
5. 主代理跑阶段验收命令；全绿后阶段提交（commit message 带阶段号与本阶段决策）。
6. 更新本文件「进度与决策」；进入下一阶段。

### 1.3 并行

- 可以并行拉多个编码子代理，但**只在文件所有权完全不相交时**；同一文件 / 同一 RPC 注册表 / 同一迁移目录不要并行写。
- 审查与下一阶段编码可以并行：审查当前阶段时，下一阶段的只读调研 / 设计细化可以先跑；但下一阶段写代码必须等当前阶段提交。
- 建议的并行点：Phase 0A（shared）与 0B（schema）；Phase 3A（permissions/grants/fence）与 3B（tools/prompt）；Phase 5C（import/streaming）与 5B（SFTP）在文件不冲突时。

### 1.4 决策

- 遇到实现期决策，按**长期收益最大化**选择：fail closed、最小权限、命令级而非主机级、显式而非隐式、可撤销、可审计、不引入隐藏旁路。
- 决策写进阶段 commit message + 本文件「进度与决策」；只有**设计本身变化**才改 `docs/design/65-ssh-ops.md`，且只写新方案，不写历史。
- 不为了赶进度放宽安全不变量；不能确定时选更保守的一侧，并在提交信息说明。

### 1.5 提交与测试

- 每个阶段一个（或按子阶段多个）commit；不 push。
- 迭代只跑定向测试：`node scripts/run-tests.mjs run <文件或目录>` 或 `pnpm --filter @kepcup/<包> test`；类型检查用 `pnpm --filter @kepcup/<包> typecheck`。
- 全量 `pnpm test` 只在 Phase 6 最终验收跑一次（以及跨包公共部分改动后的阶段收口，按 AGENTS）。
- 不手改带 `@generated` 的迁移 SQL；不改历史迁移 / frozen 哈希；`--update` 只在用户明确要求冻结新文件时用。

## 2. 阶段

### Phase 0：shared 契约 + schema / 迁移

**目标**：所有跨包类型、枚举、RPC / 事件、常量、DB 模型与 0091 迁移就位；不实现行为。

**0A shared 契约（可并行）**

- `packages/shared/src/domain/plugin-manifest.ts`
  - `PLUGIN_INSTANCE_KINDS` 增 `'ssh-host'`。
  - `PluginField` 增 `options?: string[]`（≤32 项、每项 ≤100）、`maxLength?: number`（string，1–65536）、`multiline?: boolean`；`pluginFieldSummaryOf` 透传。
- `packages/shared/src/domain/plugins.ts`
  - `PluginSummary.instanceCounts` 增 `ssh: number`。
- `packages/shared/src/domain/types.ts`
  - `approvalKindSchema` 增 `ssh_exec` / `ssh_sftp`。
  - 新增 `sshExecApprovalPayloadSchema`（按设计 §9.1）；SFTP payload 可先占位或 P1 再加。
- `packages/shared/src/rpc/methods.ts`
  - `ssh.hosts.list` / `test` / `trustKey` / `replaceKey` / `listKeys` / `setJumps`；`ssh.botHosts.list` / `set`；`ssh.grants.list` / `revoke`。
- `packages/shared/src/rpc/events.ts`
  - `ssh.host_status` payload（botId / hostId / status / detail? / at）。
- `packages/shared/src/constants.ts`
  - `SSH_CONNECT_TIMEOUT_MS`、`SSH_KEEPALIVE_INTERVAL_MS`、`SSH_KEEPALIVE_COUNT_MAX`、`SSH_IDLE_TIMEOUT_MS`、`SSH_EXEC_DEFAULT_TIMEOUT_MS`、`SSH_EXEC_MAX_TIMEOUT_MS`、`SSH_OUTPUT_MAX_BYTES`、`SSH_COMMAND_MAX_CHARS`、`SSH_GRANT_TTL_MS`、`SSH_MAX_JUMP_DEPTH`、`SSH_MAX_SESSIONS`。
- `packages/shared/src/ids.ts`
  - `ssh_` / `sshg_` 前缀。
- 测试：manifest 枚举 / field 扩展 / summary；approval schema；RPC / event schema。

**0B schema / 迁移（可并行）**

- `packages/core/schema/model.ts`
  - `ssh_hosts`、`ssh_host_jumps`、`ssh_host_bots`、`ssh_known_hosts`、`ssh_host_grants`（列 / 类型 / PK / FK / CHECK / 索引按设计 §4）。
  - `approvals.kind` CHECK 加 `ssh_exec` / `ssh_sftp`。
  - `plugin_instances.kind` CHECK 加 `ssh-host`。
  - `plugin_items` 不动。
- `migrations-src/core/main/0091_ssh_ops.ts`
  - `versions: { sqlite: 91, postgres: <私有 adapter 当前最大 + 1> }`；PG 版本在私有 clone 可用时确认。
  - `requiresForeignKeysOff: true`。
  - `createTable` 内联 5 张表；`rebuildTable` 内联 `approvals` / `plugin_instances` 完整新旧定义；不引用 `model.ts` 变量。operations 顺序先 rebuild 两张旧表，再 create 五张新表（`ssh_hosts` 引用 `plugin_instances`）。
- `pnpm schema:generate` → `packages/core/migrations/main/0091_ssh_ops.sql`；`schema:generate:check`。
- `pnpm schema:parity`（SQLite；私有 PG 用 `--require-pg`）。
- 测试：旧 `approvals` / `plugin_instances` 行在重建后保留；新 kind 可写；索引 / FK 生效。

**审查重点**

- 枚举 / 固定联合是否完整；`plugin_items` 是否真的不需要。
- CHECK 重建是否保留旧行、索引、FK；没有手改生成物 / 历史迁移。
- `PluginField` 扩展是否向后兼容；`maxLength` 默认 10k 是否影响现有字段。
- RPC / event 命名与现有风格一致；没有把密钥放进 payload。

**验收**

```bash
pnpm --filter @kepcup/shared build
node scripts/run-tests.mjs run packages/shared/test/unit/plugin-manifest.test.ts
pnpm schema:typecheck
pnpm schema:generate:check
pnpm schema:parity
```

**提交**：`feat(ssh): D152 契约与 schema（0091）`

---

### Phase 1：`ssh-host` instance kind + 主机领域 + materializer + 主机管理 UI

**目标**：安装官方插件后，用户能在扩展中心添加 / 编辑 / 删除主机，密钥进 secrets，主机行正确落地；不联网。

**1A core（先做）**

- `packages/core/src/plugins/kinds.ts`
  - `sshHostKind`：`kind:'ssh-host'`、`contributionSchema: z.never()`、`consentKey:'sshHosts'`、`hasInstances:true`、`instanceFields: sshHostInstanceFields`、`hasContribution:() => false`、`consentItems:() => []`、`createProjector:() => new NoopProjector('ssh-host')`；追加 `CAPABILITY_KINDS`。
  - `sshHostInstanceFields()` 按设计 §5.3。
- `packages/core/src/plugins/projectors/index.ts`
  - `ProjectedKind` 加 `'ssh-host'`；`emptyOwned` 加键；`NoopProjector`。
- `packages/core/src/plugins/permissions.ts`
  - `ConsentItems.sshHosts: []`；`permissionTokens` 不产生 SSH token。
- `packages/core/src/plugins/instances.ts`
  - `countsOf` 返回 `{ mail, mcp, im, ssh }`；`checkScalar` 支持 `maxLength` / `options`；注册 `ssh` materializer。
- `packages/core/src/plugins/materializers/ssh.ts`（新）
  - create：条件必填、字段规范化、插入 `ssh_hosts`（`verified_at NULL`）、返回 title。
  - update：`host` / `port` 变化 → 删 known_hosts / 清 verified_at；`username` / `auth_method` 变化 → 保留 known_hosts / 清 verified_at；两种都撤 grants、断会话；敏感字段变化 → 断会话。
  - remove：软删 host、解绑、撤 grants、删 known_hosts、断会话；secrets 由 instances 服务清。
- `packages/core/src/domain/ssh-hosts.ts`（新）
  - host store / service：live 过滤、list、get、create、update、softDelete、实例反查；P1 预留 jumps API。
- `packages/core/src/start.ts` / registry 装配 materializer。
- 测试：插件 manifest + instance create/update/delete、条件必填、secret 命名、插件卸载清理、counts。

**1B desktop（1A 后做）**

- `ExtensionSshHosts.svelte`（新）：主机列表 + 表单（label / host / port / username / auth_method select / private_key textarea / passphrase / password / default_shell / tags / notes）。
- `ExtensionInstalled.svelte` / `tabs.ts`：SSH 筛选、count、管理入口。
- `PluginFieldForm.svelte`：`options` → select，`multiline` → textarea；敏感多行「已设置」占位。
- i18n zh / en。
- 测试：表单必填 / 条件切换 / 敏感不回显 / 删除确认。

**审查重点**

- 固定联合 / 投影顺序 / counts / consent 是否全补齐；没有 `capability kind not registered`。
- 条件必填与 auth method 切换；secret 只进 `SecretsService`。
- 插件卸载 / 实例删除不硬删历史；`plugin_instances.config_json` 不复制连接字段。
- 主机身份变更的清理是否完整（known_hosts / verified_at / grants / 会话）。

**验收**

```bash
pnpm --filter @kepcup/shared build
node scripts/run-tests.mjs run packages/core/test/integration/plugins-instances.test.ts
node scripts/run-tests.mjs run packages/shared/test/unit/plugin-manifest.test.ts
pnpm --filter @kepcup/core typecheck
pnpm --filter @kepcup/desktop test
```

**提交**：`feat(ssh): ssh-host 实例与主机管理`

---

### Phase 2：broker + known hosts + 设置页信任流程

**目标**：测试连接、探测指纹、pin / 替换、真实执行（内部服务 / 测试层面），以及打包验证。

**2A broker / known hosts（先做）**

- 依赖：`ssh2`（pin 版本；`@types/ssh2` dev）；Electron 主进程打包 / asar 验证。
- `packages/core/src/ssh/broker.ts`（新）
  - `probe(hostId)`：握手收集 host key；无 pin 时在认证前终止，返回 `unverified`（RPC 结果带 `needs_host_key` 语义）。
  - `exec(botId, hostId, command, { timeoutMs, cwd })`：绑定 / live / verified / known_hosts 校验；认证（private_key + passphrase / password + keyboard-interactive）；channel；输出 / 超时 / 取消；keepalive；idle；session 复用；串行。
  - `disconnect(botId, hostId)` / `disconnectAll()`；状态事件。
  - 稳定错误码（设计 §7.4）。
- `packages/core/src/ssh/known-hosts.ts`（新）
  - list / verify / trust / replace / deleteForHost；`host_port_key` 规范化；多 key type；host 身份变更清理。
- `packages/core/src/ssh/store.ts` / `types.ts`：DB 访问与会话状态。
- RPC handlers：`ssh.hosts.test` / `trustKey` / `replaceKey` / `listKeys`；事件 `ssh.host_status`。
- 测试：用 `ssh2` Server / 本地临时 SSH server 覆盖未知 key / 匹配 / 不匹配 / auth fail / 超时 / 输出超限 / 取消 / 多 key；`SecretsService` 不被回显。
- 打包：Windows / macOS；`cpu-features` 可选依赖缺失时纯 JS 回退。

**2B 设置页 UI（2A 后做）**

- `ExtensionSshHosts.svelte`：测试连接、指纹卡（key type + SHA256）、信任 / 替换、已验证徽标、重新探测。
- i18n / 错误文案。
- 测试：未知指纹 / 不匹配 / 认证失败 / 替换流程。

**2C 打包验证（2A 后并行）**

- `pnpm build` 或对应桌面构建；确认 `ssh2` 在 Electron main 可用；Windows 构建验证。

**审查重点**

- host key 是否在认证前校验；未知 key 是否真的不发凭据。
- 多 key type / host 身份变更 / 跳板预留。
- 输出上限、超时、取消、远端进程提示；日志无 key / config。
- 打包是否把 `ssh2` 漏掉 / native 依赖失败。

**验收**

```bash
node scripts/run-tests.mjs run packages/core/test/unit/ssh-broker.test.ts
node scripts/run-tests.mjs run packages/core/test/unit/ssh-known-hosts.test.ts
pnpm --filter @kepcup/core typecheck
pnpm --filter @kepcup/desktop test
```

**提交**：`feat(ssh): broker 与 host key 信任`

---

### Phase 3：围栏 + 工具 + 审批 + 命令级 grant + Bot 绑定

**目标**：端到端可用：Bot 勾选主机 → `ssh_exec` 卡 / 命令级 grant → 执行；直连 SSH / `~/.ssh` 硬拒绝。

**3A permissions / grants / fence（先做，可与 3B 并行）**

- `packages/core/src/permissions/approvals.ts`
  - `NEVER_AUTO_DECIDED` 加 `ssh_exec` / `ssh_sftp`。
  - `ssh_exec` / `ssh_sftp` 跳过 effect-ledger 去重（与 `egress` 同分支）。
  - `describe` / `renderContextLine` / `summary` / payload 分支。
  - `decide` 校验 `duration ∈ payload.durations`、`payloadHash`、conversation / bot 作用域。
- `packages/core/src/ssh/grants.ts`（新）
  - `SshHostGrants`：create / find / noteUsed / revoke / revokeForHost / revokeForBot / list；`action_hash` 精确匹配；7 天过期；幂等。
- `packages/core/src/ssh/routine-gate.ts`（新）
  - root / sudo / doas / su / pkexec / 破坏性列表 / 4 KiB；每次执行复检。
- `packages/core/src/ssh/fence.ts`（新）
  - `isSshFenceActive(botId, conversationId)`（effective 插件集）。
  - 命令判定：`ssh` / `scp` / `sftp` / 远端 `rsync` / `~/.ssh` 文本。
- `packages/core/src/gateway/index.ts`
  - 围栏 Bot 的 `~/.ssh` 读 / 写 → `forbidden`（`SSH_FENCE`），不可授权。
  - 命令执行前调用 fence；`bypass` / 无人值守同样拦截。
- `packages/core/src/permissions/command-guard.ts` / `confined-command.ts`
  - 直连程序硬拒绝；不把 `NETWORK_PROGRAMS` 当拒绝。
- 测试：无人值守 / bypass / 普通档下的围栏；`~/.ssh` 文件工具；命令文本；审计。

**3B tools / prompt / read-only（可与 3A 并行）**

- `packages/core/src/tools/ssh-tools.ts`（新）
  - `ssh_hosts`（只读、turn 可用）；`ssh_exec`（task-only、`readOnlyRefusal`、参数 / 输出 / 错误码）。
  - P1 `ssh_sftp_*` 先留占位或后续阶段。
- `packages/core/src/ssh/exec-service.ts`（新）
  - 审批 / grant / 主机快照复检 / broker.exec / 审计；避免和 gateway 大文件冲突。
- `packages/core/src/tools/index.ts`
  - 注册条件：桌面 + effective 插件 + 至少一个 live 绑定；输出 redact / truncate。
- `packages/core/src/agent/context/system-prompt.ts`
  - `<ssh_hosts>` 段。
- `packages/core/src/dispatch/orchestrator.ts`
  - 工具可用性 / 上下文输入；只读子代理排除 `ssh_exec`。
- 测试：工具 schema、注册条件、read-only、输出、错误映射。

**3C Bot 绑定 + 审批 / 授权 UI + 装配（3A / 3B 后做）**

- RPC：`ssh.botHosts.list/set`、`ssh.grants.list/revoke`。
- `BotPluginsSection.svelte`：SSH 插件卡主机勾选、verified 状态、风险提示。
- `ApprovalCard.svelte`：`ssh_exec` 卡（主机 / 链 / 命令 / reason / 三类 duration；未过例行门只显示 once）。
- 扩展中心授权列表 / 撤销。
- `start.ts` 装配 broker / known hosts / grants / fence / tools / RPC / 事件；桌面门禁（headless / team 不装配）。
- 测试：绑定变更、撤销断会话、审批卡分支、grant 创建 / 使用 / 撤销。

**审查重点（本阶段最高）**

- 无人值守 / bypass 下直连 `ssh` 与 `~/.ssh` 是否真的被硬拒绝。
- `ssh_exec` 是否永不自动批准；TTL / 超时语义；`decide` 不能伪造 duration。
- grant 是否只对精确命令生效；root / sudo / 破坏性永不 grant；每次复检；污点期无视 grant。
- 主机快照 / `updated_at` / 命令 hash 复检；审批后主机变更不执行。
- 去重是否跳过；read-only / 子代理；输出 redact 顺序。
- 工具注册条件、绑定撤销、桌面门禁。

**验收**

```bash
node scripts/run-tests.mjs run packages/core/test/unit/ssh-fence.test.ts
node scripts/run-tests.mjs run packages/core/test/unit/ssh-grants.test.ts
node scripts/run-tests.mjs run packages/core/test/unit/ssh-tools.test.ts
node scripts/run-tests.mjs run packages/core/test/integration/approvals.test.ts
pnpm --filter @kepcup/core typecheck
pnpm --filter @kepcup/desktop test
```

**提交**：`feat(ssh): 审批、命令级授权与执行围栏`

---

### Phase 4：生命周期、撤销、移交、审计与状态

**目标**：所有撤销 / 删除 / 移交路径闭环；审计与 UI 状态完整。

**4A 生命周期 / 撤销 / 移交**

- 绑定移除 / 插件停用 / 主机删除 / grant 撤销 / Bot 软删 → 断会话、取消待决 `ssh_exec` 审批、中断在途任务（`PermissionRevocations` 加 `scope:'ssh'`；`dispatch/tasks.ts` 原因）。
- `dispatch/handover.ts` / `handover-tools.ts`：主机绑定作为移交项；grant 不随行；两边断会话。
- `domain/bots.ts` / lifecycle：Bot 软删清理绑定 / grant / 会话。
- 主机身份字段变更：`host` / `port` 清 known_hosts + verified_at；`username` / `auth_method` 清 verified_at、保留 known_hosts；两种都撤 grants、断会话。
- grant 过期清理（lazy + 启动 sweep 或每日 reaper）。
- 测试：每条撤销路径、任务中断、移交、Bot 删除。

**4B 审计 / 状态 / UI 收口**

- 审计事件齐全（§11.1）；命令 / reason redact；`ssh_fence_denied`；`ssh_grant_*`。
- `ssh.host_status` 起始快照 + 事件；扩展中心 / Bot 详情状态徽标。
- 错误文案 / i18n；扩展中心空态 / 失败态；授权列表。
- 应用退出 `disconnectAll()`；连接失败 / 认证失败提示。
- 文档交叉引用：`docs/design/13`（NEVER_AUTO 名单 / root 文案）、`10`、`51`、`61`；`docs/design/README.md` 的 D152 / 65 行已登记，实施后更新状态。
- 测试：审计 payload 无密钥；状态事件；UI 状态。

**审查重点**

- 撤销路径是否覆盖所有入口；是否有待决审批在撤销后仍可执行。
- Bot 软删 / 移交 / 插件卸载的清理顺序；secrets / known_hosts / grants / 会话。
- 审计是否泄漏；命令原文是否 redact；事件是否含命令。
- 文档是否同步，不动历史迁移。

**验收**

```bash
node scripts/run-tests.mjs run packages/core/test/unit/ssh-revocations.test.ts
node scripts/run-tests.mjs run packages/core/test/unit/ssh-audit.test.ts
pnpm --filter @kepcup/core typecheck
pnpm --filter @kepcup/desktop test
```

**提交**：`feat(ssh): 撤销、移交与审计闭环`

---

### Phase 5：P1 功能

**5A ProxyJump 多跳**

- `ssh_host_jumps` 读写 / 环检测 / 深度 ≤4 / 被引用删除拦截；`ssh.hosts.setJumps` 启用。
- broker 建链（`forwardOut`）；逐跳 host key / 认证；审批卡展示链。
- 扩展中心跳板编辑；测试。

**5B SFTP**

- `ssh_sftp` 审批 kind（已在 Phase 0 预留）；`ssh_sftp_list/read/write`。
- `ssh_host_grants` verb `sftp_read` / `sftp_write`；`action_hash` 规范化 target。
- 下载到 run workspace 的 `.ssh-transfers/`；上传只允许 workspace 文件；大小上限 / 覆盖标志 / symlink / 路径逃逸。
- 审批卡分支；测试。

**5C 导入 / 流式 / 例行门细化**

- `ssh_config` 只读解析：host / port / user / IdentityFile 提示；不导入 key、`ProxyCommand`、`StrictHostKeyChecking no`、`UserKnownHostsFile`。
- 输出流式进活动行（不改变工具返回截断语义）。
- 更细的例行门 / 只读命令策略包（仍不把启发式当边界）。

**审查重点**

- 跳板环 / 删除 / 逐跳 pin；链变更撤 grant。
- SFTP 路径逃逸 / 覆盖 / 大小 / 权限 / 审批与 grant 作用域。
- 导入不引入 key / 关闭校验；流式不破坏输出上限。

**提交**：子阶段分别提交（`feat(ssh): ProxyJump` / `feat(ssh): SFTP` / `feat(ssh): 导入与流式`）

---

### Phase 6：最终验收

- 跑一次全量 `pnpm test`；`pnpm typecheck`（或各包）；`pnpm build`。
- 手动 smoke：
  1. 安装插件 → 添加主机 → 测试连接 → 信任指纹。
  2. Bot 勾选主机 → 任务里 `ssh_hosts` / `ssh_exec` → 审批卡 → 执行 → 审计。
  3. 无人值守下 `ssh_exec` 不自动；直连 `bash ssh` / 读 `~/.ssh` 被拒。
  4. 撤销绑定 / 删除主机 / 停插件 / 撤 grant → 会话断、任务中断。
  5. Bot 移交 → 绑定转移、grant 不随行。
  6. P1：跳板 / SFTP / 导入。
- 更新设计文档状态为「已实施」；补充 as-built 差异（只写现状，不写历史）；更新 `docs/design/README.md`。
- 最终提交；不 push。

## 3. 测试矩阵

| 类型 | 覆盖 |
|---|---|
| shared 契约 | 枚举、PluginField 扩展、summary、approval payload、RPC / event schema |
| schema | 0091 生成、parity、CHECK 重建旧行保留、FK / 索引 |
| 插件实例 | create / update / delete、条件必填、secret、卸载、counts、NoopProjector |
| broker | 未知 key / 匹配 / 不匹配 / 多 key / auth / keyboard-interactive / 超时 / 输出超限 / 取消 / keepalive / 重连 |
| 围栏 | bypass / 无人值守 / 普通档；`~/.ssh` 文件工具；`ssh/scp/sftp/rsync`；命令文本；审计 |
| 审批 / grant | NEVER_AUTO、TTL、duration 校验、精确命令、root / sudo / 破坏性、污点、去重跳过、撤销 |
| 工具 | schema、注册条件、read-only、子代理、输出 redact / truncate、错误码 |
| 生命周期 | 绑定 / 插件 / 主机 / grant / Bot 删除 / 移交 / 任务中断 |
| 桌面 | 扩展中心表单 / 指纹 / 状态 / 审批卡 / Bot 勾选 / i18n |
| 打包 | Electron main `ssh2`、Windows / macOS、native 回退 |

## 4. 验收清单（最终）

- [ ] 设计 §16.1 的 11 条安全验收全绿。
- [ ] 主机 CRUD / 测试连接 / 指纹 / 多 key / 身份变更。
- [ ] `ssh_exec` 审批 / 命令级 grant / 撤销 / TTL。
- [ ] 围栏在 bypass / 无人值守下仍生效。
- [ ] 绑定 / 插件 / 主机 / Bot / grant 撤销与任务中断。
- [ ] 移交 / 审计 / 状态 / UI / i18n。
- [ ] P1 跳板 / SFTP / 导入。
- [ ] schema generate / parity / frozen 全绿；全量测试一次全绿。
- [ ] 文档交叉引用 / README D152 / 设计状态。

## 5. 进度与决策（实施时填写）

| 日期 | 阶段 | 结果 / 决策 |
|---|---|---|
| 2026-12-08 | Phase 5C | ssh_config 导入 + 输出流式（commit `feat(ssh): 导入与输出流式`）。决策：只读解析用户选择文件（lstat 拒 symlink/非普通、256KiB、ENOENT→NOT_FOUND、C1/Cf 拒绝、跳过 ProxyCommand/ProxyJump/StrictHostKeyChecking/UserKnownHostsFile/Include/LocalCommand/RemoteCommand、IdentityFile 仅提示不读）；候选预填，认证切换清旧凭据；onOutput 先 redact 再回调（跨 chunk best-effort），ssh_exec 200ms/4KiB 节流 progress；最终结果收集/截断/审计不变。 |
| 2026-12-08 | Phase 6 | 最终验收（commit `docs(ssh): Phase 6 最终验收与状态`）。全量 `pnpm test`：1106 files / 12662 tests passed，45 skipped，0 failed（第二次修复 settings 分类后复跑全绿）；`pnpm typecheck` 全仓 0 errors（仅 2 个既有 team 组件 warning）；`pnpm build` 通过。设计 65 状态改「已实施（P0+P1）」，README D152/65 同步，13/10/51/61 交叉引用已在 Phase 4 更新。遗留风险：每日 grant reaper 未做（启动 sweep + lazy）；对话删除不主动断会话；per-Bot 移除但项目仍叠加时保守全撤；插件卸载遇 jump 引用已在 5A 改为先清边；私有仓仅本地提交（未 push）；真实 Windows/macOS dist / GUI 手测未在本环境执行（`pnpm dist` 需签名与平台工具，Phase 2C 已静态验证 ssh2 external/纯 JS 与 asar 断言）。 |
| 2026-12-08 | Phase 5A/5B | ProxyJump + SFTP（commit `feat(ssh): ProxyJump 与 SFTP`）。决策：① 链深 4 指跳板数（不含最终主机）；跳板不要求 Bot 绑定但必须 live + verified + 逐跳 host key；嵌套链双向禁止；setJumps 串行队列 + 写前/写后二次失效 + `expectedChain` 身份（id/host/port/username）在复用/建连/握手/失败四处比对；审批 payload.chain 只含跳板；停用保留链、卸载清边。② SFTP：`ssh_sftp_list` 只读免审批、`ssh_sftp_read/write` 走 ssh_sftp 审批 + sftp_read/sftp_write grant（hash 绑 remotePath + overwrite + verb）；下载固定 workspace/.ssh-transfers/runId（0700/0600、symlink 校验、重名序号）；上传仅 workspace 普通文件、wx 独占创建、overwrite 用 temp+rename（失败不动原文件）；32 MiB 上限、120s 操作超时/取消、lease 释放；payload 含 overwrite 且卡片展示风险。验收：core 131 tests、desktop 44 tests、core typecheck、svelte-check 0 errors；5A/5B 审查无 P0/P1。5C 待做：ssh_config 导入 / 输出流式。 |
| 2026-12-08 | Phase 4 | 生命周期 / 撤销 / 移交 / 审计闭环（commit `feat(ssh): 撤销、移交与审计闭环`）。决策：① `PermissionRevokedEvent` 增 `scope:'ssh'` + reason（binding_removed/grant_revoked/host_deleted/host_identity_changed/plugin_disabled/bot_deleted/handover）；任务中断 `ssh_revoked`，有 hostId 时只中断用过该 host 的任务，项目叠加无 hostId 时按会话内用过 ssh 工具过滤；② 绑定移除 / grant 撤销 / 身份变更 / 主机删除 / 全局插件停用 / per-Bot 移除 / 项目叠加移除 / Bot 软删 / 移交 都做「断会话 + 撤 grant + 取消待决 ssh 卡 + 中断任务 + 审计」；③ 主机生命周期审计 `ssh_host_created/updated/deleted`（无密钥）；`tasks.interrupted` 增 scope ssh / reason ssh_revoked；④ 移交绑定 move、grant 不随行、接手方旧 grant 先撤、两边断会话；⑤ 桌面订阅 host_status、10 状态徽标、权限不足态、审计说明、文档交叉引用。保守/延期：per-Bot 移除但项目仍叠加时保守全撤；插件卸载遇 jump 引用会留 live 无认证 host（P1 跳板时处理）；仅启动 sweep + lazy 过期（无每日 reaper）；对话删除只级联删 grant 行不断会话。验收：core 65 tests（定向）+ desktop 152 tests、svelte-check 0 errors；审查 P1 关闭、无 P0/P1。 |
| 2026-12-08 | Phase 3 | 围栏 + 工具 + 审批 + 命令级 grant + Bot 绑定落地（commit `feat(ssh): 审批、命令级授权与执行围栏`）。决策：① 围栏：effective 插件集包含 ssh-ops 即生效（sshOps=false 也不关），`~/.ssh` 文件工具 hard forbidden、grep/find 祖先根拒绝，bash 直连 ssh/scp/sftp/远端 rsync（含 wrapper / `su -c` / pkexec / PowerShell / `-exec`）在 bypass/无人值守下同样拒绝；② `ssh_exec`/`ssh_sftp` ∈ NEVER_AUTO、跳过 D78 去重、duration 只 once/conversation/bot，conversation 无 id 降级 once；③ grant 键 = bot+host+verb+SHA256(command+cwd)，7 天、幂等、撤销保留行；污点先于 grant；④ exec-service：secret 扫描 → 例行门 → taint → grant → 阻塞审批 → 复检（host/updatedAt/绑定/插件/verified/网络/污点/Bot active/命令 hash）→ broker → redact→truncate；`autoApproved`/`noteUsed false` fail closed；失败也审计；⑤ 工具 strict schema（禁止额外参数）、command/reason 在 run_steps 打码、task-only、无绑定/插件停用不注册、只读 task 不挂 ssh_exec、`<ssh_hosts>` 仅在工具存在时注入；⑥ RPC/UI：botHosts list/set、grants list/revoke、Bot 卡勾选（多插件合并）、ssh_exec 审批卡（全命令/三档时长/bot 高风险）、授权列表撤销。延期 Phase 4：解绑撤销 grants、取消待决审批、任务中断、Bot 软删/插件停用/主机删除清理、移交、grant 过期 reaper、`EPHEMERAL_APPROVAL_CARD_TYPES` 评估。验收：core 223 tests、desktop 49 tests、svelte-check 0 errors；3A/3B/3C 三轮审查无 P0/P1。 |
| 2026-12-08 | Phase 2 | broker + host key 信任落地（commit `feat(ssh): broker 与 host key 信任`）。决策：① `ssh2@1.17.0` 纯 JS；`cpu-features` 从 pnpm 依赖图排除（`ignoredOptionalDependencies`），electron-builder `npmRebuild` 不再重建；asar 断言 ssh2 在包、cpu-features 不在；② probe 未 pin / mismatch 在 `hostVerifier` 阶段终止，测试断言 0 认证尝试；trust/replace 不接收 renderer 的 publicKey，core 重新探测核对指纹；`user_pin` 同 key type 指纹变化强制走 replaceKey；replace 删同 host:port 全部旧 pin；③ 连接期撤销：session closed + revision + `afterSecretsWritten`（仅凭据变化 invalidate），`openClient` 后与 `exec` 前复查，命令不执行；④ keyboard-interactive 密码 holder 在 ready 后清空；`SSH_OUTPUT_LIMIT` error details 仅 `truncated`/`outputBytes`；⑤ `statusOf` 只反映会话，probe 结果不污染连接态；⑥ 本地 ssh2 Server 覆盖 0-auth / 匹配 / mismatch / auth / exec / 超时 / 输出 / 取消 / 隔离 / 串行 / 吊销 / 密钥不进日志。延期：私钥创建期 `parseKey`（Phase 3/4）、真实 macOS/Windows dist（Phase 6）。验收：core 57 tests、desktop 113（含 pack-hooks）、svelte-check 0 errors、core/desktop build。 |
| 2026-12-08 | Phase 1 | ssh-host 实例 / materializer / 主机管理 UI 落地（commit `feat(ssh): ssh-host 实例与主机管理`）。决策：① `persistsConfig:false`，`plugin_instances.config_json` 恒 `{}`，非密连接字段唯一存 `ssh_hosts`；② 通用实例 update 新增显式 `clearSecrets`（空串仍 = 未提交；清当前 auth 所需凭据拒绝；materializer 成功后才删）；③ `instanceCounts.ssh` = live `ssh_hosts` join 实例；④ `sshOps` 默认 false，`process-entry.ts` 桌面唯一启用点，disabled stub / RPC 抛 `SSH_UNSUPPORTED_HOST`；⑤ 纯实例 kind：NoopProjector + `ledgerKindOf` 跳过 `plugin_items`；⑥ create 补偿覆盖 materializer 已落领域行；⑦ UI 统一 `pluginMatchesExtensionFilter`，auth 下拉本地化，敏感字段仅「已设置」+ 显式清除，`PluginFieldForm` 通用化（options / multiline / clear）。延期：Phase 2 接 `dropSessions → broker.disconnectHost` + spy、私钥 `ssh2.utils.parseKey`、测试连接 / 指纹 UI；Phase 4 补 create 补偿 remove 失败的启动对账。验收：shared 734、core 104、desktop 44 tests；svelte-check 0 errors；`kepcup-app validate plugins/ssh-ops` PASS。 |
| 2026-12-07 | Phase 0 | shared 契约 + schema 0091 落地（commit `feat(ssh): D152 契约与 schema（0091）`）。决策：① `pluginFieldValueSchema` 标量字符串上限 10k→64k（字段级仍 `maxLength ?? 10k`，Phase 1 在 `checkScalar` 落地）；② `ssh.hosts.trustKey/replaceKey` 只收 `keyType + fingerprintSha256`，core 重新探测后自行落库，**不接收 publicKey**（信任根不能来自渲染层）；③ `SSH_MAX_JUMP_DEPTH=4` = 跳板主机数（不含最终主机）；④ `sshExecApprovalPayload` 的 `chain`/`durations` 必填、`cwd` 绝对 POSIX、19 个稳定错误码枚举；⑤ PG main 版本 3，CHECK 用显式 `DROP/ADD CONSTRAINT`（`approvals_kind_check` / `plugin_instances_kind_check`）；⑥ team/headless 事件 `ssh.host_status=none`、10 个 `ssh.*` RPC `denyExtension`（私有仓提交；错误码为 `FORBIDDEN`，P2 开放 team 时再对齐 `SSH_UNSUPPORTED_HOST`）；⑦ `instanceCounts.ssh` 暂为 0，Phase 1 接 live 计数。验收：shared 731 tests、schema generate/check/parity/frozen（含 PG 真库）、core typecheck、迁移+集成 171 tests 全绿；审查两轮无 P0/P1。 |

## 6. 交接检查

新对话开始时：

1. 读 `AGENTS.md`、`docs/design/65-ssh-ops.md`、本文件。
2. 确认工作树包含设计 / 计划改动；新建 `feat/ssh-ops` 分支，先把这两份文档作为 `docs(design): D152 SSH 运维定稿与实施计划` 提交。
3. 从 Phase 0 开始；主代理不写业务代码，按 §1 循环。
4. 每阶段结束更新本文件「进度与决策」，阶段提交，不 push。
