import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  AppError,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_MAX_BYTES,
  PLUGIN_PACKAGE_MAX_BYTES,
  PLUGIN_SOURCE_MAX_LINES,
  countPluginSourceLines,
  isPluginTextSourceFile,
  pluginSubmissionReviewResultSchema,
  type PluginManifest,
  type PluginSubmissionReviewResult,
  type PluginsSubmissionPrecheckOutput,
} from '@kepcup/shared';
import { extractZip, ZipArchive, safeEntryPath, type ZipErrorFactory } from '@kepcup/package-guard';
import type { LlmRoute } from '../agent/llm-router.js';
import { parsePluginManifestText } from './manifest-loader.js';
import { packPluginSourceDirectory } from './submission-pack.js';
import {
  formatPluginReviewBlockedMessage,
  runPluginSubmissionReview,
} from './submission-review.js';

/**
 * 投稿前本地预审（设计 72 §4.3 / §7 第 5 条）：
 * 1) 入参可为插件源码目录（本地打包成 `.kepcup` 缓存在 `{cacheDir}/plugin-submission/`）
 *    或既有 `.kepcup` 包文件（向后兼容）；
 * 2) 静态预检：体积上限（200MiB）、ZIP 结构（路径越界 / 符号链接 / 重复路径）、manifest、
 *    「单文件 ≤5000 行」规则，计算 sha256 与大小；
 * 3) 独立预审 agent（pi loop 只读审查解包后的源码，防恶意代码）——不通过或无法完成一律
 *    拒绝投稿（`PLUGIN_REVIEW_BLOCKED` / `PLUGIN_REVIEW_FAILED`）。不修改用户所选目录。
 */
const zipError: ZipErrorFactory = (message) => new AppError('PLUGIN_INVALID', message);

export interface SubmissionPrecheckDeps {
  /** 应用缓存目录（`AppPaths.cacheDir`）；打包产物与临时解包目录落在此处下。 */
  cacheDir: string;
  /** 解析独立预审 agent 的模型路由；null 或缺失 = 没有可用模型（fail-closed）。 */
  resolveRoute?: () => Promise<LlmRoute | null>;
  /** 测试注入：替换独立预审 agent 的运行器（缺省走真实 pi loop）。 */
  review?: (input: {
    rootDir: string;
    manifest: PluginManifest;
  }) => Promise<PluginSubmissionReviewResult>;
  maxTurns?: number;
  timeoutMs?: number;
}

export interface PluginPackageInspection {
  fileName: string;
  sizeBytes: number;
  sha256: string;
  pluginId: string;
  version: string;
  name: string;
  description: string;
  author: string | null;
  manifest: PluginManifest;
}

/** 静态检查一个 `.kepcup` 文件（ZIP 结构 / manifest / 单文件 ≤5000 行 / sha256）。 */
export async function inspectPluginPackage(filePath: string): Promise<PluginPackageInspection> {
  let info;
  try {
    info = await stat(filePath);
  } catch {
    throw new AppError('NOT_FOUND', `找不到文件：${filePath}`);
  }
  if (!info.isFile()) throw new AppError('PLUGIN_INVALID', '所选路径不是文件');
  if (info.size <= 0) throw new AppError('PLUGIN_INVALID', '插件包为空');
  if (info.size > PLUGIN_PACKAGE_MAX_BYTES) {
    throw new AppError(
      'PLUGIN_INVALID',
      `插件包超过 ${Math.floor(PLUGIN_PACKAGE_MAX_BYTES / 1024 / 1024)}MiB 上限`,
    );
  }

  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    const buffer = chunk as Buffer;
    sizeBytes += buffer.length;
    if (sizeBytes > PLUGIN_PACKAGE_MAX_BYTES) {
      throw new AppError('PLUGIN_INVALID', '插件包超过 200MiB 上限');
    }
    hash.update(buffer);
  }
  const sha256 = hash.digest('hex');

  const zip = await ZipArchive.open(filePath, { error: zipError, label: '.kepcup' });
  try {
    const names = new Set<string>();
    for (const entry of zip.entries) {
      // 与服务端 normalizeZipEntryPath 同口径：目录条目（尾斜杠）与空路径段一律拒绝，
      // 否则本地预审 PASS、上传后才被 Connect 以 PLUGIN_PACKAGE_INVALID 拒绝。
      // 方向说明：服务端会先 TrimPrefix("./")，本地这里更严——`./plugin.json` 这类带 `./`
      // 前缀的条目会被本地拒绝（不会漏拦服务端会拒的条目）；如要放宽需同步服务端口径。
      if (entry.name.endsWith('/') || entry.name.split('/').includes('')) {
        throw new AppError(
          'PLUGIN_INVALID',
          `包内含目录条目或非法路径（不允许尾斜杠 / 空路径段）：${entry.name}`,
        );
      }
      const safe = safeEntryPath(entry.name, zipError);
      if (entry.isSymlink)
        throw new AppError('PLUGIN_INVALID', `包内含符号链接，已拒绝：${entry.name}`);
      const key = safe.toLowerCase();
      if (names.has(key)) throw new AppError('PLUGIN_INVALID', `包内有重复路径：${entry.name}`);
      names.add(key);
    }
    const manifestEntry = zip.entries.find((entry) => entry.name === PLUGIN_MANIFEST_FILE);
    if (manifestEntry === undefined) {
      throw new AppError(
        'PLUGIN_INVALID',
        `包里没有 ${PLUGIN_MANIFEST_FILE}（不是 .kepcup 插件包？）`,
      );
    }
    if (manifestEntry.size > PLUGIN_MANIFEST_MAX_BYTES) {
      throw new AppError('PLUGIN_INVALID', `${PLUGIN_MANIFEST_FILE} 过大`);
    }
    const manifest = parsePluginManifestText((await zip.read(manifestEntry)).toString('utf8'), {
      requireUsage: true,
    });

    const violations: string[] = [];
    for (const entry of zip.entries) {
      if (entry.isDirectory || entry.size === 0) continue;
      if (!isPluginTextSourceFile(entry.name)) continue;
      const text = (await zip.read(entry)).toString('utf8');
      const lines = countPluginSourceLines(text);
      if (lines > PLUGIN_SOURCE_MAX_LINES) {
        violations.push(`${entry.name}（${lines} 行）`);
      }
    }
    if (violations.length > 0) {
      throw new AppError(
        'PLUGIN_INVALID',
        `单文件不能超过 ${PLUGIN_SOURCE_MAX_LINES} 行：${violations.slice(0, 3).join('、')}${violations.length > 3 ? ` 等 ${violations.length} 个文件` : ''}`,
      );
    }

    return {
      fileName: path.basename(filePath).slice(0, 255),
      sizeBytes,
      sha256,
      pluginId: manifest.id,
      version: manifest.version,
      name: manifest.name,
      description: manifest.description.slice(0, 500),
      author: manifest.author?.name !== undefined ? manifest.author.name.slice(0, 100) : null,
      manifest,
    };
  } finally {
    await zip.close();
  }
}

