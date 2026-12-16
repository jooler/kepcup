# apps/cloud — KepCup Cloud（闭源云门户）

本目录承载 KepCup 企业版的**云门户产品**：用户在门户自助开通、付费、在阿里云创建并运行一台或多台团队服务端云主机实例，并在门户管理各实例的订阅、席位、授权、实例生命周期与资产保留；KepCup 官方在同一控制面上通过独立运营台运营产品。

与 `apps/team-server` 一样，本目录是**嵌套私有仓的挂载根**：公开仓只保留本 README，其余内容由根 `.gitignore` 忽略；真实代码与内部文档在私有仓中推进。

**设计版本**：v1.5.0（2026-12-15）。规格已按“两个门户同为 MVP、稳定可运营”的口径收口，并完成多轮评审修正（v1.2.1 授权/T0/订阅/保留/契约；v1.3.0 角色扮演评审补充运营台可观测/对账/工单/控制/审计与客户门户采购/财务/支持/退出/数据权利；v1.4.0 开放同一组织多个云部署；v1.5.0 收口 UI 开发待确认事项：命名/重命名/slug/默认选中、导出下载与过滤、发票红字文件、退款评估/线下退款、注销全员确认与凭证、审批/证据导出/通知模板、RBAC 与接口契约补齐）；用户门户与运营台 Mock 前端已完成 v1.5.0 适配并用于交互点检；Stage 1 基础设施与契约基线骨架/工具链/本地依赖/CI/文档已落地，后续阶段待指示推进。

## 产品目标

**官方运营一个云服务，让企业用户自主开通并长期管理一个或多个团队服务端云主机实例。**

- 一个云上实例 = 一台按标准镜像创建的阿里云 ECS（系统盘 + 数据盘 `/data`）+ 固定 EIP + DNS + 团队服务端。一个组织可同时持有多个云部署（各自独立部署 ID、部署名、DNS slug、订阅、授权链、保留 T0、作业、快照与恢复请求）；一次 `subscription_new` 创建新部署，不替换已有部署。
- 用户门户让企业完成：注册/组织/联系人/安全 → 采购资料/合同 PO/对公转账或 Jeepay → 自动开通 → 健康/诊断/授权中心/续费提醒/席位预览/账单发票红冲/支持工单/退款申请/高危操作预览/恢复/保留/审计导出/组织注销与数据权利。
- 运营台让官方运营人员完成：7×24 值班态势/全局检索/租户 360 与诊断时间线、支付回调/对账/迟到重复支付、订单履约与部署作业租约/重试/取消/死信、退款/发票红冲/对公核销、license 动作与签名密钥轮换、云资源/配额/健康/漂移、事故止血控制/留置、工单/审批/合规证据/审计防篡改/导出。
- 团队服务端保持环境无感：不装 Agent、不发心跳、不感知云/本地；只通过 `instance.json` + `license.lic` 识别授权，并用服务端自维护的 `license-state.json` 防回滚/幂等。

## 产品边界（2026-12-15 定稿）

- **只做一个新产品**：KepCup Cloud 门户。用户门户与运营台共享控制面 API/数据模型，但独立认证、独立部署、独立域名；两者均属于 MVP。
- 团队服务端（`apps/team-server`）是现有产品，**不感知云/本地环境，不装 Agent、不发心跳、不做运维**；只增加一个 license 闸门：读 `instance.json` + `license.lic`（及自维护 `license-state.json` 防回滚），验签失败/过期/吊销就拒绝所有远程客户端连接，仅保留 `POST /api/license` 与 `GET /healthz`。
- 团队管理台复用团队服务端 console 的现有功能；门户只提供入口，不重做成员/Bot/模型管理。
- 云主机与门户之间只通过两件事对接：
  1. `POST /api/license`（HTTPS + 签名 token + `serial` 防回滚）推送授权；
  2. `GET /healthz` 探测运行/授权状态。
- 首发：**阿里云单区域 + Jeepay 支付**；国际云与国际支付本阶段不实现。
- 客户运维在门户完成：开通、启停、重启、销毁、快照保留、恢复；不要求客户 SSH。自助换镜像升级为 P2，MVP 按 runbook 人工执行。
- 本地部署 license 签发（US6）为 P2，复用同一 license 格式与门户订阅/订单能力，但不创建云资源、不参与云上保留流程。

## 授权与资产保留

