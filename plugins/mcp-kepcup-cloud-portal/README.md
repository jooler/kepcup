# KepCup Cloud Portal

连接 **KepCup Cloud 用户门户**（portal，`/api/portal/*`）的插件：支持在同一个插件里添加**多个账号**（每个账号 = 一条门户 API Key），分别绑定给不同 Bot；覆盖用户门户 **90 个可勾选 API 端点**（6 大类 / 14 小类）。API Key 只保存在本机密钥库，经环境变量注入工具进程，任何工具输出与错误消息都不回显 Key。

- 一条账号 = 一个门户用户创建的 API Key（`kcp_portal_` 开头）；服务地址固定为 `https://portal.inkcop.com`（不提供账号配置，如需变更随插件更新）；
- 端点目录内置在插件里（由仓库 `api-key-catalog.ts` 与 `openapi.yaml` 生成，与平台保持一致），不依赖运行时拉目录；
- **portal Key 是用户级的**：Key 不绑定组织，每次调用按创建者当前对目标组织的成员身份与角色实时鉴权（成员被移除或降权后立即收敛）；每个 Key 实际能调用的端点 = 创建 Key 时勾选的端点白名单 ∩ 创建者当前的角色权限。

## 安装前准备

1. 用**邮箱已验证**的门户账号登录 KepCup Cloud 用户门户（`https://portal.inkcop.com`），进入顶部导航「API Keys」，点击创建 API Key：
   - 按大类 / 小类勾选这个 Key 允许调用的端点（至少 1 个；可勾选范围见下表与 `search_endpoints`）；
   - 明文 Key（`kcp_portal_xxxxxxxx_…`）只在创建成功时返回一次，请立即保存；
   - 可选设置过期时间；Key 不绑定组织，实际权限还取决于创建者当前在目标组织里的角色（如 `viewer` 调用写接口会 403）。
2. 门户 API Key 与运营台 API Key（`kcp_ops_`）**互不通用**；运营台接口请用另一个插件 **KepCup Cloud Console**。

## 添加账号并绑定给 Bot

1. 安装本插件。
2. 打开「扩展中心 → 已安装 → KepCup Cloud Portal → 管理」，点添加账号，每条对应一个门户账号：
   - **账号名称**（选填）：如「我的门户账号」「公司财务」；会显示在 Bot 的工具描述前缀「当前账号：<名称>」里，多账号时用于确认目标；
   - **API Key**（必填，敏感字段）：粘贴 `kcp_portal_` 开头的门户 API Key（若粘贴带 `Bearer ` 前缀会自动去掉）；只进本机密钥库，不写入设置或日志。
3. 需要几个账号就添加几条；每个账号独立注入 Key、独立配置。
4. 到 Bot 详情展开「插件」卡片，勾选要交给这个 Bot 使用的账号（可只绑一个，也可绑多个让 Bot 按账号名称区分）。

## 能力与工具（6 个，两端插件同构）

| 工具 | 类型 | 作用 |
|---|---|---|
| `get_account_context` | 只读 | 当前账号信息：名称、scope、服务地址、脱敏 Key 前缀与格式检查、内置端点数量与目录版本（不发请求） |
| `test_connection` | 只读 | 向探测端点 `GET /api/portal/orgs` 发一次请求，判断 Key 是否有效、scope 是否正确、是否勾选 / 有权限访问探测端点 |
| `search_endpoints` | 只读 | 检索内置端点目录：不带条件返回大类 / 小类概览；带 `query` / `group` / `subgroup` / `method` / `write` / `limit` 返回匹配端点列表 |
| `get_endpoint` | 只读 | 查看端点详情：路径参数、查询参数、请求体字段（必填 / 类型 / 枚举 / 说明）、响应说明、该用哪个调用工具 |
| `read_endpoint` | 只读（免确认） | 调用只读（GET）端点：`endpoint_id` + `path_params` + `query` |
| `call_endpoint` | 写操作（每次确认） | 调用写端点（POST / PUT / PATCH / DELETE）：`endpoint_id` + `path_params` + `query` + `body` + 可选 `idempotency_key`；自动生成并携带 `Idempotency-Key` |

工具数量固定为 6（161 个端点不逐个建工具），端点能力通过内置目录完整覆盖；两插件（Console / Portal）完全同构。

### 覆盖的端点（90 个可勾选端点，按大类）

| 大类 | 小类（端点数） |
|---|---|
| `org` 组织与成员 | `org-read` 组织查询（7）、`org-write` 组织设置与成员管理（14）、`org-lifecycle` 注销与隐私合规（8）、`org-audit-export` 审计查询与数据导出（5） |
| `billing` 计费与订单 | `plans` 套餐与价格（1）、`subscriptions` 订阅管理（5）、`orders` 订单与支付（10）、`invoices` 发票与账单（4） |
| `deployments` 部署与运维 | `deployment-read` 部署查询与诊断（11）、`deployment-write` 部署生命周期与运维动作（8） |
| `retention` 保留与恢复 | `retention-read` 快照与保留查询（2）、`retention-write` 保留购买、恢复与彻底删除（7） |
| `support` 支持工单 | `support` 支持工单（5） |
| `notifications` 通知 | `notifications` 站内通知（3） |

精确清单以插件内置目录（`search_endpoints`）为准，逐端点与 `apps/cloud/packages/contracts/src/api-key-catalog.ts` 对齐（有测试对账）。

**私有部署（自托管）授权**（0.1.1 起，均属 `deployments` 大类）：

