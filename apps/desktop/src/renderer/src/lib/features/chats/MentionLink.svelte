<script lang="ts">
  /**
   * 用户气泡里的链接渲染（streamdown `components.a` 覆盖）：
   * - `#kepcup-mention:` 是 user-markdown 生成的 @提及链接 → 还原成胶囊：
   *   Bot 显示目标 Bot 的头像 + 名称（头像与名称取该 Bot 的强调色），项目组 /
   *   团队成员 / 本地文件文件夹显示图标 + 名称（本地路径带 basename，`title` 给
   *   完整路径）。胶囊渲染成 `<span>`（没有 href），自然不跳转、也不弹链接
   *   确认框。目标在消息气泡的提及注册表里解析不到（如 Bot 已删除）时回退到
   *   原来跟随 currentColor 的胶囊。
   * - 其余链接照常输出 `<a>`。注意：绝对地址到不了这里——streamdown 的链接安全
   *   确认（`linkSafety.enabled` 默认开）先把它们渲染成 `<button
   *   data-streamdown="link">`，颜色由 app.css 的 `[data-user-markdown]
   *   :is(a, [data-streamdown='link'])` 收回到气泡文字色。
   */
  import type { Snippet } from 'svelte';
  import { File as FileIcon, Folder as FolderIcon } from '@lucide/svelte';
  import MentionChip from './MentionChip.svelte';
  import { resolveMentionFace } from './mention-face';
  import { getMentionTargets } from './mention-targets-context';
  import { getMentionSurface } from './mention-surface-context';
  import { parseMentionHref } from './user-markdown';

  let {
    href = undefined,
    target = undefined,
    rel = undefined,
    title = undefined,
    class: className = undefined,
    children,
  }: {
    href?: string;
    target?: string;
    rel?: string;
    title?: string | null;
    class?: string;
    // streamdown 的 LinkComponentProps 里 children 是可选的，这里跟随（否则组件类型
    // 与 Components['a'] 不兼容）。
    children?: Snippet;
  } = $props();

  /** 气泡的提及注册表（MessageBody 下发）；读取发生在 $derived 里，能跟着更新。 */
  const mentionTargets = getMentionTargets();
  /** 气泡表面（MessageBody → Markdown 下发）：只有用户气泡才决定胶囊是否要撞色加底。 */
  const mentionSurface = getMentionSurface();
  const surface = $derived(mentionSurface?.() ?? null);
  const mention = $derived(parseMentionHref(href));
  const face = $derived(resolveMentionFace(mention, mentionTargets?.() ?? []));
  const isLocal = $derived(mention?.kind === 'file' || mention?.kind === 'folder');
</script>

{#if face}
  <MentionChip
    kind={face.kind}
    token={face.token}
    name={face.name}
    avatar={face.avatar}
    accentColor={face.accentColor}
    path={face.path}
    size="md"
<<<<<<< HEAD
    testId="user-mention"
=======
    {surface}
>>>>>>> c610c539 (fix(chats): @提及胶囊与用户气泡同色时补浅底保证可见)
  />
{:else if mention}
  <!-- 目标解析不到（Bot 已删除 / 注册表尚未加载）：沿用原胶囊，跟随气泡文字色。 -->
  <span
    class="mx-1 inline-flex items-center gap-1 rounded-sm border border-current/30 px-1 align-baseline"
    data-testid="user-mention"
    data-kind={isLocal ? mention.kind : undefined}
    title={isLocal ? mention.value : undefined}
  >
    {#if mention.kind === 'folder'}
      <FolderIcon class="size-3 shrink-0" aria-hidden="true" />
    {:else if mention.kind === 'file'}
      <FileIcon class="size-3 shrink-0" aria-hidden="true" />
    {/if}
    <span class="max-w-48 truncate">{@render children?.()}</span>
  </span>
{:else}
  <a {href} {target} {rel} title={title ?? undefined} class={className}>{@render children?.()}</a>
{/if}
