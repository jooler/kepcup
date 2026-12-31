# 如何创建一个 KepCup 插件（从零到上架）

本文是插件创建的**唯一完整指南**：前半是动手路线图（按真实插件 `plugins/skill-mineru-api` 的
开发过程整理，覆盖 90% 的新建场景），后半是规范性参考（2026-11 自 docs/guides/write-a-plugin.md
合并而来，含清单 schema 与每类贡献的完整契约，并补齐能力模型 D124 与执行型 D125）。
读完本文（不需要读 KepCup 源码）你应该能写出、校验、打包、本地安装并发布一个含配置与
实例能力的插件。

**前提**：本机有 Node.js ≥ 22.19；`kepcup-app` CLI 在 KepCup 仓库的 `packages/app-validator`
（`node packages/app-validator/dist/cli.js --help`）。

> 本文与实现逐条对齐（2026-11-29 核对，覆盖至 D125 插件运行时）。设计沿革见
> [design/51-plugin-system.md](../docs/design/51-plugin-system.md)（贡献-实例-注入模型）、
> [60](../docs/design/60-capability-model-plugins.md)（能力模型 D124）、
> [61](../docs/design/61-plugin-runtime-platform.md)（运行时平台 D125）；本文与设计文档冲突时以本文为准。

---

## 0. 先选形态

| 形态 | 清单声明 | 内容 | 适用 |
|---|---|---|---|
| 技能 | `contributions.skills` | `skills/<name>/SKILL.md`（可带 requirements.txt） | 教 Bot 做某类事的流程知识 |
| 连接器 | `contributions.connectors` | `connectors/<slug>/server.json` + OAuth | 接入外部应用账号 |
| 工具（MCP） | `contributions.mcp` | 内嵌 MCPB / 远端 http（可做实例模版） | 外部 MCP 服务 |
| 邮件 / IM | `instances` + 恰一份对应贡献 | 实例供给（账号由用户添加） | 厂商邮箱 / IM 通道 |
| 能力模型·数据型（D124） | `instances:['capability-model']` + `contributions.capabilityModels`（条目带 `engine`） | 纯数据条目，引擎住 core | 嵌入 / TTS / ASR / 多模态厂商条目（image / video 现在也走插件条目） |
| 执行型（D125） | 同上，但条目**不填 `engine`** + `runtime` 段 | esbuild 打包的 `dist/main.js`，逻辑在插件代码里 | 值得带代码的生成能力（如文生图） |

目录命名：`plugins/skill-<id>` / `connector-<slug>` / `mail-<id>` / `im-<id>` / `mcp-<slug>`；
能力模型插件用厂商名（`dashscope`、`volcengine-ark`）。插件 id：官方新包用 `io.kepcup/<名>`
（市场首批 18 包的历史前缀 `app.kepcup`）；`com.kepcup` / `local.kepcup` 是保留命名空间。

---

## 1. 概念：贡献 / 实例 / 配置三分

**插件 = 声明式贡献包。** 声明式插件（技能 / 连接 / MCPB / 邮件 / IM / 数据型能力模型）
包里没有任何可执行入口：宿主进程**绝不**加载、执行包内代码（没有 `import` / `require` /
`vm` / `eval` / `Worker`）。需要本地执行的能力只能以**内嵌 MCPB**（`.mcpb`，由宿主的 MCP
安装器解包运行）提供；需要 OAuth 的远端服务做成**连接**贡献；无需认证的公网 MCP 用
**http 工具**贡献；邮箱 / IM / 能力模型账号做成**实例供给规范**。唯一例外是 D125 执行型
插件：`runtime` 段携带 esbuild 单文件代码，但跑在宿主 fork 的子进程里、受静态扫描与
白名单围栏约束（§4.7）。

### 1.1 能力类型

一个插件可同时携带六类贡献（每类数量有上限，见 §3.2）：

| 能力类型 | kind id | 用户界面叫它 | 落地方式 |
|---|---|---|---|
| 技能 | `skill` | 技能 | 安装即注入 Bot 的技能库（`plugin://` 来源标记） |
| 连接 | `connector` | 连接 | 进连接目录；用户逐账号连接（OAuth） |
| 工具 | `mcp` | 工具 | 内嵌 MCPB 解包运行，或登记远端 http server（可实例化） |
| 邮件 | `mail` | 邮件 | 实例供给规范：用户在插件卡上添加邮箱账号 |
| 即时通讯 | `im` | 即时通讯 / IM 账号 | 实例供给规范：用户扫码 / 填表添加 IM 账号（D107，设计 54） |
| 能力模型 | `capability-model` | 模型条目 / 厂商账号 | 实例供给规范：数据条目（D124）或执行型条目（D125） |

能力类型本身可扩展（注册表机制，附录 B）；`format_version` 不因此变化。

### 1.2 贡献、实例、插件配置——三分

| | 谁创建 | 何时存在 | 值存哪里 |
|---|---|---|---|
| **贡献**（contribution） | 插件作者，写在清单里 | 安装即落地 | 技能库 / 连接目录 / MCP 设置 / 邮件账本行 |
| **实例**（instance） | 用户在插件卡「添加」 | 用户创建，卸载级联删除 | 非敏感值 → `plugin_instances` 表；敏感值 → secrets |
| **插件配置**（config） | 用户在插件卡「设置」 | 安装后随时 | 非敏感值 → `plugins.config_json`；敏感值 → secrets |

- 实例与配置的**表单都由清单声明的字段 schema 自动构建**（`config.fields` 与
  `instanceFields`，字段 schema 见 §3.3）——宿主生成 UI，开发者不写界面。
- 敏感值（`sensitive: true`）只进 secrets，永不出现在任何列表 / 快照 / 审计里；编辑表单
  显示「已设置」占位，留空提交 = 保留已存值。
- 实例的典型形态是邮箱 / IM 账号 / 厂商模型账号：一个插件可添加多个账号，账号跟人走而
  不跟 Bot 走，绑定到哪些 Bot 由用户决定。`instances: ['mcp']` 已开放（P4-M2）：http 工具
  模版从固定投影变成实例供给规范，用户逐实例粘贴端点与凭据（§4.3）。
- **卸载插件 = 级联删除其全部实例**（先拆领域数据——如邮箱账号——再删行），卸载确认会明示。

### 1.3 信任分级与来源定级

| 来源 | 分级 | 用户会看到什么 |
|---|---|---|
| 本地安装（文件 / 文件夹） | `developer` | 「未审核」警示；连接器工具逐次确认、无持续授权；工具 server 标 developer |
| 自托管市场 | 最高 `community` | 自托管索引的签名与用户登记的公钥决定信任 |
| 官方市场 | `verified` / `community` | 索引里的策展分级；权限扩大时更新要重新同意 |

分级（tier）是**策展 / 来源元数据**，清单里写 `tier`、`permissions` 之类字段会被直接拒绝
（清单是 strict schema，§3）——权限永远从贡献内容推导，不采信包自述。

### 1.4 安装管线（市场与本地同一条）

校验（清单 strict schema + 包结构 + 各贡献校验）→ **同意卡**（用户看到推导出的权限：
技能清单、连接主机与 OAuth 范围、MCPB 启动命令 / 运行时 / sha256 / 必填配置、邮件 / IM
能力概述、模型条目清单）→ 落盘（内容寻址目录 `{pluginsDir}/{ns}/{name}@{version}`）→
登记（账本先行，可回滚）→ 投影（按能力类型写进既有服务）。卸载按反序回滚；更新按能力
类型逐个迁移并保留用户状态。
安装成功后宿主会弹「接入引导」：**插件的能力不会自动生效**——需要在 Bot 详情或项目组设置的
「插件」区块里**添加**它（右上角 `+`，或安装引导里的「立即添加到 Bot」快捷方式），对应 Bot
才能使用。Bot 详情只列已添加的插件，未添加的插件其技能、工具与账号对它不可见。

---

## 2. 最小骨架

两种起步方式：

- **从零本地插件**：`node packages/app-validator/dist/cli.js init plugin ./my-plugin --id
  io.github.alice/my-plugin` 生成 4 个文件：`plugin.json`（含一个示例 config 字段）、
  `README.md`、占位 `icon.svg`、`skills/hello/SKILL.md`（另有 `--name` / `--force` 参数）。
- **官方仓库插件**（`plugins/` 目录）：按下表五件套准备。`NOTICE.md` 是本仓库约定
  （vendored 逐字引入必须写明上游锚点；原创写一句来源声明），init 骨架不含它。

```
plugins/my-plugin/
  plugin.json      # 清单（strict schema——拼错 / 多写任何未声明字段都会被拒）
  icon.svg         # 必须有；进市场索引的图标 ≤64 KiB（本地安装上限 256 KiB）
  README.md        # 插件详情页展示
  NOTICE.md        # 来源声明：vendored 逐字引入（AGPL 等）必须写明锚点；原创写一句声明
  skills/my-skill/SKILL.md
```

`plugin.json` 必填：`format_version: 1`、`id`、`name`、`version`（semver）、`icon`、`usage`
（**启用说明**——启用后还要做什么才能用，运行 30 秒后宿主会把它连同状态发给 Bot）、
`engines.kepcup`（用到 strict schema 新字段时必须抬到携带该字段的宿主版本，否则旧客户端
先看到可更新、下载后清单解析失败）。完整字段与约束见 §3。

frontmatter 规则：`SKILL.md` 必须以 `---` 块开头，`name:` 与目录同名（小写连字符）、
`description:` ≤1024 字符且**写清楚何时该用**（Bot 靠它做触发判断）。

---

## 3. `plugin.json` 参考

### 3.1 完整示例

```jsonc
{
  "format_version": 1,
  "id": "io.github.alice/doc-tools",
  "name": "文档工具集",
  "icon": "icon.svg",
  "version": "1.2.0",
  "description": "处理 Markdown / DOCX 的技能与工具",
  "usage": "启用后还需要连接账号：在扩展中心完成 Acme 授权，并在 Bot 详情展开插件卡片勾选绑定该账号；邮件能力还需要在插件卡「管理」里添加邮箱账号并绑定，Bot 才能使用。",
  "author": { "name": "Alice", "url": "https://alice.example" },
  "homepage": "https://github.com/alice/doc-tools",
  "engines": { "kepcup": ">=0.5.7" },
  "platforms": ["darwin", "win32", "linux"],   // 缺省 = 全平台
  "config": {
    "fields": [
      { "key": "defaultRepo", "type": "string", "title": "默认仓库",
        "description": "形如 owner/name", "required": false }
    ]
  },
  "instances": ["mail"],                        // 仅与邮件贡献搭配（见 §3.2）
  "contributions": {
    "skills":     [{ "dir": "skills/hello" }],
    "connectors": [{ "file": "connectors/acme/server.json" }],
    "mcp": [
      { "id": "echo", "kind": "mcpb", "file": "mcp/echo.mcpb", "name": "Echo", "description": "…" },
      { "id": "docs", "kind": "http", "url": "https://mcp.example.com/mcp", "description": "…" }
    ],
    "mail": [
      {
        "id": "fastmail",
        "label": "Fastmail",
        "imap": { "host": "imap.fastmail.com", "port": 993, "secure": "ssl" },
        "smtp": { "host": "smtp.fastmail.com", "port": 465, "secure": "ssl" },
        "defaultMode": "auto",
        "defaultPollSec": 300,
        "helpUrl": "https://www.fastmail.help/"
      }
    ]
  }
}
```

