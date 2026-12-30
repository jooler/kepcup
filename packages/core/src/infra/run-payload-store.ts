import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import path from 'node:path';
import type { Database } from '../data/types.js';
import { isInsidePath, runStepRequestPayloadDir, type AppPaths } from './paths.js';

/**
 * `run_steps.request` 的完整模型请求载荷很大（单条常规也 100KB–1MB，历史脏数据
 * 可达几十 MB），不适合无限留在 runs.db 的行记录里。落成本地 JSON 文件并在 DB
 * 行里只存相对地址：`{ "localPayload": { "path": "media/run-steps/requests/...json.gz" } }`。
 * 写入侧 gzip 压缩（文本 JSON 实测压后约 0.31 倍）；读取兼容历史 `.json`，
 * 并兼容数据库仍指向 `.json`、磁盘已就地压成 `.json.gz` 的过渡态。
 *
 * 文件名带 hash 分片（避免单目录过长）；`RunsService` 在需要完整请求载荷时
 * （默认 `stepsFor` / `stepsPage`）按引用读回，迁移与写入都走这里。
 */
export interface StoredRequestPayloadRef {
  localPayload: {
    path: string;
  };
}

export function isStoredRequestPayloadRef(value: unknown): value is StoredRequestPayloadRef {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const local = (value as Record<string, unknown>)['localPayload'];
  return (
    local !== null &&
    typeof local === 'object' &&
    !Array.isArray(local) &&
    typeof (local as Record<string, unknown>)['path'] === 'string'
  );
}

export function storedRequestPayloadPath(value: unknown): string | null {
  return isStoredRequestPayloadRef(value)
    ? (value as StoredRequestPayloadRef).localPayload.path
    : null;
}

export class RunRequestPayloadStore {
  readonly #home: string;
  readonly #root: string;

  constructor(paths: AppPaths) {
    this.#home = path.resolve(paths.home);
    this.#root = path.resolve(runStepRequestPayloadDir(paths));
  }

  /** 写一条 request 载荷，返回相对数据目录的本地路径（写失败返回 null，调用方回退内联）。 */
  write(stepId: string, payloadJson: string): string | null {
    try {
      const digest = createHash('sha256').update(stepId).digest('hex');
      const rel = path.posix.join(
        'media',
        'run-steps',
        'requests',
        digest.slice(0, 2),
        `${digest}.json.gz`,
      );
      const absolute = this.#resolve(rel);
      if (absolute === null) return null;
      mkdirSync(path.dirname(absolute), { recursive: true, mode: 0o700 });
      const temp = `${absolute}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
      try {
        writeFileSync(temp, gzipSync(Buffer.from(payloadJson, 'utf8')), { mode: 0o600 });
        renameSync(temp, absolute);
      } catch (error) {
        rmSync(temp, { force: true });
        throw error;
      }
      return rel;
    } catch {
      return null;
    }
  }

  /** Best-effort removal of a stored request payload file (both .json and .json.gz variants). */
  remove(localPath: string): void {
    for (const candidate of requestPayloadPathVariants(localPath)) {
      const absolute = this.#resolve(candidate);
      if (absolute === null) continue;
      try {
        rmSync(absolute, { force: true });
      } catch {
        // orphan cleanup is best-effort
      }
    }
  }

  /**
   * 读回完整载荷 JSON 文本；文件丢失 / 路径不合法 / 超过读取上限返回 null。
   * 上限与数据库内联载荷的 2M 字符保护同量级，避免单个本地文件重新打爆堆。
   * `.json` 与 `.json.gz` 都支持；旧 `.json` 引用缺文件时回退读同路径 `.json.gz`。
   */
  readText(localPath: string, maxBytes = 8_000_000): string | null {
    const absolute = this.#resolve(localPath);
    if (absolute === null) return null;
    if (localPath.endsWith('.gz')) return readCompressedPayload(absolute, maxBytes);
    try {
      if (statSync(absolute).size > maxBytes) return null;
      return readFileSync(absolute, 'utf8');
    } catch {
      const compressed = this.#resolve(`${localPath}.gz`);
      return compressed === null ? null : readCompressedPayload(compressed, maxBytes);
    }
  }

  #resolve(localPath: string): string | null {
    if (localPath.length === 0 || path.isAbsolute(localPath) || localPath.includes('\\'))
      return null;
    const segments = localPath.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..'))
      return null;
    const absolute = path.resolve(this.#home, ...segments);
    if (!isInsidePath(absolute, this.#root)) return null;
    return absolute;
  }
}

/** Relative-path variants for a stored request payload reference (.json ↔ .json.gz siblings). */
export function requestPayloadPathVariants(localPath: string): string[] {
  if (localPath.endsWith('.json.gz')) return [localPath, localPath.slice(0, -3)];
  if (localPath.endsWith('.json')) return [localPath, `${localPath}.gz`];
  return [localPath];
}

function readCompressedPayload(absolute: string, maxBytes: number): string | null {
  try {
    if (statSync(absolute).size > maxBytes) return null;
    const buffer = gunzipSync(readFileSync(absolute), { maxOutputLength: maxBytes });
    return buffer.toString('utf8');
  } catch {
    return null;
  }
}

/** Collect request payload file paths for runs matching `r.<whereSql>` before row deletion. */
export async function collectRequestPayloadPathsForRuns(
  db: Database,
  whereSql: string,
  ...params: unknown[]
): Promise<string[]> {
  const rows = (await db
    .prepare(
      `select rs.payload_json from run_steps rs join runs r on r.id = rs.run_id where rs.type = 'request' and ${whereSql}`,
    )
    .all(...params)) as Array<{ payload_json: string }>;
  const paths: string[] = [];
  for (const row of rows) {
    try {
      const pathValue = storedRequestPayloadPath(JSON.parse(row.payload_json) as unknown);
      if (pathValue !== null) paths.push(pathValue);
    } catch {
      // 损坏行不影响清理其余文件。
    }
  }
  return paths;
}
