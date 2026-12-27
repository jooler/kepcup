# `mcp-github` 插件设计文档

插件 id：`io.kepcup/mcp-github` ｜ 版本：`0.1.0` ｜ 目录：`plugins/mcp-github/`

用内嵌本地 MCPB（node/stdio）包装本机 GitHub CLI（gh），把 GitHub 的仓库 / Issue / PR / Release / Actions / 搜索与任意 REST / GraphQL 能力提供给 KepCup Bot；支持添加多个连接条目并分别绑定给不同 Bot。

---

## 1. 需求梳理

> 用户原话（2026-12-28）：「我希望添加一个 GitHub 插件，就是把 GitHub CLI 包装一下，借用它的能力来实现 GitHub 的操作，或者 GitHub 是否有 MCP？调研一下给我个方案先」→ 看完三方案对比后回「按默认来」。

| # | 需求 / 已拍板默认项 | 落点 |
|---|---|---|
| R1 | 路线 A：内嵌 MCPB（node/stdio）包装本机 `gh` CLI | `src/gh.mjs` 以数组参数 `spawn(gh, …, { shell: false })`；不引入官方远程 MCP、不做 connector |
| R2 | `gh` 不随包自带 | 无内置二进制；`findGhExecutable` 探测 PATH + 常见安装目录；找不到返回 `GH_NOT_FOUND` + 安装指引 |
| R3 | 鉴权只用用户填 PAT（每个连接独立） | 实例字段 `token`（`sensitive: true`）→ 密钥库 → env → 子进程 env；不读本机 `gh` 登录态（`GH_CONFIG_DIR` 指向空临时目录、剔除继承的 `GH_*`） |
| R4 | 开放 `call_gh_api`（任意 REST / GraphQL） | 破坏性工具，`--input -` 走 stdin 传 body；路径只允许 GitHub API 相对路径，主机固定为连接条目 |
| R5 | 多连接 | `instances: ['mcp']` + mcpb 实例模板：一条实例 = 备注 + 主机 + 访问令牌；宿主原生实例管理 + Bot 勾选绑定 |
| R6 | 覆盖常用 GitHub 操作 | 44 个工具：只读 25 / 写入 12 / 破坏性 7（含通用接口工具） |

## 2. 形态与清单

- 同构样板：`plugins/mcp-loomvec`、`plugins/mcp-inkcop`（内嵌 MCPB + 实例字段 + esbuild 单文件 + `node --test` + validator）。
- `plugin.json`：`instances: ['mcp']`；一份 `kind: 'mcpb'` 贡献（`mcp/github.mcpb`）与 `skills/github`；`engines.kepcup: ">=0.6.14"`；图标 `icon.svg`（原创通用分支图形，不用 GitHub 商标）。
- `build.mjs`：校验 `plugin.json` ↔ `mcp/manifest.json` 的版本 / 字段（类型、required、sensitive、title、description）/ env 三向一致（源码读取的 `GITHUB_CONN_*` 必须被清单注入，反之亦然；`GITHUB_CONN_DEBUG`、`GITHUB_CONN_GH_PATH`、`GITHUB_CONN_TIMEOUT_MS` 为本地调试 / 测试变量）；esbuild 打单文件 ESM（无第三方运行时依赖）；确定性 zip 出 `mcp/github.mcpb`；构建目录用 `mkdtemp` 并在 `finally` 清理。

### 2.1 实例字段（`instanceFields` 与 `user_config` 镜像）

| 字段 | key | 类型 | 必填 | 敏感 | 注入 env | 说明 |
|---|---|---|---|---|---|---|
| 备注 | `note` | string | 否 | 否 | `GITHUB_CONN_NOTE` | 写在工具描述前缀「当前连接：<备注>（<主机>）。」；未填时用主机名 |
| 主机 | `host` | string | 否 | 否 | `GITHUB_CONN_HOST` | 留空默认 `github.com`；归一化小写主机名；拒绝协议 / 路径 / 端口 / userinfo / 空白 / 控制字符 |
| 访问令牌 | `token` | string | 是 | **是** | `GITHUB_CONN_TOKEN` | 去空白、容错去掉 `Bearer ` / `token ` 前缀；只进进程内存，不回显、不写日志 |

