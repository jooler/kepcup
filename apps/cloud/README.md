# apps/cloud — KepCup Cloud（闭源云门户）

本目录承载 KepCup 企业版的**云门户产品**：用户在门户自助开通、付费、部署一台团队服务端云主机，并在门户管理订阅、席位、授权、实例生命周期与资产保留。

与 `apps/team-server` 一样，本目录是**嵌套私有仓的挂载根**：公开仓只保留本 README，其余内容由根 `.gitignore` 忽略；真实代码与内部文档在私有仓中推进。

## 产品边界（2026-12-14 定稿）

- **只做一个新产品**：KepCup Cloud 门户。
- 团队服务端（`apps/team-server`）是现有产品，**不感知云/本地环境，不装 Agent、不发心跳、不做运维**；只增加一个 license 闸门：读 `instance.json` + `license.lic`，验签失败或过期就拒绝所有远程客户端连接。
- 团队管理台复用团队服务端 console 的现有功能；门户只提供入口，不重做成员/Bot/模型管理。
- 云主机与门户之间只通过两件事对接：
  1. `POST /api/license`（HTTPS + 签名 token + `serial` 防回滚）推送授权；
  2. `GET /healthz` 探测运行/授权状态。
- 首发：**阿里云单区域 + Jeepay 支付**；国际云与国际支付本阶段不实现。
- 客户运维在门户完成：开通、启停、重启、销毁、快照备份、保留、恢复、后续换镜像升级；不要求客户 SSH。

## 授权与资产保留

- 授权不可用：团队服务端拒绝所有远程客户端，仅保留 `/api/license` 与 `/healthz`。
- 授权过期后 **7 天**内：云主机继续运行，两个端点可访问，用户可续费并即时恢复；满 7 天门户销毁 VM。
- VM 销毁后：系统盘/数据盘以**快照**形式免费保留 **14 天**；期间可续费恢复。
- 免费保留期满前，用户可自费延长保留：分别勾选系统盘/数据盘，按 GB × 时长计价，Jeepay 支付。
- 恢复：用基础镜像（或系统盘快照）新建 ECS + 数据盘快照新建数据盘，挂载、启动、推送新 license。

详见：

- 门户规范：[`specs/001-kepcup-cloud/spec.md`](specs/001-kepcup-cloud/spec.md)
- 实施计划：[`specs/001-kepcup-cloud/plan.md`](specs/001-kepcup-cloud/plan.md)
- 保留生命周期：[`docs/retention-lifecycle.md`](docs/retention-lifecycle.md)
- 团队端授权闸门：[`../team-server/docs/design/64-license-gate.md`](../team-server/docs/design/64-license-gate.md)

## 项目结构（规划）

```text
apps/cloud/
├── .specify/                 # Spec Kit 共享基础设施（templates / scripts / memory）
├── specs/
│   └── 001-kepcup-cloud/     # 当前特性：规格、计划、研究、数据模型、契约、任务
├── docs/                     # 架构、保留生命周期、阿里云、Jeepay、安全、双界面
├── apps/                     # 规划：portal（用户门户）/ ops（运营台）/ api / worker
├── packages/                 # 规划：db / contracts / license / providers / payments / ui
└── README.md
```

代码尚未开始，当前阶段只落地 spec-kit 规格与设计文档。

## Spec Kit 使用

本项目按 [github/spec-kit](https://github.com/github/spec-kit) 管理：

```bash
# 已用 specify 1.4.1 初始化；后续在项目根执行
specify check
specify artifact list --json

# 典型流程（由编码 Agent 执行对应命令/模板）
# /speckit.constitution -> /speckit.specify -> /speckit.plan -> /speckit.tasks -> /speckit.implement
```

当前特性目录：`specs/001-kepcup-cloud/`。修改需求先改 `spec.md`，再同步 `plan.md`、`data-model.md`、`contracts/`、`tasks.md`，不要直接从代码反推规格。

本项目以 `specify init --integration none` 初始化（共享脚手架 + specs，不含特定 Agent 命令）。需要时再用 `specify integration list` / `specify integration switch <key>` 接入编码 Agent；不影响 `spec.md` / `plan.md` / `tasks.md` 的结构。

## 私有仓说明

- 本目录真实内容应提交到私有仓（建议 `jooler/kepcup-cloud`，创建后补 remote）。
- 公开仓只跟踪本 README；不要把运营后台、资费、云凭据、Jeepay 参数等复制进公开仓。
- 与 `apps/team-server` 的跨仓契约以 `apps/team-server/docs/design/64-license-gate.md` 为准；两边改动需同步契约测试。

## 当前状态

- 2026-12-14：spec-kit 初始化完成，规格/计划/数据模型/契约/任务/文档落地。
- 下一步：P0 团队端授权闸门实现；门户 P1（阿里云开通 + Jeepay + license 推送）。
