# KepCup Cloud Console

连接 **KepCup Cloud 运营台**（console，`/api/ops/*`）的插件：支持在同一个插件里添加**多个账号**（每个账号 = 一条运营 API Key），分别绑定给不同 Bot；覆盖运营台 **71 个可勾选 API 端点**（8 大类 / 21 小类）。API Key 只保存在本机密钥库，经环境变量注入工具进程，任何工具输出与错误消息都不回显 Key。

- 一条账号 = 一个运营 API Key（`kcp_ops_` 开头）；服务地址固定为 `https://console.inkcop.com`（不提供账号配置，如需变更随插件更新）；
- 端点目录内置在插件里（由仓库 `api-key-catalog.ts` 与 `openapi.yaml` 生成，与平台保持一致），不依赖运行时拉目录；
- 每个 Key 实际能调用的端点 = 平台创建 Key 时勾选的端点白名单 ∩ 该运营账号当前角色权限，**每次调用实时鉴权**。

## 安装前准备

1. 打开 KepCup Cloud 运营台（`https://console.inkcop.com`）→「运营与治理 → API Keys」，点击创建 API Key：
   - 按大类 / 小类勾选这个 Key 允许调用的端点（至少 1 个；可勾选范围见下表与 `search_endpoints`）；
   - 明文 Key（`kcp_ops_xxxxxxxx_…`）只在创建成功时返回一次，请立即保存；
   - 可选设置过期时间；需要不同权限 / 环境时分别创建 Key（Key 不能改白名单，变更需撤销后新建）。
2. 运营 API Key 与门户 API Key（`kcp_portal_`）**互不通用**；门户接口请用另一个插件 **KepCup Cloud Portal**。

## 添加账号并绑定给 Bot

1. 安装本插件。
2. 打开「扩展中心 → 已安装 → KepCup Cloud Console → 管理」，点添加账号，每条对应一个运营账号：
   - **账号名称**（选填）：如「生产运维」「值班账号」；会显示在 Bot 的工具描述前缀「当前账号：<名称>」里，多账号时用于确认目标；
   - **API Key**（必填，敏感字段）：粘贴 `kcp_ops_` 开头的运营 API Key（若粘贴带 `Bearer ` 前缀会自动去掉）；只进本机密钥库，不写入设置或日志。
3. 需要几个账号就添加几条；每个账号独立注入 Key、独立配置。
4. 到 Bot 详情展开「插件」卡片，勾选要交给这个 Bot 使用的账号（可只绑一个，也可绑多个让 Bot 按账号名称区分）。

## 能力与工具（6 个，两端插件同构）

| 工具 | 类型 | 作用 |
|---|---|---|
| `get_account_context` | 只读 | 当前账号信息：名称、scope、服务地址、脱敏 Key 前缀与格式检查、内置端点数量与目录版本（不发请求） |
| `test_connection` | 只读 | 向探测端点 `GET /api/ops/dashboard` 发一次请求，判断 Key 是否有效、scope 是否正确、是否勾选 / 有权限访问探测端点 |
| `search_endpoints` | 只读 | 检索内置端点目录：不带条件返回大类 / 小类概览；带 `query` / `group` / `subgroup` / `method` / `write` / `limit` 返回匹配端点列表 |
| `get_endpoint` | 只读 | 查看端点详情：路径参数、查询参数、请求体字段（必填 / 类型 / 枚举 / 说明）、响应说明、该用哪个调用工具 |
| `read_endpoint` | 只读（免确认） | 调用只读（GET）端点：`endpoint_id` + `path_params` + `query` |
| `call_endpoint` | 写操作（每次确认） | 调用写端点（POST / PUT / PATCH / DELETE）：`endpoint_id` + `path_params` + `query` + `body` + 可选 `idempotency_key`；自动生成并携带 `Idempotency-Key` |

工具数量固定为 6（161 个端点不逐个建工具），端点能力通过内置目录完整覆盖；两插件（Console / Portal）完全同构。

### 覆盖的端点（71 个可勾选端点，按大类）

| 大类 | 小类（端点数） |
|---|---|
| `overview` 值班概览 | `dashboard` 值班概览（1） |
| `tenants` 租户 | `tenant-read` 租户查询（3） |
| `deployments` 部署与作业 | `deployment-read` 部署查询与诊断（7）、`job-ops` 作业与队列（11） |
| `finance` 订单、支付与对账 | `orders-payments` 订单与支付查询（3）、`invoices` 发票（3）、`refunds` 退款查询与重试（3）、`webhook-events` 支付回调事件（1）、`reconciliation` 对账（4） |
| `cases` 工单与异常队列 | `cases` 异常队列 / 异常项（4）、`tickets` 客户支持工单（4） |
| `catalog` 套餐、资费与台账 | `catalog-read` 套餐资费 / 镜像 / 发布查询（5） |
| `cloud` 云资源 | `cloud-read` 云资源与操作日志查询（2） |
| `governance` 治理与合规 | `audit` 审计与导出（6）、`compliance` 合规证据（1）、`approvals` 审批（2）、`controls` 事故控制 / 留置查询（2）、`privacy` 隐私请求（1）、`notifications` 通知与模板（6）、`ops-users` 运营账号查询（1）、`signing-keys` 签名密钥目录查询（1） |