- `user_config` 不含任何 `default`（敏感字段尤其不能有 default）。
- 环境变量统一用 `GITHUB_CONN_*` 前缀，避免与 `gh` 自身读取的 `GITHUB_*` 变量混淆。

### 2.2 本机 gh 探测顺序

1. `GITHUB_CONN_GH_PATH`（仅测试 / 调试，不来自界面配置）；
2. `PATH` 中的 `gh`（Windows 只认 `gh.exe`，避免 `.cmd/.bat` 的 shell 包装）；
3. 常见安装路径：`/opt/homebrew/bin/gh`、`/usr/local/bin/gh`、`/opt/local/bin/gh`、`/usr/bin/gh`、`/home/linuxbrew/...`、`~/.local/bin/gh`、`~/bin/gh`；Windows 的 `Program Files\GitHub CLI\gh.exe`、`%LOCALAPPDATA%\GitHub CLI\gh.exe`、`scoop\shims\gh.exe` 等。
4. 找不到返回 `null`，工具层抛 `GH_NOT_FOUND` 并附 `GH_INSTALL_HINT`。

## 3. gh 鉴权与环境隔离（`src/lib.mjs` `buildChildEnv` / `authEnvFor`）

| 主机 | 令牌环境变量 | 其他 |
|---|---|---|
| `github.com` | `GH_TOKEN` | — |
| `*.ghe.com`（GitHub Enterprise Cloud） | `GH_TOKEN` | `GH_HOST=<host>` |
| 其他（GitHub Enterprise Server） | `GH_ENTERPRISE_TOKEN` | `GH_HOST=<host>` |

- 子进程环境按白名单重建：只继承 `PATH`、`HOME`、`USERPROFILE`、`SYSTEMROOT`、`WINDIR`、`COMSPEC`、`PATHEXT`、`TEMP/TMP/TMPDIR`、`LANG/LC_ALL`，**不继承**父进程的 `GH_*` / `GITHUB_*`（避免复用本机 gh 登录态或 `GH_REPO` 等控制变量）。
- 固定设置 `GH_CONFIG_DIR=<插件私有空临时目录>`、`GH_PROMPT_DISABLED=1`、`NO_COLOR=1`、`GH_PAGER=cat`、`PAGER=cat`、`GIT_TERMINAL_PROMPT=0`、`GH_NO_UPDATE_NOTIFIER=1`、`GH_SPINNER_DISABLED=1`、`CLICOLOR=0`；`PATH` 前置 gh 所在目录。
- 子进程 `cwd` 也设为该私有空目录：gh 不会读到本地 git 仓库上下文，仓库必须显式传 `repo`。
- 插件私有目录在 `SIGINT` / `SIGTERM` / `SIGHUP`、stdin 关闭、`uncaughtException` 或正常退出时清理；清理前先中止在跑的 gh 子进程组（`GhRunner.abortAll()`，SIGTERM → 1.5 秒 SIGKILL）并等它们退出（宽限 3 秒），避免孤儿进程和子进程 cwd 被提前删除；测试 / 并发每个进程各用独立目录。

## 4. 执行与错误处理（`src/gh.mjs`）

