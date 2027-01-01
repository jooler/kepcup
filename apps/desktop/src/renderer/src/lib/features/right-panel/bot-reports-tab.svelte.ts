import { untrack } from 'svelte';
import {
  PRESENT_REPORTS_DEFAULT_LIMIT,
  type PresentListReportsOutput,
  type PresentReportListItem,
} from '@kepcup/shared';
import { toast } from 'svelte-sonner';
import { errorText, t } from '$lib/i18n';
import { callSource } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';
import { reportViewer } from '$lib/features/present/report-viewer.svelte';
import { reportQuoteState, type ReportQuoteState } from '$lib/features/present/report-quote';
import { nextReportCursor, panelReportDocument } from './report-list';

/**
 * 右栏「产物 → 报告」的状态与行为（2027-01-01）：把组件逻辑抽成 `.svelte.ts` 控制器，
 * 便于在 node 环境做行为级测试（仓库惯例，同 BotGroupLeaderController / bot-tasks）：
 * - 挂载 / 换 Bot / 换来源：清空并拉第一页（`present.listReports`，每页 30 条）；
 * - 「加载更多」：用当前列表最后一条的 (createdAt, messageId) 作游标，按 messageId 去重；
 * - 点击条目：把条目转成 host 'panel' / session null 的独立文档交给同一个 reportViewer
 *   （宽屏 / 抽屉由 ChatsArea 覆盖对话 pane、不盖右栏；窄屏由本分类组件挂浮层）；
 * - 换 Bot / 换来源 / 换会话 / 离开分类 / 卸载：收起右栏打开的报告浮层。
 */

/** 每页条数：沿用 shared 契约的默认值（不在组件里另写一份）。 */
export const REPORTS_PAGE_SIZE = PRESENT_REPORTS_DEFAULT_LIMIT;

export interface BotReportsTabInput {
  botId: () => string;
  /** 当前会话：切换会话时收起右栏打开的报告独立浮层。 */
  conversationId: () => string | undefined;
  source: () => SourceId;
  /** 当前会话是否为 Bot↔Bot 交换会话（无输入框，不提供引用）。 */
  exchange?: () => boolean;
  /**
   * 引用入口（组件注入 chat.startReportQuote）：把报告条目挂到当前会话的输入框，
   * 返回是否真的挂上（返回 false 时组件弹提示、控制器不收浮层）。
   */
  quote?: (item: PresentReportListItem) => boolean;
}

export class BotReportsTabController {
  reports = $state<PresentReportListItem[]>([]);
  hasMore = $state(false);
  loaded = $state(false);
  loading = $state(false);
  loadingMore = $state(false);
  loadError = $state<string | null>(null);

  #listSeq = 0;
  #loadedFor = '';
  #ownerKey: string | null = null;
  readonly #input: BotReportsTabInput;

  constructor(input: BotReportsTabInput) {
    this.#input = input;
  }

  /** 组件 `$effect` 里调用：换 Bot / 换来源时清空并拉第一页；键未变则无副作用。 */
  sync(): void {
    const key = `${this.#input.botId()}\u0000${this.#input.source()}`;
    if (key === this.#loadedFor) return;
    this.#loadedFor = key;
    untrack(() => {
      this.reports = [];
      this.hasMore = false;
      this.loaded = false;
      this.loadError = null;
      this.loadingMore = false;
      void this.loadFirstPage();
    });
  }

  /** 组件 `$effect` 里调用：换会话 / 换 Bot / 换来源时收起右栏打开的报告浮层。 */
  syncOwner(): void {
    const key = `${this.#input.botId()}\u0000${this.#input.source()}\u0000${this.#input.conversationId() ?? ''}`;
    if (this.#ownerKey === null) {
      this.#ownerKey = key;
      return;
    }
    if (this.#ownerKey === key) return;
    this.#ownerKey = key;
    this.closePanelReport();
  }

  /** 收起右栏独立报告浮层（离开分类 / 换 Bot / 换会话 / 卸载时；不动会话内浮层）。 */
  closePanelReport(): void {
    if (reportViewer.current?.host === 'panel') reportViewer.close();
  }

  async loadFirstPage(): Promise<void> {
    const seq = ++this.#listSeq;
    this.loading = true;
    this.loadError = null;
    try {
      const result = await callSource<PresentListReportsOutput>(
        this.#input.source(),
        'present.listReports',
        { botId: this.#input.botId(), limit: REPORTS_PAGE_SIZE },
      );
      if (seq !== this.#listSeq) return;
      this.reports = result.reports;
      this.hasMore = result.hasMore;
    } catch (error) {
      if (seq !== this.#listSeq) return;
      this.loadError = errorText(
        (error as { code?: string } | undefined)?.code,
        t('reportsTab.loadFailed'),
      );
    } finally {
      if (seq === this.#listSeq) {
        this.loaded = true;
        this.loading = false;
      }
    }
  }

  async loadMore(): Promise<void> {
    if (this.loadingMore || !this.hasMore) return;
    const cursor = nextReportCursor(this.reports);
    if (cursor === null) return;
    const seq = this.#listSeq;
    this.loadingMore = true;
    try {
      const result = await callSource<PresentListReportsOutput>(
        this.#input.source(),
        'present.listReports',
        { botId: this.#input.botId(), limit: REPORTS_PAGE_SIZE, before: cursor },
      );
      if (seq !== this.#listSeq) return;
      // 游标只取更早的报告，不会重复；仍按 messageId 去重兜底。
      const seen = this.reports.map((entry) => entry.messageId);
      this.reports = [
        ...this.reports,
        ...result.reports.filter((entry) => !seen.includes(entry.messageId)),
      ];
      this.hasMore = result.hasMore;
    } catch (error) {
      if (seq !== this.#listSeq) return;
      toast.error(
        errorText((error as { code?: string } | undefined)?.code, t('reportsTab.loadFailed')),
      );
    } finally {
      if (seq === this.#listSeq) this.loadingMore = false;
    }
  }

  /** 点击条目：打开与对话里同一个 ReportViewer（host 'panel'、session null 的独立文档）。 */
  openReport(item: PresentReportListItem): void {
    reportViewer.show(panelReportDocument(item, t('present.untitled')));
  }

  /**
   * 报告卡片「引用」的可用性（模板据此渲染 / 禁用 / 不渲染按钮）：
   * 只能引用当前打开的会话里的报告（core 的引用标注对跨会话 replyTo 只留 id）；
   * 交换会话（bot_direct）同对话内口径不提供引用；没有打开会话时禁用并提示。
   */
  quoteStateOf(item: PresentReportListItem): ReportQuoteState {
    return reportQuoteState({
      activeConversationId: this.#input.conversationId() ?? null,
      exchange: this.#input.exchange?.() ?? false,
      reportConversationId: item.conversationId,
    });
  }

  /**
   * 点击报告卡片的「引用」：与对话内对报告卡点「引用」同一效果——挂到当前会话
   * 输入框的引用预览（同一快照口径，发送时回传报告卡消息 id），挂上后再收起
   * 右栏打开的报告浮层以便看得到输入框。不可引用或回调拒绝（会话在点击瞬间
   * 切走等）时不静默收起浮层，返回 false。
   */
  quote(item: PresentReportListItem): boolean {
    if (this.quoteStateOf(item) !== 'ready') return false;
    const quote = this.#input.quote;
    if (quote === undefined) return false;
    if (!quote(item)) return false;
    this.closePanelReport();
    return true;
  }
}
