import {
  teamMemberAnnotationSchema,
  teamMemberProfileSchema,
  type TeamMemberAnnotation,
  type TeamMemberProfile,
} from '@kepcup/shared';
import { createBrowserIdbFactory, type IdbFactoryLike, type IdbStoreHandle } from './team-cache-idb';

/**
 * 成员资料 / 私有备注的本地显示缓存（2026-11 dm 右栏）：服务端是唯一真实源，
 * 这里只做「打开界面先有内容」的镜像——每次连接 / 打开 dm 都会用
 * `team.members.profile` / `team.members.annotations` 的结果覆盖。
 *
 * 分区键 = 来源 + 当前登录成员（`kepcup-member-profiles:<source>:<viewerId>`）：
 * 同一浏览器切账号不会串读上一个人的私有备注。浏览器 / 桌面渲染层都走
 * IndexedDB（与 web 团队缓存同口径，不加密——它不是安全边界，登出后仍按
 * viewer 分区隔离；桌面端另有加密的会话缓存，二者互不影响）。
 *
 * 库名登记在 localStorage（`kepcup.memberProfileCache.dbs`），移除团队服务器 /
 * 清除缓存时可以删掉该来源的全部分区库；备注按成员一条键存，避免整表
 * read-modify-write 的并发覆盖。
 */

const DB_NAME_PREFIX = 'kepcup-member-profiles:';
const DB_REGISTRY_KEY = 'kepcup.memberProfileCache.dbs';
const ANNOTATION_PREFIX = 'annotation:';
const PROFILE_PREFIX = 'profile:';

