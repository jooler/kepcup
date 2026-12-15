# VS Code「源代码管理（Source Control）」面板深度调研

> 日期：2026-12-15
> 调研对象：Visual Studio Code（`microsoft/vscode` `main`，commit `7335cdc8ca08685c112a032303d5e09799ff48f4`，2026-12-15；并与本机安装的 VS Code 1.140.0 的 `extensions/git/package.json` 对照）
> 目的：为 KepCup 桌面端 Bot 详情右栏「Git」tab 的高保真重构提供事实依据与落地设计；本报告不修改业务代码。

## 0. 调研方法与来源可信度

- **直接源码阅读（主证据）**：通过 GitHub API 读取了 `microsoft/vscode` 以下源码并逐段核对：
  - SCM 工作台视图：`src/vs/workbench/contrib/scm/browser/scmViewPane.ts`、`scmViewPaneContainer.ts`、`scm.contribution.ts`、`scmInput.ts`、`menus.ts`、`scmRepositoryRenderer.ts`、`util.ts`、`scmHistoryViewPane.ts`、`scmHistory.ts`、`media/scm.css`、`common/scm.ts`、`common/history.ts`；以及 `src/vs/workbench/browser/labels.ts`、`src/vs/base/browser/ui/iconLabel/iconlabel.css`。
  - 内置 Git 扩展：`extensions/git/package.json`、`package.nls.json`、`src/main.ts`、`src/model.ts`、`src/sourceControl.ts`、`src/repository.ts`、`src/commands.ts`、`src/git.ts`、`src/historyProvider.ts`、`src/hover.ts`、`src/actionButton.ts`、`src/postCommitCommands.ts`、`src/decorationProvider.ts`、`src/icons.ts`、`src/statusbar.ts`。
  - 核心扩展宿主：`src/vs/workbench/api/common/extHostSCM.ts`、`src/vs/workbench/api/browser/mainThreadSCM.ts`（核对 ResourceGroup 的 `hideWhenEmpty` 默认值）。
- **官方文档与发布说明（交叉验证）**：VS Code 官网 Source Control 文档（overview / staging-commits / history）与 release notes（v1.92、v1.101、v1.106 等），用于确认用户可见行为与术语。
- **本机安装校验**：`/Applications/Visual Studio Code.app` 版本 1.140.0，核对了 `extensions/git/package.json` 的命令/菜单/配置默认值；并检索本机 `extensions/git/dist/main.js` 中 `GitPostCommitCommandsProvider` 的注册路径。
- 凡未在源码或官方文档中核实的经验性描述，本报告不写成事实；若属推断会显式标注「实现建议」。

---

## 1. 整体信息架构与布局

### 1.1 View 容器与视图组成

VS Code 的「源代码管理」不是单个平面面板，而是 **Sidebar 里的一个 View Container + 多个 View**：

| 层级 | ID / 名称 | 关键信息 |
|---|---|---|
| View Container | `workbench.view.scm`，标题 **Source Control** | `alwaysUseContainerInfo: true`，`order: 2`，`hideIfEmpty: true`；对应 `SCMViewPaneContainer`（`mergeViewWithContainerWhenSingleView: true`，容器加 class `scm-viewlet`，`getOptimalWidth() = 400`） |
| View（子视图） | `REPOSITORIES_VIEW_PANE_ID`，**Repositories** | `order: 0`，`hideByDefault: true`，`canToggleVisibility: true`；`when: scm.providerCount` 存在且 ≠ 0；默认隐藏，多仓库时可从菜单打开 |
| View（主视图） | `VIEW_PANE_ID`（id 仍为 `workbench.scm`），**Changes** | `order: 1`，`singleViewPaneContainerTitle` 为 `Source Control`；承载提交输入、Commit 按钮、资源分组；旧称/内部称呼仍是 Source Control view，但 1.10x 源码里 view name 已是 **Changes** |
| View（提交图） | `HISTORY_VIEW_PANE_ID`（id `workbench.scm.history`），**Graph** | `order: 2`，`singleViewPaneContainerTitle` 为 `Source Control Graph`；`when: scm.historyProviderCount` 存在且 ≠ 0（Git 扩展提供 history provider，因此默认出现） |

打开 SCM 视图的快捷键：macOS `⌃⇧G`（`Ctrl+Win+Shift+G`），Windows/Linux `Ctrl+Shift+G`（`scm.contribution.ts`）。

**用户截图中的层次对应关系**（这是最容易混淆的地方）：

```
Sidebar: Source Control（容器标题 + 更多菜单 ...）
├─ View: Changes（视图标题栏右侧：✓ Commit、↻ Refresh、[…] 溢出菜单）
│  ├─ Commit message 输入框
│  ├─ 蓝色 Commit 按钮（右侧带下拉箭头）
│  └─ 资源分组：Merge Changes / Staged Changes / Changes [/ Untracked Changes]
│     └─ 每个资源分组头：折叠箭头 + 名称 + 计数徽标 + hover 时出现的行内操作图标
└─ View: Graph（视图标题栏：引用过滤选择器（Auto/All/…）、定位当前提交、fetch/pull/push/publish、refresh、[…]）
   └─ 提交行：SVG 泳道图 + 提交信息/作者 + refs 标签徽标 + hover Open Changes
```

> 注意「Changes」出现两次：一次是 **View 名**（原 Source Control 主视图），一次是 **资源分组名**（工作区未暂存更改组）。源码里资源分组标签是 `Staged Changes`、`Changes`、`Merge Changes`，默认未跟踪并入 `Changes`；独立跟踪组标签为 `Untracked Changes`。

Git 扩展在 `scm/title` 菜单里贡献的 **Changes 视图标题栏**动作：

- `navigation` 组（直接显示为图标）：
  - `git.commit`（`$(check)`，Commit）
  - `git.refresh`（`$(refresh)`，Refresh）
- 其余进入 `…` 溢出菜单：
  - 核心追加的 `View & Sort` 子菜单（group `0_view&sort`）：View as List / View as Tree、Sort Changes by Name / Path / Status、Show Structural Diff（实验特性，启用且有 provider 时）、Repositories 子菜单（多仓库时）
  - Git 子菜单：Commit、Changes、Pull, Push / Branch / Remote / Stash / Tags / Worktrees
  - 顶部操作项：Pull、Push、Clone、Checkout to...、Fetch（group `1_header@1..5`）
  - 底部：Show Git Output（`3_footer`）

### 1.2 单仓库 Changes 视图的内容顺序（源码精确顺序）

`SCMTreeDataSource.getChildren` 在一仓库可见且不强制显示仓库节点时，按以下顺序返回顶层元素：

1. **Repository notice（可选）**：仓库级提示卡（如迁移变更冲突提示等），位于输入框上方；来源 `scmViewService.getRepositoryNotice`。
2. **Commit 输入框**（`input.visible`，对应 `git.showCommitInput` 默认 `true`）。
3. **Action button**（`scm.showActionButton` 默认 `true` 且 provider 提供了 actionButton）——即蓝色 Commit/Publish/Sync 按钮行。
4. **Resource groups**：`provider.groups` 顺序固定为 **Merge Changes（`merge`）→ Staged Changes（`index`）→ Changes（`workingTree`）→ Untracked Changes（`untracked`）**。
   - 分组渲染条件：
     - `mergeGroup.hideWhenEmpty = true`；`untrackedGroup.hideWhenEmpty = true`；
     - `indexGroup.hideWhenEmpty = !git.alwaysShowStagedChangesResourceGroup`（默认 `true`，即默认空时隐藏）；
     - `workingTreeGroup` 未设置 `hideWhenEmpty`（`extHostSCM` 透传 `undefined`，主线程 `!!features.hideWhenEmpty` → `false`），因此**只要进入了资源组渲染分支，即使暂存区有改动、Changes 组为空，Changes 组仍会显示并带计数 `0`**。
   - 当所有组都为空时：
     - 若存在 actionButton（例如已有 HEAD 的历史仓库，Commit 按钮以 disabled 状态存在），则**不渲染任何资源组**，界面上只剩输入框 + 禁用的 Commit 按钮 + 下方 Graph；
     - 若没有 actionButton（如 `git.showActionButton.commit=false`，或尚未诞生提交的空仓库无 HEAD），单仓库仍会显示 Changes 分组（因 `!hideWhenEmpty`），呈现一个空分组/空列表，而不是自定义空态卡片。
   - 多仓库时每个仓库节点渲染自己的输入框/按钮/分组（见 1.4）。

**源码没有「工作区干净」的 fancy 空态卡片**。干净仓库的默认观感是：输入框（placeholder 正常）+ 禁用的 Commit 按钮 + Graph 有历史记录。KepCup 当前用虚线空态卡片属于自创设计，若要贴近 VS Code 应改写。

### 1.3 列表/树、排序、折叠、计数与状态

- **视图模式**：`scm.defaultViewMode` 默认 `'list'`（可选 `'tree'`），实际值按 workspace 持久化在 `scm.viewMode`。List 模式每行文件显示「文件名 + 相对目录（灰色 description）」；Tree 模式按目录建 ResourceTree（`scm.compactFolders` 默认 `true`，单子目录压缩），并 `hidePath = true` 不显示目录 description。
- **排序**：`scm.defaultViewSortKey` 默认 `'path'`（可选 `name` / `status`），仅 List 模式生效；排序来自 `SCMTreeSorter`：按文件名（`compareFileNames`）、按状态 tooltip 文本（即状态文案）、默认按完整路径（`comparePaths`）。Tree 模式始终按目录优先、名称排序。
- **折叠**：默认 `collapseByDefault`：仓库、资源分组、资源文件夹、structural diff 展开；文件节点默认折叠（`expandOnlyOnTwistieClick` 对文件行返回 true，即文件行点击是打开而不是展开，只有 twistie 能展开结构 diff）。分组可折叠，折叠状态可跨会话存 `scm.viewState2`（含滚动/展开/选择）。分组头点击切换折叠，同时 `SCMResourceGroupRenderer` 左侧由列表 twistie 承担箭头。
- **计数徽标**：
  - 资源分组头 `CountBadge.setCount(group.resources.length)`，位于分组行最右侧（样式：`min-width: 0; padding-inline: calc((var(--vscode-spacing-size160) - 1ch) / 2); font-variant-numeric: tabular-nums`，并用 `::before` 保证最小圆形，背景 `--vscode-badge-background`，文字 `--vscode-badge-foreground`（通过 monaco-count-badge 默认样式））。
  - Activity Bar 的 SCM 图标徽标由 `git.countBadge`（`all`/`tracked`/`off`，默认 `all`）与 `scm.countBadge`（`all`/`focused`/`off`）控制。Git 扩展计算 `sourceControl.count = mergeChanges + indexChanges + workingTreeChanges`（`separate` 时另加 untrackedChanges；`tracked` 时从 mixed workingTree 里扣除 untracked/ignored）。注意同一文件 staged + unstaged 会被算两次（按 Resource 数而非去重路径数）。KepCup 当前按 path 去重计数与 VS Code 不同，可视产品口径决定但需知晓差异。
  - 多仓库时仓库行右侧有仓库计数徽标，受 `scm.providerCountBadge`（默认 `hidden`）控制。
- **加载/刷新**：
  - Git 状态刷新：文件系统 watcher（仓库工作树 + `.git` 一级目录变化）+ `git.autorefresh`（默认 `true`）+ 终端 shell integration 对 git 命令完成后的主动 refresh + 操作后的 `updateModelState`；`git.refresh` 命令触发 `repository.refresh()`。
  - 长操作进度：`git.showProgress` 开启时用 `ProgressLocation.SourceControl` 在 SCM 视图上显示进度；成员函数 `ProgressManager` 防抖 300ms。
  - Graph 首次加载/刷新：`ProgressService.withProgress({ location: viewId })`，`_updateChildrenThrottler` + `_treeOperationSequencer` 串行化；显示 Outdated 徽标（见 §4）。
- **错误状态**：
  - Git 命令异常统一在 `CommandCenter.createCommand` 的 catch 中处理：弹出 **模态错误通知**（`window.showErrorMessage(..., { modal: true })`），提供 `Open Git Log`（打开 Output Channel）与 `Show Command Output`（当 stderr 存在时打开 `git-output:` 虚拟文档），部分错误码做友好文案（如冲突提示 `There are merge conflicts...` 为非模态 warning + `Show Changes` 按钮）。没有专门的「面板内联错误卡片」。
  - 输入框校验消息在输入框底部弹出校验浮层（`scm-editor-validation`），信息/警告/错误超时分别为 5s / 8s / 10s（通过 API 推送且触发 focus 时），见 §2.1。
  - Graph welcome 空态：`The selected source control provider does not have any source control history items.`（`scm.contribution.ts` 注册在 `HISTORY_VIEW_PANE_ID`，条件 `SCMHistoryItemCount == 0`）。
- **「更多操作」悬浮动作可见性**：`scm.alwaysShowActions` 默认 `false` → 行内操作按钮默认只在行 `:hover` 或 `.focused` 时显示（分组头同理）；为 `true` 时 `.show-actions` 强制始终显示。注意不是「仅 hover」：键盘焦点行同样显示。

### 1.4 多仓库行为（结论：KepCup 明确不需要）

- 单仓库且 `scm.alwaysShowRepositories=false`（默认）时，不渲染仓库标题行，所有内容直接挂在视图下。
- 多仓库（或开启 `scm.alwaysShowRepositories`）时，顶层是仓库行（`RepositoryRenderer`）：仓库图标（选中态为 `repo-selected` 变体）、名称、同名校验用的 description、右侧状态栏动作（分支、Sync/Publish）+ 计数徽标 + 标题菜单动作；每个仓库节点下各自有输入框、操作按钮、分组。
- 独立 `Repositories` 视图默认隐藏，可由 `View & Sort > Repositories` 或命令打开；支持单选/多选（`scm.repositories.selectionMode`）。
- Graph 视图在多 provider 且多选模式下提供 `Repository Picker`；但 1.106 发布说明已说明其向全局仓库选择器收拢。KepCup 一个 Bot 工作目录固定一个仓库，**不需要多仓库 UI**。

### 1.5 密度、字号、间距与主题 token 映射

关键尺寸（源码常量/CSS，单位 px）：

| 元素 | 尺寸/样式 |
|---|---|
| 列表行高（资源行、分组行、历史提交行） | **22**（`ListDelegate.getHeight` 除 input/actionButton 外一律 22；`.monaco-list-row { line-height: 22px }`；`.monaco-list-row .monaco-icon-label-container { height: 22px }`） |
| 行右侧留白 | `.scm-view .monaco-tl-contents > div { padding-right: 12px; overflow: hidden }` |
| 输入框 | 默认高度 26（`InputRenderer.DEFAULT_HEIGHT`），外层行高 = `contentHeight + 10`（默认 36）；`scm.inputMinLineCount=1`，`scm.inputMaxLineCount=10`（1..50）；字号 `scm.inputFontSize=13`，行高 `round(fontSize*1.5)`（13 → 20）；内边距上下 2；边框 1px `--vscode-input-border`，圆角 4px；背景 `--vscode-input-background`；聚焦 outline 1px `--vscode-focusBorder`（offset -1）；左侧缩进 11px；`lineDecorationsWidth: 6`；`wordWrap` 默认 `on`（可被 `[scminput]` 覆盖）；无滚动条（vertical hidden），高度在 min/max 行数间自适应，超出最大行数内部滚动 |
| 输入框工具栏 | 右上角浮于输入框内（`scm-editor-toolbar`），有动作时占 26px（单动作）或 39px（带下拉）；内容滚动时显示 inset 阴影；受 `scm.showInputActionButton` 控制 |
| Action button 行 | 高度 28 + 8 padding = 36（`ActionButtonRenderer.DEFAULT_HEIGHT`）；左侧缩进 11px；按钮容器 flex; `ButtonWithDropdown` 下拉箭头区 padding `0 4px`；文字按钮主色 `--vscode-button-background/foreground`，hover `--vscode-button-hoverBackground` |
| 分组头内 action | 图标按钮 padding 2px；分组头 name `flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap`；计数与操作栏共用行 |
| 文件状态字母徽标 | min-width 16px，height 16px，居中；字号 `--vscode-fontSize-label2`，字重 semibold，opacity .75（聚焦列表选中行继承前景色）；右侧外边距 3px；默认位置在文件名/目录之后最右列；若 `git.decorations.enabled=false` 改用 16px 宽的 SVG 状态图标（`.decoration-icon`，margin-left 5px） |
| Graph 行 | 高 22；泳道宽 **11**，行高 22；曲线半径 5；普通节点半径 4+1=5 描边 2；`HEAD` 双环；merge 双环；incoming/outgoing 外环+虚线内环；SVG 宽度 = `11 * (max(inputLanes, outputLanes, 1) + 1)` |
| Graph refs 徽标 | `border-radius: 10px; line-height: 18px`；icon padding 1px（git-branch 12px padding 3px）；description font-size 12px，max-width 100px，ellipsis；多 ref 合并时内嵌 count（font-size 12px）；当前提交行 `label-name` / `label-description` 字重 600 / semibold |
| 文件图标 | 16px（`.monaco-file-icon` / `monaco-icon-label` 伪元素 16px，高度 22 对齐） |

**颜色语义（默认 Dark+ / Light 值来自 Git 扩展 `package.json` `colors` 贡献）**：

