<script lang="ts">
  import { t, settingFieldHint, settingFieldText, type MessageKey } from '$lib/i18n';
  import { getSettingItem } from '@kepcup/shared';
  import { toast } from 'svelte-sonner';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import { ChevronLeft, ChevronRight } from '@lucide/svelte';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import SettingsCatalogFields from './SettingsCatalogFields.svelte';
  import TaintGuardSection from './TaintGuardSection.svelte';
  import { generalSettingsViewForAnchor, type GeneralSettingsView } from './general-section-view';
  import {
    CHAT_DISPLAY_LOCKED_KEYS,
    CHAT_DISPLAY_TOGGLE_KEYS,
    type ChatDisplayLockedKey,
    type ChatDisplayToggleKey,
  } from '../chats/chat-display';
  import { hasNonButlerBot, showButlerSetting } from '../sidebar/butler';
  import { showBotPairsSetting } from '../bot-pairs/bot-pairs-view';
  import { chatDisplay } from '../chats/chat-display.svelte';

  /**
   * 是否停在二级子视图。设置页据此收起同分区里的「外观」：进入以后只留这一组
   * 自己的条目。只向外通知，父级不回写。
   */
  let { onDrilled }: { onDrilled?: (drilled: boolean) => void } = $props();

  /**
   * 设置页「通用」：开机自启（P13-B）+ 工作台侧栏入口（D90，默认关）+
   * 显示“管家”开关 + 员工文件夹信任 + 三个收敛条目。更新状态与版本展示
   * 已迁到「关于」分区（AboutSection）。
   *
   * 收敛条目：点击后整个通用分区切换成对应内容，列表本身不被大块设置占据——
   * - 「任务引擎高级设置」（原任务 Loop 区块，D93：经 `SettingsCatalogFields`
   *   渲染 `general.task-loop`；任务详情展示方式 `general.task-view-mode` 也在这里）；
   * - 「对话引擎高级设置」（`general.conversation-compaction`：自动压缩、阈值、
   *   保留轮数）；
   * - 「对话信息展示设置」（对话列表内容可控显示：锁定类始终显示，通知 /
   *   过程类勾选后常驻、未勾选时未读条目仍会出现（30 天窗口内），读过并
   *   切换会话后收起；勾选状态存渲染层 localStorage，通知已读游标存
   *   IndexedDB，见 chats/chat-display.ts）。
   */

  /** 宽屏读 settingsAnchor，窄屏读 narrowSettingsAnchor（两者不会同时作为本次深链）。 */
  function activeSettingsAnchor(): string | null {
    return shell.narrowSettingsOpen ? shell.narrowSettingsAnchor : shell.settingsAnchor;
  }

  let view = $state<GeneralSettingsView>('root');
  /**
   * 已经按这个锚点切过子视图。锚点还在时返回列表不会被同一锚点立刻打回去；
   * 锚点被滚动消费清空后复位，下次同一深链还能再切。
   * `$effect.pre` 在绘制前切入，深链滚动才能找到子视图里的锚点。
   */
  let appliedAnchor = $state<string | null>(null);

  $effect.pre(() => {
    const anchor = activeSettingsAnchor();
    if (anchor !== appliedAnchor) {
      appliedAnchor = anchor;
      const next = generalSettingsViewForAnchor(anchor);
      if (next !== null) view = next;
    }
    // 与 view 同一轮绘制前同步：按钮切入子视图时外观一起收起，不会先闪一帧。
    onDrilled?.(view !== 'root');
  });

  let autostart = $state(true);
  // D96 远程端点（web 构建）：登录项是 OS 级桌面动作，按 capabilities 置灰不隐藏
  // （§3.2）；其余行（工作台 / 任务引擎 / 对话引擎）照常可用。
  const canLaunchAtLogin = $derived(endpointSupports('launch-at-login'));
  /** 点击后的乐观值；与 store 一致后清掉，避免往返期间被旧快照打回。 */
  let workbenchOverride = $state<boolean | null>(null);
  const workbench = $derived(
    workbenchOverride !== null
      ? workbenchOverride
      : settingsStore.settings?.workbenchEnabled === true,
  );
  /** 「显示管家」行：仅当存在非管家 Bot 时显示（只有管家一个 Bot 时隐藏）。 */
  const showButlerRow = $derived(hasNonButlerBot(contacts.bots));
  let showButlerOverride = $state<boolean | null>(null);
  const showButler = $derived(
    showButlerOverride !== null ? showButlerOverride : showButlerSetting(settingsStore.settings),
  );
  /** 行标签与提示以设置目录条目为单一来源（与设置卡 / 工具读同一份定义）。 */
  const showButlerEntry = getSettingItem('general.show-butler');
  const showButlerField = showButlerEntry?.fields[0];
  /** 「显示数字员工之间的对话」行：始终可设置；打开后左栏显示 Bot↔Bot 对话分组。 */
  let showBotPairsOverride = $state<boolean | null>(null);
  const showBotPairs = $derived(
    showBotPairsOverride !== null
      ? showBotPairsOverride
      : showBotPairsSetting(settingsStore.settings),
  );
  const showBotPairsEntry = getSettingItem('general.show-bot-pairs');
  const showBotPairsField = showBotPairsEntry?.fields[0];

  $effect(() => {
    const settings = settingsStore.settings;
    if (settings) {
      autostart = settings.launchAtLogin;
      // store 已跟上乐观值 → 放下 override，侧栏与其它订阅直接读 store。
      if (workbenchOverride !== null && settings.workbenchEnabled === workbenchOverride) {
        workbenchOverride = null;
      }
      if (showButlerOverride !== null && showButlerSetting(settings) === showButlerOverride) {
        showButlerOverride = null;
      }
      if (showBotPairsOverride !== null && showBotPairsSetting(settings) === showBotPairsOverride) {
        showBotPairsOverride = null;
      }
    }
  });

  // 打包后的应用：主进程应用登录项后推送结果；失败给出原因，成功也提示
  // （BR-P13-008：消费 settings.autostartApplied，开关的 OS 侧结果可见）。
  $effect(() => {
    const off = window.kepcup.onAutostartResult((result) => {
      if (result.outcome === 'failed') {
        toast.error(t('settings.launchAtLoginFailed', { reason: result.reason ?? '' }));
      } else {
        toast.success(
          t('settings.autostartApplied', {
            state: result.enabled
              ? t('settings.autostartStateOn')
              : t('settings.autostartStateOff'),
          }),
        );
      }
    });
    return off;
  });

  function toggleAutostart(checked: boolean): void {
    void settingsStore.update({ launchAtLogin: checked });
  }

  /**
   * 设置页手动开关：与定时任务数量 / 引导弹窗无关，随时可开可关。
   * 自排任务 >3 且仍关闭时只由 WorkbenchNudge 弹引导，绝不在此按数量强关或拦截。
   * 写入后核对回读：若 core 未落库（例如进程仍跑着旧 schema），立刻提示并回滚乐观态。
   */
  async function toggleWorkbench(checked: boolean): Promise<void> {
    workbenchOverride = checked;
    try {
      const next = await settingsStore.update({ workbenchEnabled: checked });
      if (next.workbenchEnabled !== checked) {
        workbenchOverride = null;
        toast.error(t('settings.workbenchEnabledPersistFailed'));
      }
    } catch (error) {
      workbenchOverride = null;
      toast.error(
        t('settings.workbenchEnabledPersistFailed') +
          (error instanceof Error && error.message ? `（${error.message}）` : ''),
      );
    }
  }

  /**
   * 「显示管家」开关：保存到全局设置后，侧栏据此隐藏 / 显示管家会话条目。
   * 与工作台开关同流程：写入后核对回读，core 未落库就提示并回滚乐观态。
   */
  async function toggleShowButler(checked: boolean): Promise<void> {
    showButlerOverride = checked;
    try {
      const next = await settingsStore.update({ showButler: checked });
      if (next.showButler !== checked) {
        showButlerOverride = null;
        toast.error(t('settings.showButlerPersistFailed'));
      }
    } catch (error) {
      showButlerOverride = null;
      toast.error(
        t('settings.showButlerPersistFailed') +
          (error instanceof Error && error.message ? `（${error.message}）` : ''),
      );
    }
  }

  /**
   * 「显示数字员工之间的对话」开关：保存到全局设置后，左栏据此显示 / 隐藏 Bot↔Bot 对话分组。
   * 与「显示管家」同流程：写入后核对回读，core 未落库就提示并回滚乐观态。
   */
  async function toggleShowBotPairs(checked: boolean): Promise<void> {
    showBotPairsOverride = checked;
    try {
      const next = await settingsStore.update({ showBotPairs: checked });
      if (next.showBotPairs !== checked) {
        showBotPairsOverride = null;
        toast.error(t('settings.showBotPairsPersistFailed'));
      }
    } catch (error) {
      showBotPairsOverride = null;
      toast.error(
        t('settings.showBotPairsPersistFailed') +
          (error instanceof Error && error.message ? `（${error.message}）` : ''),
      );
    }
  }

  function chatDisplayLabel(key: ChatDisplayLockedKey | ChatDisplayToggleKey): string {
    return t(`settings.chatDisplay.${key}` as MessageKey);
  }
  function chatDisplayHint(key: ChatDisplayLockedKey | ChatDisplayToggleKey): string {
    return t(`settings.chatDisplay.${key}Hint` as MessageKey);
  }
