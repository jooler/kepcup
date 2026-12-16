<script lang="ts">
  import { onDestroy } from 'svelte';
  import type { LinkSafetyModalProps } from 'streamdown-svelte';
  import { Check, Copy } from '@lucide/svelte';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { Button } from '$lib/components/ui/button';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { openExternalLink } from './external-link';

  /**
   * 对话 Markdown 外链确认弹框（替换 streamdown 自带的 LinkSafetyModal）。
   *
   * 默认弹框在 node_modules 里用 Tailwind 类名写死 `bg-white` / `text-gray-900`，
   * 渲染层构建扫不到这些类（只有别处也用到的 `bg-white` 被生成），暗色主题下于是
   * 变成「白底 + 继承的浅色文字」，且 Open link 走 window.open 被 Electron 拒绝。
   * 这里改用应用同一套 Dialog 与语义色 token（亮 / 暗主题自动跟随），确认打开走
   * `openExternalLink`（桌面 IPC → 系统默认浏览器），打开成功后关闭弹框。
   */
  let { url, isOpen, onClose }: LinkSafetyModalProps = $props();

  let copied = $state(false);
  let opening = $state(false);
  let copyTimer: ReturnType<typeof setTimeout> | undefined;

  $effect(() => {
    if (!isOpen) {
      copied = false;
      opening = false;
    }
  });

  onDestroy(() => {
    if (copyTimer !== undefined) clearTimeout(copyTimer);
  });

  async function copyLink(): Promise<void> {
    try {
      await navigator.clipboard.writeText(url);
      copied = true;
      if (copyTimer !== undefined) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copied = false;
      }, 2000);
    } catch {
      toast.error(t('messages.copyFailed'));
    }
  }

  async function openLink(): Promise<void> {
    if (opening) return;
    opening = true;
    try {
      const desktop = window.kepcup?.isWeb !== true;
      await openExternalLink(url, {
        desktop,
        openExternal: window.kepcup?.openExternal,
        openWindow: (target, name, features) => window.open(target, name, features),
      });
      onClose();
    } catch {
      toast.error(t('chats.externalLinkOpenFailed'));
    } finally {
      opening = false;
    }
  }
</script>

<Dialog
  open={isOpen}
  onOpenChange={(next) => {
    if (!next) onClose();
  }}
>
  <DialogContent class="sm:max-w-md" data-testid="external-link-modal">
    <DialogHeader>
      <DialogTitle>{t('chats.externalLinkTitle')}</DialogTitle>
      <DialogDescription>{t('chats.externalLinkWarning')}</DialogDescription>
    </DialogHeader>

    <div
      class="max-h-32 overflow-y-auto rounded-md border bg-muted px-3 py-2 font-mono text-xs leading-relaxed break-all text-foreground"
      data-testid="external-link-url"
    >
      {url}
    </div>

    <DialogFooter class="flex-row gap-2">
      <Button
        variant="outline"
        class="flex-1"
        onclick={() => void copyLink()}
        data-testid="external-link-copy"
      >
        {#if copied}
          <Check />
          {t('chats.externalLinkCopied')}
        {:else}
          <Copy />
          {t('chats.externalLinkCopy')}
        {/if}
      </Button>
      <Button
        class="flex-1"
        disabled={opening}
        onclick={() => void openLink()}
        data-testid="external-link-open"
      >
        {t('chats.externalLinkOpen')}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
