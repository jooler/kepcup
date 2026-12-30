import type { SidebarBotGroup } from '@kepcup/shared';
import { toast } from 'svelte-sonner';
import { errorText, t } from '$lib/i18n';
import { contacts } from '$lib/stores/contacts.svelte';
import { sidebarSections } from '$lib/features/sidebar/sidebar-sections.svelte';
import { BotGroupLoader } from './bot-group.svelte';
import {
  botGroupAfterLeaderToggle,
  groupLeaderToggleToast,
  shouldRetryBotGroupAfterFailure,
} from './group-leader-config';

/**
 * Bot 所在左栏分组与「分组负责人」开关的共享接线（RightPanel 与通讯录
 * BotContactDetail 共用同一份，避免两处漂移）：
 * - 读取走 BotGroupLoader（切换 Bot 清空旧值、布局变化重拉、旧 core 走 staleCore）；
 * - `sync()` 在组件 `$effect` 里调用；派生值只在属于当前 Bot 时采用；
 * - 切换负责人失败时只在仍停在原 Bot 且布局引用未变时显式重试，避免与 store
 *   reload 触发的 effect 重拉造成两次 RPC。
 */
export interface BotGroupLeaderInput {
  botId: () => string | null;
  botName: () => string | null;
  teamConversation: () => boolean;
}

export class BotGroupLeaderController {
  readonly loader = new BotGroupLoader();
  readonly #input: BotGroupLeaderInput;

  /** 分组归属已读成功且属于当前 Bot。 */
  readonly loaded = $derived.by(() => {
    const id = this.#input.botId();
    return (
      id !== null &&
      !this.#input.teamConversation() &&
      this.loader.ownerBotId === id &&
      !this.loader.failed
    );
  });
  readonly readFailed = $derived.by(() => {
    const id = this.#input.botId();
    return (
      id !== null &&
      !this.#input.teamConversation() &&
      this.loader.ownerBotId === id &&
      this.loader.failed
    );
  });
  readonly staleCore = $derived(this.readFailed && this.loader.staleCore);
  readonly group = $derived.by((): SidebarBotGroup | null => {
    const id = this.#input.botId();
    if (
      id === null ||
      this.#input.teamConversation() ||
      this.loader.ownerBotId !== id ||
      this.loader.failed
    ) {
      return null;
    }
    return this.loader.group;
  });
  readonly groupLeader = $derived.by(() => {
    const id = this.#input.botId();
    return id !== null && this.group !== null && this.group.leaderBotId === id;
  });
  /** 同组另一个正在生效的负责人名字；null = 无。 */
  readonly otherGroupLeaderName = $derived.by(() => {
    const leaderId = this.group?.leaderBotId ?? null;
    const id = this.#input.botId();
    if (id === null || leaderId === null || leaderId === id) return null;
    return contacts.bots.find((entry) => entry.id === leaderId)?.name ?? leaderId;
  });

  constructor(input: BotGroupLeaderInput) {
    this.#input = input;
  }

  /** 组件 `$effect` 里调用：拉取 / 跟随左栏布局变化与 Bot 切换。 */
  sync(): void {
    this.loader.sync(this.#input.botId(), this.#input.teamConversation(), sidebarSections.state);
  }

  retry(): void {
    this.loader.retry();
  }

  async setLeader(enabled: boolean): Promise<void> {
    const currentBotId = this.#input.botId();
    const currentBotName = this.#input.botName();
    if (currentBotId === null || currentBotName === null) return;
    const layoutBeforeCall = sidebarSections.state;
    try {
      const result = await sidebarSections.setBotLeader(currentBotId, enabled);
      // 用返回的新 layout 立即回填开关状态，不等 sidebar.changed 触发重拉。
      if (this.loader.ownerBotId === currentBotId) {
        const next = botGroupAfterLeaderToggle(
          this.loader.group,
          currentBotId,
          enabled,
          result.layout,
        );
        if (next !== null) this.loader.group = next;
      }
      const notice = groupLeaderToggleToast({
        enabled,
        botName: currentBotName,
        ...(result.replacedBotId !== undefined ? { replacedBotId: result.replacedBotId } : {}),
        lookupBotName: (id) => contacts.bots.find((entry) => entry.id === id)?.name,
      });
      toast.success(t(notice.key, notice.params));
    } catch (error) {
      toast.error(
        errorText(
          (error as { code?: string } | undefined)?.code,
          t('rightPanel.groupLeader.toastFailed'),
        ),
      );
      // 可能因分组漂移失败：重拉左栏分组归属，不让界面停在旧状态。store 失败时
      // 已 reload() 替换 layout（effect 会随 layout 变化重拉一次），只有引用未变
      // 时才在这里显式重试，避免同一失败路径发两次 `sidebar.botGroup`。
      if (
        shouldRetryBotGroupAfterFailure({
          currentBotId,
          activeBotId: this.#input.botId(),
          layoutBefore: layoutBeforeCall,
          layoutAfter: sidebarSections.state,
        })
      ) {
        this.retry();
      }
    }
  }
}
