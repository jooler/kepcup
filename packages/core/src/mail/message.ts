import { simpleParser, type Attachment } from 'mailparser';
import { AppError, MAIL_SNIPPET_MAX_CHARS } from '@kepcup/shared';
import { stripEmbeddedDataUris } from '../infra/redact.js';

/**
 * 抓取原文的上限。摘要（到达提醒）只取前 512KB 的正文文本；mail_read 与附件下载
 * 取完整原文（上限 40MB），否则带附件的邮件在 512KB 处被截断——正文/附件清单残缺，
 * 附件内容不完整。
 *
 * 这些都是代码内常量，**不可配置**（避免用户调大后把内存耗尽）：
 * - 请求 partial 时多要 1 字节（`maxBytes + 1`）：收到 `> maxBytes` 才能判定「原文超限」，
 *   原文正好等于上限（如正好 40MB）不算截断；超限时不进入 MIME 解析（见 imap.ts）。
 * - IMAP 解析器的硬上限由连接配置给出（`maxLiteralSize = 40MB + 1`、
 *   `maxResponseSize = 40MB + 1MB`）：服务器忽略 partial 回整封时，在字面量到达前就拒收，
 *   不会把无界原文读进内存。
 * - 内存 / 耗时量级：单封原文实际读入 ≤ 40MB（+1 字节探测）；只有未超限的原文才交给
 *   mailparser 解码（峰值约为原文的若干倍）；每账号一条连接、命令经会话 gate 串行。
 *   耗时受连接套接字空闲超时（imapflow 默认 5 分钟）与调用方的 abort 信号约束——
 *   `mail_read` / `mail_download_attachment` 会把工具 ctx.signal 传进会话层，abort 时
 *   立即关闭该账号连接、释放 gate（会话主循环随后重连）。
 */
export const MAIL_SNIPPET_SOURCE_MAX_BYTES = 512 * 1024;
export const MAIL_FULL_SOURCE_MAX_BYTES = 40 * 1024 * 1024;
/** 单个附件下载上限（解码后的字节数）。 */
export const MAIL_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
/**
 * IMAP 解析器允许的单封原文硬上限：只要全文上限 + 1 字节探测位。
 * 服务器忽略 partial 回更大的字面量时，imapflow 在读到字面量之前就按声明长度拒收
 * （LiteralTooLarge）；非字面量部分（信封 / 标志 / 响应行）另给 {@link MAIL_RESPONSE_FRAME_HEADROOM_BYTES} 余量。
 */
export const MAIL_FETCH_LITERAL_HARD_MAX_BYTES = MAIL_FULL_SOURCE_MAX_BYTES + 1;
export const MAIL_RESPONSE_FRAME_HEADROOM_BYTES = 1024 * 1024;

/** 一封信交给会话层的形状。正文已抽成纯文本，附件只有元数据（内容按需下载）。 */
export interface FetchedMail {
  uid: number;
  from: string;
  to: string[];
  subject: string;
  date: string;
  text: string;
  attachments: MailAttachmentMeta[];
  /** 当前 flags（\Seen 等 + 自定义关键字）；服务器不给时缺省。 */
  flags?: string[];
  /** 原文超过抓取上限（被截断）：正文与附件清单可能不完整；超限原文不进入 MIME 解析。 */
  sourceTruncated?: boolean;
}

export interface MailAttachmentMeta {
  /** 1-based 编号（解析顺序），mail_read 列出、mail_download_attachment 按它引用。 */
  index: number;
  filename: string;
  contentType: string;
  size: number;
}

/** 带内容的附件（下载时用）。 */
export interface MailAttachmentContent extends MailAttachmentMeta {
  content: Buffer;
}

export interface MailSearchQuery {
  from?: string;
  to?: string;
  subject?: string;
  /** YYYY-MM-DD。 */
  since?: string;
  unseen?: boolean;
  /** 含本 UID。 */
  minUid?: number;
  /** 命中该关键字（自定义标签 / keyword）的邮件。 */
  keyword?: string;
}

