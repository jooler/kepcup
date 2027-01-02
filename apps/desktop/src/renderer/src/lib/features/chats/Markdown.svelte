<script lang="ts">
  import type {
    LinkSafetyModalProps,
    StreamdownComponents,
    StreamdownContextType,
    StreamdownControlsConfig,
  } from 'streamdown-svelte';
  import { lazyMarkdown, MARKDOWN_CONTROLS, type TableSnippetProps } from './markdown-lazy.svelte';
  import { setMentionSurface } from './mention-surface-context';
  import type { MentionChipSurface } from './mention-chip-pill';
  import { resolveMarkdownShikiTheme } from './code-block-theme';
  import { suppressSetextHeadings } from './markdown-setext';
  import MentionLink from './MentionLink.svelte';
  import PlainLink from './PlainLink.svelte';
  import ExternalLinkModal from './ExternalLinkModal.svelte';
  import MarkdownTable from './MarkdownTable.svelte';
  import { getChatSession } from './chat-session-context';
  import { getMessageViewerHost } from './message-viewer-scope';
  import type { TableViewerSession } from './table-viewer.svelte';

  /**
   * 消息正文的 Markdown 渲染入口（独立组件，Bot 与用户消息共用同一管线）：
   * 内部走懒加载的 streamdown/shiki/katex 管线，未就绪时按纯文本兜底（同样的
   * 字符，保留换行）。之后的特殊渲染逻辑（代码块增强、@引用、卡片注入等）都
   * 收敛在这里。
   *
   * `userMessage`：用户消息是完整文本（关掉流式残缺语法补全 remend），以及
   * `@提及` 已经被 user-markdown 转成 `#kepcup-mention:` 链接，需要用 MentionLink
   * 还原成胶囊。
   *
   * `surface`：气泡底色对应的强调色（仅用户气泡传），沿上下文下发给 Markdown
   * 深处的 MentionLink → MentionChip，用来决定胶囊的补底 / 前景（见
   * mention-chip-pill.ts：同色固定补白底、双自动取反色前景、当前非自动而目标
   * 自动用白色）。不传时胶囊保持无底色无边框。同一表面还决定代码块的 shiki
   * 主题对（气泡底色与页面明暗相反时反转，固定强调色气泡恒用深色主题），
   * 见 code-block-theme.ts。
   *
   * `invertTheme`：提问卡明暗取反（卡片底色与页面主题相反），shiki 代码 token
   * 的主题必须跟着卡片而不是页面。传 true 时反转主题对：页面亮（卡片暗）用
   * github-dark，页面暗（卡片亮）用 github-light。
   *
   * `plainLinks`：链接只保留样式、不跳转也不弹「打开链接」确认（提问卡文案）。
   *
   * `tableFullscreen`：表格「全屏查看」的覆盖范围（见属性注释）。
   */
  let {
    content,
    fallback = content,
    userMessage = false,
    surface = null,
    invertTheme = false,
    plainLinks = false,
    tableFullscreen = 'app',
    controls = MARKDOWN_CONTROLS,
    session = undefined,
    mentions = [],
  }: {
    content: string;
    /** 纯文本兜底内容（管线未就绪时）；缺省用 content。 */
    fallback?: string;
    userMessage?: boolean;
    /** 气泡表面（用户气泡传 `{ accent, isUserBubble: true }`）。 */
    surface?: MentionChipSurface | null;
    /** 反转 shiki 主题对（卡片明暗与页面相反时用）。 */
    invertTheme?: boolean;
    /** 链接渲染为纯文本样式（不跳转、不弹链接安全确认）。 */
    plainLinks?: boolean;
    /**
     * 表格全屏查看的覆盖范围：
     * - 'pane'（对话消息、消息全屏查看、任务详情等对话 pane 内）：改走自定义表格块
     *   MarkdownTable，全屏交给对话 pane 内的 TableViewer 浮层——只盖对话组件，
     *   左栏 / 右栏保持可见（与消息全屏查看 / 报告阅读同一范式）；
     * - 'app'（缺省，右栏 Wiki / 文件预览等）：保留 streamdown 自带的整窗全屏浮层。
     */
    tableFullscreen?: 'app' | 'pane';
    /** 覆盖 streamdown 控件配置（缺省 MARKDOWN_CONTROLS：表格不要下载，保留复制 / 全屏）。 */
    controls?: StreamdownControlsConfig;
    /**
     * 表格全屏浮层归属的会话（缺省取组件树上的 getChatSession）：打开它的会话切走
     * 时浮层自动关闭。挂在 pane 层、不在会话 setChatSession 子树里的宿主（消息全屏
     * 查看 / 任务详情）必须透传打开它的会话，不能用默认的主会话。
     */
    session?: TableViewerSession;
    /** 来源消息的 mentions token（用户消息本地路径 @提及 的注册表）。 */
    mentions?: readonly string[];
  } = $props();

  // 传函数不传快照：MentionLink 在 $derived 里调用，surface 变化能被追踪到。
  setMentionSurface(() => surface);

  /**
   * 表格全屏浮层的会话与宿主 scope：会话优先取显式透传的（消息全屏 / 任务详情等挂在
   * pane 层的宿主），缺省按 Markdown 在组件树里的位置决定（主会话是 chat.main，看板
   * 卡片对话 / 委派交换会话由上层 setChatSession）；宿主 scope 由 ChatsArea / CardChat
   * 的 setMessageViewerHost 下发。
   */
  const contextSession = getChatSession();
  const tableSession = $derived(session ?? contextSession);
  const viewerHost = getMessageViewerHost();

  /** streamdown 运行时上下文（`bind:streamdown`）：自定义表格块读主题类 / 翻译 / 动画态。 */
  let runtime = $state.raw<StreamdownContextType | undefined>(undefined);

  /**
   * 渲染前中和 setext 标题（`文字\n---` / `文字\n===`）：CommonMark 会把下划线
   * 上一行解析成 h2/h1，而消息里这类单行 `---` 的意图是分隔线。只改传给
   * streamdown 的渲染源码，消息原文与 fallback 保持不动。
   */
  const renderContent = $derived(suppressSetextHeadings(content));

  /** 模块级常量：引用稳定，避免每次渲染都换 components 对象。 */
  const USER_OPTIONS = {
    parseIncompleteMarkdown: false,
    components: { a: MentionLink } satisfies StreamdownComponents,
  };

  /**
   * 提问卡文案：关掉链接安全确认，`components.a` 才会接住链接（默认开时绝对
   * 链接被渲染成 button 并弹确认框）→ PlainLink 只输出带下划线的 span。
   */
  const PLAIN_LINK_OPTIONS = {
    parseIncompleteMarkdown: false,
    linkSafety: { enabled: false },
    components: { a: PlainLink } satisfies StreamdownComponents,
  };

  /**
   * 代码块 shiki 主题对：提问卡 `invertTheme`、用户气泡（黑白 / 项目组气泡
   * 与页面明暗相反，固定强调色气泡恒为深底白字）交给 helper 选择；其余页面
   * 表面宿主（Bot 气泡、Wiki、文件预览、消息全屏等）返回 undefined 走默认对。
   */
  const shikiTheme = $derived(resolveMarkdownShikiTheme({ invertTheme, surface }));
