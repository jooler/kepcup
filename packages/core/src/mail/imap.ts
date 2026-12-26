import { ImapFlow } from 'imapflow';
import {
  MAIL_IDLE_REFRESH_MS,
  MAIL_IMAP_ID_NAME,
  MAIL_IMAP_ID_VERSION,
  mailSearchUidLowerBound,
} from '@kepcup/shared';
import { isMailLoopbackHost, mailPrivateHostsAllowed, resolveMailHost } from './hosts.js';
import {
  MAIL_FETCH_LITERAL_HARD_MAX_BYTES,
  MAIL_RESPONSE_FRAME_HEADROOM_BYTES,
  MAIL_SNIPPET_SOURCE_MAX_BYTES,
  mailHostNeedsImapId,
  parseMailSource,
  safeIsoDate,
  type FetchedMail,
  type MailFetchOptions,
  type MailFlagOp,
  type MailFolderInfo,
  type MailFlagsEntry,
  type MailImap,
  type MailMoveResult,
  type MailboxState,
  type MailImapOpenInput,
  type MailSearchQuery,
} from './message.js';

/**
 * imapflow 适配（D84；写操作见 D144）。
 *
 * - 连接前 resolveMailHost 钉死 IP，TLS SNI 仍用原主机名，避免 DNS 重绑定。
 * - `starttls` 设 doSTARTTLS=true，服务器不升级就失败，绝不落明文。
 * - IMAP ID（RFC 2971，`name=KepCup`）：库对广告了 ID 的服务器自己会发；网易系不广告却要求，这里补发。
 * - 连接级 `error` 事件在 open 时就接住，转给会话层；绝不让它变成未处理异常。
 * - list/search 用 UID 窗口，不跑 SEARCH ALL。
 * - SELECT 一律读写（EXAMINE 只读的会话里 STORE 会被静默丢旗标）；写命令全部 `{uid: true}`。
 */

export interface ImapflowConnectOptions {
  host: string;
  port: number;
  secure: boolean;
  doSTARTTLS?: boolean;
  servername?: string;
  auth: { user: string; pass: string };
  clientInfo: { name: string; version: string };
  logger: false;
  tls: { rejectUnauthorized: boolean };
  disableAutoIdle: true;
  disableCompression: true;
  maxIdleTime: number;
  /** 解析器层硬上限：服务器忽略 partial 回整封时，在字面量到达前拒收（LiteralTooLarge）。 */
  maxLiteralSize: number;
  /** 单条响应总字节上限（字面量 + 响应行 / 信封 / 标志）；必须高于 maxLiteralSize。 */
  maxResponseSize: number;
}

/** 纯函数，方便单测核对 ssl / starttls 不会落到明文。 */
export function buildImapflowConnectOptions(
  input: MailImapOpenInput,
  resolved: { dialHost: string; servername: string | null },
): ImapflowConnectOptions {
  const testLoopback = mailPrivateHostsAllowed() && isMailLoopbackHost(input.host);
  const base: ImapflowConnectOptions = {
    host: resolved.dialHost,
    port: input.port,
    secure: false,
    auth: { user: input.username, pass: input.password },
    clientInfo: { name: MAIL_IMAP_ID_NAME, version: MAIL_IMAP_ID_VERSION },
    logger: false,
    tls: { rejectUnauthorized: !testLoopback },
    disableAutoIdle: true,
    disableCompression: true,
    maxIdleTime: MAIL_IDLE_REFRESH_MS,
    // 原文硬上限：正好等于全文上限 + 1 字节探测位。再大的字面量（服务器忽略 partial 回整封）
    // 由 imapflow 在读到字面量前按声明长度拒收（连接随之失败、会话重连），不会无界占内存。
    maxLiteralSize: MAIL_FETCH_LITERAL_HARD_MAX_BYTES,
    maxResponseSize: MAIL_FETCH_LITERAL_HARD_MAX_BYTES + MAIL_RESPONSE_FRAME_HEADROOM_BYTES,
    ...(resolved.servername !== null ? { servername: resolved.servername } : {}),
  };
  if (testLoopback) {
    // 假服务器只有明文 TCP。
    return { ...base, secure: false, doSTARTTLS: false };
  }
  if (input.secure === 'ssl') {
    return { ...base, secure: true };
  }
  // starttls：必须升级，服务器不支持就失败（拒绝明文）。
  return { ...base, secure: false, doSTARTTLS: true };
}

