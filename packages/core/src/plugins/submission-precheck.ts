import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  AppError,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_MAX_BYTES,
  PLUGIN_PACKAGE_MAX_BYTES,
  PLUGIN_SOURCE_MAX_LINES,
  countPluginSourceLines,
  isPluginPackagePath,
  isPluginTextSourceFile,
  missingDeclaredPluginEntries,
  pluginSubmissionReviewResultSchema,
  type PluginManifest,
  type PluginSubmissionReviewResult,
  type PluginsSubmissionPrecheckOutput,
} from '@kepcup/shared';
import {
  EntryPathTracker,
  extractZip,
  ZipArchive,
  safeEntryPath,
  type ZipErrorFactory,
} from '@kepcup/package-guard';
import type { LlmRoute } from '../agent/llm-router.js';
import { parsePluginManifestText } from './manifest-loader.js';
import {
  formatPluginReviewBlockedMessage,
  runPluginSubmissionReview,
} from './submission-review.js';

/**
 * 投稿前本地预审（设计 72 §4.3 / §7 第 5 条）：
 * 1) 入参必须是用户已打包好的 `.kepcup` 插件包文件（不允许选择插件源码目录 / 文件夹）；
 * 2) 静态预检：体积上限（200MiB）、ZIP 结构（路径越界 / 符号链接 / 重复路径；第三方打包器
 *    写入的目录条目（尾斜杠，如 `dist/`）容忍并跳过，不计入文件统计与声明文件存在性）、
 *    manifest、清单声明的包内文件存在性、「单文件 ≤5000 行」规则，计算 sha256 与大小；
 * 3) 解压到系统临时目录（`os.tmpdir()` 下专属目录）后由独立预审 agent（pi loop 只读
 *    审查解包后的源码，防恶意代码）——不通过或无法完成一律拒绝投稿
 *    （`PLUGIN_REVIEW_BLOCKED` / `PLUGIN_REVIEW_FAILED`）。临时目录无论成功、失败还是
 *    被拦截都在 finally 中清理（强杀遗留的超 24h 残留由下一次预审顺手清理）；不修改
 *    用户所选的 `.kepcup` 文件。
 */
const zipError: ZipErrorFactory = (message) => new AppError('PLUGIN_INVALID', message);

/** 预审被取消时统一报此错（上层按尝试序号丢弃结果，不会写入条目状态）。 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AppError('PLUGIN_REVIEW_FAILED', '本地预审已取消');
}

/** 临时解包目录前缀（`os.tmpdir()` 下的专属目录，precheck 结束 / 过期清理按此前缀识别）。 */
const TEMP_DIR_PREFIX = 'kepcup-plugin-submission-';
/** 被强杀 / 断电遗留的临时解包目录的保留时长：超过即由下一次预审顺手清理。 */
const STALE_TEMP_DIR_MS = 24 * 60 * 60 * 1000;

/** 清理上次崩溃 / 强杀遗留的过期解包目录（只动本前缀且超过 24h 的目录）。 */
async function cleanupStaleTempDirs(tempParent: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(tempParent);
  } catch {
    return;
  }
  const cutoff = Date.now() - STALE_TEMP_DIR_MS;
  for (const name of names) {
    if (!name.startsWith(TEMP_DIR_PREFIX)) continue;
    const target = path.join(tempParent, name);
    try {
      const info = await stat(target);
      if (!info.isDirectory() || info.mtimeMs >= cutoff) continue;
      await rm(target, { recursive: true, force: true });
    } catch {
      // 单个残留目录清理失败不影响本次预审。
    }
  }
}

