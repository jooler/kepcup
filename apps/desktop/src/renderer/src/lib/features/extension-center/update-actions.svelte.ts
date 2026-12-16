import { toast } from 'svelte-sonner';
import { errorText, t } from '$lib/i18n';
import { plugins } from '../plugins/plugins.svelte';
import { updateAllToast } from './updates-view';

function reasonOf(caught: unknown): string {
  const code = (caught as { code?: string } | undefined)?.code;
  const message = caught instanceof Error ? caught.message : String(caught);
  return errorText(code, message !== '' ? message : String(caught));
}

/**
 * 「检查更新」与「全部更新」的共享动作（已安装页与更新页共用一份实现，避免两套 toast
 * 口径与并发重复触发）：检查更新调用 `plugins.refreshMarket()`（store 内共享在途
 * Promise），全部更新调用 `plugins.updateAll()`（逐个检视，需要确认的计入 skipped）。
 */
class PluginUpdateActions {
  checking = $state(false);
  updatingAll = $state(false);

  /** 任一更新动作或后台刷新在途：按钮禁用 / 显示进行态。 */
  get busy(): boolean {
    return this.checking || this.updatingAll || plugins.marketLoading;
  }

  /** 是否应显示「检查更新…」：手动检查或后台刷新在途。 */
  get checkingLabel(): boolean {
    return this.checking || plugins.marketLoading;
  }

  async check(): Promise<void> {
    if (this.checking || this.updatingAll) return;
    this.checking = true;
    try {
      await plugins.refreshMarket();
    } catch (caught) {
      toast.error(t('plugins.toast.failed', { reason: reasonOf(caught) }));
    } finally {
      this.checking = false;
    }
  }

  async updateAll(): Promise<void> {
    if (this.updatingAll || this.checking) return;
    this.updatingAll = true;
    try {
      const result = await plugins.updateAll();
      const outcome = updateAllToast(result);
      const message = t(outcome.key, outcome.params);
      if (outcome.tone === 'success') toast.success(message);
      else toast.warning(message);
    } catch (caught) {
      toast.error(t('plugins.update.failed', { reason: reasonOf(caught) }));
    } finally {
      this.updatingAll = false;
    }
  }
}

export const pluginUpdateActions = new PluginUpdateActions();
