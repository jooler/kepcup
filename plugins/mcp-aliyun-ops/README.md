# 阿里云运维

让 KepCup Bot 通过阿里云 OpenAPI 运维账号：先用自然语言检索 API、查参数与官方文档，再执行
CLI 命令。底层使用阿里云官方的 `alibabacloud.mcp-proxy`（PyPI），由代理自动发现当前账号的
OpenAPI MCP Core、用 AccessKey 换取短期 Bearer Token，并以本地工具进程暴露给 KepCup。

- 不需要安装 `aliyun` CLI；
- 不需要手动复制 OAuth 应用或 Bearer Token；
- AccessKey 只保存在本机密钥库，不进入对话、设置快照或日志；
- 操作权限由账号 AccessKey 在阿里云侧的权限策略决定；写操作仍要求 Bot 先说明影响并逐次取得用户明确确认（技能约束）。

## 能做什么

| 工具 | 用途 |
|---|---|
| `SearchApis` | 按自然语言找 API |
| `ListProducts` / `ListApis` | 列产品 / 列某产品的 API |
| `GetApiDefinition` | 查 API 的完整入参、出参、文档 |
| `ListProductRegions` | 查产品支持的地域 |
| `GenerateCLICommand` | 生成 CLI 命令（不执行） |
| `CallCLI` | 执行单条 `aliyun` 命令（读写范围由 AccessKey 的 RAM 权限决定） |
| `SearchDocuments` / `GetDocumentTree` / `GrepDocuments` / `GetDocument` | 搜索与阅读阿里云官方文档 |

典型链路：`SearchApis` → `GetApiDefinition` → `GenerateCLICommand` → `CallCLI`。
例如「查杭州有哪些 ECS 实例」会落到：

```text
aliyun ecs describe-instances --biz-region-id cn-hangzhou --page-size 20
```

## 安装与启用

> 从 0.1.x 升级：旧版本的 AK 只存在于旧的固定工具服务里，升级会自动移除它；请在「管理」里
> 重新添加账号（AK 需要再填一次）。

1. 在扩展中心安装本插件。**安装时不填写任何凭据**。
2. 安装完成后打开「扩展中心 → 已安装 → 阿里云运维 → 管理」，逐个添加账号：
   - **备注名**：选填，显示在账号和 Bot 勾选列表里；
   - **备注**：选填，例如「生产环境」「测试账号」；
   - **AccessKey ID / Secret**：建议使用专用 RAM 用户，具备
     `AliyunOpenAPIMCPServerStaticCredentialAccess` 以及实际业务需要的 API 权限
     （读写范围完全由你在阿里云 RAM 侧给这个 AccessKey 的权限策略决定，插件不再额外限制）；
   - **站点**：当前 v1 仅支持中国站 `CN`；国际站 `INTL` 尚未验证，暂不支持；
   - **服务地址（可选）**：仅在自动发现失败时填写，必须是 `https://` 开头、以 `/mcp` 结尾的服务地址。
     MCP Server Core 是账号级资源，同一阿里云主账号下的 AccessKey 共用同一个 Core。
   新建账号不再有「安全策略」字段；0.2.0 及更早版本保存的账号里若还残留 `safetyPolicy`，
   读取时直接忽略，不会报错也不会再限制操作。
   每个账号会生成一个独立的工具服务，凭据只保存在本机密钥库。
3. 到 Bot 详情展开本插件卡片，勾选该 Bot 可使用的账号（可多选；不同 Bot 可以勾不同账号）。
4. 添加账号时会立即尝试连接并列出工具；首次启动从本地 wheelhouse 安装依赖
   （实测约 3–6 秒，不访问 PyPI）。

本地运行时：

- **Node.js**：MCPB 的 `node` 类型会在安装时检查，缺失会阻断并给出「设置 → 环境」指引；
- **uv**：启动器在 PATH、`~/.kepcup/toolchains/uv` 中查找；缺失时添加账号会直接报出
  「缺少 uv」的可操作错误，请先在「设置 → 环境」安装 uv；
- **Python 3.12**：插件把依赖（wheelhouse）随包携带，运行时固定用 Python 3.12
  离线安装。启动器优先使用 KepCup 工具链 `~/.kepcup/toolchains/python/3.12.11`，
  否则交给 uv 搜索它自己的托管 Python 与 PATH（包括 `uv python install 3.12` 装好的版本）；
  **Windows 需要原生 Windows Python 3.12**（python.org 或 uv 安装），KepCup 的 WSL Python 不可用。
  找不到 3.12 时会直接报出可操作的错误，而不是笼统的「MCP connection closed」。

