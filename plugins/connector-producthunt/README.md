# Product Hunt 连接

在 Product Hunt 上查找产品与榜单，管理我的 launch、评论与广告草稿。安装后在「扩展中心 → 已安装 → 连接」里授权账号。

## 能做什么

官方 Product Hunt MCP（`https://mcp.producthunt.com/mcp`，32 个工具）分四块：

- **发现产品**（只读，不需要绑定自己的账号也能查）：`search_products` / `get_product_profile` /
  `get_product_leaderboard` / `get_categories` / `get_alternatives` / `search_mcp_servers` /
  `find_investable_startups` / `list_comments` / `get_comment_thread`。
- **我的账号**（只读）：`get_my_account` 返回当前授权的 Product Hunt 账号。
- **我的 launch**（读写自己的 launch）：`list_my_launches` / `get_launch` / `get_launch_context` /
  `open_launch_editor` / `get_launch_preview_view`（只读）；`start_launch` 创建或续接草稿、
  `update_launch` 改稿、`prepare_launch_asset` 铺图片、`submit_launch` 提交排期（写入）。
- **我的广告**（读写自己的广告账号与草稿）：`ads_get_context` / `ads_list_campaigns` /
  `ads_get_campaign` / `ads_get_performance` / `ads_get_draft` / `ads_prepare_checkout`（只读）；
  `ads_start_draft` / `ads_update_draft` / `ads_prepare_image` / `ads_update_campaign` /
  `ads_submit_campaign` / `ads_create_account`（写入）。另有 `submit_feedback`（给 Product Hunt 反馈）。

工具统一以 `app_producthunt_*` 暴露，审批 / 风险分级 / 锁定与其它连接应用一致。

## 如何授权

1. 安装插件后到「扩展中心 → 已安装 → 连接」，找到 **Product Hunt**，点「连接」。
2. 浏览器里用 Product Hunt 账号登录并授权（OAuth 2.1 + PKCE，主机自己动态注册客户端，
   没有 API key 需要填）。
3. 回 Bot 详情，展开插件卡片勾选绑定该账号；未绑定时 Bot 看不到这些工具。

授权完成后会用只读工具 `get_my_account` 识别账号（显示名取 username，去重键取账号 id），
同一账号重复授权会复用原来的连接。

## 权限范围

- 清单里 `auth.scopes` 两项都留空，含义是「按服务端 OAuth 受保护资源元数据（PRM）的
  `scopes_supported` 全量申请」——首次连接即申请全部 5 个 scope：`mcp:account`、
  `launches:read`、`launches:write`、`ads:read`、`ads:write`（账号识别、读 / 写 launch、读 / 写广告）。
  这与仓库里其它 7 个 OAuth 连接器（Atlassian、Canva、Cloudflare、Linear、Notion、Sentry、Stripe）的做法一致。
- 为什么不在首连收窄成只读：Product Hunt 的授权挑战走「HTTP 200 + `result._meta["mcp/www_authenticate"]`」，
  而宿主只在 HTTP 401 / 403 `insufficient_scope` 时触发追加授权，收窄后写 scope 没有任何补授权路径，
  11 个写工具会永久不可用。
- 风险分级依赖服务端注解：改稿 / 提交 / 建广告账户等工具带 `destructiveHint: true`，只读工具带
  `readOnlyHint: true`，因此清单没有额外 `toolPolicy` 覆盖（叠加只能调高，这里没有需要调高的项）。
- 分档说明：`start_launch` / `prepare_launch_asset` / `ads_start_draft` / `ads_prepare_image` 的
  `destructiveHint: false` 属 write 档（建草稿、铺图片，可反复重来）；`update_launch` /
  `submit_launch` / `ads_update_draft` / `ads_update_campaign` / `ads_submit_campaign` /
  `ads_create_account` 属 destructive 档（改已有内容、对外提交、开广告账户）。
- 界面上：4 个工具带 MCP Apps 资源（`open_launch_editor` / `update_launch` / `submit_launch` /
  `get_launch_preview_view`），因此清单标 `ui: true`，宿主按工具 `_meta.ui` 渲染。

## 已知限制

全部为上游服务端行为，插件侧不做规避（规避等于改契约）。2026-12-02 真机实测（账号 `jooler` / `10563995`）。

1. **`get_product_profile` 未命中时 `isError` 仍是 `false`**：传一个不存在的 slug，返回
   `structuredContent.status = "error"`，但 `isError` 字段是 `false`（32 个工具里只有它这样，其余出错都是 `true`）。
   宿主按 `isError` 判断失败时会把「产品不存在」当成功。属上游行为，插件侧不改。
2. **`list_comments` 的 `launch_id` 拿不到**：文档说可以从 `search_products` / 排行榜返回的
   `launches[]` 里取 `launch_id`，实际这些返回不含数字 id。没有自有 launch 的账号因此读不了评论
   （`list_my_launches` 是唯一能拿到数字 id 的入口）。属文档瑕疵，插件侧不改。

## 端点

- MCP：`https://mcp.producthunt.com/mcp`（streamable-http）
- 授权服务器：`https://www.producthunt.com/mcp/oauth`（支持动态客户端注册 + PKCE S256 + public client）
- 隐私政策：https://www.producthunt.com/privacy
  - 已知限制：Product Hunt 全站（`www.producthunt.com` 各页、`help.producthunt.com`）对非浏览器客户端
    一律返回 **403**（curl 实测，换 UA 无效）。连接器模式的 `kepcup-app validate <server.json>`
    会因此报 `ERROR manifest.privacy-policy … answered HTTP 403`，发布评审这一项需人工豁免
    （校验器跟随重定向，见 `packages/app-validator/src/validate.ts` 的 `checkPrivacyPolicy`，
    所以问题不是 3xx）。不影响运行时。

> 注：未授权时 `initialize` / `tools/list` 可匿名调用（服务端如此），发现类只读工具
> （`get_categories` / `search_products` / `get_product_leaderboard`）匿名也能用；需要账号的工具
> 未授权时返回 HTTP 200 + `result.isError` + `result._meta["mcp/www_authenticate"]` 挑战
> （`Bearer error="invalid_token"`，`resource_metadata` 指向
> `/.well-known/oauth-protected-resource/mcp`），不是 401。
