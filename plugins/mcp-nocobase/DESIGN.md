# `mcp-nocobase` 插件设计文档（方案 A · 修订版）

本文档指导编程 Agent 在 `plugins/mcp-nocobase/` 下实现并交付 **NocoBase 管理插件**，使 KepCup Bot 能在用户授权角色范围内代管 NocoBase 实例（数据 CRUD、复杂查询、数据表/字段、工作流、角色权限与用户）。

**修订说明**：原设计基于对 NocoBase 的假设；本次已核对 NocoBase 2.x 源码与官方文档，修正了版本前提、`x-role` 语义、header 必填约束、默认工具语义与端点细节。修正项见 §1.3，实现以本修订版为准。

**1.1.0 修订（2026-12-13）**：应产品要求取消「系统管理能力」实例字段——用户不再填写能力清单，插件改为在清单里声明固定值 header（`headers[].value`），每个实例恒定发送 `x-mcp-packages: @*`，让 NocoBase 返回**核心接口 + 所有带作用域且提供 swagger 的已启用插件**的工具。宿主侧新增 `headers[].value` 契约（`value` 与 `key` / `scheme` / `required: false` / `title` / `description` 互斥，不生成表单字段、值不落 secrets、拒绝凭据类 header 名）与 `maxTools`（每服务器工具数上限覆盖，硬顶 1024）：NocoBase 全量接口远超宿主默认 64 个工具的截断线，本插件声明 `maxTools: 1024`，只影响该插件实例。`engines.kepcup` 抬到 `>=0.6.19`（v0.6.17 / v0.6.18 已发布且不含这两个字段）。权限边界完全交给 NocoBase 角色授权，插件不再提供逐能力开关。

参考基线：
- KepCup 插件规范：`plugins/HOW-TO-CREATE-A-PLUGIN.md`（§3 清单、§4.1 技能、§4.3 工具实例模板、§8 安全与文案规则、§10 校验命令）
- 清单 Schema 单一事实来源：`packages/shared/src/domain/plugin-manifest.ts`
- 同类模板样板：`plugins/mcp-tencent-docs/plugin.json`
- NocoBase 官方 MCP 文档：`https://nocode.docs.nocobase.com/ai/mcp/`
- NocoBase API Keys 文档：`https://nocode.docs.nocobase.com/integration/api-keys/usage`
- NocoBase 源码：`packages/plugins/@nocobase/plugin-mcp-server/src/server/{plugin,mcp-tools,crud-tool}.ts`

---

## 1. 架构定位与核心约束

### 1.1 插件形态
采用 **「通用远端工具实例模板（`instances: ["mcp"]` + `kind: "http"`）+ 管理技能（`skills`）」** 零代码方案：

1. **工具接入层（`contributions.mcp`）**：对接 NocoBase 内置插件 `@nocobase/plugin-mcp-server` 暴露的 **Streamable HTTP** 端点 `https://<host>/api/mcp`（子应用 `https://<host>/api/__app/<app_name>/mcp`）。
2. **实例模板模式（`url: ""`）**：不锁定域名，用户在扩展中心「管理」中自行添加多个 NocoBase 实例（测试/生产、不同角色账号）。凭据由宿主加密存入 secrets，`scheme: "bearer"` 自动补 `Bearer ` 前缀。
3. **行为引导层（`contributions.skills`）**：内置 `nocobase-admin` 技能，约束 Bot「先查结构再写」「高危操作二次确认」「403 不绕行」。