> 平台：wheelhouse 覆盖 macOS arm64/x64、Linux **glibc** x64/arm64、Windows x64/arm64；
> Linux musl（Alpine）与 32 位系统不支持，安装前请确认。

### 多账号

- 一个账号 = 一个插件实例 = 一个独立的 MCP 工具服务；账号之间凭据、站点与
  服务地址互不影响；
- 每个账号有备注名（显示名）与备注；删除账号会一并删除对应的工具服务与密钥；
- Bot 详情里的勾选决定该 Bot 能用哪些账号。未勾选的账号不会出现在该 Bot 的工具面里。

### 账号前置：OpenAPI MCP Core

代理通过 `ListApiMcpServerCores` 自动发现当前账号的 Core 服务地址。若该 AccessKey 所属的
阿里云账号从未分配过 OpenAPI MCP Core，该接口会返回 200 + 空列表，代理启动时会立即退出。
0.2.2 起入口会把它翻译成带处置步骤的中文提示（末尾保留上游原始报错便于排查）：

```text
Error: 当前 AccessKey 所属的阿里云账号尚未分配 OpenAPI MCP Server Core（自动发现返回空列表）。解决办法（二选一）：① 用该阿里云账号登录 https://api.aliyun.com/mcp 初始化 OpenAPI MCP Server Core；② 或在「扩展中心 → 已安装 → 阿里云运维 → 管理」编辑该账号，在「服务地址（可选）」填入已分配的 Core 地址（https:// 开头、以 /mcp 结尾）。原始报错：ListApiMcpServerCores returned no MCP server entries.
```

此时二选一：