</script>

{#snippet externalLinkModal(props: LinkSafetyModalProps)}
  <ExternalLinkModal {...props} />
{/snippet}

<!-- 对话 pane 内的表格块：工具条保留复制菜单 + 全屏按钮，全屏改开会话内
     TableViewer（只盖对话组件），不再用依赖包的整窗 fixed 浮层。 -->
{#snippet paneTable({ token, children }: TableSnippetProps)}
  <MarkdownTable
    {token}
    {children}
    {runtime}
    session={tableSession}
    host={viewerHost}
    {userMessage}
    {mentions}
    {controls}
  />
{/snippet}

{#if lazyMarkdown.component}
  {@const Markdown = lazyMarkdown.component}
  <Markdown
    content={renderContent}
    {controls}
    plugins={lazyMarkdown.plugins}
    {shikiTheme}
    linkSafety={plainLinks
      ? PLAIN_LINK_OPTIONS.linkSafety
      : { enabled: true, renderModal: externalLinkModal }}
    parseIncompleteMarkdown={plainLinks || userMessage ? false : undefined}
    renderHtml={userMessage ? false : undefined}
    components={plainLinks
      ? PLAIN_LINK_OPTIONS.components
      : userMessage
        ? USER_OPTIONS.components
        : undefined}
    table={tableFullscreen === 'pane' ? paneTable : undefined}
    bind:streamdown={runtime}
  />
{:else}
  <!-- 管线未就绪的纯文本兜底：与 streamdown 一致，放不下的长 token 横向滚动 -->
  <div class="overflow-x-auto whitespace-pre-wrap">{fallback}</div>
{/if}
