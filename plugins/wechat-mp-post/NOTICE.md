# NOTICE

本插件（`io.kepcup/wechat-mp-post`）为 KepCup 原创，未逐字引入第三方插件代码。

- 内嵌工具（`mcp/wechat-mp-post.mcpb`）在构建时只使用 Node.js 内置模块与全局 `fetch` / `FormData`，**未内嵌任何第三方 npm 运行时依赖**。
- 图标 `icon.svg` 为本插件原创绘制。
- 排版参考文档中的经验来自公开的公众号排版文章与微信开放文档，仅作归纳整理，未照抄原文；微信、微信公众号、微信公众平台是其权利人的商标 / 服务名称。
- 接口按微信公众平台官方服务端 API 调用（`https://api.weixin.qq.com`），不包含任何微信官方 SDK 代码。

内置排版参考色（如 `#2563eb`、`#0f766e` 等）为公开发布的 Tailwind CSS 色板常用色值，仅用于说明对比度；本插件不打包 Tailwind 代码。
