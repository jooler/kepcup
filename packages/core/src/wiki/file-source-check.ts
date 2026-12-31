import { readFileSync, statSync } from 'node:fs';

import { AppError, externalUnavailableError } from '@kepcup/shared';

import type { RunIdentity } from '../agent/types.js';
import type { ToolGateway } from '../gateway/index.js';

/**
 * file 来源「能不能入库」的唯一判定口径（2026-12）：
 * - `wiki_enqueue` 工具登记前同步校验（错路径本轮就报给模型修正）；
 * - 反思建议 `wiki_suggestion` 登记 wiki_ingest job 之前预检（不预检就会
 *   登记一个必然失败的任务，三次重试后弹一条 app.notice，反思 loop 每次
 *   又提同一个目录 → 「总是报错」）；
 * - `wiki_ingest` job 读字节之前兜底（任何入口漏检都不会再抛 EISDIR）。
 *
 * 判定顺序与报错文案沿用工具侧既有口径（单测与提示词都依赖它）：
 * 网关读判定 → 存在性 → 「是单个常规文件」。
 */

export type FileSourceVerdict = { ok: true; resolvedPath: string } | { ok: false; message: string };

/** 需要读字节的一侧（ingest job）能用的网关切片。 */
type PathChecker = Pick<ToolGateway, 'checkPath'>;

export function fileOutOfScopeMessage(ref: string, reason: string): string {
  return `文件不在可访问范围内（${reason}）：${ref}`;
}

export function fileNotAFileMessage(resolvedPath: string): string {
  return `不是单个文件（目录不能直接入库）：${resolvedPath}。先用 ls 列出其中的文件，再逐文件登记。`;
}

export function fileMissingMessage(resolvedPath: string): string {
  return `文件不存在：${resolvedPath}。先用 ls 核对文件所在目录与完整文件名再登记——不要凭记忆猜路径，也不要使用被截断的显示名（含 … 的不是真实文件名）。`;
}

type FileSourceResolution =
  | { ok: true; resolvedPath: string }
  | { ok: false; code: 'PATH_OUT_OF_SCOPE' | 'NOT_FOUND' | 'INVALID_INPUT'; message: string };

async function resolveFileSource(input: {
  gateway: PathChecker;
  identity: RunIdentity;
  ref: string;
}): Promise<FileSourceResolution> {
  const decision = await input.gateway.checkPath(input.identity, input.ref, 'read');
  if (decision.kind !== 'allowed') {
    return {
      ok: false,
      code: 'PATH_OUT_OF_SCOPE',
      message: fileOutOfScopeMessage(input.ref, decision.reason),
    };
  }
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(decision.resolvedPath);
  } catch {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: fileMissingMessage(decision.resolvedPath),
    };
  }
  if (!stat.isFile()) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: fileNotAFileMessage(decision.resolvedPath),
    };
  }
  return { ok: true, resolvedPath: decision.resolvedPath };
}

/**
 * 登记前预检：不读字节，返回判定给调用方当日志 / 工具结果用。
 * 工具侧把 message 原样回给模型，口径不可改。`resolvedPath` 是相对 ref 按
 * 本次任务身份（task cwd）解析后的绝对路径——登记时用它，避免入库 job 用
 * `wiki_maintenance` 身份再次解析相对路径时回退到 workdir / workspace。
 */
export async function checkEnqueueFileSource(input: {
  gateway: PathChecker;
  identity: RunIdentity;
  ref: string;
}): Promise<FileSourceVerdict> {
  const resolved = await resolveFileSource(input);
  return resolved.ok
    ? { ok: true, resolvedPath: resolved.resolvedPath }
    : { ok: false, message: resolved.message };
}

/**
 * 入库 job 侧：判定 + 读字节。失败时抛带人话的 AppError（绝不把
 * EISDIR / ENOENT 这类系统错误漏给用户）。
 */
export async function readEnqueueFileSource(input: {
  gateway: PathChecker;
  identity: RunIdentity;
  ref: string;
}): Promise<{ resolvedPath: string; bytes: Buffer }> {
  const resolved = await resolveFileSource(input);
  if (!resolved.ok) throw new AppError(resolved.code, resolved.message);
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolved.resolvedPath);
  } catch (error) {
    // stat 之后被删除 / 不可读：来源本身已不可得（不可抗力），带标记让入库
    // 终态静默留痕，不发 app.notice。
    throw externalUnavailableError(
      'NOT_FOUND',
      `文件不可读：${resolved.resolvedPath}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
  return { resolvedPath: resolved.resolvedPath, bytes };
}
