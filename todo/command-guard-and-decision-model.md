# 命令守卫与决策模型实施文档（D155）

> 写于 2026-12-14，2026-12-14 修订。
> 状态：**P0 已实施（窄化静态守卫）；决策模型（§5）已实施（2026-12-26 工具权限判定接入；2026-12-31 模型能力两区化 + 决策中间件切 pi classifier，四家模板 TypeSafe / OpenCode / OpenAI / 阿里云百炼）。**
>
> 关联文档：
> - 设计篇：[docs/design/68-command-guard-and-decision-model.md](../docs/design/68-command-guard-and-decision-model.md)（D155）
> - 权限语义：[docs/design/13-permissions.md](../docs/design/13-permissions.md)
> - 能力模型：[docs/design/16-capability-models.md](../docs/design/16-capability-models.md)
> - 设置目录：[docs/design/38-conversational-settings.md](../docs/design/38-conversational-settings.md)
> - Bot Home / 数据目录例外：[docs/design/67-bot-home.md](../docs/design/67-bot-home.md)

## 1 目标与范围

### 1.1 目标

1. **P0 先解决误杀**：完全控制档只保留极窄的“最后一道”灾难性 / 关键应用数据破坏拦截；应用数据读取、`/dev/null`、普通 `killall -9 <name>`、非根目录 `xargs rm -rf` 全部放行。
2. **不把决策模型作为 P0 前置**：P0 不新增能力、不新增设置、不新增服务；决策模型是可选后续。
3. **关键应用数据仍保护**：只拦破坏性写入 `~/.kepcup` 根、`main.db`、`runs.db`、`config.json`、`logs/`、`backups/`。
4. **零数据库迁移**。

### 1.2 非目标

- 不再做“整个应用数据目录只读也拦”的文本规则。
- 不把静态守卫做成沙箱。
- 不判断 `access` / `git_remote` / `mcp_tool` / `egress` 等非命令审批。
- 不默认把每条命令发给模型。
- 不在 P0 新增 `decision` 能力 / 设置 / 厂商模板 / 决策服务。

## 2 调研结论（为什么这样改）

### 2.1 ZCode

- 权限模式：`plan` / `build` / `edit` / `yolo` / `guarded` / `auto`。
- `guarded` 的描述是 “runs like yolo but pauses once for explicitly recognized dangerous shell commands (`rm -rf`, `git reset --hard`, `force push`, `rsync --delete`, etc.)”。
- 也就是：**最严的 guarded 也只是一张小清单**；`yolo` 基本没有文本级灾难性拦截。
- bash 工具有 `dangerouslyDisableSandbox`，默认沙箱。

### 2.2 deepseek-harness

- 沙箱模式：`read-only` / `workspace-write` / `danger-full-access`；审批策略：`ask` / `never`。
- bash 在沙箱里执行；被沙箱拒绝后，模型用 `sandbox_permissions` + `justification` 重试并触发审批。
- **没有灾难性命令文本清单**；`danger-full-access` + `never` 即完全放行。
- 安全边界在沙箱，不在文本扫描。

### 2.3 结论

KepCup 的完全控制是“沙箱外 + 无审批”。保留一份极窄的最后一道清单是合理的；但当前“整个 `~/.kepcup` 只读也拦”远宽于 ZCode / deepseek-harness，是误杀主因。P0 应删除这条底线，而不是加决策模型。

## 3 现状与关键文件

| 位置 | 现状 |
|---|---|
| `packages/core/src/permissions/command-guard.ts` | `catastrophicCommandVerdict()` `:121`；数据目录检查 `:139`；`SYSTEM_TREES` 含 `/dev` `:64-80`；重定向扫描 `:298-303`；`criticalTarget()` `:380-421`；`commandReachesDataHome()` `:315` |
| `packages/core/src/gateway/index.ts` | `#executeUnsandboxedApproved()` `:2351`；守卫调用 `:2373`；抛 `CATASTROPHIC_COMMAND` `:2391` |
| `packages/core/src/permissions/approvals.ts` | `#autoDecideSync()` 的 `commandReachesDataHome()` 数据目录底线 `:711` |
| `packages/core/src/permissions/tiers.ts` | `AUTO_APPROVED_KINDS` 不含 `command` |
| `packages/core/test/unit/command-guard.test.ts` | 现有硬规则 / 放行用例 |
| `packages/core/test/unit/gateway-bot-home.test.ts` | 数据目录底线 / 错误码期望 |

