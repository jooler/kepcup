# GitHub 连接

连接你的 **GitHub** 账号，让 Bot 在令牌权限范围内操作仓库、Issue、Pull Request、Release 与 Actions：支持添加**多个 GitHub 连接**条目（一个条目 = 一个 GitHub 账号 / 主机）并分别绑定给不同 Bot；访问令牌只保存在本机密钥库，经环境变量注入子进程，任何工具输出与错误消息都不回显令牌。

- 底层使用**本机 GitHub CLI（gh）**：支持 github.com、GitHub Enterprise Cloud（`*.ghe.com`）与 GitHub Enterprise Server；
- 常用能力提供 **44 个工具**：只读 **25** / 写入 **12** / 破坏性 **7**（含通用接口工具 `read_gh_api` / `call_gh_api`）；
- 覆盖全部 `gh` 常用子命令与任意 REST / GraphQL 接口（`call_gh_api`）；
- 插件**不随包自带 gh**，需要用户在本机自行安装；
- 鉴权**只使用连接条目填写的访问令牌**，不读取、不复用本机 `gh` 的登录态（`~/.config/gh`）。

## 安装前准备

1. **安装 GitHub CLI（gh）**（插件不随包自带，也没有随包二进制）：
   - macOS：`brew install gh`（也支持 `/opt/homebrew/bin`、`/usr/local/bin` 等常见路径自动探测）；
   - Windows：`winget install --id GitHub.cli`（或到 https://cli.github.com 下载安装包）；
   - Linux：见 https://github.com/cli/cli#installation 。
   - 找不到 gh 时所有工具会返回 `GH_NOT_FOUND` 与安装指引；检查本机是否已安装：`gh --version`。
2. **创建访问令牌**（GitHub → Settings → Developer settings → Personal access tokens）：
   - classic token：常用 scope 为 `repo`（仓库读写）、`read:org`（组织）、`workflow`（触发 / 重跑工作流）、`actions:read`（读取 Actions）；只读场景可只勾 `public_repo` / `repo:status` 等。**不要勾选超出需要的权限**。
   - fine-grained token：选择要访问的仓库，按需授予 Issues / Pull requests / Contents / Actions / Releases 等读写权限。
   - 令牌只存放在本机密钥库，不写入设置或日志；建议按最小权限定期轮换。

## 添加连接并绑定给 Bot

1. 安装本插件（本地测试可用 `dist/github-0.1.0.kepcup`）。
2. 打开「扩展中心 → 已安装 → GitHub 连接 → 管理」，点添加条目，每条对应一个 GitHub 连接：
   - **备注**（选填）：如「公司 GitHub」「个人账号」；会显示在 Bot 的工具描述前缀「当前连接：<备注>（<主机>）。」里，多连接时用于确认目标；
   - **主机（选填）**：只有主机名，不带协议 / 路径 / 端口。留空默认 `github.com`；GitHub Enterprise Cloud 填 `acme.ghe.com`；GitHub Enterprise Server 填 `ghe.example.com`；
   - **访问令牌**（必填，敏感字段）：`ghp_...` 或 `github_pat_...` 等；只进本机密钥库。
3. 需要多个连接就添加多个条目；每个条目独立注入令牌、独立配置。
4. 到 Bot 详情展开「插件」卡片，勾选要交给这个 Bot 使用的连接条目（可只绑一个，也可绑多个让 Bot 按备注区分）。

## Bot 怎么用

### 只读（25）

| 工具 | 作用 |
|---|---|
| `get_github_context` | 当前连接备注 / 主机 / 脱敏令牌 / gh 版本 + 当前令牌对应的认证用户与连通性；首次与排障先调用 |
| `get_repo` / `list_repos` / `search_repos` | 仓库详情；用户或组织的仓库列表；搜索仓库 |
| `list_issues` / `get_issue` / `search_issues` | Issue 列表（状态 / 标签 / 指派人 / 搜索语法）、详情（含评论）、跨仓库搜索 |
| `list_prs` / `get_pr` / `get_pr_files` / `get_pr_checks` / `get_pr_diff` / `search_prs` | PR 列表、详情、变更文件、检查状态、diff（可只看文件名）、搜索 PR |
| `search_code` | 搜索 GitHub 代码（返回路径、仓库与片段） |
| `list_releases` / `get_release` | Release 列表与详情（发布说明、附件等） |
| `list_workflow_runs` / `get_workflow_execution` / `get_workflow_execution_logs` / `list_workflows` | Actions 运行列表、运行详情（含 jobs）、日志（可只看失败步骤）、工作流列表 |
| `list_branches` / `list_commits` / `get_commit` | 分支列表、提交列表、提交详情（分页用 `per_page` + `page`） |
| `get_rate_limit` | GitHub API 速率限制与重置时间 |
| `read_gh_api` | 通用只读：GET 任意 GitHub REST 路径（支持 `{owner}/{repo}` 占位符与 `query` 对象） |

