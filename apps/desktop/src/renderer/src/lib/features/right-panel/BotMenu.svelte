<script lang="ts">
  /**
   * Bot 详情「配置」tab：首页只保留高频三项（工作目录行按来源渲染、模型与智能体、
   * 插件）和一条「详情」入口行（右侧 > 图标）；点击进入同一容器的二级页面，
   * 顶部有返回导航 + 标题「详情」，下方按原分组列出其余低频配置项。
   * 行尾展示当前值摘要，点行由 RightPanel 下钻到对应详情，返回回本页；组件条目
   * 在「组件」tab（BotWidgetsTab，卡片直运行），这里不再列组件。
   */
  import { untrack } from 'svelte';
  import {
    AppWindow,
    BookOpen,
    Bot,
    Brain,
    CalendarClock,
    Cpu,
    Crown,
    Eye,
    FolderOpen,
    Globe,
    ListChecks,
    MessageSquareDot,
    Package,
    Puzzle,
    ShieldCheck,
    SlidersHorizontal,
    Trash2,
    Zap,
  } from '@lucide/svelte';
  import type { BotProfile } from '@kepcup/shared';
  import { Switch } from '$lib/components/ui/switch';
  import { t } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { memoryStore } from '$lib/stores/memory.svelte';
  import { skillsStore } from '$lib/stores/skills.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import { enabledPluginCount } from '$lib/features/bot-panel/bot-plugins';
  import { plugins } from '$lib/features/plugins/plugins.svelte';
  import { sourcePlugins } from '$lib/features/plugins/source-plugins.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { inkcopCollabEnabled } from '$lib/features/inkcop-collab';
  import { isTeamHidden } from '$lib/features/team/surface-gate';
  import type { BotConfigSection } from '$lib/features/bot-panel/bot-config-sections';
  import {
    BOT_CONFIG_DETAIL_GROUPS,
    BOT_CONFIG_PRIMARY_ROWS,
    visibleBotConfigDetailRows,
  } from './bot-config-menu';
  import {
    groupLeaderGroupLabel,
    groupLeaderRowState,
    shouldShowGroupLeaderRetry,
  } from './group-leader-config';
  import ConfigMenuGroup from './ConfigMenuGroup.svelte';
  import DetailHeader from './DetailHeader.svelte';
  import MenuRow from './MenuRow.svelte';

  let {
    profile,
    botId,
    /** 当前对话所在来源（'local' 或 team:<hash>）：摘要读取走该来源，不混用本机数据。 */
    source = 'local',
    /** 团队来源的服务端模型选项（label 映射摘要用）；null = 非团队来源，用本机设置。 */
    modelOptions = null,
    /** 当前对话（工作目录行的摘要与开关；缺省不渲染该行）。 */
    conversationId,
    workdirId,
    workdirDisabled = false,
    /**
     * 当前对话在团队来源上（web 团队端点 / 桌面融合团队对话）：本机会话工作
     * 目录行不渲染——WorkdirSelector 背后的 workdirs.* 全是本机 core 面，团队
     * 服务器上是 workdir-pick 拒绝面（服务端 deny，前端按同一规则隐藏，B-3）。
     */
    teamConversation = false,
    /**
     * 成员面工作路径行（团队上下文所有者 Bot）：Bot 级绑定，选项集改绑入口；
     * undefined = 不渲染。渲染时优先于本机会话工作目录行。
     */
    teamWorkdir,
    onOpenTeamWorkdir,
    /** 管家（D70）不可删除：不渲染「移除 Bot」行。 */
    deletable = true,
    /** Bot 所在左栏分组名（`sidebar.botGroup.sectionName`）；null = 未指定。 */
    groupName = null,
    /** 是否已读到左栏分组归属（未读完时开关禁用并提示，不误报「未指定」）。 */
    groupLoaded = true,
    /** 读取左栏分组归属是否失败。 */
    groupFailed = false,
    /** 失败原因是运行中的 core 缺少该 RPC（旧构建，提示重启应用，不显示重试）。 */
    groupStaleCore = false,
    /** 是否分组负责人（`sidebar.botGroup.leaderBotId === bot.id`）。 */
    groupLeader = false,
    /** 是否管家：管家不能设为分组负责人。 */
    isButler = false,
    /** 是否处于初始化访谈：访谈未完成不能设为分组负责人。 */
    interviewing = false,
    /** Bot 是否为 active（已删除 / 非 active 不能设为分组负责人）。 */
    botActive = true,
    /** 同组已有另一个负责人时的名字（非空 = 开启将替换它）。 */
    otherGroupLeaderName = null,
    /** 设置 / 取消分组负责人（右栏开关，仅桌面单用户；走 `sidebar.setBotLeader`）。 */
    onSetGroupLeader,
    /** 读取左栏分组归属失败后的重试入口。 */
    onRetryGroupLeader,
    /**
     * 「安全与授权」行摘要的授权数：undefined = 当前会话镜像（右栏）；null = 无当前会话
     * 上下文（通讯录详情）显示「—」；数字 = 显式计数。
     */
    accessCount,
    /** 当前页面：home = 配置首页（高频三项 + 详情入口）；details = 详情二级页面。 */
    view = 'home',
    /** 详情二级页面是否自绘顶部返回头（通讯录「数字员工详情」外置自己的返回头时传 false）。 */
    hideDetailsHeader = false,
    onOpenDetails,
    onBackHome,
    onOpenSection,
    onOpenWorkdir,
    onOpenMemory,
    onOpenSkills,
    onOpenWiki,
    onOpenAccess,
    onOpenSchedules,
    onOpenTriggers,
    onOpenWatches,
    onRemoveBot,
  }: {
    profile: BotProfile;
    botId: string;
    source?: SourceId;
    modelOptions?: Array<{ ref: string; label: string }> | null;
    conversationId: string | undefined;
    workdirId: string | null;
    workdirDisabled?: boolean;
    teamConversation?: boolean;
    teamWorkdir?: { summary: string };
    onOpenTeamWorkdir?: () => void;
    deletable?: boolean;
    groupName?: string | null;
    groupLoaded?: boolean;
    groupFailed?: boolean;
    groupStaleCore?: boolean;
    groupLeader?: boolean;
    isButler?: boolean;
    interviewing?: boolean;
    botActive?: boolean;
    otherGroupLeaderName?: string | null;
    onSetGroupLeader?: (enabled: boolean) => void | Promise<void>;
    onRetryGroupLeader?: () => void;
    accessCount?: number | null;
    view?: 'home' | 'details';
    hideDetailsHeader?: boolean;
    onOpenDetails?: () => void;
    onBackHome?: () => void;
    onOpenSection: (section: BotConfigSection) => void;
    onOpenWorkdir: () => void;
    onOpenMemory: () => void;
    onOpenSkills: () => void;
    onOpenWiki: () => void;
    onOpenAccess: () => void;
    onOpenSchedules: () => void;
    onOpenTriggers: () => void;
    onOpenWatches: () => void;
    onRemoveBot: () => void;
  } = $props();

  // 行摘要依赖的 store（与配置表单 / 各详情同一批；列表载入即可读计数）。
  // 首页与详情二级页面共用同一实例：切页不丢摘要、不重复拉取。
  // 团队来源：插件目录读该来源的 `plugins.list`（服务端成员只读投影），
  // 记忆 / 技能按 (source, botId) 分区——**不**触碰本机 plugins / memory / skills 的
  // 本机拉取（团队端点上这些是本机数据，会串源）。本地来源保持原逻辑。
  // 只追踪入参（source / teamConversation / botId）；store 内部的 slices / loading
  // 簿记状态不能进入依赖，否则 load 的同步写回会让 effect 读写同一份 state 无限重跑
  // （effect_update_depth_exceeded）。
  $effect(() => {
    const target = source;
    const team = teamConversation;
    untrack(() => {
      if (team) {
        sourcePlugins.start(target);
        void sourcePlugins.load(target).catch(() => undefined);
      } else {
        plugins.start();
        void plugins.load().catch(() => undefined);
      }
    });
  });
  $effect(() => {
    const id = botId;
    const src = source;
    untrack(() => {
      void memoryStore.load(id, false, src).catch(() => undefined);
    });
  });
  $effect(() => {
    const id = botId;
    const src = source;
    untrack(() => {
      skillsStore.start(src);
      void skillsStore.load(id, false, src);
    });
  });

  // --- 分组负责人（安全与授权；挂在 Bot 所在左栏命名分组上） --------------------
  let groupLeaderBusy = $state(false);
  const groupLeaderRow = $derived(
    groupLeaderRowState({
      teamConversation,
      isButler,
      botActive,
      interviewing,
      groupLoaded,
      groupFailed,
      groupStaleCore,
      groupName,
      groupLeader,
      otherGroupLeaderName,
    }),
  );
  const showGroupLeaderRetry = $derived(
    shouldShowGroupLeaderRetry({
      groupFailed,
      groupStaleCore,
      hasRetryHandler: onRetryGroupLeader !== undefined,
    }),
  );
  const groupLabel = $derived.by(() => {
    const label = groupLeaderGroupLabel({ groupName, groupLoaded, groupFailed });
    if (label.kind === 'named') return label.name;
    if (label.kind === 'unassigned') return t('rightPanel.groupLeader.unassignedGroup');
    return '…';
  });

  async function onToggleGroupLeader(checked: boolean): Promise<void> {
    if (groupLeaderBusy) return;
    groupLeaderBusy = true;
    try {
      await onSetGroupLeader?.(checked);
    } finally {
      groupLeaderBusy = false;
    }
  }

  // --- 行摘要 ---------------------------------------------------------------
  const firstLine = (value: string): string => {
    const line =
      value
        .split('\n')
        .find((entry) => entry.trim().length > 0)
        ?.trim() ?? '';
    return line.length > 24 ? `${line.slice(0, 24)}…` : line;
  };

  // 「安全与授权」摘要：右栏读当前会话镜像；通讯录详情无当前会话上下文时显「—」，
  // 不把别的 Bot / 会话的授权数张冠李戴。
  const accessSummary = $derived(
    accessCount === undefined
      ? t('rightPanel.accessCountSummary', { count: permissions.grants.length })
      : accessCount === null
        ? '—'
        : t('rightPanel.accessCountSummary', { count: accessCount }),
  );

  const personaSummary = $derived(
    firstLine(profile.persona.personality) ||
      firstLine(profile.persona.tone) ||
      firstLine(profile.persona.style) ||
      t('rightPanel.configNotSet'),
  );
  const roleSummary = $derived(
    firstLine(profile.role.expertise) ||
      firstLine(profile.role.responsibilities) ||
      t('rightPanel.configNotSet'),
  );

  const modelSummary = $derived.by(() => {
    const value = profile.runtime.model;
    // 主模型留空 = 跟随设置里的默认主模型，不是「没设置」。
    if (value.length === 0) return t('rightPanel.configFollowDefault');
    // 团队来源：模型标签只取服务端 modelOptions（不查本机设置里的模型清单）。
    if (teamConversation) {
      const option = modelOptions?.find((entry) => entry.ref === value);
      return option?.label ?? value;
    }
    const option = settingsStore.availableModelOptions.find((entry) => entry.ref === value);
    return option?.label ?? value;
  });

  // P2 注入模型：应用 / MCP / 邮箱三行合并为「插件」，摘要 = 与已装清单求交的启用数。
  const pluginCount = $derived(
    teamConversation
      ? enabledPluginCount(profile.runtime.plugin_ids, sourcePlugins.pluginsOf(source))
      : enabledPluginCount(profile.runtime.plugin_ids, plugins.plugins),
  );

  // 团队来源没有本机 InkCop 协作（inkcop.listAgents 在服务端 deny）：恒关闭该行。
  const inkcopOn = $derived(!teamConversation && inkcopCollabEnabled(settingsStore.settings));
  const inkcopSummary = $derived(profile.runtime.inkcop_agent_keys?.length ?? 0);

  const memoryCount = $derived(
    memoryStore.sliceOf(source, botId).loaded ? memoryStore.itemsOf(source, botId).length : null,
  );
  const skillsCount = $derived(
    skillsStore.sliceOf(source, botId).loaded ? skillsStore.skillsOf(source, botId).length : null,
  );

  const networkSummary = $derived(
    profile.runtime.network_policy === 'open'
      ? t('rightPanel.configNetworkOpen')
      : profile.runtime.network_policy === 'allowlist'
        ? t('contacts.networkPolicyAllowlist')
        : t('contacts.networkPolicyNone'),
  );

  // 团队来源没有「浏览器资料」（服务端 settings.get 投影剥掉 browserProfiles，成员面无此能力）：
  // 该行由 visibleBotConfigDetailRows 隐藏，摘要恒空。
  const browserSummary = $derived(
    teamConversation
      ? ''
      : profile.runtime.browser_profile.length === 0
        ? t('rightPanel.configBrowserPrivate')
        : (settingsStore.settings?.browserProfiles.find(
            (entry) => entry.id === profile.runtime.browser_profile,
          )?.name ?? profile.runtime.browser_profile),
  );

  const workdir = $derived(
    conversationId === undefined ? null : workdirs.boundOf(conversationId, workdirId),
  );
  const workdirBindings = $derived(
    conversationId === undefined ? [] : workdirs.bindingsOf(conversationId),
  );
  const workdirSummary = $derived(
    workdir === null
      ? t('workdirs.none')
      : workdirBindings.length > 1
        ? `${workdir.name} +${workdirBindings.length - 1}`
        : workdir.name,
  );
  // 绑定早于最近列表窗口（或事件在面板打开前就过去了）：按 id 回源一次。
  $effect(() => {
    if (conversationId === undefined) return;
    workdirs.ensure(workdirId);
    void workdirs.loadBindings(conversationId);
  });
  const workdirMissing = $derived(workdir !== null && workdir.status === 'missing');
  // 与 WorkdirSelector 一致：Bot 执行中不允许切换工作目录（只读对话是常态禁用，不提示）。
  const workdirRunning = $derived((chat.current?.activeRuns.length ?? 0) > 0);
  const workdirBusy = $derived(workdirDisabled || workdirRunning);
