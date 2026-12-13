import { SYSTEM_SPEC, LAYOUT_RULES } from './prompt-spec.js';
import { CSS_PROPERTIES, HTML_TAGS, SVG_TAGS, ALLOWED_UNITS, EL_ID_PATTERN, SLOT_PATTERN } from '../vendor/html-doc/whitelists.js';

export { SYSTEM_SPEC, LAYOUT_RULES };

export const DSL_LIMITS = {
  maxElements: 30,
  maxHtmlBytes: 64 * 1024,
};

/** 输出规范全文：SYSTEM_SPEC + 权威白名单 + 数量上限。 */
export function dslGuide() {
  return `${SYSTEM_SPEC}

## 权威白名单（消毒器实际执行；比上面的摘要更完整）
- HTML 标签：${[...HTML_TAGS].join(' / ')}
- SVG 标签：${[...SVG_TAGS].join(' / ')}
- CSS 属性：${CSS_PROPERTIES.join(' / ')}
- 单位：${[...ALLOWED_UNITS].join(' / ')}；颜色：hex / rgb() / rgba() / hsl()
- data-el-id：${EL_ID_PATTERN}；data-slot：${SLOT_PATTERN}
- 元素数 ≤${DSL_LIMITS.maxElements}；HTML ≤${DSL_LIMITS.maxHtmlBytes / 1024}KB
- 不在白名单的标签会被 unwrap 或删除，不在白名单的 CSS 属性会被剥除，非白名单字体会被钳制为 sans-serif。

## 渲染约定
- 插件会用 KepCup 应用内置的 Electron 浏览器（Chromium）以 stage 尺寸截图；body 外边距、滚动条已归零。
- 文档里的 \`<link rel="stylesheet" href="/fonts/css?ids=...">\` 会被替换为插件内置字体包生成的本地 CSS；不要写 Google Fonts / fontsource 等外链，插件不访问 CDN。
- 保存的 HTML 会经过规范化（消毒 + 注解修复 + CSS 钳制），并把实际用到的字体以 data URL 内嵌，离线打开也能保持字形，可直接复用/再编辑。

## 旧版硬规则（回滚口径，仅供参考）
${LAYOUT_RULES.replace('## 版式规则（硬性要求）', '## 旧版版式规则（回滚参考，不参与当前严格模式判定）')}`;
}

/** 旧的回滚口径（不注入指南时的版式规则），仅在用户明确要求“只看硬规则”时参考。 */
export function layoutRules() {
  return LAYOUT_RULES;
}