### 1.2 硬性前置条件
- **NocoBase 2.1+**（`@nocobase/plugin-mcp-server` 首个版本 `2.1.0-alpha.9` 发布于 2026-03，**2.0 及更早版本没有该插件**）。
- NocoBase 侧启用内置插件 **`AI: MCP server`**（`@nocobase/plugin-mcp-server`，默认启用）与 **`Auth: API keys`**（`@nocobase/plugin-api-keys`）。
- NocoBase 的 `APP_KEY` 环境变量必须已配置且保持稳定；`APP_KEY` 变更会使全部 API Key 失效。
- **公网 HTTPS 约束**：实例 materializer 用 `isSafeDirectoryRemoteUrl` 校验端点，实际拒绝：非 `https`、带 userinfo、`localhost` / `*.localhost`、IPv4/IPv6 字面量、无点主机名。**它不拒绝 `.local` / `.internal`，也不做 DNS 解析**（连接期 SSRF 守卫只覆盖 `source.kind === 'plugin'`，不覆盖实例来源）。因此「内网不可用」只对 IP 字面量与无点主机成立；文档措辞不要承诺拦截 `.local`。
- **用户可见文案禁词**（`HOW-TO-CREATE-A-PLUGIN.md` §8）：`plugin.json` 的 `name`、`description`、`usage`、`contributions.mcp[].description`、字段 `title` / `description` 中不得出现 `MCP`、`OAuth`、`stdio`、`sse`、`streamable-http` 等协议术语。改用「应用接口地址」「接口密钥」「扩展工具」。**必要的技术字符串**（端点路径 `/api/mcp`、插件标识、header 名）不属于协议术语禁词。`SKILL.md`、`README.md` 面向 Agent / 技术配置指南，不受此限。**该校验器不自动检查**（无对应 check id），必须人工复核。

### 1.3 调研修正（原设计 → 实测）

| 项 | 原设计 | 实测结论（以此为准） |
|---|---|---|
| NocoBase 版本 | 未限定 | **必须 2.1+**；1.x 无此插件 |
| 端点 / 传输 | `/api/mcp` | 正确；**Streamable HTTP，无状态**（不下发 `Mcp-Session-Id`） |
| `Accept` 头 | 未提及 | NocoBase 侧要求 `Accept: application/json, text/event-stream`；KepCup 使用的 `@modelcontextprotocol/sdk@1.32.1` 客户端已自动携带，**无需插件处理** |
| 认证 | Bearer API Key | 正确：`Authorization: Bearer <key>`；Key 为 JWT，**只绑定一个角色** |
| `x-role` | 建议可选注入 | **API Key 场景下被忽略**：`setCurrentRole` 中间件中 `authTokenRole` 优先，直接覆盖 `X-Role`。**删除该 header** |
| `x-mcp-packages` | 可选，留空则仅数据工具 | 语义正确（逗号分隔、未带 `@` 自动补 `@nocobase/`、仅支持尾缀 `*` 通配；缺省 = **零** swagger 工具）。1.0.0 曾把它做成可选 header 表单；**1.1.0 改为固定值 `@*`**（匹配所有 `@` 开头的作用域包；未加 scope 的第三方包不匹配），不再让用户填写 |
| 默认工具 | 6 个 CRUD + 可发现表结构 | 6 个工具**注册在工具列表末尾**；固定 `x-mcp-packages: @*` 后，核心接口与已启用插件的 `collections_*` / `fields_*` 等工具出现（实际权限仍由角色决定）。工具总数超过宿主上限时，末尾的通用工具可能先被截断 |
| `resource_update` | 单记录 | 支持 `filterByTk` **或** `filter`，可批量 |
| 速率 / 分页 | 未说明 | 插件无速率限制；list 默认 `pageSize = 20`，无上限；`resource_query` 有 `limit`/`offset` |
| 表结构发现 | 需系统包 | `collections:list` **对所有登录用户放行**（但结果被精简为 key/name/title/description）；字段用 `collections.fields:list` + `sourceId=<collection>`。因此**不开系统包也能只读表结构**，只是没有 `collections_*` 工具名，需走 `resource_list` |
| 文案禁词校验 | 以为有自动检查 | 校验器**没有**禁词检查，纯人工复核 |

---

## 2. 核心能力增强：MCP header 模板支持「可选」与「固定值」