</script>

<div class="space-y-4" data-testid="bot-menu">
  {#if view === 'details'}
    <!-- 「详情」二级页面：顶部返回 + 标题，下方按原分组列出其余低频配置项。 -->
    <div class="space-y-3" data-testid="bot-menu-details">
      {#if !hideDetailsHeader}
        <DetailHeader title={t('rightPanel.configDetails')} onBack={() => onBackHome?.()} />
      {/if}
      <div class="space-y-4">
        {#each BOT_CONFIG_DETAIL_GROUPS as group (group.id)}
          {@const rows = visibleBotConfigDetailRows(group, {
            inkcopEnabled: inkcopOn,
            deletable,
            teamMode: teamConversation,
          })}
          {#if rows.length > 0}
            <ConfigMenuGroup label={t(group.labelKey)}>
              {#each rows as row (row)}
                {#if row === 'persona'}
                  <MenuRow
                    icon={MessageSquareDot}
                    title={t('rightPanel.configRowPersona')}
                    summary={personaSummary}
                    testid="bot-config-row-persona"
                    onclick={() => onOpenSection('persona')}
                  />
                {:else if row === 'role'}
                  <MenuRow
                    icon={ListChecks}
                    title={t('rightPanel.configRowRole')}
                    summary={roleSummary}
                    testid="bot-config-row-role"
                    onclick={() => onOpenSection('role')}
                  />
                {:else if row === 'memory'}
                  <MenuRow
                    icon={Brain}
                    title={t('rightPanel.tabMemory')}
                    summary={memoryCount === null
                      ? '—'
                      : t('rightPanel.memoryCountSummary', { count: memoryCount })}
                    testid="bot-menu-row-memory"
                    onclick={onOpenMemory}
                  />
                {:else if row === 'skills'}
                  <MenuRow
                    icon={Puzzle}
                    title={t('rightPanel.tabSkills')}
                    summary={skillsCount === null
                      ? '—'
                      : t('rightPanel.skillsCountSummary', { count: skillsCount })}
                    testid="bot-menu-row-skills"
                    onclick={onOpenSkills}
                  />
                {:else if row === 'wiki'}
                  <MenuRow
                    icon={BookOpen}
                    title={t('rightPanel.tabWiki')}
                    testid="bot-menu-row-wiki"
                    onclick={onOpenWiki}
                  />
                {:else if row === 'inkcop'}
                  <MenuRow
                    icon={Bot}
                    title={t('rightPanel.configRowInkcop')}
                    summary={String(inkcopSummary)}
                    testid="bot-config-row-inkcop"
                    onclick={() => onOpenSection('inkcop')}
                  />
                {:else if row === 'schedules'}
                  <MenuRow
                    icon={CalendarClock}
                    title={t('rightPanel.tabSchedules')}
                    testid="bot-menu-row-schedules"
                    onclick={onOpenSchedules}
                  />
                {:else if row === 'triggers'}
                  <MenuRow
                    icon={Zap}
                    title={t('triggers.title')}
                    testid="bot-menu-row-triggers"
                    onclick={onOpenTriggers}
                  />
                {:else if row === 'watches'}
                  <MenuRow
                    icon={Eye}
                    title={t('watches.title')}
                    testid="bot-menu-row-watches"
                    onclick={onOpenWatches}
                  />
                {:else if row === 'network'}
                  <MenuRow
                    icon={Globe}
                    title={t('rightPanel.configRowNetwork')}
                    summary={networkSummary}
                    testid="bot-config-row-network"
                    onclick={() => onOpenSection('network')}
                  />
                {:else if row === 'browser'}
                  <MenuRow
                    icon={AppWindow}
                    title={t('rightPanel.configRowBrowser')}
                    summary={browserSummary}
                    testid="bot-config-row-browser"
                    onclick={() => onOpenSection('browser')}
                  />
                {:else if row === 'access'}
                  <MenuRow
                    icon={ShieldCheck}
                    title={t('rightPanel.menuAccessRow')}
                    summary={accessSummary}
                    testid="bot-menu-row-access"
                    onclick={onOpenAccess}
                  />
                {:else if row === 'groupLeader'}
                  <div
                    class="flex items-start justify-between gap-3 px-3 py-2"
                    data-testid="bot-group-leader-row"
                  >
                    <div class="min-w-0">
                      <div class="flex items-center gap-1.5 text-sm">
                        <Crown class="size-3.5 shrink-0 text-muted-foreground" />
                        <span>{t('rightPanel.groupLeader.label')}</span>
                      </div>
                      {#if !teamConversation}
                        <p
                          class="mt-0.5 text-[11px] text-muted-foreground"
                          data-testid="bot-group-leader-group"
                        >
                          {t('rightPanel.groupLeader.currentGroup', { group: groupLabel })}
                        </p>
                      {/if}
                      <p class="mt-0.5 text-[11px] text-muted-foreground">
                        {t(groupLeaderRow.hintKey, groupLeaderRow.hintParams)}
                      </p>
                      {#if showGroupLeaderRetry}
                        <button
                          type="button"
                          class="mt-0.5 text-[11px] font-medium text-primary underline-offset-2 hover:underline"
                          data-testid="bot-group-leader-retry"
                          onclick={onRetryGroupLeader}
                        >
                          {t('rightPanel.groupLeader.retry')}
                        </button>
                      {/if}
                    </div>
                    <Switch
                      checked={groupLeader}
                      disabled={groupLeaderRow.disabled || groupLeaderBusy}
                      onCheckedChange={(checked) => void onToggleGroupLeader(checked === true)}
                      aria-label={t('rightPanel.groupLeader.label')}
                      data-testid="bot-group-leader-switch"
                    />
                  </div>
                {:else if row === 'remove'}
                  <MenuRow
                    icon={Trash2}
                    danger
                    title={t('rightPanel.removeBot')}
                    testid="bot-remove"
                    onclick={onRemoveBot}
                  />
                {/if}
              {/each}
            </ConfigMenuGroup>
          {/if}
        {/each}
      </div>
    </div>
  {:else}
    {#if conversationId !== undefined && teamWorkdir !== undefined}
      <!-- 成员面工作路径行（团队上下文所有者 Bot，B-10）：Bot 级绑定（打开直聊时
           服务端自动绑到会话），摘要 = 绑定目录名；点击进选项集改绑弹框。 -->
      <ConfigMenuGroup>
        <MenuRow
          icon={FolderOpen}
          title={t('teamBot.workdirLabel')}
          summary={teamWorkdir.summary}
          testid="bot-config-row-workdir-team"
          onclick={() => onOpenTeamWorkdir?.()}
        />
      </ConfigMenuGroup>
    {:else if conversationId !== undefined && !teamConversation && !isTeamHidden('workdir-pick')}
      <!-- 本机会话工作目录行（P04）：团队对话不渲染（见 teamConversation 注释）；
           'workdir-pick' 被拒 surfaces 时同样隐藏——选择入口不存在（工作目录由
           服务端 workdirRoots 供给，62.08 §2）。 -->
      <ConfigMenuGroup>
        <MenuRow
          icon={FolderOpen}
          title={t('workdirs.selector')}
          summary={workdirSummary}
          testid="bot-config-row-workdir"
          onclick={onOpenWorkdir}
          disabled={workdirBusy}
          alert={workdirMissing}
        />
        {#if workdirRunning}
          <p
            class="px-3 pb-2 text-[11px] text-muted-foreground"
            data-testid="workdir-switch-blocked-hint"
          >
            {t('workdirs.switchBlocked')}
          </p>
        {/if}
      </ConfigMenuGroup>
    {/if}

    <!-- 高频项：模型与智能体、插件（工作目录行按来源单独渲染在上方）。 -->
    <ConfigMenuGroup>
      {#each BOT_CONFIG_PRIMARY_ROWS as row (row)}
        {#if row === 'model'}
          <MenuRow
            icon={Cpu}
            title={t('rightPanel.configRowModel')}
            summary={modelSummary}
            testid="bot-config-row-model"
            onclick={() => onOpenSection('model')}
          />
        {:else if row === 'plugins'}
          <MenuRow
            icon={Package}
            title={t('botPanel.sections.plugins')}
            summary={pluginCount > 0
              ? t('botPanel.plugins.summaryEnabled', { count: pluginCount })
              : t('botPanel.plugins.summaryNone')}
            testid="bot-config-row-plugins"
            onclick={() => onOpenSection('plugins')}
          />
        {/if}
      {/each}
    </ConfigMenuGroup>

    <!-- 其余低频配置项的入口行：右侧 chevron（MenuRow 自带），点击进「详情」二级页面。 -->
    <ConfigMenuGroup>
      <MenuRow
        icon={SlidersHorizontal}
        title={t('rightPanel.configDetails')}
        testid="bot-menu-row-details"
        onclick={() => onOpenDetails?.()}
      />
    </ConfigMenuGroup>
  {/if}
</div>
