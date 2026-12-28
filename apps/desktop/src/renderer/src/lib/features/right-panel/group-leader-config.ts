import type { SidebarBotGroup, SidebarLayout } from '@kepcup/shared';

/**
 * 右栏「安全与授权 → 设为分组负责人」行的纯判定（无 Svelte / DOM，便于单测）：
 * 负责人挂在 Bot 与用户单聊所在的左栏命名分组上（`sidebar.botGroup`）。
 * - 「未指定」分组、团队会话、管家、已删除 / 非 active、访谈未完成、分组未加载完
 *   或读取失败时开关禁用并给出原因；
 * - 可开启时：已是负责人 → onHint；同组已有其他负责人 → 提示将替换它；否则 offHint。
 */
export interface GroupLeaderRowInput {
  /** 当前对话在团队来源上（仅桌面单用户支持设置负责人）。 */
  teamConversation: boolean;
  /** Bot 是管家（不能当负责人）。 */
  isButler: boolean;
  /** Bot 是否为 active。 */
  botActive: boolean;
  /** Bot 是否在初始化访谈中。 */
  interviewing: boolean;
  /** 是否已读到左栏分组归属（读取中不误报「未指定」）。 */
  groupLoaded: boolean;
  /** 读取左栏分组归属失败（开关禁用，提示稍后重试）。 */
  groupFailed?: boolean;
  /** 读取失败是因为运行中的 core 缺少该方法（旧构建，需重启应用加载新版本）。 */
  groupStaleCore?: boolean;
  /** Bot 所在左栏命名分组名；null = 「未指定」/ 无命名分组。 */
  groupName: string | null;
  /** 该 Bot 是否已是所在分组负责人。 */
  groupLeader: boolean;
  /** 同一分组里另一个负责人的名字；null = 无。 */
  otherGroupLeaderName: string | null;
}

/**
 * 渲染端 `core.call` 在核心（或远端服务端）没有该 RPC 方法时收到的错误形状：
 * birpc 4 在远端找不到 handler 时抛 `Error('[birpc] function "<method>" not found')`，
 * `createRpcClient` 再把它包成 `AppError('INTERNAL', <message>)`（或结构化克隆后只剩
 * `{ message }` 的对象）。只匹配方法名恰为 `sidebar.botGroup` 的精确文案（允许单 /
 * 双引号与前置前缀，如 `INTERNAL: [birpc] ...`），不把别的未知方法误判成「旧 core 缺
 * sidebar.botGroup」。
 *
 * 已知限制：Web / 远程的 JSON 链路不携带 `Error.message`（只剩通用错误信封），
 * 拿不到这段文案；那条链路上服务端缺该 RPC 只会按通用「读取失败，可重试」提示，
 * 不会提示「重启应用」。要覆盖需要跨传输传可机读错误码，且旧服务端无法修改。
 */
const BOT_GROUP_METHOD_NOT_FOUND = /\[birpc\] function ["']sidebar\.botGroup["'] not found/;

export function isUnknownRpcMethodError(error: unknown): boolean {
  const message =
    typeof error === 'string'
      ? error
      : error !== null &&
          typeof error === 'object' &&
          typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message
        : null;
  if (message === null) return false;
  return BOT_GROUP_METHOD_NOT_FOUND.test(message);
}

/**
 * 切换分组负责人失败后是否需要手动重拉 `sidebar.botGroup`：
 * store 的 `setBotLeader` 失败时会先 `reload()` 替换左栏 layout（新对象）触发 effect
 * 自动重拉；只有 layout 引用未变（reload 失败或被并发写入挡下）才显式重试，避免
 * 同一失败路径发两次 RPC。
 */
export function shouldRefetchBotGroupAfterFailure(
  layoutBefore: unknown,
  layoutAfter: unknown,
): boolean {
  return layoutBefore === layoutAfter;
}

/**
 * 负责人切换失败后是否在右栏显式重试 `sidebar.botGroup`：当前仍停在发起请求的 Bot，
 * 且 store 的 reload 没有替换 layout（未被 effect 自动重拉）。
 */
export function shouldRetryBotGroupAfterFailure(input: {
  currentBotId: string;
  activeBotId: string | null | undefined;
  layoutBefore: unknown;
  layoutAfter: unknown;
}): boolean {
  return (
    input.activeBotId === input.currentBotId &&
    shouldRefetchBotGroupAfterFailure(input.layoutBefore, input.layoutAfter)
  );
}

/**
 * 右栏「所在分组读取失败」后是否渲染重试按钮：
 * 确实读取失败、不是旧 core 缺 RPC（旧 core 重试也没用，应提示重启应用）且有重试回调。
 */
export function shouldShowGroupLeaderRetry(input: {
  groupFailed: boolean;
  groupStaleCore: boolean;
  hasRetryHandler: boolean;
}): boolean {
  return input.groupFailed && !input.groupStaleCore && input.hasRetryHandler;
}

export type GroupLeaderHintKey =
  | 'rightPanel.groupLeader.teamDisabled'
  | 'rightPanel.groupLeader.butlerDisabled'
  | 'rightPanel.groupLeader.inactiveDisabled'
  | 'rightPanel.groupLeader.interviewingDisabled'
  | 'rightPanel.groupLeader.loading'
  | 'rightPanel.groupLeader.loadFailed'
  | 'rightPanel.groupLeader.loadFailedRestart'
  | 'rightPanel.groupLeader.noGroup'
  | 'rightPanel.groupLeader.onHint'
  | 'rightPanel.groupLeader.replaceHint'
  | 'rightPanel.groupLeader.offHint';

export interface GroupLeaderRowState {
  disabled: boolean;
  hintKey: GroupLeaderHintKey;
  hintParams: Record<string, string>;
}

export function groupLeaderRowState(input: GroupLeaderRowInput): GroupLeaderRowState {
  if (input.teamConversation) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.teamDisabled', hintParams: {} };
  }
  if (input.isButler) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.butlerDisabled', hintParams: {} };
  }
  if (!input.botActive) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.inactiveDisabled', hintParams: {} };
  }
  if (input.interviewing) {
    return {
      disabled: true,
      hintKey: 'rightPanel.groupLeader.interviewingDisabled',
      hintParams: {},
    };
  }
  if (input.groupFailed === true) {
    return {
      disabled: true,
      hintKey:
        input.groupStaleCore === true
          ? 'rightPanel.groupLeader.loadFailedRestart'
          : 'rightPanel.groupLeader.loadFailed',
      hintParams: {},
    };
  }
  if (!input.groupLoaded) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.loading', hintParams: {} };
  }
  if (input.groupName === null) {
    return { disabled: true, hintKey: 'rightPanel.groupLeader.noGroup', hintParams: {} };
  }
  const group = input.groupName;
  if (input.groupLeader) {
    return { disabled: false, hintKey: 'rightPanel.groupLeader.onHint', hintParams: { group } };
  }
  if (input.otherGroupLeaderName !== null && input.otherGroupLeaderName.length > 0) {
    return {
      disabled: false,
      hintKey: 'rightPanel.groupLeader.replaceHint',
      hintParams: { group, name: input.otherGroupLeaderName },
    };
  }
  return { disabled: false, hintKey: 'rightPanel.groupLeader.offHint', hintParams: { group } };
}