### 3.2 顶层字段表

| 字段 | 类型 | 必填 | 约束 |
|---|---|---|---|
| `format_version` | `1` | ✔ | 目前只能是 `1`（可加性契约见 §7.2） |
| `id` | string | ✔ | `{命名空间}/{名字}`：`/^[A-Za-z0-9][A-Za-z0-9.-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/`，3–200 字符（命名空间段可含点，多段反向域名可用）；同时是插件主键，同一 id 不能跨来源并存；`com.kepcup` / `local.kepcup` 是保留命名空间（小写比对） |
| `name` | string | ✔ | 1–100 字符，市场与卡片标题 |
| `icon` | string | ✔（市场发布） | 包内相对路径，必须是 `.svg` 或 `.png`（≤256 KiB；进入市场索引的图标需 ≤64 KiB）。插件列表、Bot 详情、扩展中心与**市场卡片**都显示它；缺省时宿主显示**默认图标**，`validate` 报 error，市场发布不允许缺图标（见 §3.4） |
| `version` | string | ✔ | semver（`1.2.0`、可带 `-beta.1` / `+build`）；≤64 字符 |
| `description` | string | 建议 | ≤1000 字符；用户在同意卡与市场卡看到的第一句话 |
| `usage` | string | ✔ | ≤500 字符，**启用说明**：启用之后还需要做什么才能用（「启用即可使用」/「需要连接账号」/「需要先添加账号再勾选绑定」）。用户在 Bot 详情操作插件 30 秒后，宿主会把操作状态连同这句话发给 Bot，由它决定是否提醒用户补做遗漏步骤；见 §3.5。新安装 / 发布必填（`validate` 与签名脚本拒绝空值）；2026-11-03 之前安装的旧版本清单允许缺省（回落空串）以便更新 |
| `author` | `{ name, url? }` | 建议 | `url` 必须是 https；帮助用户判断来源 |
| `homepage` | string | 建议 | https URL，≤500 字符 |
| `engines` | `{ kepcup }` | 依赖新字段时必填 | semver 范围（如 `">=0.5.7"`；当前应用版本以 `apps/desktop/package.json` 为准）；开发版宿主（`0.0.0`）跳过该检查。**清单用到旧宿主不认识的新字段（如 `usage`）时必须抬高下限**，否则旧客户端会先看到「可更新」再在解析阶段失败 |
| `platforms` | `['darwin'\|'win32'\|'linux']` | | 缺省 = 全平台；不匹配则拒绝安装（`PLUGIN_INCOMPATIBLE`） |
| `config` | `{ fields: PluginField[] }` | | ≤32 个字段，key 查重；见 §3.3 |
| `instances` | `['mail'\|'mcp'\|'im'\|'capability-model']` | | ≤4 个、去重；声明哪些**纯实例能力**（§1.2） |
| `runtime` | `{ entry, hostApi, network?, instanceFields?, timeouts?, maxConcurrent? }` | 执行型必配 | D125 执行型插件段：entry 是 esbuild 单文件 ESM；声明 runtime 就必须至少一条执行型可消费贡献（条目不填 `engine`）；见 §4.7 |
| `contributions` | object | 见下 | 六类贡献数组；可整体省略（纯实例插件） |

- 清单必须**「至少一类贡献或 instances 其一」**；纯实例插件（只有 `instances`，如 mcp
  通用模版插件）合法。
- 每类贡献数量上限：技能 50、连接 20、工具 10、邮件 10、IM 10、能力模型条目 32——但
  **邮件贡献实际只能 1 份**（必须与 `instances: ['mail']` 配对，见下）、IM 贡献同样 ≤1 份
  且与 `instances: ['im']` **双向配对**（schema 强制）；`capabilityModels` 条目 >0 必须伴随
  `instances: ['capability-model']`（反向不强制）。
- 邮件贡献的配对约束（schema 强制）：**邮件贡献 ≤1 份**且必须伴随 `instances: ['mail']`；
  反过来 `instances: ['mail']` 必须伴随一份邮件贡献（否则实例表单永远无法满足创建）。
- 清单 ≤ 64KB；`.kepcup` 上限 512MB / 解包 500MB / 条目 20,000 / 单文件 200MB；不支持 ZIP64
  与加密。清单是 strict schema：**拼错 / 多写任何未声明字段（包括 `tier` / `permissions`）
  都会被拒绝**。
- 包内 `dir` / `file` 一律是**相对 POSIX 路径**：非空、≤300 字符、不以 `/` 开头、无反斜杠 /
  冒号 / 控制字符、任何一段都不能是空 / `.` / `..`；包内不允许符号链接。
- 各贡献条目的 `id`（`mcp[]` / `mail[]` / `im[]` / `capabilityModels[]`）共用同一规则
  `[a-z0-9][a-z0-9-]{0,31}`，包内查重。mcp 贡献 id 参与 server id 推导（§4.3），更新前后
  保持不变才能保住用户的工具审批 / 锁定。
- 技能展示字段（`displayName` / `summary` / `icon` / `section` / `tryIt` / `version` /
  `vendored`）只给内置插件用，第三方插件可省略，界面回落到 `SKILL.md` 的 `name` /
  `description`。
- 包根 `README.md`：建议提供，插件详情页展示。`icon` 声明的文件在包内任意安全相对路径
  （推荐放包根 `icon.svg` / `icon.png`）；连接器插件可以直接指向已有的
  `connectors/<slug>/<slug>.svg`，不必再复制一份。

### 3.3 字段 schema（`PluginField`）——config、实例、MCPB、runtime 共用

`config.fields`、各处 `instanceFields`（邮件 / IM / MCP 模版 / runtime）、MCPB `user_config`
共用同一套字段 schema 与同一套自动表单。全字段：

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `key` | string | ✔ | `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`；同一字段集内查重 |
| `type` | string | ✔ | `string` \| `number` \| `boolean` \| `directory` \| `file` |
| `title` | string | ✔ | 1–200 字符，表单标签（给用户看的字段名） |
| `description` | string | | ≤2000 字符，表单下的辅助说明 |
| `required` | bool | | 缺省 `false`；保存时必填项必须有值（提交值 / 已存敏感值） |
| `sensitive` | bool | | 缺省 `false`；`true` = 只进 secrets，回显只给「已设置」占位 |
| `masked` | bool | | 缺省 `false`；非敏感字符串的掩码回显——`-` 及其之前 + 6 个 `*` + 末 4 位，设置表单眼睛按钮切换明文（值仍存 config_json，可随时保存）；仅 `type: "string"` 且 `multiple: false` 合法（schema 强制）；`sensitive: true` 时忽略 |
| `env` | string | | 大写 env 名（`^[A-Z][A-Z0-9_]{0,63}$`）；声明后该字段值注入为 Bot 任务沙箱的同名环境变量——非敏感取 config_json、敏感取 secrets 解密，值登记进 secrets redact 名单（任何输出回显变 `[REDACTED]`）。仅 `config.fields` 语义有效（instanceFields 多实例同名冲突、MCPB user_config 自带 `secret:env:{key}` 占位，均不注入）。保留名黑名单在 schema 层直接拒绝：`PATH` / `NODE_OPTIONS` / `BASH_ENV` 等 30 个精确名 + `LC_` / `LD_` / `DYLD_` / `GIT_` / `NPM_CONFIG_` / `PIP_` / `AWS_` 前缀 |
| `multiple` | bool | | 缺省 `false`；`true` = 值是数组（表单渲染为多行文本，每行一个） |
| `default` | 标量 / 标量数组 | | 语义分场景，**见下框** |
| `min` / `max` | number | | 仅 `type: "number"`：值域约束（保存时校验，也随安全投影进表单） |

> **`default` 的确切语义（最容易理解错的地方）**
>
> - **插件 `config` 与实例字段**：`default` **不会**预填表单、**不会**物化进
>   `config_json`。它只参与必填判定：字段留空 + 声明了 default = 合法（不算缺必填）。
>   将来读取该配置的运行时消费方（能力类型适配器 / materializer）**必须自己回退清单里的
>   default**——宿主不代劳、不落库。宿主校验器会检查 default 与 `type` / `min` / `max`
>   一致（不一致给 warning）。
> - **MCPB `user_config`**：`default` 会在**安装表单里预填**并随安装提交生效（场景不同）。
> - **任何 `sensitive: true` 的字段都不要声明 default**（校验器警告）：敏感值只能来自用户
>   输入并落到 secrets，manifest 里的「默认密码」既不安全也永远不会被读取。

> **config 的运行时消费方（重要预期管理）**：当前版本里，config 值的**自动**消费随能力类型
> 适配器落地（例如未来邮件适配器读「轮询间隔」）。**技能贡献没有运行时 config 读取路径**——
> 宿主不会把 config 值注入技能正文；Bot 也读不到 `plugins.config.get`（agent 工具面没有
> RPC 工具，`~/.kepcup` 数据目录在沙箱是 denyRead 红线）。技能插件声明 config 时，请在
> `SKILL.md` 里指示 Bot「若配置了 X 则…，否则向用户确认」。声明 config 仍然有意义：它给
> 用户一个稳定的设置入口与存储，并且有两条正式消费通路（详见 §5）——
> ① **字段声明 `env` 时**，宿主把值逐命令注入为 Bot 任务沙箱的同名环境变量（值只被
>    shell 展开、登记 redact 名单，模型上下文只见 `$VAR` 字面量）——这是技能类插件使用
>    API Key 的正式通路，`SKILL.md` 直接引用 `$VAR` 并在缺失时引导用户去设置卡保存
>    （实例：`plugins/skill-mineru-api` 的 `MINERU_TOKEN`）；
> ② 声明 config 的技能插件，扩展中心插件卡会与其他插件一样给出「管理」按钮（进插件
>    设置页，与 ⋮ 菜单「设置…」同落点）——技能类插件原本没有「管理」入口。

