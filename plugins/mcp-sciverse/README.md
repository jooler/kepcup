# Sciverse 文献检索

让 KepCup Bot 检索学术文献：内嵌 Sciverse 官方检索服务
（[opendatalab/Sciverse-Agent-Tools](https://github.com/opendatalab/Sciverse-Agent-Tools)，
`sciverse-mcp-server` 1.6.0），Bot 可直接调用 7 个检索工具，凭据只保存在本机。

## 能力

| 工具 | 用途 |
|---|---|
| `search` | **推荐默认入口**：统一智能检索，自动在关键词 / DOI / arXiv ID / 精确标题 / 引用串 / 布尔式 / 自然语言问题之间路由词法与语义引擎，支持 `compact` 视图、`year_from` / `year_to`、`exclude_ids` 多轮排重与跨版本去重 |
| `search_metadata` | 结构化元数据检索：支持论文 / 图书 / 专利 / 作者 / 来源（`collection`）多实体，复杂多字段过滤、排序、分面与游标深翻页 |
| `semantic_search` | 自然语言语义片段检索，返回文献证据片段与原文定位（RAG 场景；一般检索优先用 `search`） |
| `list_catalog` | 枚举可用字段、类型、可筛选 / 排序能力、过滤算子与示例值（字段自查，按 `collection` 查询） |
| `list_paper_relations` | 查询单篇论文的参考文献 / 被引 / 相关工作（按 `unique_id` 分页） |
| `read_content` | 按 Unicode 码点区间分段读取论文 / 图书 / 专利全文 |
| `get_resource` | 拉取原文中的图表二进制 |

> 官方 server 自 1.0.0 起默认不再暴露旧工具名 `search_papers`（对应 `search_metadata`），
> 仅在设置环境变量 `SCIVERSE_ENABLE_LEGACY_TOOLS=true` 时额外暴露；本插件未开放该开关。

## 安装与启用

1. 扩展中心安装本插件，按提示填入 **Sciverse API Token**
   （在 [sciverse.space/tokens](https://sciverse.space/tokens) 创建，`sv-` 开头）；
2. 在 Bot 详情「插件」区块添加本插件；
3. 直接对 Bot 说「帮我找几篇 Transformer 注意力机制的论文」即可。

## 开发者说明

目录结构：

```
plugin.json          插件清单（contributions.mcp = 内嵌 sciverse.mcpb）
icon.svg             插件图标
mcp/manifest.json    MCPB v0.3 清单（user_config.token → SCIVERSE_API_TOKEN env 注入）
mcp/sciverse.mcpb    构建产物：内嵌官方 sciverse-mcp-server（由 build.mjs 生成，入库追踪）
build.mjs            MCPB 构建脚本
```

构建与校验（需 macOS / Linux）：

```bash
node plugins/mcp-sciverse/build.mjs                                    # 生成 mcp/sciverse.mcpb
node packages/app-validator/dist/cli.js validate plugins/mcp-sciverse  # 校验（零 error）
node packages/app-validator/dist/cli.js pack plugins/mcp-sciverse --out /tmp/dist/mcp-sciverse.kepcup
```

构建脚本会把官方 `sciverse-mcp-server@1.6.0`（精确版本，保证重建可复现）装进临时目录并校验内容契约
（入口文件在位、`SCIVERSE_API_TOKEN` env 键未被官方包更名）后再打包，
防止 npm 空装或上游契约漂移时产出「成功」的坏包。
认证方式与上游一致：`SCIVERSE_API_TOKEN` 通过 `Authorization: Bearer` 发往
`https://api.sciverse.space`（可选 `SCIVERSE_BASE_URL` 仅允许 `*.sciverse.space`，本插件未暴露）。

打包 `.kepcup` 后按 [plugins/README.md](../README.md) 的发布流程走策展 / 签名 / 分发；
未发布前可经扩展中心「从文件夹安装」试用。
