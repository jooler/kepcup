<script lang="ts">
  import type { Message } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { getChatSession } from './chat-session-context';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { avatarOnFillForeground, resolveAccentColor } from '$lib/avatars/presets';
  import { lazyMarkdown } from './markdown-lazy.svelte';
  import Markdown from './Markdown.svelte';
  import VoiceMessageBubble from './VoiceMessageBubble.svelte';
  import { isVoiceMessage, voiceAttachmentOf } from './voice-message';
  import { buildLocalPathMentionTargets, buildMentionTargets } from './composer-text';
  import { setMentionTargets } from './mention-targets-context';
  import { composerTextToMarkdown } from './user-markdown';
  import { messageBubbleStyle, uiConfig } from '$lib/uiConfig';

  /**
   * 消息气泡本体（气泡槽位的内容渲染）：已撤回文案 / 用户 markdown 气泡 /
   * Bot markdown 气泡——两种发送方共用同一条 markdown 管线。P13 任务 7 的
   * markdown 管线（streamdown/shiki/katex）懒加载也挂在这里——它是 markdown
   * 的消费方。后续新增内容形态（图片、音频、视频等多模态消息）在 MessageContent
   * 联合类型上加成员并在这里加分支即可，不涉及消息行布局与操作层。
   * 气泡的圆角 / 内边距 / 字号集中在 $lib/uiConfig 的 messageBubble（单聊 /
   * 项目组 / Bot 间交换会话三处视图共用），可手调。圆角规律（参考 Grok）：
   * 常规半径由行高与上下内边距自动推导（单行气泡高度的一半），单行都成
   * 药丸形；merge 标记上/下相邻条目是否同一发送者（MessageList 计算），
   * 连排时把对齐侧的两个角缩到约 1/3（用户在右减右角、Bot 在左减左角），
   * 同方连发在对齐侧看上去是一整块。
   */
  let {
    message,
    merge = { above: false, below: false },
    userStyle = false,
  }: {
    message: Message;
    merge?: { above: boolean; below: boolean };
    /** v2.3 交换会话：发起方 A 的消息按用户气泡渲染（ChatMessageRow 传入）。 */
    userStyle?: boolean;
  } = $props();

  /**
   * 气泡正文走 markdown 的两种发送方：Bot（默认）与用户（含 v2.3 交换会话里
   * 按用户气泡渲染的发起方）——两边共用同一个 Markdown 组件与懒加载入口。
   */
  const isUserBubble = $derived(message.senderType === 'user' || userStyle);
  const isRenderableText = $derived(
    message.kind !== 'card' &&
      message.status !== 'recalled' &&
      (message.senderType === 'bot' || isUserBubble),
  );
  $effect(() => {
    if (isRenderableText) lazyMarkdown.start();
  });
  const session = getChatSession();
  /**
   * 用户气泡跟随对话 Bot 的强调色（单聊取 direct bot；项目组没有单一 Bot，
   * 维持默认主色）。这是「Bot 的腔调色」而非头像色：换预置形状、上传头像都
   * 不影响它。第一种「黑白」是 var() 主题变量，亮/暗风格下黑白互换，文字用
   * 其对比色；其余固定色一律白字。v2.3 交换会话里发起方 A 扮演用户侧——
   * 直聊 bot 缺失时回落 A 自己的强调色，与用户在 A 私聊里看到的气泡一致。
   */
  const exchangeIssuerBot = $derived(
    session.view?.conversation.type === 'bot_direct'
      ? (contacts.bots.find((b) => b.id === (session.view?.conversation.fromBotId ?? '')) ?? null)
      : null,
  );
  const userBubbleAccent = $derived(
    session.view?.conversation.bot
      ? resolveAccentColor(
          session.view.conversation.bot.accentColor,
          session.view.conversation.bot.avatar,
        )
      : exchangeIssuerBot !== null
        ? resolveAccentColor(exchangeIssuerBot.accentColor, exchangeIssuerBot.avatar)
        : null,
  );
  /**
   * 用户气泡的 @ 提及分词：注册表（全部活跃 Bot + 项目组 + 团队成员，T5）与
   * 输入框共用同一套规则，手动输入的全名同样命中着色。本地文件/文件夹提及从
   * 消息的 mentions token 还原（正文里是 `@完整路径`，气泡里换成 icon +
   * basename 展示）。非团队上下文 members 为空数组——候选与现状一致。
   */
  const mentionTargets = $derived.by(() => [
    ...buildMentionTargets({
      memberBots: [],
      allBots: contacts.bots,
      projects: chat.conversations
        .filter((c) => c.type === 'project')
        .map((c) => ({ id: c.id, title: c.title })),
      members: contacts.members,
    }),
    ...buildLocalPathMentionTargets(message.mentions),
  ]);
  // markdown 深处的 MentionLink 取同一份注册表渲染胶囊（头像 + 强调色）。
  setMentionTargets(() => mentionTargets);
  /**
   * 气泡表面：用户气泡内的 Bot 胶囊按「当前 Bot 强调色 vs 目标强调色」决定外观
   * ——同色固定色补白底、双自动取反色前景、当前非自动而目标自动用白色前景，
   * 其余不补底（规则见 mention-chip-pill.ts）。项目组气泡没有单一 Bot 强调色
   * （accent 为 null），由同一条规则处理 mono 胶囊在 bg-primary 上不可见的情况。
   */
  const userBubbleSurface = $derived({ accent: userBubbleAccent, isUserBubble: true });
  const userText = $derived('text' in message.content ? message.content.text : '');
  /**
   * 用户气泡是 markdown 源码：@提及转成 mention 链接（渲染后仍是胶囊），
   * 段内单换行补成硬换行（原来靠 whitespace-pre-wrap）。
   */
  const userMarkdown = $derived(composerTextToMarkdown(userText, mentionTargets));
  // Bot 气泡的正文；空（含纯空白）时不渲染气泡容器——纯附件消息（如媒体
  // 生成的确定性投递）只有附件行，空气泡会在 UI 里留下空元素。
  const botText = $derived('text' in message.content ? message.content.text : '');
  const hasBotText = $derived(botText.trim().length > 0);
  /**
   * 语音气泡（53 号修订 v3）：origin='voice' 的消息按语音消息形态渲染——用户
   * 消息还必须有原始录音附件（转写失败但附件在也照常可播）；Bot 消息不需要
   * 附件（音频按需合成）。其余消息走原来的文本气泡。
   */
  const voiceBubble = $derived(
    isVoiceMessage(message) &&
      (message.senderType === 'bot' || voiceAttachmentOf(message) !== null),
  );
