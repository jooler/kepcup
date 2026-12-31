<script lang="ts">
  import { ArrowLeft, MessageSquareText } from '@lucide/svelte';
  import type { Bot } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { Button } from '$lib/components/ui/button';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import BotMenu from '$lib/features/right-panel/BotMenu.svelte';
  import { BotGroupLeaderController } from '$lib/features/right-panel/bot-group-leader.svelte';
  import type { BotConfigSection } from '$lib/features/bot-panel/bot-config-sections';

  /**
   * 通讯录「数字员工详情」（本机与 team-server 来源共用）：
   * - 点击通讯录 Bot 条目后原地打开（不直接进会话）；
   * - 内容直接复用右栏「配置 → 详情」二级页面的同一组件 BotMenu（view='details'），
   *   行条目、分组、移除员工入口与右栏一致；行点击交给上层跳右栏下钻；
   * - 顶部卡片右侧「发送消息」图标 = 原点击条目的进会话行为（由上层注入）；
   * - 分组负责人开关与右栏同一套（BotGroupLoader + sidebarSections.setBotLeader）：
   *   右栏已把开关提升到配置首页，这里只渲染详情页，传 groupLeaderInDetails 保留该开关。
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

  // --- 分组负责人（与右栏 RightPanel 同一套共享接线，仅本机来源） ----------------
  const botGroupLeader = new BotGroupLeaderController({
    botId: () => bot.id,
    botName: () => bot.name,
    teamConversation: () => teamConversation,
  });
  $effect(() => {
    botGroupLeader.sync();
  });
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
    <Button
      variant="outline"
      size="icon"
      class="size-8 shrink-0"
      onclick={onSendMessage}
      aria-label={t('contacts.sendMessage')}
      title={t('contacts.sendMessage')}
      data-testid="bot-detail-send-message"
    >
      <MessageSquareText class="size-4" aria-hidden="true" />
    </Button>
  </div>

  <!-- 复用右栏「配置 → 详情」的同一份内容（分组 / 行 / 移除员工入口不变）。 -->
  <BotMenu
    view="details"
    hideDetailsHeader
    groupLeaderInDetails
    profile={bot.profile}
    botId={bot.id}
    {source}
    {teamConversation}
    conversationId={undefined}
    workdirId={null}
    {deletable}
    groupName={botGroupLeader.group?.sectionName ?? null}
    groupLoaded={botGroupLeader.loaded}
    groupFailed={botGroupLeader.readFailed}
    groupStaleCore={botGroupLeader.staleCore}
    groupLeader={botGroupLeader.groupLeader}
    isButler={bot.systemRole === 'butler'}
    interviewing={bot.setupState === 'interviewing'}
    botActive={bot.status === 'active'}
    otherGroupLeaderName={botGroupLeader.otherGroupLeaderName}
    accessCount={null}
    onSetGroupLeader={(enabled) => botGroupLeader.setLeader(enabled)}
    onRetryGroupLeader={() => botGroupLeader.retry()}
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
</div>