export function createImapflowOpener(): (input: MailImapOpenInput) => Promise<MailImap> {
  return (input) => openImapflow(input);
}

export async function openImapflow(input: MailImapOpenInput): Promise<MailImap> {
  const resolved = await resolveMailHost(input.host);
  const options = buildImapflowConnectOptions(input, resolved);
  const client = new ImapFlow(options);
  // imapflow 在连接建立之后出的错（socket 复位、协议错、超时）只会 emit('error')；
  // 没有监听器就是未处理异常，直接带崩 core。必须在 connect 之前就挂上，且整个连接生命周期都不摘。
  const mail = new ImapflowMail(client);
  try {
    await client.connect();
    await sendImapIdIfNeeded(client, input);
  } catch (error) {
    mail.dispose();
    client.close();
    throw error;
  }
  return mail;
}

/**
 * 网易系（163/126/yeah.net/188）的 CAPABILITY 不广告 ID，却要求 SELECT 前见过 ID；库只在广告了
 * ID 时才发，所以这里补一次。其余服务器不需要：已广告 ID 的，库在登录前后已经发过；
 * 不支持 ID 的（Courier、hMailServer、部分 Exchange）收到会回 BAD，甚至断连——所以不强发。
 * 强发的这一次也吞掉 NO/BAD：服务器不吃就算了，能不能登录由后面的 SELECT 决定。
 */
async function sendImapIdIfNeeded(client: ImapFlow, input: MailImapOpenInput): Promise<void> {
  const force = input.forceId ?? mailHostNeedsImapId(input.host);
  if (!force || client.capabilities.has('ID')) return;
  // 库的 ID 命令以 capabilities 里有 ID 为前提，临时置位，发完还原，不把假能力暴露给调用方。
  client.capabilities.set('ID', true);
  try {
    await (
      client as ImapFlow & {
        run(command: string, info: { name: string; version: string }): Promise<unknown>;
      }
    ).run('ID', { name: MAIL_IMAP_ID_NAME, version: MAIL_IMAP_ID_VERSION });
  } catch {
    // BAD / NO：忽略。
  } finally {
    client.capabilities.delete('ID');
  }
}

class ImapflowMail implements MailImap {
  #closed = false;
  /** 已走过强关：在飞命令被同步 reject，后续不再处理取回的消息。 */
  #forceClosed = false;
  #failure: Error | null = null;
  readonly #errorListeners = new Set<(error: Error) => void>();
  readonly #handleError = (error: unknown): void => {
    const failure = error instanceof Error ? error : new Error(String(error));
    this.#failure ??= failure;
    for (const listener of [...this.#errorListeners]) {
      try {
        listener(failure);
      } catch {
        // 订阅方的异常不能再冒出来。
      }
    }
  };

