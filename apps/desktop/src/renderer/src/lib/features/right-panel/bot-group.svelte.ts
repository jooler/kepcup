import { sidebarBotGroupSchema, type SidebarBotGroup } from '@kepcup/shared';
import { core } from '$lib/rpc/client.svelte';
import { isUnknownRpcMethodError } from './group-leader-config';

/**
 * 右栏「Bot 所在左栏分组与负责人」状态（`sidebar.botGroup`）。
 *
 * RightPanel 在 `$effect` 里调用 `sync(botId, teamConversation, sidebarSections.state)`：
 * - 切换 Bot / 进团队态 / 归一键变为空：立即清空旧值，不沿用上一个 Bot 的分组名；
 * - 左栏布局变化（`sidebar.changed` 触发的 `sidebarSections.state` 替换）或
 *   `retry()`：重新拉取，旧请求作废（latest-wins，按 seq）；
 * - 读取失败保留 `failed`（开关禁用 + 重试入口），旧 core 缺 RPC 方法时额外标
 *   `staleCore`（提示需要重启应用加载新核心）。
 */
export class BotGroupLoader {
  /** 最近一次读取到的分组归属（失败 / 尚未返回时为 null）。 */
  group = $state<SidebarBotGroup | null>(null);
  /** 最近一次请求归属的 Bot id：只有与当前 Bot 相等时状态才属于它。 */
  ownerBotId = $state<string | null>(null);
  failed = $state(false);
  /** 失败原因是运行中的 core 不认识 `sidebar.botGroup`（旧构建）。 */
  staleCore = $state(false);
  /** 重试计数器：递增让调用方 effect 重新同步并重拉。 */
  #retryTick = $state(0);
  /** 上一次发起查询的 Bot 归一键（非响应式）：切换 Bot / 团队态时即时清掉旧值。 */
  #lastKey: string | null = null;
  /** Latest-wins：换 Bot / 布局变化 / 重试后，旧请求的响应不得落地。 */
  #seq = 0;

  sync(botId: string | null, teamConversation: boolean, layout: unknown): void {
    // 跟踪左栏布局变化（分配分组 / 设置负责人 / 删 Bot 内部清理都走 sidebar.changed）。
    void layout;
    void this.#retryTick;
    const key = botId !== null && !teamConversation ? botId : null;
    if (key !== this.#lastKey) {
      this.#lastKey = key;
      this.#seq += 1;
      this.group = null;
      this.ownerBotId = null;
      this.failed = false;
      this.staleCore = false;
    }
    if (key === null) return;
    const seq = ++this.#seq;
    this.failed = false;
    this.staleCore = false;
    void core
      .call('sidebar.botGroup', { botId: key })
      .then((raw) => {
        if (seq !== this.#seq) return;
        const parsed = sidebarBotGroupSchema.safeParse(raw);
        if (!parsed.success) {
          this.group = null;
          this.failed = true;
          this.staleCore = false;
          this.ownerBotId = key;
          return;
        }
        this.group = parsed.data;
        this.failed = false;
        this.staleCore = false;
        this.ownerBotId = key;
      })
      .catch((error: unknown) => {
        if (seq !== this.#seq) return;
        // 读取失败：开关禁用并提示重试，不误判为「未指定」。
        this.group = null;
        this.failed = true;
        this.staleCore = isUnknownRpcMethodError(error);
        this.ownerBotId = key;
      });
  }

  /** 读取失败后的重试入口：清掉失败态并让调用方 effect 重拉一次。 */
  retry(): void {
    this.group = null;
    this.ownerBotId = null;
    this.failed = false;
    this.staleCore = false;
    this.#retryTick += 1;
  }
}
