# Bot 文件卡片与预览（D95）

> 状态：**已实现**（2026-10-22）。对话里 Bot 创建 / 修改的本地文件以卡片列在回答下方，点击后在覆盖层中查看。

## 目标

Bot 在任务里写完文件后，用户不必去 Finder 找：回答下方直接列出本次涉及的文件，点开即可查看。卡片属于消息内容，重开对话后仍在。

**定位（与 Bot 组件的区别）**：文件卡片是 **Bot 根据用户要求修改或创建的本地文件的列表，方便用户在应用内查看**——文件是用户工作目录里的真实工件（`write` / `edit` 等工具实际写出的），卡片只登记路径作为入口，不复制字节、不改变文件归属。它与 Bot 组件（[32](32-bot-widgets.md)）不同：组件是 **Bot 生成并交付给用户的产品**，HTML 在库里版本化、按版本人工确认后运行、带 storage / query / openLink / reply 能力桥；文件卡的 HTML 预览只是把磁盘上已有的文件当网页打开（[47](47-file-webapp-viewer.md)），没有确认环节，页面也没有能力桥。两者的 HTML 运行档位相同（同款 sandbox 旗标与 CSP），定位与守门方式不同。

## 数据模型

`messageArtifactSchema`：

```ts
{
  path: string;
  name: string;
  change: 'created' | 'modified' | 'deleted';
  size?: number;
  /** 附件库持久副本（send_message 发出的文件）。 */
  durablePath?: string;
  /** 任务产物来源：从该任务终态条目合并到回答时标记。 */
  sourceTaskId?: string;
}
```

- 文本消息的 `content.artifacts`：这一轮回答附带的文件（`ChatMessageRow` 在气泡下方渲染）。
- `task_event` 终态条目（`result` / `failure`）的 `content.artifacts`：任务实际写出的文件；对话轮转述任务结果时合并到回答消息，并打上 `sourceTaskId`。
- 路径是工具实际写入的绝对路径，文件字节不复制、不进模型上下文；`durablePath` 只是 `send_message` 附件的持久副本回退路径，同样不进模型上下文。

## 采集口径

- 采集：`write` / `edit` 文件工具；`generate_image` / `generate_speech` / `generate_video` 落盘产物（投递成功也登记——文件清单是对话末尾的完整索引，附件只是投递副本）；`send_message.attachment_paths` 上传成功的源文件（任务/回合都记到当前 run 的产物账上，只在消息落库成功后登记）。
- 任务执行中发出的可见进度消息（`origin:'task'`）不再单独渲染**文档附件行**：任务产出的文件与回合产出一视同仁，统一进回答末尾的文件清单。内联媒体（图片 / 视频 / 音频）保留在进度消息里（缩略图 / 播放器属于执行过程），文件清单里同时有一份。
- 去重按来源：从任务终态条目合并到回答的文件卡带 `sourceTaskId`；只有同一任务、更晚且可见的回答才替代该任务的进度附件。同名文件来自别的任务 / 更早轮次、用户把回答隐藏、或历史条目没有来源标记时，附件行保留。
- 任务终态条目带文件但报告正文为空时也唤醒对话轮，由消费轮落一条只带文件卡的消息（`pendingArtifacts` 分支）；文件都已通过 `send_message` / 媒体投递在对话里露过面（终态条目的 `shownAttachments`，按归一化文件名匹配）时不再唤醒，`skip_reply` 时也不再补一条空消息。注意 `shownAttachments` 最多收集 64 个（`TASK_SHOWN_ATTACHMENT_NAMES_MAX`）、`artifacts` 最多 100 个（`RUN_FILE_CHANGES_MAX`）：超出上限未收录的露面文件匹配不到，可能仍唤醒一次，不是绝对去重。后台事务（D153）不因纯文件产出唤醒。
- 任务空文本兜底（2026-12 空消息修复）：前台任务 `completed` 但最终回复正文为空（模型调用工具后没写文字总结就正常停止），且本轮没有通过 `send_message` / 媒体投递向对话交付过可见内容时，任务结果条目不再留空——由 `fallbackTaskResultText` 写入一句确定性说明（有文件产物时：「任务已完成，但模型没有输出文字总结；共产出 N 个文件（新增 / 修改 / 删除），详见下方文件卡」；无产物时：「任务已完成，但模型没有输出文字总结。」），消费轮据此转述，不再出现「（任务结束，没有结果内容）」。消费轮仍可能以空正文结束、只落一条纯文件卡消息（纯文件产出 / 模型没写转述），这是保留的既有路径，界面按下方「界面」节走紧凑附注区（不再出现空白行）。后台任务不写兜底（保持不唤醒）；已通过 `send_message` / 媒体投递交付过可见内容的前台任务不写兜底（无待露面文件产物即不唤醒，避免多余转述轮）；`skip_reply` 等 terminate 工具结束的静默结束（`RunOutcome.skipReply`，按引擎级静默标记判定，`maxTurns` 到点不属此类）保持空结果、不唤醒；没有工具调用的纯 thinking 空完成仍由引擎零输出守卫判失败（`AGENT_FAILED`）。
- 暂不采集：`bash` 里间接写出的文件、外部 Agent 原生工具写入（无可靠路径信息）。这是第一期的明确边界，不静默伪装成「全部文件」。
- 同一文件在同一个 run 内多次写入去重，保留首次的 `created` / `modified`；写工具记录的 size 优先，附件账本只在没有写记录时补充。
- worktree 隔离任务（D140-4）的文件卡先记隔离树内路径；「应用到工作目录」成功后树被删除，宿主把该对话里指向树的文件卡路径改写到工作目录的同一相对路径（`messages.remapArtifactPaths`），并逐条推 `message.updated`，打开 / 显示位置 / 下载继续可用。工作目录里不存在的产物（被 `.gitignore` 过滤、应用未携带）保留原路径，不指向错误文件。

