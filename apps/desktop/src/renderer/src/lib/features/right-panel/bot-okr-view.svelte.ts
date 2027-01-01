import { untrack } from 'svelte';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 右栏「任务」tab 里 OKR 区的视图状态（docs/design/75-bot-okr.md，2027-01-02）：
 *
 * - `main`：任务 tab 主态（OKR 区 + 任务列表，OKR 区在任务列表上方）；
 * - `goal`：某个进行中目标的关键结果二级页（DetailHeader 返回主态）；
 * - `done`：已完成目标二级列表（点 OKR 区的「已完成目标」条目进入，进入才拉取）；
 * - `doneGoal`：某个已完成目标的关键结果二级页（只读；返回回 `done`）。
 *
 * 抽成 `.svelte.ts` 控制器便于 node 行为测试（同 BotTasksViewState）。换 Bot /
 * 换来源通过 `sync()` 复位回主态；二级视图不持久化（收起再展开自然回主态）。
 */
export type BotOkrView = 'main' | 'goal' | 'done' | 'doneGoal';

export interface BotOkrViewInput {
  botId: () => string;
  source: () => SourceId;
}

export class BotOkrViewState {
  view = $state<BotOkrView>('main');
  /** 目标详情页当前看的目标 id（`goal` / `doneGoal` 时有值）。 */
  goalId = $state<string | null>(null);

  #ownerKey: string | null = null;
  readonly #input: BotOkrViewInput;

  constructor(input: BotOkrViewInput) {
    this.#input = input;
  }

  /** 组件 `$effect` 里调用：换 Bot / 换来源时回到主态（不留着 Bot A 的二级页）。 */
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
      this.goalId = null;
    });
  }

  /** 点进行中目标条目：进入关键结果二级页。 */
  openGoal(goalId: string): void {
    this.goalId = goalId;
    this.view = 'goal';
  }

  /** 点 OKR 区的「已完成目标」条目：进入已完成目标列表。 */
  openDone(): void {
    this.goalId = null;
    this.view = 'done';
  }

  /** 点已完成目标条目：进入它的关键结果二级页（只读）。 */
  openDoneGoal(goalId: string): void {
    this.goalId = goalId;
    this.view = 'doneGoal';
  }

  /** 二级页返回：goal → main，doneGoal → done，done → main。 */
  back(): void {
    untrack(() => {
      if (this.view === 'goal' || this.view === 'done') {
        this.view = 'main';
        this.goalId = null;
      } else if (this.view === 'doneGoal') {
        this.view = 'done';
        this.goalId = null;
      }
    });
  }
}