let factory: IdbFactoryLike | null | undefined;
const handles = new Map<string, Promise<IdbStoreHandle>>();

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function readRegistry(): string[] {
  const store = storage();
  if (store === null) return [];
  try {
    const raw = store.getItem(DB_REGISTRY_KEY);
    const parsed: unknown = raw === null ? [] : JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
}

function writeRegistry(names: readonly string[]): void {
  const store = storage();
  if (store === null) return;
  try {
    if (names.length === 0) store.removeItem(DB_REGISTRY_KEY);
    else store.setItem(DB_REGISTRY_KEY, JSON.stringify([...names]));
  } catch {
    // 配额 / 隐私模式：登记失败只影响「移除服务器」时的清理覆盖。
  }
}

function rememberDbName(name: string): void {
  const names = readRegistry();
  if (!names.includes(name)) writeRegistry([...names, name]);
}

function forgetDbName(name: string): void {
  const names = readRegistry();
  if (names.includes(name)) writeRegistry(names.filter((entry) => entry !== name));
}

function browserFactory(): IdbFactoryLike | null {
  if (factory !== undefined) return factory;
  const indexed = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  factory = indexed === undefined ? null : createBrowserIdbFactory(indexed);
  return factory;
}

function dbNameOf(source: string, viewerId: string): string {
  return `${DB_NAME_PREFIX}${source}:${viewerId}`;
}

function handleFor(source: string, viewerId: string): Promise<IdbStoreHandle> | null {
  const dbFactory = browserFactory();
  if (dbFactory === null) return null;
  const name = dbNameOf(source, viewerId);
  let handle = handles.get(name);
  if (handle === undefined) {
    handle = dbFactory.open(name).then((opened) => {
      rememberDbName(name);
      return opened;
    });
    handles.set(name, handle);
  }
  return handle;
}

export interface CachedMemberProfile {
  profile: TeamMemberProfile;
  cachedAt: number;
}

/** 读单个成员资料快照；缓存不可用 / 未命中 / 损坏都返回 null。 */
export async function readCachedMemberProfile(
  source: string,
  viewerId: string,
  memberId: string,
): Promise<CachedMemberProfile | null> {
  try {
    const handle = await handleFor(source, viewerId);
    if (handle === null) return null;
    const record = (await handle.get(`${PROFILE_PREFIX}${memberId}`)) as
      | { v?: CachedMemberProfile }
      | undefined;
    // 旧版本 / 损坏缓存不进入 UI：按当前契约解析失败就当未命中。
    const parsed = teamMemberProfileSchema.safeParse(record?.v?.profile);
    return parsed.success ? { profile: parsed.data, cachedAt: record?.v?.cachedAt ?? 0 } : null;
  } catch {
    return null;
  }
}

/** 写单个成员资料快照（服务端结果覆盖旧缓存）。 */
export async function writeCachedMemberProfile(
  source: string,
  viewerId: string,
  memberId: string,
  profile: TeamMemberProfile,
): Promise<void> {
  try {
    const handle = await handleFor(source, viewerId);
    if (handle === null) return;
    await handle.put({
      k: `${PROFILE_PREFIX}${memberId}`,
      v: { profile, cachedAt: Date.now() } satisfies CachedMemberProfile,
    });
  } catch {
    // 缓存写失败不影响线上数据（下次打开仍以服务端为准）。
  }
}

/** 读调用者的全部备注（左栏启动预填；键 = memberId）。 */
export async function readCachedAnnotations(
  source: string,
  viewerId: string,
): Promise<Record<string, TeamMemberAnnotation>> {
  try {
    const handle = await handleFor(source, viewerId);
    if (handle === null) return {};
    const records = (await handle.getAll()) as Array<{
      k?: unknown;
      v?: unknown;
    }>;
    const annotations: Record<string, TeamMemberAnnotation> = {};
    for (const record of records) {
      if (typeof record.k !== 'string' || !record.k.startsWith(ANNOTATION_PREFIX)) continue;
      const memberId = record.k.slice(ANNOTATION_PREFIX.length);
      const parsed = teamMemberAnnotationSchema.safeParse(record.v);
      if (parsed.success) annotations[memberId] = parsed.data;
    }
    return annotations;
  } catch {
    return {};
  }
}

/** 用服务端返回的完整备注集覆盖本地（服务端为真实源，清除已删项）。 */
export async function replaceCachedAnnotations(
  source: string,
  viewerId: string,
  annotations: Record<string, TeamMemberAnnotation>,
): Promise<void> {
  try {
    const handle = await handleFor(source, viewerId);
    if (handle === null) return;
    const records = (await handle.getAll()) as Array<{ k?: unknown }>;
    for (const record of records) {
      if (typeof record.k === 'string' && record.k.startsWith(ANNOTATION_PREFIX)) {
        await handle.delete(record.k);
      }
    }
    for (const [memberId, annotation] of Object.entries(annotations)) {
      await handle.put({ k: `${ANNOTATION_PREFIX}${memberId}`, v: annotation });
    }
  } catch {
    // 同上：缓存尽力而为。
  }
}

/** 单个备注写入后的增量缓存（每成员一条键，不受其它成员并发写影响）。 */
export async function writeCachedAnnotation(
  source: string,
  viewerId: string,
  memberId: string,
  annotation: TeamMemberAnnotation,
): Promise<void> {
  try {
    const handle = await handleFor(source, viewerId);
    if (handle === null) return;
    await handle.put({ k: `${ANNOTATION_PREFIX}${memberId}`, v: annotation });
  } catch {
    // 缓存尽力而为。
  }
}

/** 清除当前 viewer 的本地资料缓存（团队设置「清除本地缓存」）。 */
export async function clearCachedMemberProfiles(
  source: string,
  viewerId: string,
): Promise<void> {
  try {
    const handle = await handleFor(source, viewerId);
    if (handle === null) return;
    await handle.clear();
  } catch {
    // 缓存清理失败不影响登出。
  }
}

/** 移除团队服务器：删掉该来源下所有 viewer 的本地资料库。 */
export async function clearCachedServerProfiles(source: string): Promise<void> {
  const dbFactory = browserFactory();
  if (dbFactory === null) return;
  const prefix = `${DB_NAME_PREFIX}${source}:`;
  const doomed = readRegistry().filter((name) => name.startsWith(prefix));
  for (const name of doomed) {
    try {
      const handle = handles.get(name);
      if (handle !== undefined) {
        await (await handle).clear();
        handles.delete(name);
      }
      await dbFactory.remove(name);
      forgetDbName(name);
    } catch {
      // 单个分区删除失败不阻断其它分区。
    }
  }
}
