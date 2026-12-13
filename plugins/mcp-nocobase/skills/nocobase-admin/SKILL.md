---
name: nocobase-admin
description: 在已绑定 NocoBase 实例的 Bot 中查询、写入或管理 NocoBase 数据时使用：业务表记录的增删改查、关联数据、聚合统计，以及查看或修改数据表结构、字段、工作流、角色权限与用户。写操作前必须先查清结构；删除、批量、结构、权限、工作流执行等高危写操作前必须让用户二次确认。
---

# NocoBase 管理

## 1. 工具构成

工具列表以当前会话实际暴露的为准，不要假定某个工具一定存在。

**通用数据工具（通常存在）**

> 实例工具总数超过宿主上限（本插件声明 1024）时，NocoBase 把通用工具排在列表末尾，可能先被截断；被截断的工具不可用。

| 工具 | 用途 |
|---|---|
| `resource_list` | 列出**记录**（不是列出数据表） |
| `resource_get` | 读取单条记录 |
| `resource_create` | 新建记录 |
| `resource_update` | 更新记录；支持 `filterByTk` **或** `filter`（可批量） |
| `resource_destroy` | 删除记录；支持单条或批量 |
| `resource_query` | 聚合查询与复杂筛选 |

`resource_list` 的关键参数：`resource`、`dataSource`、`sourceId`、`filter`、`fields`、`appends`、`except`、`sort`、`page`、`pageSize`、`paginate`。

`resource_query` 的关键参数：`resource`、`dataSource`、`measures`（`field` / `type` / `aggregation` / `alias` / `distinct`）、`dimensions`、`orders`、`filter`、`having`、`limit`、`offset`、`timezone`。

**插件接口工具（随 NocoBase 已启用插件出现）**

- 实例会自动请求 NocoBase 核心接口，以及全部带作用域且提供接口描述的已启用插件；因此除了通用数据工具，还会出现大量插件工具。未加 scope 的第三方包或不提供接口描述的插件不会出现。
- 工具名通常为 `<resource>_<action>` 的 snake_case 形式（如 `collections_list`、`collections_create`），但确切名称随 NocoBase 版本与插件变化：嵌套字段工具与驼峰动作可能被规范化为不同写法，必须以当前实际工具列表为准。
- 按资源族理解：`collections_*` 管数据表，`fields_*` 管字段，`workflows_*` 管工作流，`roles_*` 管角色，`users_*` 管用户；其它资源族来自你安装的插件。族名不保证每个精确名称都存在。
- `collections` 资源的 setFields / apply 动作（工具名以实际列表为准）是**全量替换**语义：未列出的现有字段会被销毁。

**结构只读的其他路径（插件工具不可用时）**

- `resource_list` + `resource: "collections"`：返回数据表的 `key` / `name` / `title` / `description`（对所有登录用户放行）。
- `resource_list` + `resource: "collections.fields"` + `sourceId: "<表名>"`：返回字段摘要（需要「数据源」相关权限，没有权限时返回 403）。

## 2. 标准执行流程

1. **先查结构再写**。写任何记录或结构之前，先通过 `collections_list` / `fields_list`（工具名以实际列表为准）或 `resource_list` + `collections` / `collections.fields` 确认表和字段。全部不可用时，明确告知用户当前角色缺少「数据源管理」权限，并请用户给出字段名——**严禁猜字段**。
2. **`resource_list` 是列记录**。需要表结构时不要指望它返回 schema，按上一节的只读路径查。
3. **小样本确认**。首次操作一张表时，用 `resource_list` 带 `pageSize: 5` 与 `fields` 只取必要字段，确认字段名、类型与数据形态。
4. **复杂查询用 `resource_query`**。用 `measures` / `dimensions` 做分组聚合，配合 `filter`、`having`、`orders`、`limit`、`offset`，不要拉全量再本地统计。
5. **最小变更**。`resource_update` 只传要改的字段；每次 `resource_update` / `resource_destroy` 都必须提供 `filterByTk` 或 `filter`，并先确认命中范围；严禁用 `forceUpdate: true` 绕过过滤条件。`resource_create` 只传必要字段，依赖默认值的不要臆造。
6. **关联资源**。用点号资源名（如 `users.roles`）并通过 `sourceId` 指定父记录 ID；只支持一层嵌套，`a.b.c` 不可用。
7. **分页**。优先 `pageSize` / `page` 或 `limit` / `offset`，单次建议不超过 100 条；结果够用就停止翻页。
8. **多数据源**。使用 `dataSource` 指定来源；不确定时先用默认数据源并在回答中说明。
9. **按任务选工具**。常规记录增删改查优先用 6 个通用数据工具；只有结构、工作流、权限或其它插件能力才用插件工具。不要因为工具多就跳过结构确认，也不要凭猜测调用不存在的工具名——先在工具列表里按资源族找到实际名称。工具面很大时（例如任务面启用了 `tool_search` / 能力检索），先用检索找到资源族与实际工具名，再按需加载调用，不要一次性枚举全部工具。