1.0.0 依赖「可选 header」（§2.1–§2.6）让系统管理能力可留空；1.1.0 取消该表单字段后，改用
**固定值 header**（§2.7）——清单即值、恒定发送。两项能力都必须由宿主先行落地。

### 2.1 契约（`packages/shared/src/domain/plugin-manifest.ts`）
`pluginMcpHeaderTemplateSchema` 增加三个可选字段（保持 `strictObject`，向后兼容）：

```ts
export const pluginMcpHeaderTemplateSchema = z.strictObject({
  name: z.string().regex(PLUGIN_MCP_HEADER_NAME_PATTERN, { message: 'invalid HTTP header name' }),
  key: z.string().regex(PLUGIN_FIELD_KEY_PATTERN).optional(),
  scheme: z.enum(MCP_HEADER_SCHEMES).optional(),
  /** 默认 true。false = 实例表单非必填；首次保存留空时不写 secret、请求不携带（编辑留空沿用已存值）。 */
  required: z.boolean().default(true),
  /** 表单标题覆盖（缺省用 header 名）；用于把技术 header 展示成用户能懂的能力名。 */
  title: z.string().min(1).max(200).optional(),
  /** 表单说明覆盖（缺省按 scheme 生成）。 */
  description: z.string().max(2000).optional(),
});
```

约束：
- `required: false` 仅对 `auth: 'headers'` 的 http 模板有意义；schema 无需额外互斥（`auth: 'none'` 本就不允许 headers）。
- header **名称**大小写不敏感唯一（`Authorization` / `authorization` 视为重复，schema 拒绝）；否则 materializer 的 secret 名与 `headers` 映射会互相覆盖。
- `title` / `description` 是**用户可见文案**：插件作者需遵守 §8 禁词（不得出现 `MCP` 等协议术语）。
- 不引入 `default`（默认值会让「最小权限」变成「默认全开」，与安全目标冲突）。

### 2.2 表单字段生成（`packages/core/src/plugins/kinds.ts`）
`mcpInstanceFields` 的 header 循环改为：

```ts
fields.push({
  key: mcpHeaderFieldKey(header),
  type: 'string',
  title: header.title ?? header.name,
  description: header.description ?? <现有 scheme 文案>,
  required: header.required !== false,
  sensitive: true,
  masked: false,
  multiple: false,
});
```

渲染层 `McpInstanceForm.svelte` / `PluginFieldForm.svelte` 已按 `field.required` 决定校验与「必填」标记，**无需改动**（实现时验证即可）。

> 1.1.0 起，固定值 header（`value !== undefined`）在循环开始时 `continue`：不生成实例字段，也不参与字段键去重；发送行为见 §2.7。

### 2.3 实例落地（`packages/core/src/plugins/materializers/mcp.ts`）
把「声明了哪些 header」与「本次实际生效哪些 header」分开：

- 解析每个 header 的值：`ctx.values[key]` → `ctx.readStoredSecret(key)` → 无。
- `required !== false` 且无值：维持现状，抛 `INVALID_INPUT('缺少 <name> 的值')`。
- `required === false` 且无值：**跳过**——不写 secret、不列入 `server.headers`、请求不发送。
- 有值：写 secret（按 `scheme` 归一化），列入 `server.headers`（`secret:header:<name>` 占位）。
- `buildServer` 必须只收录「生效」的 header；`auth` 取 `生效 headers > 0 ? 'headers' : 'none'`。
- update 语义保持现有「缺省 = 保留存值」；因此**可选 header 一旦保存过就无法通过留空清空**——README / 技能中写明「如需移除请删除实例后重建」。

### 2.4 校验器（`packages/app-validator/src/plugin/validate.ts`）
为可选 header 追加 `info` 检查（不改变 error 门槛）：

- check id：`plugin.mcp-header-optional`
- 文案：说明首次保存留空时不写 secret、不发送；编辑时留空沿用已存值——两段行为都要写进插件文档。

