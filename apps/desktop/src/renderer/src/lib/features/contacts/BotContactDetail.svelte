<script lang="ts">
  import { ArrowLeft, MessageSquareText } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import type { Bot } from '@kepcup/shared';
  import { errorText, t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { Button } from '$lib/components/ui/button';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import BotMenu from '$lib/features/right-panel/BotMenu.svelte';
  import { BotGroupLoader } from '$lib/features/right-panel/bot-group.svelte';
  import {
    botGroupAfterLeaderToggle,
    groupLeaderToggleToast,
    shouldRetryBotGroupAfterFailure,
  } from '$lib/features/right-panel/group-leader-config';
  import { sidebarSections } from '$lib/features/sidebar/sidebar-sections.svelte';
  import type { BotConfigSection } from '$lib/features/bot-panel/bot-config-sections';

  /**
   * 通讯录「数字员工详情」（本机与 team-server 来源共用）：
   * - 点击通讯录 Bot 条目后原地打开（不直接进会话）；
   * - 内容直接复用右栏「配置 → 详情」二级页面的同一组件 BotMenu（view='details'），
   *   行条目、分组、移除员工入口与右栏一致；行点击交给上层跳右栏下钻；
   * - 底部「发送消息」= 原点击条目的进会话行为（由上层注入）；
   * - 分组负责人开关与右栏同一套（BotGroupLoader + sidebarSections.setBotLeader）。
   * 团队来源（team-server 端）下 teamConversation=true：隐藏本机能力的行、只读由
   * BotMenu / 右栏既有判定承担；deletable 由上层按来源（本机 / 团队 canDelete）给。
   */
  let {
    bot,
    source,
    teamConversation = false,
    deletable = false,
    onBack,
    onSendMessage,
    onOpenSection,
    onOpenDetail,
    onRemove,
  }: {
    bot: Bot;
    source: SourceId;
    teamConversation?: boolean;
    deletable?: boolean;
    onBack: () => void;
    onSendMessage: () => void;
    onOpenSection: (section: BotConfigSection) => void;
    onOpenDetail: (
      detail: 'memory' | 'skills' | 'wiki' | 'access' | 'schedules' | 'triggers' | 'watches',
    ) => void;
    onRemove: () => void;
  } = $props();

  // --- 分组负责人（与右栏 RightPanel 同一套接线，仅本机来源） --------------------
  const botGroupLoader = new BotGroupLoader();
  $effect(() => {
    botGroupLoader.sync(bot.id, teamConversation, sidebarSections.state);
  });
  const botGroupLoaded = $derived(
    !teamConversation && botGroupLoader.ownerBotId === bot.id && !botGroupLoader.failed,
  );
  const botGroupReadFailed = $derived(
    !teamConversation && botGroupLoader.ownerBotId === bot.id && botGroupLoader.failed,
  );
  const botGroupStaleCore = $derived(botGroupReadFailed && botGroupLoader.staleCore);
  const currentBotGroup = $derived(
    !teamConversation && botGroupLoader.ownerBotId === bot.id && !botGroupLoader.failed
      ? botGroupLoader.group
      : null,
  );
  const groupLeader = $derived(currentBotGroup !== null && currentBotGroup.leaderBotId === bot.id);
  const otherGroupLeaderName = $derived.by(() => {
    const leaderId = currentBotGroup?.leaderBotId ?? null;
    if (leaderId === null || leaderId === bot.id) return null;
    return contacts.bots.find((entry) => entry.id === leaderId)?.name ?? leaderId;
  });

  function retryBotGroup(): void {
    botGroupLoader.retry();
  }

  async function setGroupLeader(enabled: boolean): Promise<void> {
    const targetBot = bot;
    const layoutBeforeCall = sidebarSections.state;
    try {
      const result = await sidebarSections.setBotLeader(targetBot.id, enabled);
      if (botGroupLoader.ownerBotId === targetBot.id) {
        const next = botGroupAfterLeaderToggle(
          botGroupLoader.group,
          targetBot.id,
          enabled,
          result.layout,
        );
        if (next !== null) botGroupLoader.group = next;
      }
      const notice = groupLeaderToggleToast({
        enabled,
        botName: targetBot.name,
        ...(result.replacedBotId !== undefined ? { replacedBotId: result.replacedBotId } : {}),
        lookupBotName: (id) => contacts.bots.find((entry) => entry.id === id)?.name,
      });
      toast.success(t(notice.key, notice.params));
    } catch (error) {
      toast.error(
        errorText(
          (error as { code?: string } | undefined)?.code,
          t('rightPanel.groupLeader.toastFailed'),
        ),
      );
      if (
        shouldRetryBotGroupAfterFailure({
          currentBotId: targetBot.id,
          activeBotId: bot.id,
          layoutBefore: layoutBeforeCall,
          layoutAfter: sidebarSections.state,
        })
      ) {
        retryBotGroup();
      }
    }
  }
</script>

<div class="space-y-4" data-testid="bot-contact-detail" data-bot-id={bot.id}>
  <div class="flex items-center gap-2">
    <Button
      variant="ghost"
      size="icon"
      class="size-8 shrink-0"
      onclick={onBack}
      aria-label={t('contacts.back')}
      title={t('contacts.back')}
      data-testid="bot-contact-back"
    >
      <ArrowLeft class="size-4" aria-hidden="true" />
    </Button>
    <h3 class="min-w-0 flex-1 truncate text-sm font-medium">{t('contacts.botDetailTitle')}</h3>
  </div>

  <div class="flex items-center gap-3 rounded-xl border p-4">
    <BotAvatar
      botId={bot.id}
      name={bot.name}
      avatar={bot.avatar}
      accentColor={bot.accentColor ?? null}
      mask={bot.avatarMask}
      padding={bot.avatarPadding}
      class="size-10"
    />
    <div class="min-w-0 flex-1">
      <p class="truncate text-base font-semibold" data-testid="bot-contact-name">{bot.name}</p>
      {#if bot.bio.trim().length > 0}
        <p class="truncate text-xs text-muted-foreground" data-testid="bot-contact-bio">
          {bot.bio}
        </p>
      {/if}
    </div>
  </div>

  <!-- 复用右栏「配置 → 详情」的同一份内容（分组 / 行 / 移除员工入口不变）。 -->
  <BotMenu
    view="details"
    hideDetailsHeader
    profile={bot.profile}
    botId={bot.id}
    {source}
    {teamConversation}
    conversationId={undefined}
    workdirId={null}
    {deletable}
    groupName={currentBotGroup?.sectionName ?? null}
    groupLoaded={botGroupLoaded}
    groupFailed={botGroupReadFailed}
    groupStaleCore={botGroupStaleCore}
    {groupLeader}
    isButler={bot.systemRole === 'butler'}
    interviewing={bot.setupState === 'interviewing'}
    botActive={bot.status === 'active'}
    {otherGroupLeaderName}
    onSetGroupLeader={setGroupLeader}
    onRetryGroupLeader={retryBotGroup}
    onBackHome={onBack}
    onOpenDetails={() => undefined}
    onOpenWorkdir={() => undefined}
    {onOpenSection}
    onOpenMemory={() => onOpenDetail('memory')}
    onOpenSkills={() => onOpenDetail('skills')}
    onOpenWiki={() => onOpenDetail('wiki')}
    onOpenAccess={() => onOpenDetail('access')}
    onOpenSchedules={() => onOpenDetail('schedules')}
    onOpenTriggers={() => onOpenDetail('triggers')}
    onOpenWatches={() => onOpenDetail('watches')}
    onRemoveBot={onRemove}
  />

  <div class="border-t pt-3">
    <Button class="w-full gap-2" onclick={onSendMessage} data-testid="bot-detail-send-message">
      <MessageSquareText class="size-4" aria-hidden="true" />
      {t('contacts.sendMessage')}
    </Button>
  </div>
</div>
