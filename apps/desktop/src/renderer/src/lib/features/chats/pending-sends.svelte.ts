import { newId, type Message } from '@kepcup/shared';
import { toast } from 'svelte-sonner';
import { t, listSeparator } from '$lib/i18n';
import { connections, type SourceId } from '$lib/rpc/connections.svelte';
import {
  ATTACHMENT_ALREADY_SENT_CODE,
  ATTACHMENT_MISSING_CODE,
  ATTACHMENT_UPLOAD_FAILED_CODE,
  MAX_PRECEDING_PENDING_MESSAGES,
  PENDING_PRECEDING_LIMIT_CODE,
  hasSendableContent,
  pendingToDisplayMessage,
  type PendingSend,
  type PendingSendAttachment,
  type PendingSendRestore,
} from './pending-sends';
import type { AttachmentIssue } from './composer-send';
import type { DisplayMessage } from '$lib/stores/message-visibility.svelte';

/**
 * 待发消息 store + 后台投递队列（docs/design/01-conversation.md「输入与发送」）。
 *
 * 入队即上屏（`enqueue` 同步插入 `sending` 状态），后台队列按会话串行投递：
 * 1. 等本条附件上传落定（重试 / 重放时对失败上传按原 File 重传）；
 * 2. 新消息入队时把同会话更早的失败待发消息一并带上（`precedingMessages`），
 *    在同一 RPC / 同一事务里先于本条落库 —— 「当作成功」进入上下文；
 * 3. 首次投递优先走 Composer 注入的共享草稿通道（`collab.draft.send`，与发送
 *    原子清草稿）；通道不可用（切了会话 / 草稿被接管 / 过期）时退回
 *    `messages.send` 直发；
 * 4. 成功：清掉已持久化的待发条目并通知调用方（补上返回的真实消息）；
 *    失败：条目留在列表里显示失败提示（重试只重发它自己，撤回直接移除）；
 *    若因 INVALID_INPUT 且带附件被拒，经注入的 `inspectAttachments` 判因：
 *    失效 / 已被占用的附件从待发条目摘掉并换成明确的失败原因（避免无限重试）。
 *
 * 待发条目只存在于渲染层内存（切会话保留、应用重启不恢复）：失败消息的正文
 * 与恢复信息不落库，落库只发生在真正发送成功（含随新消息 flush）时。
 */

/** 附件 chip 被待发消息接管时一并交出的上传上下文。 */
export interface TakenUpload {
  upload: PendingSendAttachment;
  /** 在途上传任务的结果（attachmentId 或 null）。 */
  wait: Promise<string | null>;
  /** 原始文件（上传失败时重试重传用）。 */
  file: File | null;
}

/** 发往 core 的单条/批量发送载荷（与 messages.send / collab.draft.send 同形）。 */
export interface PendingSendPayload {
  conversationId: string;
  text: string;
  mentions?: string[];
  replyTo?: string | null;
  attachmentIds?: string[];
  voiceMode?: boolean;
  client?: { id: string; name: string };
  messageId: string;
  precedingMessages?: PendingPrecedingPayload[];
}

export interface PendingPrecedingPayload {
  text: string;
  mentions?: string[];
  replyTo?: string | null;
  attachmentIds?: string[];
  voiceMode?: boolean;
  client?: { id: string; name: string };
  messageId?: string;
}

export type PendingSendResult = { ok: true } | { ok: false; code: string | undefined };

/** Composer 注入的共享草稿发送通道（owner 合并发送；keepLocalDraft 在调用时判定）。 */
export type PendingDraftTransport = (payload: PendingSendPayload) => Promise<PendingSendResult>;