- 以 `spawn(ghPath, argv, { shell: false, windowsHide: true, cwd: configDir, env: childEnv })` 执行；argv 全部是字符串数组。
- 用户输入的值优先以 `--flag=value` 形式传（标题、仓库、分支、标签、搜索词等），避免被当成选项；搜索词拒绝以 `-` 开头；正文 / 评论 / 发布说明通过 stdin（`--body-file -` / `--notes-file -`）传入；`trigger_workflow` 的输入用 `--raw-field`（不解释 `@文件` 语法）。
- 超时：默认 55 秒（宿主工具调用上限约 60 秒）；超时 / 取消（`AbortSignal`，`notifications/cancelled`）→ 终止整个 gh 进程组（POSIX 以 `detached: true` 启动后 `process.kill(-pid, ...)`；Windows 用 `taskkill /PID <pid> /T`，强杀时加 `/F`），1.5 秒后 `SIGKILL`；连同 gh 派生的 git / credential helper 等子进程一并结束；分别映射 `GH_TIMEOUT` / `CANCELLED`。
- 输出上限：stdout 超过 1MB 时中止子进程、保留前段并标记 `truncated`；返回文本超过 5 万字符时截断并附提示（结构化结果用 `_truncated` + `preview`）。
- 特殊退出码：`gh pr checks` 在检查失败 / 待处理时仍输出完整 JSON，但退出码为 `1` / `8`；该工具显式接受这两个退出码并解析 JSON，若输出不是 JSON 再按退出码映射为对应错误。
- 错误映射（按 gh 输出，脱敏后附摘要）：
  - 429 / rate limit → `RATE_LIMITED`（等待几分钟，`get_rate_limit` 查额度）；
  - 401 / Bad credentials → `TOKEN_INVALID`（让用户检查 / 更新连接条目的令牌）；
  - 403 / Forbidden / write access → `FORBIDDEN`（scope / 仓库权限提示）；
  - 404 / Could not resolve → `NOT_FOUND`；
  - 422 / Validation Failed → `UNPROCESSABLE`；
  - 409 / conflict / already exists / not mergeable → `CONFLICT`；
  - 网络失败 → `NETWORK`；
  - 其他非零退出 → `GH_COMMAND_FAILED`（带退出码与摘要）；
  - 找不到 gh / 启动失败 → `GH_NOT_FOUND` / `GH_EXEC_FAILED`；
  - 输出非 JSON → `GH_OUTPUT_INVALID`。
- 脱敏：`redactSecrets` 把令牌的原文、URL 编码（大写 / 小写 / 混合大小写 `%hex`，含 `encodeURI` 与双重编码）、逐字符可选的混合形态（每个特殊字符可独立采用原字符 / `%XX` / JSON 反斜杠转义 / `\uXXXX`，覆盖部分 percent 编码回显）、JSON 转义、斜杠转义、`\u002f` 等 Unicode 转义形态替换为 `[REDACTED]`（不区分大小写）。结构化结果在序列化前逐字符串深脱敏（`redactValueDeep`，`defineProperty` 写入避免 `__proto__` 改原型，`WeakSet` 防止循环引用栈溢出），再序列化、再脱敏、最后才截断（避免令牌被截断在 preview 边界留下不完整片段）；连接备注 `note` 先脱敏再截断、再进入工具描述；`tools/list` 与 `INSTRUCTIONS` 返回前再过一次脱敏；`debug()` 日志同样脱敏；`ghJson` 的失败映射也携带 `ctx.secrets`；令牌最短长度 20 字符（`MIN_TOKEN_LENGTH`），过短直接 `TOKEN_INVALID`。

## 5. 工具面（44 个）

只读工具大多数用 `gh --json` 字段投影拿结构化数据（字段以本机 gh 2.89.0 `--help` 为准）；`get_pr_diff` / `get_workflow_execution_logs` 用文本输出；`list_branches` / `list_commits` / `get_commit` / `get_rate_limit` / `read_gh_api` 走 `gh api`（REST）；`get_github_context` 用 `gh --version` + `gh api user`。列表默认 `limit=30`（≤100），分支 / 提交用 `per_page` + `page` 分页；`get_pr_diff` / `get_workflow_execution_logs` 截断输出。参数体积上限：`query` 拼接后 ≤ 8000 字符（`MAX_QUERY_STRING_CHARS`）、`trigger_workflow` 的 `inputs` ≤ 50 键且拼接 ≤ 8000 字符、`list_issues` 的 `search` ≤ 256 字符，超出报 `INVALID_ARGS`（避免 argv 触发 `E2BIG`）。

