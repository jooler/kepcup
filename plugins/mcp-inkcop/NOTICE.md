# NOTICE

本插件（`io.kepcup/mcp-inkcop`）为 KepCup 原创，未引入第三方插件代码。

- 内嵌工具（`mcp/inkcop.mcpb`）在构建时只使用 Node.js 内置模块与全局 `fetch`，**未内嵌任何第三方 npm 运行时依赖**。
- 图标 `icon.png` 取自 InkCop 项目 `/Users/pengfeilee/www/inkcop/app/public/logo.png`，仅用于在 KepCup 中标识该连接插件对应的产品；InkCop 名称与 Logo 的权利归其权利人所有。
- 工具名称、说明与参数结构由用户本机运行的 InkCop 在运行时提供，本插件不内置任何 InkCop 源码或工具文案；对接口形态的适配（`src/upstream.mjs`、`src/lib.mjs` 的只读白名单）来自对 InkCop 仓库公开源码的核对，仅作兼容用途。
