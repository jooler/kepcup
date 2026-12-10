import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

/** Upper bound per run: file cards stay useful and the message JSON stays small. */
export const RUN_FILE_CHANGES_MAX = 100;

/** One file a run produced or edited (absolute path, deduped per run). */
export interface RunFileChange {
  path: string;
  change: 'created' | 'modified';
  size?: number;
  /** 附件库里的持久副本（send_message 上传时记，预览读取失败的回退路径）。 */
  durablePath?: string;
}

/**
 * Staleness detection (docs/design/08-workdir.md "过期检测"): file tools
 * record the content hash of every file they read; write/edit compares the
 * on-disk hash before writing and fails with STALE_FILE when the file changed
 * underneath (e.g. the user edited it in an external editor). Files never
 * read before are not checked (fresh creation).
 *
 * The same per-run map also carries the files a run wrote, so the orchestration
 * layer can turn them into the message's file cards (see RunFileChange).
 */
export class FileReadState {
  readonly #byRun = new Map<string, Map<string, string>>();
  readonly #changes = new Map<string, Map<string, RunFileChange>>();
  /**
   * 只进文件卡、不进写归因的产物（例如 send_message 发出去的附件）：它们可能
   * 不是本 run 写的，不能算进 write attribution（影子窗口的 own / interleaved
   * 判定），但必须在回答末尾的文件清单里出现。
   */
  readonly #artifacts = new Map<string, Map<string, RunFileChange>>();

  /** Records the hash of a file the run has just read. */
  record(runId: string, resolvedPath: string, content: Buffer): void {
    let map = this.#byRun.get(runId);
    if (map === undefined) {
      map = new Map();
      this.#byRun.set(runId, map);
    }
    map.set(resolvedPath, hashOf(content));
  }

  /**
   * True when the run read this file earlier and the disk content has changed
   * since. Files not read before return false (no staleness for new files).
   */
  isStale(runId: string, resolvedPath: string): boolean {
    const recorded = this.#byRun.get(runId)?.get(resolvedPath);
    if (recorded === undefined) return false;
    let current: Buffer;
    try {
      current = readFileSync(resolvedPath);
    } catch {
      // Vanished since the read: treat as changed.
      return true;
    }
    return hashOf(current) !== recorded;
  }

  /** After a successful write the run's own content becomes the baseline. */
  recordWrite(runId: string, resolvedPath: string, content: string | Buffer): void {
    const map = this.#byRun.get(runId);
    if (map === undefined) return;
    map.set(
      resolvedPath,
      hashOf(typeof content === 'string' ? Buffer.from(content, 'utf8') : content),
    );
  }

  /**
   * Remembers that the run wrote this file. A path written twice keeps its
   * first change kind (created stays created); the newest size wins.
   */
  recordChange(runId: string, change: RunFileChange): void {
    let map = this.#changes.get(runId);
    if (map === undefined) {
      map = new Map();
      this.#changes.set(runId, map);
    }
    const existing = map.get(change.path);
    if (existing === undefined && map.size >= RUN_FILE_CHANGES_MAX) return;
    map.set(
      change.path,
      existing === undefined ? change : { ...existing, size: change.size ?? existing.size },
    );
  }

  /** Files the run wrote, in first-write order. */
  changesOf(runId: string): RunFileChange[] {
    return [...(this.#changes.get(runId)?.values() ?? [])];
  }

  /**
   * Remembers a file that must appear in the run's file cards without counting
   * as a write of this run (attachments the run sent). Same dedupe rules as
   * `recordChange`; a real write for the same path wins in `artifactsOf`.
   */
  recordArtifact(runId: string, artifact: RunFileChange): void {
    let map = this.#artifacts.get(runId);
    if (map === undefined) {
      map = new Map();
      this.#artifacts.set(runId, map);
    }
    const existing = map.get(artifact.path);
    if (existing === undefined && map.size >= RUN_FILE_CHANGES_MAX) return;
    map.set(
      artifact.path,
      existing === undefined
        ? artifact
        : {
            ...existing,
            size: artifact.size ?? existing.size,
            ...(artifact.durablePath !== undefined ? { durablePath: artifact.durablePath } : {}),
          },
    );
  }

  /** Every file the run reported: real writes first, then artifact-only entries. */
  artifactsOf(runId: string): RunFileChange[] {
    // 写工具记录的条目优先：它的 change 与 size 都来自真实写入。附件账本
    // 只用来补「只发过、没写过」的路径，以及写条目缺少 size 的情况——不能
    // 用更早的附件 size 覆盖后续编辑后的大小。
    const artifacts = [...(this.#changes.get(runId)?.values() ?? [])].map((change) => ({
      ...change,
    }));
    const byPath = new Map(artifacts.map((change) => [change.path, change]));
    const extra = this.#artifacts.get(runId);
    if (extra !== undefined) {
      for (const artifact of extra.values()) {
        const existing = byPath.get(artifact.path);
        if (existing !== undefined) {
          if (existing.size === undefined && artifact.size !== undefined) {
            existing.size = artifact.size;
          }
          if (existing.durablePath === undefined && artifact.durablePath !== undefined) {
            existing.durablePath = artifact.durablePath;
          }
          continue;
        }
        const entry = { ...artifact };
        byPath.set(entry.path, entry);
        artifacts.push(entry);
      }
    }
    return artifacts.slice(0, RUN_FILE_CHANGES_MAX);
  }

  release(runId: string): void {
    this.#byRun.delete(runId);
    this.#changes.delete(runId);
    this.#artifacts.delete(runId);
  }
}

function hashOf(content: Buffer): string {
  return createHash('sha256').update(content).digest('hex');
}
