import {
  BUILTIN_ALL_CSS_PATH,
  BUILTIN_FONTS,
  BUILTIN_FONT_BY_FAMILY,
  BUILTIN_FONT_BY_ID,
  BUILTIN_FONT_FAMILIES,
  BUILTIN_FONT_IDS,
} from '../vendor/design/fonts.js';

export {
  BUILTIN_ALL_CSS_PATH,
  BUILTIN_FONTS,
  BUILTIN_FONT_BY_FAMILY,
  BUILTIN_FONT_BY_ID,
  BUILTIN_FONT_FAMILIES,
  BUILTIN_FONT_IDS,
};

export const FONT_SELECTION_METHOD = `### 字体选择方法（必须执行）
- 先选角色：标题/数字用有性格的展示字体，正文/说明用可读性高的黑体或宋体。
- 全文档建议 1–2 个族（最多 3 个）：中文正文优先 "Noto Sans SC"；人文/正式感用 "Noto Serif SC"。
- 只能使用上面列出的族名与字重：不要写系统字体（Microsoft YaHei/PingFang/Impact/serif 等），不要臆造字体，不要用未列出的字重（浏览器合成加粗会失真）。
- 标注「范围:仅拉丁」的字体只用于纯英文/数字文本；文本含中文时必须写成 font-family:'拉丁族名','Noto Sans SC'，且 <link> 的 ids 同时列出两个族。
- <link> 的 ids 必须覆盖文档实际用到的族（用了哪个就列哪个，未用不列），族名与 id 必须成对匹配。
- 展示字体（得意黑/霞鹜漫黑/站酷快乐体/包参谋慧庭手写体/毛笔体等）只用于短标题；长正文一律换回可读字体。
- 繁体专用字体（Chiron Hei HK/Huninn/Iansui/Noto Serif TC）只用于港台/古风/风格化主题，普通简体文案不要用；简体专用字体（包参谋慧庭手写体/小赖字体/霞鹜975圆体）不含繁体字，繁体文案改用繁体字体。
- 若主题与字体气质都不匹配，宁可只用 "Noto Sans SC"，不要硬凑多种字体。`;

/**
 * 内置全部字体的完整特征表（id / 族名 / 字重 / 范围 / 气质 / 适合）+ 选型方法。
 * 字体不做渐进披露：SKILL.md 直接内联它；工具简报不重复返回。
 */
export function fontTableMarkdown() {
  const rows = BUILTIN_FONTS.map(
    (f) =>
      `| \`${f.id}\` | ${f.family} | ${f.name} | ${f.weights.join('/')} | ${f.latinOnly ? '仅拉丁' : '中英'} | ${f.mood} | ${f.usage} |`,
  );
  return `| id | font-family（逐字照抄） | 中文名 | 字重 | 范围 | 气质 | 适合 |
|---|---|---|---|---|---|---|
${rows.join('\n')}

${FONT_SELECTION_METHOD}`;
}

export function fontIndexMarkdown() {
  return `# 内置字体白名单（${BUILTIN_FONTS.length} 款，全部 SIL OFL 1.1）

${fontTableMarkdown()}`;
}