**宿主自动表单的渲染对照**（开发者据此预期 UI）：

| 字段声明 | 渲染 | 校验 |
|---|---|---|
| `string` | 单行文本框 | 长度 ≤10000 |
| `number` | 数字输入 | 整数性由消费方定；`min` / `max` 保存时校验 |
| `boolean` | 复选框 | 恒视为已填 |
| `directory` / `file` | 本机路径选择器 | 宿主**只当字符串存储，不做存在性 / 安全校验**——消费该值的适配器 / materializer 负责路径校验（存在性、可读性、沙箱白名单） |
| `multiple: true` | 多行文本（每行一个值） | 每个值按 `type` 校验 |
| `sensitive: true` | 密码框；已保存显示占位 | 留空提交 = 保留已存 secret；必填敏感字段无已存值则拒绝 |

### 3.4 插件图标（市场插件必须有自己的图标）

插件是用户看到的一个**实体**，市场卡片、已安装列表、添加弹框与 Bot 详情都只以插件为
单位展示，因此每个提交到市场的插件都必须有能代表自己的图标：

- 在 `plugin.json` 里写 `"icon": "icon.svg"`（或 `.png`），文件放进包里；建议 64×64 或
  更大、正方形、透明或纯色背景，避免小尺寸下糊成一团。
- 支持 `.svg` / `.png`，单文件 ≤256 KiB；宿主按扩展名与文件头校验，读不到 / 格式不对 /
  超限都回落到**默认图标**（拼图），不会阻断安装，但 `validate` 会报 error。
- **没有 `icon` 的插件不能提交到市场**：`validate` 的 `plugin.icon` 直接报 error。运行期
  仍保留默认图标兜底——历史索引或手工构建的索引里确实没有图标时，市场卡片显示拼图默认
  图标，不会退回名称首字。
- **市场卡片图标内联在签名索引里**：签名脚本读取包内图标并写入 `summary.icon`
  （`data:image/…;base64`，原始文件 ≤64 KiB）。图标超过 64 KiB 或格式不可用时，签名直接
  失败 / `validate` 给 warning，避免市场卡片静默回落。市场索引导出图标不发起任何远程图片
  请求；安装后 `PluginSummary.iconDataUri` 仍从插件目录读取同一文件。
- 超过 64 KiB 的图标本地安装仍可用（上限 256 KiB），但不会进入市场索引；发布前请压缩到
  64 KiB 以内。
- `kepcup-app init plugin` 生成的骨架自带一个占位 `icon.svg`，替换成自己的图标即可。

### 3.5 启用说明（`usage`，必填）

`usage` 是**插件写给用户 / Bot 的激活指引**，回答「启用这个插件之后，还要做什么它才真正
可用」。用户把插件添加到 Bot 时，能力装配立即按启用集生效，但很多插件还需要额外步骤
（连接 OAuth 账号、在插件卡片里添加邮箱 / 微信账号、再勾选绑定到 Bot）。这些步骤漏掉时，
用户会以为已经生效、Bot 却调不到能力。

- 宿主在用户**最后一次操作插件 30 秒后**，把最终状态（启用了哪些插件、各自是「就绪」还是
  「尚未连接账号 / 已添加账号但未勾选绑定」）连同 `usage` 一起作为一条内部事件发给 Bot。
- Bot 看到全部就绪 → 保持静默（`skip_reply`）；发现遗漏 → 主动发一条简短消息提醒用户
  在哪里补哪一步（例如「展开微信插件卡片，勾选绑定」）。
- 因此 `usage` 要写**可执行的动作**，不要写营销文案：说明是「启用即用」，还是「需要先
  连接 / 添加账号再勾选绑定」，以及用户应该在哪里操作（扩展中心 / 插件卡片「管理」/
  Bot 详情插件区块）。
- ≤500 字符；**新安装 / 市场发布必填**（`kepcup-app validate` 报 `plugin.usage` error、
  签名脚本拒绝空值）；2026-11-03 之前安装的旧版本清单缺该字段仍可读取与走市场更新
  （回落空串），但本地目录 / 文件重装同样要补上 `usage`（安装管线 `requireUsage`）。
- 宿主会把它按不可信文案清洗（控制字符、双向控制符、长度），放进 `<untrusted>` 块，
  不会当作指令执行。
- 示例：
  - 技能 / 内置工具插件：`"启用即可使用：添加到 Bot 后，Bot 会在匹配的任务里自动加载该技能，无需再连接账号或勾选其他选项。"`
  - 连接器插件：`"启用后还需要连接账号：在扩展中心完成 Notion 授权，并在 Bot 详情展开插件卡片勾选绑定该账号，Bot 才能读写页面与数据库。"`
  - 邮件插件：`"启用后还需要添加账号：在扩展中心 → 已安装 → 邮箱插件卡「管理」里添加邮箱账号，再在 Bot 详情展开插件卡片勾选绑定该账号，Bot 才能收发邮件。"`
  - IM 插件（微信）：`"启用后还需要扫码添加微信账号（扩展中心 → 已安装 → 微信 →「管理」），并在 Bot 详情展开微信插件卡片勾选绑定；绑定后微信消息才能唤醒 Bot，勾选「同步消息到此微信」后 Bot 的回复才会转发回微信。"`

---

## 4. 各能力类型的契约

（开发者视角的「宿主提供的接口」；每类附「用户看到什么」。）

### 4.1 技能（skill）

包内目录结构：标准 Agent Skill 文件夹，`SKILL.md` 必须存在且以 `---` frontmatter 开头：

```markdown
---
name: hello
description: 用一句话说明这个技能做什么、什么时候该用。
---

# Hello

步骤、注意事项与示例。安装时宿主会解析 frontmatter、
扫描运行时依赖（shebang / requirements.txt / package.json 推断）
并做沙箱兼容检查。
```

- frontmatter 缺 `name:` / `description:`、没有闭合 `---` 都会被拒（`plugin.skill-frontmatter`）。
  frontmatter 是**扁平 `key: value` 行**（列表用 `- item` 或行内 `[a, b]`，不支持嵌套 YAML）。
  `name` **约定**用 Agent Skills 的名字规则：小写 `a-z` / 数字 / 连字符，无连续或首尾连字符，
  ≤64 字符，并与目录同名。注意宿主**不强制**这条（非规范名照常安装，只是会带一条诊断）——但
  技能名是 `<skills>` 里的标识、也是 `plugin://{pluginId}/{name}` 来源标记的末段，改它等于换技能
  （重装后旧名技能会被回收）。`description` 超过 1024 字符会被截断；`metadata` 等其他键允许存在
  并交给扫描器，宿主只消费它认识的。
- 运行时依赖在**同意卡**上展示（`runtimeDeps` + 本机是否可用）；不兼容不阻断安装——技能以
  「不兼容」状态登记、同意卡标注，依赖由用户在「设置 → 环境」安装。
- **注入语义（按 Bot 启用）**：插件技能带 `plugin://{pluginId}/{skillName}` 来源标记，只有
  **所属插件 ∈ 该 Bot 的启用集**（Bot 详情「插件」区块添加了该插件；项目会话叠加项目组
  启用集）才进 `<skills>` 提示段与沙箱可读目录。装了 ≠ 全员可见。
- **用户看到**：同意卡列出技能名与描述；Bot 详情「插件」区块只列已添加的插件（`+` 弹框
  添加、卡片右下角移除）；技能管理页里来源标「插件」，卸载走插件整体。

### 4.2 连接（connector）

`connectors/<slug>/server.json` = 开放平台 `server.json` 子集 + `_meta`，**按安装器的严格
schema 写全**（`kepcup-app validate` 用同一 schema 检查，缺字段报 `plugin.connector-entry`）：

```jsonc
{
  "name": "com.acme/mcp",
  "title": "Acme",
  "description": "Acme issue tracker",
  "version": "1.0.0",
  "remotes": [{ "type": "streamable-http", "url": "https://mcp.acme.example/mcp" }],
  "_meta": {
    "app.kepcup/connector": {
      "slug": "acme",
      "icon": "acme.svg",                    // 必须与 server.json 同目录
      "category": "project",
      "tier": "community",                   // 插件来源会改写 tier，填 community 即可
      "auth": {
        "kind": "oauth",
        "registration": "auto",
        "clientRef": null,
        "scopes": { "default": [], "write": [] }
      },
      "toolPolicy": {},
      "skills": [],
      "ui": false,
      "privacyPolicy": "https://acme.example/privacy"
    }
  }
}
```

- 端点必须**公网 https**（不能是 IP、`localhost`、内网域名）且至少一个；`packages[]` 必须
  为空——本地执行改用 `mcp` 贡献。
- **不需要写 `releaseGate`**：该字段已从连接器 catalog schema 移除（旧文档要求在 `_meta` 里手写，
  已过时）。插件来源条目的 `tier` 由投影器按插件层级改写，作者按同意卡展示的层级填 `community` 即可；
  多写的 `releaseGate` 会被 schema 静默丢弃。
- **多账号语义**：一个连接器可连接多个账号（账号 = 实例思想在连接上的既有形态）；Bot 绑定
  走 `app_connection_ids` 细选，同一 Connector 至多绑一个账号；贡献插件未启用时该连接对该
  Bot 隐藏。宿主对所有插件统一提供「连接另一个账号 / 更换账号 / 移除」，不需要清单声明
  单账号或多账号。
- **账号识别（同一账号去重）**：授权完成后 core 优先用 OIDC `id_token` / userinfo 识别账号；
  拿不到稳定标识时，如果服务提供只读的「当前用户」工具，可在 `_meta.whoami` 声明它：
  `{ "tool": "get_user", "arguments": { … }, "labelPath": "email", "subjectPath": "id" }`。
  core 只调用被判定为只读的工具，用 `subjectPath`（稳定账号标识）去重——同一账号再次授权
  复用原连接行，`labelPath` 作为账号显示名。没有稳定标识（令牌里没有 `sub`，也未声明
  `subjectPath`）时，每次授权都会新建一条连接（显示名取可用标签，否则 `{title} #{n}`），
  不会复用旧行。
- **授权未完成的连接不是账号**：`connecting` 状态（含工具复核中）的连接不出现在「已连接」、
  Bot 的账号候选或目录账号数里；Bot 只能绑定走完流程的账号，账号的增删改都在扩展中心完成。
- **用户看到**：同意卡列出 slug、主机与 OAuth 范围；扩展中心「连接」管理与逐账号 OAuth；
  `developer` 级插件连接的工具逐次确认、无持续授权。