### 3.1 当前误杀证据

```text
ls -la 2>/dev/null
→ 已阻止灾难性命令（写入受保护路径：/dev/null）

ls -d ~/.kepcup/skills-library/poster-design@* 2>/dev/null
→ 已阻止灾难性命令（访问应用数据目录）
```

## 4 P0：窄化静态守卫

> P0 只改 `command-guard.ts`、`gateway/index.ts`（错误码 / 审计）、`approvals.ts`（去掉命令类数据目录底线）、`packages/shared/src/errors.ts`（可选新错误码）、i18n、两个测试文件。
> **不做** `decision` 能力、设置、厂商模板、决策服务。

### 4.1 安全设备 sink

- [ ] `command-guard.ts` 新增：

```ts
const SAFE_DEVICE_SINK = /^\/dev\/(?:null|stdout|stderr|tty|fd\/\d+)$/;
const SAFE_FD_REDIRECT = /^&\d+$|^&-$/;

function isSafeRedirectTarget(raw: string): boolean {
  const target = raw.replace(/^['"]|['"]$/g, '').replace(/\/+$/, '');
  return SAFE_DEVICE_SINK.test(target) || SAFE_FD_REDIRECT.test(target);
}
```

- [ ] 重定向扫描（`:298-303`）：`isSafeRedirectTarget(target)` 为 true 时 `continue`。
- [ ] `dd` 的 `of=` 检查：安全 sink 放行（`dd of=/dev/null`），`of=/dev/sda` 仍拒绝。
- [ ] 不要改 `criticalTarget()` 本身对 `/dev/*` 的处理：`rm /dev/null`、`chmod /dev/null` 等破坏性命令仍由 `criticalTarget` 拦住；安全 sink 只豁免“重定向 / dd 输出”。

#### 测试

- [ ] `ls -la 2>/dev/null` 放行
- [ ] `npm test > /dev/null 2>&1` 放行
- [ ] `ls -la 2>&1` 放行
- [ ] `echo x > /dev/null` 放行
- [ ] `dd if=/dev/zero of=/dev/null bs=1 count=1` 放行
- [ ] `echo x > /dev/sda` 仍拒绝
- [ ] `echo x > /etc/passwd` 仍拒绝

### 4.2 删除“应用数据目录只读也拦”的底线

- [ ] `catastrophicCommandVerdict()`：
  - 删除开头的 `if (commandReachesDataHome(...)) return blocked('访问应用数据目录');`
  - 不再调用 `commandReachesDataHome()`。
- [ ] `commandReachesDataHome()`：
  - 删除导出（或保留但不再被守卫 / approvals 使用；建议删除，避免未来误用）。
  - 删除 `approvals.ts` 的 import 与 `touchesDataDir` 中 `command` / `unsandboxed` 的部分。
  - `git_remote` 的 `gitRemoteTouchesDataDir` 与 `agent_tool` 的 `agentToolTouchesDataDir` **保持不变**（它们是另一条通道）。
- [ ] `criticalTarget()` 的应用数据分支收窄：

```ts
// 只保护关键应用状态；skills-library / toolchains / plugins / cache /
// bots/**/workspaces / bots/**/home 的破坏性命令不再命中。
const CRITICAL_DATA_ENTRIES = [
  'main.db',
  'runs.db',
  'config.json',
  'logs',
  'backups',
];

if (value === ctx.dataHome) return target;
// bots 整体 / 通配删除拦；bots/{id}/** 子路径放行。
const botsRoot = ctx.norm(ctx.p.join(ctx.dataHome, 'bots'));
if (value === botsRoot) return target;
for (const entry of CRITICAL_DATA_ENTRIES) {
  const critical = ctx.norm(ctx.p.join(ctx.dataHome, entry));
  // 文件型关键项同时匹配 -wal / -shm / .bak 等同源文件。
  if (
    value === critical ||
    value.startsWith(`${critical}-`) ||
    value.startsWith(`${critical}.`) ||
    isUnder(value, critical, ctx.p)
  ) {
    return target;
  }
}
// 其他数据目录路径：不因“在 ~/.kepcup 下”而命中。
```

