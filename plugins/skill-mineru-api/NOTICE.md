# 来源与许可说明（NOTICE）

本插件的技能内容（skills/mineru-api/SKILL.md）为 Kepcup 项目**原创撰写**，
依据 MinerU 官方公开的云端 API 文档（<https://mineru.net/apiManage/docs>，
OpenDataLab / 上海人工智能实验室）整理命令流程，通过 KepCup 插件市场分发。

- 技能文本不含 MinerU 上游仓库（opendatalab/MinerU）的任何代码或文档原文，
  与逐字 vendored 的本地版技能（plugins/skill-mineru，AGPL-3.0）无许可耦合；
- 引用的 API 端点与参数以官方文档为准：轻量解析（免 Token）与精准解析
  （Bearer Token）两套接口均为 mineru.net 公开服务；
- 上游 API 行为变更时直接修改本目录技能正文，并递增 plugin.json 的 version。
