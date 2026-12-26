# NOTICE

本插件（`io.kepcup/mcp-kepcup-cloud-portal`）为 KepCup 原创，未引入第三方插件代码。

- 内嵌工具（`mcp/kepcup-cloud-portal.mcpb`）在构建时只使用 Node.js 内置模块与全局 `fetch`，**未内嵌任何第三方 npm 运行时依赖**。
- 图标 `icon.svg` 为本插件原创绘制。
- 端点目录（`src/generated/catalog.mjs`）由本仓库 `apps/cloud/packages/contracts/src/api-key-catalog.ts` 与 `apps/cloud/specs/001-kepcup-cloud/contracts/openapi.yaml` 在构建时生成，是同仓库 KepCup Cloud 契约的派生数据。
- KepCup Cloud 为本项目的产品名称；本插件只按其公开的 API Key 调用约定访问 `/api/portal/*` 接口。
