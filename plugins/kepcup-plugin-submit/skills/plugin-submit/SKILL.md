---
name: plugin-submit
description: KepCup 插件投稿标准流程：创建/校验插件目录，预检 .kepcup 插件包，通过 Connect 账号登录并提交新插件或新版本、查询审核状态、修改信息、上传 README 图片、撤回或下架。当用户要投稿、发布、更新、撤回、下架 KepCup 插件，或要新建 / 校验插件时使用。
---

# KepCup 插件投稿流程

所有操作通过本插件提供的工具完成。只读与开发者指南类工具可直接用；凡会向外提交、撤回、下架的操作，**必须先得到用户明确确认**。

## 1. 准备插件

- 新建骨架：`init_plugin`（目录必须是本机绝对路径）。
- 查规范：`get_plugin_guide`（topic：overview / manifest / contributions / fields-credentials / security / validate-pack / submit-review / checklist）。
- 校验源码目录：`validate_plugin`，直到 0 error（warning 也尽量修）。
- 打包 `.kepcup`：在 KepCup 仓库用 `node packages/app-validator/dist/cli.js pack <dir> --out <file.kepcup>`；本插件不负责打包。
- 预检插件包：`check_plugin_package`（查询包内 plugin.json、图标、声明的包内文件、单文件 ≤5000 行、大小与 ZIP 结构）。必须 `ok: true` 才能投稿。

## 2. 确认登录

- 调用 `get_connect_account`。若 `loggedIn: false`：
  1. 调用 `get_login_command`，把返回的 `command` 原样告诉用户，让用户在本机终端运行；
  2. **不要在对话里向用户索要或接收短信验证码**；验证码只在用户终端输入；
  3. 用户确认完成后再次调用 `get_connect_account` 确认已登录。
- 若仍显示未登录：提醒用户确认终端输入的手机号与插件条目里的手机号一致，或检查 `KEPCUP_HOME`。

## 3. 投稿前必须确认

向用户列出并确认：插件 id、版本号、名称、是「新插件」还是「已有插件的新版本」，以及「将提交给官方审核（人工审核、无 SLA，通过后自动上架）」。用户明确同意后才能调用 `submit_plugin` 或 `submit_plugin_version`。

## 4. 提交

- 新插件：`submit_plugin`；已有插件的新版本：`submit_plugin_version`（带 `plugin_id`）。
- 小包（约 20MB 以内）可以直接传 `package_path` 单步完成（申请票据 → 直传 → 提交）。
- 大包或担心超过 60 秒工具时限时拆三步：`create_plugin_upload` → `put_plugin_package` → `submit_plugin` / `submit_plugin_version`（传 `upload_id`）；预签名地址 15 分钟内有效，过期就重新 `create_plugin_upload`。
- 加密投稿：申请票据和提交时都传 `encrypted: true`，提交时提供 `password`（8–128 字节，不要在回复里复述密码）。
- README：可用 `readme_path`（本机 README.md 绝对路径）或 `readme_markdown`。

## 5. 查询状态与后续

- `list_my_plugins` 轮询状态（接口没有分页、详情、审核历史与通知）：`pending_review` 待审核 / `published` 已上架 / `rejected` 被拒（看 `rejectReason`）/ `unpublished` 已下架 / `destroyed` 已销毁。
- 被拒或纠错：修改后**必须提升版本号**重新打包投稿——被拒版本也计入最高版本，旧版本号不能复用。
- 待审核期间不能再提交新版本；需要修改可先 `withdraw_plugin_submission`（需用户确认，新插件撤回后需重新投稿）。
- 修改名称 / 简介 / README：`update_my_plugin`（需用户确认目标内容）。
- README 图片：`upload_readme_image` 上传本机图片，拿 `kepcup-media://{mediaKey}` 写进 README（每插件 ≤20 张）。
- 下架：`unpublish_my_plugin`（需用户明确确认；从市场索引移除，加密插件托管年费不退）。

## 常见阻塞

- `PLUGIN_STATE_CONFLICT`（plugin id is not available）/ `PLUGIN_FORBIDDEN`：存量官方条目（owner 为空）不能用个人账号投稿或升版，不要改用新 id 绕过，告诉用户需维护者处理。
- `PLUGIN_VERSION_EXISTS` 或版本必须更大的 `INVALID_REQUEST`：提升版本号后重新打包。
- `PACKAGE_INVALID`：先运行 `check_plugin_package` 看完整 errors 并修复。
- 登录失效（`NOT_LOGGED_IN` / refresh 401）：重新用 `get_login_command` 让用户登录，不要在本机手工改凭据文件。