- 只读（25）：`get_github_context`、`get_repo`、`list_repos`、`search_repos`、`list_issues`、`get_issue`、`search_issues`、`list_prs`、`get_pr`、`get_pr_files`、`get_pr_checks`、`get_pr_diff`、`search_prs`、`search_code`、`list_releases`、`get_release`、`list_workflow_runs`、`get_workflow_execution`、`get_workflow_execution_logs`、`list_workflows`、`list_branches`、`list_commits`、`get_commit`、`get_rate_limit`、`read_gh_api`
- 写入（12）：`create_issue`、`edit_issue`、`add_issue_comment`、`create_pr`、`edit_pr`、`add_pr_comment`、`add_pr_review`、`create_release`、`edit_release`、`trigger_workflow`、`rerun_workflow_run`、`cancel_workflow_run`
- 破坏性（7）：`close_issue`、`delete_issue_comment`、`delete_branch`、`delete_release`、`merge_pr`、`close_pr`、`call_gh_api`

### 5.1 风险分级（宿主 `packages/shared/src/policy/risk.ts`）

- 只读 25 个：注解 `{ readOnlyHint: true, openWorldHint: true }`（全部会访问 GitHub 网络，带 `openWorldHint` 让宿主 egress 确认通道生效），且工具名避开写动词表（如用 `get_workflow_execution` 而非 `get_workflow_run`，`run` 是写动词）。宿主判 `read`（source=annotation）。
- 写入 12 个：显式 `{ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }` → 宿主判 `write`（每次确认）。
- 破坏性 7 个：显式 `{ readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }` → 宿主判 `destructive`（每次确认 + 警示）。
- 测试用 `packages/shared/dist/policy/risk.js` 的 `classifyRiskDetailed` 实测全部 44 个工具档位与预期一致，并校验工具名唯一、总数 ≤ 64。

### 5.2 通用接口与路径守卫（`normalizeApiPath`）

- 只接受 GitHub API **相对路径**（如 `/repos/{owner}/{repo}/issues`）：拒绝完整 URL / 协议相对地址（`http://`、`https://`、`//`），避免指向其他主机；目标主机由连接条目的 `host` / `GH_HOST` 决定。
- 拒绝 `?` / `#` / `;`（在每个解码层检查，含百分号编码 `%3F` / `%23` / `%3B`；查询参数放 `query` 对象，数组按同名重复参数发送）、空白 / 控制字符、反斜杠、编码斜杠 `%2f` / `%5c`、`.` / `..` 路径段（按 `/` 分段判断，含百分号编码、多次编码、NFKC 归一与全角 / 表意句点 `．。｡`）；畸形百分号编码（`%zz`、孤立的 `%`）、overlong / 非法 UTF-8 字节序列（`%c0%ae`）与多层嵌套编码（`%25%252e`、`%%2e%%2e`）直接拒绝（`decodeLayers` 不再遇错静默中断）。正常文件名（`foo..bar`、字面量 `%` 如 `100%25.txt`）不受误伤。校验与发请求使用同一份归一化路径。
- 支持 `{owner}` / `{repo}` 占位符（必须同时传 `repo`），否则报错。
- `call_gh_api` 的 REST body 与 GraphQL 请求都通过 stdin（`--input -`）传 JSON，单请求 ≤ 200000 字符；GET 不允许带 body。
- `read_gh_api` 支持 `paginate: true`（`gh api --paginate`），返回过大时截断。

### 5.3 为什么不开放 `run_gh`

任务给了「开放子命令白名单 vs 不开放」两个选项，本插件选择**不开放 `run_gh`**，理由：

1. `gh` 很多子命令带可读本地文件的参数（`issue create --body-file` / `--template`、`release create --notes-file`、`secret set --env-file` 等），任意子命令入口会让被提示注入的 Bot 把本机文件内容发送到 GitHub，风险过高；
2. `auth` / `config` / `extension` / `alias` / `ssh-key` / `gpg-key` 等本地凭据与扩展管理命令必须屏蔽；
3. 长尾能力已由 `call_gh_api`（任意 REST / GraphQL）与 42 个专用工具覆盖，足够完成日常与罕见操作。

因此插件只按固定子命令调用 gh，`gh auth` / `gh config` / `gh extension` / `gh alias` 等命令在工具面不可达（测试校验工具清单中没有 `run_gh` 且没有可变子命令入口）。

