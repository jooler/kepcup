<script lang="ts">
  import type { SandboxStatusOutput, SettingValues } from '@kepcup/shared';
  import { sandboxReasonText, t } from '$lib/i18n';
  import { settingsStore } from '$lib/stores/settings.svelte';
  import { sandboxWizard } from '$lib/stores/sandbox-wizard.svelte';
  import { endpointSupports } from '$lib/features/web-shell/endpoint';
  import { Badge } from '$lib/components/ui/badge';
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';

  /**
   * 环境页的沙箱：状态、重新检测、准备向导、修复提示。
   * `embedded`：对话内设置卡露出同样的状态和按钮。准备向导仍由 `sandboxWizard.show()`
   * 打开，不把向导整页嵌进卡片。user-only 没有预填，`prefill` 收下但不用来填任何东西。
   * 重新检测成功后 `onSaved`；向导完成不结卡，用户仍用「我已设置好」。
   */
  let {
    embedded = false,
    prefill: _prefill = null,
    onSaved,
  }: {
    /** 对话内设置卡。设置页不传。 */
    embedded?: boolean;
    /** 空白卡不采用。保留参数以对齐其它嵌入组件的调用形状。 */
    prefill?: SettingValues | null;
    /** 重新检测成功后通知设置卡结卡。 */
    onSaved?: () => void;
  } = $props();

  let fixDialogOpen = $state(false);
  let probing = $state(false);
  let copied = $state(false);

  const status = $derived(settingsStore.sandboxStatus);

  $effect(() => {
    void settingsStore.refreshSandbox(false);
  });

  // 增强镜像在后台导入，不挡默认沙箱。设置页开着时隔几秒重探，导入完成徽章自己变。
  // 只轮询 Linux 的 Podman 后端：`instance_missing` 也被 macOS 的「Lima 虚拟机未创建」
  // 复用，而 probe=true 会重跑默认后端的完整自检，不该为一个后台导入每 4 秒跑一次。
  // 轮询用 probe=false：导入完成后 core 会 invalidate 并重新探测，下一次读到的就是新结论。
  // 计数放在 effect 外，避免每次刷新把上限清零后一直轮询。
  let enhancedPolls = 0;
  $effect(() => {
    const enhanced = status?.enhanced;
    if (enhanced == null || enhanced.available || enhanced.state !== 'instance_missing') return;
    if (enhanced.backend !== 'podman') return;
    if (enhancedPolls >= 90) return;
    const timer = setInterval(() => {
      enhancedPolls += 1;
      if (enhancedPolls >= 90) {
        clearInterval(timer);
        return;
      }
      void settingsStore.refreshSandbox(false);
    }, 4_000);
    return () => clearInterval(timer);
  });

  async function reprobe(): Promise<void> {
    probing = true;
    try {
      await settingsStore.refreshSandbox(true);
      if (embedded) onSaved?.();
    } finally {
      probing = false;
      copied = false;
    }
  }

  async function copyFix(): Promise<void> {
    if (status?.fixHint === undefined) return;
    await navigator.clipboard.writeText(status.fixHint);
    copied = true;
  }

  /** P12-B: human-readable backend kind (srt/wsl/lima/podman/none). */
  function backendLabel(backend: 'srt' | 'wsl' | 'lima' | 'podman' | 'none'): string {
    if (backend === 'srt') return 'srt';
    if (backend === 'wsl') return 'WSL2';
    if (backend === 'lima') return 'Lima';
    if (backend === 'podman') return 'Podman';
    return t('settings.sandboxBackendNone');
  }

  function enhancedLabel(backend: 'lima' | 'podman' | 'wsl'): string {
    if (backend === 'lima') return 'Lima';
    if (backend === 'podman') return 'Podman';
    return 'WSL2';
  }

  /**
   * 「未安装」只在 CLI 缺失时成立；Lima/Podman 已装但 VM/镜像未就绪是另一回事
   * （core 用 state 区分，旧版 core 没有 state 时保持原标签）。
   */
  function enhancedStatusLabel(enhanced: NonNullable<SandboxStatusOutput['enhanced']>): string {
    if (enhanced.available) return t('settings.sandboxEnhancedAvailable');
    if (enhanced.state === undefined || enhanced.state === 'cli_missing') {
      return t('settings.sandboxEnhancedMissing');
    }
    return t('settings.sandboxEnhancedNotReady');
  }
</script>

<section
  class="space-y-3"
  data-testid={embedded ? 'environment-sandbox-embedded' : 'settings-sandbox'}