| 语义 | VS Code token | Dark 默认 | Light 默认 |
|---|---|---|---|
| 修改（未暂存/工作区） | `gitDecoration.modifiedResourceForeground` | `#E2C08D` | `#895503` |
| 已暂存修改 | `gitDecoration.stageModifiedResourceForeground` | `#E2C08D` | `#895503` |
| 删除（未暂存） | `gitDecoration.deletedResourceForeground` | `#C74E39` | `#AD0707` |
| 已暂存删除 | `gitDecoration.stageDeletedResourceForeground` | `#C74E39` | `#AD0707` |
| 新增 | `gitDecoration.addedResourceForeground` | `#81B88B` | `#587C0C` |
| 重命名 / 未跟踪 | `gitDecoration.renamedResourceForeground` / `untrackedResourceForeground` | `#73C991` | `#007100` |
| 冲突 | `gitDecoration.conflictingResourceForeground` | `#E4676B` | `#AD0707` |
| 忽略 | `gitDecoration.ignoredResourceForeground` | `#8C8C8C` | `#8E8E90` |
| 子模块 | `gitDecoration.submoduleResourceForeground` | `#8DB9E2` | `#1258A7` |
| Graph 泳道 1..5 | `scmGraph.foreground1..5` | `#FFB000` `#DC267F` `#994F00` `#40B0A6` `#B66DFF`（两主题同值） |
| 本地/远程/基线 ref 色 | `scmGraph.historyItemRefColor` / `RemoteRefColor` / `BaseRefColor` | 默认 `chartsBlue` / `chartsPurple` / `#EA5C00` | 同 token 主题值 |
| 交互色 | 输入框、焦点、选中/hover、徽标 | `input.background`、`input.border`、`input.placeholderForeground`、`focusBorder`、`list.hoverBackground`、`list.activeSelectionBackground/Foreground`、`list.inactiveSelectionBackground`、`badge.background/foreground`、`button.background/foreground`、`descriptionForeground`、`panel/sideBar.background` | 随主题 |

**映射到 KepCup（通用语义色，不硬编码 Tailwind 色阶）**：

- 结构/背景/文字使用既有 token：`bg-background`（面板底）、`text-foreground`、`text-muted-foreground`（目录说明、作者、placeholder）、`bg-accent` / `hover:bg-accent/60`（行 hover、图标按钮 hover）、`bg-muted`（选中/分组计数底或使用 `bg-accent`）、`border-border`（分隔线）。提交输入框用 `border-input bg-background` 或 `bg-muted/30`，聚焦 `ring-1 ring-ring`；Commit 主按钮用 `bg-primary text-primary-foreground hover:bg-primary/90`（如主题支持可对应 VS Code button 蓝）。**当前 `BotGitTab.svelte` 的 `rounded-lg border bg-muted/30` 分支栏卡片、`rounded-full` 分组计数、文件行 `rounded-md` 悬浮底色属于 KepCup 卡片风格，不是 VS Code 列表风格**；VS Code 资源行是方的、无行间距（`space-y-0.5` 应去掉），hover 背景铺满整行，分组计数是紧凑徽标。
- 建议新增 DOM/语义变量（可在 `app.css` 或组件级 CSS 变量中定义，暗色/亮色通过 `.dark` 或现有主题机制切换），不要散落 `text-amber-600 dark:text-amber-400`：
  - `--git-status-modified`（可映射为现有 warning/amber 语义色）
  - `--git-status-added`、`--git-status-renamed`、`--git-status-untracked`（可映射为 success/green 语义色，同一色）
  - `--git-status-deleted`、`--git-status-conflict`（可映射为 destructive/red 语义色）
  - `--git-graph-1`..`--git-graph-5`（建议沿用 VS Code 5 色；亮色主题可略微调暗保证对比度）
  - `--git-ref-local`、`--git-ref-remote`、`--git-ref-base`
- 注意当前 `git-tab.ts` 里 `renamed/copied` 用 sky 蓝色，而 VS Code 默认 rename/untracked 都是绿色系；`conflicted` 用红色与 VS Code 冲突色一致；`modified` 琥珀色对应 `#E2C08D` 的暖黄观感一致但色值偏橙，可按上表统一。

---

## 2. Commit 区域（最关键）

### 2.1 Commit message 输入框

**实现载体**：不是普通 `<textarea>`，而是 Monaco `CodeEditorWidget` 的 simple widget（`SCMInputWidget`，语言 id 为 `scminput`，模型来自 provider 的 `inputBoxTextModel`）。因此具备 Monaco 的撤销/重做、多光标/多选区、选区剪贴板、拖拽文本、IME、链接检测、snippet、代码补全基础设施（其中 `wordBasedSuggestions` 被强制设为 `off`，`quickSuggestions: false`，却仍保留 SuggestController 以支持提及等扩展）。

**构造选项（`scmInput.ts`）**：

- `wrappingIndent: 'none'`、`wordWrap` 默认 `'on'`（可被 `[scminput]` 语言级覆盖）、`wrappingStrategy: 'advanced'`；
- `lineDecorationsWidth: 6`，`padding: { top: 2, bottom: 2 }`；
- `scrollbar: { alwaysConsumeMouseWheel: false, vertical: 'hidden' }`；
- `renderWhitespace: 'none'`，`formatOnType: true`，`quickSuggestions: false`；
- `dragAndDrop: true`、`dropIntoEditor: { enabled: true }`；
- 字号 `scm.inputFontSize`（默认 13），行高 `Math.round(fontSize * 1.5)`，字体 `scm.inputFontFamily`（默认 `'default'` → UI 字体，`'editor'` → 编辑器字体）；
- 自动增高：`getContentHeight()` = `clamp(编辑器内容高度, minLines*lineHeight + padding, maxLines*lineHeight + padding)`，`scm.inputMinLineCount=1`、`scm.inputMaxLineCount=10`（范围 1..50）；超过 max 行后编辑器内部滚动；列表行高随内容变化（`updateHeight(input, contentHeight + 10)`）；
- 工具栏（`scm-editor-toolbar`）：来自 `MenuId.SCMInputBox`。默认 Git provider 不贡献动作；当 Copilot Chat 满足条件时核心注册 `Generate Commit Message`（sparkle 图标）。有多个动作时显示下拉（`DropdownWithPrimaryActionViewItem`），记住上次选择；动作执行中主按钮变为 Cancel（`stop-circle`）；输入动作按钮受 `scm.showInputActionButton`（默认 true）控制；没有任何 provider 更改资源时禁用（`isEnabled` 要求 provider.groups 任一有 resources）；
- 输入框禁用：当 `repository.operations.isRunning(OperationKind.Commit)` 时 `input.enabled=false` → 编辑器 `readOnly: true`（`sourceControl.ts` 的 `updateInputBoxEnablement`，非 agent-managed 环境）。

**placeholder 精确规则**（`sourceControl.ts#updateInputBoxPlaceholder` + `scmInput.ts#getPlaceholderText` + `git.ts` 的 `headShortName`）：

1. Git 扩展设置 `inputBox.placeholder`：
   - 有 `headShortName`（分支名；detached 时为 `HEAD.commit.substr(0, 8)`，即 8 位短 SHA）时：
     `Message ({0} to commit on "{1}")`（l10n 可翻译，例如中文语言包会本地化）；
   - 无（未诞生分支且没有 commit 等）时：
     `Message ({0} to commit)`。
2. SCM 输入控件用 `format(input.placeholder, label)` 把 `{0}` 替换成 `scm.acceptInput` 的键位标签（`keybindingService.lookupKeybinding('scm.acceptInput').getLabel()`）；若用户改过键位显示改后的；无绑定时回退 `Cmd+Enter`（macOS）/`Ctrl+Enter`（其他）。
3. 最终示例（macOS 默认）：`Message (⌘Enter to commit on "v0.6.21")`；detached HEAD 示例：`Message (⌘Enter to commit on "7335cdc8")`；Windows/Linux：`Message (Ctrl+Enter to commit on "main")`。
4. merge / squash / rebase 时 placeholder 规则不变，但输入框内容可能被预填（见下）。
   - 输入框的 `commitTemplate` 由 `repository.getMergeMessage()` / `getSquashMessage()` / `getCommitTemplate()` 决定；当 `input.visible` 且（输入框为空或值等于上一个 template）时自动写入新的 template；提交成功后若提交消息非空，`inputBoxValue = await getInputTemplate()`（清空或恢复 template/merge 消息）；
   - rebase 进行中：`repository.rebaseCommit` setter 把 `inputBoxValue` 设为该提交的 message（rebase 结束清空）。
5. placeholder 同时用作输入框 aria-label 基础（screen reader 优化且 `accessibility.verbosity.sourceControl` 开启时附加 Accessibility Help 提示文案）。

**焦点与快捷键**：

- 全局命令 `scm.acceptInput`（`scm.contribution.ts`）：`when: scmRepository`，`primary: CtrlCmd + Enter` → 调 provider 的 `acceptInputCommand`，Git 提供的是 `git.commit`。焦点在输入框内（或 SCM 区域有 `scmRepository` 上下文）时 `⌘Enter` / `CtrlEnter` 提交。因为它是 workbench keybinding，不是 textarea 手写 keydown；普通 `Enter` 由编辑器插入换行。输入框的 Monaco 编辑器负责 IME 组字，IME 确认回车不会作为普通 keydown 误触提交（由 VS Code 键位分发/编辑器组合输入处理；这一点是采用 CodeEditorWidget 的直接收益）。
- 多光标：CodeEditorWidget 原生支持多光标/多选区编辑（`getSelections/setSelections` 也被列表虚拟化复用保存），但 `⌘Enter` 是单一命令，与光标数量无关；实际提交取整个输入框文本。
- `Escape` 两级：
  1. `scm.clearValidation`（当有校验消息）：清除校验消息并消费 Esc；
  2. `scm.clearInput`（当无校验消息、补全覆盖层/inline suggestion 不可见、无选区时）：把输入框值清空（`input.setValue('', true)`）。有选区时 Esc 先按编辑器自身行为清除选区等。
- **历史消息浏览**（`scm.contribution.ts` + `scmInput.ts` 的 `scmInputIsInFirstPosition` / `scmInputIsInLastPosition` 上下文键）：
  - 光标位于第一行第一列时按 `↑` → `scm.viewPreviousCommit`；
  - 光标位于最后一行最后一列时按 `↓` → `scm.viewNextCommit`；
  - `Alt+↑` / `Alt+↓` 强制上一条/下一条（`forceViewPreviousCommit/NextCommit`）；
  - 补全弹窗可见时不触发；切换后光标放到消息开头（上一条）或结尾（下一条）并 reveal；
  - 官方文档也提示在输入框内用 `history.showPrevious` / `history.showNext` 循环历史提交消息。
- 列表每次刷新 `updateChildren` 时会记住当前聚焦的输入控件并在重建后调用 `focus()` 还原焦点（`scmViewPane.ts`），所以状态刷新不丢焦点；输入框 `synthetic-focus` class 负责聚焦外框。

**校验（Validation）**：

- Git 扩展当前 `validateInput` 只返回两类：
  1. 仓库巨大（status 命中了 `git.statusLimit` 上限 10000）：Warning `Too many changes were detected. Only the first {0} changes will be shown below.`；
  2. rebase 中途修改提交消息：Warning `It's not possible to change the commit message in the middle of a rebase. Please complete the rebase operation and use interactive rebase instead.`。
- 变更输入/光标移动触发（200ms throttle）校验；通过 API `onDidChangeValidationMessage` 推送的校验会 focus 输入框并带超时自动消失（info 5s / warning 8s / error 10s）；浮层显示在输入框正下方，带关闭按钮，宽度跟随输入框；错误/警告/信息分别使用 `inputValidation.*Background/Border/Foreground` token 和输入框 outline 颜色。
- 另外扩展声明了 `git.inputValidation`（默认 false）、`git.inputValidationLength`（72）、`git.inputValidationSubjectLength`（50）设置；**在 `extensions/git/src` 中没有找到使用点**（只在清单 schema 中出现，属于遗留/未启用声明），KepCup 不必为它做兼容。
- 校验严重级别枚举：Error=0、Warning=1、Information=2。

### 2.2 蓝色 Commit 按钮与下拉菜单

**来源与渲染**：`extensions/git/src/actionButton.ts` 计算 `SourceControl.actionButton`（`{ command, secondaryCommands?, enabled }`）；主线程 `ActionButtonRenderer` 渲染在输入框正下方：

- 若 `secondaryCommands` 非空 → `ButtonWithDropdown`（主按钮 + 右侧下拉箭头，`addPrimaryActionToDropdown: false`），使用 workbench `defaultButtonStyles`（主色按钮）；否则普通 `Button`；
- 点击统一 `commandService.executeCommand(command.id, ...arguments)`，异常由 `NotificationService.error` 弹出；
- 行占 36px（DEFAULT_HEIGHT 28 + 8），按钮行容器 `padding-left: 11px`，`force-no-hover`/`cursor-default` 去掉列表行 hover 背景。

**按钮状态机（`ActionButton.button`）**：

1. 没有 `HEAD`（如未诞生分支、初始空仓库）→ 返回 `undefined` → 不渲染按钮。
2. 否则按优先级：
   - 有可提交更改 → `getCommitActionButton()`（**enabled** 由下面规则定）；
   - 否则若分支无 upstream 且可 Publish → `Publish Branch` 按钮（`$(cloud-upload)`，受 `git.showActionButton.publish` 默认 true 控制；同步中变 `sync~spin`）；
   - 否则若 ahead>0 或 behind>0 → `Sync Changes` 按钮（`$(sync)` + behind/ahead 计数，`$(arrow-down)`/`$(arrow-up)`，受 `git.showActionButton.sync` 控制；`shortTitle` 用于窄宽度省略文本）；
   - 否则 → 回退到 **disabled 的 Commit 按钮**。

**Commit 按钮 enabled 条件（精确）**：

```
enabled = (repositoryHasChangesToCommit()
          || (isRebaseInProgress && !repositoryHasUnresolvedConflicts)
          || (isMergeInProgress && !repositoryHasUnresolvedConflicts))
          && !isCommitInProgress
```

- `repositoryHasChangesToCommit()`（`actionButton.ts`）：
  - 默认 `git.enableSmartCommit=false`，`git.suggestSmartCommit=true`（默认 true！），`git.smartCommitChanges='all'`：
    - `(enableSmartCommit && smartCommitChanges==='all') || (!enableSmartCommit && suggestSmartCommit)` → `indexChanges + workingTreeChanges`（只要有任何暂存或工作区改动，按钮就 enabled）；
    - `enableSmartCommit && smartCommitChanges==='tracked'` → `indexChanges + workingTreeChanges（排除 UNTRACKED）`。
  - 若用户关闭 `suggestSmartCommit` 且未开 `enableSmartCommit` → 仅 `indexChanges` 非空才 enabled（只有未暂存改动时按钮禁用）。
- 冲突存在时：`repositoryHasUnresolvedConflicts = mergeChanges.length > 0`，普通 commit 分支因 `repositoryHasChangesToCommit()` 仍可能为 true？注意 `mergeChanges` 的冲突文件在 `mergeGroup`，不在 `indexChanges/workingTreeChanges` 中；所以只要没有暂存/工作区变更、只有未解决冲突，`repositoryHasChangesToCommit()` 为 false，按钮禁用（除非 merge/rebase 进行中但仍有冲突 → 后面条件也要求 `!unresolvedConflicts` → 仍禁用）。有冲突时按提交会走到 `smartCommit` 并因 mergeInProgress/冲突给出提示或 git 报错。
- `isCommitInProgress` 包含 Commit、PostCommitCommand、RebaseContinue 操作；提交中按钮禁用、tooltip 变为 `Committing Changes...` / `Continuing Rebase...` / `Continuing Merge...` 等。
- `git.showActionButton` 默认 `{ commit: true, publish: true, sync: true }`；`showActionButton.commit=false` 时无 Commit 按钮（`getCommitActionButton` 返回 undefined）。

**主命令与文案（按状态）**：

| 状态 | 命令 | 标题 | tooltip |
|---|---|---|---|
| 普通分支 | `git.commit`（arguments `[sourceControl, null]`） | `$(check) Commit`（分支保护时 icon 换 `$(lock)` / `$(git-branch)`） | `Commit Changes on "<branch>"`（分支保护：`Commit Changes to New Branch`；提交中 `Committing Changes...`） |
| Tag / detached（无分支名） | `git.commit` | `$(check) Commit` | `Commit Changes` |
| Rebase 进行中 | `git.commit` | `$(check) Continue` | `Continue Rebase` / `Continuing Rebase...` |
| Merge 进行中 | `git.commit` | `$(check) Continue` | `Continue Merge` / `Continuing Merge...` |
| 无 upstream 的本地分支（无更改或不足以 commit 时） | `git.publish` | `$(cloud-upload) Publish Branch` | `Publish Branch "<name>"` |
| 有 upstream 且 ahead/behind | `git.sync` | `$(sync) Sync Changes ↓n ↑m` | `Synchronize Changes`（仓库 syncTooltip） |
| 有 upstream 无前后差异且有改动/无改动 | 同上 Commit / commit disabled | | |

**下拉箭头菜单项（`CommitCommandsCenter.getSecondaryCommands()`）**：

1. 第一组（`getCommitCommands()`）：
   - `Commit`（`git.commit`）
   - `Commit (Amend)`（`git.commitAmend`）
2. 第二组（`GitPostCommitCommandsProvider`，在 `main.ts` 注册）：
   - `Commit & Push`（`git.push`）
   - `Commit & Sync`（`git.sync`）
3. 渲染时组间插入 `Separator`，且 `addPrimaryActionToDropdown: false`（下拉里不重复主按钮）。
4. 分支保护策略为 `alwaysCommitToNewBranch` 时标题变为 `Commit Changes to New Branch` / `Commit to New Branch & Push Changes` / `Commit to New Branch & Synchronize Changes` 等并带 lock/branch 图标；`postCommitCommand` 记忆/设置会影响主按钮成为 `Commit & Push` / `Commit & Sync`（`rememberPostCommitCommand` 默认 false，`postCommitCommand` 默认 `'none'`）。
5. Rebase/Merge 进行中或 Tag/detached 时 `secondaryCommands` 为空 → 只渲染普通按钮，不显示下拉箭头。

**Changes 视图 `…` 菜单里的额外提交入口**（`git.commit` 子菜单，比下拉更全）：

