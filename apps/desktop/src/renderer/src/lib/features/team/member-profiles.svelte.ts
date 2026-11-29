import type {
  TeamMemberAnnotation,
  TeamMemberAnnotationPatch,
  TeamMemberProfile,
} from '@kepcup/shared';
import { connections, type SourceId } from '$lib/rpc/connections.svelte';
import { cachedLocalViewerId, mergeMemberNames } from './member-name-cache';
import {
  readCachedAnnotations,
  readCachedMemberProfile,
  replaceCachedAnnotations,
  writeCachedAnnotation,
  writeCachedMemberProfile,
} from './member-profile-cache';

/**
 * 成员资料 / 私有备注（2026-11 真人 dm 右栏）的渲染层状态：按
 * `(来源, 成员 id)` 存服务端 `team.members.profile` 的视图，右栏、dm 会话
 * 头部、左栏好友行共用。
 *
 * 数据流（服务端是唯一真实源）：
 * - 连接建立 / 打开 dm 时先读 IndexedDB 缓存立即上屏，再拉服务端覆盖；
 * - 每次连接成功拉一次 `team.members.annotations`（调用者全部备注），别名 /
 *   替代头像在左栏无需逐个打开 dm 即可生效，并覆盖本地缓存（服务端删除的
 *   备注随之消失）；
 * - 写入 `team.members.annotate` 成功后原地替换 annotation，并写回缓存。
 *
 * 缓存按来源 + 当前登录成员分区（`member-profile-cache.ts`），切账号不串读。
 */

export interface MemberProfileEntry {
  profile: TeamMemberProfile | null;
  /** 备注可能先于完整 profile 到达（annotations 批量预加载）。 */
  annotation: TeamMemberAnnotation | null;
  loading: boolean;
  /** 最近一次拉取 / 写入失败的 AppError code；成功即清空。 */
  error: string | null;
  /** 最近一次「服务端资料」成功到达的时间；null = 只有缓存 / 还没拉到。 */
  fetchedAt: number | null;
}

/** 完整资料的最长复用时间（打开面板时超过它会先显示缓存再后台刷新）。 */
const PROFILE_TTL_MS = 5 * 60_000;

function errorCodeOf(error: unknown): string {
  return (error as { code?: string } | undefined)?.code ?? 'INTERNAL';
}

class MemberProfilesState {
  entries = $state<Record<string, MemberProfileEntry>>({});
  /** web 团队端点的成员身份（desktop 融合来源从 connections 的连接上取）。 */
  #localViewerId: string | null = null;
  readonly #inflight = new Map<string, Promise<void>>();
  readonly #annotationsInflight = new Map<SourceId, Promise<void>>();
  /** 在途请求的所有权令牌：换账号 / 新请求替换时旧 finally 不能删掉新条目。 */
  readonly #inflightTokens = new Map<string, symbol>();
  readonly #annotationsInflightTokens = new Map<SourceId, symbol>();
  #started = false;
  readonly #wired = new Set<object>();
  readonly #unsubscribers: Array<() => void> = [];
  /** 来源身份代数：切换账号 / 重连换成员后丢弃旧请求的回填（防串号）。 */
  readonly #epochs = new Map<SourceId, number>();
  /** 备注写入代数（按来源）：本地刚写入后，较早发出的批量 / 资料请求不得回填旧备注。 */
  readonly #annotationsRevisions = new Map<SourceId, number>();
  /** 批量请求因本地写入被丢弃后，排一次跟进来收敛其它成员的远端变更。 */
  readonly #annotationsReloadPending = new Set<SourceId>();

