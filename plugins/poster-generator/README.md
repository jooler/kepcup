# 海报生成

让 Bot **直接设计**封面、海报与社交媒体配图：插件内置 poster_generator 多轮迭代出来的完整设计
指导，Bot 在任务 Loop 内按指导写出 HTML，插件做确定性校验，并用 **KepCup 应用自带的 Electron
浏览器**渲染成 PNG；图片与**自带字体的自包含 HTML** 保存在 Bot 的 Home 目录。

- **不调用远端服务、不需要登录、不需要 API Key、不需要添加账号或填写配置**：设计由当前 Bot 的
  模型完成；
- **不依赖用户系统里的 Chrome / Edge**：渲染走桌面主进程的隐藏 `BrowserWindow`，插件只向本机
  回环渲染桥提交页面；
- **字体随插件内置**：23 款 SIL OFL 字体全部打包，本地加载，不访问 CDN；
- 生成指导来自 poster_generator 的生成管线（判断优先级、10 个风格方向、中文排版、色板、
  图形语言、文案纪律、反套路、自检、DSL、确定性 lint），完整移植、逐字保留；
- 指导按**渐进披露**组织：SKILL.md 与 `poster_context` 只给标题 + 摘要 + 何时读，Bot 按需用
  `poster_guide`（或直接读技能目录的 references）取详情；
- 每个方向 / 尺寸 / 字体都有确定性数据，**同一主题同一输入得到同一方向**。

## 与 0.3 的区别

| | 0.3（旧） | 0.4（本版） |
|---|---|---|
| 账号 / 配置 | 需要添加条目，配置目录、浏览器、尺寸、倍率、严格模式、字体源 | **没有账号与配置**；插件添加到 Bot 即全部可用 |
| 保存位置 | `~/Pictures/KepCup/海报`（可配置） | `{Bot Home}/generator/plugins/poster-generator` |
| 浏览器 | 用户系统 Chrome / Edge / Chromium | KepCup 应用自带的 Electron 浏览器 |
| 字体 | fontsource CDN（可关） | 23 款 OFL 字体随插件打包，本地加载 |
| 字体源 | `jsdelivr` / `none` | 无选项；不再访问 CDN |
| 严格模式 | 可开 / 可关 | 固定关闭；对比度 / 安全区只报 warning，用户视觉验收 |
| 保存 HTML | 规范化 HTML + CDN 字体链接 | 规范化 HTML + 实际用到的字体 **data URL 内嵌** |
| 默认尺寸 | 固定 `xhs-vertical` | 不设默认：Bot 按对话上下文判断，判断不了就问用户 |

## 安装与使用

1. 在扩展中心安装本插件。
2. 到 Bot 详情展开插件卡片，**添加 / 启用**插件。没有账号、没有实例、没有设置表单。
3. 让 Bot 生成封面 / 海报即可。第一次调用工具时，Bot 会把系统提示 `<bot_home>` 里的 path
   作为 `bot_home` 传给插件；插件在其中创建：

```text
{bot_home}/generator/plugins/poster-generator/
```

> 运行环境要求 Node ≥ 22.19；渲染需要 **KepCup 0.6.18+** 的 **render bridge**（见
> `apps/desktop/src/main/render-bridge.ts`）。应用与插件都不使用系统浏览器。

## Bot 怎么用

插件提供 1 个技能 + 6 个工具：

| 工具 | 作用 |
|---|---|
| `poster_context` | Bot Home 输出目录、应用内置渲染桥、内置字体包、最近海报、指导索引 |
| `poster_brief` | 按主题 / 风格 / 用途确定性发方向卡，返回完整生成简报 |
| `poster_guide` | 按需读指导章节 / 方向卡 / 完整指南 |
| `render_poster` | 校验 + 应用内置浏览器渲染 PNG + 保存自带字体的 HTML；返回图片与路径 |
| `list_posters` | 列出 Bot Home 输出目录里的海报 |
| `get_poster` | 按 id / 文件名 / 路径取回图片 |

典型流程：

1. 用户说要封面 / 海报 / 配图，Bot 先确认主题、必须出现的文案与事实、风格或禁用项、用途、尺寸；
   用户没说尺寸时按用途判断，判断不了就**询问用户**；
2. `poster_brief`：拿到方向卡、尺寸预算、字体目录、输出规范和指导索引；
3. `poster_guide`：只读需要的章节（写 HTML 前至少读 `dsl`，建议读 `layout` / `typography` /
   `color` / `review`；换方向时读 `directions` 或单张方向卡）；
4. 写完整 HTML（元素 ≤30、≤64KB、无图片、只用白名单字体）；
5. `render_poster`（传 `bot_home`）：结构错误按清单修正；对比度 / 安全区 warning 交给用户视觉验收；
6. 交付图片；后续要改文案时，用保存的 HTML 改完再渲染。

## 尺寸、倍率与严格模式

