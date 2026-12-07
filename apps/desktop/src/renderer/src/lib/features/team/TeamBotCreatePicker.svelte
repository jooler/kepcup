<script lang="ts">
  import { Loader2, Server, X } from '@lucide/svelte';
  import { errorText, t } from '$lib/i18n';
  import { toast } from 'svelte-sonner';
  import { Button } from '$lib/components/ui/button';
  import { chat } from '$lib/stores/chat.svelte';
  import { createTeamBotConversational } from '$lib/features/bot-setup';
  import { ESCAPE_PRIORITY, registerEscapeLayer } from '$lib/features/shell/escape-layers';
  import { teamBotCreateSources, type TeamBotCreateSource } from './team-create-sources.svelte';

  /**
   * 多团队服务器下的新建 Bot 选择页（对话区）：+ 菜单的团队新建入口在连接了
   * 多台服务器时先落在这里，选定服务器后才真正 `team.bots.create`
   * （interview: true）并跳进访谈会话。单服务器 / web 团队端点不经过本页。
   */
  const request = $derived(chat.teamBotCreate);
  const sources = $derived(request === null ? [] : teamBotCreateSources(request.mode));
  /** 正在该来源上创建（同刻只允许一个，避免重复建 Bot）。 */
  let busyOption = $state<TeamBotCreateSource | null>(null);
  /**
   * 请求代际：取消 / 离开选择页后自增，迟到的创建结果不再导航或 toast。
   * 服务端可能已经建好 Bot——取消只能停止客户端等待，不能撤销服务端创建。
   */
  let requestGeneration = 0;

  /**
   * 创建期间目标服务器可能掉线并从 sources 消失：仍保留 busy 行显示进度，
   * 避免整页只剩「全部灰掉、没有 spinner、没有出口」的假死状态。
   */
  const rows = $derived.by(() => {
    const busy = busyOption;
    if (busy === null) return sources;
    return sources.some((option) => option.source === busy.source) ? sources : [...sources, busy];
  });

  function cancel(): void {
    requestGeneration += 1;
    busyOption = null;
    chat.cancelTeamBotCreate();
  }

  // Esc 关闭选择页；创建在途也可以返回（代际守卫保证迟到结果不再导航）。
  $effect(() => {
    if (request === null) return;
    return registerEscapeLayer({
      priority: ESCAPE_PRIORITY.overlay,
      onEscape: () => cancel(),
    });
  });

  async function choose(option: TeamBotCreateSource): Promise<void> {
    const pending = request;
    if (pending === null || busyOption !== null || !option.allowed) return;
    const generation = (requestGeneration += 1);
    busyOption = option;
    try {
      const result = await createTeamBotConversational(
        option.source,
        { mode: pending.mode },
        { isCancelled: () => generation !== requestGeneration },
      );
      if (generation !== requestGeneration) return;
      if (!result.ok) {
        toast.error(errorText(result.code, t('teamBot.createFailed')));
        return;
      }
      chat.cancelTeamBotCreate();
      // Bot 已创建、只是会话没打开：提示可从通讯录打开，不给「创建失败」诱导重试。
      if (!result.opened) toast.info(t('teamBot.createdOpenFailed'));
    } finally {
      if (generation === requestGeneration) busyOption = null;
    }
  }
</script>

<div
  class="app-drag flex h-full min-h-0 flex-1 items-center justify-center overflow-y-auto p-8"
  data-testid="team-bot-create-picker"
>
  <div class="app-no-drag w-full max-w-md">
    <div class="mb-4 flex items-start justify-between gap-4">
      <div class="min-w-0">
        <h2 class="text-base font-semibold">{t('teamBot.chooseServerTitle')}</h2>
        <p class="mt-1 text-sm text-muted-foreground">
          {request?.mode === 'public'
            ? t('teamBot.chooseServerPublicHint')
            : t('teamBot.chooseServerPrivateHint')}
        </p>
      </div>
      <button
        type="button"
        class="shrink-0 rounded-full p-1.5 text-muted-foreground hover:bg-muted hover:text-foreground"
        aria-label={t('common.cancel')}
        title={t('common.cancel')}
        onclick={cancel}
        data-testid="team-bot-create-cancel"
      >
        <X class="size-4" aria-hidden="true" />
      </button>
    </div>

    {#if rows.length === 0}
      <p
        class="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground"
        data-testid="team-bot-create-empty"
      >
        {t('teamBot.chooseServerEmpty')}
      </p>
    {:else}
      <ul class="space-y-1.5">
        {#each rows as option (option.source)}
          <li>
            <button
              type="button"
              class="flex w-full items-center gap-3 rounded-xl border bg-background px-3 py-2.5 text-left transition-colors
                enabled:hover:border-primary/40 enabled:hover:bg-accent disabled:cursor-not-allowed disabled:opacity-60"
              disabled={!option.allowed || busyOption !== null}
              onclick={() => void choose(option)}
              data-testid={`team-bot-create-server-${option.serverHash ?? 'local'}`}
            >
              <span class="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted">
                {#if busyOption?.source === option.source}
                  <Loader2 class="size-4 animate-spin" aria-hidden="true" />
                {:else}
                  <Server class="size-4" aria-hidden="true" />
                {/if}
              </span>
              <span class="min-w-0 flex-1">
                <span class="block truncate text-sm font-medium">{option.name}</span>
                {#if !option.allowed}
                  <span class="block text-xs text-muted-foreground">
                    {t('teamBot.publicUnavailable')}
                  </span>
                {:else if option.url.length > 0 && option.url !== option.name}
                  <span class="block truncate text-xs text-muted-foreground">{option.url}</span>
                {/if}
              </span>
              {#if busyOption?.source === option.source}
                <span class="shrink-0 text-xs text-muted-foreground">
                  {t('teamBot.chooseServerCreating')}
                </span>
              {/if}
            </button>
          </li>
        {/each}
      </ul>
    {/if}

    <Button
      variant="outline"
      class="mt-4 w-full"
      onclick={cancel}
      data-testid="team-bot-create-back"
    >
      {t('common.cancel')}
    </Button>
  </div>
</div>