- 组 `1_commit`：Commit、Commit Staged、Commit All、Undo Last Commit、Abort Rebase（`when: gitRebaseInProgress`）
- 组 `2_commit_noverify`（仅当 `git.allowNoVerifyCommit=true`）：Commit (No Verify)、Commit Staged (No Verify)、Commit All (No Verify)
- 组 `3_amend`：Commit (Amend)、Commit Staged (Amend)、Commit All (Amend)
- 组 `4_amend_noverify`（需 allowNoVerifyCommit）：对应 No Verify 组合
- 组 `5_signoff`：Commit (Signed Off)、Commit Staged (Signed Off)、Commit All (Signed Off)
- 组 `6_signoff_noverify`（需 allowNoVerifyCommit）：对应组合
- 另有 `Changes` 子菜单：Stage All Changes、Unstage All Changes、Discard All Changes。

> 语义：`Commit`（默认）= 按 smart commit 设置决定是否自动暂存（默认关闭 enableSmartCommit，但保留 suggestSmartCommit 提示）；`Commit Staged` = 强制 `all:false` 仅提交暂存区；`Commit All` = `all:true` 先 `git add` 全部（`smartCommitChanges='tracked'` 或 `untrackedChanges!='mixed'` 时会降级为 `all:'tracked'`）。不要混淆按钮默认行为与 `Commit All`。

### 2.3 提交执行管线、提示与失败处理

`CommandCenter.commitWithAnyInput → smartCommit` 的完整流程（`commands.ts` 2408-2653）：

1. **未保存文件提示**（`git.promptToSaveFilesBeforeCommit` 默认 `'always'`；可选 `staged`/`never`）：若仓库内有 dirty 的文本编辑器，弹模态 warning：
   - 单个：`The following file has unsaved changes which won't be included in the commit if you proceed: <file>.\n\nWould you like to save it before committing?`
   - 多个：`There are {0} unsaved files.\n\nWould you like to save them before committing?`
   - 按钮：`Save All & Commit Changes` / `Commit Changes`（取消则不提交）。保存后若文件属于 index 组会重新 `git add`。
2. **无暂存区但有未暂存改动**（仅当未开 `enableSmartCommit`、无 `opts.all`、非 amend、非 merge/rebase 可继续状态）：
   - `suggestSmartCommit=false` → **静默返回，什么都不发生**；
   - `suggestSmartCommit=true`（默认）→ 模态 warning：
     `There are no staged changes to commit.\n\nWould you like to stage all your changes and commit them directly?`
     按钮 **Yes / Always / Never**；Always 写设置 `git.enableSmartCommit=true`；Never 写 `suggestSmartCommit=false` 并返回；Yes 本次启用 smart commit。选择 Yes/Always 后 `opts.all = noStagedChanges && !mergeReadyToCommit`。
3. **签名/签署/编辑器设置**：
   - `git.enableCommitSigning` → `-S`（未开时传 `undefined`，让 git 走仓库/全局配置）；
   - `git.alwaysSignOff` → `--signoff`；
   - `git.useEditorAsCommitInput`（**当前默认 `true`**）→ `opts.useEditor = true`，`verboseCommit` 时加 `--verbose`。
4. **无任何更改时**（无暂存无未暂存 / 或 `opts.all` 为 false 且无暂存 / smartCommitChanges tracked 且只剩 untracked；且非 amend、非 empty、非 merge/rebase）：
   - 弹 info：`There are no changes to commit.`，按钮 `Create Empty Commit`；选择它才设 `opts.empty=true`，否则返回。
5. **No Verify**（仅 `opts.noVerify`）：受 `git.allowNoVerifyCommit`（默认 false）和 `git.confirmNoVerifyCommit`（默认 true）保护，未允许直接 error；确认则弹 warning 可选择 `OK` / `OK, Don't Ask Again`。
6. **读取提交消息**：
   - 输入框有内容 → `message = inputBoxValue`；
   - 输入框为空：
     - `useEditorAsCommitInput=true`（默认）→ 不弹输入框，走 `git commit` 打开编辑器的路径（VS Code Git 扩展把 `GIT_EDITOR` 指向自己的 `COMMIT_EDITMSG` 编辑器；官方文档：点击 Commit 会打开名为 `COMMIT_EDITMSG` 的编辑器 tab，顶部有 Commit / Cancel 动作，关闭 tab 或点 Commit 完成提交）；
     - `useEditorAsCommitInput=false` → amend 时返回 undefined（`git commit --amend --no-edit`）；非 amend 弹 `window.showInputBox`，placeholder `Message (commit on "<branch>")` 或 `Commit message`，prompt `Please provide a commit message`，`ignoreFocusOut: true`；取消/空消息则返回不提交。
   - 若最终 `!message && !opts.amend && !opts.useEditor` → 静默返回。
7. **opts.all 降级**：`smartCommitChanges==='tracked'` 或 `git.untrackedChanges!=='mixed'` 时 `opts.all` 从 `true` 变 `'tracked'`（仅 tracked update）。
8. **诊断提交钩子**（`git.diagnosticsCommitHook.enabled` 默认 false）：检查编辑器诊断，若有未解决问题弹模态 warning：`The following file has unresolved diagnostics: '<file>'.` / `There are N files that have unresolved diagnostics.`，按钮 `Commit Anyway` / `View Problems`。
9. **分支保护**（`git.branchProtectionPrompt` 默认 `alwaysPrompt`）：若当前分支受保护且策略为 prompt 或 commit-to-new-branch，弹模态 warning `You are trying to commit to a protected branch. How would you like to proceed?` 按钮 `Commit to a New Branch` / `Commit Anyway`（alwaysCommitToNewBranch 时无提示直接让用户输入新分支名并切分支）。
10. **实际 git 调用**（`repository.commit` → `git.ts#commit`）：
    - 参数：`git commit --quiet`；有 message → `--allow-empty-message --file -` 并通过 stdin 传入消息；`--verbose`（useEditor + verboseCommit）；`opts.all` → `--all`；`--amend`；无 message 且非 editor 时 amend 用 `--no-edit`，否则 stdin 空串 `--file -`；`--signoff`；`-S` / `--no-gpg-sign`；`--allow-empty`；`--no-verify`；默认前置 `-c user.useConfigOnly=true`（可由 `git.requireGitUserConfig` 关）。
    - 若 `opts.all`，先 `git add`（`--all` 或 `-u/--update` for tracked）。
    - 提交前会按 `git.addAICoAuthor`（默认 off）尝试追加 `Co-authored-by: Copilot` trailer（KepCup 不做）。
    - **钩子失败 / 无 user.name/user.email / 空消息 / 未合并文件**：`handleCommitError` 分类成 `GitErrorCodes.UnmergedChanges` / `EmptyCommitMessage` / `NoUserNameConfigured` / `NoUserEmailConfigured` 等；然后外层统一命令错误处理 → **模态错误通知**（默认带 `Open Git Log` 与 `Show Command Output` 按钮；stderr 输出到可打开的 `git-output:` 文档），commit 前会 `updateModelState()` 重新读状态，输入框内容保留（因为清理只在成功后执行）。
11. **提交成功后的清理**（`commitOperationCleanup`）：
    - 若提交消息非空：`inputBoxValue = await getInputTemplate()` → **输入框清空（或恢复 commit template / merge 消息）**；消息为空（amend 等）则不动输入内容；
    - 关闭涉及文件的 diff 编辑器；
    - 接收工作区 working set（chats）；
    - **焦点保持**：列表刷新 `updateChildren` 会重新聚焦 commit 输入框；提交后状态刷新，新提交进入 Graph，资源从 Staged/Changes 消失。
12. **post-commit 命令**：`CommitCommandsCenter.executePostCommitCommand(opts.postCommitCommand)`：
    - 从 Action button 的主命令发起时带 `postCommitCommand`（`null` = 无、`'push'`、`'sync'` 等）；从命令面板/快捷键发起时（undefined）会按 memento/设置默认主命令执行，`rememberPostCommitCommand=false` 时执行后清空记忆；`git.postCommitCommand` 默认 `none`。

**重点 UX 结论**：

- 输入框空且 `useEditorAsCommitInput=true` 时点击 Commit 不会在面板内报错，而是开 `COMMIT_EDITMSG` 编辑器（这也是「提交框为空也能点」的观感来源）。
- 没有任何改动时按钮是 disabled；有未暂存但无暂存且 `suggestSmartCommit=true` 时按钮 enabled，点击后弹「是否全部暂存并提交」。
- 提交失败不会清空输入框；错误走模态通知而非输入框内联红字（输入框内联校验只用于校验 API 消息）。
- 提交进行中输入框只读、按钮禁用且 tooltip 显示进行中文案。

### 2.4 其它入口与非目标

- **Generate Commit Message（Copilot）**：输入框右上角工具栏的 sparkle 按钮（核心在 `SCMInputBox` 菜单注册，触发 Chat setup 后调用 `product.defaultChatAgent.generateCommitMessageCommand`）；有 Copilot 时才出现，执行中变 Cancel。**KepCup 明确不做**。
- AI Co-author trailer、Code Review 按钮、merge editor、commit editor tab 均属 Copilot/完整编辑器能力 → 不做。
- 相关设置对交互的影响汇总：
  - `git.showCommitInput`（默认 true）：隐藏输入框（输入框整行从树中移除）。
  - `scm.showInputActionButton`（默认 true）：输入框工具栏开关。
  - `scm.showActionButton`（默认 true）：Commit/Publish/Sync 按钮行是否渲染。
  - `git.showActionButton`（默认 `{commit:true,publish:true,sync:true}`）：分别控制三类按钮。
  - `git.enableSmartCommit`（默认 false）、`git.suggestSmartCommit`（默认 true）、`git.smartCommitChanges`（默认 all）。
  - `git.showInlineOpenFileAction`（默认 true）：文件行内是否显示 Open File/Open Changes 快捷图标。
  - `git.openDiffOnClick`（默认 true）：点击文件行开 diff（false 则开文件）。
  - `git.useEditorAsCommitInput`（默认 true）、`git.verboseCommit`。
  - `git.postCommitCommand`（none/push/sync）、`git.rememberPostCommitCommand`（默认 false）。
  - `git.useCommitInputAsStashMessage`（默认 false）：stash 时是否把提交输入框文本当 stash message（KepCup 无 stash → 不做）。
  - `git.alwaysShowStagedChangesResourceGroup`（默认 false）。
  - `git.untrackedChanges`（mixed/separate/hidden，默认 mixed）。
  - `git.allowNoVerifyCommit`（默认 false）、`git.confirmNoVerifyCommit`（默认 true）、`git.alwaysSignOff`（默认 false）、`git.enableCommitSigning`（默认 false）。
  - `git.confirmEmptyCommits`（默认 true）：只抑制 `Git: Commit Empty` 命令的确认，不控制普通 Commit 走到空提交的分支。
  - `git.branchProtectionPrompt`（默认 alwaysPrompt）、`git.diagnosticsCommitHook.enabled`（默认 false）。
  - `git.promptToSaveFilesBeforeCommit`（默认 always）。
  - 按钮行的 `scm.showActionButton` 与 `git.showActionButton` 是两套：前者是 SCM 核心通用开关，后者是 Git 扩展细粒度开关。

---

## 3. Changes / Staged / Merge / Untracked 文件列表

### 3.1 分组来源与规则（`repository.ts#getStatus` / `sourceControl.ts`）

- 来源命令：Git 扩展通过 `git status` 的 `--porcelain` 状态解析（`raw.x + raw.y`），映射到四组：
  - 合并冲突（x+y 为 `DD/AU/UD/UA/DU/AA/UU`）→ `mergeGroup`（**Merge Changes**）
  - 暂存区 `x`：`M/A/D/R/C/T` → `indexGroup`（**Staged Changes**）
  - 工作区 `y`：`M/D/A/R/T` → `workingTreeGroup`（**Changes**，`A` = intent-to-add，`R` = intent-to-rename）
  - 未跟踪 `??` 与忽略 `!!`：
    - `git.untrackedChanges=mixed`（默认）→ 放入 `workingTreeGroup`（**Changes**）；
    - `separate` → 放入 `untrackedGroup`（**Untracked Changes**）；
    - `hidden` → 不显示。
- **同一文件同时出现在 Staged Changes 与 Changes**：当 `raw.x` 与 `raw.y` 都有状态时，分别往 `indexGroup` 和 `workingTreeGroup` 各 push 一个 Resource（`repository.ts:3198-3213`）。这与文档一致：Staged Changes 看 HEAD↔index，Changes 看 index↔工作区。
- **状态字母与语义色**（`Resource.getStatusLetter` / `getStatusColor` / `getStatusText`）：

| Git 状态 | 字母 | 颜色 token | 备注 |
|---|---|---|---|
| INDEX_MODIFIED / MODIFIED | `M` | modified / stageModified | |
| INDEX_ADDED / INTENT_TO_ADD | `A` | added | |
| INDEX_DELETED / DELETED | `D` | deleted / stageDeleted | `strikeThrough=true`（删除线） |
| INDEX_RENAMED / INTENT_TO_RENAME | `R` | renamed | |
| TYPE_CHANGED | `T` | modified（index 工作的 TYPE_CHANGED 用 modified 色） | KepCup 当前把 `T` 归并成 `M`，可补齐 `T` |
| UNTRACKED | `U` | untracked | |
| IGNORED | `I` | ignored | |
| INDEX_COPIED | `C` | renamed | |
| 所有冲突（UU 等） | `!` | conflicting | 源码注释：用 `!` 而不是 ⚠ 是因为后者在 Windows 上显示很差 |

- 状态图标 vs 状态字母（重要）：
  - `git.decorations.enabled` 默认 `true` → `useIcons = !decorations.enabled = false`：资源不提供 `iconPath`，`ResourceRenderer.renderIcon` 走 `fileDecorations: { colors: false, badges: true, alignBadgeLastCharacter: true }`，徽标字母来自 GitDecorationProvider 的 `FileDecoration(letter, tooltip, color)`，即行尾**字母徽标**（颜色由 `gitDecoration.*` 决定），同时文件图标来自文件图标主题。
  - `git.decorations.enabled=false` → `useIcons=true`：资源带 `iconPath`（light/dark 两套 SVG `status-modified/added/deleted/renamed/copied/untracked/ignored/conflict/type-changed`），渲染到 `.decoration-icon`，此时不再显示字母徽标。
  - 没有 `scm.decorations` 设置；SCM 相关的是 `scm.alwaysShowActions`、`scm.countBadge`、`scm.providerCountBadge`。`git.decorations.enabled` 的官方描述虽聚焦 Explorer/Open Editors，但同一套 decorations 也驱动 SCM 列表里的字母徽标/图标切换（上面源码路径可证）。
- 重命名/复制：Resource 持有 `renameResourceUri`；`resourceUri` 在 rename/copy 时指回旧路径（用于 toolkit diff 左侧），行标签用 `sourceUri` 显示新路径。KepCup 当前 `originalPath` 已能支持重命名 diff，但行标签/tooltip 可进一步对齐。

### 3.2 分组头操作按钮（精确）

`scm/resourceGroup/context` 菜单按 `scmResourceGroup` 条件贡献（`extensions/git/package.json`）；inline 动作显示在分组行右侧，hover/focus 显示（或 `scm.alwaysShowActions` 常显）：

| 分组 | 行内（`inline`）动作（按 group/order 排序） | 右键/分组上下文菜单非 inline 项 |
|---|---|---|
| Merge Changes (`merge`) | `inline@2` Stage All Merge Changes (`$(add)`) | `1_modification`: Stage All Merge Changes |
| Staged Changes (`index`) | `inline@1` Open Staged Changes (`$(diff-multiple)`)；`inline@2` Unstage All Changes (`$(remove)`) | `1_modification`: Unstage All Changes |
| Changes (`workingTree`) | `git.untrackedChanges == mixed`：`inline@1` Open Changes (`$(diff-multiple)`)；`inline@2` Discard All Changes (`$(discard)`)、Stage All Changes (`$(add)`)。<br>`git.untrackedChanges != mixed`：`inline@1` Open Changes；`inline@2` Discard All Tracked Changes、Stage All Tracked Changes | mixed: Stage All Changes、Discard All Changes；非 mixed: Stage All Tracked Changes、Discard All Tracked Changes |
| Untracked Changes (`untracked`) | `inline@1` Open Untracked Changes (`$(diff-multiple)`)；`inline@2` Discard All Untracked Changes (`$(discard)`)、Stage All Untracked Changes (`$(add)`) | `1_modification`: Stage All Untracked Changes、Discard All Untracked Changes |

- 「Open Changes / Open Staged Changes / Open Untracked Changes」执行 `_workbench.openScmMultiDiffEditor` 打开该组全部文件的多文件 diff 编辑器（标题 `Git: Changes` 等）；空组时弹 info 提示（`The repository does not have any staged changes.` 等）。
- Tree 模式分组右键还有 `Collapse All`（`workbench.scm.action.collapseAll`，group `9_collapse`）。
- 分组头行内按钮顺序通过 `getActionBarActions(..., 'inline')` 得到，`ResourceGroupRenderer` 使用独立 `WorkbenchToolBar`；分组头 `count` 在工具栏右侧。

### 3.3 文件行视觉与信息

- 行结构（`ResourceRenderer`）：
  - `label` 的 icon：来自文件图标主题（`ResourceLabels.setFile`，`FileKind.FILE`）；`fileDecorations: { colors: false, badges: !icon }`。在无图标主题/关闭装饰时显示状态图标或字母。
  - 文本：文件名（`label-name`，正常前景色）+ 目录（`label-description`：dirname 的相对 URI 标签；`opacity: .7`、`font-size: .9em`、`margin-left: .5em`、`white-space: pre`）。`IconLabel` 容器 `overflow: hidden; text-overflow: ellipsis`，**尾部省略**（不是中间省略），目录在文件名之后；相对根目录（dirname 为 `.`）时不显示 description。Tree 模式 `hidePath=true`，不显示目录文本，由目录节点表达层级。
  - 删除的文件 `strike-through`（删除线）；`faded` 恒 false（TODO 未启用）。
  - 行尾：状态字母徽标（或 decoration icon）；徽标 `alignBadgeLastCharacter: true` 让字母对齐到末列并右移 3px；`title`/tooltip = 完整路径 + ` • ` + 状态文案（如 "Index Modified" / "Modified"）；行元素 `data-tooltip` 也设为 decorations.tooltip（状态文案）。
  - 没有行内变更行数（+N/-N）徽标；行数统计只在 Graph hover 卡片 / diff 编辑器中出现。
  - 行高 22px，文件图标 16px，无行圆角、无行间距；hover 背景为 list hover 色，选中为 list active/inactive selection 色，焦点环由列表/编辑器主题处理。