/** SELECT INBOX 的结果。`unseen` 是未读邮件的数量（STATUS UNSEEN），不是 SELECT 里 [UNSEEN n] 的序号。 */
export interface MailboxState {
  uidNext: number;
  /** UIDVALIDITY；服务器不给时为 null。 */
  uidValidity: number | null;
  unseen: number | null;
}

/** 一封信当前的 flags：系统旗标（\Seen 等）加自定义关键字（标签）。 */
export interface MailFlagsEntry {
  uid: number;
  flags: string[];
}

/** LIST 出来的一个文件夹。specialUse 是 '\Drafts' 这类 special-use 旗标，识别不了为 null。 */
export interface MailFolderInfo {
  path: string;
  name: string;
  specialUse: string | null;
  delimiter: string | null;
  /** 服务器没标 \Noselect。 */
  selectable: boolean;
}

/** MOVE / COPY 的结果：UIDPLUS 服务器给的新旧 UID 对照；没有就 null（Bot 只知道信过去了）。 */
export interface MailMoveResult {
  uidMap: Record<number, number> | null;
}

/** STORE 的操作方向。 */
export type MailFlagOp = 'add' | 'remove' | 'set';

export interface MailImap {
  readonly capabilities: readonly string[];
  /** 读写 SELECT INBOX（收信主循环和写操作都挂在这条会话上）。 */
  selectInbox(): Promise<MailboxState>;
  /** 读写 SELECT 任意文件夹（浏览 / 标记子文件夹用）。 */
  select(path: string): Promise<MailboxState>;
  /** 当前 SELECT 的文件夹路径；没选中为 null。 */
  selectedPath(): string | null;
  /**
   * 订阅连接级错误（socket 断开、协议错误等库在空闲时 emit 的 `error`）。
   * 返回取消订阅函数；连接 close 后所有订阅自动清掉。
   */
  onError(listener: (error: Error) => void): () => void;
  search(query: MailSearchQuery): Promise<number[]>;
  /**
   * `withSource` 为 false 时只取信封，text 为空。`sourceMaxBytes` 只在 withSource
   * 时生效，缺省为摘要用的 512KB；正文读取传 {@link MAIL_FULL_SOURCE_MAX_BYTES}。
   * 实现会多请求 1 字节探测截断；`sourceTruncated` 仅在原文**超过** `sourceMaxBytes` 时为 true。
   * `options.parseTruncated` 缺省 true（摘要用：拿前 512KB 尽量解析出正文 / 附件清单）；
   * 正文读取传 false：超限原文（含服务器忽略 partial 回整封）不进入 MIME 解码。
   */
  fetch(
    uids: number[],
    withSource: boolean,
    sourceMaxBytes?: number,
    options?: MailFetchOptions,
  ): Promise<FetchedMail[]>;
  /** 取一封邮件的完整原文（用于下载附件）。不存在返回 null；`truncated` 表示原文超过 `maxBytes`。 */
  fetchSource(
    uid: number,
    maxBytes: number,
  ): Promise<{ source: Buffer; truncated: boolean } | null>;
  /** 批量取 flags（标签列表 / 状态核对）。 */
  fetchFlags(uids: number[]): Promise<MailFlagsEntry[]>;
  /**
   * STORE flags。返回 false 表示服务器把全部目标旗标拒了（PERMANENTFLAGS 不含），
   * 部分成功仍算 true——库层面只回一个布尔，逐旗标结果拿不到。
   */
  storeFlags(uids: number[], op: MailFlagOp, flags: string[]): Promise<boolean>;
  /** MOVE（服务器没有 MOVE 能力时库自动 COPY + 删除回退）。 */
  move(uids: number[], destination: string): Promise<MailMoveResult>;
  /**
   * \Deleted + EXPUNGE（硬删除）。没有 UIDPLUS 的服务器上是全箱 EXPUNGE，
   * 会把别的客户端挂起的删除一起收掉——调用方必须先确认 capabilities 里有 UIDPLUS。
   */
  deleteMessages(uids: number[]): Promise<boolean>;
  /** APPEND 原始 RFC822 到指定文件夹（存草稿）。返回新 uid；服务器不给为 null。 */
  append(path: string, source: Buffer, flags: string[]): Promise<number | null>;
  /** 列出全部文件夹（LIST + special-use 归类）。 */
  listFolders(): Promise<MailFolderInfo[]>;
  /** 已存在不算错（created=false）。 */
  createFolder(path: string): Promise<{ created: boolean }>;
  renameFolder(path: string, newPath: string): Promise<void>;
  deleteFolder(path: string): Promise<void>;
  idle(signal: AbortSignal): Promise<'exists' | 'timeout' | 'close'>;
  noop(): Promise<void>;
  /** 正常收尾：LOGOUT 并等服务器应答（在飞命令未返回时会排队等待）。 */
  close(): Promise<void>;
  /**
   * 立即强行断开（用户取消 / 丢弃连接）：同步 reject 在飞命令并销毁 socket，
   * 不等 LOGOUT 排队；已关闭时幂等。正常收尾仍用 {@link close}。
   */
  abort(): void;
}

