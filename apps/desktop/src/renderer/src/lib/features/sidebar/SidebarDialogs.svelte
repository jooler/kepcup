<script lang="ts">
  import type { BotProfile } from '@kepcup/shared';
  import { toast } from 'svelte-sonner';
  import { t } from '$lib/i18n';
  import { contacts } from '$lib/stores/contacts.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import * as Tooltip from '$lib/components/ui/tooltip';
  import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import { sidebarDialogs as ui } from './sidebar-dialogs.svelte';

  /**
   * 侧栏触发的模态对话框（重命名 Bot），挂在 App 根；状态在 sidebar-dialogs store
   *（宽窄切换时 AppSidebar 整个重挂载，状态不能放在它里面）。
   * Tooltip.Provider 自带：宽屏由 Sidebar.Provider 隐式提供、窄屏由 NarrowShell 提供，
   * 挂在 App 根这两者都不覆盖。
   * 原「删除对话」确认框随「从对话列表移除 = 纯归档 / 隐藏、不删数据」一并移除：
   * 物理删除只在项目详情页「危险区」。
   */
  async function saveRename(): Promise<void> {
    const bot = ui.renameBot;
    const name = ui.renameName.trim();
    if (!bot || name.length === 0) return;
    // base = 打开对话框时这份 profile：core 三方合并，没改的字段不会被盖回去。
    const base = structuredClone($state.snapshot(bot.profile)) as BotProfile;
    const profile: BotProfile = {
      ...base,
      identity: { ...base.identity, name },
    };
    try {
      await contacts.update(bot.id, profile, base);
      ui.renameOpen = false;
      toast.success(t('settings.saved'));
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  }
</script>

<Tooltip.Provider delayDuration={0}>
  <Dialog bind:open={ui.renameOpen}>
    <DialogContent class="max-w-sm" data-testid="bot-rename-dialog">
      <DialogHeader>
        <DialogTitle>{t('sidebar.renameBot')}</DialogTitle>
      </DialogHeader>
      <div class="grid gap-1.5">
        <label class="text-sm" for="bot-rename-input">{t('contacts.name')}</label>
        <Input
          id="bot-rename-input"
          bind:value={ui.renameName}
          placeholder={t('contacts.namePlaceholder')}
          data-testid="bot-rename-input"
        />
      </div>
      <DialogFooter>
        <Button
          variant="outline"
          onclick={() => (ui.renameOpen = false)}
          data-testid="bot-rename-cancel"
        >
          {t('contacts.cancel')}
        </Button>
        <Button
          onclick={() => void saveRename()}
          disabled={ui.renameName.trim().length === 0}
          data-testid="bot-rename-save"
        >
          {t('settings.save')}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
</Tooltip.Provider>
