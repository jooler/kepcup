# NOTICE

本插件（`io.kepcup/poster-generator`）为 KepCup 原创，未逐字引入第三方插件代码，包内也不含
第三方运行时依赖：MCP server 由本仓库的 `src/` 经 esbuild 打成单文件，只使用 Node 内置模块。

插件调用 poster_generator（`https://poster.kepcup.app`）自己的账号与生成接口：

- `POST /api/auth/login`、`GET /api/auth/me`：邮箱 + 密码登录、会话校验；
- `POST /api/ai/generate-template`：AI 生成设计稿（SSE）；
- `POST /api/ai/reference-images`：参考图上传；
- `POST /api/export`、`GET /api/export/tasks/:id`：设计稿导出为 PNG。

接口契约见 [API.md](./API.md)。poster_generator 由权利人提供，本插件只按其公开 / 实测的接口
调用，不包含其代码或素材。
