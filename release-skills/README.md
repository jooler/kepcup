# release-skills

可独立分发的标准 Agent Skills 集合：每个子目录都是一个自包含的 skill（标准 `SKILL.md` + 随附脚本），供 Claude Code、Codex、Cursor、Gemini CLI 等支持 Agent Skills 标准的 Agent 直接使用，不依赖 KepCup 运行时。

## 包含的 skill

| Skill | 目录 | 说明 |
|---|---|---|
| 实研派投稿 | [`shiyanpai-post/`](./shiyanpai-post/) | 以当前登录用户身份把图文 / 视频帖子投稿到实研派（`app.shiypai.com`），并可查询我的投稿审核状态与驳回原因。随附单文件 Node CLI（无运行时依赖，Node ≥ 20），短信验证码登录；凭证只由 CLI 保存与读取，Agent 不接触；`submit` 必须由用户确认后带 `--confirm` 提交。独立开源仓库（MIT）：<https://github.com/jooler/shiyanpai-post-skill>。 |

## 安装

把 skill 目录复制（或建符号链接）到对应 Agent 的技能目录：

| Agent | 安装位置 |
|---|---|
| Claude Code | `~/.claude/skills/<skill>/` 或项目内 `.claude/skills/<skill>/` |
| Codex | `~/.agents/skills/<skill>/`、`~/.codex/skills/<skill>/`（`npx skills add` 装到的地方）或项目内 `.agents/skills/<skill>/` |
| Cursor | 兼容 `.claude/skills/` 与 `.agents/skills/` |
| Gemini CLI | `.agents/skills/<skill>/`（别名） |

`~/.agents/skills/` 可一次覆盖 Codex / Cursor / Gemini；Claude Code 另放一份到 `~/.claude/skills/`。`~/.agents/skills/`、`~/.claude/skills/`、`~/.codex/skills/` 也是 KepCup 本地技能扫描器支持的三个根目录。安装目录名要与 `SKILL.md` 的 `name` 一致。

```sh
cp -R release-skills/shiyanpai-post ~/.agents/skills/
cp -R release-skills/shiyanpai-post ~/.claude/skills/
```

安装后可验证：

```sh
node ~/.agents/skills/shiyanpai-post/scripts/shiyanpai-post.mjs --help
```

## 目录约定

每个 skill 目录：

- `SKILL.md`：给 Agent 的指令（frontmatter 含 `name`、`description`，符合 Agent Skills 标准）。
- `scripts/`：随技能分发的可执行脚本（已构建、入库）。
- `references/`：按需阅读的详细说明（渐进披露）。
- `README.md`：给人看的安装、用法与已知限制。
- `src/`、`test/`、`build.mjs`、`build-deps/`、`package.json`：源码、测试与重建脚本（Agent 不读取）。
