<script lang="ts">
  /**
   * 预置头像渲染：单色形状 + 白色眼睛胶囊。眼睛动画（look/blink）在
   * app.css 全局定义——{@html} 注入的节点拿不到 Svelte 的 scoped class。
   */
  import {
    AVATAR_SHAPES,
    avatarOnFillForeground,
    parsePresetAvatar,
    resolveAccentColor,
  } from './presets';

  let {
    value,
    /** Bot 的强调色（`bots.accent_color`）；缺省时回退到预置串内嵌色、再回退默认。 */
    accentColor = null,
    /**
     * 填充色覆盖（任意 CSS color）：用于 @ 提及胶囊的「前景覆盖」——目标整块换成
     * 与气泡底色互补的颜色。null 时按强调色渲染，外观与原来逐像素一致。
     */
    fillOverride = null,
    /** 眼睛色覆盖；null 时按填充色推导（avatarOnFillForeground）。 */
    eyeOverride = null,
    class: klass = '',
    animated = true,
  }: {
    value: string;
    accentColor?: string | null;
    fillOverride?: string | null;
    eyeOverride?: string | null;
    class?: string;
    animated?: boolean;
  } = $props();

  const parsed = $derived({
    shape: parsePresetAvatar(value)?.shape ?? AVATAR_SHAPES[0]!,
    // 填充色以强调色为准：换头像形状、上传图片都不改变 Bot 的色调。
    color: resolveAccentColor(accentColor, value),
  });
  const fill = $derived(fillOverride ?? parsed.color.hex);
  const eyeFill = $derived(eyeOverride ?? avatarOnFillForeground(parsed.color));
</script>

<svg
  viewBox="0 0 100 100"
  class="bot-preset-avatar {klass}"
  class:bot-animated={animated}
  role="img"
  aria-hidden="true"
>
  <!-- 填充走 style 而非 fill 属性：第一种「黑白」是 var() 主题变量，
       属性语法不解析 var()，只有 CSS 才行。 -->
  <g style:fill>
    <!-- 形状片段来自模块内静态常量（presets.ts），无任何用户输入参与。 -->
    <!-- eslint-disable-next-line svelte/no-at-html-tags -->
    {@html parsed.shape.markup}
  </g>
  <g transform="translate(0 {parsed.shape.eyeDy ?? 0})">
    <g class="bot-eyes-look">
      <g class="bot-eyes-blink" style:fill={eyeFill}>
        <rect x="33.75" y="37.5" width="10.5" height="23" rx="5.25" />
        <rect x="55.75" y="37.5" width="10.5" height="23" rx="5.25" />
      </g>
    </g>
  </g>
</svg>