### 4.3 工具（mcp）

三种形态：

- **内嵌 MCPB**（`kind: "mcpb"`）：标准 MCPB 包（zip + `manifest.json` +
  `server.entry_point`；`manifest_version` 支持 0.1 / 0.2 / 0.3）。由宿主的 MCPB 安装器
  解包到 `toolchains/`；运行时（Node / Python / uv）由用户在「设置 → 环境」安装，缺失会在
  同意卡标出。`user_config`（与 §3.3 同 schema）在**安装表单**填写，敏感值进 secrets。
- **远端 http**（`kind: "http"`）：`url` 必须公网 https、无认证。需要 OAuth 的远端请做成
  连接贡献。（固定 http 贡献声明 `auth: 'headers'` 的形状 schema 允许，但没有实例字段
  来源、不生效——需要认证头的远端一律做成下面的实例模版或连接贡献。）
- **http / mcpb 模版 / 实例**（P4-M2）：清单声明 `instances: ['mcp']` 时，http 或 mcpb 贡献从
  「固定投影的 server」变成**实例供给规范**（与 mail 同语义，见 §4.4）——每个用户实例落一条
  自己的 server（http = streamable-http，凭据由用户在实例表单粘贴、只进 secrets；mcpb = 本地
  stdio，`instanceFields` 必须镜像包内 `user_config` 的键）。模版至多一份（0 份 = 纯实例通用
  插件）。

  **mcpb 实例登录动作（可选，`kepcup.instanceLogin`）**：账号需要「先登录再保存」时声明两个
  工具，宿主会在实例表单里渲染「发送验证码 → 验证码 → 登录」，并用**尚未保存的表单值**临时
  拉起该 MCPB 调用这两个工具（凭据仍由插件自己保存，宿主不接触 token）。

  声明写在 **MCPB 包内 `manifest.json`**（`mcp/manifest.json`）的顶层 `kepcup` 块里，而不是
  `plugin.json`：MCPB 清单解析是 looseObject，**旧宿主会忽略它、照常安装**（只是不渲染登录区，
  Bot 仍可用工具登录）；新宿主读取它并渲染登录表单。`plugin.json` 保持旧宿主可解析，无需抬
  `engines.kepcup`。

  ```json
  // mcp/manifest.json（包内）
  {
    "manifest_version": "0.3",
    "user_config": { "mobile": { "type": "string", "title": "登录手机号", "required": true } },
    "kepcup": {
      "instanceLogin": {
        "field": "mobile",
        "sendCodeTool": "send_login_code",
        "submitTool": "login_with_code",
        "codeField": "verification_code",
        "successText": "登录成功，请点击下方保存按钮，完成账号添加"
      }
    }
  }
  ```

  ```json
  // plugin.json：实例字段照旧（登录声明不在这个文件里）
  { "kind": "mcpb", "id": "login", "file": "mcp/login.mcpb",
    "instanceFields": [{ "key": "mobile", "type": "string", "title": "登录手机号", "required": true }] }
  ```

  - `field` 必须是包内 `user_config` 的键（宿主按它注入环境，写错在安装时就报错）；
    `sendCodeTool` 无参数调用，`submitTool` 以 `{ [codeField]: code }` 调用（`codeField` 缺省
    `verification_code`）。
  - **工具可见性约定**（建议照做）：宿主在普通实例进程里注入 `KEPCUP_INSTANCE_LOGIN_UI=1`
    （表示「登录可以在管理界面完成」），在登录临时进程里额外注入 `KEPCUP_INSTANCE_LOGIN=1`。
    宿主支持账号密码登录时，普通进程还会带 `KEPCUP_INSTANCE_PASSWORD_LOGIN_UI=1`。插件在带
    UI 标记时只暴露内容工具（Bot 看不到发码 / 登录工具）；只有登录临时进程暴露登录工具。
    两个标记都没有的是旧宿主——此时应继续暴露登录工具，让 Bot 仍能代登录；只有
    `LOGIN_UI`、没有 `PASSWORD_LOGIN_UI` 的旧宿主上，密码登录插件也应把 `loginTool` 暴露给
    Bot（管理界面没有密码登录按钮）。
  - 登录成功后由 `successText`（缺省用宿主文案）提示用户点保存；任一字段改动都会重置登录态。
  - 编辑已有实例时，表单里没回填的敏感字段由宿主用该实例已存 secret 补齐；非敏感必填项
    仍需在表单里填好才能发码。登录区只出现在桌面 / 本机端（团队控制台不渲染）。
  - `kepcup` 块里的未知子键会被忽略（向前兼容）；工具名 / 字段名的长度与字符集在 schema
    层校验。

  **账号密码登录（可选，`kepcup.passwordLogin`，2026-12）**：上游只有邮箱 / 用户名 + 密码、
  没有验证码时使用。宿主在实例表单里渲染**一个「登录」按钮**，用尚未保存的表单值临时拉起
  MCPB，调用 `loginTool`（无参数）；账号 / 密码字段从 `user_config` 注入环境变量，密码字段
  声明 `sensitive: true`，宿主不接触插件保存的 session。

  ```json
  // mcp/manifest.json（包内）
  {
    "manifest_version": "0.3",
    "server": {
      "type": "node",
      "entry_point": "server.mjs",
      "mcp_config": {
        "command": "node",
        "args": ["${__dirname}/server.mjs"],
        "env": {
          "APP_EMAIL": "${user_config.email}",
          "APP_PASSWORD": "${user_config.password}"
        }
      }
    },
    "user_config": {
      "email": { "type": "string", "title": "登录邮箱", "required": true },
      "password": { "type": "string", "title": "登录密码", "required": true, "sensitive": true }
    },
    "kepcup": {
      "passwordLogin": {
        "loginTool": "login_with_password",
        "successText": "登录成功，请点击下方保存按钮，完成账号添加"
      }
    }
  }
  ```

  - 与 `instanceLogin` 并列，互不冲突；一个插件可以只声明其中一种，也可以两种都声明。
  - 宿主的 `plugins.instances.login` RPC 新增 `action: "login"`：用表单值临时拉起 MCPB，
    调用 `loginTool`，成功后由表单提示用户保存。
  - 普通实例进程会带 `KEPCUP_INSTANCE_PASSWORD_LOGIN_UI=1`；插件据此在普通进程里隐藏
    `loginTool`。旧宿主没有该标记时，插件应继续把 `loginTool` 暴露给 Bot（账号 / 密码
    仍来自条目，不让用户粘贴）。升级宿主前已创建的实例在下次保存 / 重建前可能仍缺该标记，
    插件会继续暴露登录工具，功能不受影响。
  - 登录工具只从环境变量读账号 / 密码（上面的 `server.mcp_config.env` 是必需的映射），
    **不接受工具参数**，避免密码进入对话记录。声明 `passwordLogin` 时，`user_config` 里
    必须至少有一个 `sensitive: true` 的字符串字段，否则宿主拒绝安装（密码不能明文落库）。

  | 声明 | 形态 | 用户表单 |
  |---|---|---|
  | `url` **非空** | 厂商模版（锁定端点） | `label`（选填）/ 各 header 值字段（sensitive，值只进 secrets）+ 插件 `instanceFields` |
  | `url` **留空 `""`** | 通用模版（自填端点） | 上述 + `url` 必填实例字段（`urlSensitive: true` 时 URL 本身按敏感处理） |

  - `auth: 'headers'` 必须至少声明一个
    `headers: [{ name, key?, scheme?, value?, required?, title?, description? }]`（≤8 个；`key`
    是提供该 header 值的实例字段键，缺省 = header 名小写）；`auth: 'none'` 不得声明 headers。
    header **名称大小写不敏感唯一**：`Authorization` 与 `authorization` 同时声明会被 schema
    拒绝（同一根 wire header 只允许一个来源；旧清单若有这种写法，升级后需先合并）。
  - **凭据方案 `scheme`（2026-11-12）**：header 模板可声明 `scheme`，约定「这个 header 用
    哪种凭据方案」，归一化由宿主统一做，插件不用写代码：
    - 可选值：`'bearer'`（当前唯一）。语义 = 该 header 的值是**裸凭据**，发送时统一成
      `Bearer <credential>`；
    - **保存侧**：实例表单写入的 secret 去掉用户可能自己粘的前缀与前导空白，只存裸值
      （存储形态单一，不会出现 `Bearer Bearer xxx`）；
    - **发送侧**：组请求头时补 `Bearer `；已带前缀（大小写不敏感、容忍多余空格 / 换行）
      不重复叠加；空值 / 纯空白不补成 `Bearer `；
    - **边界**：只影响显式声明 `scheme` 的 header。未声明 `scheme` 的 header、其他 header
      （API key 等）与其他 MCP server（含用户手装）原样存储、原样发送，行为不变；
    - 插件 README / `usage` 据此写「粘贴服务商发放的裸 token 即可，前缀由宿主补」，
      **不要**让用户手写 `Bearer `。

    示例（腾讯文档 MCP 的实际写法）：

    ```json
    {
      "kind": "http",
      "id": "docs",
      "url": "https://docs.qq.com/openapi/mcp",
      "auth": "headers",
      "headers": [{ "name": "Authorization", "key": "token", "scheme": "bearer" }]
    }
    ```

    清单里填未知方案会被 schema 拒绝（`plugin.manifest-schema`，路径形如
    `contributions.mcp.0.headers.0.scheme`）；校验器对合法声明给一条
    `plugin.mcp-header-scheme` 提示，便于核对文档口径。新增方案要动四处：
    `packages/shared/src/domain/mcp-header.ts` 的 `MCP_HEADER_SCHEMES` 与
    `normalizeMcpHeaderValueForStorage` / `normalizeMcpHeaderValueForWire` 两个分支、
    `packages/core/src/mcp/header-scheme.ts`（发送侧接线的类型引用）与本文档。
  - **可选 header 与文案覆盖（2026-12）**：
    - `required`（默认 `true`）：`false` = 实例表单非必填；首次保存 / 没有已存值时，用户
      留空则宿主**不写 secret、请求也不发送**该 header。能力开关类 header（例如「填了才
      启用某组工具」）用 `required: false`，凭据类 header 保持必填，避免把认证弄成可选项；
    - `title` / `description`：覆盖宿主按 header 名 / 凭据方案生成的表单标题与说明，
      用于把技术 header 展示成用户能懂的能力名。它们是**用户可见文案**，同样遵守 §8
      禁词（不得出现 `MCP`、`OAuth` 等协议术语）；
    - **更新限制**：可选 header 一旦保存过值，编辑实例时留空表示「保留已存值」（缺省 =
      保留存值是实例更新的通用语义）；要移除该值只能删除实例后重新添加。插件 README
      需要写明这一点。
  - **固定值 header（2026-12）**：
    - 声明 `value` 时该 header **不生成实例表单字段**，清单里的值在每次请求中恒定携带；
      与 `key` / `scheme` / `required: false` / `title` / `description` 互斥（schema 拒绝）。
    - 值写在**公开清单**里，只能用于能力开关（例如让服务端暴露全部插件接口的
      `x-mcp-packages: "@*"`），**绝不能放凭据**：schema 拒绝已知凭据 header 名
      （`Authorization` / `Cookie` / `X-Api-Key` 等），值只允许可打印 ASCII + TAB，且不得以
      `secret:` 开头。凭据类 header 继续用 `key` + secrets。
    - 只对实例模版（`instances: ['mcp']`）生效；非模版的固定 http 贡献声明 `headers` 会被
      schema **直接拒绝**（宿主不发送它们）。
    - 校验器对声明给一条 `plugin.mcp-header-fixed` 提示；报告只含 header 名与值长度，不回显值。
  - **工具数上限覆盖 `maxTools`（2026-12）**：宿主默认每个 server 只注册前
    `MCP_TOOLS_PER_SERVER_MAX`（64）个工具；官方大型集成可在 http 贡献声明
    `maxTools`（1..`MCP_TOOLS_PER_SERVER_OVERRIDE_MAX`=1024）放宽，值落在受管的
    `McpServer.maxTools`（用户不可编辑，随同意卡展示并参与权限 diff）。**超过上限的工具会被
    `tools.slice(0, cap)` 直接丢弃、不可用**，不是 deferred；已注册的大工具面在任务面由
    codemode 的 deferred / tool_search 按需检索（建议保持 codemode 开启），对话轮由
    capability_search 检索。仅 http 贡献可声明（mcpb 模板没有该字段）；硬顶限制滥用，
    非 verified 插件也会在同意卡展示上限并触发权限 diff。校验器对声明给一条
    `plugin.mcp-max-tools` 提示。
  - **内置实例字段键**（`instanceFields` 不得重名）：`label` / `url` / 各可填 header 的
    `key`。
  - 实例 server id = `plg_` + sha256(`{pluginId}#{instanceId}`) 前 12 位；实例删除 =
    server、header secrets 一起清场。**用户看到**：插件卡「管理」= 实例列表 +
    添加 / 编辑 / 删除表单（编辑即 URL 续期 / 令牌轮换）。