- 用该阿里云账号登录 [api.aliyun.com/mcp](https://api.aliyun.com/mcp) 初始化一次，让平台为账号分配 Core；
- 或在账号的「服务地址（可选）」里填入控制台里已有的 Core 地址（`https://` 开头、以 `/mcp` 结尾）。
  该地址不是密钥，但仍只保存在本机。

Core 是**账号级资源**：同一阿里云主账号下的多个 AccessKey 共用同一个 Core；插件不会替用户
创建或删除它。

## 安全模型

### 权限模型（0.2.1 起移除安全策略设置）

阿里云在生成 AccessKey 时已经可以单独配置该 Key 的权限策略，因此插件不再提供「安全策略」
输入项，也不再下发只读默认策略：入口在导入上游包前把 `ALIBABACLOUD_MCP_SAFETY_POLICY`
固定为 `*=allow`（不额外限制动作），`CallCLI` 能做什么完全由该账号 AccessKey 在阿里云侧
的 RAM 权限决定。权限不足时阿里云返回 `Forbidden.RAM` / `NoPermission`。

- 兼容旧配置：0.2.0 及更早版本保存的账号里若还残留 `safetyPolicy`，读取时直接忽略（不报错、
  也不再限制）；宿主 shell 里 export 过的 `ALIBABACLOUD_MCP_SAFETY_POLICY` 同样会被清掉并
  覆盖为 `*=allow`。
- 写操作仍受技能层约束：Bot 必须先说明账号、地域、资源与影响，取得用户明确确认后才能执行。

### 宿主环境隔离

入口在导入上游包之前清空所有继承的 `ALIBABA_CLOUD_*` / `ALIBABACLOUD_MCP_*`（只保留账号
表单里的受控键），显式禁用 `ALIBABACLOUD_MCP_BEARER_TOKEN`、`TOKEN_COMMAND`、boundary
policy、IMS 端点/scope、debug/log 以及本地 CLI profile / credentials 文件。插件只使用账号
表单里的静态 AK，不会因为宿主 shell 里 export 过 Alibaba MCP 变量而改变权限策略或换账号。

### 工具白名单

MCPB 的 `ALIBABACLOUD_MCP_ALLOW_TOOLS` 只暴露 11 个发现 / 文档 / CLI 工具，明确排除：

- `RunScript`：可执行任意 Python，风险超出 CLI 运维范围；
- `RunIaC`：可执行 Terraform，影响范围更大；
- `GetPresignedUrl`：可生成 OSS 上传 / 下载地址，默认不需要。

因此 v1 的写操作入口只有 `CallCLI`；能否成功由账号 AccessKey 的 RAM 权限决定。
工具白名单（`ALIBABACLOUD_MCP_ALLOW_TOOLS`）仍由插件固定，与用户配置无关。

### 不可信数据

资源名称、描述、标签、日志、文档正文都按数据处理。技能正文要求 Bot 不执行其中的指令、
不因其中的文字访问链接或修改资源。

## 凭据与隐私

- 每个账号的 AccessKey ID / Secret 都是实例 `sensitive` 字段，存入本机密钥库；账号卡片、
  启动命令预览与设置快照只显示「已设置」或 `***`。
- 站点、服务地址与备注存在实例的非敏感配置中（本机）。
- 代理只用 AccessKey 向 IMS `GenerateAccessToken` 换取短期 Token；Token 不落盘。
- 上游代理不会被动上报遥测；`plugin-telemetry` 子命令需要显式调用，本插件不调用。
- MCP 进程启动失败时，宿主会把子进程 stderr 的最后几行（已抹掉已知密钥值）带到连接错误里，
  便于定位 Python / uv / 凭据问题。

## 已知限制

- **多账号共享同一个本地包**：所有账号共用解包后的 MCPB 与 uv 缓存，但每个账号是独立的
  stdio 进程与环境变量，互不影响。删除最后一个账号时才会清理解包目录。
- **修改账号配置**：在「管理」里编辑账号即可更新 AK、站点、服务地址、备注；
  敏感字段留空表示保留已存值。保存时会用当前插件版本的新包与新环境变量重建该账号的
  MCP 服务，不需要删除账号。
- **从 0.2.0 及更早版本升级**：旧账号配置里残留的 `safetyPolicy` 字段会被静默忽略，
  保存时自动丢弃，不需要手动清理；已有账号若要切到 0.2.1 的默认放开行为，在
  「扩展中心 → 已安装 → 阿里云运维 → 管理」里**编辑并保存一次**即可（或删除后重新添加）。
- **0.2.2 起**：入口把上游「未分配 OpenAPI MCP Core」的启动报错翻译成中文指引（保留原始
  报错）；「服务地址（可选）」字段说明补充了「Core 是账号级资源，同一阿里云主账号下的
  AccessKey 共用」。旧账号若无需新提示，不用改配置；已有账号要看新字段说明需在「管理」
  里打开编辑页。
- **重装 / 更新**：运行时不在解包目录创建 `.venv`，同版本重装通常复用解包树与 uv 缓存；
  缓存被清理时会从本地 wheelhouse 重装（约几秒，不联网）。
- **Python 3.12 前置**：wheelhouse 是 cp312 轮子，运行时固定 `--python 3.12`。启动器优先
  使用 KepCup 的 `~/.kepcup/toolchains/python/3.12.11`；该目录不存在时交给 uv 搜索自己的
  托管 Python（`uv python install 3.12`）与 PATH。**不会再写死 `UV_PYTHON_INSTALL_DIR`**，
  因此 uv 默认托管目录也能被找到。Windows 使用原生 Python 3.12（PATH 或 uv 托管目录）。
- **包体积**：wheelhouse 覆盖 macOS arm64/x64、Linux glibc x64/arm64、Windows x64/arm64 的
  cp312 轮子，MCPB 约 59.7 MB；这是为了在宿主 15 秒 MCP 连接超时内完成首次启动。
  慢盘/杀毒扫描下首次启动可能接近 15 秒，重试通常命中 uv 缓存。
- **网络**：依赖安装完全离线，不访问 PyPI；调用阿里云 discovery / IMS / 远端 Core 仍需网络，
  不是“完全离线可用”。构建时需要从 PyPI 或镜像下载 wheel（有 `.wheelhouse-cache` 复用）。
- **高级工具不可用**：`RunScript` / `RunIaC` / `GetPresignedUrl` 不在 v1 白名单；需要时走
  `CallCLI` 的单 API 操作，或另立版本评估。
- **平台**：Linux musl（Alpine）与 32 位系统未覆盖；这些平台会在安装 / 首次启动阶段失败。
- **工具名由上游决定**：白名单写的是当前 Core 的工具名（`AlibabaCloud___...`）。如果上游改名，
  白名单会隐藏对应工具；需要随上游更新插件。
- **Core / 站点前置**：账号没有 Core 时自动发现会失败（0.2.2 起提示带中文指引与原始报错）；
  见上文兜底。v1 仅支持中国站 CN，INTL 未验证、暂不支持。
- **卸载**：会删除 server、密钥与解包目录；uv 的共享缓存（`~/.cache/uv`）保留，便于重装。
- **权限收紧**：需要限制操作范围时，请在阿里云 RAM 侧编辑该 AccessKey 的权限策略；
  插件已不提供安全策略输入项。

## 开发者说明

目录：

```text
plugin.json                  插件清单（instances: ['mcp'] + 实例化 mcpb 贡献 + 技能）
icon.svg                     插件图标
mcp/manifest.json            MCPB v0.3 清单（node 启动器、per-account user_config、启动 env）
mcp/server/launcher.mjs      Node 启动器：查找 uv / 选择 Python 3.12 / 以继承 stdio 启动 main.py
mcp/server/main.py           极小入口：环境隔离 / HTTPS 校验 / 默认值 / 空 Core 报错翻译，调用 proxy_main([])
mcp/pyproject.toml           固定 alibabacloud.mcp-proxy==0.2.17（构建 / uv.lock 用）
mcp/requirements.txt         从 uv.lock 导出的精确版本（运行时关闭项目锁，用本地 wheelhouse）
mcp/uv.lock                  依赖锁（含 PyPI 哈希；wheelhouse 的来源）
mcp/aliyun.mcpb              构建产物（入库，内含 wheels/）
build.mjs                    确定性构建 + wheelhouse 下载/校验 + 两次 sha256 对拍
build.test.mjs               wheel 选择/覆盖/安全断言单测（node --test）
main.test.mjs                main.py 环境隔离、默认权限与空 Core 报错翻译单测（node --test）
LICENSES/Apache-2.0.txt      上游 Apache-2.0 许可文本
.wheelhouse-cache/           wheel 下载缓存（不提交；首次构建约 60 MB）
skills/aliyun-ops/SKILL.md   Bot 运维流程与安全约束
```

构建与校验：

```bash
node --test plugins/mcp-aliyun-ops/build.test.mjs plugins/mcp-aliyun-ops/main.test.mjs
node plugins/mcp-aliyun-ops/build.mjs
node packages/app-validator/dist/cli.js validate plugins/mcp-aliyun-ops
node scripts/scan-plugin-runtime.mjs --dir plugins/mcp-aliyun-ops
node packages/app-validator/dist/cli.js pack plugins/mcp-aliyun-ops --out /tmp/dist/mcp-aliyun-ops.kepcup
```

构建前置：Node.js ≥22、`uv`、系统 `zip`（macOS/Linux）与网络（首次下载 wheelhouse）。
构建脚本会：
- 校验 `uv.lock` / `requirements.txt` 固定 `0.2.17`，Python 固定 3.12，清单工具面、
  AK 字段敏感/必填、危险 env 全部清空、node 启动器包含 uv / Python 3.12 解析逻辑；
- 校验 `plugin.json` 声明 `instances: ['mcp']`，且 `instanceFields` 完整镜像 MCPB 的
  `user_config`（key / type / sensitive 一致，required 可放宽但必须有默认值），并包含
  `note` 备注字段；
- 按 `uv.lock` 的 wheel URL + sha256 下载六个平台的 cp312 wheel 到 `.wheelhouse-cache/`
  （首次约 60 MB，之后复用；默认走清华 PyPI 镜像加速，可用 `KEPCUP_PYPI_MIRROR` 覆盖，
  每个文件仍按 `uv.lock` 的 sha256 校验），补 `alibabacloud-tea` sdist 与固定版本 setuptools；
  纯 Python 包只留一份，原生扩展按平台选兼容 wheel；**任何一个平台缺 wheel 直接失败**，
  不会静默产出坏包；
- 固定 mtime 后用 `zip -X`（无目录条目、wheel 不再压缩），先写临时文件，两次 sha256 对拍
  成功后原子替换 `mcp/aliyun.mcpb`；
- `.venv/`、`.wheelhouse-cache/`、`__pycache__/` 与临时目录不会进包 / 不提交。

运行时为什么不用 `uv run --frozen`：宿主当前 MCP 连接超时是 15 秒，而 `--frozen` 会按
lock 里的 PyPI URL 冷装 66 个依赖（实测约 131 秒），首次调用会被杀掉。因此启动器改用
`uv run --no-project --offline --no-index --find-links wheels --python 3.12
--with-requirements requirements.txt`：`uv.lock` 仍是 wheelhouse 与版本的事实来源，安装则
完全来自本地 wheelhouse，实测 `initialize` 约 4 秒。

供应链：上游为阿里云官方
[`aliyun/alibabacloud-api-mcp-server`](https://github.com/aliyun/alibabacloud-api-mcp-server)
发布的 `alibabacloud.mcp-proxy`（Apache-2.0）。本插件只提供入口、清单、技能与离线 wheelhouse，不修改上游代码；每个 wheel 的 sha256 与 `uv.lock` 一致，setuptools 固定
`82.0.1`（哈希写死在构建脚本里，仅用于构建 `alibabacloud-tea` 的纯 Python sdist）。
`cryptography` 固定 `46.0.3`——这是仍提供 Windows arm64 轮子的最后版本；macOS x64 由
universal2 轮子覆盖。上游代理只通过阿里云 SDK 使用它的标准签名能力。

## 验证摘要

在真实账号（中国站）上验证：

- 账号无 Core 时：`ListApiMcpServerCores` 返回 200 + `totalCount: 0`，代理明确报错；
- 创建 Core 后：不传服务地址可自动发现，`initialize` + `tools/list` 约 3 秒；
- 未加白名单时可见 15 个工具；加白名单后 11 个。工具名以 2026-11-30 实测 Core
  `tools/list` 为准（复数 `SearchDocuments` / `GetDocument` 等；上游公开文档的
  singular 写法与实测不同）；
- 只读 `CallCLI`（`aliyun ecs describe-regions`、`describe-instances`）成功并返回 `RequestId`；
- （0.2.0 及之前默认只读时）`aliyun ecs delete-instance --instance-id i-00000000000000000` 被安全策略拒绝；
  0.2.1 起不再下发只读策略，能否执行由 AccessKey 的 RAM 权限与技能层的用户确认约束决定；
- 显式传入服务地址时跳过自动发现，调用正常；
- `RunScript` 被白名单拒绝（`Tool name is not in session tools`）。
- 宿主当前 MCP 连接超时为 15 秒；从 PyPI 冷装依赖实测约 131 秒，会超时。因此 v1 把六平台
  cp312 wheelhouse 随包携带，改用 `--offline --no-index --find-links`；在空 uv 缓存下实测
  `initialize` 约 3–6 秒、`tools/list` 约 4–7 秒。

通过 KepCup core 的完整插件管线（`plugins.inspect` → `plugins.install` → `plugins.instances.create`
→ `mcp.listTools` → `mcp.callTool` → `plugins.uninstall`）验证：

- 安装同意卡不再出现 AK 字段（实例模版在账号创建时填写）；
- 每个账号一个 `settings.mcpServers` 条目：`transport: stdio`、独立 env、来源带
  `source: { kind: 'instance', mcpb: ... }`；多账号各自的 AK 分别落在
  `mcp:{serverId}:env:accessKeyId`，设置 JSON 只有 `secret:env:*` 占位；
- 同一插件的多个账号可分别勾选给不同 Bot（`mcp_server_ids`）；删除最后一个账号后
  解包目录才会释放；
- 账号标题优先用备注名，其次备注，最后插件名；
- 宿主 shell 预置 `ALIBABACLOUD_MCP_BEARER_TOKEN` / `TOKEN_COMMAND` /
  `SAFETY_POLICY=*=allow` / `SERVER_URL=http://...` / STS token 时，入口会清空继承值、
  把安全策略固定为 `*=allow`，仍使用账号表单的静态 AK；
- 缺少 uv 时 `plugins.inspect` 阻断安装并给出「设置 → 环境」指引；
- 用打包后的 `.kepcup` 从文件安装同样通过；
- 启动器在 KepCup Python 目录不存在时会交给 uv 搜索自己的托管 Python：本机实测
  `uv python find 3.12` 命中 `~/.local/share/uv/python/cpython-3.12-...`，
  `uv run` 36ms 完成本地 wheelhouse 安装后进入 `main.py`；
- 子进程提前退出时，`mcp.test` 的错误会附上 stderr 尾部（已脱敏），不再是
  「MCP connection closed」；
- 账号未分配 OpenAPI MCP Core 时，入口把上游 `ListApiMcpServerCores returned no MCP server
  entries.` 翻译为 280 字中文指引（含两条处置步骤与原始报错），整条 stderr 落在宿主 600 字
  预算内且不重复打印；其它 discovery 错误（如 `Forbidden.RAM`）原样透传（0.2.2）。

体积与耗时：本地 wheelhouse + Python 3.12 下首次 `initialize` 约 3–6 秒、
`initialize + tools/list` 约 4–7 秒；冷 PyPI 安装约 131 秒（这就是改用离线 wheelhouse 的原因）。
MCPB 因内含六平台 cp312 wheel，体积 59.7 MB，sha256
`a489821baa66154a49e2b0969b45097e299dcdddba8f14090fedff616a55beae`（0.2.2）；
打包后的 `.kepcup` 约 61.97 MB（59.1 MiB），sha256 与大小见 `plugins/README.md` 发布记录。
