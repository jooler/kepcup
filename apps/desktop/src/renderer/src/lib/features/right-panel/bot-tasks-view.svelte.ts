import { untrack } from 'svelte';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 右栏「任务」tab 的视图状态（2027-01-02）：主列表只列进行中任务（无条件全部
 * 加载），已完成任务不预取、只通过「已完成」条目右侧的轻量总数计数展示；点条目
 * 进入面板内二级列表（同「产物」分类 / 配置详情的二级页习惯，不做折叠展开），
 * 二级列表才按需索引分页加载已完成任务。抽成 `.svelte.ts` 控制器便于 node
 * 行为测试（同 BotArtifactsTabController）。
 *
 * - 主列表（main）：进行中任务 + 底部「已完成」条目（带已完成总数）；
 * - 二级列表（done）：返回按钮 + 已完成任务列表（进入才 loadDone 拉第一页，
 *   滚动触底 / 加载更多分页；没加载完成前不预取）；
 * - 换 Bot / 换来源：通过 `sync()` 复位回主列表；二级视图不持久化（收起再展
 *   开组件重建，自然回到主列表）。
 */

export type BotTasksView = 'main' | 'done';

/**
 * 是否自动续拉下一页：
 * - 主列表（进行中）：无条件——进行中任务一律全部加载，不等哨兵进视野 / 滚动
 *   （响应只含 scope=active，全部页都要拉完）；
 * - 二级列表（已完成）：滚动触底（哨兵进视野）才拉（首屏由进入二级页触发）；
 *   但首屏为空且还有下一页（`emptyDoneList`：团队端按成员可见性把整页滤空，
 *   列表与哨兵都没渲染）时无条件继续拉，否则停在「还没有已完成的任务」且没有
 *   任何入口能加载下一页（2027-01-02 审查 M2）；
 * - `ready` 为 false（无更多 / 在途请求 / 上次失败未重试）一律不拉。
 */
export function shouldAutoLoadMore(input: {
  view: BotTasksView;
  sentinelVisible: boolean;
  ready: boolean;
  /** 已完成二级列表已加载、当前为空、且还有下一页（`doneHasMore`）。 */
  emptyDoneList?: boolean;
}): boolean {
  if (!input.ready) return false;
  if (input.view === 'main') return true;
  return input.sentinelVisible || input.emptyDoneList === true;
}

/**
 * 追加失败后是否自动清掉失败标记（允许再次续拉）：只在二级列表的列表已渲染
 * （`listRendered`：哨兵存在）且哨兵离开底部时清（滚出底部再滚回重试）。主列表
 * 无条件续拉，自动清标记会立刻重试成环；空首屏自动续拉时也没有哨兵，失败后
 * 不能自动清（否则原地无限重试），改为点「加载失败」手动重试。
 */
export function shouldClearLoadMoreFailure(
  view: BotTasksView,
  sentinelVisible: boolean,
  listRendered = true,
): boolean {
  return view === 'done' && listRendered && !sentinelVisible;
}

export interface BotTasksViewInput {
  botId: () => string;
  source: () => SourceId;
}

export class BotTasksViewState {
  view = $state<BotTasksView>('main');

  #ownerKey: string | null = null;
  readonly #input: BotTasksViewInput;

  constructor(input: BotTasksViewInput) {
    this.#input = input;
  }

  /**
   * 组件 `$effect` 里调用：换 Bot / 换来源时回到主列表（避免停在 Bot A 的
   * 「已完成」里切到 Bot B 仍显示二级页）；键未变则无副作用。
   */
  sync(): void {
    const key = `${this.#input.botId()}\u0000${this.#input.source()}`;
    if (this.#ownerKey === null) {
      this.#ownerKey = key;
      return;
    }
    if (this.#ownerKey === key) return;
    this.#ownerKey = key;
    untrack(() => {
      this.view = 'main';
    });
  }

  /** 点击「已完成」条目：进入二级列表。 */
  openDone(): void {
    this.view = 'done';
  }

  /** 二级列表返回主列表。 */
  backToMain(): void {
    this.view = 'main';
  }
}