/** 解包 `.kepcup` 到临时目录并运行独立预审 agent；结束后清理临时目录。 */
async function reviewExtractedPackage(
  packagePath: string,
  deps: SubmissionPrecheckDeps,
  manifest: PluginManifest,
): Promise<PluginSubmissionReviewResult> {
  const reviewBase = path.join(deps.cacheDir, 'plugin-submission');
  await mkdir(reviewBase, { recursive: true });
  const rootDir = await mkdtemp(path.join(reviewBase, 'review-'));
  try {
    const zip = await ZipArchive.open(packagePath, { error: zipError, label: '.kepcup' });
    try {
      await extractZip(zip, rootDir, { error: zipError, label: '.kepcup' });
    } finally {
      await zip.close();
    }
    const review =
      deps.review ??
      (async (input: { rootDir: string; manifest: PluginManifest }) => {
        const route = deps.resolveRoute ? await deps.resolveRoute() : null;
        if (route === null) {
          throw new AppError('PLUGIN_REVIEW_FAILED', '未配置可用的模型，无法完成本地预审');
        }
        return await runPluginSubmissionReview({
          ...input,
          route,
          ...(deps.maxTurns !== undefined ? { maxTurns: deps.maxTurns } : {}),
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
        });
      });
    const result = await review({ rootDir, manifest });
    const parsed = pluginSubmissionReviewResultSchema.safeParse(result);
    if (!parsed.success) {
      throw new AppError('PLUGIN_REVIEW_FAILED', '预审结论格式无效');
    }
    return parsed.data;
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

/** 投稿本地预审完整流程：目录打包（如有需要）→ 静态预检 → 独立 agent 安全审查。 */
export async function precheckPluginSubmission(
  inputPath: string,
  deps: SubmissionPrecheckDeps,
): Promise<PluginsSubmissionPrecheckOutput> {
  if (typeof inputPath !== 'string' || !path.isAbsolute(inputPath)) {
    throw new AppError('INVALID_INPUT', '请提供插件源码目录或插件包的绝对路径');
  }
  let info;
  try {
    info = await lstat(inputPath);
  } catch {
    throw new AppError('NOT_FOUND', `找不到路径：${inputPath}`);
  }
  if (info.isSymbolicLink()) {
    throw new AppError('PLUGIN_INVALID', '所选路径不能是符号链接');
  }

  let packagePath: string;
  let fileNameHint: string | null = null;
  if (info.isDirectory()) {
    const packed = await packPluginSourceDirectory(inputPath, { cacheDir: deps.cacheDir });
    packagePath = packed.path;
    fileNameHint = packed.fileName;
  } else if (info.isFile()) {
    packagePath = inputPath;
  } else {
    throw new AppError('PLUGIN_INVALID', '所选路径既不是目录也不是文件');
  }

  const inspected = await inspectPluginPackage(packagePath);
  const reviewResult = await reviewExtractedPackage(packagePath, deps, inspected.manifest);
  if (reviewResult.verdict === 'block') {
    throw new AppError('PLUGIN_REVIEW_BLOCKED', formatPluginReviewBlockedMessage(reviewResult), {
      review: reviewResult,
    });
  }

  return {
    fileName: fileNameHint ?? inspected.fileName,
    sizeBytes: inspected.sizeBytes,
    sha256: inspected.sha256,
    pluginId: inspected.pluginId,
    version: inspected.version,
    name: inspected.name,
    description: inspected.description,
    author: inspected.author,
    packagePath,
    review: reviewResult,
  };
}
