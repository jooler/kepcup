/**
 * 项目权限级别的前端可操作性判断（权限盾牌）。
 *
 * 服务端 `permissions.mode.set` 的裁决仍是最终边界；这里只决定盾牌是打开
 * 级别菜单，还是提示「请联系项目负责人」。认定顺序与团队服务器一致：
 *
 * 1. 已有真人负责人：只有该成员可操作；
 * 2. 没有真人负责人且项目内只有一个真人：该真人继承负责人权限；
 * 3. 没有真人负责人且有多个真人：负责人 Bot 的所有者继承负责人权限。
 *
 * 未知数据（名册 / Bot 列表未加载）按可操作处理（fail-open）：真正的拒绝在
 * 服务端；UI 不因加载竞速把负责人挡在门外。`selfMemberId` 未知同样不拦。
 */
export interface ProjectLeadAuthorityInput {
  /** 当前登录成员；null = 未知（团队身份还没结算）。 */
  selfMemberId: string | null;
  /** `team.projects.roster.leadMemberId`；undefined = 名册未加载。 */
  leadMemberId?: string | null;
  /** 真人名册 id；undefined = 名册未加载。 */
  humanMemberIds?: readonly string[];
  /** 负责人 Bot 的 owner；undefined = Bot 列表未加载，null = 无 owner。 */
  leadBotOwnerMemberId?: string | null;
}

/** 当前成员是否可以操作项目权限级别。 */
export function canManageProjectPermissions(input: ProjectLeadAuthorityInput): boolean {
  const { selfMemberId, leadMemberId, humanMemberIds, leadBotOwnerMemberId } = input;
  // 身份 / 名册未结算：不拦（服务端裁决）。
  if (selfMemberId === null) return true;
  if (leadMemberId === undefined || humanMemberIds === undefined) return true;
  if (leadMemberId !== null) return leadMemberId === selfMemberId;
  // 没有真人负责人：唯一真人继承（优先于 Bot 所有者规则）。
  if (humanMemberIds.length === 1) return humanMemberIds[0] === selfMemberId;
  // 多个真人且无真人负责人：负责人 Bot 的所有者继承。
  if (leadBotOwnerMemberId === undefined) return true;
  return leadBotOwnerMemberId !== null && leadBotOwnerMemberId === selfMemberId;
}

/**
 * Resolve the owner of the project's lead bot from the member-plane slice.
 * Three-state on purpose: a slice that never loaded (or is loading) is
 * UNKNOWN (undefined) and keeps the menu usable (fail-open); once loaded, a
 * missing bot / no owner is a definite null (fail-closed).
 */
export function resolveLeadBotOwner(
  leadBotId: string | null,
  slice: {
    loaded: boolean;
    bots: ReadonlyArray<{ id: string; ownerMemberId?: string }>;
  },
): string | null | undefined {
  if (leadBotId === null) return null;
  if (!slice.loaded) return undefined;
  return slice.bots.find((bot) => bot.id === leadBotId)?.ownerMemberId ?? null;
}
