<script lang="ts">
  import type { Grant } from '@kepcup/shared';
  import { t } from '$lib/i18n';
  import { chat, type ProjectMemberView } from '$lib/stores/chat.svelte';
  import { permissions } from '$lib/stores/permissions.svelte';
  import type { SourceId } from '$lib/rpc/connections.svelte';
  import { Button } from '$lib/components/ui/button';

  /**
   * Grants card of the project details page (D92 §11.3): grouped per bot,
   * revoking stays one step away (a security control).
   */
  let {
    members,
    conversationId,
    source,
  }: { members: ProjectMemberView[]; conversationId?: string; source?: SourceId } = $props();

  // 显式会话（通讯录「项目组详情」页）：按 (source, conversationId) 缓存的授权，不读右栏
  // 当前会话镜像；传 source 避免同 id 跨来源时靠 `::id` 后缀猜回来源而退回 local 空授权。
  // 缺省（聊天区项目组设置页 = 当前会话）沿用 permissions.grants。
  const grants = $derived(
    conversationId === undefined
      ? permissions.grants
      : permissions.grantsOf(conversationId, source),
  );
  const grantGroups = $derived.by(() => {
    const groups: Array<{ botId: string; list: Grant[] }> = [];
    for (const grant of grants) {
      const entry = groups.find((group) => group.botId === grant.botId);
      if (entry) entry.list.push(grant);
      else groups.push({ botId: grant.botId, list: [grant] });
    }
    return groups;
  });

  function botName(botId: string): string {
    return members.find((m) => m.bot.id === botId)?.bot.name ?? chat.botName(botId);
  }
</script>

<div class="space-y-2">
  <p class="text-sm font-medium">{t('projectSettings.grantsTitle')}</p>
  {#if grants.length === 0}
    <p class="text-muted-foreground" data-testid="project-grants-empty">
      {t('projectSettings.grantsEmpty')}
    </p>
  {:else}
    <ul class="space-y-2" data-testid="project-grants-list">
      {#each grantGroups as group (group.botId)}
        <li class="rounded-md border p-2">
          <p class="text-xs font-medium">{botName(group.botId)}</p>
          {#each group.list as grant (grant.id)}
            <div class="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
              <code class="min-w-0 flex-1 truncate">{grant.path}</code>
              <span>
                {t(
                  grant.access === 'write'
                    ? 'projectSettings.grantWrite'
                    : 'projectSettings.grantRead',
                )}
              </span>
              <Button
                variant="ghost"
                size="sm"
                class="h-5 px-1.5 text-xs text-destructive"
                onclick={() => void permissions.revokeGrant(grant.id, source)}
                data-testid={`project-grant-revoke-${grant.id}`}
              >
                {t('projectSettings.revoke')}
              </Button>
            </div>
          {/each}
        </li>
      {/each}
    </ul>
  {/if}
</div>
