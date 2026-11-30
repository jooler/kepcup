import type { TeamMember } from '@kepcup/shared';
import type { SourceId } from '$lib/rpc/connections.svelte';

/**
 * 成员显示名的同步缓存（2026-11 左栏首帧不闪 id）：dm 条目的第一帧就要名字，
 * 而 `team.members.list` 是网络往返、既有 IndexedDB 资料缓存也只能异步读——
 * 只有同步存储能在首帧命中，所以这里用 localStorage（单键整表，随名册刷新覆盖）。
 *
 * 只缓存 `id → displayName`（非空、截断）与 web 端点上次登录的成员 id（用于首帧
 * 区分 dm 的自我会话 / 对端），不缓存头像 / 备注：显示名是团队内公开信息，与按
 * viewer 分区的私有备注（member-profile-cache）不同，因此按来源（`local` /
 * `team:<hash>`）隔离即可；同一服务器换账号时名册也相同。每次
 * `team.members.list` 成功都以服务端结果整表覆盖，服务端删除 / 改名的成员随之
 * 收敛；localStorage 不可用（node 单测 / 隐私模式）时退化为进程内缓存。
 *
 * 读取通过 `cachedMemberNameOf`；「名册还没到，也没有缓存」由调用方结合
 * `membersResolved` 判定为 pending（见 member-name.ts），不要把主体 id 当名字上屏。
 */

const STORAGE_PREFIX = 'kepcup.teamMemberNames.v1.';
const LOCAL_VIEWER_KEY = 'kepcup.teamMemberViewer.v1.local';
const MAX_NAME_LENGTH = 120;
const namesBySource = new Map<string, Record<string, string>>();
/** web 团队端点上次成功 bootstrap 的成员 id；undefined = 还没从存储里读过。 */
let localViewerIdSnapshot: string | null | undefined;
let storageEventsWired = false;

/** 其它标签页 / 窗口写入时丢弃进程内快照，下一次读取拿到最新持久表。 */
function wireStorageEvents(): void {
  if (
    storageEventsWired ||
    typeof window === 'undefined' ||
    typeof window.addEventListener !== 'function'
  ) {
    return;
  }
  storageEventsWired = true;
  window.addEventListener('storage', (event) => {
    // key === null = 另一个标签页调用了 localStorage.clear()。
    if (
      event.key === null ||
      event.key.startsWith(STORAGE_PREFIX) ||
      event.key === LOCAL_VIEWER_KEY
    ) {
      namesBySource.clear();
      localViewerIdSnapshot = undefined;
    }
  });
}

type NameMember = Pick<TeamMember, 'id' | 'displayName'>;

function storageKeyOf(source: SourceId): string {
  return `${STORAGE_PREFIX}${source}`;
}

function storage(): Storage | null {
  // 任何公开读写路径都会经过这里：顺手装一次跨标签页失效监听（幂等）。
  wireStorageEvents();
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function sanitizeName(name: string): string | null {
  const trimmed = name.trim();
  return trimmed.length === 0 ? null : trimmed.slice(0, MAX_NAME_LENGTH);
}

function namesOf(source: SourceId): Record<string, string> {
  const key = storageKeyOf(source);
  const cached = namesBySource.get(key);
  if (cached !== undefined) return cached;
  let names: Record<string, string> = {};
  const store = storage();
  if (store !== null) {
    try {
      const raw = store.getItem(key);
      if (raw !== null) {
        const parsed = JSON.parse(raw) as { v?: unknown; names?: unknown };
        if (parsed.v === 1 && parsed.names !== null && typeof parsed.names === 'object') {
          for (const [id, name] of Object.entries(parsed.names as Record<string, unknown>)) {
            if (typeof name !== 'string') continue;
            const sanitized = sanitizeName(name);
            if (sanitized !== null) names[id] = sanitized;
          }
        }
      }
    } catch {
      // 损坏 / 配额异常：当作没有缓存（下次名册成功会重写）。
      names = {};
    }
  }
  namesBySource.set(key, names);
  return names;
}

function persist(source: SourceId, names: Record<string, string>): void {
  const key = storageKeyOf(source);
  namesBySource.set(key, names);
  const store = storage();
  if (store === null) return;
  try {
    store.setItem(key, JSON.stringify({ v: 1, names }));
  } catch {
    // 配额满 / 隐私模式：本进程内仍然可用，下次启动退化为网络名册。
  }
}

/** 同步查一个成员的显示名；没有缓存返回 null。 */
export function cachedMemberNameOf(source: SourceId, memberId: string): string | null {
  return namesOf(source)[memberId] ?? null;
}

/**
 * 上次成功 bootstrap 的 web 端点成员 id（同步）。首帧 `peerPrincipalIds` 里
 * 只有主体 id 时，用它区分「自己」与「对端」——没有它就只能等 bootstrap，
 * 否则可能把对端的名字解析成自己的（反之亦然）。
 */
export function cachedLocalViewerId(): string | null {
  if (localViewerIdSnapshot !== undefined) return localViewerIdSnapshot;
  let raw: string | null = null;
  const store = storage();
  if (store !== null) {
    try {
      raw = store.getItem(LOCAL_VIEWER_KEY);
    } catch {
      raw = null;
    }
  }
  localViewerIdSnapshot = raw !== null && raw.length > 0 ? raw : null;
  return localViewerIdSnapshot;
}

/** bootstrap 成功后记下 web 端点的成员 id（下次启动首帧用于识别自己）。 */
export function rememberLocalViewerId(memberId: string | null): void {
  localViewerIdSnapshot = memberId;
  const store = storage();
  if (store === null) return;
  try {
    if (memberId === null) store.removeItem(LOCAL_VIEWER_KEY);
    else store.setItem(LOCAL_VIEWER_KEY, memberId);
  } catch {
    // 同上：尽力而为。
  }
}

/** 用服务端名册整表覆盖（成员移除 / 改名的收敛点）。 */
export function rememberMemberNames(source: SourceId, members: readonly NameMember[]): void {
  const names: Record<string, string> = {};
  for (const member of members) {
    const name = sanitizeName(member.displayName);
    if (name !== null) names[member.id] = name;
  }
  persist(source, names);
}

/** 合并少量成员（bootstrap 只带自己的卡时先记下自己，名册失败也不致于闪 id）。 */
export function mergeMemberNames(source: SourceId, members: readonly NameMember[]): void {
  const names = { ...namesOf(source) };
  let changed = false;
  for (const member of members) {
    const name = sanitizeName(member.displayName);
    if (name === null) continue;
    if (names[member.id] === name) continue;
    names[member.id] = name;
    changed = true;
  }
  if (changed) persist(source, names);
}

/** 服务器移除 / 登出：删除该来源的持久缓存。 */
export function forgetMemberNames(source: SourceId): void {
  namesBySource.delete(storageKeyOf(source));
  const store = storage();
  if (store === null) return;
  try {
    store.removeItem(storageKeyOf(source));
  } catch {
    // 同上：尽力而为。
  }
}

/** 只丢进程内快照（登出复位；持久缓存下次读取时再懒加载）。 */
export function clearMemberNameMemory(source: SourceId): void {
  namesBySource.delete(storageKeyOf(source));
}
