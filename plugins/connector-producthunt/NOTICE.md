# 来源与许可说明（NOTICE）

## 上游

本插件不含任何第三方代码。它只是把 Product Hunt 官方托管的远程 MCP 服务
（`https://mcp.producthunt.com/mcp`，streamable-http）登记成 KepCup 连接应用：

- 服务提供方：Product Hunt（<https://www.producthunt.com>）
- 授权服务器：`https://www.producthunt.com/mcp/oauth`（OAuth 2.1 + PKCE，动态客户端注册）
- 工具元数据（工具名、注解、`_meta.ui`）来自该服务端的 `tools/list` 输出

本插件不复制、不修改、不重新分发上述服务的任何代码或内容；服务的可用性、配额、变更与
授权范围以 Product Hunt 官方为准。

## 商标与图标

`connectors/producthunt/producthunt.svg` 是 Product Hunt 的品牌标识，仅用于标明本插件连接的
目标服务。Product Hunt 及其标识归 Product Hunt 所有；本插件是 KepCup 的集成封装，不是
Product Hunt 官方发行物，也不表示其背书。

## 本插件

`plugin.json`、`connectors/producthunt/server.json`、`README.md` 与本文件由 KepCup 项目原创
撰写，通过 KepCup 插件市场分发。