export interface EnqueuePendingInput {
  source: SourceId;
  conversationId: string;
  text: string;
  mentions: string[];
  replyTo: string | null;
  client: { id: string; name: string } | null;
  uploads: TakenUpload[];
  restore: PendingSendRestore;
  /** 首次投递优先走的共享草稿通道；null = 直接 messages.send。 */
  draftSend?: PendingDraftTransport | null;
  /** 投递成功后的回调（ChatSession 用它把返回的真实消息立即并入视图）。 */
  onCommitted?: ((message: Message | null) => void) | null;
  /** INVALID_INPUT 且带附件时的判因回调（复用 Composer 的 attachments.status 判因）。 */
  inspectAttachments?: ((attachmentIds: string[]) => Promise<AttachmentIssue>) | null;
  /** 共享草稿通道不可用退回 messages.send 直发成功后的草稿清理回调（尽力而为）。 */
  onDirectFallback?: (() => void | Promise<void>) | null;
  voiceMode?: boolean;
}

export interface WithdrawnPending {
  pending: PendingSend;
  /** 附件 key → 原始文件（有则用于撤回后重新上传 / 恢复 chip）。 */
  files: Map<string, File>;
}

interface PendingRuntime {
  waits: Map<string, Promise<string | null>>;
  files: Map<string, File>;
  /** 待发附件在入队时的预览 URL（清理时统一 revoke，含条目已被事件对账移走的情况）。 */
  ownedPreviewUrls: string[];
  draftSend: PendingDraftTransport | null;
  onCommitted: ((message: Message | null) => void) | null;
  inspectAttachments: ((attachmentIds: string[]) => Promise<AttachmentIssue>) | null;
  onDirectFallback: (() => void | Promise<void>) | null;
}

