import type { JSONContent } from '@tiptap/core';
import {
  type CollabClientRef,
  type CollabDraft,
  type CollabDraftAttachment,
  type CollabDraftChangedPayload,
  type CollabDraftClearedPayload,
  type CollabDraftOwnerChangedPayload,
  type CollabLease,
} from '@kepcup/shared';
import { connections, type SourceId } from '$lib/rpc/connections.svelte';
import { composerDrafts } from '$lib/features/chats/composer-drafts.svelte';
import { EMPTY_COMPOSER_DOC, isComposerDocEmpty } from '$lib/features/chats/composer-draft-persist';
import { clientIdentity } from './client-identity';
import { exceedsCollabDraftLimits } from './shared-draft-limits';

/**
 * 共享草稿（D120，docs/design/57-multi-client-collaboration.md §4）。
 *
 * 每个 Composer 实例持有一个 Store（主对话与看板卡片对话可以同时挂载）：
 * 状态、事件订阅与租约都按自己的会话隔离，绝不共用全局对话 id。
 *
 * 同一会话仍是单写者租约（clientId + connectionId），但失去租约的终端不再被
 * 锁成只读：用户在这里继续输入 / 发送时自动 force claim 拿回编辑权（2026-12
 * 取消显式「接管」按钮，改为按实际输入自动交接）。整份文档 + version 的冲突
 * 策略仍是最后一次写入为准；多端状态列表能看到谁在输入，用户自行避让。
 * 发送经 `collab.draft.send` 原子清草稿。本地持久化只是断线 / 崩溃缓冲
 * （IndexedDB 按会话一条，快照带 version/dirty；旧 localStorage 整表键启动时
 * 一次性导入）。
 */

export type SharedDraftState = 'idle' | 'loading' | 'no-owner' | 'owner' | 'reader' | 'offline';

type Source = symbol;

interface LocalDraftPayload {
  doc: JSONContent;
  mentions: string[];
  replyTo: string | null;
  attachments: CollabDraftAttachment[];
}

interface DraftGetResult {
  draft: CollabDraft;
  lease: CollabLease | null;
}

interface DraftClaimResult {
  draft: CollabDraft;
  lease: CollabLease;
}

const PUSH_DEBOUNCE_MS = 200;
/**
 * 排队等待前一次在途推送的上限：超过后不再等它（连接假死 / 旧连接不回包），
 * 直接按当前 pending 继续推。串行等待不能无限阻塞后续推送与发送。
 */
const PUSH_SERIALIZE_WAIT_MS = 5_000;
const RETRY_MS = 250;
/** 抢编辑权被限流 / 短暂占用后的重试间隔。 */
const CLAIM_RETRY_MS = 500;
const LEASE_RENEW_MS = 5_000;
/**
 * 空草稿快照。必须复用 TipTap 空编辑器的真实 getJSON 形状（带一个空段落）：
 * Composer 的 revision 效果拿它和 `ed.getJSON()` 逐字节比较，`content:[]`
 * 永远不等，会把每次无关的效果重跑都变成一次 setContent 清空。
 */
const EMPTY_DOC: JSONContent = EMPTY_COMPOSER_DOC;

/** 服务端快照是否「空」：无正文 / 提及 / 引用 / 附件。 */
function isCollabDraftEmpty(draft: CollabDraft): boolean {
  return (
    isComposerDocEmpty(draft.doc as unknown as JSONContent) &&
    draft.mentions.length === 0 &&
    draft.replyTo === null &&
    draft.attachments.length === 0
  );
}

/** 本地待推送载荷是否「空」（水合前编辑器空 update 会产生这种噪声）。 */
function isLocalPayloadEmpty(payload: LocalDraftPayload): boolean {
  return (
    isComposerDocEmpty(payload.doc) &&
    payload.mentions.length === 0 &&
    payload.replyTo === null &&
    payload.attachments.length === 0
  );
}

function codeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

function ownerRef(lease: CollabLease | null): CollabClientRef | null {
  return lease === null ? null : { id: lease.ownerClientId, name: lease.ownerName };
}

export class SharedDraftStore {
  state = $state<SharedDraftState>('idle');
  owner = $state<CollabClientRef | null>(null);
  leaseExpiresAt = $state<number | null>(null);
  version = $state(0);
  /** 每次把服务端草稿应用到本地 +1；Composer 据此切换编辑器内容。 */
  revision = $state(0);
  /**
   * 最近一次「发送 / 远端发送清空」对应的 revision 与会话。清空快照是权威空：
   * Composer 据此把编辑器清掉，不能按「空服务端快照不覆盖本地正文」保留残留。
   */
  clearedRevision = $state(0);
  clearedConversationId = $state<string | null>(null);
  doc = $state<JSONContent | null>(null);
  /** true = doc 是当前会话的服务端快照（空草稿也是权威空，不是“未加载”）。 */
  loaded = $state(false);
  docConversationId = $state<string | null>(null);

