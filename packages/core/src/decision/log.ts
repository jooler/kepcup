import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type { PermissionDecisionLogRecord } from './types.js';

/** File name of the decision-model call log inside the app logs directory. */
export const DECISION_LOG_FILE_NAME = 'decision-model.jsonl';
/** Rotate before the active file would grow past this size (2 MiB). */
export const DECISION_LOG_MAX_BYTES = 2 * 1024 * 1024;
/** Number of rotated backups kept (`decision-model.jsonl.1`). */
export const DECISION_LOG_MAX_BACKUPS = 1;

export interface DecisionLogOptions {
  /** Absolute path of the active JSONL file (`{logsDir}/decision-model.jsonl`). */
  filePath: string;
  maxBytes?: number;
  maxBackups?: number;
}

/**
 * Append-only JSONL log of decision-model calls (docs/design/68 §5.5).
 *
 * One JSON object per line, newest last. The caller is responsible for
 * redacting secrets before calling {@link append}; this class only serializes
 * and rotates. Rotation: when appending a record would push the active file
 * past `maxBytes`, the active file is renamed to `{filePath}.1` (older backups
 * shift down, the oldest is dropped) and a fresh file starts. Writes are
 * synchronous so the order of records matches the order of decisions and the
 * file is complete even if the app exits right afterwards.
 */
export class DecisionLog {
  readonly filePath: string;
  readonly #maxBytes: number;
  readonly #maxBackups: number;

  constructor(options: DecisionLogOptions) {
    this.filePath = options.filePath;
    this.#maxBytes = Math.max(1, options.maxBytes ?? DECISION_LOG_MAX_BYTES);
    this.#maxBackups = Math.max(0, options.maxBackups ?? DECISION_LOG_MAX_BACKUPS);
  }

  append(record: PermissionDecisionLogRecord): void {
    const line = `${JSON.stringify(record)}\n`;
    const lineBytes = Buffer.byteLength(line, 'utf8');
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    let currentBytes = 0;
    try {
      currentBytes = statSync(this.filePath).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    if (currentBytes > 0 && currentBytes + lineBytes > this.#maxBytes) {
      this.#rotate();
    }
    appendFileSync(this.filePath, line, 'utf8');
  }

  #rotate(): void {
    if (this.#maxBackups === 0) {
      rmSync(this.filePath, { force: true });
      return;
    }
    for (let index = this.#maxBackups; index >= 1; index -= 1) {
      const target = `${this.filePath}.${index}`;
      const source = index === 1 ? this.filePath : `${this.filePath}.${index - 1}`;
      rmSync(target, { force: true });
      if (existsSync(source)) renameSync(source, target);
    }
  }
}
