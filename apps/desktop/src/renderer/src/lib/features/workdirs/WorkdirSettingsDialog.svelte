<script lang="ts">
  import type { Workdir, SettingValues } from '@kepcup/shared';
  import { ChevronLeft } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { workdirs } from '$lib/stores/workdirs.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Textarea } from '$lib/components/ui/textarea';
  import { revealDialogAnchor } from '$lib/features/settings/anchor-scroll';

  let {
    open = $bindable(false),
    workdir,
    anchor = $bindable(null),
    embedded = false,
    focus = 'protect' as 'protect' | 'ports',
    prefill: _prefill = null,
    /** 待确认模式（WorkdirSelector 单步绑定）：系统选择器刚选出、尚未绑定的路径；保存才正式绑定。 */
    pendingPath = null,
    /** 待确认的新目录是否作为主工作目录绑定（缺省 = 旧语义，主目录）。 */
    pendingAsPrimary = true,
    /** 待确认保存时 workdirs.select 的目标对话。 */
    conversationId = undefined,
    /** 有上层管理弹框可回时显示左上角 `<` 返回按钮。 */
    canGoBack = false,
    /** 弹框请求关闭（取消 / `<` / X / Esc / 遮罩 / 保存 / 移除）时通知父层。 */
    onOpenChange,
    onSaved,
  }: {
    open?: boolean;
    workdir: Workdir | null;
    /** 打开后要聚焦的锚点（对话内设置卡深链：workdir-protect / workdir-ports）；消费后复位。 */
    anchor?: string | null;
    /** 对话内设置卡：只显示保护规则或端口，并要求亲手确认。不采用 Bot 的预填。 */
    embedded?: boolean;
    focus?: 'protect' | 'ports';
    prefill?: SettingValues | null;
    pendingPath?: string | null;
    pendingAsPrimary?: boolean;
    conversationId?: string;
    canGoBack?: boolean;
    onOpenChange?: (open: boolean) => void;
    onSaved?: () => void;
  } = $props();

  $effect(() => {
    const target = anchor;
    if (!open || target === null || workdir === null) return;
    anchor = null;
    void revealDialogAnchor(document, target);
  });

  let denyRead = $state('');
  let denyWrite = $state('');
  let ports = $state('');
  let loadedFor = $state<string | null>(null);
  let loadedPendingPath = $state<string | null>(null);
  let loadedEmbedded = $state<string | null>(null);
  let acknowledged = $state(false);
  let saving = $state(false);
  let removeArmed = $state(false);
  let removeTimer: ReturnType<typeof setTimeout> | undefined;

  /** 所有关闭路径收敛到这里：同步绑定值并通知父层（返回管理弹框或结束流程）。 */
  function close(): void {
    open = false;
    onOpenChange?.(false);
  }

  function loadFromWorkdir(current: Workdir): void {
    denyRead = current.protectRules.denyRead.join('\n');
    denyWrite = current.protectRules.denyWrite.join('\n');
    ports = (current.allowedPorts ?? [])
      .map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`))
      .join('\n');
  }

  $effect(() => {
    if (embedded || !open) return;
    if (workdir !== null) {
      if (loadedFor === workdir.id) return;
      loadFromWorkdir(workdir);
      loadedFor = workdir.id;
      return;
    }
    if (pendingPath !== null && loadedPendingPath !== pendingPath) {
      denyRead = '';
      denyWrite = '';
      ports = '';
      loadedPendingPath = pendingPath;
    }
  });

  // 关闭即清掉本次编辑状态：重新打开同一目录或待确认新目录时从当前值重载，
  // 不会带上上次取消的未保存内容 / 已触发的移除确认。
  $effect(() => {
    if (embedded || open) return;
    loadedFor = null;
    loadedPendingPath = null;
    removeArmed = false;
    clearTimeout(removeTimer);
  });

  $effect(() => {
    if (!embedded || workdir === null || loadedEmbedded === workdir.id) return;
    loadFromWorkdir(workdir);
    loadedEmbedded = workdir.id;
    acknowledged = false;
  });

  function parseLines(raw: string): string[] {
    return raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
  }

  function parsePorts(raw: string): Workdir['allowedPorts'] {
    const ranges: Array<[number, number]> = [];
    for (const line of parseLines(raw)) {
      const match = /^(\d+)(?:-(\d+))?$/.exec(line);
      if (match === null) continue;
      const from = Number(match[1]);
      const to = match[2] !== undefined ? Number(match[2]) : from;
      if (Number.isNaN(from) || Number.isNaN(to) || from < 1 || to > 65535 || from > to) continue;
      ranges.push([from, to]);
    }
    return ranges.length > 0 ? ranges : null;
  }

  async function save(): Promise<void> {
    if (workdir === null) {
      // 待确认模式：目录还没绑定，保存 = 正式绑定 + 写入权限；取消则什么都不发生。
      if (pendingPath === null || conversationId === undefined) return;
      try {
        const created = await workdirs.select(conversationId, pendingPath, {
          asPrimary: pendingAsPrimary,
        });
        await workdirs.update(created.id, {
          protectRules: { denyRead: parseLines(denyRead), denyWrite: parseLines(denyWrite) },
          allowedPorts: parsePorts(ports),
        });
        onSaved?.();
        close();
      } catch {
        // select / update 已经 toast 过失败原因；留在弹框里可重试或取消。
      }
      return;
    }
    try {
      await workdirs.update(workdir.id, {
        protectRules: { denyRead: parseLines(denyRead), denyWrite: parseLines(denyWrite) },
        allowedPorts: parsePorts(ports),
      });
    } catch {
      // workdirs.update 已经 toast 过失败原因；留在弹框里可重试或取消。
      return;
    }
    close();
  }

  async function saveEmbedded(): Promise<void> {
    if (workdir === null || !acknowledged || saving) return;
    saving = true;
    try {
      if (focus === 'ports') {
        await workdirs.update(workdir.id, { allowedPorts: parsePorts(ports) });
      } else {
        await workdirs.update(workdir.id, {
          protectRules: { denyRead: parseLines(denyRead), denyWrite: parseLines(denyWrite) },
        });
      }
      onSaved?.();
    } catch {
      // workdirs.update 已经 toast 过失败原因。
    } finally {
      saving = false;
    }
  }

  function armRemove(): void {
    if (!removeArmed) {
      removeArmed = true;
      clearTimeout(removeTimer);
      removeTimer = setTimeout(() => (removeArmed = false), 5000);
      return;
    }
    clearTimeout(removeTimer);
    removeArmed = false;
    void remove();
  }

  async function remove(): Promise<void> {
    if (workdir === null) return;
    // 多工作目录（main 0094）：对话内移除 = 解绑该目录（主目录被移除时自动提升
    // 最早绑定的其它目录）；没有指定对话（独立目录设置素材）时才做全局移除。
    try {
      if (conversationId !== undefined) {
        await workdirs.unbind(conversationId, workdir.id);
      } else {
        await workdirs.remove(workdir.id);
      }
    } catch {
      // workdirs.unbind / remove 已经 toast 过失败原因；留在弹框可重试或取消。
      return;
    }
    close();
  }
</script>

{#if embedded && workdir !== null}
  <div class="grid gap-2" data-testid="workdir-settings-embedded">
    {#if focus === 'protect'}
      <label class="block space-y-1">
        <span class="text-xs text-muted-foreground">{t('workdirs.settingsDenyRead')}</span>
        <Textarea
          bind:value={denyRead}
          rows={4}
          class="font-mono text-xs"
          data-testid="workdir-card-deny-read"
        />
      </label>
      <label class="block space-y-1">
        <span class="text-xs text-muted-foreground">{t('workdirs.settingsDenyWrite')}</span>
        <Textarea
          bind:value={denyWrite}
          rows={3}
          class="font-mono text-xs"
          data-testid="workdir-card-deny-write"
        />
      </label>
    {:else}
      <label class="block space-y-1">
        <span class="text-xs text-muted-foreground">{t('workdirs.settingsPorts')}</span>
        <Textarea
          bind:value={ports}
          rows={2}
          class="font-mono text-xs"
          data-testid="workdir-card-ports"
        />
        <span class="block text-[10px] text-muted-foreground"
          >{t('workdirs.settingsPortsHint')}</span
        >
      </label>
    {/if}
    <label class="flex items-start gap-2 text-sm">
      <Checkbox bind:checked={acknowledged} data-testid="workdir-card-ack" />
      <span
        >{focus === 'ports'
          ? t('settingCard.workdir.portsAck')
          : t('settingCard.workdir.protectAck')}</span
      >
    </label>
    <div class="flex justify-end">
      <Button
        size="sm"
        disabled={!acknowledged || saving}
        onclick={() => void saveEmbedded()}
        data-testid="workdir-card-save"
      >
        {t('settingCard.apply')}
      </Button>
    </div>
  </div>
{:else}
  <Dialog.Root bind:open onOpenChange={(next) => onOpenChange?.(next)}>
    <Dialog.Content class="max-w-lg" data-testid="workdir-settings-dialog">
      <Dialog.Header>
        <div class="flex items-center gap-1">
          {#if canGoBack}
            <Button
              variant="ghost"
              size="icon-sm"
              class="-ml-1.5 rounded-full"
              onclick={close}
              aria-label={t('common.back')}
              title={t('common.back')}
              data-testid="workdir-settings-back"
            >
              <ChevronLeft class="size-4" aria-hidden="true" />
            </Button>
          {/if}
          <Dialog.Title>{t('workdirs.settingsTitle')}</Dialog.Title>
        </div>
        <Dialog.Description class="font-mono text-xs"
          >{workdir?.path ?? pendingPath ?? ''}</Dialog.Description
        >
      </Dialog.Header>
      {#if workdir !== null || pendingPath !== null}
        <div class="space-y-3">
          <!-- data-settings-anchor：对话内设置卡「在设置中打开」的落点（settings-catalog 深链）。 -->
          <div class="space-y-3" data-settings-anchor="workdir-protect">
            <label class="block space-y-1">
              <span class="text-xs text-muted-foreground">{t('workdirs.settingsDenyRead')}</span>
              <Textarea
                bind:value={denyRead}
                rows={5}
                class="font-mono text-xs"
                data-testid="workdir-deny-read-input"
              />
            </label>
            <label class="block space-y-1">
              <span class="text-xs text-muted-foreground">{t('workdirs.settingsDenyWrite')}</span>
              <Textarea
                bind:value={denyWrite}
                rows={3}
                class="font-mono text-xs"
                data-testid="workdir-deny-write-input"
              />
            </label>
          </div>
          <label class="block space-y-1" data-settings-anchor="workdir-ports">
            <span class="text-xs text-muted-foreground">{t('workdirs.settingsPorts')}</span>
            <Textarea
              bind:value={ports}
              rows={2}
              class="font-mono text-xs"
              data-testid="workdir-ports-input"
            />
            <span class="block text-[10px] text-muted-foreground"
              >{t('workdirs.settingsPortsHint')}</span
            >
          </label>
        </div>
        <Dialog.Footer class="mt-2 flex items-center gap-2">
          {#if workdir !== null}
            <!-- 待确认模式下目录还没正式绑定，没有「移除」可言；取消即放弃。 -->
            <Button
              variant={removeArmed ? 'destructive' : 'outline'}
              size="sm"
              onclick={armRemove}
              data-testid="workdir-remove"
              title={t('workdirs.removeBody', { name: workdir.name })}
            >
              {removeArmed ? t('workdirs.removeConfirm') : t('workdirs.removeCurrent')}
            </Button>
          {/if}
          <div class="flex-1"></div>
          <Button variant="outline" size="sm" onclick={close} data-testid="workdir-settings-cancel"
            >{t('contacts.cancel')}</Button
          >
          <Button size="sm" onclick={() => void save()} data-testid="workdir-save"
            >{t('workdirs.save')}</Button
          >
        </Dialog.Footer>
      {/if}
    </Dialog.Content>
  </Dialog.Root>
{/if}