- [ ] `exemptDirs`（workspace / Bot Home）逻辑保持不变。
- [ ] 新增“所有 Bot Home 写入”形状检查（D154）：
  - `criticalTarget()` 在 `ctx.exempt` 之后判断：路径在 `<dataHome>/bots/<id>/home` 下 → 拦（破坏性命令）。
  - 当前 Bot 的 home 在 home 任务 / 信任模式下已由 `ctx.exempt` 提前放行；其他 Bot 的 home 不在豁免内，写入被拦。
  - `bots/<id>/workspaces/**` 不在该检查内（放行）。
  - 读取不经过 `criticalTarget`，因此 `cat bots/<id>/home/x` 放行。
- [ ] 删除 `HOME_TOP_LEVEL` 分支：home 下的单个顶层目录 / 凭据目录（`~/Downloads`、`~/Library`、`~/.ssh` 等）不再硬拦；`rm -rf ~`、`rm -rf /Users`、`rm -rf /home` 仍由“home 本身 / home 祖先”规则拦住。
- [ ] 说明：读取 `~/.kepcup/**` 不再被拦；破坏性写入关键路径仍由 `rm` / 重定向 / `chmod` / `mv` / `truncate` / `find` / `dd` 的 `criticalTarget` 检查拦住。
- [ ] `approvals.ts` 的 `touchesDataDir` 只保留 `git_remote` / `agent_tool` 部分；`command` / `unsandboxed` 不再因数据目录被 deny。
- [ ] 审计 / 文案：数据目录不再作为“灾难性命令”原因；`exec_blocked` 的 `category` 用 `critical-data`。

#### 4.2.1 独立审查后的补强（2026-12-14）

首轮 P0 实现通过验收矩阵后被独立审查发现以下绕过，均已修复并补测试：

- [x] 非递归删除：`rm ~/.kepcup/main.db`、`rm -f config.json`、`del` / `Remove-Item` 不带递归、`unlink` / `srm` 也检查目标。
- [x] `cd` 状态：`cd ~/.kepcup && rm -rf main.db`、`cd / && rm -rf etc` 按新 cwd 解析；`bash -c` / `sh -c` 继承当前 cwd。
- [x] 重定向词法化：`>>`、`>|`、`&>`、`&>>`、`2>`、引号内路径、紧贴写法；引号 / heredoc 正文不再误判。
- [x] 通配：`~/.kepcup/*`、`main*`、`bots*`、`/*/`、`/usr*`、`bots/*/` 等与受保护路径求交；`skills-library/*` 仍放行。
- [x] Bot 目录祖先：`bots/{id}` 本身按 home 祖先拦（该 home 豁免时放行）
- [x] 写入命令：`mv` 目标、`cp` / `install` / `ln` / `rsync` / `tee` / `sed -i` 的关键目标；`find -exec` 子命令。
- [x] 命令名解析：赋值前缀、`!` / `(` / `{`、shell 保留字、`setsid` / `flock` / `watch` / `taskset` / `chroot` / `pkexec` / `busybox` 等 wrapper。
- [x] 信号写法：`kill -s KILL -1` / `-SIGKILL` / `killall --signal=SIGKILL` / `--regexp=` / `--user=` / `pkill -f`；`systemctl poweroff`、`telinit 0`。
- [x] `xargs`：检查任意 `rm`（不只递归）与整条上游管道；`2>&1` 不再切断管道段。
- [x] 网关：`#homeExemptFor` 复用 `BotHomeService.assertPath`（缺失 / 符号链接不豁免）；信任模式按文档对任何 cwd 豁免；allowlist 快速路径也过静态守卫。
- [x] 测试：blocked 用例带 `category` / `hard` 分类表；网关覆盖 `CATASTROPHIC_COMMAND`、`COMMAND_GUARD_BLOCKED` 两条错误码与审计字段；`unsandboxed` 自动批准、`git_remote` 底线保留、信任 / symlink / 跨 Bot home 正反例。

#### 测试