- 授权不可用：团队服务端拒绝所有远程客户端（含管理台），仅保留 `/api/license` 与 `/healthz`；席位超限只拒绝新建/启用成员；磁盘上的 `license.lic` 缺失/损坏/非法一律 fail-closed。
- 最新签发与团队端生效分离：门户以 `licenses.applied_at` / `deployments.effective_license_id` 表示团队端实际生效授权；推送/吊销失败不改变生效状态、T0 或触发销毁；有效订阅期间禁止 T0+7d 自动销毁。
- 授权过期后 **7 天**内（T0 → T0+7d）：云主机继续运行，两个端点可访问，用户可续费并即时恢复。
- 第 7 天：先创建系统盘/数据盘快照（数据盘快照成功前不销毁 ECS），再销毁 ECS；快照免费保留 **14 天**（正常到期路径至 T0+21d）。EIP 在保留期内保留，恢复后地址不变；`license_t0_at`、`destroy_completed_at`、`retention_started_at` 分开记录，主动销毁不覆盖原授权 T0。
- 免费保留期满前，用户可自费延长保留：分别勾选系统盘/数据盘，按 GB × 日历月计价，Jeepay 支付；每次购买有记录与 grant，支持退款回滚；`paid_until` 仅由有效 grant 聚合，删除判定 `effective_until=max(free_until,paid_until??free_until)`；运营手动延长也写 `source=ops` grant。
- 恢复：用基础镜像（或系统盘快照）新建 ECS + 数据盘快照新建数据盘，挂载、启动、推送新 license；恢复成功只清理无付费权益的旧快照，`paid_until > now` 的快照/grant 保留至到期或显式退款；恢复失败清理/隔离新资源并保留原快照。
- 用户主动销毁同样先创建快照并进入保留流程，不允许无快照直接删数据；`destroyed` 部署拒绝该部署的续费/改席位/保留订单，不影响同组织其他部署，组织可随时新建另一个部署（新地址、不含旧数据）。
- 订阅按 `subscription_periods` 记录已付周期，周期边界任务应用降级并签发 boundary license；提前续费不覆盖当前周期边界。
- 吊销通过签发 `revoked:true`、`serial+1` 的新 token 并成功推送生效；生效时间作为 T0。

详见：

- 门户规范：[`specs/001-kepcup-cloud/spec.md`](specs/001-kepcup-cloud/spec.md)
- 实施计划：[`specs/001-kepcup-cloud/plan.md`](specs/001-kepcup-cloud/plan.md)
- 数据模型：[`specs/001-kepcup-cloud/data-model.md`](specs/001-kepcup-cloud/data-model.md)
- 保留生命周期：[`docs/retention-lifecycle.md`](docs/retention-lifecycle.md)
- 架构：[`docs/architecture.md`](docs/architecture.md)
- 安全与合规：[`docs/security-and-compliance.md`](docs/security-and-compliance.md)
- 运营台与用户门户：[`docs/console-surfaces.md`](docs/console-surfaces.md)
- 团队端授权闸门：[`../team-server/docs/design/64-license-gate.md`](../team-server/docs/design/64-license-gate.md)

## 项目结构（Stage 1 实际）

```text
apps/cloud/
├── .github/workflows/ci.yml       # CI：质量门禁 + Mock 独立安装回归 + 真实 docker build（不推送）
├── .dockerignore                  # Docker 构建上下文排除（node_modules/dist/.env/specs/docs 等）
├── .env.example                   # 本地/联调环境变量示例（无真实密钥、无保留时长/价格）
├── deploy/docker-compose.dev.yml  # 本地 PostgreSQL 16 + MailHog（数据卷、健康检查、quickstart 端口）
├── apps/
│   ├── portal/                    # 用户门户（v1.5.0 Mock 前端；workspace 成员，保留独立安装方式/锁文件）
│   ├── ops/                       # 运营台（v1.5.0 Mock 前端；同上）
│   ├── api/                       # @kepcup/cloud-api：最小 Node HTTP 骨架，仅 GET /healthz（默认 8787；含 Dockerfile）
│   └── worker/                    # @kepcup/cloud-worker：占位进程/健康导出，无业务任务（含 Dockerfile）
├── packages/
│   ├── config/                    # @kepcup/cloud-config：.env 解析、必填/环境语义校验与 CLI
│   ├── contracts/                 # @kepcup/cloud-contracts：OpenAPI 1.5.0 生成类型 + 基础 Zod schema + 契约/vectors 校验
│   ├── db/ license/ providers/ payments/ pricing/ notifications/ ui/  # Stage 1 占位包骨架
├── specs/001-kepcup-cloud/        # 规格、计划、数据模型、契约（v1.5.0）
├── docs/                          # 架构、保留生命周期、阿里云、Jeepay、安全、双界面
├── .specify/                      # Spec Kit 共享基础设施
├── pnpm-workspace.yaml / pnpm-lock.yaml / tsconfig.base.json / eslint.config.mjs / .prettierrc.json
└── README.md
```