- 排序：见 §1.3（默认按路径；可按名称或状态文案）。
- 当前 KepCup 差异：使用通用 `File` 图标、状态字母在末尾（位置一致）但目录用 `ml-1` 拼接在文件名后、行有圆角/间距、颜色硬编码、无 hover 动作/右键菜单、无文件类型图标映射。

### 3.4 hover 行内操作与右键上下文菜单

**行内操作**（`scm/resourceState/context` 的 `inline` 组；hover 或键盘 focused 时显示）：

| 分组 | `inline@1`（仅当 `git.showInlineOpenFileAction=true`，默认 true） | `inline@2` |
|---|---|---|
| Merge Changes | 若 `git.openDiffOnClick=true` → `git.openFile2`（Open File，`$(go-to-file)`）；否则 `git.openChange`（Open Changes，`$(compare-changes)`） | `git.stage`（`$(add)`） |
| Staged Changes | 同上（openFile2 / openChange） | `git.unstage`（`$(remove)`） |
| Changes (`workingTree`) | 同上 | `git.clean`（Discard Changes，`$(discard)`）、`git.stage`（`$(add)`） |
| Untracked Changes | 同上 | `git.clean`（`$(discard)`，`!gitFreshRepository` 时）、`git.stage`（`$(add)`） |
| 文件夹（Tree 模式） | 无 | 对应组的 stage/unstage/clean（以及 ignore） |

- 注意逻辑：`git.showInlineOpenFileAction=true` 时行内只显示一个打开类按钮，按钮语义取**与点击行相反/互补**的动作：默认 `openDiffOnClick=true`（点击行开 diff）→ 行内按钮是 Open File；若 `openDiffOnClick=false`（点击行开文件）→ 行内按钮是 Open Changes。这个细节很值得在 KepCup 复刻（或简化：点击行开 diff + 行内只给 Stage/Discard/Open File）。
- Discard/Stage 图标顺序按菜单声明/分组，`clean` 与 `stage` 同属 `inline@2`；源码菜单列表里 clean 在 stage 前。
- 右键菜单（Git 扩展贡献的 `scm/resourceState/context` 完整分组；菜单按 group 升序、组内 order）：

  - `navigation`（顶部「打开」组）：
    - Merge：`git.openFile`（Open File）
    - Staged：`git.openChange`（Open Changes）、`git.openFile`（Open File）、`git.openHEADFile`（Open File (HEAD)）
    - Changes / Untracked：`git.openChange`、`git.openHEADFile`、`git.openFile`
  - `1_modification`：
    - Merge：`git.stage`（Stage Changes）；inline 也有 `inline@2` stage
    - Staged：`git.unstage`（Unstage Changes）
    - Changes：`git.stage`（Stage Changes）、`git.clean`（Discard Changes）、`git.ignore`（Add to .gitignore，`1_modification@3`）
    - Untracked：`git.stage`、`git.clean`（`!gitFreshRepository`）、`git.ignore`
  - `2_view`：Reveal in OS（按平台 `git.revealFileInOS.linux/mac/windows`，本地且非远程）、`git.revealInExplorer`（Reveal in Explorer）
  - `worktree_diff`：`git.compareWithWorkspace`（仅 `scmResourceState == worktree` 且处于 index/workingTree 组时）
  - 核心/其他扩展还向同一菜单贡献条目（例如核心 `menus.ts` 追加 `Share` 子菜单 group `45_share`；Timeline/Explorer 等扩展也可能追加未在本次源码范围内逐条枚举的项）。
  - 图标：openChange `$(compare-changes)`、openFile/openFile2 `$(go-to-file)`、stage/stageAll `$(add)`、unstage/unstageAll `$(remove)`、clean/cleanAll `$(discard)`、delete `$(trash)`。
- 多选时右键：`RepositoryPaneActionRunner` 会取「当前选中且与上下文同为资源或同为资源组」的列表作为参数批量执行 `git.stage` / `git.unstage` / `git.clean` 等（`RepositoryPaneActionRunner.runAction`）。

### 3.5 点击行为、多选与键盘导航

- **点击行本身**（`scmViewPane.ts#open` → `element.command` 由 `ResourceCommandResolver.resolveDefaultCommand` 决定）：
  - `git.openDiffOnClick` 默认 `true` → 执行 `resolveChangeCommand`：
    - Changes（工作区修改）：`git diff` 比较 **index（staged 版本）↔ 工作区文件**；文件名标题类似 `file.ts (Working Tree)`？（`getTitle`：INDEX_* `(Index)`，工作区修改按具体状态；核心是 `vscode.diff(leftUri, rightUri, title)`，left 为 `git:` URI 的 `~`/HEAD 等版本，right 为工作区文件或 git URI）
    - Staged Changes：比较 **HEAD ↔ index**
    - Untracked：无 leftUri → `vscode.open` 打开工作区文件（无 diff）
    - 冲突 both-modified 且开启 mergeEditor → `git.openMergeEditor`
  - `git.openDiffOnClick=false` → 执行 `resolveFileCommand`（`vscode.open` 打开文件）。
  - **单击**即触发打开（列表 `onDidOpen`，不是双击）；文件行 `expandOnlyOnTwistieClick` 保证点击行不折叠结构 diff。
  - **鼠标中键（button 1）点击行**：打开该资源组的多文件 diff 编辑器（`OpenScmGroupAction.openMultiFileDiffEditor`，定位到点击文件，`preserveFocus: true`）——冷门但源码明确存在。
  - 点击行还会把当前仓库设为 active（`scmViewService.focus(repository)`），并触发 `scm.autoReveal`（默认 true）在编辑器切换时自动定位/展开资源。
- **多选**：SCM changes tree 默认支持多选（未禁用 `multipleSelectionSupport`）；支持 Cmd/Ctrl+Click 切换选择、Shift+Click 区间选择；多选后行内动作/右键动作批量作用于选中资源（仅同类型资源）。History Graph tree 显式 `multipleSelectionSupport: false`（Graph 不支持多选）。
- **键盘导航**（`SCMAccessibilityHelp` + Workbench tree/list 标准行为）：
  - `↑/↓` 在仓库、分组、资源间移动；
  - `Space` 展开/折叠当前分组（或资源分组）；`←/→` 折叠/展开树节点（Tree 模式）；
  - `Enter` 打开当前聚焦项（资源 → 默认命令，即 diff/文件；分组/仓库只聚焦）；
  - 输入框内 `⌘/Ctrl+Enter` 提交（见 §2.1）；`Esc` 清除校验/清空输入；
  - 输入框与列表间焦点切换命令：`workbench.scm.action.focusPreviousInput` / `focusNextInput`（多仓库时在输入框之间旋转；单仓库已聚焦时 no-op，未注册默认键位）；`focusPreviousResourceGroup` / `focusNextResourceGroup`；`workbench.scm.action.focusPreviousInput` 等也在 Command Palette 可用；
  - 列表 type-ahead 导航（`SCMTreeKeyboardNavigationLabelProvider`）：List 模式同时匹配 `[文件名, 相对全路径]`（文件名优先），Tree 模式只匹配文件名，组匹配分组 label，仓库/input/actionButton/notice 不参与 type-ahead。
- 拖拽：SCM tree 支持 DnD（把文件从 Changes 拖到 Staged Changes 等由列表/上层处理，源码 `SCMTreeDragAndDrop` 提供 URI 数据；文档也提到拖拽文件到 Staged Changes 分组可暂存）。KepCup 可暂不做。

### 3.6 放弃更改（Discard）的安全确认与文案（`commands.ts`）

- `git.clean` 只接受 `workingTree` / `untracked` 组的 Resource（staged 组资源被过滤掉，不能从列表直接 discard 已暂存内容）。
- **已跟踪修改**（`_cleanTrackedChanges`）：
  - 单个：`Are you sure you want to discard changes in '<basename>'?`，按钮 `Discard File`
  - 多个：`Are you sure you want to discard ALL changes in {0} files?\n\nThis is IRREVERSIBLE!\nYour current working set will be FOREVER LOST if you proceed.`，按钮 `Discard All {0} Files`
  - 全部是删除状态时改用「恢复」语义：`Are you sure you want to restore '<basename>'?` / `Are you sure you want to restore ALL {0} files?`，按钮 `Restore File` / `Restore All {0} Files`
  - 均 `window.showWarningMessage(message, { modal: true }, yes)` 模态确认；取消不执行。
  - 行为：对 tracked 文件执行 checkout/restore 回 index 版本——**保留已暂存更改，只丢弃工作区未暂存部分**；`repository.clean` 对 tracked 走 `repository.checkout('', paths)`；不涉及 staged 组。
- **未跟踪文件**（`_cleanUntrackedChanges`）：
  - 单个：`Are you sure you want to DELETE the following untracked file: '<basename>'?{warning}`
  - 多个：`Are you sure you want to DELETE the {0} untracked files?{warning}`
  - `git.discardUntrackedChangesToTrash` 默认 `true` 且非 remote/Linux Snap：confirm detail `You can restore this file from the Trash.`，主按钮 `Move to Trash`（Windows `Move to Recycle Bin`）；
  - 否则（remote/snap/关闭该设置）：拼接 `This is IRREVERSIBLE!\nThis file will be FOREVER LOST if you proceed.`，按钮 `Delete File` / `Delete All {0} Files`。
  - 行为：toClean 走 `repository.clean`（内部 `_clean` 删除文件）。
- **混合 tracked + untracked 一起 discard**（`_cleanAll`）：模态提示同时说明未跟踪删除与 tracked 丢弃，按钮 `Discard N Tracked File(s)`（只丢 tracked）或 `Discard All N Files`；含 untracked 时按钮走 trash/permanent 语义。分段多条时最后总会附 `This is IRREVERSIBLE!...`。
- 危险色：Discard 按钮不在按钮行常驻，只在行 hover 图标/右键菜单出现；菜单图标为 `$(discard)`（不是红色），确认对话框是标准 modal warning（VS Code 不在菜单项目上使用红色）；KepCup 可用 `destructive` 语义色强调确认主按钮。
- 空仓库（`gitFreshRepository`）时未跟踪组的 `git.clean` 菜单项被隐藏（`!gitFreshRepository`），避免误删全新仓库文件。
- 其它保护：`.gitignore` 里的 ignored 文件若显示在未跟踪组，discard 也走 `_clean` 删除；KepCup 暂不展示 ignored 即可。

### 3.7 可访问性（SCM 列表）

- 列表 widget aria-label：`Source Control Management`（`SCMAccessibilityProvider.getWidgetAriaLabel`）。
- 资源行 `getAriaLabel` 拼接：`<文件名>, <decorations.tooltip（状态文案）>, <dir 相对路径>`；输入框行：`Source Control Input`（屏幕阅读器优化且 verbosity 开启时附带 Accessibility Help 提示）；分组行：分组 label；仓库行：`provider.name provider.label`；actionButton：command title；结构性 diff 行：专门 aria 文本。
- Workbench tree/list 提供标准 `role="tree"/"treeitem"`（或 listbox）、`aria-level/expanded/selected`、键盘焦点；行内工具按钮是真实 button/action 项、带 title/aria；聚焦行通过 `.focused` 类展示 hover 动作，键盘用户也能到达。
- 焦点样式：输入框 synthetic-focus `outline: 1px solid focusBorder`；列表聚焦/选中使用 list focus/selection token，不额外画圆角 ring；高对比主题使用 `contrastBorder`/`contrastActiveBorder`。
- `Accessibility Help`（`Alt+F1` 打开）：读取当前仓库、History item ref、提交消息、action button 状态（enabled/disabled）、各资源组及资源数；并列出键盘操作 vade mecum（如 Space 展开/折叠、Graph 中 Space 打开多文件 diff）。
- Graph 列表 aria-label：`Source Control History`；提交行 aria label = `stripIcons(historyItem.message).trim()` + `, <author>`（不含 refs？refs 在视觉好奇片内；辅助技术可通过 hover 内容/标题读取）。

---

## 4. Graph（Source Control Graph）区域（最关键）

### 4.1 视图与工具栏

- Graph 是 Source Control 容器内的第二视图（`HISTORY_VIEW_PANE_ID = 'workbench.scm.history'`），Git 扩展提供 `historyProvider` 后默认出现；`when: scm.historyProviderCount != 0`。视图内部 class `scm-view scm-history-view show-file-icons file-icon-themable-tree`。
- **标题栏动作**（`MenuId.SCMHistoryTitle`）：

| 顺序/组 | 动作 | 显示条件 | 行为 |
|---|---|---|---|
| `navigation` order 0 | Repository Picker | `scm.providerCount > 1` 且 `scm.repositories.selectionMode == 'multiple'` | QuickPick 选仓库（Auto / 各仓库） |
| `navigation` order 1 | History Item Reference Picker（图标 `$(git-branch)` + 文本） | 有历史项 | QuickPick 多选：`All` / `Auto` / 按分类（branches / remote branches / tags）列 refs；选中 `All` 或 `Auto` 时互斥；标签文本：All → "All"、Auto → "Auto"、单选 → ref 名、多选 → "{n} Items"；tooltip 列出 Auto 对应的 current ref/remote ref/base ref 名称或所选 refs |
| `navigation` order 2 | Go to Current History Item（`$(target)`） | 有历史项且当前 historyItemRef 在过滤结果中 | 滚动定位到 HEAD 提交并选中/聚焦；若当前提交尚未加载，循环翻页直到找到（`_loadMore(historyItemRef.revision)` 循环） |
| `navigation` order 900 | Fetch From All Remotes（`$(git-fetch)`） | `scmProvider == git` | `git.fetchAll` |
| `navigation` order 901 | Pull（`$(repo-pull)`） | `!operationInProgress && scmCurrentHistoryItemRefInFilter && scmCurrentHistoryItemRefHasRemote` | `git.pullRef` |
| `navigation` order 902 | Push（`$(repo-push)`） | `scmProvider == git && scmCurrentHistoryItemRefHasRemote`（命令自身 enablement 还要求 current ref 在 filter 且非操作中） | `git.pushRef` |
| `navigation` order 903 | Publish Branch...（`$(cloud-upload)`） | `scmProvider == git && !scmCurrentHistoryItemRefHasRemote` | `git.publish` |
| `navigation` order 1000 | Refresh（`$(refresh)`） | 始终 | `refresh()`：清空仓库缓存状态重取第一页，滚回顶部，清 Outdated |
| 溢出 `…`（group `9_viewmode`） | View as List / View as Tree | 始终 | 切换文件列表展示方式（仅展开提交内文件时生效），写 workspace storage `scm.graphView.viewMode` |

- **引用过滤（ref filter）三种状态**：
  - `auto`（默认）：取 `historyProvider.historyItemRef`（当前分支/HEAD） + `historyItemRemoteRef`（当前分支 upstream，若可解析） + `historyItemBaseRef`（分支切换时算出的 merge base 远端分支，若与 upstream 不同）；
  - `all`：`provideHistoryItemRefs()` 全量 refs（本地分支 → 远程分支 → tags 三类）；
  - 自定义数组：QuickPick 选一个或多个 ref；若所选 refs 都不存在则重置回 auto；
  - 过滤状态按 provider 持久化在 workspace storage `scm.graphView.referencesFilter`（JSON 序列化 Map），跨重启保留；`scm.graph.badges`（`filter` 默认 / `all`）控制是否显示未着色（不在过滤集里）的 ref 徽标。
- Graph 的「All / 过滤」在标题栏就是上面这个带 `git-branch` 图标的选择器（文本可能是 Auto / All / 分支名 / N Items），不是搜索框；视图内没有文本搜索框（API 支持 `filterText` 但 Graph view 未使用）。

### 4.2 数据来源与 git log 参数（`historyProvider.ts` + `git.ts`）

- 每次 `provideHistoryItems(options)` 调用 `repository.log({ refNames, maxEntries: limit ?? 50, skip, shortStats: true })`：
  - 基础参数（`git.ts#log`）：
    ```
    git -c i18n.logOutputEncoding=UTF-8 log \
      --format=%H%n%aN%n%aE%n%at%n%ct%n%P%n%D%n%B \
      -z \
      --shortstat [--diff-merges=first-parent (git >= 2.31)] \
      [-n<limit 默认 32；Graph 传 pageSize，默认 50>] \
      [--skip=N] \
      [--topo-order --decorate=full --stdin]   # refNames 存在时；ref 列表通过 stdin 逐行传入避免命令行过长
      [--author=... / --grep=... --extended-regexp --regexp-ignore-case]  # 文本搜索时
    ```
  - `COMMIT_FORMAT = '%H%n%aN%n%aE%n%at%n%ct%n%P%n%D%n%B'`：完整 hash、作者名、作者邮箱、作者时间戳(秒)、提交时间戳(秒)、父提交空格分隔、装饰 refs（`--decorate=full` 输出 `HEAD -> refs/heads/main, refs/remotes/origin/main, tag: refs/tags/v1` 形式）、完整提交消息；`-z` 作为记录分隔；`--shortstat` 在每条后追加 `N files changed, X insertions(+), Y deletions(-)` 供 hover 卡片统计。
  - 当传入 `range`（如 `parent..`）时不加 `-n`；当 `filterText` 存在时并行跑 `--author=` 和 `--grep=` 两路并去重截断。
  - 空仓库/无提交：exitCode 非 0 时返回 `[]`。