### 2.5 文档（`plugins/HOW-TO-CREATE-A-PLUGIN.md`）
在 header 模板说明处补一段：`required` / `title` / `description` 三个可选字段的语义与安全建议（能力开关类 header 用 `required: false`，凭据类 header 保持必填）。

### 2.6 核心增强的验收
```sh
pnpm --filter @kepcup/shared build
node scripts/run-tests.mjs run \
  packages/shared/test/unit/plugin-manifest.test.ts \
  packages/core/test/unit/materializer-mcp.test.ts \
  packages/core/test/unit/mcp-header-scheme.test.ts \
  packages/core/test/integration/mcp-header-scheme.test.ts \
  packages/core/test/integration/plugins-instances.test.ts
pnpm --filter @kepcup/core typecheck
```
必须覆盖：可选 header 留空 → 无 secret / 无 header / `auth: 'none'`；必填 header 留空 → 仍抛错；`title`/`description` 覆盖生效；update 留空保留存值。固定值 header 另需覆盖：不生成表单字段、原样进 `server.headers`、不写 secret、可填 header 迁移为固定值时清理旧镜像 secret、互斥字段 / 凭据类 header 名 / 非 ASCII 值被 schema 拒绝、非模版 http 贡献声明 headers 被 schema 拒绝。

### 2.7 1.1.0 新增：固定值 header（`headers[].value`，宿主 `>=0.6.19`）

- **契约**：`pluginMcpHeaderTemplateSchema` 增加 `value`（1..2000 字符、无首尾空白、无换行、
  仅可打印 ASCII + TAB、不得以 `secret:` 开头）。`value` 与 `key` / `scheme` /
  `required: false` / `title` / `description` **互斥**（schema 直接拒绝）；凭据类 header 名
  （`Authorization` / `Cookie` / `X-Api-Key` 等）也直接拒绝。声明 `value` 的 header 不生成
  实例字段，也不参与实例字段键去重。非实例模版的固定 http 贡献声明 `headers` 会被 schema
  拒绝（projector 不发送它们）。
- **落地**：`mcpInstanceFields` 跳过固定值 header；materializer 把清单值原样写进
  `server.headers`（不落 secrets），并清理同一实例历史上作为可填 header 保存过的
  `mcp:{serverId}:header:{name}` 镜像（回滚靠 `previousValue`）。实例级 secret
  `plugin:{scope}:instance:{id}:{key}` 保留到实例删除（非凭据，且未来重新声明同名字段
  时可复用）。
- **校验器**：实例模版上给一条 `plugin.mcp-header-fixed` info（无表单字段、恒定发送、值公开
  不放凭据）；报告只含 header 名与长度，不回显值。
- **本插件用法**：`{ "name": "x-mcp-packages", "value": "@*" }`。NocoBase 的
  `normalizePackagePatterns` 对 `@*` 不做 `@nocobase/` 补全，`matchesPackagePattern` 按
  `startsWith('@')` 匹配**所有作用域包**；实际出工具的是 NocoBase 核心接口 + 已启用且提供
  swagger 的带 scope 插件，未加 scope 的第三方包不匹配。请求缺省不带该 header 时 NocoBase
  只返回 6 个通用工具（`DEFAULT_MCP_PACKAGE_PATTERNS = []`），且这 6 个工具排在列表末尾。
- **安全**：值写在公开清单里，只能放能力开关；凭据仍走 `Authorization` + secrets。工具可见
  不等于有权限，NocoBase 角色 ACL 仍是唯一执行边界。