## 界面

- 空消息不占行（2026-12 空消息修复）：正文为空的 Bot 文本消息分两类处理——
  - 完全没有任何渲染内容（无正文、无附件、无文件卡、无引用、无定时 / 事项来源标题、非语音、未撤回）：不入会话记录（`isVisibleInTranscript` 过滤；本地与团队到达消息的未读计数 `#noteIncoming`、项目组 `project-chat-badge` 同口径不计未读），不渲染任何容器。来源附注的判定与渲染层同一谓词（`scheduleSourceTitleOf` 要求非空标题字符串；`todoSourceOf` 要求 `todoId` 非空且 `todoTitle` 成员已定义——显式 JSON `null` 也算已定义——缺标题时不算有内容）；
  - 正文为空但有文件卡 / 来源提示：`ChatMessageRow` 走紧凑附注区，不再渲染空气泡列、头像与常驻 `invisible` 操作栏占位（它们会把空消息撑成一条空白行），只渲染附注内容，外层 `data-testid="message-<id>"` 锚点保留（搜索跳转与高亮依赖）；保留轻量「更多」按钮供键盘 / 指针打开与右键相同的操作菜单；无任何附注时不渲染内容。reaction 不作为保留空消息的依据：`isEmptyTranscriptMessage` 不感知 reaction，纯 reaction 的空白 Bot 消息会先被会话记录过滤掉；紧凑附注区里的 reaction 只在消息因其他附注保留时随附注渲染。**项目组对话例外**：头像即发送者身份（多 Bot 场景要看出文件由谁产出），正文为空的 Bot 消息仍走常规消息行，保留 `BotAvatar`。
- 回答下方卡片列表：默认收成一行变更摘要（「新增了 N 个文件、修改了 M 个文件」），点开展开为一行一个文件的列表——图标按扩展名分类，显示文件名、类型、新建 / 修改、大小与右侧动作。任务卡只承载状态与控制，不渲染任何文件 / 附件内容（2026-12 定稿：D115 注入附件 chip 已移除，注入文本行保留）。对话里的文件卡入口只在这份列表里（任务详情页的 `run_changes` 改动清单、消息内联媒体与 `send_message` 附件气泡不受影响）。
- 每行右侧（D95 扩展，2026-12）：文件夹按钮（`showItemInFolder`）+ 带下拉的打开按钮——主按钮用系统默认程序打开（`shell.openPath`），下拉列出本机已安装、能打开该文件的应用：
  - **macOS**：LaunchServices（`NSWorkspace.URLsForApplicationsToOpenURL`），启动 `open -a <bundle> -- <file>`；
  - **Linux**：MIME 由 `gio info -a standard::content-type` 查询，候选应用由 `gio mime <type>` 给出（默认应用在前，含注册 / 推荐应用）；显示名与 Hidden / NoDisplay / Terminal / 无 `%f/%F/%u/%U` 字段码 / TryExec 缺失的过滤来自扫描 `$XDG_DATA_HOME`、`$XDG_DATA_DIRS` 的 `applications/`（外加 Flatpak / Snap 导出目录）里的 `.desktop`。启动走 `gio launch <desktop|id> <file>`（GIO 自己展开 Exec 字段码，文件作为独立参数、不经 shell）。Flatpak 构建里宿主应用不可见：经 `flatpak-spawn --host` 用宿主 GIO 查询与启动，拿不到桌面文件的宿主应用按 desktop id 显示并启动；`gio`（glib2）缺失时降级为空列表。
  - **Windows**：不做注册表枚举（扩展名关联枚举容易误报），下拉给一条「选择其他应用…」：主进程 `rundll32.exe shell32.dll,OpenAs_RunDLL <文件>` 打开系统「打开方式」对话框（与资源管理器右键同一张），应用由用户在系统对话框里选，渲染层永远不传可执行文件路径。
  - 主进程对枚举出的应用启动做白名单校验：只接受刚刚为该文件枚举出的应用（5 分钟 TTL）；应用类型只认 `.app` / `.exe` / `.desktop`，Linux 从不按可执行文件路径启动。
