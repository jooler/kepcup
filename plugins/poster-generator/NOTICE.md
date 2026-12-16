# NOTICE

本插件（`io.kepcup/poster-generator`）由 KepCup 维护。0.4 起不调用任何远端生成服务，也不包含
poster_generator 的账号、接口或素材。

## 移植自 poster_generator 的代码与文本

以下内容从 poster_generator（commit `3519ec1`）逐字移植，仅在 import 路径、类型擦除与接线层
做了必要改动，版权归 poster_generator 权利人所有：

| 本插件路径 | 上游路径 | 内容 |
|---|---|---|
| `src/vendor/html-doc/` | `packages/html-doc/src/` | HTML DSL 解析 / 消毒 / 规范化 / 校验 / 序列化 |
| `src/vendor/design/guide.js` | `apps/server/src/ai/design/guide.ts` | 海报设计指南 v2（`POSTER_GUIDE`） |
| `src/vendor/design/directions.js` | `apps/server/src/ai/design/directions.ts` | 10 个风格方向库与确定性发牌 |
| `src/vendor/design/size-guide.js` | `apps/server/src/ai/design/size-guide.ts` | 尺寸预算 |
| `src/vendor/design/lint.js` + `lint/` | `apps/server/src/ai/design/lint.ts` + `lint/` | 确定性设计 lint |
| `src/vendor/design/fonts.js` | `packages/fonts/src/index.ts` | 内置字体注册表（以上游 23 款为基础，本仓库补充 6 款 OFL 字体；移除运行时不再使用的 `cssSources` CDN 字段） |
| `src/guidance/prompt-spec.js` | `apps/server/src/ai/prompt.ts` | `SYSTEM_SPEC` / `LAYOUT_RULES` 文本 |
| `src/lib/poster.js` 中的 AI 规则 | `apps/server/src/ai/pipeline.ts` | 元素上限 / 无图片 / 字体硬校验 |
| `assets/fonts/` | `apps/editor/public/fonts/file/fonts/` | 上游 23 款字体的 CSS 与 woff2 分片（构建产物）；另补充 6 款来自 Fontsource / `@free-fonts` 的 OFL 字体资产 |

`src/vendor/parse5.mjs` 是 parse5 7.3.0 的打包（MIT License，Copyright 2013-2019 Ivan Nikulin），
随本仓库 workspace 依赖打包，用于 DSL 解析。

## 设计指导的第三方思想来源

poster_generator 的设计指导文本与方向库综合参考了以下公开设计 skill 的通用原则，并按中文固定
画布海报口径全部重写；未逐字复制任何 skill 的文本、示例、图片或脚本：

1. Hallmark v2（https://github.com/nutlope/hallmark）
   MIT License · Copyright (c) 2026 Hallmark contributors
   参考：反 AI 味清单、方向发牌、镜像测试、一屏一主张。
2. Anthropic frontend-design / canvas-design（https://github.com/anthropics/skills）
   Apache License 2.0 · Copyright Anthropic PBC
   参考：设计先扎根主题、字体承担性格、结构装置要编码信息、避免默认审美。
3. Superdesign GRAPHIC workflow（https://github.com/superdesigndev/superdesign-skill）
   MIT License · Copyright (c) 2026 Superdesign
   参考：海报 / 封面的版式菜单、文案逐字、风格 + 色板 + 字体角色的简报结构。
4. claude-design（https://github.com/jiji262/claude-design-skill）
   MIT License · Copyright (c) 2026 jiji262
   参考：设计方向顾问、先声明视觉系统再动手、变化要成组。
5. unslop（https://github.com/heydamir/unslop）
   Creative Commons Attribution 4.0 · Copyright (c) Damir Sokolovsky
   参考：一个亮点、安静 chrome、方向五问、克制用色。

上游的完整归属与改编范围见 poster_generator 的 `NOTICE` 与
`docs/10-AI海报设计指导内置方案.md`。

## 内置字体

29 款字体均为 SIL Open Font License 1.1，允许商用、嵌入与再分发，须保留各字体版权声明：
Noto Sans SC / Noto Serif SC / Noto Serif TC、LXGW WenKai、Smiley Sans、ZCOOL KuaiLe /
ZCOOL QingKe HuangYou / ZCOOL XiaoWei、Ma Shan Zheng / Liu Jian Mao Cao / Long Cang /
Zhi Mang Xing、Chiron Hei HK / Huninn / Iansui、Bebas Neue / Anton / Archivo Black / Oswald /
Playfair Display / Space Grotesk / Inter / Caveat；新增 LXGW Marker Gothic / BaoCanMou HuiTing /
Xiaolai / LXGW 975 Yuan SC（Fontsource / `@free-fonts`）与 Bungee / Alfa Slab One（Fontsource）。

字体文件随插件分发（内嵌 MCPB）：每个 `assets/fonts/<id>/<version>/` 含 CSS 与 woff2；OFL 全文与汇总归属文件在 `assets/fonts/OFL.txt` 与 `assets/fonts/LICENSES.txt`，
运行时只从插件本地静态服务器加载，不访问 CDN。逐字体版权与许可链接见
poster_generator 的 `packages/fonts` 与 OFL 全文
https://openfontlicense.org/open-font-license-official-text/

## 渲染

截图使用 KepCup 桌面端自带的 Electron 浏览器：插件启动本机回环静态服务器，桌面主进程的
`render bridge` 用隐藏 `BrowserWindow` + CDP 精确视口截图，返回 PNG。插件不捆绑浏览器、
不启动用户系统 Chrome / Edge，也不修改浏览器配置；临时 HTML 与字体由插件进程提供，渲染完成后
关闭服务器。