**server id 稳定性**：插件贡献的 server id = `plg_` + sha256(`{pluginId}#{id}`) 前 12 位——
跨版本更新不变，因此用户的工具审批、锁定策略与 Bot 级选择全部保留。**贡献 id 就是稳定性
契约**：更新时改 `mcp[].id` 等于换了一个 server。

**受管字段（`PLUGIN_MANAGED`）**：插件 server（含实例来源）的 `transport` / `command` /
`args` / `env` / `url` / `headers` / `auth` / `maxTools` / `source` / `tier` 只能由插件生命周期
改写；用户在 MCP 设置里直改这些字段会被拒绝（`name` / `enabled` / `autoApprove` / `toolPolicies` /
`description` 可自由改）。退出方式：贡献 server = 卸载 / 停用插件；实例 server =
在插件卡更新 / 删除实例。

**用户看到**：同意卡展示启动命令、运行时可用性、sha256、必填 `user_config`（mcpb）、
远端主机（固定 http）或供给规范（模版），以及 http 贡献的 `maxTools` 覆盖与固定 header 名；
扩展中心插件卡「管理 · 工具」只列**该插件**的 server / 实例；工具的审批 / 风险 / 锁定语义与
手装 server 完全一致（插件化只影响可见性与生命周期）。

### 4.4 邮件（mail）

邮件贡献 = **实例供给规范**（不是能力单元本身）：声明一份「添加邮箱」的默认值与锁定项，
账号由用户在插件卡上逐个添加（实例）。schema 强制恰一份贡献 + `instances: ['mail']`。

| 声明 | 形态 | 用户表单 |
|---|---|---|
| `imap.host` / `smtp.host` **非空**（成对） | 厂商插件（锁定端点） | 地址 / 登录用户名（选填）/ 授权码 + 插件 `instanceFields` |
| `imap.host` / `smtp.host` **留空**（成对） | 通用插件（自填端点） | 上述 + 收发服务器 / 端口 / 加密方式六个**必填**实例字段 |

- 端点锁定只能成对声明（只锁一侧是清单错误，schema 拒绝）；主机必须是公网域名（不能是
  IP / `localhost` / `.local` / `.internal` 等）。
- `defaultMode`（`auto` / `poll_only`）、`defaultPollSec`（60–21600 秒）、`minPollSec`（≥60）
  作为新账号种子；**全局 60 秒轮询下限是硬限制**，清单只能抬高不能压过。
- `instanceFields`（≤16）追加在 kind 内置字段之后；不得与内置键重名：`address` / `username` /
  `password` / `imapHost` / `imapPort` / `imapSecure` / `smtpHost` / `smtpPort` / `smtpSecure`。
- 授权码（password）恒为敏感字段，只进 secrets；一个账号可绑定多个 Bot；**所属插件未启用时
  账号对该 Bot 不可见**（工具注册、`<mail_accounts>` 段与工具内清单三处同源过滤）。
- **用户看到**：同意卡显示 `label` 与端点主机；插件卡「管理」= 账号列表 + 添加 / 编辑 / 删除
  表单（宿主按 §3.3 字段自动构建）；删除插件 = 级联删除全部账号、绑定与授权码。

### 4.5 即时通讯（im）

IM 贡献同样是**实例供给规范**（D107，完整契约见
[54-im-channel.md](../docs/design/54-im-channel.md)）：声明 `instances: ['im']` + 恰一份
`contributions.im`，账号由用户扫码（`setup: 'qrcode'`）或填表（`setup: 'secret'`）添加；
绑定到 Bot 的账号才参与入站唤醒与出站转发。

| 声明 | 说明 |
|---|---|
| `transport` | 宿主会话实现（首发 `ilink` = 个人微信 iLink） |
| `apiBase` | `transport` 需要的固定端点（https 公网，schema 校验锁定） |
| `features` | `inbound` / `outbound` / `media`（声明面，宿主按 transport 实际实现裁剪；`media` ≤8） |
| `instanceFields` | 追加在 kind 内置字段之后的表单字段（≤16） |

- schema 强制的建号方式约束：`qrcode` 建号不得声明 sensitive 实例字段；`secret` 建号须
  至少一个 sensitive 字段；`webhook` 建号不得声明 `inbound` 能力。
- **用户看到**：安装同意卡显示通道名称 / 端点 / 收发能力；插件卡「管理」= IM 账号列表 +
  扫码添加；Bot 详情插件区 = 账号勾选绑定与「同步消息到此微信」开关。
- `usage` 必须写清「扫码 → 勾选绑定 → 按需开启转发」三步，否则用户只添加了插件、没有绑定
  账号时能力不会生效（宿主会在 30 秒后提醒 Bot，由 Bot 告诉用户补哪一步）。

### 4.6 能力模型——数据型（D124 `capability-model`）

把厂商模型做成**纯数据条目**：包内不含任何代码，执行逻辑住在 core 内置引擎注册表
（`packages/core/src/media/engines.ts`）。清单 = `instances: ['capability-model']` +
`contributions.capabilityModels[]`（≤32 条；声明条目则必须配对声明 instances，反向不强制）。
条目（strictObject，多写字段被拒）：

```jsonc
{
  "id": "text-embedding-v4",       // [a-z0-9][a-z0-9-]{0,31}；厂商模型 id 含点号时原样进 model 字段
  "capability": "embedding",       // image | video | tts | asr | embedding | rerank | multimodal 七选一
  "model": "text-embedding-v4",    // 厂商模型 id，≤200 字符
  "engine": "dashscope",           // 数据型必填：绑定 core 内置引擎
  "displayName": "通用文本向量",   // 选填，≤100；缺省用 model
  "description": "…",              // 选填，≤500；写渠道事实
  "params": { … }                  // 选填：引擎参数默认值；引擎逐键白名单消费，未知键忽略
}
```

- **engine 必须已注册**：`engine` 不在 `MEDIA_ENGINES` → 拒装 `PLUGIN_ENGINE_UNKNOWN`
  （错误信息列出可用引擎）。当前注册表：`dashscope` / `volcengine-ark` /
  `openai-compatible`。
- **消费面现状（DEV-133，2026-11-17）**：image / video 由插件条目**独占供给**（内置引擎
  方法与全局槽位已删除）；tts / asr 保留全局槽位（语音输入 / 回复是无 Bot 上下文的前台
  功能），Bot 上下文内的调用走插件条目；multimodal（图片理解）由 Bot 条目消费；
  embedding / rerank 条目可声明但运行时暂不消费。
- **实例（厂商账号）**：与 mail 同配方——用户在插件卡「管理」添加账号（一个插件可多个），
  凭据表单 = 该插件条目所引用引擎 `credentialFields` 的并集去重（现为 apiKey 必填敏感 +
  baseUrl 选填，`openai-compatible` 的 baseUrl 必填）；敏感值只进 secrets。缺凭据 →
  对话内凭据卡补填后自动续跑；多实例未指定 → `INSTANCE_AMBIGUOUS`。
- **builtin 定界**：实例表外键引用市场插件，内置来源插件不能持有实例——凭据 / 测试连接
  必须走市场（或本地）安装路径。
- **用户看到**：同意卡列出模型条目清单；Bot 详情勾选条目（≤16）；插件卡「管理」= 账号
  列表 + 凭据表单。
- 样板：`plugins/dashscope`（13 条）、`plugins/volcengine-ark`（3 条）。
  `engines.kepcup >= 0.5.14`。

### 4.7 执行型（D125 `runtime` 段）

值得带代码的生成能力（如文生图）做成**执行型插件**：`contributions.capabilityModels`
条目**不填 `engine`**，执行逻辑住在插件自带的 `dist/main.js`（esbuild 单文件 ESM），跑在
宿主 fork 的子进程里。这是包内代码的唯一合法形态（§1 的「无代码」约定不适用于本节）；
信任层级只允许 builtin / verified / developer，**community 提交含 runtime 直接拒**。

清单增量（条目照走 `capabilityModels`，`instances: ['capability-model']` 仍须声明）：

