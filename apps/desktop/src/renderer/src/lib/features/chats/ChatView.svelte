<script lang="ts">
  import { ENDPOINT_KIND, IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { ChevronLeft, ChevronRight, MessageSquare, Moon } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { connections } from '$lib/rpc/connections.svelte';
  import { chat } from '$lib/stores/chat.svelte';
  import { getChatSession } from './chat-session-context';
  import { detachedChatHeaderClasses, detachedChatHeaderLayout } from './chat-detached-header';
  import { isSingleBotConversation } from './single-bot-conversation';
  import { shell } from '$lib/stores/shell.svelte';
  import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
  import { sidebarLayout } from '$lib/features/sidebar/sidebar-layout.svelte';
  import { Button } from '$lib/components/ui/button';
  import BotAvatar from '$lib/avatars/BotAvatar.svelte';
  import MemberAvatar from '$lib/features/team/MemberAvatar.svelte';
  import { teamContext } from '$lib/features/team/team-context.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import ProjectView from '$lib/features/project/ProjectView.svelte';
  import MessageList from './MessageList.svelte';
  import Composer from './Composer.svelte';
  import type { ComposerScene } from './composer-config';
  import ChatBanners from './ChatBanners.svelte';
  import ProjectComposeBar from './ProjectComposeBar.svelte';
  import TeamBotCreatePicker from '$lib/features/team/TeamBotCreatePicker.svelte';
  import { composerDrafts } from './composer-drafts.svelte';
  import { createFileDropZone } from './file-drop.svelte';
  import FileDropOverlay from './FileDropOverlay.svelte';
  import SetupRequiredCard from './SetupRequiredCard.svelte';
  import MediaLightbox from './MediaLightbox.svelte';
  import StickiesLayer from './StickiesLayer.svelte';
  import ApprovalDock from '$lib/features/approvals/ApprovalDock.svelte';
  import PermissionModeMenu from '$lib/features/approvals/PermissionModeMenu.svelte';

  /**
   * 聊天区（参考 Grok Bot）：消息列表占满整个高度并在顶部浮层与底部输入坞
   * 之下滚动；输入坞绝对定位在底部，其高度经 bind:clientHeight 动态回填给
   * 消息列表的底部 padding（输入多行增高时消息区让位随之变化）。
   *
   * 单聊：浮动渐隐药丸（点开右栏 / Bot 详情覆盖层）。项目组：ProjectView 的
   * 实心两行顶栏 + 模块内容区，不再有药丸与右栏（WP6）。两者的沟通主体是同一
   * 份 chatBody snippet，一份代码两处渲染。
   */
  const session = getChatSession();
  /** 独立对话窗口（左栏 Bot 双击摘出）：无左栏 / 右栏，自绘标题栏，药丸去点击、权限按钮移右侧。 */
  let { detached = false }: { detached?: boolean } = $props();
  const current = $derived(session.view);
  const hasMessages = $derived(
    (current?.messages.length ?? 0) + session.pendingMessages.length > 0,
  );
  const isProject = $derived(current?.conversation.type === 'project');
  /** 公用 Composer 的场景：项目组 / team-server 真人 DM / 本机数字员工对话。 */
  const composerScene = $derived<ComposerScene>(
    isProject
      ? 'project'
      : session.source !== 'local' && current?.conversation.type === 'dm'
        ? 'team-dm'
        : 'bot',
  );
  // 访谈目录闸门（19/D59）：目录卡未答期间输入禁用——回答只能经卡片提交。
  const pathGateClosed = $derived.by(() => {
    const c = current;
    if (c === null || !isSingleBotConversation(c.conversation.type)) return false;
    if (c.conversation.bot?.setupState !== 'interviewing') return false;
    const card = [...c.messages]
      .reverse()
      .find(
        (m) =>
          m.kind === 'system_event' &&
          'event' in m.content &&
          m.content.event === 'bot_setup_path_question',
      );
    if (card === undefined) return false;
    return !c.messages.some((m) => m.seq > card.seq && m.senderType === 'user');
  });
  const composerHint = $derived(pathGateClosed ? t('chats.setupPathGateHint') : undefined);
  /**
   * dm 会话头（T5，62.04 §3/§7）：dm 没有 Bot——标题是对端成员名（自我会话
   * 标题「我」）。web 团队端点解析统一走 teamContext.dmPeerView；T7 桌面
   * 融合视图的团队来源按来源解析（contacts.dmPeerViewOf，含离开态提示）。
   * 非团队上下文不会出现 dm 会话（名册为空、入口不存在），此分支在现状下不可达。
   */
  const dmHeaderSource = $derived(session.source === 'local' ? null : session.source);
  const dmHeader = $derived(
    dmHeaderSource === null
      ? {
          ...teamContext.dmPeerView(current?.conversation.peerPrincipalIds ?? null),
          awayNote: null as string | null,
        }
      : contacts.dmPeerViewOf(dmHeaderSource, current?.conversation.peerPrincipalIds ?? null),
  );
  const headerTitle = $derived(
    current === null
      ? ''
      : // 已删除 Bot 的占位行 name 为空串，回退其 id（设计/01：显示为 id）。
        current.conversation.bot?.name ||
          current.conversation.bot?.id ||
          current.conversation.directBotId ||
          (current.conversation.type === 'dm' ? dmHeader.title : '') ||
          t('rightPanel.title'),
  );
  const isDm = $derived(current?.conversation.type === 'dm');
  /** dm 名字未就绪（名册未到且无本地名字缓存）：标题渲染骨架，不闪主体 id。 */
  const dmHeaderPending = $derived(isDm && dmHeader.pending);
  /**
   * pending 兜底：名册请求失败 / 团队连接迟迟不就绪时不能永远转圈。超过
   * 5s 仍未结算就回退显示现有标题（通常是主体 id），等成员资料 / 名册到达
   * 后由 dmHeader 的正常解析覆盖（侧栏名册 / 好友切片到达即收敛）。
   */
  let dmPendingExpired = $state(false);
  /** 当前计时对应的会话 id：切换 dm 时复位兜底，避免上一个会话的判定
   *  直接套到新会话上（新会话第一帧就上屏 id）。 */
  let dmPendingTarget: string | null = null;
  $effect(() => {
    // 用「来源 + 稳定会话 id」：消息 / 运行状态更新会替换 current 对象，不能让
    // 这些更新重置兜底计时（繁忙 dm 上会永远停在骨架）；跨来源同 id 也不串计时。
    const conversationKey = `${session.source}:${session.conversationId}`;
    if (!dmHeaderPending) {
      dmPendingExpired = false;
      dmPendingTarget = null;
      return;
    }
    if (dmPendingTarget !== conversationKey) {
      dmPendingTarget = conversationKey;
      dmPendingExpired = false;
    }
    const timer = setTimeout(() => (dmPendingExpired = true), 5000);
    return () => clearTimeout(timer);
  });
  const dmShowSkeleton = $derived(dmHeaderPending && !dmPendingExpired);
  // dm 标题 / 头像只复用侧栏已有的成员数据（名册 / 好友切片 / 私有备注缓存），
  // 药丸不再额外拉成员资料——侧栏正确的数据在这里必须同源。
  /**
   * 团队来源的离线只读（T8，62.10 §2）：团队连接断开（offline / reconnecting /
   * 未认证）时当前会话由缓存提供——输入坞置灰 + 「离线只读」横幅（无离线发送
   * 队列）。本机来源恒 false（core 单例自管重连，横幅体系不变）。
   */
  const teamOffline = $derived(
    session.source !== 'local' && connections.get(session.source).status !== 'connected',
  );
  const composerReadOnly = $derived(
    current!.conversation.readOnly || pathGateClosed || teamOffline,
  );
  const panelCollapsed = $derived(shell.rightPanelCollapsed);
  // 窄屏（33-narrow-layout）：无右栏分栏，药丸点击开 Bot 详情覆盖层；顶部
  // 左上角是「返回列表」按钮（macOS 让出红绿灯占位）。本组件只在已选中会话
  // 时被 NarrowShell 渲染，空态分支窄屏不可达。
  const narrow = $derived(!detached && narrowLayout.narrow);
  // Bot 详情走全屏覆盖层：窄屏，或宽屏但窗口放不下并排右栏（sidebar-layout.ts）。
  const panelOverlay = $derived(sidebarLayout.panelAsOverlay);
  const isMac = IS_MAC_DESKTOP;
  const detachedHeader = $derived.by(() => {
    if (!detached) return null;
    const layout = detachedChatHeaderLayout({ isMac });
    return { layout, classes: detachedChatHeaderClasses(layout) };
  });

  /**
   * 父视图级文件拖拽附加（file-drop.svelte.ts）：单聊分支整片区域拖入文件即
   * 附加到当前会话（项目组分支由 ProjectView 自己接）。门禁与输入坞一致：
   * 只读（含访谈目录闸门）时不收；上传链路同一份 composerDrafts。
   */
  const fileDropZone = createFileDropZone({
    enabled: () =>
      current !== null && !(current.conversation.readOnly || pathGateClosed || teamOffline),
    onFiles: (files) => {
      const conversationId = current?.conversation.id;
      if (conversationId !== undefined) composerDrafts.uploadFiles(conversationId, files);
    },
  });

  let composerDockHeight = $state(0);
</script>

<!--
  沟通主体：浮动提示条 + 消息列表 + 输入坞 + 便签层 + 媒体灯箱。单聊直接渲染
  （topInset 56 = 药丸高度）；项目组由 ProjectView 在内容区渲染（顶栏是实心块，
  只留 12px 呼吸空隙）。snippet 里 current 已由外层分支保证非空。
-->
{#snippet chatBody(topInset: number, bannerTopClass: string)}
  <!-- 浮动提示条（只读 / 团队离线只读 / 确认模式 / 执行失败） -->
  <ChatBanners topClass={bannerTopClass} {teamOffline} />

  {#if hasMessages}
    <MessageList
      {topInset}
      bottomInset={composerDockHeight}
      composerInsertable={!composerReadOnly}
    />
  {/if}

  <!--
    底部输入坞：有消息时绝对定位在底部（消息列表按其高度让位）；
    无消息时垂直居中（docs/design/12-ui-layout.md 焦点一）。
  -->
  <div
    class="absolute z-30 {hasMessages
      ? 'inset-x-0 bottom-0'
      : 'top-1/2 right-0 left-0 -translate-y-1/2 px-4'}"
    bind:clientHeight={composerDockHeight}
    data-testid="composer-dock"
    data-centered={hasMessages ? 'false' : 'true'}
  >
    <!--
      底部遮罩（仅消息模式）：上段渐变（背景色→透明）占 1/3、下段实色背景
      占 2/3，纵向拼满坞体高度，滚入坞后的消息先在渐变段淡出、再被实色段
      完全盖住。-z-10 垫在坞内交互内容之下（坞 z-30 自成层，仍整体盖住
      消息列表），pointer-events-none 不拦截任何操作。
    -->
    {#if hasMessages}
      <div
        class="pointer-events-none absolute inset-x-0 top-0 -z-10 h-1/3 bg-gradient-to-t from-background to-background/0"
        aria-hidden="true"
      ></div>
      <div
        class="pointer-events-none absolute inset-x-0 top-1/3 bottom-0 -z-10 bg-background"
        aria-hidden="true"
      ></div>
    {/if}
    <ApprovalDock conversationId={current!.conversation.id} />
    {#if session.setupRequirement}
      <!--
        缺设置引导卡（docs/design/18-inline-setup.md）：发送门禁置起或最近
        失败 run 携带结构化 setup 时出现在输入坞上方——对话的注意力位置；
        无消息（门禁）与有消息（失败改判）两种场景都可见。完成设置后原
        对话自动继续。
      -->
      <div class="pb-2" data-testid="setup-required-wrap">
        <SetupRequiredCard requirement={session.setupRequirement} />
      </div>
    {/if}
    <Composer
      scene={composerScene}
      readOnly={composerReadOnly}
      readOnlyHint={composerHint ?? (teamOffline ? t('team.offlineReadOnlyHint') : undefined)}
      centered={!hasMessages}
    />
  </div>
  <!--
    便签层（辅助阅读）：浮在消息列表上层、顶部浮层与输入坞之下；放在
    顶栏之后保证卡片的 no-drag 矩形按 DOM 顺序覆盖顶部拖拽区（app.css）。
  -->
  <StickiesLayer conversationId={current!.conversation.id} />
  <!-- 媒体灯箱（docs/design/20-conversation-media.md）：消息附件图片/音视频的放大预览。
       组件内部 portal 到 body 末尾 + no-drag，否则顶部 drag 区矩形会盖住顶栏按钮 -->
  <MediaLightbox />
{/snippet}

<!-- 独立对话窗口标题栏里的 Bot 药丸：仅展示（点击行为已移除），落在拖拽区里，
     视觉沿用主窗口药丸（圆角 / 毛玻璃 / 阴影 / 头像与名称）。 -->
{#snippet detachedBotPill()}
  <div
    class="flex h-10 max-w-48 min-w-0 items-center gap-1.5 rounded-full border border-border/25 bg-background/75 py-0 pr-2.5 pl-1.5 text-sm font-medium shadow-xl backdrop-blur-xl backdrop-saturate-150 dark:border-input/25 dark:bg-background/75"
    data-testid="detached-bot-pill"
    data-interactive="false"
  >
    <BotAvatar
      botId={current!.conversation.directBotId ?? ''}
      name={headerTitle}
      avatar={current!.conversation.bot?.avatar ?? null}
      accentColor={current!.conversation.bot?.accentColor ?? null}
      mask={current!.conversation.bot?.avatarMask ?? null}
      padding={current!.conversation.bot?.avatarPadding ?? null}
      class="size-7"
      fallbackClass="text-[10px]"
    />
    <span class="min-w-0 truncate pr-1.5">{headerTitle}</span>
  </div>
{/snippet}

{#if chat.composingProject}
  <!-- The whole compose view is a drag area (like the empty state); the compose
       bar and its candidate list are app-no-drag themselves, declared later so
       no-drag wins where they overlap. -->
  <div class="app-drag relative h-full min-h-0 min-w-0 flex-1" data-testid="project-compose-view">
    <div
      class="wco-inset-end absolute inset-x-0 top-0 z-30 px-4 pt-3 {narrow && isMac ? 'pl-20' : ''}"
    >
      <ProjectComposeBar />
    </div>
  </div>
{:else if chat.teamBotCreate !== null}
  <!-- 多团队服务器下的新建服务端 Bot：先选服务器，再创建并进入访谈。 -->
  <TeamBotCreatePicker />
{:else if !current}
  <div class="app-drag flex h-full flex-1 items-center justify-center p-8" data-testid="chat-empty">
    <div class="text-center text-muted-foreground">
      <MessageSquare class="mx-auto mb-3 size-8 opacity-60" aria-hidden="true" />
      <p class="text-sm">{t('chats.empty')}</p>
    </div>
  </div>
{:else if isProject}
  <!-- 项目组外壳：实心两行顶栏 + 模块内容区；沟通主体是同一份 chatBody（始终挂载）。 -->
  <ProjectView {chatBody} />
{:else}
  <!-- h-full：Pane 是块级盒子，聊天区以绝对定位布局，必须显式取满高度 -->
  <!-- svelte-ignore a11y_no_static_element_interactions --><!-- 整片 drop 区无指针交互语义；键盘路径走输入坞的 + 键 -->
  <div
    class="relative h-full min-h-0 min-w-0 flex-1"
    data-testid="chat-view"
    data-readonly={current.conversation.readOnly}
    ondragover={fileDropZone.onDragOver}
    ondragleave={fileDropZone.onDragLeave}
    ondrop={fileDropZone.onDrop}
  >
    {#if detachedHeader !== null}
      <!-- 独立对话窗口的自绘标题栏：药丸去掉点击行为（mac 居中 / Windows、Linux 靠左），
           权限按钮移到右侧；整条头部即窗口拖拽区（app-drag），按钮各自 no-drag。
           Windows / Linux 的 wco-inset-end 给原生 caption 三键让位。 -->
      <header
        class={detachedHeader.classes.header}
        data-testid="detached-chat-header"
        data-pill-placement={detachedHeader.layout.pillPlacement}
      >
        {@render detachedBotPill()}
        <div class={detachedHeader.classes.permissionWrap}>
          <PermissionModeMenu
            conversationId={current.conversation.id}
            source={session.viewSource}
          />
        </div>
      </header>
    {:else}
      <!-- 顶部 Bot 药丸：点击切换右栏；收起时右侧「>」提示可展开。
           窄屏：左上角返回列表（chat.leaveCurrent），药丸跟在返回之后、可截断，
           点击打开 Bot 详情覆盖层（NarrowShell）。 -->
      <header
        class="absolute inset-x-0 top-0 z-30 flex h-16 items-center gap-2
        {ENDPOINT_KIND === 'remote'
          ? 'bg-background'
          : 'app-drag bg-gradient-to-b from-background to-background/0'} {narrow
          ? 'wco-inset-end justify-start ' + (isMac ? 'pr-3 pl-20' : 'px-3')
          : 'justify-center'}"
      >
        {#if narrow}
          <Button
            variant="ghost"
            size="icon"
            class="app-no-drag size-9 shrink-0 rounded-full text-muted-foreground hover:text-foreground"
            onclick={() => chat.leaveCurrent()}
            aria-label={t('narrow.back')}
            title={t('narrow.back')}
            data-testid="narrow-back-button"
          >
            <ChevronLeft class="size-5" aria-hidden="true" />
          </Button>
        {/if}
        {#if isDm}
          <!-- dm 会话头（T5）：对端成员头像 + 名字 + 在线状态点。药丸可点击，
             与 Bot 药丸同款开合右栏（窄屏打开联系人详情覆盖层）——右栏展示
             对端资料与当前用户维护的私有备注（别名 / 标签等，2026-11）。 -->
          <Button
            variant="outline"
            class="app-no-drag h-10 min-w-0 cursor-pointer gap-1.5 rounded-full border-border/25 bg-background/75 py-0 pr-2.5 pl-1.5 text-sm font-medium shadow-xl backdrop-blur-xl backdrop-saturate-150 transition-colors duration-200 hover:bg-background dark:border-input/25 dark:bg-background/75 dark:hover:bg-background"
            onclick={panelOverlay
              ? () => narrowLayout.openBotDetail()
              : () => shell.toggleRightPanel()}
            title={panelOverlay
              ? t('memberProfile.panelTitle')
              : panelCollapsed
                ? t('memberProfile.panelExpand')
                : t('memberProfile.panelCollapse')}
            data-testid="dm-header"
          >
            <MemberAvatar
              name={dmShowSkeleton ? '' : headerTitle}
              avatar={dmHeader.avatar}
              state={dmHeader.state}
              class="size-7"
              testId="dm-header-avatar"
            />
            <span class="max-w-48 truncate pr-1.5">
              {#if dmShowSkeleton}
                <span
                  class="inline-block h-3.5 w-24 animate-pulse rounded bg-muted align-middle"
                  aria-hidden="true"
                  data-testid="dm-header-name-loading"
                ></span>
              {:else}
                {headerTitle}
              {/if}
            </span>
            <!-- 离开态提示（T7，62.01 S10/S12）：月牙 + 「已离开，消息将积攒待回」；
               分身开启时显示「将由其分身处理」。 -->
            {#if dmHeader.state === 'away' && dmHeader.peerId !== null}
              <span
                class="flex shrink-0 items-center gap-1 pr-1 text-[10px] font-normal text-amber-600 dark:text-amber-400"
                data-testid="dm-away-hint"
                title={dmHeader.awayNote ?? t('team.dmAwayHint')}
              >
                <Moon class="size-3" aria-hidden="true" />
                {dmHeader.awayNote ?? t('team.dmAwayHint')}
              </span>
            {/if}
            {#if panelCollapsed && !panelOverlay}
              <!-- 收起时的展开提示（与 Bot 药丸同款，hover 才占宽）。 -->
              <span
                class="-ml-1.5 flex w-0 overflow-hidden transition-[width] duration-200 ease-out group-hover/button:w-5"
              >
                <ChevronRight
                  class="ml-1.5 size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-200 group-hover/button:opacity-100"
                  aria-hidden="true"
                  data-testid="dm-panel-expand-hint"
                />
              </span>
            {/if}
          </Button>
        {:else}
          <Button
            variant="outline"
            class="app-no-drag h-10 min-w-0 cursor-pointer gap-1.5 rounded-full border-border/25 bg-background/75 py-0 pr-2.5 pl-1.5 text-sm font-medium shadow-xl backdrop-blur-xl backdrop-saturate-150 transition-colors duration-200 hover:bg-background dark:border-input/25 dark:bg-background/75 dark:hover:bg-background"
            onclick={panelOverlay
              ? () => narrowLayout.openBotDetail()
              : () => shell.toggleRightPanel()}
            title={panelOverlay
              ? t('rightPanel.title')
              : panelCollapsed
                ? t('chatHeader.expandPanel')
                : t('chatHeader.collapsePanel')}
            data-testid="right-panel-toggle"
          >
            <BotAvatar
              botId={current.conversation.directBotId ?? ''}
              name={headerTitle}
              avatar={current.conversation.bot?.avatar ?? null}
              accentColor={current.conversation.bot?.accentColor ?? null}
              mask={current.conversation.bot?.avatarMask ?? null}
              padding={current.conversation.bot?.avatarPadding ?? null}
              class="size-7"
              fallbackClass="text-[10px]"
            />
            <span class="max-w-48 truncate pr-1.5">{headerTitle}</span>
            {#if panelCollapsed && !panelOverlay}
              <!-- 展开提示只在 hover 时浮现（参考 Grok），展开态不再显示箭头。
                 外层宽度 0 → 内容宽（6px 间距 + 14px 图标）撑开按钮，-ml-1.5 抵消按钮自身的
                 gap-1.5，未 hover 时按钮宽度与没有提示时完全一致 -->
              <span
                class="-ml-1.5 flex w-0 overflow-hidden transition-[width] duration-200 ease-out group-hover/button:w-5"
              >
                <ChevronRight
                  class="ml-1.5 size-3.5 shrink-0 text-muted-foreground opacity-0 transition-opacity duration-200 group-hover/button:opacity-100"
                  aria-hidden="true"
                  data-testid="panel-expand-hint"
                />
              </span>
            {/if}
          </Button>
          <PermissionModeMenu
            conversationId={current.conversation.id}
            source={session.viewSource}
            projectLeadBotId={current.conversation.type === 'project'
              ? (current.conversation.leadBotId ?? null)
              : undefined}
          />
        {/if}
      </header>
    {/if}

    {@render chatBody(56, 'top-14')}
    <!-- 拖拽提示浮层：文件拖到视图上方时整片加罩（pointer-events-none）。 -->
    <FileDropOverlay active={fileDropZone.dragActive} />
  </div>
{/if}