- **尺寸**：不设固定默认。`poster_brief` 会先从 `purpose` 推断（公众号 / 视频 / 小红书 / 方形 /
  文章），推断不了就返回尺寸表并要求先问用户；`render_poster` 省略尺寸时直接读 HTML stage 的
  `data-width` / `data-height`。
- **倍率**：固定默认 1x，不询问。只有用户明确要求高清 / 2x 时，Bot 才在 `render_poster` 里传
  `scale: 2`（或 3）。
- **严格模式**：固定关闭。对比度、安全区等设计 lint 只作为 warning 返回；结构、字体、元素数、
  尺寸不一致等 DSL 硬错误仍阻塞。

## 渲染与字体

- 插件启动一个 `127.0.0.1` 静态服务器，提供 HTML 与打包字体；桌面主进程的渲染桥用隐藏
  `BrowserWindow` + CDP 精确视口截图，倍率由 `Emulation.setDeviceMetricsOverride` 控制。
- 渲染桥只监听回环地址，使用 0600 描述文件里的 32 字节 token，拒绝非回环页面、非回环请求与
  非预期 Host；渲染使用独立的内存 session，禁止权限请求与非回环网络。
- 文档里的 `<link rel="stylesheet" href="/fonts/css?ids=...">` 会被替换为插件内置字体包生成的
  本地 CSS；**不要写 Google Fonts / fontsource 外链**。
- 保存的 HTML 是规范化版本，并把本次实际用到的字体以 base64 `data:font/woff2` 内嵌；离线打开
  或导入编辑器都能保持字形。字体总量较大时（超过约 24MB）只内嵌本次文案用到的 unicode-range
  分片，并返回 warning；大幅新增文字后重新渲染即可补齐。

## 图片保存在哪里

```text
{bot_home}/generator/plugins/poster-generator/
年夜饭-20261213-152509.png        # 图片
年夜饭-20261213-152509.html       # 自带字体的自包含 HTML
年夜饭-20261213-152509.png.json   # 元数据：标题、方向、尺寸、倍率、字体、渲染器、警告
```

- 卸载插件**不会**删除这些文件；它们属于 Bot 的 Home。
- `list_posters` / `get_poster` 按元数据索引；也可以直接在 Finder / 资源管理器里用。

## 生成指导（完整移植 + 渐进披露）

指导的判断优先级写在技能与简报最前面：

1. **用户明确要求是第一权重**（文案、事实、风格、品牌色、必须出现 / 禁止出现的元素）；
2. **用户内容的适用性是第二权重**（主题、受众、用途、媒介）；
3. 在这个前提下，选择合适的指导做参考，并在其基础上细化、优化。要偏离默认审美，理由必须
   是内容或用户要求，而不是“更安全 / 更省事”。

指导索引（`poster_guide` / `skills/poster-design/references/`）：

| id | 标题 | 读什么 |
|---|---|---|
| `judgment` | 判断优先级与先定一件事 | 一句话主张、受众、语气、资产盘点、签名 |
| `layout` | 版式骨架与构图 | 六种骨架、主轴、层级、留白、主视觉、安全区 |
| `typography` | 中文排版 | 字族 / 字重 / 字号、行高、字距、断行、标点、中英混排 |
| `color` | 颜色与对比度 | 5–7 角色色板、WCAG、强调色、渐变 / 光斑边界 |
| `graphics` | 图形语言（无图片） | 字体图形、几何、真实数据、材质、版式装置 |
| `copy` | 文案纪律 | 具体名词 + 动作 + 数字、不编事实、禁空话 |
| `anti-patterns` | 反套路清单 | 米色纸 + 陶土红、暗底荧光、卡片堆叠、五段式等 |
| `self-check` | 输出前自检与自由度 | 十步自检、镜像测试、允许偏离的边界 |
| `size` | 尺寸预算 | 6 个预设的字号 / 字数 / 安全区 |
| `fonts` | 字体白名单与选型 | 23 款 OFL 字体的 id / 族名 / 字重 / 气质 / 适合 |
| `dsl` | 输出规范 | HTML 骨架、注解、权威白名单、单位与上限 |
| `review` | 渲染前确定性检查 | 阻塞项与 warning，以及严格模式固定的口径 |
| `directions` | 风格方向库 | 10 个方向的意图、适合、关键词、色板、构图 |

10 个方向：报刊编辑 `editorial`、瑞士网格 `swiss`、暗色信号 `dark-signal`、手写人文 `literary`、
高饱和波普 `pop`、节庆红金 `festive`、清新自然 `fresh`、极简单色 `mono`、数据图谱 `data`、
孔版拼贴 `zine`。方向选择是确定性的：用户点名 > 用户风格词 > 主题（权重 3）/ 用途（权重 2）
命中 > 哈希发牌；用户否定的方向会被剔除。

## 校验与渲染

`render_poster` 先跑与 poster_generator 同源的管线：