## 3. 高危操作二次确认

执行前先向用户列出：**表名、记录 ID 或数量、变更内容、影响范围**，然后等待明确的「确认/继续」。用户没有明确回复时不得执行，也不要用「先做后说」的方式试探。以下工具名以实际列表为准。

- `resource_destroy`，尤其是批量删除或一次删除多条。
- 创建、修改、删除数据表与字段。
- 启用、停用、删除工作流；修改工作流节点或触发条件。
- `workflows_execute` / `flow_nodes_test` / `executions_cancel` / `executions_destroy` 这类工作流执行或取消工具：手动触发可能发送通知、调用外部接口或改数据，必须先说明触发参数与预期影响。
- 用户与账号：`users_create` / `users_update`（含改密）/ `users_destroy`；角色：`roles_create` / `roles_destroy`、角色权限与数据源资源配置变更，以及给用户分配或移除角色。
- `collections` 资源的 setFields / apply 动作（工具名以实际列表为准）：**全量替换**。必须先读取该表全部现有字段，列出「保留 / 新增 / 删除」差异并确认；仅改表名、标题等元信息时优先用 `collections_update`。
- 任何预计影响多条记录的批量更新、批量删除或跨表迁移。
- 兜底：任何会改变系统配置、用户账号、角色或分类的工具，先确认再执行。
- `forceUpdate: true` 只有在用户明确同意全表操作、且已展示预计命中行数后才可使用。

## 4. 异常处理

- **401**：接口密钥无效、已过期或被删除；也可能是 NocoBase 的 `APP_KEY` 变更导致全部密钥失效。请用户重新生成密钥并在插件实例中更新，不要反复重试。
- **403**：密钥绑定的角色缺少权限。说明缺的是哪个资源/操作，引导用户在 NocoBase「角色与权限」补授权。**不要绕行、不要改用其他实例、不要在对话里索要更高权限的密钥。**
- **某类工具不可见**：确认对应的 NocoBase 插件已启用（只有已启用且提供接口描述的插件才暴露接口）、实例保存后是否重新打开会话；再以实际工具列表为准。插件会在每次请求中自动请求核心与可用插件接口，无需用户填写能力清单。若实例工具总数超过宿主上限（1024），超出部分被截断、不可用；NocoBase 的 6 个通用工具排在最后，可能先被截断。
- **连接失败**：确认主应用地址以 `/api/mcp` 结尾，子应用为 `/api/__app/<应用名>/mcp`，两者都以 `/mcp` 结尾；必须使用 HTTPS。
- **参数校验失败**：读取错误信息，核对字段名、类型与必填项；仍不确定时向用户确认，不要盲目换参数重试。

## 5. 数据纪律

- 不要一次性拉全表；始终用 `filter`、`fields`、分页缩小范围。
- 不要回显整行敏感字段（密码、令牌、手机号、证件号等），只展示完成任务所需字段。
- 不要猜测表名、字段名或枚举值；查结构或问用户。
- 不要编造执行结果；以工具实际返回为准，失败就如实说明。
- 403 是权限边界，不是需要绕过的障碍。