### Stage 1 本地命令

```bash
cd apps/cloud
pnpm install
docker compose -f deploy/docker-compose.dev.yml up -d
cp .env.example .env && pnpm check:env

pnpm typecheck          # 全部 workspace 包类型检查（含 portal/ops）
pnpm lint               # ESLint 仅检查新包/服务/脚本文档配置（portal/ops 无 ESLint 配置，明确不纳入根 lint）
pnpm format:check       # Prettier 仅检查新包/服务/配置（Mock 前端/specs/docs 保持原格式）
pnpm check:generated    # 校验生成 OpenAPI 类型与契约一致
pnpm check:openapi      # OpenAPI 1.5.0 严格 YAML 解析与结构与基线校验
pnpm check:license-vectors  # 21 个 golden vectors + 固定 JCS sha256 摘要 + 结构校验
pnpm check:env:example  # 校验 .env.example（development 默认允许占位值）
pnpm test               # 契约/单元测试（含共享 license vectors 与 portal/ops Mock 测试；按 workspace 串行执行避免 Vitest 缓存并发冲突）
pnpm build              # 全部 workspace 构建
pnpm generate:contracts # 重新生成 packages/contracts/src/generated/openapi.ts（临时文件+原子 rename）
pnpm dev                # Stage 1 占位服务 + portal/ops Mock 前端
```

- 端口：API `http://127.0.0.1:8787`（`GET /healthz` 健康占位；`API_HOST` 可选，本地示例 `127.0.0.1`，容器 `0.0.0.0`）、门户 `5173`、运营台 `5174`、PostgreSQL `127.0.0.1:5432`、MailHog SMTP `1025` / Web UI `8025`。
- `packages/contracts`：基于 OpenAPI 1.5.0 用 `openapi-typescript@7.13.0` 生成 `src/generated/openapi.ts`（已提交；banner 记录生成器版本；写文件使用同目录临时文件 + 原子 rename；`check:generated` 校验漂移），稳定导出 `paths`/`components`/`operations` 与辅助类型。并提供最小 Zod 基线（`ApiErrorSchema`、`CreateOrgRequestSchema`，用 `satisfies z.ZodType<...>` 与生成类型编译期对齐；完整业务领域 schema 留待 Stage 2 T016）。
- 契约校验覆盖：**严格 YAML 解析（重复键直接失败）**、全量 `$ref` 可解析、224 个 operationId 唯一、路径参数匹配、**所有受认证写请求必须带 `required: true` 的 `X-CSRF-Token`（无豁免表）**、**所有受认证写方法（POST/PUT/PATCH/DELETE）必须带 `required: true` 的 `Idempotency-Key`，仅 11 个显式认证/只读计算 POST 例外（白名单校验存在、为认证 POST 且确实未声明 header，禁止死条目）**、**`/api/ops`（含 `/api/ops` 与 `/api/ops/*`）除 4 个公开 bootstrap 操作精确白名单外 effective security 必须恰为 `OpsSession`**，并校验基线 **194 paths / 224 operations / 224 operationIds / 142 schemas**。契约修正：`/api/portal/auth/me` 的 GET（`getPortalAuthMe`）与 PATCH（`patchPortalAuthMe`）已合并到同一路径项，8 个受认证 POST 已补齐 `X-CSRF-Token`，生成类型同时包含 GET/PATCH。
- License vectors 校验：固定用例数 21、固定版本 1.3.0、固定契约摘要常量 `3c6db49e...`（不信任 fixture 自报 digest），校验 `defaultNow`/`testKey`/`payloadTemplate`/payload/状态结构与键序无关状态链比较；完整签名/状态机仍属 T014。
- 环境变量校验：`packages/config` 的同一份目录驱动 `.env.example`、`pnpm check:env` 与服务启动；development/test 默认允许本地示例值（`--allow-placeholders` 仅 dev/test 可用；staging/production 传该参数也会报错），staging/production 拒绝 localhost/127.0.0.1/::1、`.example`/`example.com`、`local-dev*`/placeholder、已知示例 `ENCRYPTION_KEY`、示例 DB 凭据 `kepcup:kepcup`、示例 URL/邮箱等，并禁止 AccessKey 与本地共享安全组、强制 `OPS_MFA_REQUIRED=true`；`ALIYUN_IMAGE_ID` 仅 development/test 必填、staging/production 可选；错误不回显值；7/14 天保留时长与价格不是环境变量。CLI 选项为 `--env <path>`（避免与 Node 原生 `--env-file` 冲突）并严格校验缺参/多路径/未知选项。
- CI：`.github/workflows/ci.yml` 覆盖依赖安装、typecheck、lint、format、生成物漂移、`.env.example` 校验、OpenAPI、license vectors、测试、build 与 Mock 前端独立安装回归；`container-image` job **真实执行 `docker build`** 构建 `apps/api/Dockerfile` 与 `apps/worker/Dockerfile`（不推送），扫描仓库内未覆盖的 Dockerfile，并校验运行镜像为非 root 用户；不依赖任何真实云/支付密钥。
- Docker 验证限制：当前开发环境 Docker daemon 不可用；`deploy/docker-compose.dev.yml` 仅通过 `docker compose config` 静态校验，PostgreSQL/MailHog 容器启动、MailHog healthcheck（`/api/v2/messages`）与 `docker build` 均**未在本机实际运行**，必须在 Docker 可用环境/CI 首次运行验证。
- 现有 Mock 前端保留独立运行方式（各自 `pnpm-lock.yaml` 已随显式 `@types/node@22.20.8` devDependency 重新生成）：
  - 独立目录命令不变：`cd apps/portal && pnpm install --ignore-workspace && pnpm dev` / `pnpm test && pnpm typecheck && pnpm build`（ops 同理）；干净环境可用 `pnpm install --ignore-workspace --frozen-lockfile --ignore-scripts`。
  - 纳入 workspace 后也可在 `apps/cloud` 根执行 `pnpm --filter @kepcup/cloud-portal test`、`pnpm --filter @kepcup/cloud-ops build` 等；根 `pnpm test` / `pnpm typecheck` / `pnpm build` 同样串行覆盖两端。
  - 两个 Mock 前端数据存浏览器 localStorage，调试面板可重置种子/切换角色/模拟空错加载态；种子版本见 `quickstart.md` §3.1 与各自 README。生产前端与后端业务仍在后续阶段。Mock 前端未配置 ESLint，本轮未改动其业务代码/种子。

