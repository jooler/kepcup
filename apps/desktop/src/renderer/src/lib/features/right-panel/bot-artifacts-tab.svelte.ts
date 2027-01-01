import { untrack } from 'svelte';
import type { PresentListReportsOutput, WidgetsListItem, WorkflowsListItem } from '@kepcup/shared';
import { callSource } from '$lib/rpc/source-call';
import type { SourceId } from '$lib/rpc/connections.svelte';
import {
  backToArtifactsHome,
  openArtifactCategory,
  syncArtifactView,
  visibleArtifactCategories,
  type ArtifactCategory,
  type ArtifactCategoryId,
  type ArtifactView,
} from './artifacts-categories';

/**
 * 右栏「产物」首页（D74 §3.5）的状态与行为：分类视图切换 + 首页计数（组件 / 工作流 /
 * 报告）。抽成 `.svelte.ts` 控制器便于 node 行为测试（同 BotGroupLeaderController）。
 *
 * - 换 Bot / 换来源：复位产物首页并重新统计；仅团队态翻转：按可用性同步视图
 *   （团队来源下工作流 / 报告二级页不可用，回首页且不再发这两个计数请求）。
 * - 计数：组件走 `widgets.list`、工作流走 `workflows.list`（记长度），报告走
 *   `present.listReports { limit: 1 }` 取 `total`；单项失败记 null（行内不显示计数）。
 */

export interface BotArtifactsTabInput {
  botId: () => string;
  source: () => SourceId;
  teamMode: () => boolean;
}

export class BotArtifactsTabController {
  view = $state<ArtifactView>(backToArtifactsHome());
  counts = $state<Partial<Record<ArtifactCategoryId, number | null>>>({});

  #countsSeq = 0;
  #syncedTarget = '';
  #syncedTeam = false;
  readonly #input: BotArtifactsTabInput;

  constructor(input: BotArtifactsTabInput) {
    this.#input = input;
  }

  /** 当前来源下可见的分类（团队来源隐藏工作流 / 报告）。 */
  get visibleCategories(): ArtifactCategory[] {
    return visibleArtifactCategories(this.#input.teamMode());
  }

  /** 组件 `$effect` 里调用：换 Bot / 换来源复位首页并重新统计；团队态翻转按可用性同步。 */
  sync(): void {
    const target = `${this.#input.botId()}\u0000${this.#input.source()}`;
    const team = this.#input.teamMode();
    if (target === this.#syncedTarget && team === this.#syncedTeam) return;
    const botChanged = target !== this.#syncedTarget;
    this.#syncedTarget = target;
    this.#syncedTeam = team;
    untrack(() => {
      this.view = botChanged ? backToArtifactsHome() : syncArtifactView(this.view, team);
      void this.loadCounts();
    });
  }

  /** 进入某个产物分类的二级页。 */
  openCategory(id: ArtifactCategoryId): void {
    this.view = openArtifactCategory(id);
  }

  /** 从二级页返回产物首页并重新统计。 */
  backHome(): void {
    this.view = backToArtifactsHome();
    void this.loadCounts();
  }

  /** 首页分类计数：拉取失败（或尚未拉到）记 null，行内不显示计数。 */
  async loadCounts(): Promise<void> {
    const seq = ++this.#countsSeq;
    const source = this.#input.source();
    const botId = this.#input.botId();
    const next: Partial<Record<ArtifactCategoryId, number | null>> = {};
    const jobs: Promise<void>[] = [];
    for (const category of visibleArtifactCategories(this.#input.teamMode())) {
      if (category.id === 'widgets') {
        jobs.push(
          callSource<{ widgets: WidgetsListItem[] }>(source, 'widgets.list', { botId }).then(
            (result) => {
              next.widgets = result.widgets.length;
            },
            () => {
              next.widgets = null;
            },
          ),
        );
      } else if (category.id === 'workflows') {
        jobs.push(
          callSource<{ workflows: WorkflowsListItem[] }>(source, 'workflows.list', { botId }).then(
            (result) => {
              next.workflows = result.workflows.length;
            },
            () => {
              next.workflows = null;
            },
          ),
        );
      } else {
        // 报告：只需要总数（limit 1 拿到 total，不拉整页正文）。
        jobs.push(
          callSource<PresentListReportsOutput>(source, 'present.listReports', {
            botId,
            limit: 1,
          }).then(
            (result) => {
              next.reports = result.total;
            },
            () => {
              next.reports = null;
            },
          ),
        );
      }
    }
    await Promise.all(jobs);
    if (seq !== this.#countsSeq) return;
    this.counts = next;
  }
}