function pendingLocalId(): string {
  return `ps_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function errorCodeOf(error: unknown): string | undefined {
  return (error as { code?: string } | undefined)?.code;
}

async function fileToBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  for (let index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]!);
  }
  return btoa(binary);
}

export class PendingSendsStore {
  #items = $state<PendingSend[]>([]);
  // 运行时上下文（上传任务 / 文件 / 通道回调）：非响应式，不入 UI 派生。
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 仅供投递队列读取的运行时表。
  #runtime = new Map<string, PendingRuntime>();
  // 每会话一条串行投递队列（保证同会话内先入队的消息先落库）。
  // eslint-disable-next-line svelte/prefer-svelte-reactivity
  #queues = new Map<string, Promise<void>>();

  /** 某会话的待发消息（按创建顺序）。 */
  list(source: SourceId, conversationId: string): PendingSend[] {
    return this.#items.filter(
      (item) => item.source === source && item.conversationId === conversationId,
    );
  }

  listDisplay(source: SourceId, conversationId: string): DisplayMessage[] {
    return this.list(source, conversationId).map(pendingToDisplayMessage);
  }

  get(localId: string): PendingSend | null {
    return this.#items.find((item) => item.localId === localId) ?? null;
  }

  /**
   * 乐观入队：同步插入待发条目并排入后台投递队列。同会话里更早的失败待发消息
   * 立即切回成功态（`sending`）——本次新消息投递时会把它们作为 `precedingMessages`
   * 一并提交，失败则一起回退失败态。
   */
  enqueue(input: EnqueuePendingInput): string {
    const localId = pendingLocalId();
    const messageId = newId('msg');
    const attachments = input.uploads.map((entry) => ({ ...entry.upload }));
    const entry: PendingSend = {
      localId,
      messageId,
      source: input.source,
      conversationId: input.conversationId,
      text: input.text,
      mentions: [...input.mentions],
      replyTo: input.replyTo,
      voiceMode: input.voiceMode === true,
      client: input.client,
      attachments,
      state: 'sending',
      errorCode: null,
      createdAt: Date.now(),
      restore: input.restore,
    };
    // 运行时上下文表：非响应式，仅供后台投递任务读取，不参与 UI 派生。
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const waits = new Map<string, Promise<string | null>>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const files = new Map<string, File>();
    const ownedPreviewUrls: string[] = [];
    for (const taken of input.uploads) {
      waits.set(taken.upload.key, taken.wait);
      if (taken.file !== null) files.set(taken.upload.key, taken.file);
      if (taken.upload.ownsPreviewUrl && taken.upload.previewUrl !== null) {
        ownedPreviewUrls.push(taken.upload.previewUrl);
      }
    }
    this.#runtime.set(localId, {
      waits,
      files,
      ownedPreviewUrls,
      draftSend: input.draftSend ?? null,
      onCommitted: input.onCommitted ?? null,
      inspectAttachments: input.inspectAttachments ?? null,
      onDirectFallback: input.onDirectFallback ?? null,
    });
    // 摘空（正文与附件皆空）的失败条目无可发送内容：不随新消息携带、不占 20 条
    // 名额、保持 failed 与原错误码（否则整批会被服务端以 INVALID_INPUT 拒绝）。
    const earlierFailed = this.#items.filter(
      (item) =>
        item.source === input.source &&
        item.conversationId === input.conversationId &&
        item.state === 'failed' &&
        hasSendableContent(item),
    );
    const flushableFailed = earlierFailed.slice(-MAX_PRECEDING_PENDING_MESSAGES);
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 行内临时集合。
    const flushableIds = new Set(flushableFailed.map((failed) => failed.localId));
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 行内临时集合。
    const overflowIds = new Set(
      earlierFailed
        .slice(0, Math.max(0, earlierFailed.length - MAX_PRECEDING_PENDING_MESSAGES))
        .map((failed) => failed.localId),
    );
    if (earlierFailed.length > 0) {
      this.#items = this.#items.map((item) => {
        if (flushableIds.has(item.localId)) {
          return { ...item, state: 'sending' as const, errorCode: null };
        }
        if (overflowIds.has(item.localId)) {
          return { ...item, errorCode: PENDING_PRECEDING_LIMIT_CODE };
        }
        return item;
      });
    }
    this.#items = [...this.#items, entry];
    this.#enqueueTask(localId, { flushPreceding: true, allowReupload: false });
    return localId;
  }

  /**
   * 重试一条失败待发消息（只重发它自己，不带上更早的失败消息）。失效附件被
   * 摘掉且没有正文的条目已无可发送内容：直接拒绝，避免不可恢复的无限重试。
   */
  retry(localId: string): boolean {
    const entry = this.get(localId);
    if (entry === null || entry.state !== 'failed') return false;
    if (!hasSendableContent(entry)) return false;
    this.#items = this.#items.map((item) =>
      item.localId === localId ? { ...item, state: 'sending' as const, errorCode: null } : item,
    );
    this.#enqueueTask(localId, { flushPreceding: false, allowReupload: true });
    return true;
  }

  /**
   * 撤回一条失败待发消息：从待发集合移除并交回恢复信息（预览 URL 所有权转交
   * 调用方，不 revoke）。待发消息从未落库，移除后就不会出现在列表与上下文里。
   */
  withdraw(localId: string): WithdrawnPending | null {
    const entry = this.get(localId);
    if (entry === null || entry.state !== 'failed') return null;
    const runtime = this.#runtime.get(localId);
    // 交回给 Composer 的原始文件表（一次性拷贝，非响应式）。
    // eslint-disable-next-line svelte/prefer-svelte-reactivity
    const files = new Map(runtime?.files ?? []);
    this.#items = this.#items.filter((item) => item.localId !== localId);
    this.#runtime.delete(localId);
    return { pending: entry, files };
  }

  /**
   * 真实消息到达（`message.created`）时按预生成消息 id 对账：移除对应的待发
   * 条目，让列表从占位条目无缝切到已落库消息（不靠内容匹配）。返回是否命中。
   */
  resolveByMessageId(source: SourceId, conversationId: string, messageId: string): boolean {
    const match = this.#items.find(
      (item) =>
        item.source === source &&
        item.conversationId === conversationId &&
        item.messageId === messageId,
    );
    if (match === undefined) return false;
    this.#items = this.#items.filter((item) => item.localId !== match.localId);
    this.#dropRuntime(match.localId);
    return true;
  }

  /** 更新一条待发消息的附件（上传落定 / 重传结果），仅更新仍存在的条目。 */
  #patchAttachment(localId: string, key: string, patch: Partial<PendingSendAttachment>): void {
    if (this.get(localId) === null) return;
    this.#items = this.#items.map((item) =>
      item.localId === localId
        ? {
            ...item,
            attachments: item.attachments.map((attachment) =>
              attachment.key === key ? { ...attachment, ...patch } : attachment,
            ),
          }
        : item,
    );
  }

  #markFailed(localId: string, code: string | undefined): void {
    if (this.get(localId) === null) return;
    this.#items = this.#items.map((item) =>
      item.localId === localId
        ? { ...item, state: 'failed' as const, errorCode: code ?? null }
        : item,
    );
  }

  /**
   * 整批投递失败收尾：INVALID_INPUT 且带附件时先判因，把失效 / 已被占用的附件
   * 从待发条目上摘掉并换成对应的具体失败原因（missing / sent）；否则按原错误码
   * 标记整批失败。判因失败或没有命中失效附件时按通用错误处理。
   */
  async #failBatch(
    batchIds: string[],
    code: string | undefined,
    inspect: ((attachmentIds: string[]) => Promise<AttachmentIssue>) | null,
  ): Promise<void> {
    if (code === 'INVALID_INPUT' && inspect !== null) {
      // 待发条目在并发撤回 / 对账后可能已消失：统一按当时的快照取附件 id。
      const attachmentIds: string[] = [];
      for (const id of batchIds) {
        const item = this.get(id);
        if (item === null) continue;
        for (const attachment of item.attachments) {
          if (attachment.attachmentId !== null) attachmentIds.push(attachment.attachmentId);
        }
      }
      if (attachmentIds.length > 0) {
        let issue: AttachmentIssue | null = null;
        try {
          issue = await inspect(attachmentIds);
        } catch {
          // 判不出就按通用错误处理。
        }
        if (issue !== null && (issue.missing.length > 0 || issue.sent.length > 0)) {
          // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 行内临时集合。
          const missing = new Set(issue.missing);
          // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 行内临时集合。
          const sent = new Set(issue.sent);
          // 被摘除的附件按原因汇总提示（Toast 与行内失败原因并存）。
          const removedMissing: string[] = [];
          const removedSent: string[] = [];
          for (const id of batchIds) {
            const current = this.get(id);
            if (current === null) continue;
            const removed: PendingSendAttachment[] = [];
            const kept = current.attachments.filter((attachment) => {
              const bad =
                attachment.attachmentId !== null &&
                (missing.has(attachment.attachmentId) || sent.has(attachment.attachmentId));
              if (bad) removed.push(attachment);
              return !bad;
            });
            if (removed.length === 0) {
              this.#markFailed(current.localId, code);
              continue;
            }
            const runtime = this.#runtime.get(current.localId);
            if (runtime !== undefined) {
              for (const attachment of removed) {
                runtime.files.delete(attachment.key);
                runtime.waits.delete(attachment.key);
                if (
                  attachment.previewUrl !== null &&
                  runtime.ownedPreviewUrls.includes(attachment.previewUrl)
                ) {
                  if (attachment.ownsPreviewUrl) URL.revokeObjectURL(attachment.previewUrl);
                  runtime.ownedPreviewUrls = runtime.ownedPreviewUrls.filter(
                    (url) => url !== attachment.previewUrl,
                  );
                }
              }
            }
            this.#items = this.#items.map((item) =>
              item.localId === current.localId ? { ...item, attachments: kept } : item,
            );
            const hasSent = removed.some(
              (attachment) => attachment.attachmentId !== null && sent.has(attachment.attachmentId),
            );
            for (const attachment of removed) {
              if (attachment.attachmentId !== null && sent.has(attachment.attachmentId)) {
                removedSent.push(attachment.fileName);
              } else {
                removedMissing.push(attachment.fileName);
              }
            }
            this.#markFailed(
              current.localId,
              hasSent ? ATTACHMENT_ALREADY_SENT_CODE : ATTACHMENT_MISSING_CODE,
            );
          }
          if (removedSent.length > 0) {
            toast.info(
              t('chats.pending.attachmentRemovedSent', {
                names: removedSent.join(listSeparator()),
              }),
            );
          }
          if (removedMissing.length > 0) {
            toast.info(
              t('chats.pending.attachmentRemovedMissing', {
                names: removedMissing.join(listSeparator()),
              }),
            );
          }
          return;
        }
      }
    }
    for (const id of batchIds) this.#markFailed(id, code);
  }

  #enqueueTask(
    localId: string,
    options: { flushPreceding: boolean; allowReupload: boolean },
  ): void {
    const entry = this.get(localId);
    if (entry === null) return;
    const key = `${entry.source}::${entry.conversationId}`;
    const previous = this.#queues.get(key) ?? Promise.resolve();
    const task = previous
      .catch(() => undefined)
      .then(() => this.#deliver(localId, options.flushPreceding, options.allowReupload));
    this.#queues.set(key, task);
    void task.finally(() => {
      if (this.#queues.get(key) === task) this.#queues.delete(key);
    });
  }

  /** 后台投递一条待发消息（已在会话队列里串行执行）。 */
  async #deliver(localId: string, flushPreceding: boolean, allowReupload: boolean): Promise<void> {
    const entry = this.get(localId);
    const runtime = this.#runtime.get(localId);
    if (entry === null || runtime === undefined) return;
    const { source, conversationId } = entry;

    // 1. 本条附件上传落定（首次投递不重传；重试时对失败附件按原文件重传；
    //    仍拿不到附件 id 则本条判失败）。
    const mainIds = await this.#ensureUploads(localId, { allowReupload });
    if (this.get(localId) === null) return;
    if (mainIds === null) {
      this.#markFailed(localId, ATTACHMENT_UPLOAD_FAILED_CODE);
      this.#failFlushedEarlier(localId, ATTACHMENT_UPLOAD_FAILED_CODE);
      return;
    }

    // 2. 新消息：带上同会话更早的未解决待发条目（失败 / 已在入队时切成功态）。
    const preceding: Array<{
      localId: string;
      messageId: string;
      text: string;
      mentions: string[];
      replyTo: string | null;
      voiceMode: boolean;
      client: { id: string; name: string } | null;
      attachmentIds: string[];
    }> = [];
    if (flushPreceding) {
      const all = this.#items.filter(
        (item) => item.source === source && item.conversationId === conversationId,
      );
      const mainIndex = all.findIndex((item) => item.localId === localId);
      // 空条目（失效附件被摘空且无正文）不进 preceding，保持 failed 与原错误码。
      const earlierAll = mainIndex > 0 ? all.slice(0, mainIndex).filter(hasSendableContent) : [];
      const earlier = earlierAll.slice(-MAX_PRECEDING_PENDING_MESSAGES);
      // eslint-disable-next-line svelte/prefer-svelte-reactivity -- 行内临时集合。
      const overflowIds = new Set(
        earlierAll
          .slice(0, Math.max(0, earlierAll.length - MAX_PRECEDING_PENDING_MESSAGES))
          .map((item) => item.localId),
      );
      if (overflowIds.size > 0) {
        this.#items = this.#items.map((item) =>
          overflowIds.has(item.localId)
            ? {
                ...item,
                state: 'failed' as const,
                errorCode: PENDING_PRECEDING_LIMIT_CODE,
              }
            : item,
        );
      }
      for (const prior of earlier) {
        const priorIds = await this.#ensureUploads(prior.localId, { allowReupload: true });
        if (this.get(localId) === null) return;
        if (priorIds === null) {
          // 这条旧消息的附件仍传不上去：不随本批提交，回到失败态留待用户处理。
          this.#markFailed(prior.localId, ATTACHMENT_UPLOAD_FAILED_CODE);
          continue;
        }
        preceding.push({
          localId: prior.localId,
          messageId: prior.messageId,
          text: prior.text,
          mentions: prior.mentions,
          replyTo: prior.replyTo,
          voiceMode: prior.voiceMode,
          client: prior.client,
          attachmentIds: priorIds,
        });
      }
    }

    // 3. 组装发送载荷。
    const payload: PendingSendPayload = {
      conversationId,
      text: entry.text,
      ...(entry.mentions.length > 0 ? { mentions: entry.mentions } : {}),
      ...(entry.replyTo !== null ? { replyTo: entry.replyTo } : {}),
      ...(mainIds.length > 0 ? { attachmentIds: mainIds } : {}),
      ...(entry.voiceMode ? { voiceMode: true } : {}),
      ...(entry.client !== null ? { client: entry.client } : {}),
      messageId: entry.messageId,
      ...(preceding.length > 0
        ? {
            precedingMessages: preceding.map((prior) => ({
              text: prior.text,
              ...(prior.mentions.length > 0 ? { mentions: prior.mentions } : {}),
              ...(prior.replyTo !== null ? { replyTo: prior.replyTo } : {}),
              ...(prior.attachmentIds.length > 0 ? { attachmentIds: prior.attachmentIds } : {}),
              ...(prior.voiceMode ? { voiceMode: true } : {}),
              ...(prior.client !== null ? { client: prior.client } : {}),
              messageId: prior.messageId,
            })),
          }
        : {}),
    };

    // 4. 投递：首次优先走共享草稿通道；通道不可用（切会话 / 草稿被接管 / 过期）
    //    时退回 messages.send 直发。
    let outcome: { ok: true; message?: Message } | { ok: false; code: string | undefined } | null =
      null;
    let fellBackToDirect = false;
    if (runtime.draftSend !== null) {
      try {
        const draftResult = await runtime.draftSend(payload);
        if (draftResult.ok) outcome = { ok: true };
        else if (draftResult.code === 'DRAFT_NOT_OWNER' || draftResult.code === 'DRAFT_STALE') {
          outcome = null;
          fellBackToDirect = true;
        } else outcome = { ok: false, code: draftResult.code };
      } catch (error) {
        outcome = { ok: false, code: errorCodeOf(error) };
      }
    }
    if (outcome === null) {
      outcome = await this.#sendDirect(source, payload);
    }
    const batchIds = [localId, ...preceding.map((prior) => prior.localId)];

    if (outcome.ok === true) {
      // 5. 成功：清掉批次里的全部待发条目（事件可能已按 messageId 先对账移走）。
      for (const id of batchIds) {
        this.#removeResolved(id);
      }
      if (fellBackToDirect && runtime.onDirectFallback !== null) {
        try {
          void Promise.resolve(runtime.onDirectFallback()).catch(() => undefined);
        } catch {
          // 草稿清理是尽力而为，失败不打扰发送结果。
        }
      }
      runtime.onCommitted?.(outcome.message ?? null);
      return;
    }

    // 6. 失败：本条与随本次一起提交的旧失败消息都回到失败态（已撤回的不在）；
    //    INVALID_INPUT 且带附件时先判因，摘掉失效附件并给出可区分的失败原因。
    await this.#failBatch(batchIds, outcome.code, runtime.inspectAttachments);
  }

  /** 入队时把旧失败消息切成了 sending，但本条在附件阶段就失败了：把它们退回失败态。 */
  #failFlushedEarlier(localId: string, code: string | undefined): void {
    const entry = this.get(localId);
    if (entry === null) return;
    const all = this.#items.filter(
      (item) => item.source === entry.source && item.conversationId === entry.conversationId,
    );
    const mainIndex = all.findIndex((item) => item.localId === localId);
    for (const prior of mainIndex > 0 ? all.slice(0, mainIndex) : []) {
      if (prior.state === 'sending') this.#markFailed(prior.localId, code);
    }
  }

  /**
   * 确保一条待发消息的附件都有 attachmentId：先在途上传任务落定；允许重传
   * （重试 / 重放旧失败消息）时对缺 id 且有原始文件的附件重传。有附件仍拿不到
   * id 则返回 null。
   */
  async #ensureUploads(
    localId: string,
    options: { allowReupload: boolean },
  ): Promise<string[] | null> {
    const runtime = this.#runtime.get(localId);
    if (runtime === undefined) return null;
    const entry = this.get(localId);
    if (entry === null) return null;
    for (const attachment of entry.attachments) {
      if (attachment.attachmentId !== null && attachment.uploadState !== 'error') continue;
      const wait = runtime.waits.get(attachment.key);
      if (wait !== undefined && attachment.uploadState === 'uploading') {
        const uploadedId = await wait.catch(() => null);
        if (uploadedId !== null) {
          this.#patchAttachment(localId, attachment.key, {
            attachmentId: uploadedId,
            uploadState: 'ready',
          });
          continue;
        }
        this.#patchAttachment(localId, attachment.key, { uploadState: 'error' });
      }
    }
    const current = this.get(localId);
    if (current === null) return null;
    for (const attachment of current.attachments) {
      if (attachment.attachmentId !== null) continue;
      if (!options.allowReupload) return null;
      const file = runtime.files.get(attachment.key);
      if (file === undefined) return null;
      const uploaded = await this.#uploadAttachment(
        current.source,
        current.conversationId,
        attachment,
        file,
      );
      if (uploaded === null) {
        this.#patchAttachment(localId, attachment.key, { uploadState: 'error' });
        return null;
      }
      this.#patchAttachment(localId, attachment.key, {
        attachmentId: uploaded,
        uploadState: 'ready',
      });
    }
    const latest = this.get(localId);
    if (latest === null) return null;
    const ids: string[] = [];
    for (const attachment of latest.attachments) {
      if (attachment.attachmentId === null) return null;
      ids.push(attachment.attachmentId);
    }
    return ids;
  }

  async #uploadAttachment(
    source: SourceId,
    conversationId: string,
    attachment: PendingSendAttachment,
    file: File,
  ): Promise<string | null> {
    try {
      const bytesBase64 = await fileToBase64(file);
      const result = (await connections.get(source).call('attachments.upload', {
        conversationId,
        fileName: attachment.fileName,
        mime: attachment.mime,
        bytesBase64,
      })) as { attachment?: { id?: string } } | null;
      const id = result?.attachment?.id;
      return typeof id === 'string' && id.length > 0 ? id : null;
    } catch {
      return null;
    }
  }

  async #sendDirect(
    source: SourceId,
    payload: PendingSendPayload,
  ): Promise<{ ok: true; message?: Message } | { ok: false; code: string | undefined }> {
    try {
      const identity = source === 'local' ? null : connections.get(source).clientIdentity;
      const client =
        payload.client ??
        (identity !== null ? { id: identity.id, name: identity.name } : undefined);
      const result = (await connections.get(source).call('messages.send', {
        ...payload,
        ...(client !== undefined ? { client } : {}),
      })) as { message?: Message } | null;
      return {
        ok: true,
        ...(result?.message !== undefined ? { message: result.message } : {}),
      };
    } catch (error) {
      return { ok: false, code: errorCodeOf(error) };
    }
  }

  /** 成功落库后的待发条目移除 + 运行时清理（撤销本地预览 URL）。 */
  #removeResolved(localId: string): void {
    this.#items = this.#items.filter((item) => item.localId !== localId);
    this.#dropRuntime(localId);
  }

  /** 回收一条待发条目的运行时上下文并撤销其持有的本地预览 URL。 */
  #dropRuntime(localId: string): void {
    const runtime = this.#runtime.get(localId);
    if (runtime === undefined) return;
    this.#runtime.delete(localId);
    for (const url of runtime.ownedPreviewUrls) {
      URL.revokeObjectURL(url);
    }
  }
}

export const pendingSends = new PendingSendsStore();
