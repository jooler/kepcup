<script lang="ts">
  import { FolderOpen, TriangleAlert } from '@lucide/svelte';
  import type { ConversationWorkdirBinding } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { chat } from '$lib/stores/chat.svelte';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Label } from '$lib/components/ui/label';
  import { isTeamHidden } from '$lib/features/team/surface-gate';
  import WorkdirManagerDialog from './WorkdirManagerDialog.svelte';
  import WorkdirSettingsDialog from './WorkdirSettingsDialog.svelte';
  import { WorkdirDialogNav } from './workdir-dialog-nav.svelte';

  let {
    conversationId,
    workdirId,
    disabled,
    /** false = 只挂载弹框不渲染表单区块：右栏「配置」二级菜单用自己的行触发 openWorkdir()。 */
    showBlock = true,
    /** 项目组等仍按单工作目录语义展示/编辑（直接开目录设置，不展示多目录列表）。 */
    single = false,
  }: {
    conversationId: string;
    workdirId: string | null;
    disabled?: boolean;
    showBlock?: boolean;
    single?: boolean;
  } = $props();

  const nav = new WorkdirDialogNav();
  let settingsAnchor = $state<string | null>(null);
  /** 目录设置弹框当前编辑的已绑定目录（null = 待确认的新目录）。 */
  let settingsWorkdir = $state<ConversationWorkdirBinding['workdir'] | null>(null);
  /** 系统目录选择器刚选出、还没在目录设置弹框里保存确认的路径；保存才正式绑定。 */
  let pendingPath = $state<string | null>(null);
  /** 待确认的新目录是否作为主工作目录绑定（首次绑定 / 显式切换 vs 添加其它目录）。 */
  let pendingAsPrimary = $state(true);

  const current = $derived(workdirs.boundOf(conversationId, workdirId));
  const bindings = $derived(workdirs.bindingsOf(conversationId));
  // 绑定列表与最近列表窗口回源（同 BotMenu 的工作目录行）。
  $effect(() => {
    void workdirs.loadBindings(conversationId);
  });
  $effect(() => {
    workdirs.ensure(workdirId);
  });
  const missing = $derived(current !== null && current.status === 'missing');
  // 有 Bot 正在执行时禁用（docs/design/08-workdir.md "选择与切换"）。
  const running = $derived((chat.current?.activeRuns.length ?? 0) > 0);
  const effectiveDisabled = $derived(disabled === true || running);

  // 对话内设置卡的「在设置中打开」（shell.openWorkdirSettings）：已绑工作目录直接开目录设置并
  // 聚焦锚点（无管理弹框上层，关闭即结束）；还没绑工作目录先走系统目录选择器（锚点丢弃，
  // 与旧的选择弹框一致）。
  $effect(() => {
    const request = shell.workdirSettingsRequest;
    if (request === null) return;
    shell.workdirSettingsRequest = null;
    if (current !== null) {
      settingsWorkdir = current;
      settingsAnchor = request.anchor;
      nav.openSettings('standalone');
    } else if (!effectiveDisabled) {
      void pickNew(true);
    }
  });

  // 弹框关闭（保存或取消）即清掉待确认路径 / 选中目录，不影响下一次打开。
  $effect(() => {
    if (!nav.settingsOpen) {
      pendingPath = null;
      settingsWorkdir = null;
    }
  });

  // 管理弹框每次打开都回源绑定列表（返回自目录设置弹框 / 外部变更后列表仍是最新）。
  $effect(() => {
    if (nav.managerOpen) void workdirs.loadBindings(conversationId);
  });

  /**
   * 系统目录选择器选出路径 → 打开待确认模式的目录设置弹框；取消选择则原地不动。
   * fromManager = 从管理弹框「添加其它目录」进入，取消 / 保存后回到管理弹框。
   */
  async function pickNew(asPrimary: boolean, fromManager = false): Promise<void> {
    const path = await workdirs.pickPath();
    if (path === null) return;
    pendingPath = path;
    pendingAsPrimary = asPrimary;
    settingsWorkdir = null;
    settingsAnchor = null;
    nav.openSettings(fromManager ? 'manager' : 'standalone');
  }

  /** 单步入口（区块触发按钮 / 配置菜单行）：已绑直接开目录管理列表，未绑先选目录。 */
  export function openWorkdir(): void {
    if (effectiveDisabled) return;
    if (single && current !== null) {
      settingsWorkdir = current;
      settingsAnchor = null;
      nav.openSettings('standalone');
    } else if (bindings.length > 0 || current !== null) {
      nav.openManager();
    } else {
      void pickNew(true);
    }
  }

  /** 管理弹框条目「设置」：进入目录设置弹框，关闭（取消 / `<` / X / Esc / 保存 / 移除）回到管理弹框。 */
  function openBindingSettings(binding: ConversationWorkdirBinding): void {
    settingsWorkdir = binding.workdir;
    settingsAnchor = null;
    nav.openSettings('manager');
  }

  /** 目录设置弹框请求关闭（取消 / `<` / X / Esc / 遮罩 / 保存 / 移除）。 */
  function handleSettingsOpenChange(open: boolean): void {
    if (!open) nav.closeSettings();
  }

  const settingsCanGoBack = $derived(nav.canGoBack);

  const dialogWorkdir = $derived(pendingPath !== null ? null : (settingsWorkdir ?? current));
  const bindingCount = $derived(bindings.length);
  const summary = $derived(
    current !== null
      ? !single && bindingCount > 1
        ? `${current.name} +${bindingCount - 1}`
        : current.name
      : t('workdirs.none'),
  );