- 分页：
  - 配置 `scm.graph.pageSize` 默认 50（1..1000）；`scm.graph.pageOnScroll` 默认 true（滚动到底自动加载下一页）。
  - `SCMHistoryViewModel.getHistoryItems` 以 `skip = 已加载历史项数量`、`limit = pageSize` 继续请求下一页；`historyItems` 累加后重新 `toISCMHistoryItemViewModelArray` 计算整张泳道图视图模型（所以新页的泳道颜色/连接能延续前面页的状态；每次刷新会从头重算，但对 50×N 条可接受）。
  - 懒加载：只在视图 body 可见时创建 ViewModel 并 `setInput`；隐藏时释放 disposables，再次可见重建；`ProgressService.withProgress({ location: viewId, delay: 100 })`。
  - 滚动分区/虚拟化：Workbench async tree 行虚拟化；每页 50 条 + 末尾 Load More 占位行（滚动到底自动触发 `_loadMore`，`_repositoryIsLoadingMore` 时显示 shimmer 占位动画；`pageOnScroll=false` 时显示带 `$(chevron-down) Load More...` 的可点击行）。
- 提交详情变更（展开时懒加载）：
  - `provideHistoryItemChanges(historyItemId, historyItemParentId)`：`parentId = parentIds[0]`，根提交用 `git hash-object -t tree /dev/null` 得到的空树或 `diff-tree`（`repository.getEmptyTree()` + `diffTrees` / `diffBetweenWithStats`）；
  - 实际命令：`git diff --raw --numstat --diff-filter=ADMR -z --find-renames=50% <parent>...<commit> --`（仓库代码传 `ref1...ref2`；根提交走 `diff-tree -r --raw --numstat --diff-filter=ADMR -z`）；解析出 changed files 的状态（M/A/D/R）与增删行统计；再用 `Resource.getStatusLetter/getStatusText/getStatusColor` 生成 `FileDecoration` 做文件状态字母/颜色。
  - 文件 URI 带 `?ref=<commitHash>` 查询，用于 diff editor 读取历史版本。
- 当前分支引用（current refs）计算（`onDidRunWriteOperation`，在每次写操作/状态变更后）：
  - 当前 ref：分支 → `refs/heads/<name>`、name `<name>`、icon `target`；detached → id/name = commit hash；tag HEAD → `refs/tags/<tag>`；
  - 远程 ref：HEAD upstream 存在时 `refs/remotes/<remote>/<name>`（upstream 为本地 `.` 时 `refs/heads/<name>`），name `<remote>/<name>`，icon `cloud`；
  - base ref：分支变化时解析 merge base（`getBranchBase`），若存在且不同于 upstream 则记为 `refs/remotes/<remote>/<name>`；
  - 这三个 ref 在 Graph 中用于「Auto 过滤」、「Incoming/Outgoing Changes」节点、「Compare with Remote / Merge Base」动作可用性判断（context keys `scmCurrentHistoryItemRefHasRemote/HasBase/InCurrentFilter`）。

### 4.3 泳道图渲染算法、颜色与节点

`src/vs/workbench/contrib/scm/browser/scmHistory.ts` 是一个纯算法 + SVG 渲染模块，KepCup 可以几乎逐行移植/改写为 TypeScript（MIT 许可；建议保留出处注释）。

**视图模型计算 `toISCMHistoryItemViewModelArray`**：

- 输入：`historyItems`（按 log 顺序，最新在上）、`colorMap: Map<refId, ColorIdentifier|undefined>`（当前/远程/base ref 先放入 key，值为其可选 color；其余所选 ref key 设 undefined）、`currentHistoryItemRef/RemoteRef/BaseRef`、是否显示 incoming/outgoing、`mergeBase`。
- 维护：
  - `colorIndex = -1`，5 色循环 `colorRegistry = [foreground1..5]`；
  - 每行 `inputSwimlanes` = 上一行 `outputSwimlanes` 的深拷贝；`outputSwimlanes = []`；
  - `kind = historyItem.id === currentHistoryItemRef?.revision ? 'HEAD' : 'node'`；
  - **第一父提交**：遍历 `inputSwimlanes`，遇到当前提交 id 的泳道时，把该槽替换为 `{ id: parentIds[0], color: getLabelColorIdentifier(item) ?? node.color }`（即继承该泳道颜色，除非该提交上有带颜色的 ref）；其他泳道原样拷贝；`firstParentAdded=true`；
  - **其余父提交（merge 第二父等）**：按顺序加入 `outputSwimlanes` 末尾新泳道；颜色优先取 `getLabelColorIdentifier(historyItem)` 或该 parent 对应历史项的 label color，否则 `colorIndex = rot(colorIndex + 1, 5)` 循环取色；
  - **引用（refs）着色**：对每个 ref，若 `colorMap.has(ref.id)` 且值为 undefined（当前/远程/base/所选 refs 无显式颜色）→ 取该提交所在泳道/圆点颜色作为 ref.color；否则用显式 color；最后按 `compareHistoryItemRefs` 排序：当前分支 ref 优先（order 1）→ remote ref（2）→ base ref（3）→ 有其他颜色的 ref（4）→ 其他（99）；
  - **无父提交**（不再有后续泳道）：对应泳道在上一条合并后消失（该列路径结束）；
  - **Incoming/Outgoing Changes 合成节点**（默认开启，`scm.graph.showIncomingChanges` / `showOutgoingChanges` 默认 true）：当 current 与 remote revision 不同且存在 mergeBase 时，在 mergeBase 提交行前插入 `incoming-changes` 节点（`id = 'scm-graph-incoming-changes'`，subject `Incoming Changes`，author = remote ref name，parentIds=[mergeBase]）；在 HEAD 行前插入 `outgoing-changes` 节点（subject `Outgoing Changes`，author = current ref name，parentIds=[current revision]），并把相关泳道连到合成节点；若 incoming 已被 merge（前一行是含 mergeBase 的双父 merge）则不显示 incoming 节点（避免已知边界问题，源码引 issue #276064）。

**SVG 绘制 `renderSCMHistoryItemGraph(viewModel)`**：

- 常量：`SWIMLANE_HEIGHT = 22`、`SWIMLANE_WIDTH = 11`、`SWIMLANE_CURVE_RADIUS = 5`、`CIRCLE_RADIUS = 4`、`CIRCLE_STROKE_WIDTH = 2`。
- 每行输出一个 `<svg class="graph">`：`height: 22px`，`width: 11 * (max(inputLanes.length, outputLanes.length, 1) + 1) px`。
- 路径用绝对坐标生成（`M x y V y2` / `A ...` 曲线 / `H ...` 横线），颜色通过 CSS 变量绑定（KepCup 改为我们的 `--git-graph-1..5` 变量或直接 stroke 属性）。普通行绘制：
  - 与上一行同列延续的泳道画竖线 `|`；
  - 泳道水平移动时画圆角折线（竖-弧-横-弧-竖）；
  - 合并/分支（base commit 在别的列）时画 `/` 曲线 + 横线连接；
  - 额外父提交画 `\` 曲线与横线；
  - 圆点前/后按是否首/尾行画短竖线。
- 节点样式：
  - 普通提交：单圆（半径 5、描边 2px，填充该泳道颜色；描边颜色由 CSS 设为 sidebar 背景色形成「镂空环」效果；hover 时描边变 hover 背景色）；
  - 当前 HEAD：外圈大圆（半径 7、填充泳道色、描边 2px）+ 内圈小白环（视觉为靶心/双环）；CSS 对 `.graph-container.current > .graph > circle:last-child` 填充 `sideBar.background`，hover/focus/selection 时用对应 list 背景色；当行被选中且聚焦时，内圈描边切换为 `list.activeSelectionBackground`；
  - 多父 merge 提交：外圈（半径 6，描边 2px）+ 内圈（半径 3，描边 2px），均为描边圆；
  - incoming/outgoing：外圈（半径 7，描边 2px 填充泳道色）+ 内圈大描边环 + 虚线内环（`stroke-dasharray: 4,2`）。
- 泳道延伸：
  - 展开提交后的文件子行左侧渲染 `graph-placeholder` SVG（延续父行 `outputSwimlanes` 的竖线；高亮当前提交所在列 `highlightIndex` 的线宽 3px，其余 1px），并按泳道宽度缩进文件标签（`marginLeft = 11*(lanes+1) - 16`，补偿 tree indent 16px）；
  - Load More 行同样延续泳道并用 `mask-image: linear-gradient(black, transparent)` 渐隐，右侧占位标签居中显示 Load More 或 shimmer 骨架条。
- 颜色分配细节：
  - 5 色泳道 palette 为 `scmGraph.foreground1..5`（`#FFB000 #DC267F #994F00 #40B0A6 #B66DFF`）；
  - 当前/远程/base ref 的默认成色：源码 `_getGraphColorMap` 把它们以 `undefined` 值放进 map ↑ 然后在 `toISCMHistoryItemViewModelArray` 中的 refs 着色逻辑里取所在提交的泳道颜色；`getLabelColorIdentifier` 只在 ref 有显式 color（例如其他 SCM provider/扩展给 historyItemRef 设置 color，或 incoming/outgoing 合成节点固定用 remote/local ref color）时优先使用；否则沿泳道从既有颜色继承，新泳道循环 palette。

### 4.4 行内容、refs 徽标与 hover

- 行 DOM 顺序（`HistoryItemRenderer`）：`graph-container (svg)` → `IconLabel`（label = subject，description = author，avatar/icon）→ `label-container`（refs 徽标，右对齐）→ `actions`（hover 的 Open Changes 按钮）。
  - **提交信息**：`historyItem.subject`（由 `subject(message)` 取第一行）单行显示，`IconLabel` 容器 `overflow: hidden; text-overflow: ellipsis`（尾部省略）；当前 HEAD 提交行加 class `history-item-current` → subject `font-weight: 600`，author description semibold。
  - **作者**：作为 description（灰色 0.9em、opacity .7），显示在 subject 之后同一行；头像/图标：`authorIcon` 由 historyItemDetailsProvider 提供（GitHub 扩展可提供头像 20px；无则回退 `$(account)` codicon；CSS 中 `.avatar` 14×14 圆形）。
  - **时间**：行内不显示；只在 hover 卡片/详情中出现（authorDate 相对时间 + 绝对日期）。
  - **refs 标签**（`label-container`，flex gap 4px，margin-left 4px）：
    - 每个 badge 是圆角 10px 的胶囊：背景 = ref.color（有颜色时，即泳道色/显式色）或默认 `scmGraph.historyItemHoverDefaultLabelBackground`（badgeBackground）；前景 = 有颜色时 `scmGraph.historyItemHoverLabelForeground`（`panel.background`），否则默认 `scmGraph.historyItemHoverDefaultLabelForeground`（`foreground`）；内嵌 codicon 图标（branch=`git-branch`、head=`target`、remote branch=`cloud`、tag=`tag`）与文字。
    - **分组渲染**：第一个有颜色的 ref 单独渲染且显示文字（description，max-width 100px，尾部省略）；剩余 refs 按颜色分组，再按图标 id 分组：同色同图标多个 ref 合并成一个 badge，左侧显示数量 count（如 `3` + 图标），不显示名称（名称在 hover 卡片/tooltip 中）；无颜色的 ref 在 `scm.graph.badges=filter`（默认）时被跳过，`all` 时按无背景默认 badge 显示图标+数量/文本。
    - refs 排序：当前分支 → 远程分支 → base ref → 其他有色 → 其他；ref 来源排序（`historyProvider._resolveHistoryItemRefs`）：refs/heads（本地分支，含 `HEAD ->` 的变体：name = 分支名、icon target）→ refs/remotes（远程分支，icon cloud，显示为 `<remote>/<name>`，跳过 `refs/remotes/origin/HEAD`）→ refs/tags（tag，icon tag）；同 kind 按名称 `localeCompare`。`HEAD -> refs/heads/x` 的 current 分支与普通本地分支都显示为分支名，但 current 用 target 图标且排序最前（不会出现 "HEAD ->" 文本，源码在解析时去掉了前缀；注意这是 Git 扩展通过 `%D` 输出自行解析后的行为）。
- **hover 卡片**（`toHistoryItemHoverContent` + `git/hover.ts#getHistoryItemHover`）：延迟 hover 富内容，Panel 里位置在右侧、compact 风格。内容分段：
  1. 作者头像/account 图标 + 作者名（mailto 链接）+ `$(history)` 相对时间（如 "3 days ago"）+ 绝对日期时间；
  2. Co-authors（`Co-authored-by:` 解析，Git 扩展对 squash 去重）；
  3. 完整提交消息（按行 markdown 格式化、转义 HTML/图片语法、emoji shortcode 转 emoji）；
  4. 分隔线 + 变更统计：`<N> file(s) changed, +X insertions(+), -Y deletions(-)`（增删用 `scmGraph.historyItemHoverAdditionsForeground` / `DeletionsForeground` 上色）；
  5. 引用标签行（带颜色的 ref 胶囊）；
  6. hover 命令（如 Copy Commit Hash 等命令链接，来自 provider 的 historyItemDetailsProvider / hover commands）。
- **选中/hover 行**：列表 hover 背景 `list.hoverBackground`；selected 行用 `list.activeSelectionBackground`（列表聚焦时）或 `list.inactiveSelectionBackground`；Graph 圆圈描边/填充同步切换（见上）；hover 时右侧显示行内 `Open Changes` 按钮（`$(diff-multiple)`，来自 `workbench.scm.action.graph.viewChanges` 的 `inline` group，`title: Open Changes`）。

### 4.5 交互：点击、键盘、右键

- **点击提交行**（核心行为，官方文档 + 源码确认）：
  - 单击提交行**原地展开/折叠提交变更文件列表**（`SCMHistoryTreeDataSource.getChildren` 懒加载 `provideHistoryItemChanges`；`expandOnlyOnTwistieClick` 对历史项返回 false（除非用户设置 `workbench.tree.expandMode='doubleClick'`），所以点击行本身就是展开切换；不会 checkout 或更改工作区）。
  - 展开后的文件行：显示在提交行下方并缩进；List 模式按路径排序，Tree 模式按目录树（`scm.compactFolders` 默认 true）；每行左侧有泳道延续 SVG，文件图标 + 文件名 + 目录（Tree 模式隐藏目录）+ 状态字母徽标（M/A/D/R，颜色同 gitDecoration）；文件行 hover 显示 `Open File`（`git.openFile` / `workbench.scm.action.graph.openFile`，`$(go-to-file)`，打开该提交版本的完整文件，标题带短 hash）。
  - **点击文件行**：直接打开该文件在该提交相对第一父的 diff 编辑器（`HistoryItemChangeRenderer` 的 `onDidOpen` → `getHistoryItemChangeEditorInput`：original uri 带 `?ref=parent`、modified uri 带 `?ref=commit`；新增文件无 original → 打开 modified；删除文件无 modified → 打开 original；标题 `file.ts (parentShort) ↔ file.ts (commitShort)`；二进制文件同样在 diff 编辑器中处理）。`expandOnlyOnTwistieClick` 对文件行为 true，因此点击文件行是打开 diff，只有 twistie 可展开结构 diff。
  - **Open Changes**：行 hover 的 `$(diff-multiple)` 按钮，或右键菜单 `Open Changes`（`workbench.scm.action.graph.viewChanges`，group `0_view` 也在右键菜单，order 1）→ 在**多文件 diff 编辑器**中打开该提交相对第一父的所有文件变更（标题 `<shortHash> - <subject>`）；incoming/outgoing 节点则打开 mergeBase↔remote 或 mergeBase↔local 的全部差异。空提交/无父根提交也会处理（空树比较）。
  - 展开/折叠状态在刷新/加载更多时会保留（按 historyItemId + parentIds 建 identity，元素复用）；隐藏的提交变更会被释放（`releaseHiddenChanges`）。
- **键盘**：
  - `↑/↓` 在提交/文件行间移动；
  - `Space`：打开当前历史项详情（多文件 diff 编辑器，见 `SCMAccessibilityHelp`：`Use the Space key to open the history item details in the multi-file diff editor`）；
  - 右键/键盘菜单键打开上下文菜单；展开提交后文件行也可用方向键/Enter 打开 diff；
  - 不支持多选（`multipleSelectionSupport: false`）；type-ahead 导航匹配提交消息与作者（消息优先），`SCMHistoryTreeKeyboardNavigationLabelProvider`。
- **右键上下文菜单**（`scm/historyItem/context`，Git 扩展 + 核心动态子菜单）：
  - 组 `1_checkout`：Checkout (Detached)（`git.graph.checkoutDetached`，仅历史提交，incoming/outgoing 合成节点无菜单）
  - 组 `2_branch`：Create Branch...（`git.branch`），以及当历史提交上有 refs 时动态生成的 `Checkout` / `Delete Branch` 子菜单（`scm/historyItemRef/context`：`git.graph.checkout` 组 `1_checkout@1`；`git.graph.deleteBranch` 组 `2_branch@2` 条件 `scmHistoryItemRef =~ /^refs\/heads\/|^refs\/remotes\//`）——菜单项按 ref 名列出，执行时把 ref.id 追加到参数；
  - 组 `3_tag`：Create Tag...（`git.createTag`）；Delete Tag（动态子菜单，条件 `scmHistoryItemRef =~ /^refs\/tags\//`，`git.graph.deleteTag` 组 `3_tag@2`）；
  - 组 `4_modify`：Cherry Pick（`git.graph.cherryPick`）
  - 组 `5_compare`：Compare with Remote（`git.graph.compareWithRemote`，需 `scmCurrentHistoryItemRefHasRemote`）、Compare with Merge Base（`git.graph.compareWithMergeBase`，需 `scmCurrentHistoryItemRefHasBase`）、Compare with...（`git.graph.compareRef`，QuickPick 选任意 ref，比较方向：所选 ref 在左、该提交在右，开多文件 diff）；
  - 组 `9_copy`：Copy Commit Hash（`git.copyCommitId`，`!listMultiSelection`）、Copy Commit Message（`git.copyCommitMessage`，`!listMultiSelection`）；
  - 核心 `0_view`：Open Changes（inline + 右键都有）。
  - **没有** Revert / Reset / Merge 等破坏性操作（源码菜单列表确认；Revert 需用户在终端自行 `git revert`，官方文档也如此指引；Undo Last Commit 只放在 Changes 视图的 Commit 子菜单里，不在 Graph 右键）。
  - 文件变更行右键菜单 `MenuId.SCMHistoryItemChangeContext`：`Open Changes`? 对文件行是 `Open Diff`? 源码注册：`workbench.scm.action.graph.openFile`（Open File，inline order1 + 0_view order1），以及文件子菜单；`Open Changes` 命令注册在 `SCMHistoryItemContext` 而非 change context；change context 主要由 `openFile` 组成（另有扩展可贡献 diff 打开动作，文档提到二进制文件的 Open Diff）。报告可写：文件行右键含 Open File（以及系统/扩展追加的打开 diff 等）。