  #key(source: SourceId, memberId: string): string {
    return `${source}::${memberId}`;
  }

  #revisionOf(source: SourceId): number {
    return this.#annotationsRevisions.get(source) ?? 0;
  }

  /** 当前来源的登录成员 id（本地 web 端点由 teamContext 在 bootstrap 后登记）。 */
  #viewerIdOf(source: SourceId): string | null {
    // web 端点：当前会话优先；bootstrap 前 / 离线重载时用上次登录的成员 id
    // 读同一 viewer 分区的本地备注缓存（只读缓存，不发 RPC）。
    if (source === 'local') return this.#localViewerId ?? cachedLocalViewerId();
    return connections.get(source).memberId;
  }

  /** teamContext 在 bootstrap 成功后登记 web 端点的成员 id（持久缓存分区用）。 */
  setLocalViewer(memberId: string | null): void {
    if (this.#localViewerId === memberId) return;
    // 账号变化：先递增 local 代数，再丢弃上一位用户的在途请求与内存缓存
    //（持久缓存本身按 viewer 分区；旧响应不能写进新账号的分区）。
    this.#epochs.set('local', (this.#epochs.get('local') ?? 0) + 1);
    this.#annotationsInflight.delete('local');
    this.#annotationsReloadPending.delete('local');
    this.#annotationsRevisions.delete('local');
    for (const key of this.#inflight.keys()) {
      if (key.startsWith('local::')) {
        this.#inflight.delete(key);
        this.#inflightTokens.delete(key);
      }
    }
    this.#localViewerId = memberId;
    const next = { ...this.entries };
    for (const key of Object.keys(next)) {
      if (key.startsWith('local::')) delete next[key];
    }
    this.entries = next;
  }

  entryOf(source: SourceId, memberId: string): MemberProfileEntry | null {
    return this.entries[this.#key(source, memberId)] ?? null;
  }

  profileOf(source: SourceId, memberId: string): TeamMemberProfile | null {
    return this.entryOf(source, memberId)?.profile ?? null;
  }

  annotationOf(source: SourceId, memberId: string): TeamMemberAnnotation | null {
    const entry = this.entryOf(source, memberId);
    return entry?.annotation ?? entry?.profile?.annotation ?? null;
  }

  /** 用户设置的别名（去首尾空白；未设置 = null）。 */
  aliasOf(source: SourceId, memberId: string): string | null {
    const alias = (this.annotationOf(source, memberId)?.alias ?? '').trim();
    return alias.length > 0 ? alias : null;
  }

  /**
   * 左栏 / dm 头像：用户设置的替代头像优先；否则用调用方给的实时成员头像
   * （名册 / 好友切片），最后才回退资料缓存里的成员头像（名册未到时兜底）。
   */
  avatarOf(
    source: SourceId,
    memberId: string,
    liveAvatar: string | null = null,
  ): string | null {
    const annotationAvatar = this.annotationOf(source, memberId)?.avatar ?? null;
    if (annotationAvatar !== null && annotationAvatar.length > 0) return annotationAvatar;
    if (liveAvatar !== null && liveAvatar.length > 0) return liveAvatar;
    return this.profileOf(source, memberId)?.member.avatar ?? null;
  }

  /**
   * 应用启动接线：每个来源连接成功后预拉备注（左栏别名 / 替代头像）；
   * web 团队端点由 teamContext 的 bootstrap 额外触发一次（连接早于登录完成）。
   */
  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#unsubscribers.push(connections.onSourcesChanged(() => this.#wire()));
    this.#wire();
  }

  #wire(): void {
    for (const source of connections.sources()) {
      // `local` 的团队端点由 teamContext 在 bootstrap 成功后登记 viewer 并拉取
      // （个人版 core 没有 team.* 方法，避免启动时打注定失败的帧）。这里只
      // 水合本地缓存：离线重载时左栏仍能先显示上次的别名 / 替代头像。
      if (source === 'local') {
        void this.#hydrateAnnotationsFromCache(source);
        continue;
      }
      const conn = connections.get(source);
      if (this.#wired.has(conn)) continue;
      this.#wired.add(conn);
      this.#unsubscribers.push(
        conn.onConnected(() => {
          // 重连后资料 / 备注可能已在服务端变化：先标记资料快照过期（下一次
          // ensure 会先显示缓存再刷新），再先读缓存、后以服务端结果覆盖。
          this.#markSourceStale(source);
          void this.#hydrateAnnotationsFromCache(source).then(() =>
            this.loadAnnotations(source),
          );
        }),
      );
      // 同一连接换账号（桌面融合来源切换成员）：旧账号的别名 / 替代头像
      // 立即从内存清掉，请求回填按代数丢弃；新账号的连接会重新拉取。
      this.#unsubscribers.push(
        conn.onIdentityChanged(() => {
          this.#epochs.set(source, (this.#epochs.get(source) ?? 0) + 1);
          this.#clearSource(source);
          // 旧账号的在途请求不能再挡住新账号的首拉；回填由 epoch 丢弃。
          this.#annotationsInflight.delete(source);
          this.#annotationsInflightTokens.delete(source);
          for (const key of this.#inflight.keys()) {
            if (key.startsWith(`${source}::`)) {
              this.#inflight.delete(key);
              this.#inflightTokens.delete(key);
            }
          }
          void this.#hydrateAnnotationsFromCache(source).then(() =>
            this.loadAnnotations(source),
          );
        }),
      );
      // 成员的显示名 / 头像变了：已打开的资料面板下一拍重新拉一次（名册事件
      // 只带 memberId，资料里的 username / joinedAt 等需 profile 收敛）。
      this.#unsubscribers.push(
        conn.onTeamEvent('member.updated', (payload) => {
          const memberId = (payload as { memberId?: unknown }).memberId;
          if (typeof memberId !== 'string') return;
          const entry = this.entryOf(source, memberId);
          if (entry?.profile !== null && entry?.profile !== undefined) {
            void this.#loadProfile(source, memberId);
          }
        }),
      );
      if (conn.status === 'connected') {
        void this.#hydrateAnnotationsFromCache(source).then(() => this.loadAnnotations(source));
      } else {
        // 离线 / 重连中：左栏仍先用本地缓存显示别名与替代头像（服务端恢复后
        // onConnected 再以真实数据覆盖）。
        void this.#hydrateAnnotationsFromCache(source);
      }
    }
  }

  async #hydrateAnnotationsFromCache(source: SourceId): Promise<void> {
    const viewerId = this.#viewerIdOf(source);
    if (viewerId === null) return;
    const epoch = this.#epochs.get(source) ?? 0;
    const cached = await readCachedAnnotations(source, viewerId);
    // 读缓存期间换了账号 / 视图来源：旧缓存不能回填到新身份。
    if ((this.#epochs.get(source) ?? 0) !== epoch || this.#viewerIdOf(source) !== viewerId) {
      return;
    }
    if (Object.keys(cached).length === 0) return;
    for (const [memberId, annotation] of Object.entries(cached)) {
      // 内存里已有更新的备注（刚写完 / 别的请求先回）：不要被较旧的缓存覆盖。
      // 同版本缓存可能来自批量列表（photo 为 null），不能把已拉到的照片冲掉。
      const current = this.annotationOf(source, memberId);
      if (current !== null && current.updatedAt > annotation.updatedAt) continue;
      if (
        current !== null &&
        current.updatedAt === annotation.updatedAt &&
        annotation.photo === null &&
        current.photo !== null
      ) {
        continue;
      }
      this.#patchEntry(source, memberId, { annotation });
    }
  }

  /**
   * 拉取调用者的全部备注（`team.members.annotations`）：并发合并；成功后用
   * 服务端集合覆盖内存与缓存（服务端删掉的备注不会残留）。
   */
  loadAnnotations(source: SourceId): Promise<void> {
    const inFlight = this.#annotationsInflight.get(source);
    if (inFlight !== undefined) return inFlight;
    const epoch = this.#epochs.get(source) ?? 0;
    const revision = this.#revisionOf(source);
    const viewerId = this.#viewerIdOf(source);
    const token = Symbol('annotations-inflight');
    const run = (async () => {
      try {
        // 先读本地缓存立即上屏（登录 / 重连后左栏不必等网络就有别名 / 头像），
        // 随后用服务端结果覆盖（真实源）。
        await this.#hydrateAnnotationsFromCache(source);
        const result = (await connections
          .get(source)
          .callTeam('team.members.annotations')) as {
          annotations: Array<{ memberId: string; annotation: TeamMemberAnnotation }>;
        };
        if ((this.#epochs.get(source) ?? 0) !== epoch) return;
        if (this.#viewerIdOf(source) !== viewerId) return;
        // 批量请求发出后用户又写了一笔备注：旧列表不能把新值盖回去；排一次
        // 跟随后收敛其它成员的远端变更。
        if (this.#revisionOf(source) !== revision) {
          this.#annotationsReloadPending.add(source);
          return;
        }
        const byMember: Record<string, TeamMemberAnnotation> = {};
        for (const entry of result.annotations) {
          // 列表接口不下发照片备注（体积）；同 updatedAt 时保留已通过 profile
          // 拉到的照片，避免重连 / 批量刷新把右栏的照片闪没。
          const current = this.annotationOf(source, entry.memberId);
          const sameVersion = current?.updatedAt === entry.annotation.updatedAt;
          byMember[entry.memberId] = {
            ...entry.annotation,
            // 列表不下发照片；同版本时保留本会话已通过 profile 拉到的照片。
            photo:
              entry.annotation.hasPhoto && sameVersion
                ? (current?.photo ?? null)
                : null,
          };
        }
        // 服务端真实源：内存中不在集合里的备注清空。
        for (const key of Object.keys(this.entries)) {
          const separator = key.indexOf('::');
          if (separator < 0 || key.slice(0, separator) !== source) continue;
          const memberId = key.slice(separator + 2);
          if (byMember[memberId] === undefined) {
            this.#patchEntry(source, memberId, { annotation: null });
          }
        }
        for (const [memberId, annotation] of Object.entries(byMember)) {
          this.#patchEntry(source, memberId, { annotation });
        }
        if (viewerId !== null) {
          await replaceCachedAnnotations(source, viewerId, byMember);
        }
      } catch {
        // 旧服务端 / 断线：保留缓存与现有备注（不伪造清除）。
      } finally {
        if (this.#annotationsInflightTokens.get(source) === token) {
          this.#annotationsInflightTokens.delete(source);
          this.#annotationsInflight.delete(source);
        }
        if (this.#annotationsReloadPending.delete(source)) {
          // 微任务里重拉，避开当前 finally 的在途标记；本地刚写的值已生效。
          queueMicrotask(() => void this.loadAnnotations(source));
        }
      }
    })();
    this.#annotationsInflightTokens.set(source, token);
    this.#annotationsInflight.set(source, run);
    return run;
  }

  /**
   * 确保完整资料已加载：已有 profile 直接返回；否则先读缓存上屏再拉服务端。
   * 拉取中的并发调用合并成一次；失败后再次调用会重试。
   */
  ensure(source: SourceId, memberId: string): Promise<void> {
    const entry = this.entryOf(source, memberId);
    const annotation = entry?.annotation ?? entry?.profile?.annotation ?? null;
    // 缓存可先用，但服务端结果才是权威：失败 / 只有缓存 / 超过 TTL，或批量
    // 列表说明有照片备注但本地还没取到照片时，重新拉一次资料（面板先显示
    // 缓存，loading 期间不闪空）。
    const stale =
      entry === null ||
      entry.profile === null ||
      entry.fetchedAt === null ||
      entry.error !== null ||
      Date.now() - entry.fetchedAt > PROFILE_TTL_MS;
    const photoMissing = annotation?.hasPhoto === true && annotation.photo === null;
    if (!stale && !photoMissing) return Promise.resolve();
    return this.#loadProfile(source, memberId);
  }

  #loadProfile(source: SourceId, memberId: string): Promise<void> {
    const key = this.#key(source, memberId);
    const inFlight = this.#inflight.get(key);
    if (inFlight !== undefined) return inFlight;
    const epoch = this.#epochs.get(source) ?? 0;
    const revision = this.#revisionOf(source);
    const previous = this.entries[key];
    this.#setEntry(key, {
      profile: previous?.profile ?? null,
      annotation: previous?.annotation ?? previous?.profile?.annotation ?? null,
      loading: true,
      error: null,
      fetchedAt: previous?.fetchedAt ?? null,
    });
    const token = Symbol(`profile-inflight:${key}`);
    const run = (async () => {
      // 身份 / viewer 在请求发出前定格：账号切换后旧响应不得回填新账号。
      const viewerId = this.#viewerIdOf(source);
      try {
        if (viewerId !== null) {
          try {
            const cached = await readCachedMemberProfile(source, viewerId, memberId);
            if (
              cached !== null &&
              (this.#epochs.get(source) ?? 0) === epoch &&
              this.#viewerIdOf(source) === viewerId
            ) {
              const latest = this.entries[key];
              this.#setEntry(key, {
                profile: cached.profile,
                // 备注批量预加载可能已比资料缓存新：保留较新的那份，随后仍以
                // `team.members.profile` 的服务端结果为准。
                annotation: latest?.annotation ?? cached.profile.annotation,
                loading: true,
                error: null,
                fetchedAt: latest?.fetchedAt ?? null,
              });
            }
          } catch {
            // 损坏 / 旧版本缓存：忽略，继续拉服务端。
          }
        }
        try {
          const result = (await connections
            .get(source)
            .callTeam('team.members.profile', { memberId })) as TeamMemberProfile;
          if (
            (this.#epochs.get(source) ?? 0) !== epoch ||
            this.#viewerIdOf(source) !== viewerId
          ) {
            return;
          }
          // 服务端资料返回即写入同步名字缓存：即使名册请求失败 / 还没到，dm
          // 药丸与左栏也能用真实显示名收敛（不再无限 pending）。
          mergeMemberNames(source, [result.member]);
          // 资料请求期间用户刚写完备注：保留新备注，只更新成员 / 时间字段。
          const latest = this.entries[key];
          const annotation =
            this.#revisionOf(source) !== revision
              ? (latest?.annotation ?? result.annotation)
              : result.annotation;
          this.#setEntry(key, {
            profile: { ...result, annotation },
            annotation,
            loading: false,
            error: null,
            fetchedAt: Date.now(),
          });
          if (viewerId !== null) {
            await writeCachedMemberProfile(source, viewerId, memberId, {
              ...result,
              annotation,
            });
          }
        } catch (error) {
          if (
            (this.#epochs.get(source) ?? 0) !== epoch ||
            this.#viewerIdOf(source) !== viewerId
          ) {
            return;
          }
          const latest = this.entries[key];
          this.#setEntry(key, {
            profile: latest?.profile ?? null,
            annotation: latest?.annotation ?? latest?.profile?.annotation ?? null,
            loading: false,
            error: errorCodeOf(error),
            fetchedAt: latest?.fetchedAt ?? null,
          });
        }
      } finally {
        if (this.#inflightTokens.get(key) === token) {
          this.#inflightTokens.delete(key);
          this.#inflight.delete(key);
        }
      }
    })();
    this.#inflightTokens.set(key, token);
    this.#inflight.set(key, run);
    return run;
  }

  /**
   * 写备注补丁（`team.members.annotate`）：成功返回 null，失败返回 AppError
   * code。服务端返回完整备注，直接替换缓存里的 annotation（标题 / 左栏头像
   * 立即生效）；完整 profile 尚未加载时补一次加载（拿到 member / joinedAt）。
   */
  async update(
    source: SourceId,
    memberId: string,
    patch: TeamMemberAnnotationPatch,
  ): Promise<string | null> {
    const key = this.#key(source, memberId);
    const epoch = this.#epochs.get(source) ?? 0;
    const viewerId = this.#viewerIdOf(source);
    try {
      const result = (await connections
        .get(source)
        .callTeam('team.members.annotate', { memberId, annotation: patch })) as {
        annotation: TeamMemberAnnotation;
      };
      if (
        (this.#epochs.get(source) ?? 0) !== epoch ||
        this.#viewerIdOf(source) !== viewerId
      ) {
        return null;
      }
      const current = this.entries[key];
      // 两次保存乱序回包：较旧的响应不能盖掉较新的备注。
      if (
        current?.annotation !== null &&
        current?.annotation !== undefined &&
        current.annotation.updatedAt > result.annotation.updatedAt
      ) {
        return null;
      }
      this.#annotationsRevisions.set(source, this.#revisionOf(source) + 1);
      if (current?.profile !== null && current?.profile !== undefined) {
        this.#setEntry(key, {
          profile: { ...current.profile, annotation: result.annotation },
          annotation: result.annotation,
          loading: false,
          error: null,
          fetchedAt: current.fetchedAt,
        });
      } else {
        this.#patchEntry(source, memberId, { annotation: result.annotation });
        await this.#loadProfile(source, memberId);
      }
      if (viewerId !== null) {
        await writeCachedAnnotation(source, viewerId, memberId, result.annotation);
      }
      return null;
    } catch (error) {
      const current = this.entries[key];
      this.#setEntry(key, {
        profile: current?.profile ?? null,
        annotation: current?.annotation ?? current?.profile?.annotation ?? null,
        loading: false,
        error: errorCodeOf(error),
        fetchedAt: current?.fetchedAt ?? null,
      });
      return errorCodeOf(error);
    }
  }

  /**
   * web 端点登出：只清 `local` 来源的内存条目（持久缓存按 viewer 分区保留）；
   * 桌面融合来源仍活跃，不能一起清空（否则别名 / 头像要等下一次重连才回来）。
   */
  reset(): void {
    this.#epochs.set('local', (this.#epochs.get('local') ?? 0) + 1);
    this.#annotationsInflight.delete('local');
    this.#annotationsReloadPending.delete('local');
    this.#annotationsRevisions.delete('local');
    const next = { ...this.entries };
    for (const key of Object.keys(next)) {
      if (key.startsWith('local::')) delete next[key];
    }
    this.entries = next;
    for (const key of this.#inflight.keys()) {
      if (key.startsWith('local::')) {
        this.#inflight.delete(key);
        this.#inflightTokens.delete(key);
      }
    }
    this.#localViewerId = null;
  }

  /** 断开 / 重连后把该来源的资料快照标成过期（保留内容先展示，下一次 ensure 刷新）。 */
  #markSourceStale(source: SourceId): void {
    const prefix = `${source}::`;
    let changed = false;
    const next = { ...this.entries };
    for (const [key, entry] of Object.entries(next)) {
      if (!key.startsWith(prefix) || entry.fetchedAt === null) continue;
      next[key] = { ...entry, fetchedAt: null };
      changed = true;
    }
    if (changed) this.entries = next;
  }

  #setEntry(key: string, entry: MemberProfileEntry): void {
    this.entries = { ...this.entries, [key]: entry };
  }

  /** 丢弃某个来源的全部内存条目（账号切换；持久缓存按 viewer 分区另存）。 */
  #clearSource(source: SourceId): void {
    const prefix = `${source}::`;
    let changed = false;
    const next = { ...this.entries };
    for (const key of Object.keys(next)) {
      if (key.startsWith(prefix)) {
        delete next[key];
        changed = true;
      }
    }
    if (changed) this.entries = next;
  }

  #patchEntry(
    source: SourceId,
    memberId: string,
    patch: Partial<Pick<MemberProfileEntry, 'annotation' | 'profile'>>,
  ): void {
    const key = this.#key(source, memberId);
    const current = this.entries[key] ?? {
      profile: null,
      annotation: null,
      loading: false,
      error: null,
      fetchedAt: null,
    };
    this.#setEntry(key, { ...current, ...patch });
  }
}

export const memberProfiles = new MemberProfilesState();