```text
完整 HTML → parse → 消毒（标签 / 属性 / CSS 白名单）→ 规范化（注解修复、字体钳制）
 → 结构校验（stage / 尺寸）→ AI 规则（≤30 元素、无 <img>）
 → 字体硬校验（族 / 字重 / 仅拉丁 + 中文 fallback）→ 设计 lint（warning）
 → 应用内置 Electron 浏览器截图 → 保存 PNG + 自包含 HTML + JSON
```

**阻塞项**：缺 stage / 尺寸不一致、元素 >30、HTML >64KB、`<style>` / `<script>` 块、非 `pg-*`
class、`<img>`、非白名单字体、字重不支持、仅拉丁字体用于中文且无 fallback。

**警告项**：对比度、安全区、字族 >2、字重 >3、字号 >3 级、小字字距过大、颜色 >8、纯黑 / 纯白
大面积、紫蓝 / 紫粉 / 青暗渐变、彩色光斑、零偏移发光、卡片套卡片、全文字数超预算、emoji 图标、
文字疑似被遮挡。

## 模型说明（重要）

当前 KepCup 的插件形态（MCPB / 执行型 runtime）**没有向插件开放宿主的模型调用能力**，插件管理
界面也还没有模型选择器字段。因此本插件的设计就是：**由当前 Bot 的模型完成设计**，插件负责指导、
校验、渲染和保存。这带来两个直接结果：

- 不需要配置模型或 API Key，模型就是 Bot 当前使用的模型；
- 插件管理界面里没有“指定另一个模型”的开关。如果确实需要换模型，请在 Bot 设置里切换 Bot 的
  模型，或把插件绑定到使用目标模型的 Bot 上。

这不是本插件的取舍，而是宿主当前的能力边界；未来宿主若开放受控的模型调用通道，`poster_brief` /
`render_poster` 的契约可以保持不变，只在中间增加一次模型调用即可。

## 常见问题

**渲染失败：渲染桥不可用**
确认使用的是 **KepCup 0.6.18+**（包含 render bridge）的桌面端，并且应用正在运行；插件不使用系统 Chrome，所以
安装 Chrome / Edge 不会解决问题。刚升级应用时重启一次。

**保存提示无法确定 Bot Home**
请让 Bot 在工具参数里传 `bot_home`（系统提示 `<bot_home>` 的 path）。本机只有一个 Bot 时插件会
自动推断；多个 Bot 时必须显式传。

**字体看起来不对**
插件只加载内置字体；检查 HTML 的 `font-family` 是否逐字使用字体目录里的族名与字重。保存的 HTML
已经内嵌本次用到的字体，离线打开不会回落到系统字体。

**提示“字族 3 个超过 2 个” / 对比度不足**
这是 warning。指导建议 1–2 个族（最多 3 个）；对比度与安全区由用户视觉验收，插件不会因此阻塞。

**输出目录没有权限**
Bot Home 由应用管理，正常情况下可写；若 bot_home 路径不是 `{KEPCUP_HOME}/bots/<id>/home`，插件
会拒绝写入，防止误写到其他目录。

## 构建与发布

```sh
cd plugins/poster-generator
node scripts/gen-skill.mjs          # 从 src/guidance 生成技能与 references
node build.mjs                      # 生成 server.mjs + 内置字体 + mcp/poster-generator.mcpb（需要系统 zip）
cd ../..
node packages/app-validator/dist/cli.js validate plugins/poster-generator
node packages/app-validator/dist/cli.js pack plugins/poster-generator --out /tmp/poster-generator.kepcup

# 测试（不需要 Chrome / Edge；使用本地假渲染桥）
node --test test/*.test.js
```

- `src/`、`scripts/`、`build.mjs`、`test/`、`package.json`、`mcp/manifest.json` 不进入 `.kepcup`；包里包含
  `.mcpb`（内含 `assets/fonts`）、技能与 references、README / NOTICE。
- 升版本时同步改 `plugin.json`、`mcp/manifest.json`、`package.json` 与 `src/main.js` 的
  `SERVER_VERSION`；`build.mjs` 会检查版本、技能同源、固定 MCPB（无账号 / 配置）与字体资产齐全。
- 指导文本只在 `src/guidance/`（及 `src/vendor/` 的移植源）维护；改完跑 `gen-skill` 再构建。

## 来源与许可

- 生成指导、方向库、字体注册表、html-doc 消毒 / 校验与设计 lint 移植自 poster_generator
  （同一权利人），改动仅在接线与输出层；见 [NOTICE](./NOTICE.md)。
- 23 款字体均为 SIL OFL 1.1，字体文件与许可见 `assets/fonts/`；第三方设计原则的归属
  （Hallmark / Anthropic / Superdesign / claude-design / unslop）见 NOTICE。
- 桌面端 render bridge 是 KepCup 自有代码（`apps/desktop/src/main/render-bridge.ts`）。
