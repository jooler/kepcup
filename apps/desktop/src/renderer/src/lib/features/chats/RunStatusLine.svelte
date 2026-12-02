<script lang="ts">
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import { chat, type ActiveRunView } from '$lib/stores/chat.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import { toast } from 'svelte-sonner';
  import LeaseWaitingText from '../workdirs/LeaseWaitingText.svelte';
  import { statusTextClass } from '../workdirs/lease-waiting';
  import { getChatSession } from './chat-session-context';
  import { createNarrationQueue } from './narration-queue';
  import {
    resolveRunStatusConversation,
    runStatusAvatarFallbackClass,
    runStatusAvatarSizeClass,
  } from './run-status-avatar';
  import { runStatusLabel, runStatusShimmers } from './run-status-label';
  import { toolVerb } from './tool-labels';

  let { entry }: { entry: ActiveRunView } = $props();

  const run = $derived(entry.run);

  // 状态行头像：与消息行同一列、同一尺寸，状态文字才跟上方气泡左缘对齐。
  // 交换会话（bot_direct）两侧头像都是 40px，这里跟消息行走同一档。会话类型
  // 必须取当前 ChatSession 的视图：交换会话 / 看板卡片在后台会话里渲染，
  // 主区列表既不是当前会话、也不收这两类会话（见 resolveRunStatusConversation）。
  const session = getChatSession();
  const conversation = $derived(
    resolveRunStatusConversation(
      run.conversationId,
      session.view?.conversation ?? null,
      chat.conversations,
    ),
  );
  const avatarName = $derived(run.botId === null ? '' : chat.botName(run.botId));
  /** 头像资料（预置 / 上传 / 遮罩 / 强调色）：成员表 > 通讯录 > 直聊会话自带。 */
  const avatarBot = $derived.by(() => {
    const botId = run.botId;
    if (botId === null) return null;
    const current = chat.current;
    const members =
      current !== null && current.conversation.id === run.conversationId ? current.members : [];
    return (
      members.find((m) => m.bot.id === botId)?.bot ??
      contacts.bots.find((b) => b.id === botId) ??
      conversation?.bot ??
      null
    );
  });

  const lease = $derived(
    run.status === 'waiting_lease' ? workdirs.leaseWaiting[run.id] : undefined,
  );
  const holderName = $derived(
    lease !== undefined
      ? (chat.conversations.find((c) => c.id === lease.holderConversationId)?.bot?.name ??
          lease.holderBotId ??
          '')
      : '',
  );

  /**
   * 状态文案（D148）：租约 / 排队 > narration > 工具自报 > 工具动词 > 请稍等。
   * narration 有最短停留，避免快工具轮把字闪掉。entry.muted（本 run 刚有消息
   * 落库）时整行让位隐藏。纯展示：流光文字，这里不允许取消。
   */
  let shownNarration = $state('');
  const narrationQueue = createNarrationQueue({
    onChange: (text) => {
      shownNarration = text;
    },
  });

  $effect.pre(() => {
    narrationQueue.push(entry.narration);
  });

  $effect(() => {
    return () => narrationQueue.dispose();
  });

  const label = $derived(
    runStatusLabel({
      queued: run.status === 'queued',
      narration: shownNarration,
      progress: entry.progress,
      toolName: entry.toolName,
      pleaseWait: t('runStatus.pleaseWait'),
      queuedText: t('runStatus.queued'),
      verbLabel: (verb) => t('runStatus.callingVerb', { verb }),
      toolLabel: (tool) => t('runStatus.callingTool', { tool }),
      verbOf: toolVerb,
    }),
  );
  const shimmer = $derived(runStatusShimmers(lease !== undefined));

  async function revokeLease(): Promise<void> {
    const conversationId = run.conversationId;
    if (conversationId === null) return;
    const revoked = await workdirs.revokeLease(conversationId);
    if (revoked) toast.success(t('workdirs.leaseRevoked'));
    else toast.info(t('workdirs.leaseNothing'));
  }
</script>

{#if !entry.muted}
  <div
    class="flex chat-flow-width items-center gap-2 py-1 text-sm text-muted-foreground"
    data-testid="run-status"
    data-run-id={run.id}
  >
    {#if run.botId !== null}
      <BotAvatar
        botId={run.botId}
        name={avatarName}
        avatar={avatarBot?.avatar ?? null}
        accentColor={avatarBot?.accentColor ?? null}
        mask={avatarBot?.avatarMask ?? null}
        padding={avatarBot?.avatarPadding ?? null}
        class={runStatusAvatarSizeClass(conversation?.type)}
        fallbackClass={runStatusAvatarFallbackClass(conversation?.type)}
        animated={false}
        testId="run-status-avatar"
      />
    {/if}
    <!-- 租约排队要展示完整的持有者原因（审查 S3）：换行，不打省略号、不加流光。 -->
    <span
      class={statusTextClass(lease !== undefined)}
      class:text-shimmer={shimmer}
      data-testid="run-status-text"
      title={lease === undefined ? label : undefined}
    >
      {#if lease !== undefined}
        <LeaseWaitingText name={holderName} reason={lease.holderReason} />
      {:else}
        {label}
      {/if}
    </span>
    {#if lease !== undefined}
      <Button
        variant="outline"
        size="sm"
        class="h-7 shrink-0 gap-1 px-2"
        onclick={() => void revokeLease()}
        data-testid="lease-revoke"
      >
        {t('workdirs.leaseRevoke')}
      </Button>
    {/if}
  </div>
{/if}
