/**
 * dm 对端显示名的统一解析（2026-11 左栏首帧不闪 id）。
 *
 * 优先级：私有别名 → 当前名册的 displayName → 本机同步名字缓存 → 主体 id。
 *
 * 关键语义：`pending`。名册（team.members.list）还没到、也没有别名 / 缓存时，
 * `title` 只是主体 id 的占位，UI（左栏条目、dm 会话头）必须渲染骨架或留空，
 * **不能把 id 当名字上屏**——等名册到达后一次性显示真名，避免「先 id 后名字」
 * 的闪烁。名册已加载而成员确实没有 displayName（空串）时 pending=false，
 * 才回退主体 id（“用户真的没有用户名”）。
 */
export interface DmPeerNameInput {
  /** 当前用户对成员设置的私有别名（已去空白）；未设置 = null。 */
  alias: string | null;
  /** 当前名册里的 displayName；成员不在名册 / 名册未到 = null。 */
  rosterName: string | null | undefined;
  /** 同步名字缓存（member-name-cache）里的显示名。 */
  cachedName: string | null;
  /** 对端主体 id（最终回退）。 */
  memberId: string;
  /**
   * 该来源的成员名册是否已结算：成功加载（含空名册），或请求失败（无法再等，
   * 回退 id 是旧行为，好过无限骨架）。false = 名册还在路上，且没有别名 / 缓存。
   */
  rosterResolved: boolean;
}

export interface DmPeerName {
  title: string;
  /**
   * true = 名字尚未就绪，title 是主体 id 占位（不要上屏）。
   * false = title 是可信的显示名，或名册已确认成员没有名字后的 id 回退。
   */
  pending: boolean;
}

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed.length === 0 ? null : trimmed;
}

export function resolveDmPeerName(input: DmPeerNameInput): DmPeerName {
  const alias = nonEmpty(input.alias);
  if (alias !== null) return { title: alias, pending: false };
  const rosterName = nonEmpty(input.rosterName);
  if (rosterName !== null) return { title: rosterName, pending: false };
  const cachedName = nonEmpty(input.cachedName);
  if (cachedName !== null) return { title: cachedName, pending: false };
  return { title: input.memberId, pending: !input.rosterResolved };
}
