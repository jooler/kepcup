# 知识图谱实体抽取（应用侧 TODO）

> 状态：待立项。关联：[apps/team-server/todo/high-reliability-and-onboarding/GRAPH-EXTRACTION-TODO.md](../apps/team-server/todo/high-reliability-and-onboarding/GRAPH-EXTRACTION-TODO.md)

## 结论

截至 2026-12-03，core（`packages/core` / `packages/shared`）**未实现**实体抽取管线；仓库内只有 team-server M4 落地的轻量图谱存储与查询：
- `apps/team-server/go-server/migrations/0001_init.sql`（greenfield 单一基线）：`graph_nodes` / `graph_edges`（HNSW、workspace/source principal、时间戳）。
- `apps/team-server/go-server/internal/memory/graph.go`：节点/边 upsert、1–4 跳 `WITH RECURSIVE` 子图、权限裁剪。
- `graphapi` + `graph query` CLI；memory.db 导出/导入支持空的 graph JSONL。

因此图谱目前只有底座，没有从 Wiki / Bot 记忆 / 会话中抽取实体与关系的管线，表内容为空。

## 后续要实现

1. **抽取来源**：项目 Wiki 页面写入/更新、Bot 记忆条目（写入/合并/共享）、可选会话摘要/决议正文；增量触发、幂等、失败重试。
2. **抽取模型**：使用已配置的能力模型（LLM/结构化抽取）或规则+嵌入聚类；实体类型（人/项目/文档/概念/任务等）、关系类型、置信度、来源引用；严格结构化校验与敏感内容过滤。
3. **写入/合并**：`graph_nodes`/`graph_edges` upsert；别名/大小写/同义词归一化；来源删除时软删边/失效；继承 `workspace_id` / `source_principal_id`，禁止跨工作区写入。
4. **查询/展示**：子图 API（已有底层）、项目 Wiki 关联面板、Bot 记忆详情关联实体、按实体反查文档/记忆；权限裁剪复用 M4 规则。
5. **运维/性能**：批量抽取限速、失败队列、从来源重建图谱、索引/统计。
6. **验收**：来源写入后 N 秒内图谱可见；重复抽取幂等；来源删除后失效；跨成员/工作区不泄露；1–4 跳查询延迟可接受。

## 风险

- LLM 抽取成本与幻觉；需置信度阈值/人工校验。
- 中文实体与别名归一化；可能需要词典/嵌入聚类。
- 与记忆抽取重复计算；需事件去重与缓存。
- 隐私：实体可能含敏感信息；写入前过滤，读取按 source/visibility 裁剪。
