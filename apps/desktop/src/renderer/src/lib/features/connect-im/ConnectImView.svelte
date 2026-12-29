<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { shell } from '$lib/stores/shell.svelte';
  import { connectIm } from './connect-im.svelte';
  import ConnectChatWindow from './ConnectChatWindow.svelte';

  onMount(() => {
    void connectIm.init();
  });

  // Connect 状态是应用级常驻的（左栏混排也读它），离开聊天页不销毁。
  // 左栏点击某条 Connect 会话时经 shell.connectImConversationId 传一次性目标，
  // 状态就绪后消费并选中该会话。
  let openingTarget = $state(false);
  let unmounted = false;
  onDestroy(() => {
    unmounted = true;
  });
  $effect(() => {
    const status = connectIm.status;
    const target = shell.connectImConversationId;
    if (status !== 'ready' || target === null || openingTarget) return;
    openingTarget = true;
    const id = shell.takeConnectImConversation();
    if (id === null) {
      openingTarget = false;
      return;
    }
    void connectIm
      .selectConversation(id)
      .catch(() => undefined)
      .finally(() => {
        // 组件已卸载后不再写响应式状态（重新挂载会是新实例，openingTarget 重新初始化为 false）。
        if (!unmounted) openingTarget = false;
      });
  });
</script>

<!-- 真人会话条目统一在应用左栏（从通讯录 / 全局搜索进入），主体只渲染当前会话的聊天窗口；
     顶部动作（给自己发消息 / 新建对话 / 同步 / 清除本地记录）已移除。 -->
<div
  class="relative flex min-h-0 min-w-0 flex-1 overflow-hidden bg-background"
  data-testid="connect-im-view"
>
  {#if connectIm.status === 'loading' || connectIm.status === 'idle'}
    <div
      class="flex flex-1 items-center justify-center text-sm text-muted-foreground"
      data-testid="connect-im-loading"
    >
      {t('connectIm.loading')}
    </div>
  {:else if connectIm.status === 'unauthenticated'}
    <div
      class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
      data-testid="connect-im-unauthenticated"
    >
      <h2 class="text-base font-medium">{t('connectIm.notLoggedInTitle')}</h2>
      <p class="max-w-sm text-sm text-muted-foreground">{t('connectIm.notLoggedInHint')}</p>
      <Button
        size="sm"
        onclick={() => shell.openSettings('profile')}
        data-testid="connect-im-go-settings"
      >
        {t('connectIm.goSettings')}
      </Button>
    </div>
  {:else if connectIm.status === 'error'}
    <div
      class="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center"
      data-testid="connect-im-error"
    >
      <p class="max-w-md text-sm text-destructive">{connectIm.error ?? t('common.actionFailed')}</p>
      <Button
        size="sm"
        variant="outline"
        onclick={() => void connectIm.init()}
        data-testid="connect-im-retry-init"
      >
        {t('connectIm.retry')}
      </Button>
    </div>
  {:else}
    <ConnectChatWindow />
  {/if}
</div>