- **工具数上限**：宿主默认每 server 只注册前 64 个工具（`MCP_TOOLS_PER_SERVER_MAX`），而
  NocoBase 核心 swagger 就有 51 个、叠加插件后远超 64。宿主为此新增受管
  `contributions.mcp[].maxTools`（1..1024，落在 `McpServer.maxTools`，用户不可编辑）；
  本插件声明 **1024**（硬顶），只放宽该插件实例，降低截断概率。超过 1024 的工具会被
  `tools.slice(0, cap)` 直接丢弃（不可用），而不是进入 deferred；由于 6 个通用工具排在
  最后，极端情况下它们可能先被截掉。已注册的大工具面再由 codemode 的 deferred /
  tool_search（任务面）或 capability_search（对话轮）按需检索。

---

## 3. 目录与文件规划

```text
plugins/mcp-nocobase/
├── DESIGN.md                        # 本设计文档（.kepcup-ignore 排除，不进发布包）
├── plugin.json                      # 插件清单（strictObject）
├── icon.svg                         # 原创图标（≤ 64 KiB）
├── README.md                        # 扩展中心详情页 + NocoBase 侧配置引导
├── NOTICE.md                        # 来源声明
├── .kepcup-ignore                   # 写入 DESIGN.md
└── skills/
    └── nocobase-admin/
        └── SKILL.md                 # Bot 操作 NocoBase 的工作流与安全纪律
```

---

## 4. 各文件实现规范

### 4.1 `plugin.json`

```json
{
  "format_version": 1,
  "id": "io.kepcup/mcp-nocobase",
  "name": "NocoBase",
  "icon": "icon.svg",
  "version": "1.1.0",
  "description": "连接你的 NocoBase 应用，让 Bot 在授权角色范围内查询、写入业务数据，并使用应用已启用插件暴露的接口能力。",
  "usage": "启用后还需要添加应用实例（需 NocoBase 2.1+）：先在 NocoBase 后台确认内置接口服务插件已启用，并开启「认证：API 密钥」、生成对应角色的密钥，再到扩展中心 → 已安装 → NocoBase →「管理」填入应用接口地址（如 https://你的域名/api/mcp）与密钥（直接粘贴裸密钥即可，Bearer 前缀由插件自动补）；最后在 Bot 详情展开本插件卡片勾选绑定该实例。插件会自动请求应用已启用插件暴露的接口能力（带作用域且提供接口描述的包，以及 NocoBase 核心接口），实际可执行范围仍由密钥绑定角色在 NocoBase「角色与权限」中的授权决定——请为 Bot 创建专用角色并只授予必要权限。",
  "author": {
    "name": "KepCup",
    "url": "https://kepcup.com"
  },
  "homepage": "https://kepcup.com",
  "engines": {
    "kepcup": ">=0.6.19"
  },
  "instances": [
    "mcp"
  ],
  "contributions": {
    "mcp": [
      {
        "kind": "http",
        "id": "nocobase",
        "name": "NocoBase",
        "description": "读写 NocoBase 业务数据，并使用应用已启用插件暴露的接口能力；可执行范围由密钥绑定角色的权限决定。",
        "url": "",
        "auth": "headers",
        "maxTools": 1024,
        "headers": [
          {
            "name": "Authorization",
            "key": "apiKey",
            "scheme": "bearer"
          },
          {
            "name": "x-mcp-packages",
            "value": "@*"
          }
        ]
      }
    ],
    "skills": [
      {
        "dir": "skills/nocobase-admin"
      }
    ]
  }
}
```

要点：
- `engines.kepcup` 设为 `>=0.6.19`：1.1.0 用了本分支新增的 `headers[].value` / `maxTools` 字段，而 v0.6.17 / v0.6.18 已发布且不含它们；声明更低版本会让旧宿主解析清单失败（市场索引层按 engines 过滤）。发布顺序必须是先发宿主，再发插件 1.1.0。
- **不要声明 `instanceFields`**：http 实例的标题只取内置 `label`（materializer 不读 `note`），额外备注字段只会与内置「备注名」重复。`instanceFields` 仅对 mcpb 模板或需要额外非敏感配置的场景有意义。
- 凭据类 header（`Authorization`）走 secrets；`x-mcp-packages` 是固定值 header——清单即值、不落 secrets、不生成表单字段。值公开，绝不能放凭据（schema 拒绝已知凭据 header 名）。
- `maxTools: 1024`：NocoBase 核心 + 已启用插件接口远超宿主默认 64 个工具的截断线；该字段只放宽本插件实例（受管、用户不可编辑），其它 MCP 服务器不受影响。超过 1024 的工具仍会被丢弃，不能承诺“永不截断”。

