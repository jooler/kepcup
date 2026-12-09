<script lang="ts">
  import { onMount } from 'svelte';
  import type { PluginInstanceSummary, SshHostStatusPayload, SshHostSummary } from '@kepcup/shared';
  import { AppError } from '@kepcup/shared';
  import { toast } from 'svelte-sonner';
  import { t, errorText } from '$lib/i18n';
  import { core } from '$lib/rpc/client.svelte';
  import { shell } from '$lib/stores/shell.svelte';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Button } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import { Label } from '$lib/components/ui/label';
  import { sshHostAuthLabelKey, sshHostsForPlugin } from '../extension-center/ssh-host-form';
  import {
    mergePluginHostBindings,
    mergeSshHostStatusEvent,
    sshHostAddress,
    sshHostBindingState,
    sshHostDisplayStatus,
    sshHostStatusBadge,
    toggleHostId,
    type SshHostStatusSessions,
  } from './bot-plugins';

  /**
   * Bot 详情 →「SSH 运维」插件卡展开区（D152 Phase 3C，65 号文档 §3 / §4.3 / §12）。
   *
   * 勾选 = 把主机绑定给本 Bot（`ssh_host_bots` 整集写入）。口径：
   * - 只列**该插件**的主机（`instanceId` ∈ 本插件的 ssh-host 实例），其它插件的主机
   *   不串台；
   * - 未验证主机允许勾选，但行内醒目提示「执行会失败，先去扩展中心测试并信任指纹」；
   * - 每行只展示 label / `user@host:port` / 认证方式 / 验证状态 / 连接状态；**不展示**
   *   指纹、公钥、备注或任何凭据；
   * - 勾选 ≈ 授予该 Bot 以该用户在远程机上执行命令的能力；每次执行仍需审批或命令级
   *   授权（风险文案由 `ssh.botHosts.risk` 常驻说明）。
   *
   * 新建 Bot（无 id）时绑定无法写入：只给「保存后再勾选」的提示。
   */
  let { botId, pluginId }: { botId?: string | undefined; pluginId: string } = $props();

  let hosts = $state<SshHostSummary[]>([]);
  let boundIds = $state<string[]>([]);
  /** 全部 live 主机的 id（不只本插件）：判断「绑定指向已删除主机」用。 */
  let allLiveHostIds = $state<string[]>([]);
  let loading = $state(false);
  let loadError = $state<string | null>(null);
  let saving = $state(false);
  let toggleError = $state<string | null>(null);
  /** `ssh.host_status` 实时状态：按 (hostId, botId) 合并，行内派生展示状态。 */
  let statusSessions = $state<SshHostStatusSessions>({});

  /** 本插件的主机 id（保存时只替换这一段的绑定）。 */
  const pluginHostIds = $derived(hosts.map((host) => host.id));
  const bindingState = $derived(sshHostBindingState(boundIds, allLiveHostIds));
  /** 勾选态按全局 live 集计算，展示时只看本插件的主机。 */
  const checkedIds = $derived(new Set(bindingState.selected));

  function explain(error: unknown): string {
    if (error instanceof AppError) return errorText(error.code, error.message);
    return error instanceof Error && error.message.length > 0 ? error.message : String(error);
  }

  async function reload(): Promise<void> {
    if (botId === undefined) {
      hosts = [];
      boundIds = [];
      allLiveHostIds = [];
      return;
    }
    loading = true;
    try {
      const [hostResult, instanceResult, boundResult] = await Promise.all([
        core.call('ssh.hosts.list', undefined) as Promise<{ hosts: SshHostSummary[] }>,
        core.call('plugins.instances.list', { pluginId }) as Promise<{
          instances: PluginInstanceSummary[];
        }>,
        core.call('ssh.botHosts.list', { botId }) as Promise<{ hostIds: string[] }>,
      ]);
      const instanceIds = instanceResult.instances
        .filter((instance) => instance.kind === 'ssh-host')
        .map((instance) => instance.id);
      hosts = sshHostsForPlugin(hostResult.hosts, instanceIds);
      allLiveHostIds = hostResult.hosts.map((host) => host.id);
      boundIds = boundResult.hostIds;
      loadError = null;
    } catch (error) {
      loadError = explain(error);
    } finally {
      loading = false;
    }
  }

  onMount(() => {
    void reload();
    // 扩展中心增删主机 / 绑定在别处变化：重新拉快照。
    const offChanged = core.onEvent('plugins.changed', () => {
      void reload();
    });
    // 连接状态只合并事件、不整卡重拉（主机 / 绑定没变，没必要重查三份快照）。
    // `botId:null`（设置页测试连接）是 probe，合并函数会忽略；其它 Bot 的事件按
    // botId 保存，某个 Bot 断开不会覆盖另一个 Bot 的 ready（见 bot-plugins 的聚合口径）。
    const offStatus = core.onEvent('ssh.host_status', (payload) => {
      statusSessions = mergeSshHostStatusEvent(statusSessions, payload as SshHostStatusPayload);
    });
    return () => {
      offChanged();
      offStatus();
    };
  });

  /** 主机展示状态：实时事件优先，没有事件时用 `ssh.hosts.list` 快照。 */
  function displayStatus(host: SshHostSummary) {
    return sshHostDisplayStatus(host.status, statusSessions[host.id]);
  }

  async function toggle(host: SshHostSummary, checked: boolean): Promise<void> {
    if (botId === undefined || saving) return;
    saving = true;
    toggleError = null;
    try {
      // 先拉最新完整绑定集，再只替换本插件这段：多张插件卡各自持有旧快照时，
      // 用打开时的 boundIds 写回会把别的卡刚勾上的主机悄悄解绑。
      const latest = (await core.call('ssh.botHosts.list', { botId })) as { hostIds: string[] };
      const pluginSelection = pluginHostIds.filter((id) => checkedIds.has(id));
      const nextSelected = toggleHostId(pluginSelection, host.id, checked);
      const next = mergePluginHostBindings(latest.hostIds, pluginHostIds, nextSelected);
      // 整集写入（去重 + 只含 live 主机）；core 会在移除绑定前断开该 (Bot, 主机) 会话。
      await core.call('ssh.botHosts.set', { botId, hostIds: next });
      await reload();
      toast.success(t('ssh.botHosts.saved'));
    } catch (error) {
      toggleError = explain(error);
      // 失败时本地不变（= 回滚）：重新拉权威快照，避免与 core 的绑定集分叉。
      await reload();
    } finally {
      saving = false;
    }
  }

  function openManage(): void {
    shell.extensionCenterPluginFocus = pluginId;
    shell.openExtensionCenter('installed');
  }