### 写入（12）

`create_issue`、`edit_issue`、`add_issue_comment`、`create_pr`、`edit_pr`、`add_pr_comment`、`add_pr_review`、`create_release`、`edit_release`、`trigger_workflow`、`rerun_workflow_run`、`cancel_workflow_run`。

- 写入工具全部显式标注 `readOnlyHint: false`、`destructiveHint: false`，宿主每次确认。
- 正文 / 评论 / 发布说明通过 stdin（`--body-file -` / `--notes-file -`）传入，不占命令行参数、也不经过 shell。
- `create_pr` 省略 `base` 时会先读取仓库默认分支；`trigger_workflow` 的 `inputs` 用 `--raw-field` 以字符串传递（不解释 `@文件` 语法）。

### 破坏性（7）

`close_issue`、`delete_issue_comment`、`delete_branch`、`delete_release`、`merge_pr`、`close_pr`、`call_gh_api`（任意 REST 方法 / GraphQL）。

宿主按工具名与注解做风险分级：只读工具默认免确认；写入每次确认；破坏性工具每次确认并显示警示。插件已用 `packages/shared/dist/policy/risk.js` 实测全部 44 个工具分类（见测试）。

### 通用接口工具

- `read_gh_api`（只读）：GET 任意 GitHub REST 路径，如 `/repos/{owner}/{repo}/contents`、`/orgs/{org}/members`。
- `call_gh_api`（破坏性）：任意 REST 方法（`GET` / `POST` / `PUT` / `PATCH` / `DELETE`）或 GraphQL（`graphql` + `variables`）。
- 路径只能是 GitHub API **相对路径**：不能写完整 URL / 协议相对地址，不能包含 `?` / `#` / `;`（含百分号编码形态；查询参数放 `query` 对象），不能含 `.` / `..` 路径段（含 `%2e`、多次编码、全角句点）、编码斜杠、空白或控制字符；畸形编码、overlong UTF-8（`%c0%ae`）与多层嵌套编码（`%25%252e` 等）直接拒绝；目标主机始终是连接条目的「主机」，不能用参数改主机。
- `query`、`trigger_workflow` 的 `inputs` 与 `list_issues` 的 `search` 有上限（query 拼接后 ≤ 8000 字符；inputs ≤ 50 键且 ≤ 8000 字符；search ≤ 256 字符），避免超出命令行参数上限。
- `call_gh_api` 的 REST 请求体用 `--input -` 从 stdin 传 JSON；GraphQL 同样走 stdin，不经过命令行参数。

## 安全与隔离

- **凭据只进环境变量**：令牌经宿主密钥库注入 `GITHUB_CONN_TOKEN`，再按主机映射为 gh 的 `GH_TOKEN`（github.com / `*.ghe.com`）或 `GH_ENTERPRISE_TOKEN` + `GH_HOST`（自建 GHES）；令牌绝不出现在命令行参数里。
- **不继承本机 gh 环境**：子进程环境只保留基础变量（PATH / HOME / 临时目录等），显式剔除 `GH_*` / `GITHUB_*`；`GH_CONFIG_DIR` 指向插件私有的空临时目录（退出及 SIGINT / SIGTERM / SIGHUP / stdin 关闭时先中止在跑的 gh 进程组，再清理），`cwd` 也是该空目录（避免误用本地 git 仓库上下文）；并设 `GH_PROMPT_DISABLED=1`、`NO_COLOR=1`、`GH_PAGER=cat`、`PAGER=cat`、`GIT_TERMINAL_PROMPT=0` 等非交互变量。
- **不经 shell**：所有 gh 参数以数组传给 `spawn(..., { shell: false })`；用户输入的值用 `--flag=value` 形式，避免被当成选项；搜索词拒绝以 `-` 开头。
- **不暴露任意子命令**：没有 `run_gh` 入口，`gh` 只按固定子命令调用；`auth` / `config` / `extension` / `alias` / `ssh-key` / `gpg-key` 等本地凭据与扩展管理命令一律不可达。原因：`gh` 许多子命令带 `--body-file` / `--template` / `--notes-file` 等可读本地文件的参数，放开任意子命令会把本机文件内容外发到 GitHub；长尾能力统一由 `call_gh_api` 覆盖。
- **输出脱敏**：工具成功返回与错误消息在回传前统一经过 `redactSecrets`：令牌原文、URL 编码（大写 / 小写 / 混合大小写的 `%hex`）、部分字符 percent 编码与其他字符原样的混合形态、`encodeURI` 编码、JSON 转义、斜杠转义、`\u002f` Unicode 转义与双重编码形态都替换为 `[REDACTED]`（匹配不区分大小写）。结构化结果在序列化**之前**逐字符串脱敏、再截断，避免令牌被截断在 preview 边界留下不完整片段；连接备注 `note` 先脱敏再进入工具描述，`tools/list` 返回前再过一次脱敏；调试日志（`GITHUB_CONN_DEBUG=1`）同样脱敏。
- **输出截断与超时**：stdout 上限 1MB（超出即中止子进程并保留前段）、文本上限 5 万字符；单次 gh 命令默认 55 秒超时（宿主上限约 60 秒），超时、取消或服务退出都会终止整个 gh 进程组（POSIX `detached` + `kill(-pid)`；Windows `taskkill /T`），连同 gh 派生的子进程一并结束；服务收到 SIGINT / SIGTERM / SIGHUP 或 stdin 关闭时先中止在跑的 gh 进程并等它们退出，再清理私有配置目录。