  constructor(private readonly client: ImapFlow) {
    client.on('error', this.#handleError);
  }

  get capabilities(): readonly string[] {
    return [...this.client.capabilities.keys()];
  }

  onError(listener: (error: Error) => void): () => void {
    if (this.#closed) return () => undefined;
    this.#errorListeners.add(listener);
    const early = this.#failure;
    // 订阅之前已经出过错（open 与订阅之间的间隙）：补发一次，别漏。
    if (early !== null) queueMicrotask(() => this.#errorListeners.has(listener) && listener(early));
    return () => {
      this.#errorListeners.delete(listener);
    };
  }

  /** 订阅方清空。库自己的 error 处理器保留：关闭过程中库仍可能 emit，没人接就会崩进程。 */
  dispose(): void {
    this.#errorListeners.clear();
  }

  async selectInbox(): Promise<MailboxState> {
    return await this.select('INBOX');
  }

  async select(path: string): Promise<MailboxState> {
    const mailbox = await this.client.mailboxOpen(path);
    // mailbox.unseen 是 SELECT 的 [UNSEEN n]——第一封未读的序号，不是数量；数量要用 STATUS。
    const unseen = await this.client
      .status(path, { unseen: true })
      .then((status) => (status && typeof status.unseen === 'number' ? status.unseen : null))
      // 个别服务器不允许对已选中的邮箱 STATUS：未读数未知，不影响收信。
      .catch(() => null);
    const validity = mailbox.uidValidity === undefined ? null : Number(mailbox.uidValidity);
    return {
      uidNext: mailbox.uidNext ?? 1,
      uidValidity: validity !== null && Number.isSafeInteger(validity) && validity > 0 ? validity : null,
      unseen,
    };
  }

  selectedPath(): string | null {
    const mailbox = this.client.mailbox;
    return typeof mailbox === 'object' && mailbox !== null ? mailbox.path : null;
  }

  async search(query: MailSearchQuery): Promise<number[]> {
    const mailbox = this.client.mailbox;
    const uidNext =
      typeof mailbox === 'object' && mailbox !== null ? (mailbox.uidNext ?? 1) : 1;
    const lower = mailSearchUidLowerBound(uidNext, {
      ...(query.minUid !== undefined ? { minUid: query.minUid } : {}),
    });
    const criteria: Record<string, unknown> = {
      uid: `${lower}:*`,
    };
    if (query.unseen === true) criteria.seen = false;
    if (query.keyword) criteria.keyword = query.keyword;
    if (query.from) criteria.from = query.from;
    if (query.to) criteria.to = query.to;
    if (query.subject) criteria.subject = query.subject;
    if (query.since) criteria.since = new Date(`${query.since}T00:00:00Z`);
    const found = await this.client.search(criteria, { uid: true });
    const uids = Array.isArray(found) ? found : [];
    return uids.filter((uid) => Number.isInteger(uid) && uid > 0);
  }

  async fetch(
    uids: number[],
    withSource: boolean,
    sourceMaxBytes = MAIL_SNIPPET_SOURCE_MAX_BYTES,
    options?: MailFetchOptions,
  ): Promise<FetchedMail[]> {
    if (uids.length === 0) return [];
    const maxBytes = Math.max(1, Math.floor(sourceMaxBytes));
    // 多请求 1 字节：服务器遵循 partial 时，收到 maxBytes+1 字节才说明原文确实超限；
    // 正好等于上限的原文只回 maxBytes 字节，不会被误判成截断。
    const query = {
      uid: true,
      envelope: true,
      flags: true,
      internalDate: true,
      ...(withSource ? { source: { start: 0, maxLength: maxBytes + 1 } } : {}),
    };
    const parseTruncated = options?.parseTruncated ?? true;
    const cancelled = (): boolean => this.#forceClosed;
    const out: FetchedMail[] = [];
    try {
      for await (const message of this.client.fetch(uids, query, { uid: true })) {
        // 已取消（强关）：不再处理后续消息，更不继续 MIME 解析。
        if (cancelled()) break;
        // 单封信解析不了不能拖垮整批：降级成信封（或空壳），让调用方的 UID 游标照常越过它。
        try {
          const mail = await toFetchedMail(
            message,
            withSource,
            maxBytes,
            parseTruncated,
            cancelled,
          );
          if (mail === null) break;
          out.push(mail);
        } catch {
          out.push({ uid: message.uid, from: '', to: [], subject: '', date: '', text: '', attachments: [] });
        }
      }
    } catch (error) {
      if (cancelled()) return out;
      // 服务器忽略 partial、回整封且超过解析器硬上限：imapflow 在字面量到达前拒收（连接随之断开）。
      // 解析器错误只经连接的 error 事件上报，在飞 FETCH 拿到的通常是「连接已关闭」；
      // 所以同时看本连接记下的原始失败原因（#failure）。全文读取按「原文超限」语义返回占位结果
      // （不解析、不重读）；摘要批量抓取仍抛出走会话重连。
      // 这个语义只对单 UID 的全文请求成立（mail_read / mail_download_attachment 都是单 UID）：
      // 解析器硬上限是因为「这一封」原文超限，批量请求不能把整批都标成截断。
      if (
        uids.length === 1 &&
        withSource &&
        !parseTruncated &&
        (isSourceTooLargeError(error) || isSourceTooLargeError(this.#failure))
      ) {
        return [truncatedMail(uids[0]!)];
      }
      throw error;
    }
    return out;
  }

  async fetchSource(
    uid: number,
    maxBytes: number,
  ): Promise<{ source: Buffer; truncated: boolean } | null> {
    const limit = Math.max(1, Math.floor(maxBytes));
    if (this.#forceClosed) return null;
    try {
      for await (const message of this.client.fetch(
        [uid],
        // 同 fetch：多要 1 字节区分「正好上限」与「超限」。
        { uid: true, source: { start: 0, maxLength: limit + 1 } },
        { uid: true },
      )) {
        if (this.#forceClosed) return null;
        // 找到了这封邮件：source 缺失 / 空只说明没有原文（空邮件或服务器没回 BODY[]），
        // 不再伪装成「UID 不存在」（null 仅在没有任何行匹配时返回）。
        if (!message.source) return { source: Buffer.alloc(0), truncated: false };
        const source = Buffer.isBuffer(message.source) ? message.source : Buffer.from(message.source);
        if (source.length > limit) return { source: Buffer.alloc(0), truncated: true };
        return { source, truncated: false };
      }
      return null;
    } catch (error) {
      if (this.#forceClosed) return null;
      if (isSourceTooLargeError(error) || isSourceTooLargeError(this.#failure)) {
        return { source: Buffer.alloc(0), truncated: true };
      }
      throw error;
    }
  }

  async fetchFlags(uids: number[]): Promise<MailFlagsEntry[]> {
    if (uids.length === 0) return [];
    const out: MailFlagsEntry[] = [];
    for await (const message of this.client.fetch(uids, { uid: true, flags: true }, { uid: true })) {
      out.push({ uid: message.uid, flags: message.flags ? [...message.flags] : [] });
    }
    return out;
  }

  async storeFlags(uids: number[], op: MailFlagOp, flags: string[]): Promise<boolean> {
    if (uids.length === 0) return true;
    const options = { uid: true };
    if (op === 'add') return await this.client.messageFlagsAdd(uids, flags, options);
    if (op === 'remove') return await this.client.messageFlagsRemove(uids, flags, options);
    return await this.client.messageFlagsSet(uids, flags, options);
  }

  async move(uids: number[], destination: string): Promise<MailMoveResult> {
    if (uids.length === 0) return { uidMap: null };
    const result = await this.client.messageMove(uids, destination, { uid: true });
    if (result === false) return { uidMap: null };
    const map: Record<number, number> = {};
    if (result.uidMap instanceof Map) {
      for (const [source, target] of result.uidMap) map[source] = target;
    }
    return { uidMap: Object.keys(map).length > 0 ? map : null };
  }

  async append(path: string, source: Buffer, flags: string[]): Promise<number | null> {
    const result = await this.client.append(path, source, flags);
    if (result === false || typeof result.uid !== 'number') return null;
    return result.uid;
  }

  async deleteMessages(uids: number[]): Promise<boolean> {
    if (uids.length === 0) return true;
    // 库的 messageDelete = STORE \Deleted + UID EXPUNGE（UIDPLUS）/ 普通 EXPUNGE（否则，
    // 全箱范围——调用方必须已经确认 UIDPLUS）。返回 false = \Deleted 都被服务器拒了。
    return await this.client.messageDelete(uids, { uid: true });
  }

  async listFolders(): Promise<MailFolderInfo[]> {
    const listed = await this.client.list();
    return listed
      .filter((entry) => typeof entry.path === 'string')
      .map((entry) => ({
        path: entry.path,
        name: entry.name ?? entry.path,
        specialUse: entry.specialUse ?? null,
        delimiter: entry.delimiter ?? null,
        selectable: !entry.flags.has('\\Noselect'),
      }));
  }

  async createFolder(path: string): Promise<{ created: boolean }> {
    const result = await this.client.mailboxCreate(path);
    return { created: result.created === true };
  }

  async renameFolder(path: string, newPath: string): Promise<void> {
    await this.client.mailboxRename(path, newPath);
  }

  async deleteFolder(path: string): Promise<void> {
    await this.client.mailboxDelete(path);
  }

  async idle(signal: AbortSignal): Promise<'exists' | 'timeout' | 'close'> {
    if (signal.aborted) return 'timeout';
    return await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value: 'exists' | 'timeout' | 'close') => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        this.client.off('exists', onExists);
        this.client.off('close', onClose);
        resolve(value);
      };
      const breakIdle = () => {
        if (!this.#closed) void this.client.noop().catch(() => undefined);
      };
      const onExists = () => breakIdle();
      const onClose = () => finish('close');
      const onAbort = () => breakIdle();
      const timer = setTimeout(onAbort, MAIL_IDLE_REFRESH_MS);
      signal.addEventListener('abort', onAbort);
      this.client.on('exists', onExists);
      this.client.on('close', onClose);
      // 等库里的 IDLE 真正结束再返回。提前 resolve 会让下一条 FETCH 撞上还没 DONE 的连接。
      this.client.idle().then(
        () => finish(signal.aborted ? 'timeout' : 'exists'),
        (error: unknown) => {
          if (signal.aborted) {
            finish('timeout');
            return;
          }
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener('abort', onAbort);
          this.client.off('exists', onExists);
          this.client.off('close', onClose);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  async noop(): Promise<void> {
    await this.client.noop();
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.dispose();
    try {
      await this.client.logout();
    } catch {
      this.client.close();
    }
  }

  abort(): void {
    if (this.#forceClosed) return;
    this.#forceClosed = true;
    this.#closed = true;
    this.dispose();
    // imapflow 的 close() 是同步的：closeRequests() 立即 reject 在飞命令并清队列，
    // 不经过 LOGOUT（那会排在未返回的 FETCH 后面，最长等 10 秒兜底）。
    this.client.close();
  }
}

type FetchedMessage = Exclude<Awaited<ReturnType<ImapFlow['fetchOne']>>, false | undefined>;

function isSourceTooLargeError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'LiteralTooLarge' || code === 'ResponseTooLarge';
}

function truncatedMail(uid: number): FetchedMail {
  return {
    uid,
    from: '',
    to: [],
    subject: '',
    date: '',
    text: '',
    attachments: [],
    sourceTruncated: true,
  };
}

async function toFetchedMail(
  message: FetchedMessage,
  withSource: boolean,
  sourceMaxBytes: number,
  parseTruncated: boolean,
  cancelled: () => boolean,
): Promise<FetchedMail | null> {
  if (cancelled()) return null;
  let parsed: Awaited<ReturnType<typeof parseMailSource>> | null = null;
  let sourceTruncated = false;
  if (withSource && message.source) {
    const source = Buffer.isBuffer(message.source)
      ? message.source
      : Buffer.from(message.source);
    // 请求的是 maxBytes + 1 字节：收到超过 maxBytes 才说明原文超限（服务器忽略 partial
    // 回整封时也会超过）；超限原文不进入 MIME 解码（parseTruncated=false），避免解析内存峰值。
    sourceTruncated = source.length > sourceMaxBytes;
    if (!sourceTruncated || parseTruncated) {
      if (cancelled()) return null;
      try {
        parsed = await parseMailSource(source);
      } catch {
        parsed = null;
      }
      if (cancelled()) return null;
    }
  }
  const envelope = message.envelope;
  return {
    uid: message.uid,
    from: parsed?.from || envelopeFrom(envelope),
    to: parsed?.to ?? [],
    subject: parsed?.subject || envelope?.subject || '',
    // Date 头不可解析时 imapflow 把 envelope.date 留成原始字符串（mailparser 则悄悄换成「现在」）：
    // 信封日期有效就用它，否则用服务器的 INTERNALDATE，最后才用正文解析出的日期。
    date: safeIsoDate(envelope?.date) || safeIsoDate(message.internalDate) || parsed?.date || '',
    text: parsed?.text ?? '',
    attachments: parsed?.attachments ?? [],
    ...(message.flags !== undefined ? { flags: [...message.flags] } : {}),
    ...(sourceTruncated ? { sourceTruncated: true } : {}),
  };
}

function envelopeFrom(envelope: { from?: Array<{ name?: string; address?: string }> } | undefined): string {
  const first = envelope?.from?.[0];
  if (!first) return '';
  if (first.name && first.address) return `${first.name} <${first.address}>`;
  return first.address ?? first.name ?? '';
}
