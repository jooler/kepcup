import { SIZE_BUDGETS, findSizeBudget, sizeBrief } from '../vendor/design/size-guide.js';
import { SIZE_PRESETS } from '../vendor/html-doc/whitelists.js';

export { SIZE_BUDGETS, SIZE_PRESETS, findSizeBudget, sizeBrief };

/** 预设展示顺序：与远端一致；插件不设默认尺寸。 */
export const SIZE_PRESET_IDS = ['xhs-vertical', 'xhs-note', 'square-1080', 'video-cover', 'classic-4-3', 'wechat-cover'];

export const SIZE_LABELS = {
  'xhs-vertical': '小红书 / 竖版海报',
  'xhs-note': '小红书笔记长图',
  'square-1080': '方形海报 / 朋友圈',
  'video-cover': '视频封面 / B 站',
  'classic-4-3': '文章封面 / 发布页横版',
  'wechat-cover': '公众号头图',
};

export function presetSize(id) {
  const preset = SIZE_PRESETS[id];
  return preset === undefined ? null : { width: preset.width, height: preset.height };
}

export function sizeFor(id, width, height) {
  if (Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0) {
    return { id: `custom-${width}x${height}`, width, height };
  }
  const preset = presetSize(id);
  if (preset === null) return null;
  return { id, ...preset };
}

export function sizeIndexMarkdown() {
  const rows = SIZE_PRESET_IDS.map((id) => {
    const s = SIZE_PRESETS[id];
    const b = findSizeBudget(s.width, s.height);
    const budget =
      b === undefined
        ? ''
        : `标题 ${b.titlePx[0]}–${b.titlePx[1]}px；副标题 ${b.subtitlePx[0]}–${b.subtitlePx[1]}px；正文 ${b.bodyPx[0]}–${b.bodyPx[1]}px；≤${b.maxTextBlocks} 个文本块；≤${b.maxChars} 字；安全区 ${b.safeXPx}×${b.safeYPx}px；行高 标题 1.05–1.25 / 正文 1.5–1.7`;
    return `| \`${id}\` | ${s.width}×${s.height} | ${SIZE_LABELS[id] ?? ''} | ${budget} |`;
  });
  return `# 尺寸预设与预算

| 预设 | 尺寸 | 适用 | 字号 / 文本块 / 字数 / 安全区 / 行高 |
|---|---|---|---|
${rows.join('\n')}

以上 6 个只是可选常用预设（快捷写法），**不是白名单、不限制宽高比**；任意其它比例 / 尺寸直接传整数 \`width\` / \`height\`（120–8192px，任意宽高比，如 9:16 → 1080×1920、2:1 → 1600×800、21:9 → 2100×900）。未知尺寸的安全区按 4% 计算，预算按画布比例自行收敛。`;
}