精确清单以插件内置目录（`search_endpoints`）为准，逐端点与 `apps/cloud/packages/contracts/src/api-key-catalog.ts` 对齐（有测试对账）。

**自托管（私有部署）授权视图**（0.1.1 起）：`GET /api/ops/deployments/{deploymentId}/self-host`（小类 `deployment-read`）可查看该部署的自托管授权状态：资格判定结果、机器码绑定情况与最新 / active license。机器码绑定与 license 生成 / 吊销 / 恢复属于需 `X-Ops-Reauth` 二次认证的危险运营操作，**不在**可勾选目录里，请到运营台人工操作。

**不包含**：API Key 管理与目录端点（`/api/ops/api-keys*`、`/api/ops/api-key-catalog`，仅交互式会话可调）、需要 `X-Ops-Reauth` 二次认证的 42 个危险运营操作（平台目录已排除，无法用 API Key 勾选或调用；含自托管机器码绑定 `POST /api/ops/deployments/{deploymentId}/self-host/machine-code` 与 license 处置 `POST /api/ops/deployments/{deploymentId}/self-host/license/actions`）、认证类 / 支付回调 / 运行时路由。

## 调用约定

- 认证：`Authorization: Bearer <API Key>`，不发 Cookie、不发 `X-CSRF-Token`；
- 写操作（POST / PUT / PATCH / DELETE）自动携带 `Idempotency-Key`（每次调用新生成的唯一值，可用 `idempotency_key` 覆盖；≤200 字符）；
- 请求参数严格按内置目录校验：未声明的路径 / 查询参数、缺失必填参数、请求体缺必填字段或含未定义字段都会在发请求前报错并给出可用字段；
- 响应统一转成可读 JSON（过长截断并附提示）；错误映射成中文可读提示：

| 状态 / 错误码 | 提示含义 |
|---|---|
| 401 `API_KEY_INVALID` / `API_KEY_REVOKED` / `API_KEY_EXPIRED` / `API_KEY_OWNER_INACTIVE` | Key 无效 / 已撤销 / 已过期 / 所属运营账号停用 → 重新生成 Key 或检查账号状态 |
| 403 `API_KEY_ENDPOINT_NOT_ALLOWED` | 当前 Key 未勾选该端点 → 到 console 重新生成 Key 并勾选对应大类 / 小类 |
| 403 `API_KEY_SCOPE_MISMATCH` | 用错端（本插件只能 `kcp_ops_` Key；portal Key 请用 KepCup Cloud Portal） |
| 403 `FORBIDDEN` / 404 `ORG_NOT_FOUND` | 创建者角色或组织成员身份不足 / 资源不存在 |
| 403 `IP_NOT_ALLOWED` | 出口 IP 不在运营账号的 IP 白名单内 |
| 403 `API_KEY_REAUTH_UNSUPPORTED` | 需要二次认证的危险操作不支持 API Key，回运营台人工操作 |
| 429 `RATE_LIMITED` | 按 `Retry-After` 自动退避重试（最多 2 次；单次等待 >15 秒或重试仍失败则报错提示稍后重试；限流 600 次/分钟/Key） |
| 3xx 重定向 | 不跟随重定向（避免把 Key 转发到其它地址），提示检查本机网络或代理 |
| 其他 4xx / 5xx | 透传服务端 `message` / `details` / `requestId` 并给出中文建议 |

## 本地开发、构建与测试

```sh
cd plugins/mcp-kepcup-cloud-console
node scripts/generate-catalog.mjs          # 从 api-key-catalog.ts + openapi.yaml 生成 src/generated/catalog.mjs
node build.mjs                             # 刷新目录 + 校验清单一致性 + esbuild 单文件 + 生成 mcp/kepcup-cloud-console.mcpb
node --test test/catalog.test.js test/lib.test.js test/integration.test.js   # 本地 mock，不联网
```

打包 `.kepcup`（仓库根目录执行）：

```sh
node packages/app-validator/dist/cli.js validate plugins/mcp-kepcup-cloud-console
node packages/app-validator/dist/cli.js pack plugins/mcp-kepcup-cloud-console \
  --out plugins/mcp-kepcup-cloud-console/dist/kepcup-cloud-console-0.1.1.kepcup
```

本地安装：KepCup → 扩展中心 → 从本地文件安装 → 选择 `.kepcup`（本地开发者包会有「未审核」提示）。

- 调试：设置 `KEPCUP_CLOUD_CONSOLE_DEBUG=1` 可把请求方法 / 路径 / 状态写到 stderr（不含 API Key）。
- 端点目录漂移检查：`node scripts/generate-catalog.mjs --check`（测试也会跑同一对账）。

## 限制与已知事项

- **收紧的校验**：查询参数与请求体顶层字段按目录严格校验（防止拼错参数被静默忽略）；如平台新增了端点或字段，需要重新生成目录并更新插件版本。
- **不做多步编排**：一次工具调用对应一个端点；批量或需要上下文的流程由 Bot 分步调用。
- **不缓存响应**：每次调用实时请求平台；同一 `Idempotency-Key` 的重放语义由平台负责。
- **错误信息脱敏**：成功响应与错误消息在回传前统一脱敏 Key（含 URL 编码形态）；服务端若回显其它敏感字段由平台自身掩码策略决定。
