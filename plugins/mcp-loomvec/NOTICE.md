# NOTICE

本插件（`io.kepcup/mcp-loomvec`）为 KepCup 原创，未引入第三方插件代码。

- 内嵌工具（`mcp/loomvec.mcpb`）在构建时只使用 Node.js 内置模块与全局 `fetch`，**未内嵌任何第三方 npm 运行时依赖**。
- 图标 `icon.svg` 为本插件原创绘制。
- LoomVec 是其权利人的产品名称 / 商标；本插件只是按其公开的用户态 REST 接口（`/api/v1/*`）调用，不包含 LoomVec 的源码或官方 SDK。
- 字段与路径常量（上传后缀 → MIME 映射、接口路径）来自对 LoomVec 服务端接口契约的核对（`openapi.json` 与路由源码），仅作接口适配使用。