export interface SubmissionPrecheckDeps {
  /** 可选：覆盖临时解包目录的父目录（缺省系统临时目录 `os.tmpdir()`；测试可注入）。 */
  tempParentDir?: string;
  /** 可选：取消信号（条目被删除 / 重新选择文件 / 应用关闭）：中途作废并释放模型调用。 */
  signal?: AbortSignal;
  /** 解析独立预审 agent 的模型路由；null 或缺失 = 没有可用模型（fail-closed）。 */
  resolveRoute?: () => Promise<LlmRoute | null>;
  /** 测试注入：替换独立预审 agent 的运行器（缺省走真实 pi loop）。 */
  review?: (input: {
    rootDir: string;
    manifest: PluginManifest;
    signal?: AbortSignal;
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

/** 静态检查一个 `.kepcup` 文件（ZIP 结构 / manifest / 声明文件 / 单文件 ≤5000 行 / sha256）。 */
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
    // 与服务端 submission_package.go 同口径：目录条目（尾斜杠，如 `dist/`）容忍并跳过，
    // 只做路径安全校验与重复 / 文件目录冲突检测；文件条目仍拒绝空路径段（`a//b`）等。
    // 方向说明：服务端会先 TrimPrefix("./")，本地这里更严——`./plugin.json` 这类带 `./`
    // 前缀的条目会被本地拒绝（不会漏拦服务端会拒的条目）；如要放宽需同步服务端口径。
    const paths = new EntryPathTracker(zipError);
    const entryNames: string[] = [];
    for (const entry of zip.entries) {
      const safe = safeEntryPath(entry.name, zipError);
      if (entry.isSymlink)
        throw new AppError('PLUGIN_INVALID', `包内含符号链接，已拒绝：${entry.name}`);
      paths.add(safe, entry.isDirectory, entry.name);
      // 目录条目只参与安全校验与冲突检测，不计入文件列表 / 行数 / 声明文件存在性。
      if (entry.isDirectory) continue;
      entryNames.push(safe);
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

    const missing = missingDeclaredPluginEntries(manifest, entryNames);
    if (missing.length > 0) {
      throw new AppError(
        'PLUGIN_INVALID',
        `plugin.json 声明的包内文件缺失：${missing.slice(0, 5).join('、')}${missing.length > 5 ? ` 等 ${missing.length} 项` : ''}`,
      );
    }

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

/** 解包 `.kepcup` 到系统临时目录并运行独立预审 agent；无论成败都清理临时目录。 */
async function reviewExtractedPackage(
  packagePath: string,
  deps: SubmissionPrecheckDeps,
  manifest: PluginManifest,
): Promise<PluginSubmissionReviewResult> {
  const tempParent = deps.tempParentDir ?? tmpdir();
  const signal = deps.signal;
  throwIfAborted(signal);
  await mkdir(tempParent, { recursive: true });
  await cleanupStaleTempDirs(tempParent);
  const rootDir = await mkdtemp(path.join(tempParent, TEMP_DIR_PREFIX));
  try {
    const zip = await ZipArchive.open(packagePath, { error: zipError, label: '.kepcup' });
    try {
      await extractZip(zip, rootDir, { error: zipError, label: '.kepcup' });
    } finally {
      await zip.close();
    }
    throwIfAborted(signal);
    const review =
      deps.review ??
      (async (input: { rootDir: string; manifest: PluginManifest; signal?: AbortSignal }) => {
        const route = deps.resolveRoute ? await deps.resolveRoute() : null;
        if (route === null) {
          throw new AppError('PLUGIN_REVIEW_FAILED', '未配置可用的模型，无法完成本地预审');
        }
        return await runPluginSubmissionReview({
          ...input,
          route,
          ...(deps.maxTurns !== undefined ? { maxTurns: deps.maxTurns } : {}),
          ...(deps.timeoutMs !== undefined ? { timeoutMs: deps.timeoutMs } : {}),
          ...(signal !== undefined ? { signal } : {}),
        });
      });
    const result = await review({ rootDir, manifest, ...(signal !== undefined ? { signal } : {}) });
    throwIfAborted(signal);
    const parsed = pluginSubmissionReviewResultSchema.safeParse(result);
    if (!parsed.success) {
      throw new AppError('PLUGIN_REVIEW_FAILED', '预审结论格式无效');
    }
    return parsed.data;
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

/** 投稿本地预审完整流程：静态预检所选 `.kepcup` → 解压到临时目录 → 独立 agent 安全审查。 */
export async function precheckPluginSubmission(
  inputPath: string,
  deps: SubmissionPrecheckDeps,
): Promise<PluginsSubmissionPrecheckOutput> {
  if (typeof inputPath !== 'string' || !path.isAbsolute(inputPath)) {
    throw new AppError('INVALID_INPUT', '请提供 .kepcup 插件包文件的绝对路径');
  }
  let info;
  try {
    info = await lstat(inputPath);
  } catch {
    throw new AppError('NOT_FOUND', `找不到文件：${inputPath}`);
  }
  if (info.isSymbolicLink()) {
    throw new AppError('PLUGIN_INVALID', '所选路径不能是符号链接');
  }
  if (info.isDirectory()) {
    throw new AppError('PLUGIN_INVALID', '请选择已打包好的 .kepcup 插件包文件，不支持选择文件夹');
  }
  if (!info.isFile()) {
    throw new AppError('PLUGIN_INVALID', '所选路径不是文件');
  }
  if (!isPluginPackagePath(inputPath)) {
    throw new AppError('PLUGIN_INVALID', '请选择 .kepcup 插件包文件');
  }

  const inspected = await inspectPluginPackage(inputPath);
  throwIfAborted(deps.signal);
  const reviewResult = await reviewExtractedPackage(inputPath, deps, inspected.manifest);
  throwIfAborted(deps.signal);
  if (reviewResult.verdict === 'block') {
    throw new AppError('PLUGIN_REVIEW_BLOCKED', formatPluginReviewBlockedMessage(reviewResult), {
      review: reviewResult,
    });
  }

  return {
    fileName: inspected.fileName,
    sizeBytes: inspected.sizeBytes,
    sha256: inspected.sha256,
    pluginId: inspected.pluginId,
    version: inspected.version,
    name: inspected.name,
    description: inspected.description,
    author: inspected.author,
    review: reviewResult,
  };
}
