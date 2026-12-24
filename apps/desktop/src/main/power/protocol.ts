import type { PowerAction, PowerPending } from '@kepcup/shared';

/**
 * 电源特权 helper 的线协议（docs/design/70-macos-power-helper.md）。
 *
 * 与 macos/PowerHelper/main.swift 对齐：单连接单请求，换行分隔的 JSON。
 * 动作白名单固定为 shutdown / restart / sleep / cancel / status；延迟 0–3600 秒整数。
 * 客户端与 helper 双侧各自校验，不信任任一侧的输入。
 */

export const POWER_HELPER_LABEL = 'app.kepcup.power-helper';
export const POWER_HELPER_CODE_IDENTIFIER = 'app.kepcup.power-helper';
export const POWER_HELPER_BINARY_NAME = 'kepcup-power-helper';
export const POWER_HELPER_INSTALL_PATH = `/Library/PrivilegedHelperTools/${POWER_HELPER_BINARY_NAME}`;
export const POWER_HELPER_PLIST_PATH = `/Library/LaunchDaemons/${POWER_HELPER_LABEL}.plist`;
export const POWER_HELPER_SOCKET_PATH = '/var/run/app.kepcup.power-helper.sock';

export const HELPER_REQUEST_MAX_CHARS = 4096;
export const HELPER_RESPONSE_MAX_CHARS = 16384;

export type HelperRequestAction = PowerAction | 'status';

export interface HelperRequest {
  id: string;
  action: HelperRequestAction;
  /** 仅 shutdown / restart 可带。 */
  delaySeconds?: number;
}

export interface HelperPending {
  action: 'shutdown' | 'restart';
  executeAt: number;
  delaySeconds?: number;
}

/** helper 成功结果的字段并集（按动作取用，调用方按动作校验必需字段）。 */
export interface HelperResult {
  helperVersion?: string;
  pid?: number;
  allowedUid?: number;
  socketPath?: string;
  pending?: HelperPending | null;
  scheduled?: string;
  delaySeconds?: number;
  executeAt?: number;
  cancelled?: boolean;
  previous?: HelperPending | null;
}

export type HelperResponse =
  | { ok: true; id: string | null; result: HelperResult }
  | { ok: false; id: string | null; error: { code: string; message: string } };

export class HelperProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HelperProtocolError';
  }
}

function recordOf(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parsePending(value: unknown): HelperPending | null {
  if (value === null || value === undefined) return null;
  const record = recordOf(value);
  if (record === null) throw new HelperProtocolError('pending 字段格式无效');
  const action = record['action'];
  const executeAt = record['executeAt'];
  if (action !== 'shutdown' && action !== 'restart') {
    throw new HelperProtocolError('pending.action 无效');
  }
  if (!isNonNegativeInt(executeAt)) throw new HelperProtocolError('pending.executeAt 无效');
  const delaySeconds = record['delaySeconds'];
  if (delaySeconds !== undefined && !isNonNegativeInt(delaySeconds)) {
    throw new HelperProtocolError('pending.delaySeconds 无效');
  }
  return {
    action,
    executeAt,
    ...(typeof delaySeconds === 'number' ? { delaySeconds } : {}),
  };
}

function parseResult(value: unknown): HelperResult {
  const record = recordOf(value);
  if (record === null) throw new HelperProtocolError('result 字段格式无效');
  const result: HelperResult = {};
  if ('helperVersion' in record) {
    if (typeof record['helperVersion'] !== 'string') {
      throw new HelperProtocolError('helperVersion 无效');
    }
    result.helperVersion = record['helperVersion'];
  }
  if ('pid' in record) {
    if (!isNonNegativeInt(record['pid'])) throw new HelperProtocolError('pid 无效');
    result.pid = record['pid'];
  }
  if ('allowedUid' in record) {
    if (!isNonNegativeInt(record['allowedUid'])) throw new HelperProtocolError('allowedUid 无效');
    result.allowedUid = record['allowedUid'];
  }
  if ('socketPath' in record) {
    if (typeof record['socketPath'] !== 'string') throw new HelperProtocolError('socketPath 无效');
    result.socketPath = record['socketPath'];
  }
  if ('pending' in record) result.pending = parsePending(record['pending']);
  if ('previous' in record) result.previous = parsePending(record['previous']);
  if ('scheduled' in record) {
    if (typeof record['scheduled'] !== 'string') throw new HelperProtocolError('scheduled 无效');
    result.scheduled = record['scheduled'];
  }
  if ('delaySeconds' in record) {
    if (!isNonNegativeInt(record['delaySeconds']))
      throw new HelperProtocolError('delaySeconds 无效');
    result.delaySeconds = record['delaySeconds'];
  }
  if ('executeAt' in record) {
    if (!isNonNegativeInt(record['executeAt'])) throw new HelperProtocolError('executeAt 无效');
    result.executeAt = record['executeAt'];
  }
  if ('cancelled' in record) {
    if (typeof record['cancelled'] !== 'boolean') throw new HelperProtocolError('cancelled 无效');
    result.cancelled = record['cancelled'];
  }
  return result;
}

/** 解析 helper 返回的一行 JSON；任何结构异常一律抛 HelperProtocolError（不猜测）。 */
export function parseHelperResponseLine(line: string): HelperResponse {
  if (line.length > HELPER_RESPONSE_MAX_CHARS) throw new HelperProtocolError('响应超过大小上限');
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new HelperProtocolError('响应不是有效 JSON');
  }
  const record = recordOf(parsed);
  if (record === null) throw new HelperProtocolError('响应不是 JSON 对象');
  const ok = record['ok'];
  if (typeof ok !== 'boolean') throw new HelperProtocolError('响应缺少 ok');
  if (!('id' in record)) throw new HelperProtocolError('响应缺少 id');
  const idValue = record['id'];
  let id: string | null;
  if (idValue === null) {
    id = null;
  } else if (typeof idValue === 'string' && idValue.length <= 128) {
    id = idValue;
  } else {
    throw new HelperProtocolError('响应 id 无效');
  }
  if (ok) {
    return { ok: true, id, result: parseResult(record['result']) };
  }
  const error = recordOf(record['error']);
  if (error === null) throw new HelperProtocolError('错误响应缺少 error');
  const code = error['code'];
  const message = error['message'];
  if (typeof code !== 'string' || code.length === 0 || code.length > 64) {
    throw new HelperProtocolError('错误响应 code 无效');
  }
  if (typeof message !== 'string' || message.length > 1000) {
    throw new HelperProtocolError('错误响应 message 无效');
  }
  return { ok: false, id, error: { code, message } };
}

/** helper 的 pending 对象 → 应用契约的 PowerPending（仅允许 shutdown / restart）。 */
export function helperPendingToPowerPending(
  pending: HelperPending | null | undefined,
): PowerPending | null {
  if (pending === null || pending === undefined) return null;
  return { action: pending.action, executeAt: pending.executeAt };
}