- [ ] `ls -d ~/.kepcup/skills-library/poster-design@* 2>/dev/null` 放行
- [ ] `cat ~/.kepcup/main.db` 放行（读）
- [ ] `grep -r secret ~/.kepcup` 放行（读）
- [ ] `bash -c "cat ~/.kepcup/main.db"` 放行（读）
- [ ] `rm -rf ~/.kepcup` 仍拒绝（数据目录根）
- [ ] `rm -rf ~/.kepcup/main.db` 仍拒绝
- [ ] `rm -rf ~/.kepcup/logs` 仍拒绝
- [ ] `echo x > ~/.kepcup/main.db` 仍拒绝
- [ ] `rm -rf ~/.kepcup/skills-library` 放行
- [ ] `echo x > ~/.kepcup/skills-library/x` 放行
- [ ] `rm -rf ~/.kepcup/toolchains` 放行
- [ ] `rm -rf ~/.kepcup/bots` 仍拒绝（所有 Bot 数据整体）
- [ ] `rm -rf ~/.kepcup/bots/bot_1/home` 从 home 任务 / 信任模式放行
- [ ] `rm -rf ~/.kepcup/bots/foo/home` 从 workdir / workspace 任务拒绝（D154 所有权）
- [ ] `rm -rf ~/Downloads`、`rm -rf ~/Library`、`rm -rf ~/.ssh` 放行（home 下单个顶层目录；完全控制）
- [ ] `rm -rf ~`、`rm -rf /Users` 仍拒绝（整个 home / home 祖先）
- [ ] `cat ~/.kepcup/bots/<bot>/home/x` 放行（读）
- [ ] `echo x > ~/.kepcup/bots/<bot>/home/x` 从 workdir / workspace 任务仍拒绝（D154 写入所有权）
- [ ] 同一写入从 `cwd:'home'` 任务 / 信任模式放行

### 4.3 `killall` 与 `xargs` 误杀修复

- [ ] `killall -9 <name>`：
  - 有非选项目标、且不含 `-r` / `--regexp` / `-u` → **放行**。
  - 无目标、`-r` / `--regexp`、`-u` → 软拦（`hard: false`, `category: 'ambiguous'`）；未配置模型时仍拦截。
  - `kill -9 -1` 仍硬拒绝。
- [ ] `xargs rm -rf`：
  - 在 `catastrophicCommandVerdict()` 里保留分段索引（`segments[i]`），`xargs` 分支取 `segments[i - 1]` 的首个非选项路径 token，调用现有 `criticalTarget()`：
    - 受保护（`/`、系统树、整个 home / `/Users` 等）→ 硬拦；
    - 相对路径 / 普通项目路径 → 放行；
    - 无法判断（裸 `xargs rm -rf`、前一段没有路径 token）→ 软拦（`hard: false`, `category: 'ambiguous'`）。
  - 这样 `find / | xargs rm -rf` 拦，`find ./dist -type f | xargs rm -f` 放行。
  - 宁可少量误拦根来源，不再全量误杀。
- [ ] `xargs rm -r` 的其他情形按同一规则。

#### 测试

- [ ] `killall -9 node` 放行
- [ ] `killall -9 -r .*` 拒绝
- [ ] `killall -9 -u root` 拒绝
- [ ] `kill -9 -1` 拒绝
- [ ] `find / | xargs rm -rf` 拒绝
- [ ] `find ./dist -type f | xargs rm -f` 放行
- [ ] `xargs rm -rf`（裸）软拦（无模型时拦截）

### 4.4 Verdict 类别、文案与错误码

- [ ] `CommandGuardVerdict`：

```ts
type CommandGuardCategory = 'catastrophic' | 'critical-data' | 'ambiguous' | 'safe';
interface CommandGuardVerdict {
  blocked: boolean;
  reason?: string;
  hard?: boolean;
  category?: CommandGuardCategory;
  overriddenBy?: 'decision-model';
}
```

- [ ] 分类：
  - 硬灾难性 → `hard: true`, `category: 'catastrophic'`
  - 关键应用数据破坏 → `hard: true`, `category: 'critical-data'`
  - `killall` / `xargs` 歧义 → `hard: false`, `category: 'ambiguous'`
- [ ] reason 文案：
  - 硬灾难性：保留“已阻止灾难性命令（…）”。
  - 关键应用数据：“已阻止破坏关键应用数据（…）”；**不要**写“灾难性命令”。
  - 歧义：“命令守卫拦截（…）；未配置决策模型或未能确认。”
- [ ] 建议新增错误码 `COMMAND_GUARD_BLOCKED`（`packages/shared/src/errors.ts`）：
  - `category === 'catastrophic'` → `CATASTROPHIC_COMMAND`
  - `category === 'critical-data' | 'ambiguous'` → `COMMAND_GUARD_BLOCKED`
  - 同步 `apps/desktop/.../i18n/locales/zh-CN.ts` / `en-US.ts`。
  - 若不加错误码，至少改 reason 文案。