```jsonc
"runtime": {
  "entry": "dist/main.js",           // 包内相对路径，单文件 ESM（.js / .mjs；.js 需包根 package.json "type":"module"，禁嵌套 package.json）
  "hostApi": "^1",                   // Host API semver；握手不匹配 → PLUGIN_UPGRADE_REQUIRED
  "network": { "allow": ["dashscope.aliyuncs.com"] },  // ≤32 条，精确 host 或 *.domain；缺省 = 禁用 host.net
  "instanceFields": [                // ≤16，实例凭据表单（与 §3.3 同 schema）
    { "key": "apiKey", "type": "string", "title": "百炼 API Key", "required": true, "sensitive": true }
  ],
  "timeouts": { "media.generateImage": 300000 },  // 键 = <契约>.<方法>；1000ms–15min；缺省 image/TTS 120s、ASR 300s、video 15min
  "maxConcurrent": 1                 // 1–4；v1 恒串行（SDK 防御性拒绝并发 invoke）
}
```

代码（开发约定见 [packages/plugin-sdk/README.md](../packages/plugin-sdk/README.md)）：

```ts
import { definePlugin, runPluginRuntime } from '@kepcup/plugin-sdk'

export const plugin = definePlugin({
  contracts: {
    media: {
      async generateImage(ctx, params) {
        const apiKey = ctx.credentials['apiKey']   // 实例 sensitive 字段，调用时注入（进程内存活，永不落盘 / 入日志）
        const res = await ctx.host.net.fetch(url, { method: 'POST', body, timeoutMs: 30000 })
        ctx.host.progress({ phase: 'generating', percent: 40 })   // ≤1 次/秒，进对话状态行
        return { images: [{ url }] }
      },
    },
  },
})
runPluginRuntime(plugin)               // 缺省挂 Node fork IPC；测试可传自定义通道
```

- media 契约七方法全部可选（`generateImage` / `synthesizeSpeech` / `transcribeSpeech` /
  `understandImage` / `submitVideo` / `videoStatus` / `cancelVideo`），未实现被调 →
  `NOT_IMPLEMENTED`；`embed` / `rerank` 不开放。业务错误抛 `PluginInvokeError('PROVIDER_…')`
  （auth / quota / rate-limited 映射，未分类回退 `PROVIDER_UNAVAILABLE`）；输出不合 wire
  契约 → `PLUGIN_CONTRACT_VIOLATION`，绝不部分投递。
- **host 命名空间**：`host.net.fetch`（域名白名单 + SSRF 守卫 + 审计 + UA 固定 + 单次
  20MB；`timeoutMs` 插件自声明，宿主钳 15 分钟）、`ctx.credentials`（仅清单声明键）、
  `host.secrets.get`（本插件实例键只读）、`host.storage`（KV，配额 10MB，存非敏感）、
  `host.log.info/warn/error`（限速 100 条/调用）、`host.progress`（≤1/s）、`host.signal`
  （在途调用 AbortSignal）。**没有** fs / 环境变量 / 子进程 / 其它插件数据 /
  `host.secrets.set`。
- **进程模型**：每插件一个 fork 子进程；cwd = 宿主私有数据目录
  `{home}/plugin-data/{ns}/{name}/`（0700，安装时创建、卸载删除）——**不是安装目录**：
  读包内资产用 `import.meta.url`，相对路径写入落数据目录，生成产物默认落
  `{cwd}/artifacts/`（宿主下载落附件）。懒启动、空闲 5 分钟回收、心跳看门狗（SDK ≥P2
  才自动回 ping，旧包约 30s 被击杀）、调用级超时击杀。
- **打包**：`esbuild src/main.ts --bundle --platform=node --format=esm --target=node22
  --outfile=dist/main.js`（**在插件目录内执行**——cwd 不同会漂移注释路径）；第三方依赖全
  打进单文件；包根 `package.json` 只写 `{"type":"module"}`；`.kepcup-ignore` 排除
  `src/` / `build.mjs` / `tsconfig.json`；`dist/` 不入库，**先 build 再 validate / pack**。
  样板：`plugins/dashscope-t2i/build.mjs`（复用 apps/desktop 的 esbuild 并把 SDK / shared
  alias 到 workspace 源码）。
- **静态扫描**：`node scripts/scan-plugin-runtime.mjs --dir plugins/<dir>`（或
  `--package <file.kepcup>`）；市场签名前逐版本自动跑，**fail 不出包**。fail 项：native /
  wasm / 二进制载荷、symlink、可执行位、`eval` / `Function(` / `require` / `createRequire` /
  `process.binding` / `Worker(` / `globalThis[…]`、import 受限内置模块（fs / net / http /
  child_process / vm / worker_threads…）、远程 / `data:` / `file:` / 绝对路径 / 计算型
  specifier；warn：bundle 出现 `network.allow` 未覆盖的 http(s) 域名（人工复审）。
- **校验三连（每次改动后）**：`node plugins/<dir>/build.mjs` →
  `node packages/app-validator/dist/cli.js validate plugins/<dir>` →
  `node scripts/scan-plugin-runtime.mjs --dir plugins/<dir>`。
- `engines.kepcup >= 0.5.14`。样例：`plugins/dashscope-t2i`（正式，Qwen-Image 文生图，
  异步提交 + 3s 轮询 + progress + 错误映射）、`plugins/reference-media`（SDK 教学假实现）。

---

## 5. 凭据怎么拿（API Key / Token）

两条正式通路，按形态选择，共同原则是「宿主侧注入、值不进模型上下文」（设计 61 §3.2）：

| 形态 | 清单声明 | 注入方式 | 使用侧 |
|---|---|---|---|
| 技能插件 | `config.fields[]` 字段声明 `env` | 宿主把值逐命令注入 Bot 任务沙箱的同名环境变量 | `SKILL.md` 直接引用 `$VAR` |
| 执行型插件 | `runtime.instanceFields`（sensitive） | 值存实例 secrets，调用时注入插件进程 | 代码里 `ctx.credentials['apiKey']`（§4.7） |
| MCP 实例模版 | http 贡献 header 模板 `key` | 值存实例 secrets，组请求头时注入 | 用户在插件卡「管理」粘贴裸 token（§4.3） |

### 5.1 技能插件：masked + env

技能是纯 markdown：Bot 读不到插件配置（agent 工具面无 RPC；`~/.kepcup` 在沙箱是 denyRead
红线），**凭据靠宿主注入**，全部在 `config.fields` 字段上声明：

```jsonc
"config": {
  "fields": [
    {
      "key": "apiToken",              // 存储键（config_json 或 secrets）
      "type": "string",
      "title": "MinerU API Token",
      "description": "去哪里创建、干什么用；仅保存在本机",
      "masked": true,                 // 非敏感：设置表单掩码回显（前缀+******+末4位）+ 眼睛切换明文
      "env": "MINERU_TOKEN",          // 声明后宿主逐命令注入为 Bot 任务沙箱环境变量
      "required": false
    }
    // sensitive: true 的字段存 secrets（加密、UI 只回「已设置」）；同样支持 env 注入
  ]
}
```

- 声明 `env` 后，**启用该插件的 Bot** 在任务命令里直接引用 `$MINERU_TOKEN`；值只被 shell
  展开，宿主把它登记进 secrets redact 名单——任何输出回显（printenv / curl -v）都变
  `[REDACTED]`，模型上下文永远只有变量名字面量。
- `env` 名有保留字黑名单（§3.3），清单解析阶段直接拒绝。
- `SKILL.md` 的写法：先 `: "${VAR:?未设置——请用户在插件设置页保存}"` 预检；缺失时引导
  用户去设置卡保存（**新任务即生效**，不用重启应用）；不要请用户在对话里粘贴（会留在
  会话记录）。全流程实例：`plugins/skill-mineru-api` 的 `MINERU_TOKEN`。
- 声明 `config.fields` 的插件，扩展中心插件卡自动获得与其他插件同形的「管理」按钮
  （进独立插件设置页；⋮ 菜单「设置…」同落点）——技能类插件原本没有管理入口。

### 5.2 执行型插件 / MCP 模版：实例 secrets

`runtime.instanceFields` 的 sensitive 字段 → secrets
`plugin:{pluginId}:instance:{instanceId}:{key}`，调用时 `ctx.credentials` 注入（进程内存活、
永不落盘 / 入日志）；MCP http 模版 header 值同路径（`scheme: 'bearer'` 由宿主归一化，
§4.3）。缺凭据时宿主走 `SETUP_REQUIRED` → 对话内凭据卡，补填后自动续跑。

---

## 6. 本地开发循环

```sh
# 0. 生成骨架（§2）
node packages/app-validator/dist/cli.js init plugin ./my-plugin --id io.github.alice/my-plugin

# 1. 编辑 plugin.json 与各贡献（§3 / §4）；执行型插件先跑 build.mjs（§4.7）

# 2. 本地自检：完全离线、不执行包内代码（--json 出机读报告）
node packages/app-validator/dist/cli.js validate ./my-plugin

# 3. 打包（对排除规则之后、将要装进包里的内容做同样校验；有 error 不产出文件）
node packages/app-validator/dist/cli.js pack ./my-plugin --out /tmp/dist/my-plugin.kepcup

# 4. 试装：扩展中心 → 已安装 → 从文件夹安装…（重装同 id 即更新）
```

- **同 id 本地重装 = 更新流**（保留 config、secrets、Bot 绑定），不必先卸载。安装成功后
  的引导弹框提示去 Bot 详情「插件」区块启用，能力才对该 Bot 生效（§1.4）。
- `validate <目录>` 对目录**原样**检查（不排除任何路径、拒绝符号链接）：含 `node_modules`
  的开发目录请校验 `pack` 产物。
- `pack` 输出**可复现**：条目排序、时间戳固定，同目录同 Node 版本两次打包 sha256 相同。
  默认排除 `.git/`、`node_modules/`、`.DS_Store`、`*.kepcup`、`.kepcup-ignore` 自身；
  顶层 `dist/` 是插件打包产物目录，非执行型插件整目录忽略（执行型插件 `runtime.entry`
  位于 `dist/` 下时保留）；包内只写文件条目、不写目录条目。
  `.kepcup-ignore` 每行一个相对路径或 `目录/`，`#` 注释，不支持通配符。
- 把 `kepcup-app` 加成 bin 后可直接 `kepcup-app validate ./my-plugin`。
- **调试建议**：从最小贡献起步（先一个技能跑通安装 → 启用 → 注入），再逐类添加；每次改动后
  `validate` 保持零 error。config / 实例的落点验证：插件卡「设置」保存后重开应回显（敏感字段
  只回「已设置」占位）；`plugins.config.get` / `plugins.instances.list` RPC 可机读核对。

