/**
 * 右栏页签请求（`shell.rightPanelTabRequest`）的消费判定（纯函数，便于 node
 * 环境单测）：把「请求的字面值 + 目标对话 + 当前对话」解析成要落到的 tab 与
 * 详情下钻；目标对话还没切过来时返回 wait，请求留在 store 里等下一轮。
 *
 * 跨对话入口（左栏「进行中任务数」徽标：先选会话再请求「任务」tab）必须带上
 * 目标对话：RightPanel 里「切对话恢复上次 tab」的 effect 会在对话切换时把 tab
 * 写回该对话的记录，请求若先被消费就会被覆盖回详情——所以只有当前对话已经是
 * 目标对话时才消费。
 */
import type { PanelTab } from './panel-tab-persist';

/** 详情 tab 的下钻目标（与 RightPanel 的 PanelDetail 子集一致）。 */
export type PanelTabRequestDetail =
  'memory' | 'skills' | 'wiki' | 'access' | 'schedules' | 'triggers' | 'watches';

/** 请求值里可以直接落到详情 tab 子页的那些（其余 non-tab 值由前面分支处理）。 */
const DETAIL_REQUEST_KINDS: readonly string[] = [
  'memory',
  'skills',
  'wiki',
  'access',
  'schedules',
  'triggers',
  'watches',
] satisfies readonly PanelTabRequestDetail[];

export type PanelTabRequestOutcome =
  /** 目标对话还没切过来：先不消费（保留 store 里的请求）。 */
  | { kind: 'wait' }
  /** 消费请求：切到 tab 并（可选）下钻详情。 */
  | {
      kind: 'apply';
      tab: PanelTab;
      /** undefined = 不动当前下钻（保持现状）；null = 回到菜单首页。 */
      detail: PanelTabRequestDetail | null | undefined;
    };

export interface PanelTabRequestInput {
  /** `shell.rightPanelTabRequest`；null = 没有请求。 */
  requested: string | null;
  /** 请求指定的目标对话；null = 立即应用（当前对话）。 */
  targetConversationId: string | null;
  /** RightPanel 当前承载的对话 id。 */
  conversationId: string | null;
  /** 当前对话类型（目前所有 tab 对所有对话类型都可用，字段保留供后续收口）。 */
  conversationType: string | null;
}

/** 解析请求；返回 null 表示当前没有待消费的请求。 */
export function resolvePanelTabRequest(input: PanelTabRequestInput): PanelTabRequestOutcome | null {
  const { requested, targetConversationId, conversationId } = input;
  if (requested === null) return null;
  if (targetConversationId !== null && targetConversationId !== conversationId) {
    return { kind: 'wait' };
  }
  if (requested === 'tasks') return { kind: 'apply', tab: 'tasks', detail: null };
  // 产物 tab 首屏是分类列表（无下钻），不归位到配置首页。
  if (requested === 'artifacts') return { kind: 'apply', tab: 'artifacts', detail: null };
  const detail: PanelTabRequestDetail | null = DETAIL_REQUEST_KINDS.includes(requested)
    ? (requested as PanelTabRequestDetail)
    : null;
  return { kind: 'apply', tab: 'detail', detail };
}
