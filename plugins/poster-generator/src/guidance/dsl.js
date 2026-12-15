import { SYSTEM_SPEC } from './prompt-spec.js';
import {
  ALLOWED_UNITS,
  CSS_FUNCTIONS,
  CSS_PROPERTIES,
  EL_ID_PATTERN,
  HTML_TAGS,
  SLOT_PATTERN,
  SVG_TAGS,
} from '../vendor/html-doc/whitelists.js';

export { SYSTEM_SPEC };

export const DSL_LIMITS = {
  maxElements: 30,
  maxHtmlBytes: 64 * 1024,
};

function adaptSystemSpec() {
  return SYSTEM_SPEC
    // The upstream prompt carried a short CSS whitelist summary and then a
    // separate authoritative whitelist. Keep one canonical whitelist below so
    // the Bot never sees two partially divergent lists.
    .replace(/\n## 样式白名单[\s\S]*?(?=\n## 文案)/, '')
    .replace(
      '- 只输出 <html>…</html> 全文，禁止 markdown 代码块包裹、禁止任何解释文字',
      '- 完整文档只包含 <html>…</html>：调用 `render_poster` 时传入 `html` 参数（或先写入 Bot Home 再传 `html_path`），不要用 markdown 代码块包裹 HTML',
    )
    .replace('\n- 元素总数 ≤30，文档 ≤64KB', '');
}

/** 输出规范全文：SYSTEM_SPEC（适配当前工具流程）+ 唯一权威白名单 + 渲染约定。 */
export function dslGuide() {
  return `${adaptSystemSpec()}
## 样式白名单（消毒器实际执行；只可用以下 HTML 标签、SVG 标签、CSS 属性与 CSS 函数）
- HTML 标签：${[...HTML_TAGS].join(' / ')}
- SVG 标签：${[...SVG_TAGS].join(' / ')}
- CSS 属性：${CSS_PROPERTIES.join(' / ')}
- CSS 函数：${[...CSS_FUNCTIONS].join(' / ')}
- 单位：${[...ALLOWED_UNITS].join(' / ')}；颜色：hex / rgb() / rgba() / hsl()
- data-el-id：${EL_ID_PATTERN}；data-slot：${SLOT_PATTERN}
- 元素数 ≤${DSL_LIMITS.maxElements}；HTML ≤${DSL_LIMITS.maxHtmlBytes / 1024}KB
- 写法：样式全部写在 style 属性里；class 只允许 pg-* 内部标记，不能承载样式
- 禁止：<style> 块、<script>、事件属性、position:fixed / sticky、class 承载样式、远程图片 / 外链资源；!important 会被剥离，url() 只允许 # 引用（SVG 渐变等）
- 不在白名单的 HTML 标签会被 unwrap 或删除，不在白名单的 CSS 属性 / 函数会被剥除，非白名单字体会被钳制为 sans-serif。

## 渲染约定
- 插件会用 KepCup 应用内置的 Electron 浏览器（Chromium）以 stage 尺寸截图；body 外边距、滚动条已归零。
- 文档里的 \`<link rel="stylesheet" href="/fonts/css?ids=...">\` 会被替换为插件内置字体包生成的本地 CSS；不要写 Google Fonts / fontsource 等外链，插件不访问 CDN。
- 保存的 HTML 会经过规范化（消毒 + 注解修复 + CSS 钳制），并把实际用到的字体以 data URL 内嵌，离线打开也能保持字形，可直接复用/再编辑。
`;
}