- **incoming/outgoing 节点**：
  - 位于当前分支与 upstream 的 mergeBase 之间：Incoming Changes（remote 领先本地的部分）和 Outgoing Changes（本地领先 remote 的部分）；文本 author 分别是 remote ref 名 / current ref 名；点击/展开文件列表，Open Changes 开多文件 diff；不支持右键菜单。
  - 可分别在设置关闭：`scm.graph.showIncomingChanges` / `showOutgoingChanges`（默认 true）。
- **外部变更时的“Outdated”徽标**：当后台静默 ref 变更（如 auto-fetch）发生且 Graph 不是滚动在顶部（scrollTop !== 0）时，不自动刷新打断阅读，而是在视图标题旁显示 `Outdated` 徽标，hover 提示 `Please refresh the graph using the refresh action (↻)`；用户点刷新后清空并回到顶部。非静默 ref 变更（用户操作/checkout 等）直接刷新；checkout 改变 historyItemRef id 也会刷新。
- **工作区文件切换联动**：Graph 视图中当前历史项 ref id 改变、过滤变化都会 refresh 并更新 `scmCurrentHistoryItemRefInFilter`；`activeRepository` 变化（若未手动 pin 仓库）会切换显示仓库。

### 4.6 数据需求总结（只读 Graph 最小集）

KepCup 实现只读 Graph 至少需要：

1. **提交列表**：hash、parents（全部，至少第一父与判断 merge）、author name/email、author timestamp（相对/绝对时间）、commit timestamp、subject（首行）、正文（hover 可选）、装饰 refs（本地分支/远程分支/tag/HEAD 指向）、可选 shortstat（hover 统计，`--shortstat`）。分页 `limit` + `skip`，或游标。
2. **当前分支上下文**：当前分支名 / detached hash / tag、HEAD commit、upstream（`# branch.upstream` 或 `for-each-ref %(upstream:short)`，已有 `upstream` 字段但需解析 remote/name 拆分）、ahead/behind（已有）、mergeBase（incoming/outgoing 节点需要；可用 `git merge-base HEAD @{upstream}` 计算）。
3. **提交变更文件列表**（按需）：`parent..commit` 的第一父差异文件路径、原路径（rename）、状态 M/A/D/R（+T 可选）、可选 +/- 行数。
4. **提交版本 diff**（按需）：`git diff parent commit -- path`（根提交用空树或 `git show`），可复用 `@pierre/diffs` 渲染；二进制检测。
5. **refs 全量列表**（仅 All 过滤需要）：`git for-each-ref --format=...` 分出本地/远程/tag；默认 Auto 可用当前分支+upstream 避免全量 refs。

建议 `git log` 参数（只读、安全）：

```
git -c i18n.logOutputEncoding=UTF-8 log \
  --format=%H%n%aN%n%aE%n%at%n%ct%n%P%n%D%n%B \
  -z --topo-order --decorate=full --shortstat \
  -n <limit> --skip=<skip> -- <pathscope?> \
  --stdin  # 可选：refs 通过 stdin 传入（auto/selected）；All 则省略 refs 或传全量 refs
```

> 作用域注意：KepCup 当前 `git.status` / `git.diff` 把范围限定在 **workdir 子树**（`git -C workdir ... -- .` 并用 `rev-parse --show-prefix` 剥离前缀）。Graph 需决定：
> - 方案 A（推荐，符合「Bot 工作目录视图」语义）：同样限定 `-- .` 于 workdir 子树内，提交列表只含影响该子树的 commit，commit 文件列表也只保留该子树路径；跨子树的安全边界与现有 RPC 一致，且不会把工作目录外文件暴露给团队端；缺点是历史中不相关的仓库根提交不显示（可用「仅显示与当前目录相关的提交」解释）。
> - 方案 B：显示仓库完整历史、但提交展开文件/路径过滤仍限定子树——会出现点击提交后无文件的空展开。不推荐。
> 若 workdir 就是仓库根，两方案一致（`-- .` 与全仓库相同）。

---

## 5. 其它 VS Code Git 面板细节

### 5.1 状态栏、远端同步、分支切换、更多菜单

- **状态栏**（窗口左下角）：`statusbar.ts`
  - 当前分支/HEAD 项：`$(git-branch)`（有 staged 用 `git-branch-staged-changes`、有未暂存/未跟踪用 `git-branch-changes`、merge/rebase 用 `git-branch-conflicts`、受保护用 lock、tag 用 tag、detached 用 git-commit、checkout 中用 loading~spin）+ 分支名/短 hash + `Rebasing` 后缀；tooltip 显示 `..., Checkout Branch/Tag...`；点击触发 `git.checkout` 快速切换分支/tag。
  - Sync 项：无 remote 时若有 publish provider 显示 `$(cloud-upload)`；有 remote 时 `$(sync)`/`$(cloud-upload)`，ahead/behind 时文本显示 `syncLabel`，执行 `git.sync`（pull then push）或 `git.publish`；`git.enableStatusBarSync` 默认 true。
- **Changes 视图 `…` 菜单**：Commit / Changes / Pull, Push / Branch / Remote / Stash / Tags / Worktrees 子菜单（完整列表见 §2.2 与下表），以及 Pull、Push、Clone、Checkout to...、Fetch、Show Git Output（Git 扩展的 `scm/title` 菜单在 `…` 里）。
- **分支切换**：`git.checkout` 命令（状态栏分支项或 `… > Branch > Checkout to...` / `git checkout` QuickPick），不在 Changes 列表里（单仓库模式无仓库头分支行）。**KepCup 当前分支卡片是自创的，VS Code 单仓库模式没有独立分支卡片**；分支信息主要在 commit placeholder、Graph refs、状态栏（KepCup 可在面板标题/Graph 工具栏显示）。
- **Fetch/Pull/Push/Sync/Clone**：属于远端工作流；KepCup 本期不做（见 §6）。
- **Graph 工具栏**的 fetch/pull/push 按钮只在有 remote/upstream 时出现；KepCup 可在只读实现中省略这些按钮与 Publish。

### 5.2 快捷键与命令速查

| 快捷键（默认） | 命令 | 说明 |
|---|---|---|
| `⌘Enter` / `Ctrl+Enter` | `scm.acceptInput` | 有 `scmRepository` 上下文时提交（调用 provider acceptInputCommand = git.commit） |
| `Escape` | `scm.clearValidation` → `scm.clearInput` | 有校验消息先清校验；否则（无补全/无选区时）清空输入框 |
| `↑` / `↓`（输入框内首/末位置） | `scm.viewPreviousCommit` / `scm.viewNextCommit` | 浏览上一条/下一条历史提交消息 |
| `Alt+↑` / `Alt+↓` | `scm.forceViewPreviousCommit` / `forceViewNextCommit` | 强制浏览历史消息 |
| `⌃⇧G`（mac）/ `Ctrl+Shift+G` | 打开 Source Control 视图 | `workbench.view.scm` |
| `⌘K ⌘Alt+S` / `Ctrl+K Ctrl+Alt+S` | `git.stageSelectedRanges` | 编辑器内暂存选区（KepCup 不做） |
| `⌘K ⌘N` / `Ctrl+K Ctrl+N` | `git.unstageSelectedRanges` | diff 编辑器右侧取消暂存选区 |
| `⌘K ⌘R` / `Ctrl+K Ctrl+R` | `git.revertSelectedRanges` | 编辑器内撤销选区修改 |
| —（可通过 Command Palette） | `Git: Commit`、`Commit Staged`、`Commit All`、`Commit (Amend)`、`Undo Last Commit`、`Stage All Changes`、`Unstage All Changes`、`Discard All Changes`、`Refresh` 等 | 183 个 git 命令；KepCup 仅需核心子集 |
| 列表键盘 | `↑/↓` 导航、`Space` 展开/折叠分组（Graph 中 Space 打开多文件 diff）、`Enter` 打开、type-ahead | 见 §3.5 / §4.5 |

> 注意：Git 扩展本身只声明了 3 个编辑器选区键位；`scm.acceptInput` 等由核心 `scm.contribution.ts` 注册。Git 扩展 `package.json` 没有为 Stage/Unstage 文件行注册默认快捷键（依赖 Command Palette）。

### 5.3 Codicon → lucide 对照（KepCup 图标选型）

| 用途 | VS Code Codicon | lucide（`@lucide/svelte` 1.48.0 已有）建议 |
|---|---|---|
| Commit 按钮/Check | `check` | `Check` |
| Refresh | `refresh` | `RefreshCw` |
| 更多菜单 `…` | `ellipsis` | `Ellipsis` / `MoreHorizontal` |
| Stage / Stage All | `add` | `Plus` |
| Unstage / Unstage All | `remove` | `Minus` |
| Discard / Discard All | `discard`（弯曲回退箭头） | `Undo2` 或 `RotateCcw`（更安全语义可配合 `Trash2` 用于未跟踪删除确认） |
| Open Changes（分组级多文件） | `diff-multiple` | `Files` / `FileStack`（KepCup 已有 `FileDiff` 可用于单文件 diff） |
| Open Changes（单文件/右键） | `compare-changes` | `FileDiff` / `GitCompareArrows` |
| Open File | `go-to-file` | `FileOutput` / `ArrowUpRight`（或 `ExternalLink` 风格） |
| 文件（通用/文件类型） | 文件图标主题（Seti 等） | `File` / `FileCode2` / `FileText` / `FileJson` / `FileImage` / `FileCog` 等按扩展名映射（KepCup `FileArtifacts.svelte` 已有按 artifact kind 的 `FileText`/`FileCode2` 风格可复用） |
| 分支 `git-branch` | `git-branch` | `GitBranch` |
| HEAD ref 图标 `target` | `target` | `Target` / `Crosshair` |
| 远程分支 `cloud` | `cloud` | `Cloud` |
| tag | `tag` | `Tag` |
| 当前提交定位 | `target` | `LocateFixed` / `Target` |
| Fetch All | `git-fetch` | `CloudDownload` / `Download` |
| Pull | `repo-pull` | `ArrowDownToLine` |
| Push / Publish | `repo-push` / `cloud-upload` | `ArrowUpFromLine` / `UploadCloud` |
| Sync | `sync` | `RefreshCw`（可旋转 `animate-spin`） |
| Author 头像占位 `account` | `account` | `CircleUser` / `UserRound` |
| 作者/时间 | `history` | `History` |
| 合并/冲突分支 | `git-branch-conflicts` | `GitBranch` + 状态点/`TriangleAlert` 叠加 |

### 5.4 对 KepCup 此 tab 的功能分层（核心 / 可选 / 越界）

- **核心（本轮高保真应做）**：Changes 视图结构（Commit 输入框 + 蓝色主按钮 + 分组头动作 + 文件行状态字母/hover 动作/右键基础菜单 + 点击开 diff）、Graph 视图（工具栏分支过滤/刷新 + 泳道图 + refs 标签 + 提交点击展开/打开 diff + 分页加载 + 复制 hash）、空/加载/错误状态、主题 token 化、键盘可访问。
- **可选（P2/后续）**：Commit 下拉 Amend、Commit All/Staged 区分、Undo Last Commit、Incoming/Outgoing 节点、Compare with…、Cherry Pick/Checkout（写且高风险）、树视图模式与排序菜单、文件夹级批量操作、结构 diff、多选批量操作、`git.refresh` 与草稿持久化。
- **越界（明确不做）**：Copilot Generate Commit Message / AI Co-author / Code Review；多仓库 / 多 provider / Repositories view；Remotes 管理 / Clone / Publish / Fetch/Pull/Push/Sync（KepCup 没有远端凭据与网络策略，且团队端只读）；分支/标签/Worktree/Stash 管理；Merge Editor / 行级/选区级暂存（需要编辑器 + diff editor 双向能力，架构成本高）；Commit signing / no-verify / diagnostics hook / branch protection；VS Code 的状态栏与编辑器全文集成。

---

## 6. KepCup 差距分析与落地建议

### 6.1 当前实现盘点（对照文件）

- `BotGitTab.svelte`：只有一张自创「分支条」卡片（`GitBranch` + 分支/游离 HEAD + ahead/behind + 更改计数 + 刷新按钮）→ 分组（合并更改 / 已暂存的更改 / 更改）→ 文件行按钮（通用 `File` 图标 + 文件名 + 目录 + 末尾状态字母）→ 底部提示文字；空态为虚线卡片；每 4s 轮询 + focus 刷新；点击行把 `right-panel` 折叠（窄屏/抽屉）并在主区通过 `gitDiff.open` 打开 `GitDiffView` 全屏 diff 详情。
- `git-tab.ts`：`splitGitPath`、`gitStatusBadge`（硬编码 `text-emerald-600 dark:text-emerald-400` 等 Tailwind 色）、`groupGitChanges`（conflicts/staged/changes；按 path localeCompare 排序）、`uniqueChangedCount`（按 path 去重）。
- `GitDiffView.svelte` / `GitDiffContent.svelte`：主区 diff 详情页，`@pierre/diffs` 统一 diff，支持二进制/空/截断/错误提示；Esc 返回并恢复焦点。
- `packages/shared/src/domain/git.ts`：`gitFileStatusSchema`（modified/added/deleted/renamed/copied/untracked/conflicted）、`GitChangedFile {path, originalPath, status, staged}`、`GitStatusResult`（branch/head/detached/upstream/ahead/behind/files/truncated）、`GitDiffResult`。
- `packages/core/src/workdir/git-workspace.ts`：`git status --porcelain=v2 -z --branch --untracked-files=all -- .` + `rev-parse --show-prefix` 剥离前缀、路径安全校验、`git diff --no-ext-diff --no-textconv --no-color --unified=3 [--cached] -- paths`、untracked 用 `git diff --no-index /dev/null path`、`GIT_LITERAL_PATHSPECS=1`、`GIT_OPTIONAL_LOCKS=0`、清环境 Git 变量、超时/输出上限。
- `packages/core/src/rpc/bindings.ts`：仅 `git.status` / `git.diff`；`apps/team-server/server/src/policy/method-policy.ts` 中两者均为 `guarded('conversation')`（团队成员可调用的只读范围）；团队 method-policy 对 **每一个** `APP_METHODS` 条目有编译期穷尽分类（`satisfies Record<AppMethodName, MethodRule>`），未分类默认拒绝。
- `docs/design/56-task-steering-and-bot-detail-tabs.md` §2.4：明确当前为 VS Code 源代码管理视图的**只读复刻**，不暂存/提交/撤销。

### 6.2 差距清单（按重要度）

| 级别 | 差距 | 说明 / 依据 |
|---|---|---|
| **P0** | 缺少 Commit 区域（输入框、Commit 按钮、下拉/提示） | 截图最显眼区块；当前完全没有输入与提交入口；也无法承载 placeholder `Message (⌘Enter to commit on "branch")`、Cmd/Ctrl+Enter、空暂存提示等核心体验 |
| **P0** | 缺少 Source Control Graph 与历史数据 | 当前 `git.status`/`git.diff` 只读且无 `git.log`；没有提交历史、refs、泳道图、提交详情；Graph 是 VS Code 面板第二主视图 |
| **P0** | 面板信息架构是自创卡片流，不是 VS Code 的「容器 → Changes 视图 / Graph 视图」分层 | 当前分支条是独立圆角卡片；VS Code 单仓库没有分支条卡片，分支体现在 commit placeholder、Graph refs、状态栏；视图标题栏有 Commit/Refresh/更多动作；两个视图可折叠 |
| **P0** | 无写操作（stage/unstage/discard/commit） | 无法完成截图中的 +/✓/下拉等交互；需要新 RPC，且团队端必须安全降级 |
| **P0** | 状态语义色硬编码 Tailwind 色阶，不随主题语义 token | 现有 `git-tab.ts` 内 `emerald/red/sky/amber`；应改为 `--git-status-*` 语义变量或现有 `warning/success/destructive` token；重命名 vs 未跟踪色、modify 色值对齐 VS Code |
| **P1** | 分组头缺少计数徽标样式与操作按钮（Open Changes / Stage All / Unstage All / Discard All） | 当前只有折叠箭头+名称+计数；没有分组级操作，没有 hover/focus 操作图标 |
| **P1** | 文件行缺 hover 行内动作（Open Changes/Open File、Stage/Unstage、Discard）与右键上下文菜单 | 当前整行只有点击打开 diff；没有批量/单文件操作入口 |
| **P1** | 文件行视觉细节不齐：行高/行间距/圆角、文件类型图标、目录色、状态字母位置/删除线/大小/opacity、tooltip | VS Code：22px 方行、16px 文件图标、目录 0.9em/70% 不透明、字母 16×16 semibold/75% 右对齐、删除线、tooltip 含路径+状态文案；当前有 `space-y-0.5`/圆角/通用 File 图标/颜色硬编码 |
| **P1** | 干净的仓库空态卡片与 VS Code 不一致 | VS Code 默认显示输入框 + 禁用的 Commit 按钮 + 下方 Graph 历史；不显示虚线空态卡（除非整个视图没有内容/无 repo） |
| **P1** | 状态模型缺 `TYPE_CHANGED`(T) 与 `IGNORED`(I)；无 `git.untrackedChanges` 分组语义 | 当前 `statusFromCode` 把 `T` 映射成 modified（显示 M）；无 T；ignored 未展示；untracked 默认并入 Changes 已一致 |
| **P1** | 缺少键盘导航/多选/可访问性细节 | 当前每个文件是 `<button>`，列表无 roving focus/上下键/Space/Enter；无 `role=tree`/aria-label 组合；行内动作/右键菜单不能键盘到达 |
| **P1** | 轮询刷新导致交互状态易丢失；无写入进行中互斥/乐观更新 | 当前 4s 轮询重载整个 status；实现 commit 输入框/展开提交后必须确保轮询不重置 draft、不闪烁、不丢焦点/滚动；写操作期间要锁并发并禁用对应按钮 |
| **P2** | Graph 细节：ref 过滤 Auto/All/自定义、Incoming/Outgoing 节点、Outdated 徽标、提交详情 hover 卡、变更文件展开的树/列表模式、Compare/Cherry Pick/Checkout | 按分期逐步补；KepCup 单仓库、本地只读/最小写场景可先做 Auto/All + 展开文件 + Copy hash |
| **P2** | 分支切换 / 状态栏 / Fetch Pull Push / Stash / Worktrees / Remotes / 多仓库 | 明确越界（§6.7） |
| **P2** | Amend/Undo Last Commit/Commit All/Staged 精细菜单、签名、no-verify、诊断钩子、分支保护、Commit & Push/Sync | 高阶工作流，首版不做 |
| **P2** | 树视图/排序菜单/文件夹级批量暂存/拖拽 | 体验增强，可后置 |