</script>

{#if message.status === 'recalled'}
  <span class="mt-0.5 text-xs text-muted-foreground italic" data-testid="recalled-text">
    {t('chats.recalled')}
  </span>
{:else if voiceBubble}
  <!-- 语音消息（53 号修订 v3）：药丸 + 波形进度 + 下方 caption；用户原始录音
       与 Bot 合成音频共用一条音频声道。 -->
  <VoiceMessageBubble {message} />
{:else if message.senderType === 'user' || userStyle}
  {#if !('text' in message.content) || message.content.text.length > 0}
    <!-- 纯附件消息（docs/design/20-conversation-media.md）没有文本气泡，附件行即消息体。 -->
    <div
      class={userBubbleAccent ? '' : 'bg-primary text-primary-foreground'}
      style={messageBubbleStyle(uiConfig.messageBubble.user, merge, 'right')}
      style:background={userBubbleAccent?.hex}
      style:color={userBubbleAccent ? avatarOnFillForeground(userBubbleAccent) : undefined}
      data-testid="user-bubble"
      data-user-markdown
    >
      <!-- 正文与 Bot 气泡走同一条 markdown 管线；@提及已由 user-markdown 转成
           mention 链接、渲染成胶囊（非链接元素，点击不跳转）。气泡内的排版适配
           （currentColor 链接、行内代码底色、表格滚动）在 app.css 的
           [data-user-markdown] 段。 -->
      <div class="streamdown-wrap min-w-0">
        <Markdown
          content={userMarkdown}
          fallback={userText}
          userMessage
          surface={userBubbleSurface}
          tableFullscreen="pane"
          mentions={message.mentions}
        />
      </div>
    </div>
  {/if}
{:else if hasBotText}
  <div
    class="max-w-full min-w-0 bg-muted"
    style={messageBubbleStyle(uiConfig.messageBubble.bot, merge, 'left')}
    data-testid="bot-bubble"
  >
    <div class="streamdown-wrap min-w-0 [&_pre]:rounded-md">
      <Markdown content={botText} tableFullscreen="pane" />
    </div>
  </div>
{/if}