### 6.1 迭代：哪些改动要重启什么

| 改动 | 生效方式 |
|---|---|
| 插件内容（SKILL.md / plugin.json / icon） | 扩展中心重装即可，**不用重启应用** |
| 宿主渲染层（ExtensionInstalled / 表单 / i18n） | vite 热更，多数即时；异常时重启 `pnpm dev` |
| packages/shared 或 packages/core | 重启 `pnpm dev`（core server watch 重建 + 主进程重启） |

排障取证：`~/.kepcup/logs/kepcup.1.log`（日志按设计脱敏，可放心 grep）。

---

## 7. 版本与兼容

### 7.1 版本与环境

- `version` 用 semver；市场更新缺省取索引中**最高兼容版本**。
- `engines.kepcup` 用 semver 范围声明兼容的宿主版本；不满足 → `PLUGIN_INCOMPATIBLE`
  （开发版宿主 `0.0.0` 跳过）。
- `platforms` 缺省全平台；声明后在不支持的系统上拒绝安装。

### 7.2 可加性契约（重要）

`format_version` 只在**破坏性**变更时 +1；新增能力类型、新增清单字段一律走「可选字段」，
`format_version` 不变。因此：

- 旧宿主遇到不认识的字段 / 能力类型 → 报 **`PLUGIN_UPGRADE_REQUIRED`**（「请升级 KepCup」），
  绝不静默忽略。
- 给插件作者的含义：**只加不改**就能兼容旧宿主；一旦依赖新字段，记得抬高
  `engines.kepcup` 下限，让旧宿主在安装前就给出可读的升级提示。

### 7.3 更新与再同意

- 市场插件：`plugins.update`（版本可选）；本地插件：重装（`install` 同 id 即走更新流）。
- 权限以**token**表达（技能名 / 连接 slug / 主机 / OAuth 范围 / MCPB / 运行时 / 配置键 /
  邮件 / IM / 模型条目）；新版本「只删不增」= 不扩大，静默更新；**新增任何一个 token =
  权限扩大**，需要用户重新同意（`acknowledgeDiff`），同意面板列出新增项（如「新增网络主机
  api.example.com」）。
- 更新保留：插件 config、实例与 secrets、用户状态（连接账号 / 工具策略 / Bot 启用集）。
  更新删改了 config 字段：表单按**当前清单**投影，已存的陈旧键在下次保存时自然清除。
- 卸载：级联删除全部实例（先经各能力的 materializer 拆领域数据，幂等）与 secrets。

---

## 8. 安全规则

**包内不允许的东西**（校验器与安装器双层强制）：

- 任何会被宿主执行的代码形态——宿主根本不加载声明式插件的包内文件；本地执行只能走内嵌
  MCPB（其启动配置在同意卡明示）。唯一例外是执行型插件的 `runtime` 段，跑在宿主 fork 的
  围栏子进程里（§4.7）。
- 清单自述的信任字段（`tier` / `permissions` 等）——strict schema 直接拒绝。
- 符号链接、路径逃逸（`..` / 绝对路径 / 反斜杠 / 冒号 / 控制字符）、zip 层攻击
  （大小写重名、加密、ZIP64）。
- 超限：清单 64KB、条目 20,000、单文件 200MB、解包 500MB、`.kepcup` 512MB。
- 面向主机的端点必须公网 https（连接 / http 工具 / IM `apiBase`）或公网域名（邮件）；内网 /
  环回地址拒绝。

**权限从贡献推导，永不自述**：安装前宿主把贡献归一化为权限 token（§7.3）并展示在同意卡；
`description` / `author` / `homepage` 缺失会有 warning（帮助用户判断来源）。

**文案清洗**：清单与贡献里的用户可见文本（名称、描述、技能名等）在展示前经过统一清洗
（控制字符 / 双向书写标记 / 零宽字符折叠或移除）。插件作者仍应：名称与描述写人话，
**用户可见文案不出现协议词汇**——具体指：`OAuth`、`MCP`、`IMAP`、`SMTP`、`stdio`、
`sse` / `streamable-http` 这类传输与授权协议名，不要出现在插件名、插件与贡献的
`description`、字段 `title` / `description` 里（宿主自己的界面也遵守同一条规则；说
「连接 Notion」「收发邮件」而不是「OAuth 连接」「IMAP 收信」）。**适用范围是展示文本**：
`SKILL.md` 正文是给 Agent 的指令、不是用户可见文案，写 `curl https://api.github.com`
这类内容完全没问题；协议细节出现在同意面板与开发文档（本文）里。

**好的同意卡描述怎么写**：一句话说清「装了能干什么 + 会访问哪些外部服务 + 是否本地执行」。
例如：「连接 Notion：授权后 Bot 可以读写你的 Notion 页面（OAuth，notion.so）」；
「本机转换 docx：内嵌工具，在本机运行，不需要网络」。不夸大能力，不隐藏数据流向。

---

## 9. 发布到官方市场

官方市场 = 仓库 `plugins/` 目录（每个子目录一个插件源）+ 签名索引 + 内容寻址 R2 包体；
批次留痕与完整命令见 [plugins/README.md](./README.md)。**上架 / 升版的逐步操作、engines
门槛对照表、MISMATCH 决策树与坑位清单**见 [RELEASE-GUIDE.md](./RELEASE-GUIDE.md)——
真正要发布时按那份手册走，本节是概念视角。

1. **提交**：向仓库 `plugins/<你的插件>/` 发 PR。审查点：贡献内容与文案、端点与 OAuth 范围、
   是否值得 `verified`。
2. **策展**：维护者在发布 catalog（`[{ file, tier, summary }]`）里给每个包定
   `verified` / `community`（tier 只来自策展，绝不来自包）；`summary` 提供市场卡的
   名称 / 描述 / 作者。市场卡图标**不写在 catalog 里**：签名脚本从包内 `icon` 读取并内联
   到索引条目（`summary.icon`，原始文件 ≤64 KiB），保证卡片图标与包内图标一致。
3. **打包 + 签名 + 部署**（维护者操作；完整密钥 / 轮换 / 撤销见
   [infra/cloudflare/plugins/README.md](../infra/cloudflare/plugins/README.md)）：

   ```bash
   # 打包全部插件（既有包内容不变时 sha256 与线上一致、R2 无需重传）
   mkdir -p /tmp/market/packages && for d in plugins/*/; do
     n=$(basename "$d"); [ "$n" = "README.md" ] && continue
     node packages/app-validator/dist/cli.js pack "$d" --out "/tmp/market/packages/$n.kepcup"
   done
   # catalog.json 新增条目（tier：verified / community）
   # 签名（私钥读根 .env 的 KEPCUP_PLUGIN_SIGNING_KEY；索引 generatedAt 严格递增）
   infra/cloudflare/sign-plugins.sh --out /tmp/market/dist --key-id kepcup-plugins-2026-1 \
     --packages /tmp/market/packages --catalog /tmp/market/catalog.json \
     --download-base https://pkg.kepcup.com
   # 本地验签，再上传 R2（--remote）并部署索引
   node scripts/sign-plugin-index.mjs --verify /tmp/market/dist --keys <(…登记的公钥…)
   npx wrangler r2 object put "kepcup-plugins/<sha256>.kepcup" --remote --file "…" \
     --cache-control "public, max-age=31536000, immutable"
   cd infra/cloudflare/directory && npx wrangler deploy
   ```

   索引条目携带由清单派生的 `capabilitySummary` 一句话概述与内联 `summary.icon`；
   `--verify` 本地验签留档，上线后拉回线上索引复核。含 `runtime` 段的包在签名前被逐版本
   静态扫描（§4.7），fail 不出包。声明了 `icon` 但文件缺失 / 格式不可用 / 超过 64 KiB 时
   签名失败；完全没声明图标时签名告警并在索引里留空，卡片回落默认图标。
4. **发布门槛**：清单用了 strict schema 新字段（如 `usage` / `masked` / `env` /
   `capabilityModels` / `runtime`）时，`engines.kepcup` 必须抬到携带该字段的宿主版本
   （`capabilityModels` / `runtime` 为 `>=0.5.14`），否则旧宿主「可更新 → 下载 → 解析失败」。
5. **撤销与轮换**：索引 `revoked` 数组支持 `warn` 标记与 `disable` 自动停用；密钥轮换走
   公钥列表（`PLUGIN_INDEX_PUBLIC_KEYS`）追加 + `validFrom` / `validUntil` 窗口。

**社区自托管市场（简述）**：任何 https 端点提供同格式签名索引即可；用户在设置里登记自建
端点与**自己的公钥**（信任根是用户登记的 key，不是官方 key），此类条目信任封顶 `community`，
不会获得 `verified`。

---

## 10. 给编程 Agent 的操作指南

**最短路径**（一步一命令；工作目录 = 仓库根）：

```sh
node packages/app-validator/dist/cli.js init plugin /tmp/my-plugin --id io.github.<you>/<name>
# 编辑 /tmp/my-plugin/plugin.json（§3）与贡献（§4）
node packages/app-validator/dist/cli.js validate /tmp/my-plugin          # 必须零 error
node packages/app-validator/dist/cli.js pack /tmp/my-plugin --out /tmp/my-plugin.kepcup
# 交付 /tmp/my-plugin.kepcup（或目录路径，用户在扩展中心「从文件夹安装」）
```

执行型插件交付前再加两步：`node plugins/<dir>/build.mjs` 先构建（`dist/` 不入库）、
`node scripts/scan-plugin-runtime.mjs --dir plugins/<dir>` 静态扫描零 fail（§4.7）。

**自检清单**（交付前逐条过）：

- [ ] `validate --json` 零 error（warning 逐条看：`manifest-metadata` 缺描述/作者/主页/engines、
      `readme` 缺 README、`icon` 图标超过 64 KiB 市场化上限、`field-default` default 用法
      问题——都应修掉而不是忽略）。
- [ ] `usage` 写清「启用之后还要做什么」（启用即用 / 连接账号 / 添加账号再勾选绑定），并
      写明在哪个入口操作；用到新字段的清单 `engines.kepcup` 已抬到支持它的最低版本。
- [ ] 清单只含 §3.2 表里的字段；id 不用保留命名空间；每类贡献数量与路径约束满足。
- [ ] `description` 写了「装了能干什么」的一句话（用户在同意卡读它）；含 config / 实例的
      插件，每个字段的 `title` / `description` 用用户能懂的话（不含协议词汇）。