- Windows 上默认程序打开失败且目标仍是常规文件时（没有注册默认应用的扩展名，例如未装 Office 的 `.pptx`），`shell:openPath` 转交系统「打开方式」对话框而不是只回一条无法处理的错误——与资源管理器双击这类文件的行为一致；文件已不存在时保留原错误。
- 可预览格式点击打开覆盖层预览；PPTX / DOC / ODT / 未知二进制 / 音频 / Chromium 不能解码的 HEIC / MKV 点击打开覆盖层的操作面板（打开文件位置 / 打开 + 打开方式 / 下载），不再先拉取字节再报「暂不支持预览」。读取失败（过大、已移动、解析失败）的面板同样保留打开位置 / 打开方式 / 下载，下载按需经 `files.preview` 取一次字节。
- 覆盖层：占满中部 + 右栏（左栏保持可交互），左上角圆形关闭按钮与左栏顶部按钮同一样式；Esc 关闭，打开时聚焦关闭按钮；按会话缓存（切到别的会话再切回来恢复，显式关闭 / 会话消失才丢弃，见 [12](12-ui-layout.md)「会话内二级视图与状态缓存」）。
- 类型：图片 / 视频；HTML（完整 WebApp 档：在 `kepcup-file://` 独占源的沙箱 iframe 里运行，脚本、网络、相对路径多文件、localStorage 全可用，外链转交系统浏览器，见 [47](47-file-webapp-viewer.md)；2026-10 前为静态渲染）；Markdown；DOCX（mammoth）；XLSX / XLS / ODS / CSV（SheetJS 0.20.3）；代码（按扩展名语法高亮，见下节）；纯文本。
- PDF 使用 Chromium 内置查看器（`plugins: true` + `object-src 'self' blob:`）直接内嵌；PPTX 等无内置渲染器的格式显示操作面板：打开文件位置 / 打开（含打开方式下拉）/ 下载（仅字节已读取时）。

## 代码档与语法高亮（2026-11-01）

- 分档：`artifact-kind.ts` 的 `code` 档收录代码与数据配置类扩展（`.ts .tsx .mjs .js .svelte .vue .py .go .rs .java .kt .swift .php .lua .dart .cs .c .h .cpp .sh .sql .css .scss .less .json .jsonc .yaml .toml .xml .ini` 等）；`.txt` / `.log` / 无扩展名仍是 `text`（裸 `<pre>`，不高亮）。`isTextualKind()` 含 `code`，所以仍走 `files.preview` 的文本解码。
- 语言映射：`code-language.ts` 的 `codeLanguageOf(path)` 纯函数给 `{ id, label }`（`id` 是 shiki 语言 id，如 `typescript` / `tsx` / `svelte` / `bash`），大小写不敏感；未知扩展返回 `null` → 纯文本 + 一句提示。
- 高亮管线：`code-highlight.ts` 首次打开代码文件才 `import('shiki/core')` + `shiki/engine/javascript` + 两个主题模块，语法模块按语言逐个 `import('shiki/langs/<id>.mjs')`（Vite 各切一个 chunk，不进启动包）。引擎与 streamdown 的代码块一致用 JS 正则引擎（无 oniguruma wasm）。结果按「语言 + 主题 + 内容」缓存（24 条 LRU）。
- 主题：与 streamdown 代码块同一对主题（`github-light` / `github-dark`），跟随 `mode-watcher` 的当前明暗模式切换。
- 渲染：`CodeViewer.svelte` 左侧行号 gutter（sticky，横向滚动时固定）+ 不折行横向滚动 + 头部语言名与行数；高亮未就绪时先渲染纯文本再替换。
- 安全：不用 `{@html}`，走 `codeToTokensBase` 拿 token 后由 Svelte 文本插值渲染（自动转义），文件里写 `<script>` 也不会执行。
- 大文件保护：只按行数判断，超过 20000 行（`MAX_HIGHLIGHT_LINES`）不做高亮，退化为纯文本并在头部提示（不再按字符数限制）。

## 读取与安全

- RPC `files.preview` 只接受 `hasArtifactPath(conversationId, path)` 命中的文件（`path` 或 `durablePath` 均可）；不开放数据目录、历史 workdir 或任意路径。源路径读取失败时 FileViewer 回退到 `durablePath`。HTML 走 `files.previewSession` / `files.previewResource`（[47](47-file-webapp-viewer.md)），同一归属校验，另加所在目录的范围校验。
- 路径先经 `canonicalPath`；符号链接解析后的目标必须仍等于消息里登记的路径，否则 `PATH_OUT_OF_SCOPE`。
- 异步读取；按类型限制字节数（文本 8MB、Office 12MB、图片 24MB、PDF 32MB、视频 48MB），避免大文件 base64 阻塞主进程。
- 打开 / 显示文件由主进程 `shell.openPath` / `showItemInFolder` 完成，渲染层只传绝对路径。

## 未做

- PDF 解析由 Chromium 内置查看器负责（已实测 Electron 44 的 blob URL 内嵌可用）。
- `bash` / 外部 Agent 的文件产出追踪。
- 文件内容变更后的自动刷新（覆盖层每次打开重新读取）。
- 文件浮层与代码高亮的 e2e：现有 e2e 没有打开文件卡 / 浮层的用例，本次 code 分支只有单测（`code-language.test.ts` / `code-highlight.test.ts`，含实际 tokenize）与 `artifact-kind.test.ts` 分档断言。