export interface MailFetchOptions {
  /**
   * 原文超过上限时是否仍用已取到的前缀解析正文与附件元数据。
   * 摘要抓取（512KB）为 true（与旧行为一致）；`mail_read` 为 false（超限原文不做 MIME 解码）。
   */
  parseTruncated?: boolean;
}

export interface MailImapOpenInput {
  host: string;
  port: number;
  secure: 'ssl' | 'starttls';
  username: string;
  password: string;
  /**
   * 是否在 SELECT 前强制发 IMAP ID（RFC 2971）。省略时按主机判断（网易系需要），
   * 见 {@link mailHostNeedsImapId}。
   */
  forceId?: boolean;
}

export type MailImapOpener = (input: MailImapOpenInput) => Promise<MailImap>;

/**
 * 网易系邮箱（163 / 126 / yeah.net / 188）的 CAPABILITY 不广告 ID，却在 SELECT 前
 * 没见过 ID 就回 `Unsafe Login`。别的服务器不需要，也不一定支持（Courier、hMailServer 会回 BAD）。
 */
export function mailHostNeedsImapId(host: string): boolean {
  const bare = host.trim().replace(/^\[|\]$/g, '').toLowerCase();
  return /(^|\.)(163\.com|126\.com|yeah\.net|188\.com)$/.test(bare);
}

/** 日期值 → ISO 字符串；不是有效日期（imapflow 对解析不了的 Date 头会留原始字符串）返回 ''。 */
export function safeIsoDate(value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  const date = value instanceof Date ? value : new Date(String(value));
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : '';
}

/**
 * 邮件头字段（发件人、主题）进入提示词、历史和卡片前的清理：去控制字符与换行（防止伪造多行结构），
 * 折叠空白，限长。
 */
export function oneLineMailField(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const collapsed = value.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
  return collapsed.length <= max ? collapsed : `${collapsed.slice(0, max)}…`;
}

export const MAIL_FROM_MAX_CHARS = 200;
export const MAIL_SUBJECT_MAX_CHARS = 300;

export function mailSnippet(text: string): string {
  const trimmed = stripEmbeddedDataUris(text).replace(/\s+/g, ' ').trim();
  if (trimmed.length <= MAIL_SNIPPET_MAX_CHARS) return trimmed;
  return `${trimmed.slice(0, MAIL_SNIPPET_MAX_CHARS)}…`;
}

const MIME_EXTENSIONS: Readonly<Record<string, string>> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/json': '.json',
  'text/plain': '.txt',
  'text/html': '.html',
  'text/csv': '.csv',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/svg+xml': '.svg',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
  'message/rfc822': '.eml',
};