## 6. 测试策略（`test/lib.test.js` + `test/integration.test.js`）

- 假 `gh`：测试在私有临时目录写一个 node 脚本作为可执行 gh（`GITHUB_CONN_GH_PATH` 指向它），按规则文件返回预设 stdout / stderr / 退出码 / 延迟，并把收到的 argv、stdin、关键 env、cwd 追加到日志文件（日志路径由脚本自身目录推导，不依赖子进程环境传参）。
- 单测：主机 / 令牌归一化（含过短令牌拒绝）、令牌脱敏（原文 / URL 编码大小写 / JSON 与斜杠转义 / `\u002f` / 双重编码）、`jsonResult` 先脱敏再截断、主机→鉴权 env 选择、子进程环境重建（剔除继承 `GH_TOKEN` 等）、gh 探测（PATH / 常见路径 / 显式路径）、分支 / 仓库 / SHA / API 路径校验（含畸形 / 多层嵌套编码与编码分隔符对抗用例）、query 总长度上限、输出截断。
- 集成经 `@modelcontextprotocol/sdk` 的 stdio 客户端连构建后的 `server.mjs`，覆盖：44 个工具清单与风险实测、文档一致、连接前缀与多连接隔离、只读 / 写入 / 破坏性的 argv 与 stdin 拼装、选项注入（`--title=--evil` 等）、令牌不出现在 argv、输出与错误的脱敏、环境隔离、主机→`GH_TOKEN` / `GH_ENTERPRISE_TOKEN` 选择、错误映射（401/403/404/422/409/429/网络）、超时、取消、输出截断、找不到 gh 的安装指引、路径守卫（绝对 URL / `..` / `%2e` / `?` / 编码斜杠 / 畸形与多层嵌套编码 / 编码分隔符）；另覆盖：`--json` 字段合法性（假 gh 按静态字段表校验，本机有 gh 时逐条对照 `--help`）、`get_release` 详情映射、小写 / 混合大小写 percent 编码与 `\u002f` / 双重编码回显脱敏、`note` 含令牌时的 `tools/list` 脱敏、`SIGTERM` 清理配置目录、超时终止进程树、截断边界脱敏、构建产物与 cwd 无关；`SIGTERM` / `SIGINT` / 关闭 stdin 时中止在跑的 gh 进程树并清理配置目录。单测覆盖逐字符混合编码脱敏、`redactValueDeep` 的 `__proto__` / 循环引用、超过 8 层多重百分号编码拒绝。

## 7. 已知限制与后续可选项

- 尚未用真实 GitHub 令牌做真机冒烟；自动化测试全部基于假 gh。
- 未提供 Release 附件上传 / gist / Release 资产下载等本地文件相关工具（避免任意本机文件读写面）；长尾可经 `call_gh_api`（小 JSON body）。
- `call_gh_api` 支持 GraphQL，但不解析/校验 GraphQL 内容（mutation 属破坏性档，宿主每次确认）。
- 未实现 `gh` 输出流式展示或分页自动聚合（`read_gh_api` 的 `paginate` 除外）；大响应按 5 万字符 / 1MB 截断。
- Windows 下只探测 `gh.exe`（不执行 `.cmd` 包装 shim），通过 winget / 官方安装包的 `gh.exe` 可直接使用。
- `gh` 自身的 HTTP 客户端可能跟随 3xx 重定向（插件不发 HTTP 请求，无法设为 manual）；Go 默认移除跨域 Authorization，同域 / 子域重定向可能携带令牌，自建 GHES 需自行确认。
- `.kepcup` 归档包含 `test/`、`build.mjs`、`package.json` 与空 `dist/` 目录项（不含凭据）；`build.mjs` 被仓库 eslint 配置（`eslint.config.js`）全局忽略，属已知 lint 例外。
- `GITHUB_CONN_GH_PATH` 可由继承环境指定 gh 可执行文件（开发 / 测试钩子，不进实例表单）；宿主不应向插件进程传递未声明的 `GITHUB_CONN_*` 变量。
- 令牌最短 20 字符；< 4 字符的敏感值不参与脱敏（已被最短长度覆盖）。