### 6.3 分期与「本轮可直接落地」的范围

#### 推荐分期

- **Phase 1（只读高保真，可先上、团队端也可用）**
  1. 新只读 RPC：`git.log`（分页提交列表 + refs）、`git.commitFiles`（提交变更文件列表）、`git.commitDiff`（或扩展现有 `git.diff` 支持 commit 范围）。团队 method-policy 继续 `guarded('conversation')`（与 `git.status`/`git.diff` 同类只读）。
  2. 重构 Git tab 为两段式 VS Code 骨架：
     - **Changes 视图**（标题栏：刷新、`…` 菜单可只放「展开/折叠全部」或先省略；提交区在只读模式可隐藏或显示禁用态——见下）；分组头（Merge Changes/Staged Changes/Changes，带计数与操作图标但只读时只有「Open Changes」可用或省略）；文件行（文件类型图标、状态字母语义色、22px 密度、无圆角、hover 行内「View Diff」或省略、右键菜单至少 Copy Path/Open Diff）；点击行继续走现有主区 `GitDiffView`（保留设计 56 的「主区全屏详情」范式，或升级为右侧/主区 diff；不要改成 VS Code 编辑器 tab 模型）。
     - **Graph 视图**（标题栏：分支过滤 Auto/All、刷新、`…` 视图模式；提交行：SVG 泳道 + subject/author + refs 胶囊 + hover Open Changes；点击提交行原地展开变更文件列表（懒加载 `git.commitFiles`），点击文件行在主区打开该提交版本 diff（扩展 `GitDiffView`）；右键/更多复制 Commit Hash；滚动到底加载更多 50 条；空/加载/错误/截断状态）。
  3. 视觉 token 化（§1.5）、可访问性与键盘基础（上下键、Enter 开 diff、Esc 关 diff 已有、focus 样式）、滚动/折叠状态保持、轮询不重置 UI 状态。
  4. 若本轮一定要出现截图中的 Commit 输入框与蓝色按钮：**同时落地 Phase 1.5 本地写操作**（见下），团队会话自动隐藏/禁用；否则不要在 UI 放一个永远不可用的假输入框（会产生「像能提交但提交不了」的欺骗性 affordance）。

- **Phase 1.5（本地桌面写操作最小闭环，仅当对话来源是本地 core）**
  1. 新本地写 RPC：`git.stage`、`git.unstage`、`git.discard`（仅 tracked 修改；untracked 删除暂不做或需要显式 Trash 支持）、`git.commit`。
  2. Commit 区：
     - 多行自适应输入框（1~10 行，自动增高，超出滚动；`⌘Enter` / `Ctrl+Enter` 提交；placeholder 按当前分支规则 `Message (⌘Enter to commit on "branch")`，detached 用 8 位短 SHA；空分支 `Message (⌘Enter to commit)`；输入法组字不误触；支持 IME/撤销）。
     - 主按钮 `Commit`（蓝 primary；`disabled = !hasStagedChanges && !hasWorkingTreeChanges || committing || conflicted?` 按 KepCup 简化规则：无任何更改禁用，提交中禁用且文案「提交中…」）；下拉箭头至少提供：`Commit`（默认：显式只提交暂存区；无暂存但有未暂存时弹确认「没有已暂存的更改，是否暂存全部更改并提交？」——对应 VS Code suggestSmartCommit 简化版，不做 Always/Never 设置写入）、`Commit All`（暂存全部并提交，显式标注）。`Commit (Amend)` 首版可省略（P2）。
     - 提交中：输入框只读、按钮禁用、行内按钮禁用；成功后清空输入（或保留若失败）；失败保留文本 + 错误通知/内联错误条（显示 git stderr 末几行，提供「查看详情」）；成功后同时刷新 status 与 Graph 第一页（保留 Graph 滚动位置？提交成功回到顶部合理）。
     - placeholder 与提交按钮的 `⌘Enter` 提示在非 macOS 显示 `Ctrl+Enter`。
  3. 行内/分组动作：Stage（+）/Unstage（−）/Discard（带确认对话框，文案与按钮参照 §3.6 中文化）；分组头 Stage All / Unstage All / Discard All（混合追踪/未跟踪时先只处理 tracked 或给出明确选项）；操作后乐观更新/或等刷新但必须保留输入草稿与 Graph 状态。
  4. 团队端：`teamConversation` 为 true 时不显示提交输入/按钮与任何写操作动作；可显示一行弱提示「团队会话只读」或完全不提示（按产品偏好）；Graph/文件浏览仍可用。RPC 层同时拒绝（§6.6），不依赖 UI 隐藏。
  5. 冲突文件：Merge Changes 组显示 `!`，点击可看 diff；首版不提供冲突解决/暂存冲突（按钮禁用或提示先在本地解决）。

- **Phase 2（后续可选）**：Amend / Undo Last Commit / Commit All 细化、提交详情 hover 卡（作者/时间/统计）、Incoming/Outgoing、Compare with…、树视图与排序、Copy Commit Message、多选批量、保留草稿跨 tab 切换、`git.log` 文本搜索等。

#### 本轮「高保真」最小验收范围（建议直接照此排期）

若资源有限，**必须做进本轮的画面对齐项**：
1. 面板视觉改版：去掉独立分支卡片与圆角行/虚线空态；采用 22px 行高、紧凑分组头 + 圆形小计数徽标、语义状态色、文件类型小图标、refs 胶囊、SVG 泳道图；保留 KepCup 主题字体与暗/亮色 token。
2. Changes 区与 Graph 区上下排列（在同一 Git tab 内各自可折叠，标题栏/工具栏为紧凑一行，参照 VS Code 两视图）；分支名与 ahead/behind 可用极简方式放入 commit placeholder 与 Graph 工具栏副标题/徽章，不再占大卡片。
3. 本地写闭环（输入框 + 蓝色 Commit 按钮 + 下拉 + Stage/Unstage/Discard + 确认弹窗）和只读 Graph（真实提交列表 + 展开文件 + 提交 diff + 分页 + 分支过滤）。
4. 团队端只读降级与所有新 RPC 的 method-policy 分类/测试（不泄漏写能力）。

### 6.4 RPC 与数据结构设计（可直接落表）

#### A. 只读 Graph / 提交（团队端可用，policy `guarded('conversation')`）

```ts
// packages/shared/src/domain/git.ts 新增
export const gitCommitRefKindSchema = z.enum(['head', 'local', 'remote', 'tag']);
export const gitCommitRefSchema = z.object({
  name: z.string(),              // 展示名：main / origin/main / v1.0（不带 refs/ 前缀）
  kind: gitCommitRefKindSchema,
  isCurrent: z.boolean().optional(), // 指向当前 HEAD/当前分支
});
export const gitCommitSchema = z.object({
  hash: z.string(),              // full sha
  shortHash: z.string(),         // 7 位或 commitShortHashLength
  parents: z.array(z.string()),  // full sha
  authorName: z.string(),
  authorEmail: z.string(),
  authoredAt: z.number().int(),  // epoch ms（由 %at * 1000）
  committedAt: z.number().int(), // epoch ms（%ct * 1000）
  subject: z.string(),           // 首行
  message: z.string(),           // 可选截断正文（hover 用；上限如 8KB）
  refs: z.array(gitCommitRefSchema),
  stats: z.object({ files: z.number().int(), insertions: z.number().int(), deletions: z.number().int() }).nullable(),
});
export const gitLogResultSchema = z.object({
  // 未诞生分支返回空数组而不是错误
  commits: z.array(gitCommitSchema),
  hasMore: z.boolean(),
  /** 当前分支上下文（供 Auto 过滤/HEAD 高亮/incoming 预留） */
  head: z.string().nullable(),
  currentRef: z.string().nullable(), // 当前分支名；detached 为 null
  upstream: z.string().nullable(),
  totalLoaded: z.number().int(),    // = skip + commits.length，下一页 skip 用
});
export const gitCommitFilesInputSchema = z.object({
  conversationId: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{4,64}$/i),
  parent: z.string().regex(/^[0-9a-f]{4,64}$/i).nullable().optional(), // null = 根提交
});
export const gitCommitFileSchema = z.object({
  path: z.string(),              // workdir 相对路径 / `/` 分隔
  originalPath: z.string().nullable(),
  status: gitFileStatusSchema,   // 复用现有 enum（M/A/D/R 覆盖；可加 T→modified 或新增 typeChanged）
});
export const gitCommitFilesResultSchema = z.object({ files: z.array(gitCommitFileSchema) });
export const gitCommitDiffInputSchema = z.object({
  conversationId: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{4,64}$/i),
  parent: z.string().regex(/^[0-9a-f]{4,64}$/i).nullable().optional(),
  path: z.string().min(1).max(4096),
  originalPath: z.string().min(1).max(4096).nullable().optional(),
});
// 复用 GitDiffResult；或让 git.diff 输入增加 scope 字段保持旧调用兼容
```

RPC 注册（`packages/shared/src/rpc/methods.ts` / `packages/core/src/rpc/bindings.ts`）：
- `git.log`: `{ conversationId, limit? (默认 50，max 100/200), skip? (max 2000 或 5000), refs?: string[] | null (null = auto = current+upstream), scope?: 'auto'|'all' }` → `GitLogResult`。
- `git.commitFiles`: 上述输入 → `GitCommitFilesResult`；读取命令 `git diff --raw --numstat --diff-filter=ADMR -z --find-renames=50% <parent>...<commit> -- .`（根提交 `diff-tree --root` 或与空树 diff）；对输出路径做 `stripStatusPrefix` + `normalizeRepoPath` 校验，过滤 workdir 子树外路径。
- `git.commitDiff`: `git diff --no-ext-diff --no-textconv --no-color --unified=3 <parent> <commit> -- <paths>`（根提交用空树 hash `4b825dc642cb6eb9a060e54bf8d69288fbee4904` 或 `git show --format= ...`）；同样走 `GIT_OPTIONAL_LOCKS=0`、超时/大小上限/二进制检测。

**core 实现注意点**（在 `git-workspace.ts` 扩展）：
- 所有新命令沿用 `runGit` 的 env 清理（删 `GIT_DIR` 等）、`GIT_TERMINAL_PROMPT=0`、`GIT_LITERAL_PATHSPECS=1`、argv 数组、禁止 pager（`git --no-pager` 或 `-c core.pager=cat`）、UTF-8 输出强制（`-c i18n.logOutputEncoding=UTF-8`）。
- `git log` 用 `--format=%H%n%aN%n%aE%n%at%n%ct%n%P%n%D%n%B` + `-z`；`%D` 解析：逗号分隔，`HEAD -> refs/heads/main`（current 本地分支且 isCurrent）、`refs/heads/...`、`refs/remotes/...`（跳过 `refs/remotes/*/HEAD`）、`tag: refs/tags/...`；对 ref 名排序（heads → remotes → tags，再字典序）。`--shortstat` 可选（每提交多一次 diff 统计开销；若做 hover 统计可打开，若性能敏感可置 `stats:null` 首版省略；VS Code 是默认打开的）。
- `slice`/`skip` 上限防止无限加载；读取失败（空仓库 `fatal: your current branch ... does not have any commits yet`、`unknown revision`）按空列表处理；超时 20s；stdout 上限（如 4MB，超限截断并置 hasMore=false/truncated）。
- `-- <pathspec>` 加不加见 §4.6 作用域决策；若限定子树需保留 `-- .` 并在 `cwd` workdir 下运行。注意 `git log -- .` 会随路径过滤提交，但 commit 本身仍可影响子树外文件；`commitFiles` 与 `commitDiff` 也必须加同样的 `-- .` 过滤，避免展开出现 subtree 外路径。
- `refs` 参数化：不要把用户传入 ref 直接拼进 shell（无 shell 已安全），但需拒绝以 `-` 开头或含 NUL/换行的 ref 名（防止参数注入 `--exec` 等；用 `--stdin` 时逐行写入并校验 ref 格式 `^refs/` 或来自服务端解析）；`limit`/`skip` 用 zod int 范围约束。

#### B. 本地写操作（仅本地桌面；团队端 deny/隐藏）

```ts
// 输入均附 conversationId，表示对绑定 workdir 的修改
git.stage   { conversationId, paths: string[] (1..500), update?: boolean }  // git add [--update] -- <paths>
git.unstage { conversationId, paths: string[] }                               // git restore --staged -- <paths>（unborn HEAD 回退 git rm --cached -- <paths>）
git.discard { conversationId, paths: string[] }                               // 仅 tracked 工作区修改：git restore --worktree -- <paths>（或 git checkout -- <paths>）；untracked 首版拒绝
git.commit  { conversationId, message: string (1..10000), stageAll?: boolean, amend?: boolean? }
            // git commit --quiet --file - （message 走 stdin）；stageAll 先 git add --all -- . 再提交
            // 返回 { commitHash: string, subject: string } 或沿现有错误结构抛 AppError
```

- 都复用现有 `normalizeRepoPath` 做逐路径校验（拒绝绝对路径、`..`、NUL、空段、盘符）；`paths` 上限（如 500 条）和总长度上限，避免命令行过长；单次写操作通过 core 侧 per-workdir 互斥/队列串行化（防止并发 stage/commit 争抢 index.lock）；写操作前检查 workdir 存在且仍是 git repo；写失败把 git stderr 关键行映射成错误（`GIT_HOOK_FAILED` / `GIT_COMMIT_FAILED` / `GIT_EMPTY_MESSAGE` / `GIT_CONFLICT` / `GIT_LOCKED` 等），不向前端泄漏绝对路径以外的环境信息；不记录 commit message 原文到日志（避免敏感内容落日志）。
- `git.stage` 对 untracked 文件会触发 git clean/smudge filter（仓库配置可执行命令）——这是本地用户自己的仓库与 VS Code 一致；**绝不能对 team 工作区开放写操作**（见 6.6）。
- 提交默认只提交暂存区（`stageAll` 仅当用户明确点 `Commit All` 或在「无暂存但有待提交更改」确认框点确认时设置）；禁止 `--no-verify`、不执行外部 hook 以外的网络命令；`git commit` 走用户 git 配置（user.name/email/hooks）是预期行为；不自动 push。
- 提交成功后由 core 返回新 commit hash，前端重新拉 `git.status` 与 `git.log` 第一页；`git.diff` / commitDiff 等原有 diff 渲染不变。
- Discard 未跟踪文件：**首版不做**（需要 Trash 能力：Node core 可引入 `trash` 或在 Electron main 用 `shell.trashItem`；不能静默永久删除）。若产品必须支持，需要显式确认「移到废纸篓」并在 RPC 返回前完成 trash 操作，失败不得回退为永久删除。

#### C. 可选：`git.status` 扩展字段

- 可加 `repoRoot`、`currentBranch` 等只读信息（现有 `branch/head/detached/upstream/ahead/behind` 已够 commit placeholder；Graph 的 ref 信息从 log 的 `%D` 可解析，不必改 status）。
- 若需要区分 staged+unstaged 同一文件的两条记录（现有已分别给出 `staged` true/false 两条），前端分组已有；建议在 `gitStatusBadge` 增加 `T` 与 `ignored`（如果展示 ignored）。冲突仍归 Merge Changes。

### 6.5 UI 组件拆分与状态（适配 Svelte 5 / 现有 store 架构）

建议拆分（不强制文件名，但职责要清）：