### 4.2 `skills/nocobase-admin/SKILL.md`

frontmatter 必须扁平 `key: value`，`name` 与目录名一致，`description` ≤ 1024 字符且写明触发条件。

正文必须覆盖：

1. **工具构成**
   - 通用数据工具（通常存在；工具总数超过上限时可能被截断）：`resource_list` / `resource_get` / `resource_create` / `resource_update` / `resource_destroy` / `resource_query`。
   - 核心与插件接口工具：NocoBase 核心接口 + 全部带作用域且提供 swagger 的已启用插件（`collections_*` / `fields_*` / `workflows_*` / `roles_*` / `users_*` 以及其它已启用插件；工具名由「资源_动作」生成，实际以工具列表为准）。
2. **标准流程**
   - **先看结构再写**：`resource_list` 是**列记录**，不是列表结构。要确认表结构，先试 `collections_list` / `fields_list`（工具名以实际列表为准），或 `resource_list` + `resource: "collections"`（返回 key/name/title/description）再试 `resource: "collections.fields"` + `sourceId: "<表名>"` 拿字段。全部不可用（403 / 工具缺失）时，明确告知用户当前角色缺「数据源管理」权限，并请用户提供字段名，**严禁猜字段**。
   - **复杂查询用 `resource_query`**：`measures` / `dimensions` / `filter` / `having` / `orders` / `limit`，避免全量拉取。
   - **写前小样本**：先用 `resource_list` 带 `pageSize: 5` + `fields` 确认字段与数据形态。
   - **最小变更**：`resource_update` 只传要改的字段；批量更新必须显式给 `filterByTk` 或 `filter`。
   - **关联资源**：`users.roles` 这类关联资源用 `sourceId` 指定父记录。
3. **高危操作二次确认**（先列出表名、记录 ID/数量、变更内容、影响范围，等待明确确认）
   - `resource_destroy`（尤其批量）
   - 建/改/删数据表与字段
   - 修改角色权限、用户角色分配
   - 启用/停用/删除工作流
   - **`collections_setFields` / `collections_apply` 是全量替换语义**：未列出的现有字段会被删除，必须先取全量字段再改
4. **异常处理**
   - 401：密钥无效或过期（NocoBase 的 `APP_KEY` 变更会使密钥失效）→ 让用户重新生成并更新实例。
   - 403：当前密钥绑定角色无权限 → 引导在 NocoBase「角色与权限」补授权，不要绕行、不要改用其他实例。
   - 工具不可见：确认对应 NocoBase 插件是否启用且提供 swagger、角色是否有权限、实例工具数是否超过宿主上限（1024，超出部分被丢弃，通用工具排在末尾可能先被截断）；实例恒定请求核心与全部可用插件接口，无需用户填写能力清单。
   - 连接失败：确认地址以 `/api/mcp` 结尾（子应用 `/api/__app/<app>/mcp`）、公网 HTTPS 可达。
5. **数据纪律**：不要一次性拉全表；不要回显整行敏感字段；分页上限建议 ≤ 100。

### 4.3 `README.md`

面向用户，必须包含：

