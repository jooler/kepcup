import { BUILTIN_FONTS } from '../vendor/design/fonts.js';

export const REVIEW_GUIDE = `# 渲染前确定性检查（插件会执行，不是建议）

\`render_poster\` 在截图前会跑与远端生成管线同源的消毒 / 校验 / lint。**严格模式固定关闭**：对比度、安全区等设计 lint 只作为 warning 返回，由用户做视觉验收；结构、字体、元素数等 DSL 硬错误仍会阻塞。

## 阻塞项（error）
1. **文档结构**：必须是完整 \`<html>…</html>\`；恰好一个 \`[data-stage]\`；stage 尺寸必须与本次画布一致；元素数 ≤30；HTML ≤64KB。
2. **图片**：本场景禁止 \`<img>\` / 外链图片 / data 图片；视觉用 shape/decor 的 CSS/SVG 表达。
3. **字体**：\`font-family\` 首选族必须在 ${BUILTIN_FONTS.length} 款白名单内；字重必须是该族声明过的字重；仅拉丁字体用于中文时必须追加中文字体 fallback。
4. **stage 边界**：DOM 元素必须放在 stage 容器内（跑到 stage 外的授权外元素是结构错误）；坐标越界 / 安全区不足（左右或上边距 <4%、右缘越过安全区）按 safe-area warning 处理，装饰可出血。

## 警告项（warning，返回给你参考；用户视觉验收）
- **对比度**：纯色背景可计算时，正文与背景 <4.5:1、大字（≥24px 或 ≥18.66px 且 ≥700）<3:1。渐变/图片背景无法静态判定，需要自己确认可读。
- **安全区**：正文元素距左/上边缘 <画布 4%、或右缘超出右侧安全区；装饰可出血。
- 字族 >2、字重 >3、字号 >3 级；小字（≤18px）字距 >0.05em。
- 唯一颜色 >8；纯黑/纯白大面积底色；紫蓝/紫粉/青暗渐变；blur + 彩色径向渐隐的光斑；零偏移彩色发光。
- 卡片套卡片；全文档字数超过该尺寸预算；emoji 当图标（用户原文含 emoji 时，在 \`render_poster\` 传 \`allow_emoji: true\` 放行）。
- 文字疑似被后面的不透明元素遮挡（按估算高度判断，可能有误差）。

## 返回什么
- 成功：MCP content 包含一段 text（标题、PNG 路径、自带字体的 HTML 路径、尺寸、渲染器、方向、warning 清单）和一个 image content block（PNG）。没有 JSON 对象。
- 失败：\`isError: true\` 的 text content（阻塞问题 + 可执行的修正提示）；按清单逐条改，再调用一次。不要重写整份设计，除非错误来自结构。
`;
