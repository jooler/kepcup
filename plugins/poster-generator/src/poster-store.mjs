/**
 * 生成结果的本地保存。
 *
 * poster_generator 的导出产物是公开静态文件，但没有「我的海报」聚合接口；插件在
 * 拿到图片后立即下载并保存到自己的数据目录，Bot 后续可以按 jobId / 文件名再次取用。
 *
 * - 目录：`{账号数据目录}/posters/`（0700，按邮箱哈希隔离）；
 * - 图片：`<jobId>-<本地时间>.<png|jpg|webp|gif>`（0600，原子写入）；
 * - 元数据：同名 `.json` sidecar（0600）：标题、补充要求、尺寸、保存时间、账号昵称；
 * - `list` 只读 sidecar，不加载图片字节。
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  PURPOSE_MAX,
  REQUIREMENT_MAX,
  STYLE_MAX,
  TITLE_MAX,
  ToolError,
  clampText,
  fileTimestamp,
  mimeForExtension,
  safeFileStem,
  sniffImageExtension,
  text,
} from './lib.mjs';

const MAX_LIST_LIMIT = 100;
const DEFAULT_LIST_LIMIT = 20;
const CONTENT_PREVIEW_MAX = 160;

/** @param {unknown} value */
function objectValue(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

export class PosterStore {
  /** @type {string} */
  #dir;

  /** @param {{ dir: string }} input */
  constructor(input) {
    this.#dir = path.resolve(input.dir);
  }

  get dir() {
    return this.#dir;
  }

  async #ensureDir() {
    await mkdir(this.#dir, { recursive: true, mode: 0o700 });
    await chmod(this.#dir, 0o700).catch(() => {});
  }

  /** 安全文件名：只允许本目录下的单层文件名。 */
  #pathForFile(fileName) {
    const base = path.basename(fileName);
    if (base !== fileName || base === '' || base === '.' || base === '..') {
      throw new ToolError('POSTER_PATH', '文件名不合法。');
    }
    const resolved = path.resolve(this.#dir, base);
    if (path.dirname(resolved) !== this.#dir) {
      throw new ToolError('POSTER_PATH', '文件不在插件海报目录内。');
    }
    return resolved;
  }

  /**
   * 读取 sidecar；文件不存在 / 损坏 / 结构不对都返回 null。
   * @param {string} sidecarPath
   */
  async #readMeta(sidecarPath) {
    let raw;
    try {
      raw = await readFile(sidecarPath, 'utf8');
    } catch {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    const meta = objectValue(parsed);
    if (meta === null) return null;
    const jobId = text(meta.jobId);
    const fileName = text(meta.fileName);
    if (jobId === '' || fileName === '') return null;
    return {
      version: 1,
      jobId,
      fileName,
      savedAt: Number.isFinite(meta.savedAt) ? Number(meta.savedAt) : 0,
      title: text(meta.title),
      contentPreview: text(meta.contentPreview),
      requirement: text(meta.requirement),
      style: text(meta.style),
      purpose: text(meta.purpose),
      sizePreset: text(meta.sizePreset),
      width: Number.isInteger(meta.width) ? meta.width : null,
      height: Number.isInteger(meta.height) ? meta.height : null,
      mime: text(meta.mime) || 'image/png',
      bytes: Number.isInteger(meta.bytes) ? meta.bytes : 0,
      hasReference: meta.hasReference === true,
      referenceDropped: meta.referenceDropped === true,
      templateId: text(meta.templateId) || null,
      account:
        objectValue(meta.account) === null
          ? null
          : {
              id: text(meta.account.id),
              nickname: text(meta.account.nickname),
            },
    };
  }

  /** @param {Record<string, unknown>} meta */
  #withPath(meta) {
    return { ...meta, path: path.join(this.#dir, meta.fileName) };
  }

  /**
   * 已保存过该 jobId 时直接返回原记录（job 可重复查询，不能每次多写一份）。
   * @param {string} jobId
   */
  async findByJobId(jobId) {
    const stem = safeFileStem(jobId);
    let entries;
    try {
      entries = await readdir(this.#dir);
    } catch {
      return null;
    }
    const candidates = entries
      .filter((name) => name.startsWith(`${stem}-`) && name.endsWith('.json'))
      .sort();
    for (const name of candidates) {
      const sidecarPath = path.join(this.#dir, name);
      const meta = await this.#readMeta(sidecarPath);
      if (meta === null || meta.jobId !== jobId) continue;
      try {
        const info = await stat(path.join(this.#dir, meta.fileName));
        if (info.isFile()) return this.#withPath(meta);
      } catch {
        // 图片被删 / 损坏：sidecar 是幽灵记录，删掉让 save 重新写。
      }
      await rm(sidecarPath, { force: true }).catch(() => {});
    }
    return null;
  }

  /**
   * 保存一张生成结果。
   * @param {{
   *   jobId: string,
   *   bytes: Buffer,
   *   mime?: string,
   *   title?: string,
   *   content?: string,
   *   requirement?: string,
   *   style?: string,
   *   purpose?: string,
   *   sizePreset?: string,
   *   width?: number | null,
   *   height?: number | null,
   *   hasReference?: boolean,
   *   referenceDropped?: boolean,
   *   templateId?: string | null,
   *   account?: { id: string, nickname: string } | null,
   * }} input
   */
  async save(input) {
    const jobId = text(input.jobId);
    if (jobId === '') throw new ToolError('POSTER_JOB_ID', '缺少生成任务编号，无法保存图片。');
    const existing = await this.findByJobId(jobId);
    if (existing !== null) return existing;

    const ext = sniffImageExtension(input.bytes);
    if (ext === null) {
      throw new ToolError(
        'POSTER_IMAGE_INVALID',
        '海报服务返回的内容不是可识别的图片（png / jpg / webp / gif），已拒绝保存。',
      );
    }
    const mime = text(input.mime) || mimeForExtension(ext);
    const stem = safeFileStem(jobId);
    const fileName = `${stem}-${fileTimestamp()}.${ext}`;
    const imagePath = this.#pathForFile(fileName);
    const sidecarPath = `${imagePath}.json`;
    const temporary = `${imagePath}.${randomBytes(6).toString('hex')}.tmp`;

    await this.#ensureDir();
    const metadata = {
      version: 1,
      jobId,
      fileName,
      savedAt: Date.now(),
      title: clampText(input.title, TITLE_MAX),
      contentPreview: clampText(input.content, CONTENT_PREVIEW_MAX),
      requirement: clampText(input.requirement, REQUIREMENT_MAX),
      style: clampText(input.style, STYLE_MAX),
      purpose: clampText(input.purpose, PURPOSE_MAX),
      sizePreset: text(input.sizePreset) || 'xhs-vertical',
      width: Number.isInteger(input.width) ? input.width : null,
      height: Number.isInteger(input.height) ? input.height : null,
      mime,
      bytes: input.bytes.length,
      hasReference: input.hasReference === true,
      referenceDropped: input.referenceDropped === true,
      templateId: text(input.templateId) || null,
      account: input.account ?? null,
    };
    try {
      await writeFile(temporary, input.bytes, { mode: 0o600 });
      await rename(temporary, imagePath);
    } catch (error) {
      await rm(temporary, { force: true });
      throw new ToolError(
        'POSTER_SAVE_FAILED',
        `图片保存到本机失败：${error instanceof Error ? error.message : String(error)}。` +
          `请检查插件数据目录是否可写：${this.#dir}`,
      );
    }
    const sidecarTemporary = `${sidecarPath}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      // sidecar 也走 temp+rename：崩溃不会留下半个 JSON，替换已有文件时 0600 也生效。
      await writeFile(sidecarTemporary, JSON.stringify(metadata, null, 2), { mode: 0o600 });
      await rename(sidecarTemporary, sidecarPath);
    } catch (error) {
      await rm(sidecarTemporary, { force: true }).catch(() => {});
      // 没有元数据就无法在 list 里找到它；删掉图片，避免留下孤儿文件。
      await rm(imagePath, { force: true }).catch(() => {});
      throw new ToolError(
        'POSTER_SAVE_FAILED',
        `图片已下载，但保存元数据失败：${error instanceof Error ? error.message : String(error)}。`,
      );
    }
    return this.#withPath(metadata);
  }

  /**
   * 删除某个 job 的图片与 sidecar（取消与保存赛跑时回滚刚写入的文件）。
   * @param {string} jobId
   */
  async removeByJobId(jobId) {
    const found = await this.findByJobId(jobId);
    if (found === null) return false;
    await rm(found.path, { force: true }).catch(() => {});
    await rm(`${found.path}.json`, { force: true }).catch(() => {});
    return true;
  }

  /**
   * 按 jobId 或文件名读取已保存的图片。
   * @param {{ jobId?: string, fileName?: string }} input
   * @returns {Promise<{ meta: Record<string, unknown>, bytes: Buffer } | null>}
   */
  async read(input) {
    const jobId = text(input.jobId);
    const fileName = text(input.fileName);
    let meta = null;
    // 工具描述承诺 job_id 优先：两者都传时以 job_id 为准。
    if (jobId !== '') {
      const found = await this.findByJobId(jobId);
      if (found !== null) meta = found;
    }
    if (meta === null && fileName !== '') {
      meta = await this.#readMeta(`${this.#pathForFile(path.basename(fileName))}.json`);
    }
    if (meta === null) return null;
    const imagePath = this.#pathForFile(meta.fileName);
    let bytes;
    try {
      bytes = await readFile(imagePath);
    } catch {
      return null;
    }
    return { meta: this.#withPath(meta), bytes };
  }

  /**
   * 最近的保存记录（新 → 旧）。只读 sidecar，损坏项跳过。
   * @param {{ limit?: number }} [input]
   */
  async list(input = {}) {
    const rawLimit = Number.isInteger(input.limit) ? input.limit : DEFAULT_LIST_LIMIT;
    const limit = Math.min(Math.max(rawLimit, 1), MAX_LIST_LIMIT);
    let entries;
    try {
      entries = await readdir(this.#dir);
    } catch {
      return { dir: this.#dir, count: 0, posters: [] };
    }
    const sidecars = entries.filter((name) => name.endsWith('.json'));
    const metas = [];
    for (const name of sidecars) {
      const meta = await this.#readMeta(path.join(this.#dir, name));
      if (meta === null) continue;
      // 图片被手动删除时不再列出，避免给 Bot 一个不存在的路径。
      try {
        const info = await stat(path.join(this.#dir, meta.fileName));
        if (!info.isFile()) continue;
      } catch {
        continue;
      }
      metas.push(this.#withPath(meta));
    }
    metas.sort((a, b) => b.savedAt - a.savedAt);
    return { dir: this.#dir, count: metas.length, posters: metas.slice(0, limit) };
  }
}