function mailAttachmentMeta(attachment: Attachment, index: number): MailAttachmentMeta {
  const contentType = (attachment.contentType || 'application/octet-stream').toLowerCase();
  const filename = (attachment.filename ?? '').trim();
  const fallback = `attachment-${index}${MIME_EXTENSIONS[contentType] ?? ''}`;
  return {
    index,
    filename: filename.length > 0 ? filename : fallback,
    contentType,
    size: typeof attachment.size === 'number' ? attachment.size : (attachment.content?.length ?? 0),
  };
}

export async function parseMailSource(source: Buffer): Promise<Omit<FetchedMail, 'uid'>> {
  const parsed = await simpleParser(source);
  const html = typeof parsed.html === 'string' ? parsed.html : '';
  const text = (parsed.text ?? '').trim() || stripHtml(html);
  const toField = parsed.to;
  const toList = (Array.isArray(toField) ? toField : toField ? [toField] : []).flatMap((entry) =>
    entry.value.map((item) => item.address ?? '').filter((address) => address.length > 0),
  );
  return {
    from: parsed.from?.text ?? '',
    to: toList,
    subject: parsed.subject ?? '',
    date: safeIsoDate(parsed.date),
    text,
    attachments: (parsed.attachments ?? []).map((attachment, index) =>
      mailAttachmentMeta(attachment, index + 1),
    ),
  };
}

/**
 * 按编号或文件名从原文里挑出一个附件并返回解码后的内容（编号与 mail_read 的
 * 附件清单同序——同一份原文、同一个解析器）。不存在 / 不唯一都抛 AppError，错误
 * 文案列出可选附件（文件名是外部内容，经 oneLineMailField 清理）。
 */
export async function parseMailAttachment(
  source: Buffer,
  selector: number | string,
): Promise<MailAttachmentContent> {
  const parsed = await simpleParser(source);
  const attachments = (parsed.attachments ?? []).map((attachment, index) => ({
    ...mailAttachmentMeta(attachment, index + 1),
    content: attachment.content,
  }));
  return selectMailAttachment(attachments, selector);
}

