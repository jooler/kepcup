import {
  DIRECTIONS,
  DIRECTIONS_HASH,
  DIRECTIONS_VERSION,
  directionBrief,
  directionCandidates,
  resolveDirection,
} from '../vendor/design/directions.js';

export { DIRECTIONS, DIRECTIONS_HASH, DIRECTIONS_VERSION, directionBrief, directionCandidates, resolveDirection };

export function directionById(id) {
  if (typeof id !== 'string' || id.trim() === '') return null;
  const key = id.trim().toLowerCase();
  return (
    DIRECTIONS.find((d) => d.id === key) ??
    DIRECTIONS.find((d) => d.name.toLowerCase() === key) ??
    null
  );
}

export function directionIndex() {
  return DIRECTIONS.map((d) => ({
    id: d.id,
    name: d.name,
    intent: d.intent,
    bestFor: d.bestFor,
    keywords: [...d.keywords],
  }));
}

export function directionIndexMarkdown() {
  const lines = DIRECTIONS.map(
    (d) => `- **${d.name}**（\`${d.id}\`）：${d.intent}\n  - 适合：${d.bestFor}\n  - 关键词：${d.keywords.join('、')}`,
  );
  return `# 风格方向库（10 个方向，建议起点而不是决议）

方向卡是「视觉系统的起点」：色板、字体角色、构图、材质、签名动作都给到可执行的程度。先选一张执行到底；如果内容或用户要求明显更适合另一个方向，可以改，但不要无理由退回默认套路。

${lines.join('\n')}

## 怎么选
- 用户明确点名方向（id 或中文名）→ 直接用。
- 用户给了风格词 → 只在命中的方向里选。
- 都没说 → 按主题（权重 3）与用途（权重 2）命中词选；仍无命中才按确定性发牌。
- 方向与指南冲突时：用户要求 > 内容适配 > 方向卡 > 指南默认审美。
`;
}

export function directionMarkdown(id) {
  const d = directionById(id);
  if (d === null) return null;
  const p = d.palette;
  const palette = [
    `paper ${p.paper}`,
    `ink ${p.ink}`,
    `muted ${p.muted}`,
    `rule ${p.rule}`,
    `accent ${p.accent}`,
    `accent-ink ${p.accentInk}`,
    ...(p.support ? [`support ${p.support}`] : []),
  ].join(' / ');
  const fonts = [
    `标题 "${d.fonts.display}"`,
    `正文 "${d.fonts.body}"`,
    ...(d.fonts.latin ? [`拉丁/数字 "${d.fonts.latin}"`] : []),
  ].join('；');
  return `# ${d.name}（\`${d.id}\`）

- 意图：${d.intent}
- 适合：${d.bestFor}
- 关键词：${d.keywords.join('、')}
- 色板：${palette}
- 字体：${fonts}
- 构图：${d.composition.join('；')}
- 材质/图形：${d.texture.join('；')}
- 签名动作：${d.signatureMoves.join('；')}
- 默认不要：${d.doNot.join('；')}

> 这是建议起点，不是决议。先按它建立一套完整、可执行的视觉系统；如果内容或用户要求明显更适合另一个方向，可以改，但不要无理由退回默认套路。
`;
}