>
  {#if !embedded}
    <h3 class="text-sm font-medium">{t('settings.sandboxSection')}</h3>
  {/if}
  {#if status === null}
    <p class="text-xs text-muted-foreground">{t('settings.sandboxChecking')}</p>
  {:else}
    <div class="flex flex-wrap items-center gap-2" data-testid="sandbox-status">
      <Badge variant={status.available ? 'default' : 'destructive'} data-testid="sandbox-state">
        {status.available ? t('settings.sandboxAvailable') : t('settings.sandboxUnavailable')}
      </Badge>
      <span class="text-xs text-muted-foreground" data-testid="sandbox-backend">
        {t('settings.sandboxBackend', { backend: backendLabel(status.backend) })}
      </span>
      {#if !status.available && status.reason !== undefined}
        <span class="w-full text-xs text-muted-foreground" data-testid="sandbox-reason"
          >{sandboxReasonText(status.reason)}</span
        >
      {/if}
    </div>
    {#if status.enhanced !== null && status.enhanced !== undefined}
      <!-- P12-B: enhanced-level sub state (Windows: null — the WSL distro serves both levels) -->
      <div class="flex flex-wrap items-center gap-2" data-testid="sandbox-enhanced">
        <Badge
          variant={status.enhanced.available ? 'default' : 'outline'}
          data-testid="sandbox-enhanced-state"
        >
          {enhancedStatusLabel(status.enhanced)}
        </Badge>
        <span class="text-xs text-muted-foreground" data-testid="sandbox-enhanced-backend">
          {t('settings.sandboxEnhancedLabel', { backend: enhancedLabel(status.enhanced.backend) })}
        </span>
        {#if !status.enhanced.available && status.enhanced.reason !== undefined}
          <span class="w-full text-xs text-muted-foreground" data-testid="sandbox-enhanced-reason">
            {sandboxReasonText(status.enhanced.reason)}
          </span>
        {/if}
      </div>
    {/if}
    {#if !embedded}
      <p class="text-xs text-muted-foreground">{t('settings.sandboxNote')}</p>
      {#if status.backend === 'wsl'}
        <p class="text-xs text-muted-foreground" data-testid="sandbox-shared-vm-note">
          {t('settings.sandboxSharedVmNote')}
        </p>
      {/if}
    {/if}
    <div class="flex gap-2">
      <Button
        size="sm"
        variant="outline"
        disabled={probing}
        onclick={() => void reprobe()}
        data-testid="sandbox-reprobe"
      >
        {probing ? t('settings.sandboxChecking') : t('settings.sandboxReprobe')}
      </Button>
      <!-- P12-B 任务 7：可随时从设置页开始准备（向导按平台渲染内容）。
           D96 远程端点：WSL 等 OS 级准备流程是桌面专属，capabilities 置灰不隐藏。 -->
      <Button
        size="sm"
        variant="secondary"
        class={endpointSupports('sandbox-wizard') ? '' : 'opacity-50'}
        disabled={!endpointSupports('sandbox-wizard')}
        title={endpointSupports('sandbox-wizard') ? undefined : t('settings.desktopOnly')}
        onclick={() => sandboxWizard.show()}
        data-testid="sandbox-wizard-open"
      >
        {t('settings.sandboxWizardOpen')}
      </Button>
      {#if !status.available && status.fixHint !== undefined}
        <Button
          size="sm"
          variant="secondary"
          onclick={() => (fixDialogOpen = true)}
          data-testid="sandbox-fix-open"
        >
          {t('settings.sandboxFixOpen')}
        </Button>
      {/if}
    </div>
  {/if}
</section>

<Dialog bind:open={fixDialogOpen}>
  <DialogContent data-testid="sandbox-fix-dialog">
    <DialogHeader>
      <DialogTitle>{t('settings.sandboxFixTitle')}</DialogTitle>
      <DialogDescription>{t('settings.sandboxFixDescription')}</DialogDescription>
    </DialogHeader>
    <pre
      class="overflow-x-auto rounded-md bg-muted px-3 py-2 text-xs"
      data-testid="sandbox-fix-command">{status?.fixHint}</pre>
    <div class="flex gap-2">
      <Button
        size="sm"
        variant="outline"
        onclick={() => void copyFix()}
        data-testid="sandbox-fix-copy"
      >
        {copied ? t('settings.sandboxFixCopied') : t('settings.sandboxFixCopy')}
      </Button>
      <Button size="sm" onclick={() => void reprobe()} data-testid="sandbox-fix-reprobe">
        {t('settings.sandboxFixReprobe')}
      </Button>
    </div>
  </DialogContent>
</Dialog>