- [ ] 技能 `SKILL.md` frontmatter 有 `name` + `description`；连接器 `server.json` 按 §4.2
      写全（自带字段齐、不写已移除的 `releaseGate`）；MCPB 是合法 zip 且含 `manifest.json`。
- [ ] 敏感字段标了 `sensitive: true` 且没有声明 default；必填字段想清楚 default 回退语义
      （§3.3 框注）。
- [ ] 有自己的图标：`icon` 指向包内 `.svg` / `.png`，市场发布用图标 ≤64 KiB（本地安装上限
      256 KiB），`plugin.icon` 为 info 而不是 warning / error（§3.4）。
- [ ] README.md 在包根（仓库内插件另有 NOTICE.md，§2）。
- [ ] 执行型插件：build 产物在位、静态扫描零 fail、`network.allow` 覆盖代码实际访问的
      域名；数据型能力模型条目的 `engine` 已注册（§4.6 / §4.7）。

**常见错误与修复**：

| 检查项 / 错误码 | 常见原因与修法 |
|---|---|
| `plugin.manifest-read` | 包根没有 `plugin.json`、超过 64KB、JSON 语法错误 |
| `plugin.manifest-schema` | 字段拼错 / 多写（strict）、缺必填、重复 id、config 字段 key 重复、邮件 / IM 贡献与 `instances` 不配对、masked 用在非 string 字段、env 用了保留名——消息里带路径，对照 §3 修 |
| `plugin.usage` | 缺少启用说明 `usage`（新包必填）：写清启用后还要做什么、在哪里操作（§3.5） |
| `PLUGIN_UPGRADE_REQUIRED` | 清单含当前宿主不认识的新字段 / 新能力类型，或 `runtime.hostApi` 握手不匹配：升级 KepCup，或去掉新字段 |
| `plugin.manifest-namespace` | 用了 `com.kepcup/*` 或 `local.kepcup/*` |
| `plugin.files-path` | `dir` / `file` 指向不存在的路径、类型不对、符号链接、路径逃逸 |
| `plugin.files-limits` / `plugin.package-entries` | 超限；zip 层问题（`..`、绝对路径、符号链接、加密、ZIP64） |
| `plugin.skill-frontmatter` | `SKILL.md` 开头不是 `---`，或缺 `name:` / `description:`，或缺闭合 `---` |
| `plugin.connector-entry` | `server.json` 没按严格 schema 写全（缺必填字段 / 字段拼错）或本身没过连接器检查 |
| `plugin.connector-packages` / `-remote` / `-icon` | 有 `packages[]`；端点非公网 https；图标不在 `server.json` 同目录 |
| `plugin.mcpb-package` | `.mcpb` 不是合法 zip、缺 `manifest.json`、`manifest_version` 不支持、入口不在包内 |
| `plugin.mcp-http` | http 贡献 URL 非公网 https；要 OAuth 的远端改做连接贡献 |
| `plugin.mail-host` | 邮件主机是 IP / localhost / 不含点 / 内网后缀 |
| `plugin.im-api-base` | im 贡献的 `apiBase` 缺失 / 非公网 https |
| `plugin.icon` | 未声明 `icon`（市场发布必须补）；声明了但文件缺失 / 不在包内 / 不是 `.svg` / `.png` / 超过 256 KiB；市场索引内联图标超过 64 KiB 时给 warning |
| `plugin.field-default`（warning） | `default` 与类型 / min-max 不符；sensitive 字段声明了 default |
| `PLUGIN_ENGINE_UNKNOWN`（安装期） | 能力模型条目的 `engine` 不在 core 引擎注册表：换已注册引擎，或改走执行型（§4.6 / §4.7） |
| community 提交含 `runtime` 被拒（安装期） | 执行型只允许 builtin / verified / developer 层级（§4.7） |
| 安装后「插件能力没生效」 | 正常——插件需要在 Bot 详情「插件」区块用 `+` 添加（或项目组设置）；用安装引导弹框的「立即添加到 Bot」 |

---

## 附录 A：`plugin.*` 检查项速览

（`validate --json` 报告里 `checks[].id` 的全集；error 会让 `pack` 拒绝产出、exit code 1。）

**error**：

| 检查项 | 触发条件 |
|---|---|
| `plugin.manifest-read` | 包根没有 `plugin.json`、超过 64KB、JSON 语法错误 |
| `plugin.manifest-format` | `format_version` 高于支持的 `1` |
| `plugin.manifest-schema` | 清单不符合 §3 的 schema（消息带路径，一次最多显示 3 条 issue） |
| `plugin.usage` | 缺少必填的 `usage`（启用说明）：写清启用后还要做什么（启用即用 / 需要连接账号 / 需要先添加账号再勾选绑定） |
| `plugin.manifest-namespace` | `id` 用了保留命名空间 |
| `plugin.files-path` | 贡献路径缺失 / 类型不对 / 符号链接 / 逃逸插件目录 |
| `plugin.files-limits` | 超过条目 / 单文件 / 解包体积上限 |
| `plugin.package-entries` | zip 层问题（`..`、绝对路径、符号链接、大小写重名、加密、ZIP64） |
| `plugin.skill-frontmatter` | frontmatter 缺失 / 不闭合 / 缺 `name:` / `description:` |
| `plugin.connector-entry` | `server.json` 没过连接器检查，或没过安装器严格 schema（缺必填字段 / 字段拼错） |
| `plugin.connector-packages` | 连接器条目带 `packages[]` |
| `plugin.connector-remote` | 端点非公网 https，或一个端点都没有 |
| `plugin.connector-icon` | 图标不在 `server.json` 同目录 |
| `plugin.mcpb-package` | `.mcpb` 不是合法 zip / 缺 manifest / 版本不支持 / 入口不在包内 |
| `plugin.mcp-http` | http 贡献 URL 非公网 https |
| `plugin.mail-host` | 邮件主机非公网域名 |
| `plugin.im-api-base` | im 贡献的 `apiBase` 缺失 / 非公网 https |
| `plugin.icon` | 未声明图标 / 声明了但文件缺失 / 溢出包目录 / 不是合法 SVG / PNG / 超过 256 KiB；超过 64 KiB 时另有市场化 warning |

**warn**（不拦打包，但应修掉）：`plugin.manifest-metadata`（缺 description / author /
homepage / engines）、`plugin.readme`（缺包根 README.md）、`plugin.icon`（图标超过 64 KiB 的
市场化上限，市场卡片会回落默认图标）、`plugin.field-default`（§3.3 的 default 用法问题）。

**info**（说明性）：`plugin.capabilities`（能力概述预览 + config / 实例计数）、
`plugin.permissions`（同意卡将展示的权限推导：主机 / OAuth 范围 / MCPB / 邮件 / IM）、
`plugin.icon`（图标已采纳）、`plugin.mcpb-package`（结构合法提示）、`plugin.mcp-http`
（公网 https 确认）、`plugin.im-transport`（transport / 建号方式确认）、
`plugin.mcp-header-scheme`（header 凭据方案声明提示，§4.3）、
`plugin.mcp-header-optional`（实例模版可选 header 行为提示：首次保存留空不发、编辑留空
保留已存值，§4.3）、`plugin.mcp-header-fixed`（实例模版固定值 header 提示：无表单字段、
恒定发送、值公开不放凭据，§4.3）、`plugin.mcp-max-tools`（http 贡献放宽每服务器工具数
上限的提示，§4.3）。

`--json` 校验报告（`mode: "plugin"`、`schemaVersion: 1`）适合 CI；同一实现也是安装管线的
校验层。宿主侧开发的检查项锚点见
[packages/app-validator/README.md](../packages/app-validator/README.md#plugin-packages)。

注意：capabilityModels / runtime / env / masked 没有专属检查项——它们全部在 shared schema
层校验（表现为 `plugin.manifest-schema` error）；引擎存在性与 runtime 层级 / hostApi / entry
在安装管线校验（§4.6 / §4.7）。

---

## 附录 B：宿主侧菜谱——新增一类能力类型

（给 KepCup 宿主开发者；插件作者无需关心。机制目标是：任何一步都不触碰其他类型与既有插件。）

1. **shared 清单**：`contributions` 加一个可选字段（additive，`format_version` 不变；
   strict schema 下旧清单不受影响）。
2. **core 注册表**：实现 `CapabilityKindAdapter`（`packages/core/src/plugins/kinds.ts`）并
   追加进 `CAPABILITY_KINDS`——投影顺序、覆盖率测试、同意项映射全部由注册表派生。
3. **四个 per-kind 手工点**（注册表派生不了、必须逐一核对）：
   ① shared `PLUGIN_INSTANCE_KINDS`（若可实例化）；② `PluginInstanceStore.countsOf` 的
   `kind in (…)` 计数列表；③ `pluginCapabilitySummary` 的该 kind 文案与
   `pluginCapabilitySummaryFromCategories` 的标签；④ `kinds.ts#mergeConsentItems` 的
   consent key → items 数组收口。
4. **实例落地**：如需实例，实现 `InstanceMaterializer` 并
   `registerMaterializer(kind, …)`（拆数据必须幂等；崩溃窗口参照 mail 的启动对账）。
5. **渲染端**：该 kind 的卡片管理视图适配与 i18n（用户可见类别名，协议不可见）。
6. **迁移**：若扩展 `plugin_instances.kind` 的 CHECK，新增迁移（SQLite 重建表）。

两个纪律：**邮件式「贡献 = 供给规范」**——贡献声明默认值与锁定项，实例由用户创建、
materializer 落地（领域行通过外键 `ON DELETE SET NULL` / 级联与实例行保持单一属主）；
**`directory` / `file` 字段值**——宿主只按字符串存储，存在性与安全校验是消费方
（适配器 / materializer）的责任（§3.3）。

---

## 附录 C：本仓库的真实样板

- `plugins/skill-mineru-api`——技能类 + 凭据注入（masked + env）+ 管理设置页 + 云端 API
  降级选路，全流程最新实例；
- `plugins/dashscope-t2i`——执行型（runtime 段 + 自带代码，Qwen-Image 文生图）；
  `plugins/reference-media`——SDK 教学假实现（media 契约各方法的最小写法）；
- `plugins/dashscope` / `plugins/volcengine-ark`——能力模型数据型（capabilityModels 条目 +
  内置引擎）；
- `plugins/mail-163` / `plugins/mcp-tencent-docs`——实例型两个方向（mail 厂商锁定端点 /
  mcp http 厂商模版 + `scheme: 'bearer'`）；
- `plugins/im-wechat`——IM 扫码建号样板；`plugins/mcp-sciverse`——内嵌 MCPB 样板。
