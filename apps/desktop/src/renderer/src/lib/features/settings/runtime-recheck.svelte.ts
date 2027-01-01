/**
 * 插件安装弹框「重新检测」按钮的状态机（插件安装对话框、`.mcpb` 安装对话框、对话内安装确认卡共用）：
 * 先 `environment.recheck`（core 侧让登录 shell PATH 与运行时版本缓存失效并重算，见 `env/manager.ts`），
 * 再执行调用方的刷新（重新 `plugins.inspect` / `mcpb.inspect`，把新的运行时可用性带进弹框）。
 *
 * 重检失败也照样刷新：旧 core 或缺环境数据时至少把已有状态重新拉一遍；进行中重复点击直接忽略。
 */

export interface RuntimeRecheckSteps {
  /** `environmentStore.recheck`（environment.recheck）。 */
  recheck: () => Promise<unknown>;
  /**
   * 重检后刷新调用方界面（重新检视 / 安装预检）。返回 false 表示检视 / 预检本身失败
   * （组件内部把错误吞进 error 状态、不抛出，所以要靠返回值区分；旧调用方返回 void 视为成功）。
   */
  refresh: () => Promise<boolean | void>;
}

export interface RuntimeRecheckResult {
  /** environment.recheck 成功（false = 调用失败，界面应提示）。 */
  rechecked: boolean;
  /** 调用方刷新成功（false = 重新检视 / 预检本身抛错）。 */
  refreshed: boolean;
}

export class RuntimeRecheck {
  #steps: RuntimeRecheckSteps;
  busy = $state(false);

  constructor(steps: RuntimeRecheckSteps) {
    this.#steps = steps;
  }

  /** 点按钮：重检 → 刷新。进行中重复点击返回 null（没有发起任何请求）。 */
  async run(): Promise<RuntimeRecheckResult | null> {
    if (this.busy) return null;
    this.busy = true;
    let rechecked = true;
    let refreshed: boolean;
    try {
      try {
        await this.#steps.recheck();
      } catch {
        rechecked = false;
      }
      try {
        const ok = await this.#steps.refresh();
        refreshed = ok !== false;
      } catch {
        refreshed = false;
      }
      return { rechecked, refreshed };
    } finally {
      this.busy = false;
    }
  }
}
