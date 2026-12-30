export type ChatStoreErrorCode =
  | 'CHAT_INVALID_INPUT'
  | 'CHAT_NOT_OPEN'
  | 'CHAT_KEY_MISSING'
  | 'CHAT_KEY_INVALID'
  | 'CHAT_KEYSTORE_UNAVAILABLE'
  | 'CHAT_DB_OPEN_FAILED'
  | 'CHAT_DB_UNREADABLE'
  | 'CHAT_DB_VERSION_UNSUPPORTED'
  | 'CHAT_CONVERSATION_NOT_FOUND'
  | 'CHAT_MESSAGE_NOT_FOUND'
  | 'CHAT_ATTACHMENT_NOT_FOUND'
  | 'CHAT_ATTACHMENT_UNAVAILABLE'
  | 'CHAT_ATTACHMENT_NOT_READY'
  | 'CHAT_ATTACHMENT_TOO_LARGE'
  | 'CHAT_ATTACHMENT_DOWNLOAD_FAILED'
  | 'CHAT_ATTACHMENT_SIZE_MISMATCH'
  | 'CHAT_ATTACHMENT_HASH_MISMATCH'
  | 'CHAT_ATTACHMENT_WRITE_FAILED'
  | 'CHAT_NO_API'
  | 'CHAT_ACCOUNT_MISMATCH';

export class ChatStoreError extends Error {
  readonly code: ChatStoreErrorCode;
  readonly status?: number;
  readonly details?: unknown;

  constructor(
    code: ChatStoreErrorCode,
    message: string,
    extra?: { status?: number; details?: unknown; cause?: unknown },
  ) {
    super(message, extra?.cause === undefined ? undefined : { cause: extra.cause });
    this.name = 'ChatStoreError';
    this.code = code;
    if (extra?.status !== undefined) this.status = extra.status;
    if (extra?.details !== undefined) this.details = extra.details;
  }
}

export function isChatStoreError(error: unknown): error is ChatStoreError {
  return error instanceof ChatStoreError;
}

/** 契约 / 网络层错误的鸭子类型（不依赖 @kepcup/shared 运行时）。 */
export interface ApiErrorLike {
  status?: number;
  code?: string;
  message?: string;
  details?: unknown;
}

export function asApiError(error: unknown): ApiErrorLike | null {
  if (error === null || typeof error !== 'object') return null;
  const candidate = error as Record<string, unknown>;
  const status = typeof candidate.status === 'number' ? candidate.status : undefined;
  const code = typeof candidate.code === 'string' ? candidate.code : undefined;
  if (status === undefined && code === undefined) return null;
  return {
    status,
    code,
    message: typeof candidate.message === 'string' ? candidate.message : undefined,
    details: candidate.details,
  };
}