</script>

<div class="grid gap-1.5" data-testid="bot-ssh-hosts">
  <Label class="text-xs">{t('ssh.botHosts.title')}</Label>
  <p class="text-xs text-muted-foreground">{t('ssh.botHosts.intro')}</p>

  {#if botId === undefined}
    <p class="text-xs text-muted-foreground" data-testid="bot-ssh-hosts-after-create">
      {t('ssh.botHosts.afterCreate')}
    </p>
  {:else if loadError !== null}
    <div data-testid="bot-ssh-hosts-error">
      <p class="text-xs text-destructive" role="alert">
        {t('ssh.botHosts.loadFailed', { reason: loadError })}
      </p>
      <Button
        size="sm"
        variant="outline"
        class="mt-1.5 h-7 px-2 text-xs"
        disabled={loading}
        onclick={() => void reload()}
        data-testid="bot-ssh-hosts-retry"
      >
        {t('ssh.list.retry')}
      </Button>
    </div>
  {:else if hosts.length === 0 && loading}
    <p class="text-xs text-muted-foreground" data-testid="bot-ssh-hosts-loading">
      {t('apps.catalog.loading')}
    </p>
  {:else if hosts.length === 0}
    <div
      class="flex items-center gap-2 rounded-lg border border-dashed px-2.5 py-2"
      data-testid="bot-ssh-hosts-empty"
    >
      <p class="min-w-0 flex-1 text-xs text-muted-foreground">{t('ssh.botHosts.empty')}</p>
      <Button
        size="sm"
        variant="ghost"
        class="h-7 shrink-0 px-2 text-xs"
        onclick={openManage}
        data-testid="bot-ssh-hosts-manage"
      >
        {t('ssh.botHosts.manage')}
      </Button>
    </div>
  {:else}
    <div class="space-y-1.5" data-testid="bot-ssh-hosts-list">
      {#each hosts as host (host.id)}
        {@const verified = host.verifiedAt !== null}
        {@const badge = sshHostStatusBadge(displayStatus(host))}
        <div
          class="rounded-lg border px-2.5 py-1.5"
          data-testid={`bot-ssh-host-${host.id}`}
          data-verified={verified}
          data-checked={checkedIds.has(host.id)}
        >
          <label class="flex items-start gap-2 text-sm">
            <Checkbox
              class="mt-0.5"
              checked={checkedIds.has(host.id)}
              disabled={saving}
              onCheckedChange={(checked) => void toggle(host, checked === true)}
              data-testid={`bot-ssh-host-check-${host.id}`}
            />
            <span class="min-w-0 flex-1">
              <span class="flex flex-wrap items-center gap-1.5">
                <span class="truncate font-medium">{host.label}</span>
                <Badge
                  variant={verified ? 'secondary' : 'outline'}
                  class="shrink-0 text-[10px]"
                  data-testid={`bot-ssh-host-verified-${host.id}`}
                >
                  {t(verified ? 'ssh.status.verified' : 'ssh.status.unverified')}
                </Badge>
                <!-- 10 个连接状态各有颜色 / 文案；进行中脉冲，失败态另行提示。 -->
                <span
                  class="inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] {badge.textClass}"
                  data-testid={`bot-ssh-host-status-${host.id}`}
                  data-status={badge.status}
                >
                  <span
                    class="size-1.5 rounded-full {badge.dotClass} {badge.pulse
                      ? 'animate-pulse'
                      : ''}"
                  ></span>
                  {t(badge.labelKey)}
                </span>
              </span>
              <span class="block truncate text-xs text-muted-foreground">
                {sshHostAddress(host)} · {t(sshHostAuthLabelKey(host.authMethod))}
              </span>
            </span>
          </label>
          {#if badge.hintKey !== null}
            <p
              class="mt-1 rounded px-1.5 py-0.5 text-xs {badge.tone === 'danger'
                ? 'bg-destructive/10 text-destructive'
                : 'bg-amber-500/15 text-amber-700 dark:text-amber-400'}"
              data-testid={`bot-ssh-host-status-hint-${host.id}`}
            >
              {t(badge.hintKey)}
            </p>
          {/if}
          {#if !verified}
            <!-- 允许勾选（绑定本身不联网），但执行前必须先在扩展中心信任指纹。 -->
            <p
              class="mt-1 rounded bg-amber-500/15 px-1.5 py-0.5 text-xs text-amber-700 dark:text-amber-400"
              data-testid={`bot-ssh-host-unverified-${host.id}`}
            >
              {t('ssh.botHosts.unverifiedHint')}
            </p>
          {/if}
        </div>
      {/each}
    </div>
    <p class="text-xs text-muted-foreground" data-testid="bot-ssh-hosts-risk">
      {t('ssh.botHosts.risk')}
    </p>
  {/if}

  {#if bindingState.stale.length > 0}
    <!-- 绑定指向已删除的主机（其它插件的主机不算）：下次整集写入时由 core 清理。 -->
    <p class="text-xs text-muted-foreground" data-testid="bot-ssh-hosts-stale">
      {t('ssh.botHosts.stale', { count: bindingState.stale.length })}
    </p>
  {/if}

  {#if saving}
    <p class="text-xs text-muted-foreground" data-testid="bot-ssh-hosts-saving">
      {t('ssh.botHosts.saving')}
    </p>
  {/if}

  {#if toggleError !== null}
    <p class="text-xs text-destructive" role="alert" data-testid="bot-ssh-hosts-toggle-error">
      {toggleError}
    </p>
  {/if}
</div>
