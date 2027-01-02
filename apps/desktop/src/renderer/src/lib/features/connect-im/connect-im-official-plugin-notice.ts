import type { MessageRecord } from '@kepcup/chat-store';
import { plugins } from '../plugins/plugins.svelte';
import { submissionReviewPoller } from '../extension-center/submission-review-poller';
import {
  parseOfficialPluginReviewApproval,
  type OfficialPluginReviewApproval,
} from './connect-im-format';

/** 官方审核通过通知触发的动作集合（可注入，单测替换）。 */
export interface OfficialPluginReviewNoticeDeps {
  /** 重拉市场列表（force=true 绕过「已加载」缓存）。 */
  loadMarket(force?: boolean): Promise<void> | void;
  /** 市场当前是否已含该插件 id（决定是否需要兜底搜索）。 */
  marketHas(pluginId: string): boolean;
  /** 市场仍缺该插件时的兜底搜索：服务端命中而本地没有的条目会并入 market。 */
  searchMarket(query: string): Promise<void> | void;
  /** 让「我的插件」审核轮询立刻检查一次（无订阅者时为空操作）。 */
  kickReviewPoll(): void;
}

const defaultDeps: OfficialPluginReviewNoticeDeps = {
  loadMarket: (force = false) => plugins.loadMarket(force),
  marketHas: (pluginId) => plugins.market.some((entry) => entry.id === pluginId),
  searchMarket: (query) => plugins.searchMarket(query),
  kickReviewPoll: () => submissionReviewPoller.kick(),
};

/** 同一消息（messageId，缺省 localId）只触发一次刷新。 */
function noticeKey(message: MessageRecord): string | null {
  if (message.messageId !== null && message.messageId !== '') return message.messageId;
  return message.localId === '' ? null : message.localId;
}

/**
 * 官方账号「插件审核通过并上架」消息 → 刷新「扩展中心 → 市场」与「我的插件」审核态。
 *
 * 触发链：`loadMarket(true)` 重拉市场列表 → `submissionReviewPoller.kick()` 让「我的插件」
 * 立刻查一次审核结果 → 若市场列表仍没有该插件（服务端索引 / 列表有延迟），再用
 * `searchMarket(pluginId)` 兜底（服务端搜索命中会并入 market，不改搜索框状态）。
 * 内存按 messageId（缺省 localId）去重：同一条消息（实时推送 + 轮询 / resync 重放）只触发一次；
 * 历史旧消息由调用方按「本次同步新增」过滤，不在此处判断。
 */
export class OfficialPluginReviewNotice {
  readonly #deps: OfficialPluginReviewNoticeDeps;
  readonly #seen = new Set<string>();

  constructor(deps: Partial<OfficialPluginReviewNoticeDeps> = {}) {
    this.#deps = { ...defaultDeps, ...deps };
  }

  /**
   * 处理一批「本次同步新增 / 变动」的消息：命中官方审核通过通知且未见过的消息触发刷新。
   * 返回本次新触发的通知条数；各次刷新的网络请求在返回前已发起，但方法本身不等待它们完成
   * （`loadMarket` / `searchMarket` 内部各自吞错，失败不会变成未处理 rejection）。
   */
  async handleMessages(messages: readonly MessageRecord[]): Promise<number> {
    const pending: Promise<void>[] = [];
    for (const message of messages) {
      const approval = parseOfficialPluginReviewApproval(message);
      if (approval === null) continue;
      const key = noticeKey(message);
      if (key === null || this.#seen.has(key)) continue;
      this.#seen.add(key);
      pending.push(this.#apply(approval));
    }
    await Promise.all(pending);
    return pending.length;
  }

  async #apply(approval: OfficialPluginReviewApproval): Promise<void> {
    try {
      await this.#deps.loadMarket(true);
    } catch {
      // 市场重拉失败：仍继续让「我的插件」审核态刷新一次。
    }
    try {
      this.#deps.kickReviewPoll();
    } catch {
      // 轮询器异常不影响下面的兜底搜索。
    }
    let present: boolean;
    try {
      present = this.#deps.marketHas(approval.pluginId);
    } catch {
      present = false;
    }
    if (present) return;
    try {
      await this.#deps.searchMarket(approval.pluginId);
    } catch {
      // 兜底搜索失败静默：下次同步 / 用户手动刷新市场仍会补齐。
    }
  }

  /** 复位去重表（登出 / 切账号重建状态时调用）。 */
  reset(): void {
    this.#seen.clear();
  }
}