/** 「所在分组」文案的数据来源：读取中 / 失败一律显示省略号，不误报「未指定」。 */
export type GroupLeaderGroupLabel =
  | { kind: 'loading' }
  | { kind: 'failed' }
  | { kind: 'unassigned' }
  | { kind: 'named'; name: string };

export function groupLeaderGroupLabel(input: {
  groupName: string | null;
  groupLoaded: boolean;
  groupFailed: boolean;
}): GroupLeaderGroupLabel {
  if (input.groupFailed) return { kind: 'failed' };
  if (!input.groupLoaded) return { kind: 'loading' };
  if (input.groupName === null || input.groupName.length === 0) return { kind: 'unassigned' };
  return { kind: 'named', name: input.groupName };
}

/**
 * 开关成功后用 `sidebar.setBotLeader` 返回的新 layout 直接回填右栏的 `botGroup`，
 * 不等 `sidebar.changed` 触发重拉（避免开关闪回旧值 / 重复点击窗口）。
 * - 开启：按 `layout.leaders` 找出该 Bot 负责的命名分组（分组名取最新值）；
 * - 关闭：保留当前分组，仅清掉负责人。
 */
export function botGroupAfterLeaderToggle(
  current: SidebarBotGroup | null,
  botId: string,
  enabled: boolean,
  layout: Pick<SidebarLayout, 'sections' | 'leaders'> | null | undefined,
): SidebarBotGroup | null {
  if (current === null) return null;
  if (!enabled) return { ...current, leaderBotId: null };
  const sections = Array.isArray(layout?.sections) ? layout.sections : [];
  const leaders =
    layout?.leaders !== null && typeof layout?.leaders === 'object' ? layout.leaders : {};
  const section = sections.find((entry) => leaders[entry.id] === botId);
  if (section === undefined) return { ...current, leaderBotId: botId };
  return { sectionId: section.id, sectionName: section.name, leaderBotId: botId };
}

/** 设置 / 取消分组负责人成功后的 toast 文案（含替换原负责人提示）。 */
export interface GroupLeaderToggleToast {
  key:
    | 'rightPanel.groupLeader.toastReplaced'
    | 'rightPanel.groupLeader.toastOn'
    | 'rightPanel.groupLeader.toastOff';
  params: Record<string, string>;
}

export function groupLeaderToggleToast(input: {
  enabled: boolean;
  botName: string;
  replacedBotId?: string;
  lookupBotName: (botId: string) => string | undefined;
}): GroupLeaderToggleToast {
  if (input.enabled && input.replacedBotId !== undefined) {
    return {
      key: 'rightPanel.groupLeader.toastReplaced',
      params: {
        name: input.botName,
        replaced: input.lookupBotName(input.replacedBotId) ?? input.replacedBotId,
      },
    };
  }
  return {
    key: input.enabled ? 'rightPanel.groupLeader.toastOn' : 'rightPanel.groupLeader.toastOff',
    params: { name: input.botName },
  };
}
