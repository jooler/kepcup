# NOTICE

本插件（`io.kepcup/mcp-github`）为 KepCup 原创，未引入第三方插件代码。

- 内嵌工具（`mcp/github.mcpb`）在构建时只使用 Node.js 内置模块，**未内嵌任何第三方 npm 运行时依赖**，也不打包 GitHub CLI（gh）二进制。
- 插件通过本机已安装的 GitHub CLI（gh）执行操作；gh 是 GitHub, Inc. 的独立开源工具（MIT），不随本插件分发，用户需自行安装。
- 图标 `icon.svg` 为 KepCup 原创的通用分支图形，未使用 GitHub 商标或 Logo。
- “GitHub” 是 GitHub, Inc. 的商标，本插件与 GitHub, Inc. 无隶属或背书关系。
- 插件对 `gh` 子命令与输出字段的适配来自 GitHub CLI 公开文档与 `gh --help` 输出，仅作兼容用途。