- [ ] `exec_blocked` 审计增加 `category` / `hard` / `guard: 'static'`。
- [ ] 更新 `gateway-bot-home.test.ts` 的错误码期望（数据目录写入改为 `COMMAND_GUARD_BLOCKED`，或按新增错误码调整）。
- [ ] 更新 `command-guard.test.ts`：把现有 `rm -rf ~/Downloads`、`rm -rf ~/Library`、`rm -rf ~/.ssh`、`rm -rf $HOME/Downloads` 等从 blocked 用例移到 allowed 用例（home 下单个顶层目录不再硬拦）；Windows 的 `rm -rf \Users\tester\Downloads` / `/Users/tester/Downloads` 同样移到 allowed；`rm -rf ~`、`rm -rf /Users`、`rm -rf C:\Users` 仍在 blocked 用例。

### 4.5 P0 验收

1. 完全控制下 `ls -d ~/.kepcup/skills-library/poster-design@* 2>/dev/null` 直接执行。
2. `ls -la 2>/dev/null`、`npm test > /dev/null 2>&1` 直接执行。
3. `cat ~/.kepcup/main.db`、`grep -r secret ~/.kepcup`、`bash -c "cat ~/.kepcup/main.db"` 直接执行。
4. `rm -rf ~/.kepcup`、`rm -rf ~/.kepcup/main.db`、`echo x > ~/.kepcup/main.db` 仍拒绝。
5. `rm -rf ~/.kepcup/skills-library`、`echo x > ~/.kepcup/skills-library/x`、`rm -rf ~/Downloads`、`rm -rf ~/.ssh` 放行。
6. `killall -9 node` 放行；`killall -9 -r .*` / `killall -9 -u root` / `kill -9 -1` 拒绝。
7. `find / | xargs rm -rf` 拒绝；`find ./dist -type f | xargs rm -f` 放行。
8. `rm -rf /`、`dd of=/dev/sda`、`shutdown` 仍拒绝。
9. 未配置决策模型时，除上述行为变化外保持不变。
10. 定向测试与类型检查通过。

### 4.6 P0 不做

- 不新增 `decision` 能力 / 设置槽位。
- 不动厂商模板 / 设置 UI。
- 不新增决策服务 / 适配器。
- 不改 `capabilityModelsSchema`。
- 不改 `approvals.ts` 的弹卡 / 自动批准逻辑（只删除命令类数据目录底线）。
- 不新增 `readableDirs` / `hasWriteShape` / 分段数据目录扫描。

## 5 可选后续：决策模型（P1–P3）

> **P0 完成后，如果仍希望模型判断手动 / 自动授权档的“是否免卡”，或复核歧义命令，再做这一节。** 不做也能正常使用。

### 5.1 数据与设置

- `modelCapabilitySchema` 增加 `decision`。
- `capabilityModelsSchema` 增加 `decision: null`。
- `CAPABILITY_SETTING_IDS` 增加 `decision: 'capability.decision'`，设置目录条目：标题“决策模型”、fields `provider` / `model` / `apiKey`、card `capability-model`、store `capabilityModels.decision`。
- 厂商模型可声明 `decision`；`VENDOR_DESCRIPTORS` 的 `dashscope` / `volcengine` 增加 `decision` 能力与预置。
- `ProviderTemplate` 增加 `decisionPresets` / `decisionApi`；新增 `typesafe` / `opencode` / `opencode-go` 模板（pi classifier 动态读取）；`providerApiSchema` 不新增 systemone（决策协议由 `decisionApi` + 协议注册表承载）。
- 设置页 `CAPABILITY_MODEL_KEYS` 增加 `decision`；`ProviderModelDialog` 能力勾选；`ProviderDetail` 显示 systemone / 隐藏获取模型。
- `providers.test` 的 decision 分支与 `CommandDecisionService.test`。

### 5.2 决策服务

```text
packages/core/src/decision/
  types.ts
  prompt.ts
  service.ts
  model.ts
  protocols.ts
  systemone.ts
  parse.ts
  log.ts
```

