import type { AppConnection } from '@kepcup/shared';
import { manageTarget } from '../apps/app-catalog';

/**
 * 扩展中心「已安装」页 → 插件卡「管理」之后的视图层与自动退出判断（纯函数，组件与单测共用）。
 *
 * 这条路上有两层视图：插件网格 → 插件的账号管理流（0 账号 = 首连面板 / 1 个 = 账号详情 /
 * 多个 = 账号列表）。两层都由「连接列表」派生，而**连接列表在授权流程期间是空的**：core 先把
 * 令牌落在临时行（`status: 'connecting'`），`apps.connections.list` 明确不返回这类行
 * （`isUnsettledScratch`）。于是流程里会短暂出现「这个应用一条连接都没有」：
 *
 * - 若按「连接被删了」处理 → 管理态被清空，面板（连同「在浏览器中继续」/「确认并完成连接」）
 *   整个卸载，用户被弹回插件网格；
 * - 若按「0 账号」处理 → 本该换成账号详情（授权回来、账号落库时）。
 *
 * `connecting`（该连接器有进行中的流程，见 `appsStore.connectInProgress`）把这两种误判都
 * 排除掉：流程期间视图钉在首连面板上，流程结束后再按真实账号数收口。
 */

/** 已安装页当前该渲染哪一层。 */
export type InstalledManageView =
  | { kind: 'grid' }
  | { kind: 'detail'; connectionId: string }
  | { kind: 'accounts'; connectorId: string }
  | { kind: 'connect'; connectorId: string };

export interface InstalledManageViewInput {
  /** 插件卡「管理」进入的连接器（目录 slug）；null = 插件网格。 */
  managingConnectorId: string | null;
  /** 账号管理流里点开的账号；null = 未点开。 */
  detailConnectionId: string | null;
  /** 可见的连接行（不含首连的临时行）。 */
  connections: readonly Pick<AppConnection, 'id' | 'connectorId'>[];
  /** 该连接器有进行中的连接流程（连接行还没成为账号，界面上看不到）。 */
  connecting: boolean;
}

/**
 * 视图选择：详情 > 网格 > 流程进行中（钉在首连面板）> 按账号数（1 个直进详情 / 多个列账号 /
 * 0 个首连面板）。深链 / 手动切筛选回到网格由调用方的复位 effect 负责，不在这里。
 */
export function installedManageView(input: InstalledManageViewInput): InstalledManageView {
  const { managingConnectorId, detailConnectionId, connections, connecting } = input;
  if (detailConnectionId !== null) return { kind: 'detail', connectionId: detailConnectionId };
  if (managingConnectorId === null) return { kind: 'grid' };
  // 流程进行中：连接行还没落成账号（首连），或刚落库但用户还没走完复核——两种情况都该
  // 停在首连面板上看进度 / 点「确认并完成连接」，不能换成详情或空列表。
  if (connecting) return { kind: 'connect', connectorId: managingConnectorId };
  const target = manageTarget(connections, managingConnectorId);
  if (target.kind === 'detail') return target;
  if (target.kind === 'list') return { kind: 'accounts', connectorId: managingConnectorId };
  return { kind: 'connect', connectorId: managingConnectorId };
}

export interface ManageExitInput {
  /** 可见的连接行（不含首连的临时行）。 */
  connections: readonly Pick<AppConnection, 'id' | 'connectorId'>[];
  managingConnectorId: string | null;
  detailConnectionId: string | null;
  /** 该连接器有进行中的连接流程。 */
  connecting: boolean;
}

export interface ManageExitDecision {
  /** 账号行没了（断开 / 取消的首次连接 / 合并到别的行）：退出详情。 */
  dropDetail: boolean;
  /** 这个连接器的连接全没了：退出管理流。 */
  dropManage: boolean;
}

/**
 * 「已安装」页插件卡管理流的收尾判断：连接在流外被删（断开、失败的首次连接、插件被卸载）后，
 * 别停在失效的详情 / 空列表上。`keepFirstConnectPanel`（已安装页用）= 应用里还有别的连接时
 * 才清管理态——0 账号本身就是首连面板的合法状态，清掉就再也进不去。
 */
function manageExit(input: ManageExitInput, keepFirstConnectPanel: boolean): ManageExitDecision {
  const ids = new Set(input.connections.map((connection) => connection.id));
  const dropDetail = input.detailConnectionId !== null && !ids.has(input.detailConnectionId);
  const connectorId = input.managingConnectorId;
  if (connectorId === null) return { dropDetail, dropManage: false };
  // 流程进行中：临时行对界面不可见 = 连接数恒为 0，这不是「被删了」。
  if (input.connecting) return { dropDetail, dropManage: false };
  if (!input.connections.some((connection) => connection.connectorId === connectorId)) {
    return {
      dropDetail,
      dropManage: !keepFirstConnectPanel || input.connections.length > 0,
    };
  }
  return { dropDetail, dropManage: false };
}

/** 「已安装」页插件卡管理流：0 账号在应用里还有别的连接时也不清（首连面板可达）。 */
export function installedManageExit(input: ManageExitInput): ManageExitDecision {
  return manageExit(input, true);
}

/** 「连接」分组（多连接插件 / 本机自建）：管理流只从已有账号进入，账号全没了就退出。 */
export function connectionsManageExit(input: ManageExitInput): ManageExitDecision {
  return manageExit(input, false);
}
