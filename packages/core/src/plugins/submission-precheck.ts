import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import {
  AppError,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MANIFEST_MAX_BYTES,
  PLUGIN_PACKAGE_MAX_BYTES,
  PLUGIN_SOURCE_MAX_LINES,
  countPluginSourceLines,
  isPluginTextSourceFile,
  type PluginsSubmissionPrecheckOutput,
} from '@kepcup/shared';
import { ZipArchive, safeEntryPath, type ZipErrorFactory } from '@kepcup/package-guard';
import { parsePluginManifestText } from './manifest-loader.js';

/**
 * 投稿前本地预审（设计 72 §4.3 / §7 第 5 条）：读取用户选择的 `.kepcup` 文件——
 * 校验体积上限（200MiB）、ZIP 结构（路径越界 / 符号链接 / 重复路径）、manifest，
 * 以及「单文件 ≤500 行」新规则（文本源码文件超限阻止投稿并提示），同时计算
 * sha256 与大小供直传票据使用。不修改任何文件。
 */
const zipError: ZipErrorFactory = (message) => new AppError('PLUGIN_INVALID', message);

export async function precheckPluginPackage(
  filePath: string,
): Promise<PluginsSubmissionPrecheckOutput> {
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
    throw new AppError('INVALID_INPUT', '请提供插件包的绝对路径');
  }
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
    };
  } finally {
    await zip.close();
  }
}
