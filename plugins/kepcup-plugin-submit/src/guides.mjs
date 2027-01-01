/**
 * 内置开发者指南（精简自仓库 plugins/HOW-TO-CREATE-A-PLUGIN.md；随插件打包，
 * 安装后不依赖 KepCup 仓库即可查阅）。各主题按需读取，不塞进工具描述。
 */
import { ToolError } from './lib.mjs';

export const GUIDE_TOPICS = [
  {
    id: 'overview',
    title: '总览：形态与安装管线',
    body: `# KepCup 插件开发总览

插件是**声明式贡献包**：包内不运行代码（唯一例外是执行型 D125 的 \`runtime\` 段），由 plugin.json 声明能力，宿主安装后投影到各项服务。

## 先选形态

| 形态 | 清单声明 | 内容 |
|---|---|---|
| 技能 | \`contributions.skills\` | \`skills/<name>/SKILL.md\`（frontmatter 含 name / description） |
| 连接器 | \`contributions.connectors\` | \`connectors/<slug>/server.json\` + 图标 |
| 工具（MCP） | \`contributions.mcp\` | 内嵌 MCPB（\`kind: mcpb\`）或远端 http；\`instances: ['mcp']\` 时为实例模版 |
| 邮件 / IM | \`instances\` + 恰一份对应贡献 | 实例供给规范（账号由用户添加） |
| 能力模型（数据型） | \`instances: ['capability-model']\` + \`contributions.capabilityModels\`（带 engine） | 纯数据条目 |
| 执行型（D125） | 同上但不填 engine + \`runtime\` 段 | esbuild 单文件 ESM \`dist/main.js\`，跑在宿主 fork 的子进程里 |

## 安装管线

校验（清单 strict schema + 包结构 + 各贡献校验）→ 同意卡（展示从贡献推导的权限）→ 落盘到内容寻址目录 \`{pluginsDir}/{ns}/{name}@{version}\` → 登记 → 投影。
安装后插件能力**不会自动生效**：需要在 Bot 详情插件区块添加（或安装引导的「立即添加到 Bot」）。

## 信任分级

本地安装 = developer；社区/官方市场 = community / verified。tier 由市场策展决定，清单不能自述 tier / permissions（strict schema 直接拒绝）。
`,
  },
  {
    id: 'manifest',
    title: 'plugin.json 参考',
    body: `# plugin.json 参考（format_version 1）

最小示例：

\`\`\`json
{
  "format_version": 1,
  "id": "io.github.alice/doc-tools",
  "name": "文档工具集",
  "icon": "icon.svg",
  "version": "1.2.0",
  "description": "处理 Markdown / DOCX 的技能与工具",
  "usage": "启用即可使用：添加到 Bot 后会自动加载技能，无需再连接账号。",
  "author": { "name": "Alice", "url": "https://alice.example" },
  "homepage": "https://github.com/alice/doc-tools",
  "engines": { "kepcup": ">=0.6.14" },
  "platforms": ["darwin", "win32", "linux"],
  "contributions": { "skills": [{ "dir": "skills/hello" }] }
}
\`\`\`

## 顶层字段

- \`format_version\`：目前只能是 \`1\`。
- \`id\`：\`{namespace}/{name}\`（\`^[A-Za-z0-9][A-Za-z0-9.-]*/[A-Za-z0-9][A-Za-z0-9._-]*$\`，3–200 字符）；\`com.kepcup\` / \`local.kepcup\` 是保留命名空间。
- \`name\`：1–100 字符；\`version\`：semver（≤64 字符）。
- \`icon\`：包内 \`.svg\` / \`.png\` 相对路径；本地安装 ≤256 KiB，进入市场索引需 ≤64 KiB 且魔数合法（市场发布必须声明）。
- \`description\`：≤1000 字符；\`usage\`：**必填**，≤500 字符，写清启用之后还要做什么（启用即用 / 需要连接账号 / 先添加账号再勾选绑定，在哪个入口操作）。
- \`author\`：\`{ name(1–200), url?(https) }\`；\`homepage\`：https URL ≤500。
- \`engines\`：\`{ kepcup: ">=0.6.14" }\`；用到旧宿主不认识的新字段时必须抬高下限。
- \`platforms\`：darwin / win32 / linux；缺省 = 全平台。
- \`instances\`：最多 4 项且不重复，取值 \`mail | mcp | im | capability-model | ssh-host\`。
- \`config.fields\`：≤32 个字段（schema 见 fields-credentials 主题）。
- \`contributions\`：六类贡献；数量上限 技能 50 / 连接 20 / 工具 10 / 邮件 10 / IM 10 / 能力模型 32；邮件与 IM 各最多 1 份且必须与 \`instances\` 双向配对。
- 清单至少声明一类贡献或 instances；清单 ≤64KiB；**strict schema**：拼错 / 多写字段（含 tier / permissions）都会被拒。
- 包内 \`dir\` / \`file\` 一律相对 POSIX 路径：非空、≤300 字符、不以 / 开头、无反斜杠 / 冒号 / 控制字符、不能有空段 / . / ..；包内不允许符号链接。

## 清单字段文案注意

展示文本（name / description / 字段 title / description）写人话，不要出现协议词汇（OAuth / MCP / IMAP / SMTP / stdio / sse 等）；SKILL.md 正文是给 Agent 的指令，不受此限。
`,
  },
  {
    id: 'contributions',
    title: '各贡献类型的契约',
    body: `# 贡献类型契约

## 技能（skills）

- \`contributions.skills: [{ "dir": "skills/my-skill" }]\`，目录内必须有 \`SKILL.md\`，开头 \`---\` frontmatter（含 \`name:\` 与 \`description:\`）并以 \`---\` 闭合。

## 连接（connectors）

- \`contributions.connectors: [{ "file": "connectors/acme/server.json" }]\`；server.json 按连接器 catalog 严格 schema，至少一个远端端点（公网 https）；插件内连接器不能带 packages[]；图标与 server.json 同目录。

## 工具（mcp）

- 内嵌 MCPB：\`{ "kind": "mcpb", "id": "my-tool", "file": "mcp/my-tool.mcpb", "name": "...", "description": "..." }\`；.mcpb 是 ZIP，含 manifest.json（manifest_version 0.1/0.2/0.3），server.entry_point 在包内。
- 远端 http：\`{ "kind": "http", "id": "docs", "url": "https://mcp.example.com/mcp", "description": "..." }\`；url 必须是公网 https；需要 OAuth 的远端应做成连接贡献。
- 实例模版：清单声明 \`instances: ['mcp']\` 时，只允许 1 个 mcp 贡献，作为每账号一份的实例模板；mcpb 贡献必须用 instanceFields 声明每个账号要填写的字段（≤16），其 user_config 字段要与之镜像（同 key / type / sensitive / required / title / description）。
- 贡献 \`id\` 规则 \`[a-z0-9][a-z0-9-]{0,31}\` 且插件内唯一；更新时不要改 id（server id 由 id 推导，改动会丢失用户的工具审批 / 锁定）。

## 邮件 / IM

- 邮件：\`instances: ['mail']\` + 恰一份 \`contributions.mail\`；厂商插件 imap.host / smtp.host 成对锁定（公网域名），通用插件两侧留空（端点变成必填实例字段）。
- IM：\`instances: ['im']\` + 恰一份 \`contributions.im\`；\`apiBase\` 必须是公网 https；qrcode 建号不得声明 sensitive 字段，secret 建号须至少一个 sensitive 字段。

## 能力模型（capability-model）

- 数据型：条目 \`{ id, capability, model, engine, displayName?, description?, params? }\`；capability ∈ image / video / tts / asr / realtime / embedding / rerank / multimodal；engine 必须在宿主已注册引擎表中。声明条目必须同时声明 \`instances: ['capability-model']\`。
- 执行型（runtime）：条目不填 engine；清单加 \`runtime: { entry: "dist/main.js", hostApi: "^1", network: { allow: [...] }, instanceFields?, timeouts?, maxConcurrent? }\`；entry 是 esbuild 单文件 ESM（.js 需包根 package.json type=module）。执行型仅允许 builtin / verified / developer 层级，community 投稿含 runtime 会被拒。

## runtime 段（执行型）

- \`network.allow\`：≤32 条精确 host 或 *.domain；缺省禁用 host.net。
- \`instanceFields\`：≤16 个字段（与 config 同一字段 schema），敏感值进 secrets 并在调用时注入凭据。
- 执行型插件在社区投稿前请在仓库内运行 \`node scripts/scan-plugin-runtime.mjs --dir plugins/<x>\` 做静态扫描（native / eval / 动态远程 import / 域名白名单一致性）。
`,
  },
  {
    id: 'fields-credentials',
    title: '配置字段与凭据',
    body: `# 字段 schema 与凭据

\`config.fields\`、实例字段（instanceFields）、MCPB user_config 共用同一套字段 schema：

| 字段 | 说明 |
|---|---|
| \`key\` | 必填，\`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$\`，同字段集内查重 |
| \`type\` | \`string | number | boolean | directory | file\` |
| \`title\` | 必填，1–200 字符（表单标签） |
| \`description\` | ≤2000 字符 |
| \`required\` | 缺省 false |
| \`sensitive\` | 缺省 false；true = 只进 secrets（密码框，永不回显）；敏感字段不要声明 default |
| \`masked\` | 仅 type=string 且 multiple=false；非敏感字符串掩码回显（末 4 位可见） |
| \`options\` / \`maxLength\` / \`multiline\` | 仅 string；options 1–32 项且不能与 multiple 同用；maxLength 1–65536（multiple 时 ≤10000） |
| \`multiple\` | 数组值（每行一个） |
| \`default\` | config / 实例字段：不预填、不物化，只参与必填判定；MCPB user_config 会预填 |
| \`min\` / \`max\` | 仅 type=number |
| \`env\` | 仅 config.fields 有效：值注入为 Bot 任务命令的同名环境变量并登记脱敏；保留名（PATH / NODE_OPTIONS / AWS_ 等）会被拒 |

## 凭据怎么拿

- **技能插件**：config 字段声明 \`env\`（如 \`API_KEY\`），SKILL.md 里让 Bot 用 \`$API_KEY\`（不要写明文）。
- **MCPB 实例模版 / 执行型插件**：用 \`sensitive: true\` 的实例字段，宿主存 secrets 并在启动环境 / 凭据注入时提供。
- **mcp http 模版 header**：header 用 \`key\` 生成实例表单字段（sensitive 或普通），可声明 \`scheme: "bearer"\` 让宿主只存裸凭据、发送时补 Bearer 前缀；固定值 header（\`value\`）只放公开能力开关，绝不能放凭据。
`,
  },
  {
    id: 'security',
    title: '安全规则与限制',
    body: `# 安全规则

- 声明式插件包内不会被执行；本地执行只能通过内嵌 MCPB（启动配置在同意卡明示）；执行型插件走 \`runtime\` 段的受限子进程。
- 清单不得自述 tier / permissions 等信任字段（strict schema 直接拒绝）。
- 包内不允许符号链接、路径逃逸（.. / 绝对路径 / 反斜杠 / 冒号 / 控制字符）、大小写重名、加密条目、ZIP64。
- 面向主机的端点必须公网 https（连接 / http 工具 / IM apiBase）或公网域名（邮件）；内网 / 环回地址拒绝。
- 权限从贡献推导并展示在同意卡：description / author / homepage 缺失会有 warning。
- 清单与贡献里的用户可见文本展示前经宿主的文案清洗（控制字符 / 双向控制符等）。
`,
  },
  {
    id: 'validate-pack',
    title: '本地校验与打包',
    body: `# 本地校验、打包与安装边界

## 推荐流程

1. \`init_plugin\` 生成插件骨架（plugin.json + README + NOTICE + icon + 示例技能）。
2. 编辑 plugin.json 与贡献文件。
3. \`validate_plugin\` 校验插件目录，直到 0 error（warning 也尽量修掉）。
4. 打包成 \`.kepcup\`（ZIP）：在 KepCup 仓库内用 \`node packages/app-validator/dist/cli.js pack <dir> --out <file.kepcup>\`；\`pack\` 会按 \`.kepcup-ignore\` 排除开发期文件、跳过 \`.git\` / \`node_modules\` / 旧的 .kepcup、以及非执行型插件的顶层 \`dist/\`。
5. \`check_plugin_package\` 预检打包好的 .kepcup（sha256 / 体积 / ZIP 结构 / manifest / 图标 / 单文件 ≤5000 行 / 声明的包内文件），必须 ok=true 再投稿。

## 包限制（服务端复审同口径）

- .kepcup ≤200MiB；≤5000 个 ZIP 条目；解压后 ≤512MiB；plugin.json ≤64KiB；图标 ≤64KiB 且 SVG / PNG 魔数合法。
- 文本源码单文件 ≤5000 行（扩展名白名单：ts/tsx/js/jsx/mjs/cjs/mts/cts/py/go/rs/java/kt/kts/swift/rb/php/lua/sh/bash/zsh/ps1/bat/cmd/c/h/cc/cpp/hpp/cs/sql/css/scss/less/html/htm/vue/svelte；md / txt / json / yaml 不计）。
- README.md 放包根，详情页展示（投稿时作为 readmeMarkdown 上传，≤64KiB）。

## 本地校验器（validate_plugin）未覆盖项

- 不是完整 zod 严格 schema：mail / im 的专属字段组合、connector catalog 完整 schema 未逐条复刻。
- 不做执行型插件静态扫描（用仓库的 scripts/scan-plugin-runtime.mjs）。
- 内嵌 MCPB 只做基础结构检查（安装时宿主做完整校验）。
最终以仓库 kepcup-app validate + 服务端复审为准。
`,
  },
  {
    id: 'submit-review',
    title: '投稿与审核流程（Connect）',
    body: `# 投稿与审核（Connect 标准流程）

## 账号与登录

- 服务地址：\`https://connect.yihu.team\`，API 前缀 \`/api/v1\`。
- 登录只支持短信验证码（或第三方 OAuth，本插件只用短信）：验证码 5 分钟有效、60 秒重发间隔、单条最多 5 次尝试，超限 429 \`SMS_RESEND_TOO_SOON\` / \`SMS_RATE_LIMITED\`（带 Retry-After）。
- access token 15 分钟；refresh token 30 天滑动、会话上限 90 天；**refresh 轮换**，旧 refresh 重放会吊销整个会话。本插件用文件锁串行刷新，不会重放。
- 本插件的登录方式：\`get_login_command\` 给出终端命令，由用户在终端输入手机号与验证码（Agent 不接触验证码）；凭据保存在本机 \`~/.kepcup/plugin-data/io.kepcup/plugin-submit/\`（0600，不存明文手机号）。

## 投稿（三步，全部 Bearer）

1. \`POST /api/v1/me/plugins/uploads\`：\`{ pluginId, version, fileName, sizeBytes, sha256, encrypted? }\` → 返回 \`uploadId\` 与 OSS 预签名 PUT 地址（预签名 15 分钟过期，uploadId 24 小时有效）。
2. \`PUT uploadUrl\` 直传 .kepcup：**不带 Authorization**，原样带 uploadHeaders，禁止跟随重定向，流式上传。
3. \`POST /api/v1/me/plugins\`（新插件，请求体 \`{ uploadId, encrypted?, password?, readmeMarkdown? }\`）或 \`POST /api/v1/me/plugins/{pluginId}/versions\`（新版本，另加 \`releaseNotes?\` ≤4000 字符）。

- 名称 / 描述 / 图标 / 作者 / 分类 / engines 等元数据全部由服务端从 plugin.json 抽取，请求不传；新投稿 tier 固定 \`community\`；无 license 字段。
- 加密：\`encrypted=true\` 时 \`password\` 必须 8–128 字节（服务端只存 verifier）。
- 版本规则：新版本号必须严格大于当前最高版本；被拒（rejected）的版本也计入最高版本，所以纠错必须升版本号。有待审版本时不能再提交新版本（409）。被拒版本号也不能复用（409 PLUGIN_VERSION_EXISTS）。
- 存量官方条目 \`owner_user_id\` 为空：同 id 投稿会 409（不可用）/ 升版会 403，不能绕过，需维护者处理。

## 我的插件与管理

- \`GET /api/v1/me/plugins\` → \`{ items: MyPlugin[] }\`：没有分页 / 投稿详情 / 审核历史 / 通知接口；状态看 \`status\`（pending_review | published | rejected | unpublished | destroyed）与 \`rejectReason\` / \`pendingVersion\` / \`latestVersion\`，只能轮询。人工审核无 SLA；通过后自动进入市场索引，不需要再推送签名索引。
- \`PATCH /api/v1/me/plugins/{pluginId}\`：改 name / description / readmeMarkdown。
- \`POST .../withdraw\`：撤回待审核投稿（新插件被撤回后会标记为 rejected/withdrawn）。
- \`POST .../unpublish\`：自主下架已上架插件（从市场索引移除；加密插件不退托管年费）。
- \`POST /api/v1/me/plugins/media\`：multipart 字段 \`file\` 上传 README 图片（PNG/JPEG/WebP/GIF ≤10MiB，拒 SVG；返回 mediaKey）；README 里写 \`kepcup-media://{mediaKey}\`，每插件最多 20 张。

## 工具调用注意

MCP 工具调用上限 60 秒：大包（约 20MB 以上）请拆成 \`create_plugin_upload\` → \`put_plugin_package\` → \`submit_plugin\` / \`submit_plugin_version\` 三步；小包可用 package_path 单步完成。
`,
  },
  {
    id: 'checklist',
    title: '投稿前自检清单',
    body: `# 投稿前自检清单

- [ ] plugin.json 只含允许字段；id 合法且不使用保留命名空间；version 大于线上最高版本（被拒版本也计入）。
- [ ] usage 写清「启用之后还要做什么」并在 500 字符内；engines.kepcup 声明了最低版本。
- [ ] description 写清装了能干什么（≤1000 字符）；author / homepage 齐全（https）。
- [ ] icon 指向包内 .svg / .png，≤64KiB 且是合法 SVG / PNG。
- [ ] 每个技能目录有 SKILL.md 且 frontmatter 含 name 与 description。
- [ ] 内嵌 .mcpb 含 manifest.json 且 entry_point 在包内；版本与 plugin.json 一致；user_config 与 instanceFields 镜像。
- [ ] 敏感字段标 sensitive: true 且无 default；实例模版的必填字段齐全。
- [ ] 文本源码单文件 ≤5000 行；包 ≤200MiB；没有符号链接 / 路径穿越 / 大小写重名。
- [ ] validate_plugin 0 error；打成 .kepcup 后 check_plugin_package ok=true。
- [ ] 提交前向用户明确确认：插件 id、版本、名称，以及将提交进入人工审核。
`,
  },
];

/** @param {string} topic */
export function getGuide(topic) {
  const wanted =
    topic === undefined || topic === null || String(topic).trim() === ''
      ? 'overview'
      : String(topic).trim();
  const entry = GUIDE_TOPICS.find((item) => item.id === wanted);
  if (entry === undefined) {
    throw new ToolError(
      'INVALID_INPUT',
      `未知的指南主题：${wanted}。可用主题：${GUIDE_TOPICS.map((item) => item.id).join(' / ')}。`,
    );
  }
  return entry.body;
}