1. **功能简介**：业务数据查询/增删改、聚合统计；自动请求 NocoBase 核心接口与已启用插件暴露的接口能力（数据表/字段、工作流、角色权限、用户及其它插件），实际范围由角色权限决定。
2. **NocoBase 侧准备**
   - 版本要求 **NocoBase 2.1+**。
   - 确认已启用内置插件「AI: MCP server」与「认证：API 密钥」。
   - 建议新建专用角色并配置最小权限（不要直接用超级管理员）——这是能力范围的实际边界。
   - 在「API 密钥」中创建密钥并绑定该角色，设置有效期，复制密钥。
   - 接口地址：`https://<你的域名>/api/mcp`；子应用：`https://<你的域名>/api/__app/<应用名>/mcp`。
   - `APP_KEY` 必须固定，变更会让密钥全部失效。
3. **KepCup 接入步骤**：扩展中心 → 已安装 → NocoBase →「管理」→ 添加实例 → 填地址与裸密钥 → 保存；Bot 详情勾选插件并绑定实例。表单**没有**能力清单字段。
4. **能力范围**：通用 6 个数据工具通常存在（工具总数超过上限时可能先被截断）；核心与已启用插件接口作为工具出现；工具可见 ≠ 有权限，未授权通常 403（NocoBase 明确放行的只读接口除外）；要收窄能力请在 NocoBase「角色与权限」调整，插件不提供逐能力开关；上限 1024，超出部分不可用。
5. **常见问题**：401 / 403 / 工具缺失（含 1024 截断）/ 地址错误 / 内网不可用 / 从 1.0.0 升级（旧清单被 `@*` 取代、需保存并重开会话）。

### 4.4 `icon.svg`、`NOTICE.md`、`.kepcup-ignore`
- `icon.svg`：原创方形矢量图标（`viewBox="0 0 64 64"`），暖橙/琥珀色系，抽象几何标记；**不得复制 NocoBase 商标图形**；文件 ≤ 64 KiB。
- `NOTICE.md`：`Original plugin authored by KepCup for integrating with NocoBase.`
- `.kepcup-ignore`：`DESIGN.md`（打包排除）。

---

## 5. 验收与测试步骤

```sh
# 1. 静态校验（零 error；warning 需逐条解释）
node packages/app-validator/dist/cli.js validate plugins/mcp-nocobase

# 2. JSON 报告核对（plugin.icon / plugin.usage / plugin.mcp-header-scheme / plugin.mcp-header-fixed / plugin.mcp-max-tools）
node packages/app-validator/dist/cli.js validate plugins/mcp-nocobase --json

# 3. 打包验证（确认 DESIGN.md 未入包）
node packages/app-validator/dist/cli.js pack plugins/mcp-nocobase --out /tmp/mcp-nocobase.kepcup
unzip -l /tmp/mcp-nocobase.kepcup | grep -i design && echo "FAIL: DESIGN.md packed" || echo "OK"
```

### 运行时联调清单
1. 扩展中心 →「从文件夹安装…」选择 `plugins/mcp-nocobase`。
2. 「管理」添加实例：只填地址 + 裸密钥 → 保存 → 重开设置页确认密钥显示「已设置」，表单里**没有**能力清单字段。
3. Bot 绑定实例，发起只读查询（`resource_list` / `resource_query`）。
4. 确认 `collections_*` / `fields_*` 等核心与已启用插件工具出现（角色无权限时调用返回 403，而不是工具消失）；工具总数超过 1024 时确认宿主日志有截断记录。
5. 发起删除请求，验证 Bot 是否先二次确认。
6. 用无写权限角色的密钥发起创建，验证 403 原样透出且 Bot 不绕行。

---

## 6. 交付边界
- 本次交付包含：宿主固定值 header 能力（`headers[].value`）与每服务器工具数上限覆盖（`maxTools`，0.6.19）+ 插件 1.1.0（取消能力字段、恒定请求核心与已启用插件接口、上限 1024）+ 技能 / README / 校验与打包通过。
- 不包含：内网 `mcpb` 桥接、OAuth 接入、NocoBase 1.x 兼容、逐能力开关、超过 1024 个工具时的无损暴露。
