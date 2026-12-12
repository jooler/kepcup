/**
 * 生成任务（job）的本地状态。
 *
 * AI 生成 + 导出是长流程（SSE 可能几分钟），MCP 工具调用不能一直等；`generate_poster`
 * 先在后台启动 job 并立即返回 jobId，`get_poster_status` 再按 jobId 领取结果。
 * job 记录保存流程中间态，进程重启后至少能：
 * - 已拿到设计稿（html）的 job 继续轮询导出；
 * - 还在 AI 生成阶段的 job 明确标记为中断，提示重新生成。
 *
 * - 目录：`{账号数据目录}/jobs/`（0700）；
 * - 文件：`<jobId>.json`（0600，原子写入）；
 * - 只存非敏感输入 / 账号展示信息 / 设计稿；不存密码、session token、邮箱。
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  CONTENT_MAX,
  PURPOSE_MAX,
  REQUIREMENT_MAX,
  STYLE_MAX,
  TITLE_MAX,
  clampText,
  safeFileStem,
  text,
} from './lib.mjs';

/** 终态 job 保留 7 天，便于用户回看；过期后机会式清理。 */
const JOB_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_JOBS = 100;
const MAX_LIST_LIMIT = 50;

/**
 * @typedef {{
 *   version: 1,
 *   jobId: string,
 *   createdAt: number,
 *   updatedAt: number,
 *   status: 'queued' | 'generating' | 'exporting' | 'succeeded' | 'failed' | 'cancelled',
 *   stage: string,
 *   input: {
 *     title: string,
 *     content: string,
 *     requirement: string,
 *     style: string,
 *     sizePreset: string,
 *     purpose: string,
 *   },
 *   hasReference: boolean,
 *   referenceDropped: boolean,
 *   referenceId: string | null,
 *   templateId: string | null,
 *   html: string | null,
 *   exportTaskId: string | null,
 *   savedFileName: string | null,
 *   error: string | null,
 *   warnings: string[],
 *   ownerPid: number | null,
 *   account: { id: string, nickname: string } | null,
 * }} Job
 */

/** @param {unknown} value */
function objectValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

/** @returns {string} */
export function newJobId() {
  return `pjob_${randomBytes(8).toString('hex')}`;
}

export class JobStore {
  /** @type {string} */
  #dir;

  /** @param {{ dir: string }} input */
  constructor(input) {
    this.#dir = path.resolve(input.dir);
  }

  get dir() {
    return this.#dir;
  }

  /** @param {string} jobId */
  #fileFor(jobId) {
    return path.join(this.#dir, `${safeFileStem(jobId)}.json`);
  }

  async #ensureDir() {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await chmod(this.#dir, 0o700).catch(() => {});
  }

  /**
   * @param {string} jobId
   * @returns {Promise<Job | null>}
   */
  async load(jobId) {
    let raw;
    try {
      raw = await readFile(this.#fileFor(jobId), 'utf8');
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const job = objectValue(parsed);
    if (job === null || text(job.jobId) !== jobId) return null;
    const input = objectValue(job.input) ?? {};
    const account = objectValue(job.account);
    return {
      version: 1,
      jobId,
      createdAt: Number.isFinite(job.createdAt) ? Number(job.createdAt) : 0,
      updatedAt: Number.isFinite(job.updatedAt) ? Number(job.updatedAt) : 0,
      status: /** @type {Job['status']} */ (text(job.status) || 'queued'),
      stage: text(job.stage) || 'queued',
      input: {
        title: text(input.title),
        content: text(input.content),
        requirement: text(input.requirement),
        style: text(input.style),
        sizePreset: text(input.sizePreset) || 'xhs-vertical',
        purpose: text(input.purpose) || '发布封面',
      },
      hasReference: job.hasReference === true,
      referenceDropped: job.referenceDropped === true,
      referenceId: text(job.referenceId) || null,
      templateId: text(job.templateId) || null,
      html: typeof job.html === 'string' && job.html !== '' ? job.html : null,
      exportTaskId: text(job.exportTaskId) || null,
      savedFileName: text(job.savedFileName) || null,
      error: text(job.error) || null,
      warnings: Array.isArray(job.warnings)
        ? job.warnings
            .filter((warning) => typeof warning === 'string' && warning.trim() !== '')
            .slice(0, 20)
        : [],
      ownerPid: Number.isInteger(job.ownerPid) ? job.ownerPid : null,
      account: account === null ? null : { id: text(account.id), nickname: text(account.nickname) },
    };
  }

  /** @param {Job} job */
  async save(job) {
    const target = this.#fileFor(job.jobId);
    await this.#ensureDir();
    const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
    const body = JSON.stringify(
      {
        ...job,
        version: 1,
        updatedAt: Date.now(),
        input: {
          ...job.input,
          title: clampText(job.input.title, TITLE_MAX),
          content: clampText(job.input.content, CONTENT_MAX),
          requirement: clampText(job.input.requirement, REQUIREMENT_MAX),
          style: clampText(job.input.style, STYLE_MAX),
          purpose: clampText(job.input.purpose, PURPOSE_MAX),
        },
        html: typeof job.html === 'string' ? job.html : null,
      },
      null,
      2,
    );
    try {
      await writeFile(temporary, body, { mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /** @param {string} jobId */
  async clear(jobId) {
    await rm(this.#fileFor(jobId), { force: true }).catch(() => {});
  }

  /**
   * 最近的 job（新 → 旧）。
   * @param {{ limit?: number }} [input]
   * @returns {Promise<Job[]>}
   */
  async list(input = {}) {
    const rawLimit = Number.isInteger(input.limit) ? input.limit : 20;
    const limit = Math.min(Math.max(rawLimit, 1), MAX_LIST_LIMIT);
    let names;
    try {
      names = await readdir(this.#dir);
    } catch {
      return [];
    }
    const jobs = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const job = await this.load(name.slice(0, -'.json'.length));
      if (job !== null) jobs.push(job);
    }
    jobs.sort((a, b) => b.createdAt - a.createdAt);
    return jobs.slice(0, limit);
  }

  /**
   * 清理过期 / 超量的终态记录；机会式调用，失败忽略。
   */
  async prune() {
    let names;
    try {
      names = await readdir(this.#dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - JOB_TTL_MS;
    /** @type {{ name: string, mtimeMs: number }[]} */
    const kept = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(this.#dir, name);
      try {
        const info = await stat(file);
        if (info.mtimeMs < cutoff) {
          await rm(file, { force: true });
          continue;
        }
        kept.push({ name, mtimeMs: info.mtimeMs });
      } catch {
        // 忽略单个坏文件。
      }
    }
    if (kept.length <= MAX_JOBS) return;
    kept.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of kept.slice(0, kept.length - MAX_JOBS)) {
      await rm(path.join(this.#dir, item.name), { force: true }).catch(() => {});
    }
  }
}