  #conversationId: string | null = null;
  #source: Source | null = null;
  #started = false;
  /**
   * 本 store 服务的会话来源（T7 融合视图）：团队会话的草稿 RPC / 事件 / 身份
   * 都走该团队连接；'local'（缺省）行为不变。
   */
  #origin: SourceId = 'local';
  #subscribedOrigin: SourceId | null = null;
  /**
   * 服务端明确拒绝共享草稿（经中转 / 远程连接：code=FORBIDDEN）：未发送正文只
   * 留在本机，不再重试草稿 RPC，也不应用任何草稿事件（按连接对象记忆，切来源
   * 或重连得到新连接对象后会重新探测）。
   */
  #draftDisabledConn: ReturnType<typeof connections.get> | null = null;
  #composing = false;
  #pending: LocalDraftPayload | null = null;
  #debounce: ReturnType<typeof setTimeout> | null = null;
  #retry: ReturnType<typeof setTimeout> | null = null;
  /** 抢编辑权的在途请求（连续输入只发一次 claim）。 */
  #claimInFlight: Promise<boolean> | null = null;
  /** 被限流 / 对方刚占用时的重试定时器。 */
  #claimRetry: ReturnType<typeof setTimeout> | null = null;
  /**
   * 会话 / 来源代际：切会话时递增，令旧会话的在途 claim 循环中止（避免拿到
   * 旧会话租约后无人释放，或卡住新会话的 claim）。
   */
  #claimGeneration = 0;
  /**
   * 发送中的上下文：cleared 事件可能先于 send RPC 的响应到达，需要知道「这次
   * 发送」的附件 id 与「编辑器里还有下一条草稿」，才能保留发送期间新输入的内容。
   */
  #sendInFlight: {
    conversationId: string;
    sentAttachmentIds: readonly string[];
    /** 这次发送引用的消息 id（重建下一份草稿时不能继续引用它）。 */
    sentReplyToId: string | null;
    keepLocalDraft: boolean;
    /** cleared 事件先到时已经保留 / 重建过新草稿，send 响应不再重复处理。 */
    preserved: boolean;
  } | null = null;
  /**
   * 正在发送的会话及嵌套层数（抢编辑权 / 发送前补推 / send RPC / 收尾全程）：
   * 期间到达的服务端草稿快照都属于发送前的旧状态，绝不能回填编辑器（否则
   * 随后清空会被「空快照保护」挡下，已发送正文残留在输入框）。按会话计数，
   * 多个会话 / 同会话并发发送互不干扰。
   */
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 非 UI 状态的并发计数，无需响应式。
  readonly #sendingCounts = new Map<string, number>();
  /** 串行化推送：同一时刻只允许一个 collab.draft.update 在途。 */
  #pushInFlight: Promise<void> | null = null;
  /** 推送代际：切会话 / 发送清空后递增，使旧的在途 update 响应失效。 */
  #pushSeq = 0;
  #renew: ReturnType<typeof setInterval> | null = null;
  #unsubscribers: Array<() => void> = [];
  #ready: Promise<void> = Promise.resolve();
  #readyResolve: (() => void) | null = null;

  start(): void {
    if (this.#started && this.#subscribedOrigin === this.#origin) return;
    this.#started = true;
    for (const unsubscribe of this.#unsubscribers) unsubscribe();
    this.#unsubscribers = [];
    const conn = this.#conn();
    this.#subscribedOrigin = this.#origin;
    this.#unsubscribers.push(
      conn.onEvent('collab.draftChanged', (payload) => {
        this.#onChanged(payload as CollabDraftChangedPayload);
      }),
      conn.onEvent('collab.draftOwnerChanged', (payload) => {
        this.#onOwnerChanged(payload as CollabDraftOwnerChangedPayload);
      }),
      conn.onEvent('collab.draftCleared', (payload) => {
        this.#onCleared(payload as CollabDraftClearedPayload);
      }),
      // core 重启 / 重连后租约已随内存清空：所有非 idle 状态都重新 get + claim，
      // 否则被接管方会停在 reader 等一个不存在的 owner。
      conn.onEvent('core.status', (payload) => {
        if ((payload as { status?: string }).status !== 'ready') return;
        if (this.state === 'idle') return;
        const conversationId = this.#conversationId;
        if (conversationId !== null) void this.#load(conversationId);
      }),
    );
    if (typeof window !== 'undefined') window.addEventListener('pagehide', this.#onPageHide);
  }

  async enter(
    conversationId: string | null,
    source: Source,
    origin: SourceId = 'local',
  ): Promise<void> {
    if (this.#origin !== origin) {
      this.#origin = origin;
      this.start();
    }
    if (this.#conversationId === conversationId && this.#source === source) return;
    const previous = this.#conversationId;
    if (previous !== null && this.state === 'owner') this.#releaseLease(previous);
    this.#stopTimers();
    // 旧会话的在途 claim 循环中止；新会话不被它的 promise 卡住。
    this.#claimGeneration += 1;
    this.#claimInFlight = null;
    this.#sendInFlight = null;
    this.#source = source;
    this.#conversationId = conversationId;
    this.owner = null;
    this.leaseExpiresAt = null;
    this.version = 0;
    this.loaded = false;
    this.doc = null;
    this.docConversationId = null;
    this.clearedConversationId = null;
    this.#pending = null;
    this.#pushInFlight = null;
    this.#pushSeq += 1;
    if (conversationId === null) {
      this.state = 'idle';
      this.#resolveReady();
      return;
    }
    composerDrafts.hydrate(conversationId);
    this.state = 'loading';
    const readyPromise = new Promise<void>((resolve) => {
      this.#readyResolve = resolve;
    });
    this.#ready = readyPromise;
    try {
      await this.#load(conversationId);
    } finally {
      if (this.#ready === readyPromise && this.#readyResolve !== null) {
        const resolve = this.#readyResolve;
        this.#readyResolve = null;
        resolve();
      }
    }
  }

  /** 等当前会话的 get + claim 落定（发送前用，避免 loading 窗口内读到旧草稿）。 */
  whenReady(): Promise<void> {
    return this.#ready;
  }

  #conn(): ReturnType<typeof connections.get> {
    return connections.get(this.#origin);
  }

  #identity(): { id: string; name: string; connectionId: string } {
    return this.#origin === 'local' ? clientIdentity : this.#conn().clientIdentity;
  }

  #resolveReady(): void {
    this.#readyResolve?.();
    this.#readyResolve = null;
  }

  leave(source: Source): void {
    if (this.#source !== source) return;
    const conversationId = this.#conversationId;
    if (conversationId !== null && this.state === 'owner') this.#releaseLease(conversationId);
    this.#reset();
  }

  stop(): void {
    if (!this.#started) return;
    const conversationId = this.#conversationId;
    if (conversationId !== null && this.state === 'owner') this.#releaseLease(conversationId);
    this.#started = false;
    this.#subscribedOrigin = null;
    this.#stopTimers();
    for (const unsubscribe of this.#unsubscribers) unsubscribe();
    this.#unsubscribers = [];
    if (typeof window !== 'undefined') window.removeEventListener('pagehide', this.#onPageHide);
    this.#reset();
  }

  /** 本地是否有尚未推送到服务端的修改（远端光标只在同步版本上上报）。 */
  get hasPendingChanges(): boolean {
    return this.#pending !== null;
  }

  /**
   * 输入框内容变化：持有者防抖上传；只读 / 空闲端先自动抢编辑权再推；
   * offline 时只排队，等重连后推。整段内容都进 pending，抢到租约后一次性覆盖。
   */
  noteLocalChange(input: LocalDraftPayload): void {
    if (this.state === 'idle') return;
    const conversationId = this.#conversationId;
    if (conversationId === null) return;
    // loading 期间编辑器往往还没水合：空 update 不能占住 pending，否则 claim
    // 后会推空草稿并跳过应用服务端 / 本地已恢复的内容（重启后输入框空白）。
    if (this.state === 'loading' && isLocalPayloadEmpty(input)) return;
    // 本地出现新的非空草稿后，上一次发送清空的「权威空」标记不再适用：
    // 同一 revision 的迟到空快照不得把用户刚键入的内容清掉。
    if (this.clearedConversationId === conversationId && !isLocalPayloadEmpty(input)) {
      this.clearedConversationId = null;
    }
    this.#pending = input;
    composerDrafts.markDirty(conversationId);
    // loading：get + claim 在途，落定后会把 pending 一起推上去。
    if (this.state === 'loading') return;
    if (this.state === 'reader' || this.state === 'no-owner') {
      void this.claimForEdit();
      return;
    }
    if (this.#composing || this.state === 'offline') return;
    // 超出共享草稿服务端上限（如粘贴几十万字符）：只保留本地草稿，不推大
    // payload（服务端必然拒绝；snapshot + 序列化会把主线程冻结）。等内容
    // 缩回上限内后下一次变更会正常推送。
    if (exceedsCollabDraftLimits(input)) return;
    this.#schedulePush();
  }

  setComposing(composing: boolean): void {
    if (this.#composing === composing) return;
    this.#composing = composing;
    if (!composing && this.#pending !== null && this.state === 'owner') {
      this.#schedulePush(0);
    }
  }

  /** 空闲时 claim（焦点 / 编辑前调用）；被占用则转只读。 */
  async claimIfFree(): Promise<boolean> {
    const conversationId = this.#conversationId;
    if (conversationId === null || this.state !== 'no-owner') return false;
    try {
      const identity = this.#identity();
      const claimed = (await this.#conn().call('collab.draft.claim', {
        conversationId,
        clientId: identity.id,
        clientName: identity.name,
        connectionId: identity.connectionId,
      })) as DraftClaimResult;
      if (this.#conversationId !== conversationId) return false;
      if (!this.#leaseIsMine(claimed.lease, identity)) {
        await this.#refreshLease(conversationId);
        return false;
      }
      this.#becomeOwner(claimed.lease);
      this.version = claimed.draft.version;
      if (this.#pending !== null) this.#schedulePush(0);
      return true;
    } catch {
      if (this.#conversationId === conversationId) await this.#refreshLease(conversationId);
      return false;
    }
  }

  /**
   * 自动交接（2026-12 取消显式「接管」）：只读端一开始输入 / 发送就抢编辑权。
   * 只读态用 force claim（对方立即转只读）；空闲态走普通 claim。连续输入只发
   * 一次在途请求；限流 / 刚被占用时短延迟重试，本地内容留在 pending 不丢。
   *
   * 切会话 / 切来源会递增 `#claimGeneration`：旧循环在每次尝试前与每次 sleep
   * 后复检代际，中止后若已经拿到旧会话租约则补一次 release（否则旧会话会留下
   * 一个无人续期的幽灵 owner）。
   */
  async claimForEdit(): Promise<boolean> {
    const conversationId = this.#conversationId;
    if (conversationId === null) return false;
    if (this.#draftSyncDisabled()) {
      this.state = 'offline';
      return false;
    }
    if (this.#claimInFlight !== null) return this.#claimInFlight;
    const generation = this.#claimGeneration;
    const conn = this.#conn();
    const identity = this.#identity();
    let forceClaim = this.state === 'reader';
    const abandoned = (): boolean =>
      this.#claimGeneration !== generation || this.#conversationId !== conversationId;
    const run = (async (): Promise<boolean> => {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (abandoned()) return false;
        try {
          const claimed = (await conn.call('collab.draft.claim', {
            conversationId,
            clientId: identity.id,
            clientName: identity.name,
            connectionId: identity.connectionId,
            ...(forceClaim ? { force: true } : {}),
          })) as DraftClaimResult;
          if (abandoned()) {
            // 会话已切走：这次成功拿到的租约没人续期，主动还回去。
            this.#releaseLeaseWith(conn, conversationId, identity);
            return false;
          }
          // core 的 claim 在 await read 之后才取 lease 视图，并发 claim 时响应
          // 可能带着别人的租约；不是自己的就按只读收敛，不能自认 owner。
          if (!this.#leaseIsMine(claimed.lease, identity)) {
            await this.#refreshLease(conversationId);
            return false;
          }
          this.#becomeOwner(claimed.lease);
          if (this.#pending !== null) {
            this.version = claimed.draft.version;
            // IME 组合中先不推（setComposing(false) 会补推），避免上屏一半的拼音。
            if (!this.#composing) this.#schedulePush(0);
          } else if (claimed.draft.version > this.version) {
            // 本地镜像落后（漏事件 / 发送前才发现不是 owner）：拿到的最新快照
            // 先应用到编辑器，避免用旧正文发消息或给新版本配旧光标位置。
            this.#apply(claimed.draft);
          } else {
            this.version = claimed.draft.version;
          }
          return true;
        } catch (error) {
          if (abandoned()) return false;
          const code = codeOf(error);
          if (code === 'FORBIDDEN') {
            this.#draftDisabledConn = conn;
            this.state = 'offline';
            return false;
          }
          if (code === 'RATE_LIMITED' && attempt < 2) {
            await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
            continue;
          }
          if (code === 'DRAFT_BUSY') {
            // 租约刚被另一终端拿走：刷新成只读，下一次直接 force（自动交接）。
            await this.#refreshLease(conversationId);
            forceClaim = true;
            continue;
          }
          this.state = 'offline';
          return false;
        }
      }
      if (!abandoned()) this.#scheduleClaimRetry();
      return false;
    })();
    this.#claimInFlight = run;
    try {
      return await run;
    } finally {
      if (this.#claimInFlight === run) this.#claimInFlight = null;
    }
  }

  #leaseIsMine(lease: CollabLease, identity: { id: string; connectionId: string }): boolean {
    return (
      lease.ownerClientId === identity.id &&
      ((lease.ownerConnectionId ?? null) === null ||
        (lease.ownerConnectionId ?? null) === identity.connectionId)
    );
  }

  #releaseLeaseWith(
    conn: ReturnType<typeof connections.get>,
    conversationId: string,
    identity: { id: string; connectionId: string },
  ): void {
    void conn
      .call('collab.draft.release', {
        conversationId,
        clientId: identity.id,
        connectionId: identity.connectionId,
      })
      .catch(() => undefined);
  }

  #scheduleClaimRetry(): void {
    if (this.#claimRetry !== null || this.#pending === null) return;
    this.#claimRetry = setTimeout(() => {
      this.#claimRetry = null;
      if (this.#pending !== null && (this.state === 'reader' || this.state === 'no-owner')) {
        void this.claimForEdit();
      }
    }, CLAIM_RETRY_MS);
  }

  /** 发送：草稿、租约与消息落库在 core 的同一个调用里完成。 */
  async send(
    input: {
      /**
       * 发起发送时的会话 id（Composer 复检用）：等上传 / 抢租约期间用户可能
       * 已切走，store 已切到新会话时不能再把旧正文发到新会话的草稿上。
       */
      conversationId?: string;
      text: string;
      mentions?: string[];
      replyTo?: string | null;
      attachmentIds?: string[];
      voiceMode?: boolean;
      /** 乐观发送：预生成的消息 id 与随本条一并提交的先前失败消息（透传 collab.draft.send）。 */
      messageId?: string;
      precedingMessages?: Array<{
        text: string;
        mentions?: string[];
        replyTo?: string | null;
        attachmentIds?: string[];
        voiceMode?: boolean;
        client?: { id: string; name: string };
        messageId?: string;
      }>;
    },
    options?: {
      /**
       * 发送期间输入框里已经出现下一条草稿（清空后新键入 / 新加附件）：
       * `draft.send` 会删掉整行草稿，成功后要把这份新内容重新 claim + 推送，
       * 不能随发送结果一起清掉。
       */
      keepLocalDraft?: boolean;
    },
  ): Promise<{ ok: true } | { ok: false; code: string | undefined }> {
    const conversationId = this.#conversationId;
    if (conversationId === null) return { ok: false, code: 'DRAFT_NOT_OWNER' };
    if (input.conversationId !== undefined && input.conversationId !== conversationId) {
      return { ok: false, code: 'DRAFT_NOT_OWNER' };
    }
    this.#beginSending(conversationId);
    try {
      // 自动交接：只读 / 空闲端发送前先拿编辑权，拿到才清草稿并落消息。
      if (this.state !== 'owner') {
        const claimed = await this.claimForEdit();
        if (!claimed) {
          return {
            ok: false,
            code: this.state === 'offline' ? 'OFFLINE' : 'DRAFT_NOT_OWNER',
          };
        }
      }
      // 先把防抖窗口里的最新内容推到 core，避免发送的是旧版本。
      if (this.#pending !== null) {
        this.#clearDebounce();
        await this.#push();
        if (this.#conversationId !== conversationId || this.state !== 'owner') {
          return { ok: false, code: 'DRAFT_NOT_OWNER' };
        }
      }
      const identity = this.#identity();
      const sentAttachmentIds = input.attachmentIds ?? [];
      this.#sendInFlight = {
        conversationId,
        sentAttachmentIds,
        sentReplyToId: input.replyTo ?? null,
        keepLocalDraft: options?.keepLocalDraft === true,
        preserved: false,
      };
      try {
        await this.#conn().call('collab.draft.send', {
          conversationId,
          clientId: identity.id,
          connectionId: identity.connectionId,
          baseVersion: this.version,
          text: input.text,
          ...(input.mentions !== undefined && input.mentions.length > 0
            ? { mentions: input.mentions }
            : {}),
          ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
          ...(input.attachmentIds !== undefined && input.attachmentIds.length > 0
            ? { attachmentIds: input.attachmentIds }
            : {}),
          ...(input.voiceMode === true ? { voiceMode: true } : {}),
          ...(input.messageId !== undefined ? { messageId: input.messageId } : {}),
          ...(input.precedingMessages !== undefined && input.precedingMessages.length > 0
            ? { precedingMessages: input.precedingMessages }
            : {}),
          client: { id: identity.id, name: identity.name },
        });
      } catch (error) {
        this.#sendInFlight = null;
        const code = codeOf(error);
        if (
          this.#conversationId === conversationId &&
          (code === 'DRAFT_STALE' || code === 'DRAFT_NOT_OWNER')
        ) {
          await this.#load(conversationId);
        }
        return { ok: false, code };
      }
      // 发送期间切走了会话：store 现在归新会话所有，不能拿旧会话的清空结果
      // 覆盖它的状态（消息本身已按发起时的 conversationId 落库）。
      if (this.#conversationId !== conversationId) {
        this.#sendInFlight = null;
        return { ok: true };
      }
      const context = this.#sendInFlight;
      this.#sendInFlight = null;
      // `draftCleared` 可能先于 send 响应到达并已保留了新草稿；不要重复处理。
      if (context?.preserved === true) return { ok: true };
      if (
        (context?.keepLocalDraft === true || this.#pending !== null) &&
        this.#preserveLocalDraft(conversationId, sentAttachmentIds, context?.sentReplyToId ?? null)
      ) {
        return { ok: true };
      }
      this.#clearAfterSend(conversationId);
      return { ok: true };
    } finally {
      this.#endSending(conversationId);
    }
  }

  /**
   * 共享草稿通道退回 `messages.send` 直发并成功后，尽力清掉服务端残留草稿行
   * （避免其它端 / 重载后仍看到已发出的旧正文）。尽力而为、失败静默：
   * - 仅当草稿非空、且租约空闲 / 属于本端时才动手（不抢别人的租约）；
   * - 走现有 get / claim / update（空草稿）/ release 接口；
   * - 本 store 正在该会话持有租约时只更新版本、不释放租约（避免幽灵断租）。
   */
  async clearAfterDirectSend(conversationId: string, source?: SourceId): Promise<void> {
    const origin = source ?? this.#origin;
    const storeOwnerHere = () =>
      origin === this.#origin && this.#conversationId === conversationId && this.state === 'owner';
    let conn: ReturnType<typeof connections.get> | null = null;
    let identity: { id: string; name: string; connectionId: string } | null = null;
    let ownsLease = false;
    const releaseIfNeeded = (): void => {
      if (!ownsLease || storeOwnerHere() || conn === null || identity === null) return;
      const c = conn;
      const id = identity;
      ownsLease = false;
      void c
        .call('collab.draft.release', {
          conversationId,
          clientId: id.id,
          connectionId: id.connectionId,
        })
        .catch(() => undefined);
    };
    try {
      conn = connections.get(origin);
      identity = origin === 'local' ? clientIdentity : conn.clientIdentity;
      const got = (await conn.call('collab.draft.get', { conversationId })) as DraftGetResult;
      const leaseMine = got.lease !== null && this.#leaseIsMine(got.lease, identity);
      if (isCollabDraftEmpty(got.draft)) {
        ownsLease = leaseMine;
        releaseIfNeeded();
        return;
      }
      if (got.lease !== null && !leaseMine) return;
      let version = got.draft.version;
      ownsLease = leaseMine;
      if (!ownsLease) {
        const claimed = (await conn.call('collab.draft.claim', {
          conversationId,
          clientId: identity.id,
          clientName: identity.name,
          connectionId: identity.connectionId,
        })) as DraftClaimResult;
        if (!this.#leaseIsMine(claimed.lease, identity)) return;
        ownsLease = true;
        version = claimed.draft.version;
      }
      const result = (await conn.call('collab.draft.update', {
        conversationId,
        clientId: identity.id,
        connectionId: identity.connectionId,
        baseVersion: version,
        doc: EMPTY_DOC,
        mentions: [],
        replyTo: null,
        attachments: [],
      })) as { version?: number; updatedAt?: number };
      if (storeOwnerHere()) {
        if (typeof result.version === 'number' && result.version >= this.version) {
          this.version = result.version;
          composerDrafts.setSyncState(conversationId, {
            version: result.version,
            dirty: false,
          });
        }
        if (this.#pending !== null && isLocalPayloadEmpty(this.#pending)) this.#pending = null;
      }
      releaseIfNeeded();
    } catch {
      // 力求干净但不打扰发送：失败不报错；已拿到的临时租约尽量还回去。
      releaseIfNeeded();
    }
  }

  #beginSending(conversationId: string): void {
    this.#sendingCounts.set(conversationId, (this.#sendingCounts.get(conversationId) ?? 0) + 1);
  }

  #endSending(conversationId: string): void {
    const remaining = (this.#sendingCounts.get(conversationId) ?? 0) - 1;
    if (remaining > 0) this.#sendingCounts.set(conversationId, remaining);
    else this.#sendingCounts.delete(conversationId);
  }

  #isSending(conversationId: string): boolean {
    return this.#sendingCounts.has(conversationId);
  }

  /**
   * 发送 / 远端清空后本地还有「下一条草稿」（清空后新键入或新附件）：
   * 保留编辑器与本地缓存，转无主后立即 claim 重建服务端草稿。返回 false
   * 表示没有可保留的内容（调用方走正常清空）。
   */
  #preserveLocalDraft(
    conversationId: string,
    sentAttachmentIds?: readonly string[],
    sentReplyToId?: string | null,
  ): boolean {
    if (this.#pending === null) {
      const local = composerDrafts.loadDraft(conversationId);
      const attachments = composerDrafts
        .attachmentsMetadata(conversationId)
        .filter(
          (attachment) =>
            sentAttachmentIds === undefined || !sentAttachmentIds.includes(attachment.attachmentId),
        );
      const hasContent =
        !isComposerDocEmpty(local.doc) ||
        local.mentions.length > 0 ||
        local.reply !== null ||
        attachments.length > 0;
      if (!hasContent) return false;
      const replyTo = local.reply?.id ?? null;
      const next: LocalDraftPayload = {
        doc: local.doc,
        mentions: local.mentions,
        replyTo: replyTo === (sentReplyToId ?? null) ? null : replyTo,
        attachments,
      };
      if (isLocalPayloadEmpty(next)) return false;
      this.#pending = next;
    } else {
      // 发送期间键入的 pending 可能还挂着刚发出的附件 chip / 引用：先在本地
      // 剔除，避免重建的草稿引用已绑定到消息的附件或同一条被引用消息。
      const attachments =
        sentAttachmentIds === undefined
          ? this.#pending.attachments
          : this.#pending.attachments.filter(
              (attachment) => !sentAttachmentIds.includes(attachment.attachmentId),
            );
      const next: LocalDraftPayload = {
        ...this.#pending,
        replyTo: this.#pending.replyTo === (sentReplyToId ?? null) ? null : this.#pending.replyTo,
        attachments,
      };
      // 发送清空 / 预推送残留的空 pending 不是「下一条草稿」：不能因此保留
      // 草稿、跳过清空收尾。
      if (isLocalPayloadEmpty(next)) return false;
      this.#pending = next;
    }
    this.#stopRenew();
    this.#stopTimers();
    this.owner = null;
    this.leaseExpiresAt = null;
    this.version = 0;
    this.state = 'no-owner';
    composerDrafts.markDirty(conversationId);
    void this.claimForEdit();
    return true;
  }

  /** 发送 / 远端清空后的正常清空（编辑器与本地缓存都回到空草稿）。 */
  #clearAfterSend(conversationId: string, byClientId?: string): void {
    this.#stopTimers();
    this.owner = null;
    this.leaseExpiresAt = null;
    this.version = 0;
    this.#pending = null;
    this.doc = EMPTY_DOC;
    this.loaded = true;
    this.docConversationId = conversationId;
    this.state = 'no-owner';
    this.revision += 1;
    this.clearedRevision = this.revision;
    this.clearedConversationId = conversationId;
    this.#pushSeq += 1;
    composerDrafts.clearDocState(conversationId);
    // 读端的附件 chip 是发送者的镜像；发送者自己由 commitSent 处理。
    if (byClientId !== undefined && byClientId !== this.#identity().id) {
      composerDrafts.clearUploads(conversationId);
    }
  }

  async #load(conversationId: string): Promise<void> {
    if (this.#draftSyncDisabled()) {
      this.state = 'offline';
      return;
    }
    try {
      const identity = this.#identity();
      const result = (await this.#conn().call('collab.draft.get', {
        conversationId,
      })) as DraftGetResult;
      if (this.#conversationId !== conversationId) return;
      const selfConnection = identity.connectionId;
      const leaseHeldByOther =
        result.lease !== null &&
        (result.lease.ownerClientId !== identity.id ||
          ((result.lease.ownerConnectionId ?? null) !== null &&
            (result.lease.ownerConnectionId ?? null) !== selfConnection));
      const localVersion = composerDrafts.syncVersion(conversationId);
      const localDirty =
        this.#pending !== null ||
        (composerDrafts.isDirty(conversationId) && localVersion > 0) ||
        (result.draft.version === 0 && composerDrafts.hasContent(conversationId));

      if (leaseHeldByOther) {
        // 只读镜像以服务端为准；但本地有未同步内容时保留本地文本，避免断线编辑
        // 被别人的快照覆盖（接管后再推）。空服务端快照也不要盖掉本地已恢复的草稿。
        if (
          !localDirty &&
          !(isCollabDraftEmpty(result.draft) && composerDrafts.hasContent(conversationId))
        ) {
          this.#apply(result.draft);
        }
        this.#becomeReader(result.lease!);
        return;
      }

      const claimed = (await this.#conn().call('collab.draft.claim', {
        conversationId,
        clientId: identity.id,
        clientName: identity.name,
        connectionId: selfConnection,
      })) as DraftClaimResult;
      if (this.#conversationId !== conversationId) return;
      if (!this.#leaseIsMine(claimed.lease, identity)) {
        // 并发 claim 把租约给了别人：按只读收敛，不能自认 owner。
        await this.#refreshLease(conversationId);
        return;
      }
      this.#becomeOwner(claimed.lease);
      this.version = claimed.draft.version;
      // 发送中（发送前补推撞上 DRAFT_STALE / claim 刷新）：编辑器已为本次发送
      // 清空、正文已由 Composer 捕获；服务端此刻的快照都是发送前的旧草稿，
      // 绝不能回填，也不能丢/改本地 pending。租约与版本已对齐，发送流程直接继续。
      if (this.#isSending(conversationId)) return;
      // 水合前空编辑器留下的空 pending：丢掉，让下面能应用服务端快照或推本地正文。
      if (
        this.#pending !== null &&
        isLocalPayloadEmpty(this.#pending) &&
        (composerDrafts.hasContent(conversationId) || !isCollabDraftEmpty(claimed.draft))
      ) {
        this.#pending = null;
      }
      // claim 在途期间用户可能已经继续输入：pending 比 localDirty 快照更新，
      // 有它时一律推本地，不能拿服务端旧快照覆盖。
      if (
        localDirty ||
        this.#pending !== null ||
        (claimed.draft.version > 0 &&
          isCollabDraftEmpty(claimed.draft) &&
          composerDrafts.hasContent(conversationId))
      ) {
        // 断线期间 / 旧版本地草稿 / 服务端空快照对本地有内容：claim 后推本地，
        // 不用空或旧的服务端快照覆盖（重启后输入框被清空的回归）。
        if (this.#pending === null) this.#pending = this.#localPayload(conversationId);
        if (this.#pending !== null && !isLocalPayloadEmpty(this.#pending)) {
          this.#schedulePush(0);
        } else if (claimed.draft.version > 0 && !isCollabDraftEmpty(claimed.draft)) {
          // pending 仍是空噪声：回退到服务端有内容的快照。
          this.#pending = null;
          this.#apply(claimed.draft);
        } else if (this.#pending !== null) {
          this.#schedulePush(0);
        }
      } else if (claimed.draft.version > 0) {
        this.#apply(claimed.draft);
      }
    } catch (error) {
      if (this.#conversationId !== conversationId) return;
      if (codeOf(error) === 'DRAFT_BUSY') {
        await this.#refreshLease(conversationId);
        return;
      }
      if (codeOf(error) === 'FORBIDDEN') this.#draftDisabledConn = this.#conn();
      this.state = 'offline';
    }
  }

  async #refreshLease(conversationId: string): Promise<void> {
    if (this.#draftSyncDisabled()) return;
    try {
      const identity = this.#identity();
      const result = (await this.#conn().call('collab.draft.get', {
        conversationId,
      })) as DraftGetResult;
      if (this.#conversationId !== conversationId) return;
      const selfConnection = identity.connectionId;
      if (result.lease === null) {
        this.state = 'no-owner';
        this.owner = null;
        this.leaseExpiresAt = null;
        return;
      }
      const mine =
        result.lease.ownerClientId === identity.id &&
        ((result.lease.ownerConnectionId ?? null) === null ||
          (result.lease.ownerConnectionId ?? null) === selfConnection);
      if (mine) {
        this.#becomeOwner(result.lease);
        if (this.#pending !== null) {
          this.version = result.draft.version;
          this.#schedulePush(0);
        } else if (result.draft.version > this.version) {
          this.#apply(result.draft);
        } else {
          this.version = result.draft.version;
        }
        return;
      }
      if (
        result.draft.version > 0 &&
        this.#pending === null &&
        !composerDrafts.isDirty(conversationId) &&
        !(isCollabDraftEmpty(result.draft) && composerDrafts.hasContent(conversationId))
      ) {
        this.#apply(result.draft);
      }
      this.#becomeReader(result.lease);
    } catch (error) {
      if (codeOf(error) === 'FORBIDDEN') this.#draftDisabledConn = this.#conn();
      this.state = 'offline';
    }
  }

  async #push(): Promise<void> {
    const conversationId = this.#conversationId;
    if (conversationId === null) return;
    // 串行化：防抖推送与发送前补推可能撞车。并发 update 拿同一个 baseVersion，
    // 后到的必被 core 判 DRAFT_STALE 并触发 #load；若 #load 把旧草稿应用回
    // 编辑器，随后发送成功的清空会被空快照保护挡下，已发送正文就残留在输入框。
    // 排队等前一次推进 version，再用最新 baseVersion 推当前 pending；等待有上限，
    // 前一次迟迟不回包（连接假死）时不无限阻塞后续推送与发送。
    while (this.#pushInFlight !== null) {
      const inFlight = this.#pushInFlight;
      let timer: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      await Promise.race([
        inFlight,
        new Promise<void>((resolve) => {
          timer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, PUSH_SERIALIZE_WAIT_MS);
        }),
      ]);
      if (timer !== null) clearTimeout(timer);
      if (this.#conversationId !== conversationId) return;
      if (timedOut && this.#pushInFlight === inFlight) break;
    }
    if (this.#conversationId !== conversationId) return;
    const run = this.#pushNow(conversationId);
    this.#pushInFlight = run;
    try {
      await run;
    } finally {
      if (this.#pushInFlight === run) this.#pushInFlight = null;
    }
  }

  async #pushNow(conversationId: string): Promise<void> {
    const pending = this.#pending;
    if (this.#conversationId !== conversationId || pending === null || this.state !== 'owner') {
      return;
    }
    const seq = ++this.#pushSeq;
    // 超限草稿（含 claim 后 / 重连后的补推路径）：本地保留 pending，但绝不
    // 发送（服务端还会拒绝），避免 snapshot / 端口传输卡死界面。
    if (exceedsCollabDraftLimits(pending)) return;
    try {
      const identity = this.#identity();
      const result = (await this.#conn().call('collab.draft.update', {
        conversationId,
        clientId: identity.id,
        connectionId: identity.connectionId,
        baseVersion: this.version,
        doc: pending.doc,
        mentions: pending.mentions,
        replyTo: pending.replyTo,
        attachments: pending.attachments,
      })) as { version: number; updatedAt: number };
      if (
        this.#conversationId !== conversationId ||
        seq !== this.#pushSeq ||
        this.state !== 'owner'
      ) {
        return;
      }
      if (this.#pending === pending) this.#pending = null;
      if (result.version >= this.version) {
        this.version = result.version;
        this.leaseExpiresAt = Date.now() + 20_000;
        composerDrafts.setSyncState(conversationId, { version: result.version, dirty: false });
      }
    } catch (error) {
      if (this.#conversationId !== conversationId || seq !== this.#pushSeq) return;
      const code = codeOf(error);
      if (code === 'DRAFT_STALE' || code === 'DRAFT_NOT_OWNER') {
        composerDrafts.markDirty(conversationId);
        await this.#load(conversationId);
        return;
      }
      // 保留 pending：重连 / 限流后还能把最新内容补上，不能被服务端旧快照覆盖。
      composerDrafts.markDirty(conversationId);
      if (code === 'RATE_LIMITED') {
        this.#schedulePush(RETRY_MS);
        return;
      }
      this.state = 'offline';
    }
  }

  #localPayload(conversationId: string): LocalDraftPayload | null {
    const local = composerDrafts.loadDraft(conversationId);
    const attachments = composerDrafts.attachmentsMetadata(conversationId);
    return {
      doc: local.doc,
      mentions: local.mentions,
      replyTo: local.reply?.id ?? null,
      attachments,
    };
  }

  #apply(draft: CollabDraft): void {
    const conversationId = this.#conversationId;
    if (conversationId === null) return;
    // 发送期间的快照都是旧草稿：回填会把已发送正文灌回输入框。
    if (this.#isSending(conversationId)) return;
    // 空服务端快照绝不能经 applyServerDraft 先清掉本地 hasContent，否则
    // Composer 的「空快照保护」会因 hasContent 已变 false 而失效。
    if (isCollabDraftEmpty(draft) && composerDrafts.hasContent(conversationId)) {
      return;
    }
    this.version = draft.version;
    this.doc = draft.doc as unknown as JSONContent;
    this.loaded = true;
    this.docConversationId = conversationId;
    composerDrafts.applyServerDraft(conversationId, {
      doc: draft.doc as unknown as JSONContent,
      mentions: draft.mentions,
      replyTo: draft.replyTo,
      attachments: draft.attachments,
      version: draft.version,
    });
    this.revision += 1;
  }

  #becomeOwner(lease: CollabLease): void {
    this.state = 'owner';
    this.owner = ownerRef(lease);
    this.leaseExpiresAt = lease.expiresAt;
    this.#startRenew();
  }

  #becomeReader(lease: CollabLease): void {
    this.#stopRenew();
    this.state = 'reader';
    this.owner = ownerRef(lease);
    this.leaseExpiresAt = lease.expiresAt;
  }

  #startRenew(): void {
    this.#stopRenew();
    this.#renew = setInterval(() => {
      const conversationId = this.#conversationId;
      if (conversationId === null || this.state !== 'owner') return;
      const identity = this.#identity();
      void this.#conn()
        .call('collab.draft.claim', {
          conversationId,
          clientId: identity.id,
          clientName: identity.name,
          connectionId: identity.connectionId,
        })
        .then((result) => {
          if (this.#conversationId !== conversationId || this.state !== 'owner') return;
          const claimed = result as DraftClaimResult;
          if (!this.#leaseIsMine(claimed.lease, identity)) {
            void this.#load(conversationId);
            return;
          }
          this.leaseExpiresAt = claimed.lease.expiresAt;
        })
        .catch(() => {
          if (this.#conversationId === conversationId) void this.#load(conversationId);
        });
    }, LEASE_RENEW_MS);
  }

  #stopRenew(): void {
    if (this.#renew !== null) {
      clearInterval(this.#renew);
      this.#renew = null;
    }
  }

  #clearDebounce(): void {
    if (this.#debounce !== null) {
      clearTimeout(this.#debounce);
      this.#debounce = null;
    }
  }

  #schedulePush(delay = PUSH_DEBOUNCE_MS): void {
    this.#clearDebounce();
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
      this.#retry = null;
    }
    this.#debounce = setTimeout(() => {
      this.#debounce = null;
      void this.#push();
    }, delay);
  }

  #stopTimers(): void {
    this.#stopRenew();
    this.#clearDebounce();
    if (this.#retry !== null) {
      clearTimeout(this.#retry);
      this.#retry = null;
    }
    if (this.#claimRetry !== null) {
      clearTimeout(this.#claimRetry);
      this.#claimRetry = null;
    }
  }

  #releaseLease(conversationId: string): void {
    const identity = this.#identity();
    void this.#conn()
      .call('collab.draft.release', {
        conversationId,
        clientId: identity.id,
        connectionId: identity.connectionId,
      })
      .catch(() => undefined);
  }

  #reset(): void {
    this.#stopTimers();
    this.#source = null;
    this.#conversationId = null;
    this.#pending = null;
    this.#claimGeneration += 1;
    this.#claimInFlight = null;
    this.#sendInFlight = null;
    this.#sendingCounts.clear();
    this.#pushInFlight = null;
    this.#pushSeq += 1;
    this.state = 'idle';
    this.owner = null;
    this.leaseExpiresAt = null;
    this.version = 0;
    this.loaded = false;
    this.doc = null;
    this.docConversationId = null;
    this.clearedConversationId = null;
    this.#resolveReady();
  }

  #draftSyncDisabled(): boolean {
    return this.#draftDisabledConn !== null && this.#draftDisabledConn === this.#conn();
  }

  #onChanged(payload: CollabDraftChangedPayload): void {
    if (this.#draftSyncDisabled()) return;
    if (payload.conversationId !== this.#conversationId) return;
    // 持有者忽略自己的回声；offline 时保留本地未同步内容，等重连后推。
    // no-owner（刚发送清空 / 无人持租）时到达的 draftChanged 只能是乱序迟到的
    // 旧广播（正常流程先有 ownerChanged）；应用它会把已发送正文灌回刚清空的输入框。
    if (this.state === 'owner' || this.state === 'offline' || this.state === 'no-owner') return;
    if (payload.draft.version <= this.version) return;
    // 读端有本地未同步文本时不覆盖（接管后推本地）。
    if (this.#pending !== null || composerDrafts.isDirty(payload.conversationId)) return;
    // 空快照也不要盖掉本地已恢复的草稿（与 #load 对称）。
    if (isCollabDraftEmpty(payload.draft) && composerDrafts.hasContent(payload.conversationId)) {
      return;
    }
    this.#apply(payload.draft);
  }

  #onOwnerChanged(payload: CollabDraftOwnerChangedPayload): void {
    if (this.#draftSyncDisabled()) return;
    if (payload.conversationId !== this.#conversationId) return;
    const owner = payload.owner;
    this.leaseExpiresAt = payload.expiresAt;
    if (owner === null) {
      this.#stopRenew();
      this.owner = null;
      if (this.state === 'owner' || this.state === 'reader' || this.state === 'loading') {
        this.state = 'no-owner';
      }
      return;
    }
    this.owner = owner;
    const identity = this.#identity();
    const ownerConnectionId = payload.ownerConnectionId ?? null;
    const mine =
      owner.id === identity.id &&
      (ownerConnectionId === null || ownerConnectionId === identity.connectionId);
    if (mine) {
      if (this.state !== 'owner') {
        this.state = 'owner';
        this.#startRenew();
      }
      if (this.#pending !== null) this.#schedulePush(0);
    } else {
      this.#stopRenew();
      this.state = 'reader';
    }
  }

  #onCleared(payload: CollabDraftClearedPayload): void {
    if (this.#draftSyncDisabled()) return;
    if (payload.conversationId !== this.#conversationId) return;
    const conversationId = payload.conversationId;
    const identity = this.#identity();
    // 本端在这次发送后又重建了草稿（发送期间继续输入）：这条 cleared 属于
    // 更早的发送，不能把新草稿清掉。
    if (this.state === 'owner' && this.version > 0 && payload.byClientId === identity.id) {
      return;
    }
    const context = this.#sendInFlight;
    const sameSend = context !== null && context.conversationId === conversationId;
    if (!context?.preserved && (context?.keepLocalDraft === true || this.#pending !== null)) {
      if (
        this.#preserveLocalDraft(
          conversationId,
          context?.sentAttachmentIds,
          context?.sentReplyToId ?? null,
        )
      ) {
        if (context !== null) context.preserved = true;
        return;
      }
    }
    // 读端 / 无主端在本地有未推送内容（自动交接的输入还没推完）：保留本地
    // 正文与缓存，转无主后重新 claim 推送，不能随对方的发送一起清空。
    if (
      (this.#pending !== null || composerDrafts.isDirty(conversationId)) &&
      this.#preserveLocalDraft(
        conversationId,
        sameSend ? context.sentAttachmentIds : undefined,
        sameSend ? context.sentReplyToId : undefined,
      )
    ) {
      return;
    }
    this.#clearAfterSend(conversationId, payload.byClientId);
  }

  #onPageHide = (): void => {
    const conversationId = this.#conversationId;
    if (conversationId === null || this.state !== 'owner') return;
    this.#releaseLease(conversationId);
  };
}

export function createSharedDraftStore(): SharedDraftStore {
  return new SharedDraftStore();
}
