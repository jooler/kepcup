<script lang="ts">
  import type { ConversationRecord } from '@kepcup/chat-store';
  import { X } from '@lucide/svelte';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import { shell } from '$lib/stores/shell.svelte';
  import { IS_MAC_DESKTOP } from '$lib/features/web-shell/endpoint';
  import { connectIm } from './connect-im.svelte';
  import ConnectContactPanel from './ConnectContactPanel.svelte';

  /**
   * Connect 真人对话右栏外壳（对应数字员工对话的 RightPanel）：顶栏拖拽区 +
   * 关闭按钮（与 RightPanel 同款圆形描边按钮，走 shell.rightPanelCollapsed 收起
   * 右栏——与数字员工对话药丸 / 右栏共享同一个开合状态）；内容按会话类型分派：
   * 1:1 → 联系人资料与备注；自我会话 → 自己在 KepCup Connect 上的账号资料（见 ConnectContactPanel）。
   */
  let { conversation }: { conversation: ConversationRecord } = $props();

  const isMac = IS_MAC_DESKTOP;

  const members = $derived(connectIm.membersByConversation[conversation.conversationId] ?? []);
</script>

<aside
  class="flex h-full min-h-0 flex-col border-l bg-background"
  data-testid="connect-right-panel"
>
  <!-- 按钮组贴右时（mac）win/linux 的 caption 三键会压在同一行的右端；与 RightPanel 一致：
       win/linux 把按钮组整体移到左侧（不用 wco-inset-end 让位，右侧只剩空白拖拽区）。 -->
  <header
    class="app-drag @container relative z-30 flex h-12 shrink-0 items-center px-2 {isMac
      ? 'justify-end'
      : 'justify-start'}"
  >
    <Button
      variant="ghost"
      size="icon"
      class="app-no-drag size-8 rounded-full border border-border bg-background text-muted-foreground shadow-none hover:text-foreground"
      onclick={() => (shell.rightPanelCollapsed = true)}
      data-testid="connect-right-panel-hide"
      aria-label={t('shell.rightPanelHide')}
      title={t('shell.rightPanelHide')}
    >
      <X class="size-5" aria-hidden="true" />
    </Button>
  </header>
  {#key conversation.conversationId}
    <ConnectContactPanel {conversation} {members} />
  {/key}
</aside>
