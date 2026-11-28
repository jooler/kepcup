# 如何创建一个新插件（从零到上架的最短路径）

规范性细节以 [docs/guides/write-a-plugin.md](../docs/guides/write-a-plugin.md) 为准（清单 schema、
字段语义、每类贡献的完整契约）；本文是**动手路线图**——按真实插件 `plugins/skill-mineru-api`
（技能类，带 API Key 凭据注入）的开发过程整理，覆盖 90% 的新建场景。

## 0. 先选形态

| 形态 | 清单声明 | 内容 | 适用 |
|---|---|---|---|
| 技能 | `contributions.skills` | `skills/<name>/SKILL.md`（可带 requirements.txt） | 教 Bot 做某类事的流程知识 |
| 连接器 | `contributions.connectors` | `connectors/<slug>/server.json` + OAuth | 接入外部应用账号 |
| 工具（MCP） | `contributions.mcp` | http 模版 / 内嵌 MCPB | 外部 MCP 服务 |
| 邮件 / IM | `instances` + 一份对应贡献 | 实例供给（账号由用户添加） | 厂商邮箱 / IM |
| 能力模型（D124） | `instances:['capability-model']` + `contributions.capabilityModels` | 纯数据条目，引擎住 core | 嵌入 / TTS / 多模态厂商条目 |
| 执行型（D125） | `runtime` 段 | esbuild 打包的 `dist/main.js` | 值得带代码的自动化能力 |

目录命名：`plugins/skill-<id>` / `connector-<slug>` / `mail-<id>` / `im-<id>` / `mcp-<slug>`；
插件 id 新官方包用 `io.kepcup/<名>`（`com.kepcup` / `local.kepcup` 是保留命名空间）。

## 1. 最小骨架（五件套）

```
plugins/my-plugin/
  plugin.json      # 清单（strict schema——拼错 / 多写任何未声明字段都会被拒）
  icon.svg         # 必须有；进市场索引的图标 ≤64 KiB（本地安装上限 256 KiB）
  README.md        # 插件详情页展示
  NOTICE.md        # 来源声明：vendored 逐字引入（AGPL 等）必须写明锚点；原创写一句声明
  skills/my-skill/SKILL.md
```

`plugin.json` 必填：`format_version: 1`、`id`、`name`、`version`（semver）、`icon`、`usage`
（**启用说明**——启用后还要做什么才能用，运行 30 秒后宿主会把它连同状态发给 Bot）、
`engines.kepcup`（用到 strict schema 新字段时必须抬到携带该字段的宿主版本，否则旧客户端
先看到可更新、下载后清单解析失败）。

frontmatter 规则：`SKILL.md` 必须以 `---` 块开头，`name:` 与目录同名（小写连字符）、
`description:` ≤1024 字符且**写清楚何时该用**（Bot 靠它做触发判断）。

## 2. 校验与本地试装（每次改动后）

```bash
node packages/app-validator/dist/cli.js validate plugins/my-plugin
node packages/app-validator/dist/cli.js pack plugins/my-plugin --out /tmp/dist/my-plugin.kepcup
```

试装：扩展中心 → 已安装 → 从文件安装（或插件卡 ⋮ →「重新安装」）。
**同 id 本地重装 = 更新流**（保留 config、secrets、Bot 绑定），不必先卸载。

## 3. 迭代：哪些改动要重启什么

| 改动 | 生效方式 |
|---|---|
| 插件内容（SKILL.md / plugin.json / icon） | 扩展中心重装即可，**不用重启应用** |
| 宿主渲染层（ExtensionInstalled / 表单 / i18n） | vite 热更，多数即时；异常时重启 `pnpm dev` |
| packages/shared 或 packages/core | 重启 `pnpm dev`（core server watch 重建 + 主进程重启） |

排障取证：`~/.kepcup/logs/kepcup.1.log`（日志按设计脱敏，可放心 grep）。

## 4. 插件怎么拿凭据（API Key / Token）——三种字段属性配合

技能是纯 markdown：Bot 读不到插件配置（agent 工具面无 RPC；`~/.kepcup` 在沙箱是 denyRead
红线），**凭据靠宿主注入**，全部在 `config.fields` 字段上声明：

```jsonc
"config": {
  "fields": [
    {
      "key": "apiToken",              // 存储键（config_json 或 secrets）
      "type": "string",
      "title": "MinerU API Token",
      "description": "去哪里创建、干什么用；仅保存在本机",
      "masked": true,                 // 非敏感：设置表单掩码回显（前缀+******+末4位）+ 眼睛切换明文
      "env": "MINERU_TOKEN",          // 声明后宿主逐命令注入为 Bot 任务沙箱环境变量
      "required": false
    }
    // sensitive: true 的字段存 secrets（加密、UI 只回「已设置」）；同样支持 env 注入
  ]
}
```

- 声明 `env` 后，**启用该插件的 Bot** 在任务命令里直接引用 `$MINERU_TOKEN`；值只被 shell
  展开，宿主把它登记进 secrets redact 名单——任何输出回显（printenv / curl -v）都变
  `[REDACTED]`，模型上下文永远只有变量名字面量。
- `SKILL.md` 的写法：先 `: "${VAR:?未设置——请用户在插件设置页保存}"` 预检；缺失时引导
  用户去设置卡保存（**新任务即生效**，不用重启应用）；不要请用户在对话里粘贴（会留在
  会话记录）。
- 声明 `config.fields` 的插件，扩展中心插件卡自动获得与其他插件同形的「管理」按钮
  （进独立插件设置页；⋮ 菜单「设置…」同落点）——技能类插件原本没有管理入口。

## 5. 上架（市场发布）

1. 全部插件重打包（见 [plugins/README.md](./README.md)「发布首批 / 增量发布」——既有 26+ 包
   内容不变时 sha256 与线上一致、R2 无需重传）；
2. `catalog.json` 新增条目（tier：verified / community）；
3. `infra/cloudflare/sign-plugins.sh` 生产密钥签名（索引 `generatedAt` 严格递增）→
   R2 上传新包 → `wrangler deploy` 上线 → 线上索引拉回 `--verify` + 包 sha256 复核；
4. **发布门槛**：清单用了 strict schema 新字段（如 `masked` / `env`）时，`engines.kepcup`
   必须抬到携带该字段的宿主版本，否则旧宿主「可更新 → 下载 → 解析失败」。

## 6. 本仓库的真实样板

- `plugins/skill-mineru-api`——技能类 + 凭据注入（masked + env）+ 管理设置页 + 云端 API
  降级选路，全流程最新实例；
- `plugins/dashscope-t2i`——执行型（runtime 段 + 自带代码）；
- `plugins/mail-163` / `mcp-tencent-docs`——实例型（instances）两个方向。