- `BotGitTab.svelte`：外壳，读取 current conversation/workdir，负责 `git.status` 轮询 + 写操作编排 + 事件分发；不再负责文件行渲染。
- `GitChangesView.svelte`：Changes 视图（标题栏 actions + CommitBox + 分组列表 + 空/加载/错误状态）。
- `GitCommitBox.svelte`：输入框（`<textarea>` 或轻量 contenteditable；要实现 1~10 行自动增高 + `⌘/Ctrl+Enter` + IME 组字保护：监听 `compositionstart/end`，`keydown` 时 `isComposing || keyCode === 229` 不提交；`Shift+Enter` 换行（默认 Enter 换行；只有 ⌘/Ctrl+Enter 提交）+ 主按钮与下拉菜单 + 提交中/错误提示。**草稿状态放在 BotGitTab 层（按 conversationId），不能被 4s status 轮询或 group 重新渲染清空**。
- `GitResourceGroup.svelte`：分组头（twistie、label、count、hover/focus 操作按钮）+ 子列表；用 `<ul>/<li>` 或 ARIA tree。
- `GitFileRow.svelte`：文件图标（按扩展名映射 lucide）、名称/目录（尾部省略，`title` 全路径 + 状态文案）、状态字母 badge、hover 行内按钮、右键菜单触发器（ContextMenu 组件，如现有 shadcn/bits-ui drop-down 可复用；检查现有 UI 库菜单组件）。
- `GitGraphView.svelte` + `git-graph.ts`：Graph 标题栏（分支过滤器、刷新、展开/折叠）+ 列表（提交行 + 展开文件行 + load more）。`git-graph.ts` 纯函数：`buildGraphRows(commits, colorState)`（移植 VS Code 算法、可单测）、`renderLaneSvg(row)` 或返回几何数据由 Svelte 渲染 SVG。**跨页状态**：维护 `laneState`（上一页最后的 outputSwimlanes、colorIndex、nextColorIndex）或在追加页后重新计算全部行（提交数 ≤ 数百时简单可靠；重建时保留每行颜色一致，避免翻页颜色跳变——重算时颜色分配从第一页按相同确定性算法推进，结果与增量一致）。
- `GitDiffView.svelte`：`GitDiffTarget` 扩展为联合类型：`{ kind: 'status', staged, path, originalPath, status }` 或 `{ kind: 'commit', commit, parent, path, originalPath, status }`；`ChatsArea.svelte` 的 key 和标题/scope 标签（已暂存/未暂存/提交 hash 短码）相应扩展；`.git.diff` 或 `git.commitDiff` 按 kind 调用。
- 状态清单（Svelte `$state`）：
  - 全局：`status | null`、`statusLoading`、`statusError`、`statusRefreshing`（轻量）、`writeBusy`（`'stageAll' | 'commit' | null` 或按操作 key）、`writeError`；
  - commit：`messageDraft`（按 conversationId+workdir 持久化可选 localStorage）、`committing`、`showNoStagedConfirm`、`showDiscardConfirm`（带 paths / 类型）；
  - changes：`collapsed: {merge,staged,changes}`（建议 localStorage 持久化）、`selectedPath?`（可选）；
  - graph：`commits[]`、`graphLoaded`、`graphLoading`、`graphLoadingMore`、`graphHasMore`、`graphError`、`graphFilter: 'auto' | 'all' | refs[]`、`expanded: Set<hash>`、`commitFiles: Map<hash, files[]>`、`loadingFiles: Set<hash>`、`graphStale`；
  - seq guards：沿用当前 `loadSeq` 模式（status 与 graph 分开 seq，避免轮询与写后刷新互相覆盖）。
- 刷新策略：本地写操作后立即刷新 status + graph 第一页（或乐观更新 status）；status 轮询 4s 保留（仅 status，不重拉 graph）；graph 仅在挂载、手动刷新、提交成功、分支/过滤变化、窗口重新聚焦时刷新（避免每 4s 重算 SVG）；`document.visibilityState === 'hidden'` 跳过（沿用）。刷新过程中**不要卸载** `GitChangesView`/`GitCommitBox`/`GitGraphView`，用 loading 覆盖层/局部更新，保持输入焦点与滚动位置。
- 点击文件行：沿用现有「主区 `GitDiffView`」交互（窄屏/抽屉先收起 overlay 的逻辑保留在 `openEntry`/`openCommitFile` 中）；Graph 点击提交行先原地展开文件（不跳主区），点击文件行再开主区 diff；`Esc` 由 `GitDiffView` 现有 escape layer 处理。

### 6.6 团队版安全降级与权限

现状与约束：
- 团队端点 `apps/team-server` 的 `method-policy.ts` 对 `APP_METHODS` **逐一穷尽分类**（`satisfies Record<AppMethodName, MethodRule>`，新增 RPC 不分类会编译失败；运行时枚举测试二次兜底）；当前 `git.status`、`git.diff` 都是 `guarded('conversation')`，即团队成员经会话可见性校验后可调用只读工作区视图；`workdirs.*` 写操作（如 `workdirs.revert`）一律 `denyWorkdirPick`，注释明确「写宿主文件系统超出团队契约」。`teams` 的工作目录位于服务器宿主文件系统，成员没有直接写权限。
- 因此：
  1. **只读扩展（Graph）**：如团队端需要 Graph 视图，将 `git.log` / `git.commitFiles` / `git.commitDiff` 一并注册进 `APP_METHODS` 与 `METHOD_POLICY` 为 `guarded('conversation')`（与 `git.status`/`git.diff` 相同 resolver），并确保输出路径严格限定在 workdir 子树内、不泄漏 workdir 之外的仓库路径/提交（§4.6 方案 A）。
  2. **写 RPC 不对团队开放**：`git.stage` / `git.unstage` / `git.discard` / `git.commit` 若存在于 core 绑定中，团队 `METHOD_POLICY` 必须显式 `deny(...)`（理由：写宿主文件系统 / 执行仓库钩子超出团队契约；不要给 surface，避免 UI 隐藏依赖）；或者更彻底：仅在桌面本地 core 进程注册这些 RPC 的 binding，不下发到 team-server 的 app method 列表。两者取其一都要配合**渲染层不作为安全边界**：桌面端在 `teamConversation`（`teamContext.active || chat.currentSource !== 'local'`，RightPanel 已有该派生值）下：
     - 隐藏或禁用 Commit 输入框/按钮与所有写操作（Stage/Unstage/Discard/Commit/Discard All/Stage All）；
     - 可在 Commit 区位置显示一行只读提示（如「团队会话：Git 为只读」），或直接不渲染 Commit 区（更像 VS Code 的只读模式；建议保留一个低调的只读 badge，避免用户疑惑为什么没有提交框）；
     - Graph 保留只读浏览（如果团队端启用了只读 RPC），不显示 Fetch/Pull/Push/Publish 等动作。
  3. **未来若团队要开放写操作**：需要单独设计决策与安全评估——显式 `member-guarded` resolver（如仅会话 lead / bot owner 可写）、审计日志、禁止 hook 执行或受限 hook 环境、路径沙箱、并发锁与回滚策略；这不是本轮范围，本报告建议保持只读。
- 本地桌面写操作安全：
  - 仅当 `conversation` 绑定的是本机 core workdir（非 team）才允许；`conversation.readOnly`（如只读会话）也应禁用写操作（RightPanel 详情已有 `disabled={conversation.readOnly}` 模式可参考）。
  - 所有 RPC 输入做 zod 校验（路径、数量、消息长度）和现有路径作用域归一化；core 侧对每 workdir 写操作串行；写前探测仓库；失败返回结构化错误；不在日志/审计/响应中输出用户消息之外的环境变量、凭据；commit 消息通过 stdin 传递而非 argv（避免 `ps` 泄漏与参数注入）。
  - Discard 必须前端模态确认 + core 只接受 tracked 路径（若未来支持 untracked 删除，必须 Trash 且 core 不静默永久删）；禁止 amend/undo 的首版设计避免改写历史。
  - 团队端 UI 隐藏之外，服务端 method-policy 拒绝是最终防线；写 RPC 在团队端被直接调用时必须返回统一 `FORBIDDEN`/`METHOD_DENIED` 而非静默 200。

### 6.7 明确不做（写入设计方案，避免范围蔓延）

- Copilot / AI：Generate Commit Message、AI co-author trailer、Code Review、Chat 上下文添加提交。
- 多仓库、Repositories 视图、多 provider、Worktree、Submodule。
- 远端：Clone、Fetch、Pull、Push、Sync、Publish、Remote 管理、force push、Pull Request。
- 分支/标签/Stash 管理、Checkout/Compare/Cherry-Pick/Revert/Reset（Graph 首版只读浏览 + 复制 hash；若以后加写操作需独立评审）。
- Merge Editor、行级/选区级暂存/撤销、在编辑器内 gutter 操作、编辑器 tab 模型。
- 完整 VS Code 状态栏/活动栏集成、命令面板、背景自动 fetch、自动 gc、多光标输入框全量特性（KepCup 用 textarea 实现最小多行 + IME 合规即可）。
- Commit signing / no-verify / diagnostics hook / branch protection / 空提交 / amend / undo 首版。
- 树视图文件夹压缩、拖拽暂存、结构 diff（P2 以后按需）。

### 6.8 测试与验收建议（沿用仓库测试约定，先定向后全量）

- **shared 契约单测**（`packages/shared/test/unit/git-contracts.test.ts` 扩展）：新 RPC schema 注册、边界值（limit/skip 上下限、路径拒绝、message 长度、ref 校验）。
- **core 集成测试**（`packages/core/test/integration/git-workspace.test.ts` 扩展，使用临时 git 仓库，参考现有测试写法）：
  - `git.log`：普通线性历史、merge 分支多父、rename/decorate refs 解析、root commit、空仓库返回空、分页 skip/limit、workdir 子目录作用域、超时/非仓库错误码、refs 过滤（Auto vs All）、snapshot 输出顺序为 `--topo-order` 稳定；
  - `git.commitFiles` / `git.commitDiff`：A/M/D/R 状态、根提交、二进制、重命名、路径越界拒绝（`../`、绝对路径、指向 workdir 外路径被过滤）；
  - 写 RPC：stage/unstage（含 unborn HEAD）、discard 仅限 tracked 且保留 staged 更改、commit 成功清空 staged/失败保留状态、无 staged 时 stageAll 路径、并发写串行/Lock 错误、用户无 user.name 的错误映射、钩子失败 stderr 截断、消息通过 stdin（带特殊字符/多行/UTF-8）。测试时用 env 临时隔离 `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_NOSYSTEM` 与显式 `-c user.name/email` 或临时 HOME；不要依赖本机 git 配置。
- **team-server**（闭源目录测试）：method-policy 分类覆盖测试（新方法要么 deny 要么 guarded；运行时枚举）、成员调用写 RPC 被拒、只读 Graph RPC 的会话权限校验（不存在/非成员会话 → NOT_FOUND/FORBIDDEN）。当前 `apps/team-server` 为私有嵌套仓，公开 CI 不依赖它（按 AGENTS.md 规则，在私有仓内提交对应改动）。
- **renderer 组件测试**（`vitest` + Svelte，如现有 `git-tab.test.ts` / `.svelte.test.ts` 风格）：
  - `git-tab.ts` 纯函数：状态字母/语义 class（改为 token class 后测试映射）、分组（同文件双组、conflict）、`commitPlaceholder(branch, detachedSha, isMac)`；
  - `git-graph.ts` 纯函数：线性/分叉/合并/多父/HEAD/incoming-outgoing 的泳道快照（输入 commits 序列 → 期望 lanes/节点/颜色索引）；颜色跨页一致；空/单提交；
  - CommitBox：placeholder 精确文案（`Message (⌘Enter to commit on "v0.6.21")` / detached 8 位 SHA / 无分支），空消息/无更改/提交中 disabled，Cmd/Ctrl+Enter 在 IME composition 下不触发，提交中只读，成功后清空失败保留，下拉菜单项与行为；
  - FileRow/Group：hover/focus 显示操作、状态徽标 aria-label、discard 确认框文案与取消路径；
  - Graph：点击提交展开/收起（懒加载一次）、点击文件触发主区 diff（mock `gitDiff` store）、Load More 追加、分支过滤切换、复制 hash；
  - 团队会话下 CommitBox/写按钮不存在或 disabled 且不调用写 RPC；
  - 截图/视觉回归：可借助浏览器/截图工具（或组件测试快照）检查暗/亮色下状态色与 Graph 渲染；确保文字对比度与 22px 行高。

---

## 7. 主要来源列表

### 7.1 VS Code 源码（`microsoft/vscode` `main` @ `7335cdc8ca08685c112a032303d5e09799ff48f4`，2026-12-15 读取）

SCM 工作台视图：
- [`src/vs/workbench/contrib/scm/browser/scmViewPane.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scmViewPane.ts)（视图树、输入/按钮/分组/资源渲染、菜单、动作、可访问性、排序、点击行为）
- [`src/vs/workbench/contrib/scm/browser/scmViewPaneContainer.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scmViewPaneContainer.ts)
- [`src/vs/workbench/contrib/scm/browser/scm.contribution.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scm.contribution.ts)（视图注册、`scm.*` 配置、键位 `scm.acceptInput` 等）
- [`src/vs/workbench/contrib/scm/browser/scmInput.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scmInput.ts)（Monaco 输入控件、placeholder、校验、工具栏）
- [`src/vs/workbench/contrib/scm/browser/menus.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/menus.ts)
- [`src/vs/workbench/contrib/scm/browser/scmRepositoryRenderer.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scmRepositoryRenderer.ts)
- [`src/vs/workbench/contrib/scm/browser/util.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/util.ts)
- [`src/vs/workbench/contrib/scm/browser/scmHistoryViewPane.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scmHistoryViewPane.ts)（Graph 视图、工具栏、过滤、分页、上下文菜单、展开）
- [`src/vs/workbench/contrib/scm/browser/scmHistory.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scmHistory.ts)（泳道算法、SVG 节点/颜色、refs 排序、hover 内容）
- [`src/vs/workbench/contrib/scm/browser/media/scm.css`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/media/scm.css)（行高、字号、间距、颜色、Graph/徽标样式）
- [`src/vs/workbench/contrib/scm/common/scm.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/common/scm.ts)
- [`src/vs/workbench/contrib/scm/common/history.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/common/history.ts)
- [`src/vs/workbench/contrib/scm/browser/scmAccessibilityHelp.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/contrib/scm/browser/scmAccessibilityHelp.ts)
- [`src/vs/workbench/browser/labels.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/browser/labels.ts)（文件名/目录 description、tooltip、装饰）
- [`src/vs/base/browser/ui/iconLabel/iconlabel.css`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/base/browser/ui/iconLabel/iconlabel.css)（description/徽标排版）
- [`src/vs/workbench/api/common/extHostSCM.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/api/common/extHostSCM.ts) 与 [`src/vs/workbench/api/browser/mainThreadSCM.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/src/vs/workbench/api/browser/mainThreadSCM.ts)（`hideWhenEmpty`）

内置 Git 扩展：
- [`extensions/git/package.json`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/package.json) / [`package.nls.json`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/package.nls.json)（命令、菜单、键位、配置默认值、颜色默认值）
- [`extensions/git/src/sourceControl.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/sourceControl.ts)（分组、placeholder、输入使能、countBadge、statusBar/actionButton 绑定）
- [`extensions/git/src/repository.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/repository.ts)（状态分组/图标/颜色、ResourceCommandResolver、commit/revert/clean、commit 清理、日志入口）
- [`extensions/git/src/commands.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/commands.ts)（commit/smartCommit、stage/unstage/discard 确认文案、viewChanges、graph 命令、命令错误处理）
- [`extensions/git/src/git.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/git.ts)（git log/diff/commit 参数、COMMIT_FORMAT、解析器、commit 错误处理）
- [`extensions/git/src/historyProvider.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/historyProvider.ts)（history items/refs/changes、分页、refs 解析与排序）
- [`extensions/git/src/actionButton.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/actionButton.ts)（蓝按钮状态机、enabled 条件、smart commit 判定）
- [`extensions/git/src/postCommitCommands.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/postCommitCommands.ts)（下拉菜单、Commit & Push/Sync、postCommitCommand 记忆）
- [`extensions/git/src/hover.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/hover.ts) 与 [`historyItemDetailsProvider.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/historyItemDetailsProvider.ts)（提交 hover 卡片内容）
- [`extensions/git/src/decorationProvider.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/decorationProvider.ts)、[`icons.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/icons.ts)、[`statusbar.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/statusbar.ts)、[`main.ts`](https://github.com/microsoft/vscode/blob/7335cdc8ca08685c112a032303d5e09799ff48f4/extensions/git/src/main.ts)

### 7.2 官方文档与发布说明

- [Source control in VS Code（Overview）](https://code.visualstudio.com/docs/sourcecontrol/overview)
- [Staging and committing changes](https://code.visualstudio.com/docs/sourcecontrol/staging-commits)（Changes/Staged Changes、同文件双列表、hover + 行内操作、Commit 按钮、Amend、Undo Last Commit、Discard 语义、COMMIT_EDITMSG 编辑器、Generate Commit Message）
- [View source control history](https://code.visualstudio.com/docs/sourcecontrol/history)（Source Control Graph：选择提交展开文件、选文件开 diff、右键 Open Changes 多文件 diff、Compare with...、Cherry Pick、Checkout Detached、Incoming/Outgoing、Graph 配置）
- [VS Code v1.101 release notes — Source control history item details](https://code.visualstudio.com/updates/v1_101)（选择 Graph 项显示变更文件、hover Open Changes、树/列表视图、Open File）
- [VS Code v1.106 release notes — Source control](https://code.visualstudio.com/updates/v1_106)（Incoming/Outgoing Changes 节点、Compare with...、Repositories selection mode）
- [VS Code v1.92 release notes — Incoming/Outgoing changes graph](https://code.visualstudio.com/updates/v1_92)
- PR/Issue（背景与演进）：
  - [microsoft/vscode#226250 — SCM - Source Control Graph view](https://github.com/microsoft/vscode/pull/226250)
  - [microsoft/vscode#222229 — SCM - enable history graph by default](https://github.com/microsoft/vscode/pull/222229)
  - [microsoft/vscode#185269 — SCM history provider API](https://github.com/microsoft/vscode/issues/185269)

### 7.3 KepCup 本地对照文件（只读查看，未修改）

- `apps/desktop/src/renderer/src/lib/features/right-panel/BotGitTab.svelte`
- `apps/desktop/src/renderer/src/lib/features/right-panel/git-tab.ts`
- `apps/desktop/src/renderer/src/lib/features/right-panel/RightPanel.svelte`
- `apps/desktop/src/renderer/src/lib/features/git/GitDiffView.svelte` / `GitDiffContent.svelte`
- `packages/shared/src/domain/git.ts`、`packages/shared/src/rpc/methods.ts`
- `packages/core/src/workdir/git-workspace.ts`、`packages/core/src/rpc/bindings.ts`
- `apps/team-server/server/src/policy/method-policy.ts`（闭源嵌套仓，仅本地只读查阅）
- `docs/design/56-task-steering-and-bot-detail-tabs.md` §2.4