</script>

<section class="space-y-3" data-testid="settings-general">
  {#if view === 'root'}
    <h3 class="text-sm font-medium">{t('settings.generalSection')}</h3>
    <label class="flex items-start gap-3" class:opacity-50={!canLaunchAtLogin}>
      <Checkbox
        disabled={!canLaunchAtLogin}
        bind:checked={autostart}
        onCheckedChange={(checked) => toggleAutostart(checked === true)}
        data-testid="settings-launch-at-login"
      />
      <span class="grid gap-0.5">
        <Label class="font-medium" title={canLaunchAtLogin ? undefined : t('settings.desktopOnly')}>
          {t('settings.launchAtLogin')}
        </Label>
        <span class="text-xs text-muted-foreground">{t('settings.launchAtLoginHint')}</span>
      </span>
    </label>
    <label class="flex items-start gap-3" data-settings-anchor="general-workbench">
      <Checkbox
        checked={workbench}
        onCheckedChange={(checked) => void toggleWorkbench(checked === true)}
        data-testid="settings-workbench-enabled"
      />
      <span class="grid gap-0.5">
        <Label class="font-medium">{t('settings.workbenchEnabled')}</Label>
        <span class="text-xs text-muted-foreground">{t('settings.workbenchEnabledHint')}</span>
      </span>
    </label>
    <!-- Bot 文件夹信任模式（D154 补充 2）：全局安全开关，默认开启；卡片标题 /
         摘要由设置目录条目渲染（摘要写明默认开启、关闭后恢复严格权限）。 -->
    {#if showButlerRow && showButlerEntry && showButlerField}
      <!-- 显示“管家”：仅当存在非管家 Bot 时显示；关闭只隐藏侧栏管家条目，
           不影响已打开的管家对话 / 工作台 / 审批。 -->
      <label class="flex items-start gap-3" data-settings-anchor="general-show-butler">
        <Checkbox
          checked={showButler}
          onCheckedChange={(checked) => void toggleShowButler(checked === true)}
          data-testid="settings-show-butler"
        />
        <span class="grid gap-0.5">
          <Label class="font-medium">
            {settingFieldText(showButlerEntry.id, showButlerField.name, showButlerField.label)}
          </Label>
          <span class="text-xs text-muted-foreground">
            {settingFieldHint(showButlerEntry.id, showButlerField.name, showButlerField.hint ?? '')}
          </span>
        </span>
      </label>
    {/if}
    {#if showBotPairsEntry && showBotPairsField}
      <!-- 显示数字员工之间的对话：默认关闭；打开后左栏显示 Bot↔Bot 对话分组，
           不影响委派、消息与对话记录。 -->
      <label class="flex items-start gap-3" data-settings-anchor="general-show-bot-pairs">
        <Checkbox
          checked={showBotPairs}
          onCheckedChange={(checked) => void toggleShowBotPairs(checked === true)}
          data-testid="settings-show-bot-pairs"
        />
        <span class="grid gap-0.5">
          <Label class="font-medium">
            {settingFieldText(
              showBotPairsEntry.id,
              showBotPairsField.name,
              showBotPairsField.label,
            )}
          </Label>
          <span class="text-xs text-muted-foreground">
            {settingFieldHint(
              showBotPairsEntry.id,
              showBotPairsField.name,
              showBotPairsField.hint ?? '',
            )}
          </span>
        </span>
      </label>
    {/if}
    <div data-settings-anchor="general-taint-guard">
      <TaintGuardSection />
    </div>
    <div data-settings-anchor="general-bot-home-trust">
      <SettingsCatalogFields itemIds={['general.bot-home-trust']} />
    </div>
    <!-- 任务并发上限（设置 → 通用）：全局 / 本对话两个整数上限，改完即时生效
         （目录条目 general.task-concurrency）。 -->
    <div data-settings-anchor="general-task-concurrency">
      <SettingsCatalogFields itemIds={['general.task-concurrency']} />
    </div>
    <!-- 收敛条目：点击整区切换内容，通用列表只留一行。
         锚点由页面静态写（覆盖率扫描只认字面量）。任务 Loop / 对话信息展示的深链
         落在这一行；对话压缩的锚点在子视图里（深链会先切入），这里再留一份，
         子视图还没挂上时滚动仍能落到这一行。 -->
    <button
      type="button"
      class="flex w-full items-center justify-between gap-3 rounded-md px-1 py-1.5 text-left transition-colors hover:bg-accent"
      onclick={() => (view = 'conversation-engine')}
      data-settings-anchor="general-conversation-compaction"
      data-testid="settings-conversation-engine"
    >
      <span class="grid gap-0.5">
        <span class="text-sm font-medium">{t('settings.conversationEngineAdvanced')}</span>
        <span class="text-xs text-muted-foreground">
          {t('settings.conversationEngineAdvancedHint')}
        </span>
      </span>
      <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
    <button
      type="button"
      class="flex w-full items-center justify-between gap-3 rounded-md px-1 py-1.5 text-left transition-colors hover:bg-accent"
      onclick={() => (view = 'task-engine')}
      data-settings-anchor="general-task-loop"
      data-testid="settings-task-loop"
    >
      <span class="grid gap-0.5">
        <span class="text-sm font-medium">{t('settings.taskEngineAdvanced')}</span>
        <span class="text-xs text-muted-foreground">{t('settings.taskEngineAdvancedHint')}</span>
      </span>
      <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
    <button
      type="button"
      class="flex w-full items-center justify-between gap-3 rounded-md px-1 py-1.5 text-left transition-colors hover:bg-accent"
      onclick={() => (view = 'chat-display')}
      data-settings-anchor="general-chat-display"
      data-testid="settings-chat-display"
    >
      <span class="grid gap-0.5">
        <span class="text-sm font-medium">{t('settings.chatDisplaySettings')}</span>
        <span class="text-xs text-muted-foreground">{t('settings.chatDisplaySettingsHint')}</span>
      </span>
      <ChevronRight class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    </button>
  {:else if view === 'task-engine'}
    <!-- 任务引擎高级设置：展示方式（general.task-view-mode）+ 任务 Loop。
         无圆角边框，占满分区；卡片内的保存走条目级 settings.items.apply。 -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        class="flex items-center gap-0.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        onclick={() => (view = 'root')}
        data-testid="settings-general-back"
      >
        <ChevronLeft class="size-4" aria-hidden="true" />
        {t('common.back')}
      </button>
    </div>
    <h3 class="text-sm font-medium">{t('settings.taskEngineAdvanced')}</h3>
    <div data-settings-anchor="general-task-view-mode">
      <SettingsCatalogFields itemIds={['general.task-view-mode']} />
    </div>
    <SettingsCatalogFields itemIds={['general.task-loop']} />
  {:else if view === 'conversation-engine'}
    <!-- 对话引擎高级设置：自动压缩、阈值、保留轮数
         （目录条目 general.conversation-compaction）。 -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        class="flex items-center gap-0.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        onclick={() => (view = 'root')}
        data-testid="settings-general-back"
      >
        <ChevronLeft class="size-4" aria-hidden="true" />
        {t('common.back')}
      </button>
    </div>
    <h3 class="text-sm font-medium">{t('settings.conversationEngineAdvanced')}</h3>
    <div data-settings-anchor="general-conversation-compaction">
      <SettingsCatalogFields itemIds={['general.conversation-compaction']} />
    </div>
  {:else}
    <!-- 对话信息展示设置：锁定类（对话本身）始终显示；可开关类勾选后常驻，
         未勾选时未读条目仍会出现（30 天窗口内），读过并切换会话后收起。
         勾选即时生效落渲染层 localStorage；通知已读游标在 IndexedDB。 -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        class="flex items-center gap-0.5 text-sm text-muted-foreground transition-colors hover:text-foreground"
        onclick={() => (view = 'root')}
        data-testid="settings-general-back"
      >
        <ChevronLeft class="size-4" aria-hidden="true" />
        {t('common.back')}
      </button>
    </div>
    <h3 class="text-sm font-medium">{t('settings.chatDisplaySettings')}</h3>
    <p class="text-xs text-muted-foreground">{t('settings.chatDisplayPageHint')}</p>
    <h4 class="pt-1 text-xs font-medium text-muted-foreground">
      {t('settings.chatDisplayAlwaysVisible')}
    </h4>
    {#each CHAT_DISPLAY_LOCKED_KEYS as key (key)}
      <div class="flex items-start gap-3 opacity-60">
        <Checkbox checked disabled data-testid={`chat-display-locked-${key}`} />
        <span class="grid gap-0.5">
          <Label class="font-medium">{chatDisplayLabel(key)}</Label>
          <span class="text-xs text-muted-foreground">{chatDisplayHint(key)}</span>
        </span>
        <span class="ml-auto shrink-0 self-center text-xs text-muted-foreground">
          {t('settings.chatDisplayLockedTag')}
        </span>
      </div>
    {/each}
    <h4 class="pt-2 text-xs font-medium text-muted-foreground">
      {t('settings.chatDisplayToggleable')}
    </h4>
    {#each CHAT_DISPLAY_TOGGLE_KEYS as key (key)}
      <label class="flex items-start gap-3">
        <Checkbox
          checked={chatDisplay.isEnabled(key)}
          onCheckedChange={(checked) => chatDisplay.set(key, checked === true)}
          data-testid={`chat-display-toggle-${key}`}
        />
        <span class="grid gap-0.5">
          <Label class="font-medium">{chatDisplayLabel(key)}</Label>
          <span class="text-xs text-muted-foreground">{chatDisplayHint(key)}</span>
        </span>
      </label>
    {/each}
  {/if}
</section>