## Spec Kit 使用

本项目按 [github/spec-kit](https://github.com/github/spec-kit) 管理：

```bash
# 已用 specify 1.4.1 初始化；后续在项目根执行
specify check
specify artifact list --json

# 典型流程（由编码 Agent 执行对应命令/模板）
# /speckit.constitution -> /speckit.specify -> /speckit.plan -> /speckit.tasks -> /speckit.implement
```

当前特性目录：`specs/001-kepcup-cloud/`。修改需求先改 `spec.md`，再同步 `plan.md`、`data-model.md`、`contracts/`、`tasks.md` 与 `docs/`，不要直接从代码反推规格。

本项目以 `specify init --integration none` 初始化（共享脚手架 + specs，不含特定 Agent 命令）。需要时再用 `specify integration list` / `specify integration switch <key>` 接入编码 Agent。

## 私有仓说明

- 本目录真实内容应提交到私有仓（建议 `jooler/kepcup-cloud`，创建后补 remote）。
- 公开仓只跟踪本 README；不要把运营后台、资费、云凭据、Jeepay 参数等复制进公开仓。README 中指向私有设计文档的链接在公开 checkout 中不可访问，这是预期行为。
- 与 `apps/team-server` 的跨仓契约以 [`specs/001-kepcup-cloud/contracts/license-push.md`](specs/001-kepcup-cloud/contracts/license-push.md) 与 [`../team-server/docs/design/64-license-gate.md`](../team-server/docs/design/64-license-gate.md) 为准；两边改动需同步契约测试向量。

## 当前状态

- 2026-12-14：spec-kit 初始化完成，规格/计划/数据模型/契约/任务/文档首次落地。
- 2026-12-15：设计收敛为 v1.1.0：两个门户同属 MVP、保留/销毁/恢复状态机、授权吊销与 T0、订单履约语义、跨仓 license 规则、数据模型与 OpenAPI 补全。
- 2026-12-15：复审修正为 v1.2.0：固定签名测试 fixture（顺序状态用例+摘要）、无 VM 续费履约与恢复签发规则、恢复 first-boot 旧 license/state 处理、cloud-init 传入顺序、逐盘 grant 退款重排与延迟快照 free_until、失败状态拆分、通知多渠道/已读、运营 MFA/查询/路由隔离、通用幂等与履约作业持久化。
- 2026-12-15：二次复审修正为 v1.2.1：生效 license 与最新签发分离（applied_at/effective_license_id）、有效订阅阻断自动销毁、统一 issuance_key、subscription_periods 账本与周期边界任务、destroyed 禁止续费/改席位/保留、T0 字段拆分与 paid_until/effective_until 口径、运营延长写 grant、恢复付费权益保留与失败隔离、license claims/JCS/hash/fail-closed/时钟偏移契约、21 个共享 vectors、OpenAPI 1.2.1 补齐与文档/团队端同步。
- 2026-12-15：角色扮演评审修正为 v1.3.0：运营台补齐可观测/值班/工单/审批/回调事件与对账/迟到重复超额支付/作业租约与调度心跳/云资源配额孤儿清理/健康 TLS 漂移/事故控制与留置/license 动作与签名密钥目录/审计哈希链与合规证据；门户补齐用户安全/邀请与 owner 转让/采购合同对公/账单专票红冲/支付履约进度/续费提醒与席位预览/license 自助中心/支持工单与退款申请/销毁恢复彻底删除预览强确认/客户审计与导出/组织注销冷静期与数据权利/保留表与 DSR；OpenAPI、数据模型、规范与任务同步。
- 2026-12-15：待确认事项收口为 v1.5.0：部署命名/重命名/slug/默认选中与分页、多部署导出按 deploymentId 过滤与统一短时签名下载（7 天过期/500MB/审计计次）、红字发票独立 `kind=red` 负数记录与受控 PDF/OFD 文件、已开始 grant 退款建议公式/人工确认/审批与对公线下退款回单、组织注销全部当前 owner 确认 + 部署级/组织级删除凭证、个人账号注销立即撤销全部会话、仅邮件验证+限流、TOTP/恢复码细则、通知强制类别/模板版本 CRUD、审批参数 hash 绑定一单一用、对公核销冲突自动建 `ops_cases`、合规证据导出/通知模板/导出下载端点、最终 RBAC 矩阵、OpenAPI 1.5.0（194 paths）与数据模型 §2.22 同步。
- 2026-12-15：设计修正为 v1.4.0：取消“每组织最多一个非 destroyed 云部署”限制，支持同一组织同时拥有多个独立云部署（各自部署名、全局唯一 slug/DNS、订阅、license 序列、EIP/DNS、保留 T0、作业与快照/恢复）；新购始终创建新部署，续费/席位/保留/恢复按目标部署或订阅校验归属；`destroyed` 仅阻止该部署的交易，不阻止同组织继续持有其他部署或新建部署；新增部署重命名接口、`deployments.name`、`orders.deploymentName` 与多部署页面/筛选/确认规则；OpenAPI 1.4.0、数据模型、规格与双端界面文档同步。
- 2026-12-15：执行基线确认并记录初始提交：Mock 前端 v1.5.0 适配完成（portal `SEED_VERSION=14` / 6 文件 63 用例，ops `SCHEMA_VERSION=3` / 5 文件 89 用例，双端 typecheck 通过），T155/T186–T188/T194/T195 标记完成；`tasks.md`/`plan.md` 固化阶段门禁（开发子代理实现 → 独立审查子代理审查并复核修复 → 阶段提交 → 等待指示）。下一步从 Stage 1（Setup：T001–T006）开始；团队端 P0 与后续阶段按用户指示推进。
- 2026-12-16：Stage 1 审查问题修复：合并 `openapi.yaml` `/api/portal/auth/me` 重复路径项（严格 YAML 解析，基线 194 paths / 224 ops / 224 operationIds / 142 schemas）；8 个受认证 POST 补齐 `X-CSRF-Token` 且校验 `required: true`；认证写方法 `Idempotency-Key` 扩展与 11 项可验证白名单；`/api/ops` 精确 `OpsSession` + 4 个公开 bootstrap 白名单；env CLI/占位拒绝/staging-production 语义矩阵；Zod 最小基线；license vectors 固定摘要与结构校验；原子生成器+版本 banner；portal/ops 显式 `@types/node` 与独立锁文件重生成、脱离 workspace 干净目录验证；MailHog compose、真实 Dockerfile 与 CI `docker build`（不推送）；文档阈值与表述同步。