## 限制与已知事项

- **不随包自带 gh**：6 平台 gh 二进制解包后约 225MB，超过单条目 200MB 发布门槛；插件只在 PATH 与常见安装目录里查找 gh，找不到返回安装指引。
- **不跟随本机 gh 登录态**：即使本机 `gh auth login` 过，插件也只用连接条目的令牌；`GH_CONFIG_DIR` 是空目录。
- **不自动重试**：429 / 5xx 不循环重试；限流时等几分钟，并用 `get_rate_limit` 查看额度。
- **超时后写操作可能已生效**：55 秒超时中止子进程后，GitHub 侧可能已处理请求；重试前先用只读工具确认。
- **`get_workflow_execution_logs` / `get_pr_diff` 可能很大**：超过上限会截断；优先用 `failed_only` / `name_only`。
- **没有 `run_gh`、没有本地文件上传 / 下载工具**：Release 附件上传、gist 等未做专用工具；需要时可由 `call_gh_api` 走 API（大二进制内容受 200000 字符请求体上限约束），或让用户在本地用 gh 完成。
- **字段名与 gh 版本相关**：工具使用的 `--json` 字段以本机 gh 2.89.0 的 `--help` 为准（测试内置字段表：假 gh 按表校验 `--json`，本机有 gh 时再逐条对照 `--help`）；gh 过旧时部分字段可能不支持，升级 gh 即可。
- **令牌最小长度**：少于 20 个字符视为未正确填写（`TOKEN_INVALID`）；GitHub 令牌实际 ≥ 40 字符，过短的值既可能没复制完整，也无法安全参与脱敏。
- **重定向由 gh 自身处理**：插件不发起 HTTP 请求，无法设置 `redirect: 'manual'`；gh 的 HTTP 客户端可能跟随 3xx（Go 默认移除跨域 `Authorization`，同域 / 子域重定向可能携带令牌）。自建 GHES 请确认其重定向行为。
- **脱敏边界**：覆盖原文与常见编码 / 转义形态；base64 等任意变形不在覆盖范围；< 4 字符的敏感值不参与脱敏（令牌已要求 ≥ 20 字符）。
- **发布包内容**：`.kepcup` 归档包含 `test/`、`build.mjs`、`package.json` 与空 `dist/` 目录项（不含凭据）；`build.mjs` 被仓库 eslint 配置全局忽略，属于已知 lint 例外。
- **`GITHUB_CONN_GH_PATH` 调试变量**：仅供本地调试 / 测试指定 gh 可执行文件路径，不来自实例表单；生产环境不要通过继承环境传入。
- **尚未真机验证**：本版本的全部自动化测试基于假 gh 脚本与隔离环境（不联网）；尚未用真实 GitHub 令牌做真机冒烟。首次安装后建议先用 `get_github_context` 确认连通，再用只读工具查看仓库。

## 本地开发、构建与测试

```sh
cd plugins/mcp-github
node build.mjs                 # 校验清单一致性 + esbuild 单文件 + 生成 mcp/github.mcpb（产物与调用 cwd 无关）
node --test test/lib.test.js test/integration.test.js   # lib + integration 用例，用假 gh，不联网
```

打包 `.kepcup`（仓库根目录执行）：

```sh
node packages/app-validator/dist/cli.js validate plugins/mcp-github
node packages/app-validator/dist/cli.js pack plugins/mcp-github \
  --out plugins/mcp-github/dist/github-0.1.0.kepcup
```

本地安装：KepCup → 扩展中心 → 从本地文件安装 → 选择 `dist/github-0.1.0.kepcup`（本地开发者包会有「未审核」提示）。

- 调试：设置 `GITHUB_CONN_DEBUG=1` 可把 gh 调用摘要写到 stderr（不含令牌）。测试用环境变量（不来自界面配置）：`GITHUB_CONN_GH_PATH` 指定 gh 可执行文件路径、`GITHUB_CONN_TIMEOUT_MS` 覆盖超时时间。
