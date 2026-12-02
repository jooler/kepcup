<script lang="ts">
  /**
   * @提及胶囊（输入框 mention 节点与消息正文共用一份）：
   *
   * - Bot：目标 Bot 的头像 + 名称，名称取该 Bot 的强调色
   *   （`resolveAccentColor`：显式 accent_color → 预置头像内嵌色 → 默认黑白）。
   * - 项目组 / 团队成员 / 本地文件文件夹：图标 + 名称，跟随当前文字色（没有
   *   强调色可言），与输入框 @ 菜单的图标口径一致。
   *
   * 内容只有「头像/图标 + 名称」，不渲染 `@`：TipTap 的 mention 节点 attrs 里只有
   * 名称（`@` 是选中候选时被删掉的触发符，不在文档里），消息正文的 `@` 也只来自
   * 这里的模板，所以视觉与光标/退格都不受 `@` 影响。没有底色与边框（见 app.css
   * 的 `.mention-chip` 段）。
   *
   * 唯一的例外是**用户气泡里的 Bot 胶囊**：`surface` 会按「当前 Bot 强调色 vs
   * 目标强调色」的关系给出外观（见 mention-chip-pill.ts）——同色固定色补白底、
   * 双自动取反色前景、当前非自动而目标自动时前景固定白色。有底色时胶囊额外带
   * `.mention-chip-pill`（4px 圆角，白底也不出现直角块）；需要前景覆盖时名称与
   * 头像一起换色，眼睛取气泡底色（镂空），亮暗主题都可见。输入框与 Bot 消息气泡
   * 不传 surface，DOM 与之前完全一致。
   *
   * 布局：容器在 app.css 里是 `display: inline`（胶囊与正文同基线、不撑高行盒），
   * 所以名称必须紧跟 `{/if}` 写在同一行、中间不留空白——inline 布局下模板里的
   * 换行会渲染成一个空格，头像与名称之间就会多出一段；图标与名称的间距统一由
   * `.mention-chip-avatar` / `.mention-chip-icon` 的 margin 提供。
   *
   * 只做展示：点击、跳转、输入行为都由调用方（MentionLink / TipTap node view）
   * 决定。强调色经 `--mention-accent` 下发（可能是 `var(--avatar-mono)`，必须走
   * 样式而不是属性）。
   */
  import { File as FileIcon, Folder as FolderIcon, User as UserIcon, Users } from '@lucide/svelte';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import { resolveAccentColor } from '$lib/avatars/presets';
  import { localPathName, type MentionKind } from './composer-text';
  import { mentionChipAppearance, type MentionChipSurface } from './mention-chip-pill';

  let {
    kind,
    token,
    name,
    avatar = null,
    accentColor = null,
    path = null,
    /** `sm` = 输入框（12px 文字），`md` = 消息正文。 */
    size = 'sm',
    /** 供 e2e / 调试定位；输入框与消息正文沿用各自旧 id（composer-mention / user-mention）。 */
    testId = 'mention-chip',
    /** 胶囊所在气泡的表面；只在用户气泡里由 MentionLink 传入（决定是否补底）。 */
    surface = null,
  }: {
    kind: MentionKind;
    /** 头像 / 去重用的 token（Bot 为 bot id；本地路径节点用完整 token）。 */
    token: string;
    name: string;
    avatar?: string | null;
    accentColor?: string | null;
    /** 本地文件/文件夹的绝对路径（`title` 展示完整路径）。 */
    path?: string | null;
    size?: 'sm' | 'md';
    testId?: string;
    surface?: MentionChipSurface | null;
  } = $props();

  const isBot = $derived(kind === 'bot');
  const isLocal = $derived(kind === 'file' || kind === 'folder');
  const accent = $derived(isBot ? resolveAccentColor(accentColor, avatar) : null);
  /** 本地路径的展示名取 basename；根目录等退化情况回退完整路径。 */
  const label = $derived(isLocal ? localPathName(path ?? name) : name);
  const avatarClass = $derived(size === 'sm' ? 'size-3.5' : 'size-4');
  const iconClass = $derived(size === 'sm' ? 'size-3' : 'size-3.5');
  /** 用户气泡里的外观（底色 + 前景覆盖）；全 null = 不加底色不改色，DOM 不变。 */
  const appearance = $derived(mentionChipAppearance(accent, surface));
  const pillBackground = $derived(appearance.background);
  const foreground = $derived(appearance.foreground);
  /**
   * 前景覆盖时头像眼睛取气泡底色：目标被整块覆色后眼睛像镂空，亮暗主题都看得见；
   * 项目组气泡没有单一强调色，退回 primary 的反色（该分支目前不会走到覆盖）。
   */
  const eyeOverride = $derived(
    foreground === null ? null : (surface?.accent?.hex ?? 'var(--primary-foreground)'),
  );
</script>

<span
  class="mention-chip"
  class:mention-chip-pill={pillBackground !== null}
  data-kind={kind}
  data-testid={testId}
  data-mention-pill={pillBackground === null ? undefined : '1'}
  style:--mention-accent={foreground ?? accent?.hex}
  style:--mention-chip-bg={pillBackground ?? undefined}
  title={isLocal ? (path ?? undefined) : undefined}
>
  {#if isBot}
    <!-- 头像与弹层候选同源（preset SVG / 上传图 / 首字母占位），不做动画。 -->
    <BotAvatar
      botId={token}
      {name}
      {avatar}
      {accentColor}
      fillOverride={foreground}
      {eyeOverride}
      class="{avatarClass} mention-chip-avatar"
      fallbackClass="text-[7px]"
      animated={false}
    />
  {:else if kind === 'project'}
    <Users class="{iconClass} mention-chip-icon" aria-hidden="true" />
  {:else if kind === 'member'}
    <UserIcon class="{iconClass} mention-chip-icon" aria-hidden="true" />
  {:else if kind === 'folder'}
    <FolderIcon class="{iconClass} mention-chip-icon" aria-hidden="true" />
  {:else if kind === 'file'}
    <FileIcon class="{iconClass} mention-chip-icon" aria-hidden="true" />
  {/if}<span class="mention-chip-label">{label}</span>
</span>