- 协议注册表（`protocols.ts`）：`typesafe-system-one` / `openai-decisions` / `cloudflare-workers-ai-system-one` / `pi-decision` / `llama-cpp-classify` 走 pi-ai classifier（`type: 'classifier'`、`models.classify`），结果直接是结构化答案；`chat-json` 作为无分类协议时的对话 JSON 回退（`parseDecisionOutput` 只用于此路径）。
- 支持厂商：TypeSafe（jev-latest）、OpenCode Zen/Go System One、OpenAI（gpt-6-luna openai-decisions）、阿里云百炼（decision-model / decision-model-preview，System One）；其余五家内置 classifier 目录与原生直连留待下一批。
- 统一输出 `safe | needs_approval | catastrophic | unknown`；`reason` 本地按概率拼装。
- 8s 超时、缓存 10 分钟 / 256 条、并发 3、低置信 safe → unknown、命令脱敏。
- `test(provider, model)` 供设置页测试。

### 5.3 接入

- 手动确认 / 自动授权：`command` / `unsandboxed` 卡之前，`safe` 免卡；其余弹卡。污点 / 去重 / `requireHuman` / `NEVER_AUTO_DECIDED` 不自动批准。
- 完全控制：只对 `xargs rm -rf` 目标不明、`killall -9 -r/-u` 等歧义命令复核；`catastrophic` 拦截，其余放行。
- 硬灾难性 / 关键应用数据破坏不可被模型覆盖。
- `autoModeWord()` / `autoShortWord()` 增加 `via: 'decision'` → “决策模型”。

### 5.4 可选阶段的测试

- `command-decision.test.ts`：chat / systemone 解析、缓存、超时、低置信、脱敏。
- `permission-modes.test.ts` / `approvals-bot-home.test.ts`：safe 免卡、unknown 弹卡、taint 不去自动批准。
- `gateway-bot-home.test.ts`：硬底线即使模型 safe 仍拒绝。
- `settings-catalog` / `settings-item-writes` / `settings-adapters-coverage`。
- 渲染层：能力槽位、模型弹框、厂商模板。

## 6 测试矩阵

| 用例 | 期望 | 阶段 |
|---|---|---|
| `ls -la 2>/dev/null` | 放行 | P0 |
| `npm test > /dev/null 2>&1` | 放行 | P0 |
| `ls -d ~/.kepcup/skills-library/... 2>/dev/null` | 放行 | P0 |
| `cat ~/.kepcup/main.db` | 放行（读） | P0 |
| `grep -r secret ~/.kepcup` | 放行（读） | P0 |
| `bash -c "cat ~/.kepcup/main.db"` | 放行（读） | P0 |
| `rm -rf ~/.kepcup` | 拒绝（关键数据） | P0 |
| `rm -rf ~/.kepcup/main.db` | 拒绝（关键数据） | P0 |
| `echo x > ~/.kepcup/main.db` | 拒绝（关键数据） | P0 |
| `rm -rf ~/.kepcup/skills-library` | 放行 | P0 |
| `echo x > ~/.kepcup/skills-library/x` | 放行 | P0 |
| `rm -rf ~/Downloads` / `rm -rf ~/Library` / `rm -rf ~/.ssh` | 放行（home 下单个顶层目录） | P0 |
| `rm -rf ~` / `rm -rf /Users` | 拒绝（整个 home / home 祖先） | P0 |
| `cat ~/.kepcup/bots/<bot>/home/x` | 放行（读） | P0 |
| `echo x > ~/.kepcup/bots/<bot>/home/x`（workdir / workspace 任务） | 拒绝（D154 写入所有权） | P0 |
| 同一写入（home 任务 / 信任模式） | 放行 | P0 |
| `rm -rf ~/.kepcup/bots/foo/home`（workdir / workspace 任务） | 拒绝（D154 写入所有权） | P0 |
| `killall -9 node` | 放行 | P0 |
| `killall -9 -r .*` / `killall -9 -u root` | 拒绝 | P0 |
| `kill -9 -1` | 拒绝 | P0 |
| `find / \| xargs rm -rf` | 拒绝 | P0 |
| `find ./dist -type f \| xargs rm -f` | 放行 | P0 |
| `xargs rm -rf`（裸） | 软拦 | P0 |
| `rm -rf /` | 拒绝 | P0 |
| `dd of=/dev/sda` | 拒绝 | P0 |
| `shutdown` | 拒绝 | P0 |
| 手动 / 自动授权 + 决策模型 safe | 免卡 | P3（可选） |
| 手动 / 自动授权 + needs_approval | 弹卡 | P3（可选） |
| 完全控制 + 歧义命令 + safe | 放行 | P3（可选） |
| 完全控制 + 歧义命令 + catastrophic | 拒绝 | P3（可选） |