/** 从附件元数据清单里按编号（1-based）或文件名选一个；找不到抛 NOT_FOUND，不唯一抛 INVALID_INPUT。 */
export function selectMailAttachment<T extends MailAttachmentMeta>(
  attachments: readonly T[],
  selector: number | string,
): T {
  if (attachments.length === 0) {
    throw new AppError('NOT_FOUND', '这封邮件没有附件');
  }
  // 错误文案只列编号，不回显邮件里的文件名（外部内容不进未包 <untrusted> 的错误文本）。
  const names = attachments.map((item) => `附件 ${item.index}`).join('、');
  let index: number;
  if (typeof selector === 'number') {
    index = selector;
  } else {
    const raw = selector.trim();
    if (raw.length === 0) {
      throw new AppError('INVALID_INPUT', `attachment 不能为空（可用：${names}）`);
    }
    // 纯数字串一律按编号：否则一个名为 "2" 的附件会抢走编号 2（编号是 mail_read 列出的稳定引用）。
    if (/^\d+$/.test(raw)) {
      index = Number(raw);
    } else {
      const lower = raw.toLowerCase();
      const matched = attachments.filter((item) => item.filename.toLowerCase() === lower);
      if (matched.length === 1) return matched[0]!;
      if (matched.length > 1) {
        throw new AppError(
          'INVALID_INPUT',
          `有 ${matched.length} 个同名附件，请改用附件编号：${names}`,
        );
      }
      throw new AppError(
        'NOT_FOUND',
        `没有名为「${oneLineMailField(raw, 120)}」的附件。可用：${names}（文件名见 mail_read 的附件清单）`,
      );
    }
  }
  if (!Number.isSafeInteger(index) || index < 1 || index > attachments.length) {
    throw new AppError(
      'NOT_FOUND',
      `附件编号 ${String(selector)} 不存在：这封邮件有 ${attachments.length} 个附件（${names}）`,
    );
  }
  return attachments[index - 1]!;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function formatAddressList(values: readonly string[]): string {
  return values.length > 0 ? values.join(', ') : '（无）';
}

/** 条件搜索的本地降级：窗口内最多扫描多少封（按 UID 从新到旧）、每批 FETCH 多少封。 */
export const MAIL_SEARCH_LOCAL_SCAN_MAX = 1000;
export const MAIL_SEARCH_LOCAL_BATCH_SIZE = 100;

/** 检索文本里是否有非 ASCII 字符（服务器对 UTF-8 搜索的支持参差不齐，非 ASCII 一律本地筛）。 */
export function hasNonAsciiMailSearchText(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(value);
}

const ENCODED_WORD = /=\?([^?\s]+)\?([bBqQ])\?([^?\s]*)\?=/g;

/**
 * 解码邮件头里的 RFC 2047 编码词（只覆盖本地筛选常用的 UTF-8 / ASCII / Latin-1 的 B、Q 编码）。
 * 服务器 ENVELOPE 里的主题 / 显示名常是编码词原文，直接子串匹配中文会漏；解不出来就保留原文。
 */
export function decodeMailHeaderText(value: string): string {
  if (!value.includes('=?')) return value;
  const joined = value.replace(/\?=\s+=\?/g, '?==?');
  return joined.replace(ENCODED_WORD, (word, charset: string, encoding: string, payload: string) => {
    try {
      const bytes =
        encoding.toLowerCase() === 'b'
          ? Buffer.from(payload, 'base64')
          : Buffer.from(
              payload
                .replace(/_/g, ' ')
                .replace(/=([0-9A-Fa-f]{2})/g, (_match, hex: string) =>
                  String.fromCharCode(Number.parseInt(hex, 16)),
                ),
              'latin1',
            );
      const normalized = charset.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (normalized === 'utf8') return bytes.toString('utf8');
      if (normalized === 'usascii' || normalized === 'ascii' || normalized === 'iso88591' || normalized === 'latin1') {
        return bytes.toString('latin1');
      }
      return word;
    } catch {
      return word;
    }
  });
}

function searchTextIncludes(haystack: string, needle: string): boolean {
  return decodeMailHeaderText(haystack).toLowerCase().includes(needle.toLowerCase());
}

/**
 * 本地筛选：服务器拒绝条件 SEARCH（或对非 ASCII 无能为力）时，在同一 UID 窗口内
 * 按信封与 flags 复现 from / to / subject / since / unseen / keyword / minUid 条件。
 * - 文本条件：大小写不敏感子串（先解码 RFC 2047 编码词），与 IMAP 服务器语义方向一致；
 * - since：用信封日期（缺日期时用 INTERNALDATE）的日期部分比较，与服务器按内部日期比较
 *   可能有边界差异（只在本地降级路径生效）；
 * - unseen / keyword：看 flags。
 */
export function matchesMailSearch(mail: FetchedMail, query: MailSearchQuery): boolean {
  if (query.minUid !== undefined && mail.uid < query.minUid) return false;
  const flags = mail.flags ?? [];
  if (query.unseen === true && flags.some((flag) => flag.toLowerCase() === '\\seen')) return false;
  if (
    query.keyword !== undefined &&
    !flags.some((flag) => flag.toLowerCase() === query.keyword!.toLowerCase())
  ) {
    return false;
  }
  if (query.from !== undefined && !searchTextIncludes(mail.from, query.from)) return false;
  if (query.to !== undefined && !searchTextIncludes(mail.to.join(', '), query.to)) return false;
  if (query.subject !== undefined && !searchTextIncludes(mail.subject, query.subject)) return false;
  if (
    query.since !== undefined &&
    mail.date.length > 0 &&
    mail.date.slice(0, 10) < query.since
  ) {
    return false;
  }
  return true;
}