</script>

{#if showBlock && !isTeamHidden('workdir-pick')}
  <!-- 右栏表单区块（Bot「配置」tab / 群信息）：自带标签的通栏触发按钮。
       团队端点（T5）'workdir-pick' 被拒 surfaces 时整块隐藏——选择入口不存在
       （工作目录由服务端 workdirRoots 供给，62.08 §2）；showBlock=false 的挂载
       （右栏二级菜单行）由 BotMenu 自行门控。 -->
  <div class="grid gap-1.5" data-testid="workdir-selector">
    <Label>{t('workdirs.selector')}</Label>
    <Button
      variant="outline"
      size="sm"
      class="h-9 w-full justify-start gap-1.5 px-2 text-xs font-normal text-muted-foreground"
      disabled={effectiveDisabled}
      onclick={openWorkdir}
      title={current !== null ? current.path : t('workdirs.none')}
      data-testid="workdir-selector-trigger"
    >
      {#if missing}<TriangleAlert class="size-3.5 shrink-0" aria-hidden="true" />
      {:else}<FolderOpen class="size-3.5 shrink-0" aria-hidden="true" />{/if}
      <span class="truncate" data-testid="workdir-selector-name">
        {summary}
      </span>
    </Button>
    {#if missing}
      <span class="text-[11px] text-amber-600">{t('workdirs.missingWarning')}</span>
    {/if}
    {#if running}
      <span class="text-[11px] text-muted-foreground" data-testid="workdir-switch-blocked-hint">
        {t('workdirs.switchBlocked')}
      </span>
    {/if}
  </div>
{/if}

<WorkdirManagerDialog
  bind:open={nav.managerOpen}
  {conversationId}
  {bindings}
  disabled={effectiveDisabled}
  onAdd={() => void pickNew(bindings.length === 0, true)}
  onSettings={openBindingSettings}
/>

<WorkdirSettingsDialog
  bind:open={nav.settingsOpen}
  bind:anchor={settingsAnchor}
  workdir={dialogWorkdir}
  {conversationId}
  {pendingPath}
  {pendingAsPrimary}
  canGoBack={settingsCanGoBack}
  onOpenChange={handleSettingsOpenChange}
/>