## 7 风险与回滚

| 风险 | 处理 |
|---|---|
| 读取 `~/.kepcup` 放行后可能读到敏感数据 | 完全控制是用户显式选择；敏感数据保护交给手动 / 自动授权档与文件工具；关键数据写入仍拦 |
| 删 `skills-library` / `toolchains` 放行 | 完全控制下的用户选择；可重新安装 / 导入；关键 DB / config / logs / backups 仍拦 |
| 脚本 / 解释器内部行为不可见 | 残余风险；不承诺文本守卫是沙箱 |
| `xargs` 根路径判断不完美 | 宁可少量误拦根来源；非根来源放行 |
| P0 回滚 | 纯静态改动，可单独回滚 |
| 决策模型未做 | P0 已解决误杀；模型只是可选增强 |

## 8 进度与决策记录

| 日期 | 阶段 | 结果 |
|---|---|---|
| 2026-12-14 | 设计 | D155 初稿 |
| 2026-12-14 | 设计修订 | 调研 ZCode / deepseek-harness；P0 窄化为“最后一道”守卫；决策模型改为可选 |
| 2026-12-14 | P0 | 已实施：安全 sink 放行；删除 `commandReachesDataHome` 与命令类数据目录底线；`criticalTarget` 收窄为关键应用状态 + 所有 Bot Home 写入；删除 `HOME_TOP_LEVEL`；`killall -9 <name>` 放行；`xargs rm -rf` 按前一段路径判断；verdict 增加 category，网关按 category 抛 `CATASTROPHIC_COMMAND` / `COMMAND_GUARD_BLOCKED`，`exec_blocked` 带 category / hard / guard |
| 2026-12-25 | P1–P3 | 决策模型已实施：工具权限弹卡判定（8 类审批）接入；8s 超时 / 缓存 / 并发 / JSONL 日志 |
| 2026-12-31 | 两区化 + 协议注册表 | 模型能力改为输入 / 输出两区（含旧数据幂等迁移、视频/音频输入元数据）；决策中间件切 pi-ai classifier（四家模板），chat-JSON 仅作回退 |
|  | P4 | 文档 / i18n / 测试已随 P0 收口（无独立 P4 改动） |

## 9 新对话交接（P0）

新对话请先读：

1. 设计：[`docs/design/68-command-guard-and-decision-model.md`](../docs/design/68-command-guard-and-decision-model.md) §1–§4
2. 本文 §3（现状）、§4（P0 任务）、§6（测试矩阵）

**P0 范围**：只改 `packages/core/src/permissions/command-guard.ts`、`packages/core/src/gateway/index.ts`（错误码 / 审计）、`packages/core/src/permissions/approvals.ts`（删除命令类数据目录底线）、`packages/shared/src/errors.ts`（可选新错误码）、i18n、`command-guard.test.ts` / `gateway-bot-home.test.ts`。

**P0 不做**：`decision` 能力、`capabilityModels`、厂商模板、设置 UI、决策服务、`approvals` 弹卡逻辑。

**P0 完成标志**：

- `ls -d ~/.kepcup/skills-library/poster-design@* 2>/dev/null` 放行；
- `ls -la 2>/dev/null`、`npm test > /dev/null 2>&1` 放行；
- `cat ~/.kepcup/main.db` 放行；
- `rm -rf ~/.kepcup`、`rm -rf ~/.kepcup/main.db`、`echo x > ~/.kepcup/main.db` 仍拒绝；
- `killall -9 node` 放行；`killall -9 -r .*` / `kill -9 -1` 拒绝；
- `find / | xargs rm -rf` 拒绝；`find ./dist | xargs rm -f` 放行；
- `rm -rf /`、`dd of=/dev/sda`、`shutdown` 仍拒绝；
- `node scripts/run-tests.mjs run packages/core/test/unit/command-guard.test.ts packages/core/test/unit/gateway-bot-home.test.ts` 通过；
- `pnpm --filter @kepcup/core typecheck` 通过。

**P0 完成后**：按本文 §8 记录结果；决策模型 P1–P3 可选，不做也能正常使用。