- `GET /api/portal/deployments/{deploymentId}/self-host`（`deployment-read`）：自托管授权资格与机器码状态（是否可生成 license 及可读原因）；
- `GET /api/portal/team-server/releases/latest`（`deployment-read`）：最新版 team-server Linux 发行产物信息（更新源 manifestUrl，供私有部署下载安装）；
- `POST /api/portal/deployments/{deploymentId}/self-host/machine-code`（`deployment-write`）：提交并绑定 team-server 机器码（同码重复提交幂等；已绑定其他码 `409 MACHINE_CODE_ALREADY_BOUND`；被占用 `409 MACHINE_CODE_IN_USE`）；
- `POST /api/portal/deployments/{deploymentId}/self-host/license/generate`（`deployment-write`）：按当前订阅资格生成 / 重签自托管 license（已有匹配 active license 时复用），返回后可用 `GET /api/portal/deployments/{deploymentId}/license/download` 下载 `.lic`；
- 下单（`POST /api/portal/orgs/{orgId}/orders`，`CreateOrderRequest` 新增字段）：`deploymentMode`（`managed` 默认 / `self_host` 私有部署，不创建云资源）与 `machineCode`（self_host 购买时可选提交的机器码）。

**不包含**：API Key 管理与目录端点（`/api/portal/api-keys*`、`/api/portal/api-key-catalog`，仅交互式会话可调）、认证类端点（登录 / 注册 / 邮箱验证 / MFA 等）、支付回调与运行时路由（平台目录已排除，无法用 API Key 勾选或调用）。

## 调用约定

- 认证：`Authorization: Bearer <API Key>`，不发 Cookie、不发 `X-CSRF-Token`；
- 写操作（POST / PUT / PATCH / DELETE）自动携带 `Idempotency-Key`（每次调用新生成的唯一值，可用 `idempotency_key` 覆盖；≤200 字符）；
- 请求参数严格按内置目录校验：未声明的路径 / 查询参数、缺失必填参数、请求体缺必填字段或含未定义字段都会在发请求前报错并给出可用字段；
- 响应统一转成可读 JSON（过长截断并附提示）；错误映射成中文可读提示：

| 状态 / 错误码 | 提示含义 |
|---|---|
| 401 `API_KEY_INVALID` / `API_KEY_REVOKED` / `API_KEY_EXPIRED` / `API_KEY_OWNER_INACTIVE` | Key 无效 / 已撤销 / 已过期 / 所属用户账号被禁用或删除 → 重新生成 Key 或检查账号 |
| 403 `API_KEY_ENDPOINT_NOT_ALLOWED` | 当前 Key 未勾选该端点 → 到 portal「API Keys」重新生成 Key 并勾选对应大类 / 小类 |
| 403 `API_KEY_SCOPE_MISMATCH` | 用错端（本插件只能 `kcp_portal_` Key；ops Key 请用 KepCup Cloud Console） |
| 403 `FORBIDDEN` / 404 `ORG_NOT_FOUND` | 创建者当前角色（或组织成员身份）不足 / 非该组织成员（实时收敛） |
| 403 `EMAIL_NOT_VERIFIED` | 创建者邮箱未验证 |
| 429 `RATE_LIMITED` | 按 `Retry-After` 自动退避重试（最多 2 次；单次等待 >15 秒或重试仍失败则报错提示稍后重试；限流 600 次/分钟/Key） |
| 3xx 重定向 | 不跟随重定向（避免把 Key 转发到其它地址），提示检查本机网络或代理 |
| 其他 4xx / 5xx | 透传服务端 `message` / `details` / `requestId` 并给出中文建议 |

## 本地开发、构建与测试

```sh
cd plugins/mcp-kepcup-cloud-portal
node scripts/generate-catalog.mjs          # 从 api-key-catalog.ts + openapi.yaml 生成 src/generated/catalog.mjs
node build.mjs                             # 刷新目录 + 校验清单一致性 + esbuild 单文件 + 生成 mcp/kepcup-cloud-portal.mcpb
node --test test/catalog.test.js test/lib.test.js test/integration.test.js   # 本地 mock，不联网
```

打包 `.kepcup`（仓库根目录执行）：

```sh
node packages/app-validator/dist/cli.js validate plugins/mcp-kepcup-cloud-portal
node packages/app-validator/dist/cli.js pack plugins/mcp-kepcup-cloud-portal \
  --out plugins/mcp-kepcup-cloud-portal/dist/kepcup-cloud-portal-0.1.1.kepcup
```

本地安装：KepCup → 扩展中心 → 从本地文件安装 → 选择 `.kepcup`（本地开发者包会有「未审核」提示）。

- 调试：设置 `KEPCUP_CLOUD_PORTAL_DEBUG=1` 可把请求方法 / 路径 / 状态写到 stderr（不含 API Key）。
- 端点目录漂移检查：`node scripts/generate-catalog.mjs --check`（测试也会跑同一对账）。

## 限制与已知事项

- **收紧的校验**：查询参数与请求体顶层字段按目录严格校验（防止拼错参数被静默忽略）；如平台新增了端点或字段，需要重新生成目录并更新插件版本。
- **用户级 Key 的鉴权**：portal Key 不绑定组织，调用时按创建者当前的组织成员身份与角色实时校验；成员被移除 / 降权后可能突然 403 / 404，属于平台设计。
- **不做多步编排**：一次工具调用对应一个端点；批量或需要上下文的流程由 Bot 分步调用（例如先用 `GET /api/portal/orgs` 查 `orgId`）。
- **不缓存响应**：每次调用实时请求平台；同一 `Idempotency-Key` 的重放语义由平台负责。
- **错误信息脱敏**：成功响应与错误消息在回传前统一脱敏 Key（含 URL 编码形态）；服务端若回显其它敏感字段由平台自身掩码策略决定。
