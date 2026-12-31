import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { AppError, PLUGIN_PACKAGE_MAX_BYTES, type PluginManifest } from '@kepcup/shared';
import { buildZipBuffer, safeEntryPath, type ZipWriteEntry } from '@kepcup/package-guard';
import { parsePluginManifestText } from './manifest-loader.js';

/**
 * 投稿前把用户选择的插件源码目录打包成 \`.kepcup\`（设计 72 §4.3 / §7 第 5 条）。
 *
 * 排除规则与 \`kepcup-app pack\`（packages/app-validator/src/plugin/pack.ts）保持一致：
 * \`.git\` / \`node_modules\` / \`.DS_Store\` / 旧 \`.kepcup\` / \`.kepcup-ignore\` 自身，
 * 以及 \`.kepcup-ignore\` 声明的相对路径与目录；符号链接与非常规文件一律拒绝。
 * 打包产物按内容 sha256 存入缓存目录（\`{cacheDir}/plugin-submission/{sha256}.kepcup\`），
 * 同一份源码重复预审不会重复写盘；命中缓存时校验内容哈希，不一致则原子重写。
 * 缓存目录随打包顺手清理：删除超过 24 小时的旧缓存，并最多保留最近 20 个包。
 *
 * 与 \`kepcup-app pack\` 的差异（S-1 文档化）：这里只校验 ZIP 结构 / manifest schema /
 * 清单声明的包内文件存在性 / 单文件 ≤5000 行，不运行 \`validatePlugin\` 的完整市场规则
 * （不强制要求 plugin.icon，也不产出 warn / info 级报告；服务端投稿复审会再校验一次）。
 *
 * 注意：这里不会执行插件目录内的构建脚本（如 \`build.mjs\`）——执行不可信源码本身就是
 * 恶意代码风险；执行型插件需要在投稿前由作者自行完成构建（\`dist/\` 已产出）。
 */
const SKIPPED_NAMES = new Set(['.git', 'node_modules', '.DS_Store', '.kepcup-ignore']);
const SUBMISSION_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SUBMISSION_CACHE_MAX_ENTRIES = 20;

interface IgnoreRules {
  exact: Set<string>;
  prefixes: string[];
}

async function readIgnoreRules(root: string): Promise<IgnoreRules> {
  const exact = new Set<string>();
  const prefixes: string[] = [];
  let text: string;
  try {
    text = await readFile(path.join(root, '.kepcup-ignore'), 'utf8');
  } catch {
    return { exact, prefixes };
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const normalized = line.replace(/^\.\//, '');
    if (
      normalized.includes('\\') ||
      normalized.startsWith('/') ||
      normalized.split('/').includes('..')
    ) {
      throw new AppError('PLUGIN_INVALID', `.kepcup-ignore 含非法路径：${line}`);
    }
    if (normalized.endsWith('/')) prefixes.push(normalized.slice(0, -1));
    else exact.add(normalized);
  }
  return { exact, prefixes };
}

function ignored(relative: string, rules: IgnoreRules): boolean {
  if (rules.exact.has(relative)) return true;
  return rules.prefixes.some((prefix) => relative === prefix || relative.startsWith(`${prefix}/`));
}

async function collectEntries(root: string): Promise<ZipWriteEntry[]> {
  const rules = await readIgnoreRules(root);
  const entries: ZipWriteEntry[] = [];
  let unpacked = 0;
  const walk = async (relative: string): Promise<void> => {
    const absolute = relative === '' ? root : path.join(root, ...relative.split('/'));
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      throw new AppError(
        'PLUGIN_INVALID',
        `源码目录不能包含符号链接（拒绝打包）：${relative === '' ? '.' : relative}`,
      );
    }
    if (info.isDirectory()) {
      if (relative !== '') entries.push({ name: `${safeEntryPath(relative)}/` });
      const children = (await readdir(absolute)).sort();
      for (const child of children) {
        const childRelative = relative === '' ? child : `${relative}/${child}`;
        if (SKIPPED_NAMES.has(child)) continue;
        if (ignored(childRelative, rules)) continue;
        await walk(childRelative);
      }
      return;
    }
    if (!info.isFile()) {
      throw new AppError(
        'PLUGIN_INVALID',
        `源码目录含非常规文件（拒绝打包）：${relative === '' ? '.' : relative}`,
      );
    }
    const base = path.basename(relative);
    if (base === '.DS_Store' || base.toLowerCase().endsWith('.kepcup')) return;
    // 先看文件声明大小，再读入内存：单个超大文件不先吃掉内存。
    if (unpacked + info.size > PLUGIN_PACKAGE_MAX_BYTES) {
      throw new AppError(
        'PLUGIN_INVALID',
        `插件包超过 ${Math.floor(PLUGIN_PACKAGE_MAX_BYTES / 1024 / 1024)}MiB 上限`,
      );
    }
    const data = await readFile(absolute);
    unpacked += data.length;
    if (unpacked > PLUGIN_PACKAGE_MAX_BYTES) {
      throw new AppError(
        'PLUGIN_INVALID',
        `插件包超过 ${Math.floor(PLUGIN_PACKAGE_MAX_BYTES / 1024 / 1024)}MiB 上限`,
      );
    }
    entries.push({
      name: safeEntryPath(relative),
      data,
      mode: (info.mode & 0o111) !== 0 ? 0o755 : 0o644,
    });
  };
  await walk('');
  return entries;
}

/** 校验 plugin.json 声明的包内文件确实在包里（对齐 pack 的贡献文件存在性检查）。 */
function assertDeclaredEntriesPresent(manifest: PluginManifest, entries: ZipWriteEntry[]): void {
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const entry of entries) {
    if (entry.name.endsWith('/')) dirs.add(entry.name.slice(0, -1));
    else files.add(entry.name);
  }
  const missing: string[] = [];
  if (manifest.icon !== undefined && !files.has(manifest.icon)) {
    missing.push(`图标 ${manifest.icon}`);
  }
  for (const skill of manifest.contributions.skills) {
    const dir = skill.dir.replace(/\/$/, '');
    if (!dirs.has(dir)) missing.push(`技能目录 ${dir}`);
    const skillFile = `${dir}/SKILL.md`;
    if (!files.has(skillFile)) missing.push(skillFile);
  }
  for (const connector of manifest.contributions.connectors) {
    if (!files.has(connector.file)) missing.push(connector.file);
  }
  for (const mcp of manifest.contributions.mcp) {
    if (mcp.kind === 'mcpb' && !files.has(mcp.file)) missing.push(mcp.file);
  }
  if (manifest.runtime !== undefined && !files.has(manifest.runtime.entry)) {
    missing.push(`runtime.entry ${manifest.runtime.entry}`);
  }
  if (missing.length > 0) {
    throw new AppError(
      'PLUGIN_INVALID',
      `plugin.json 声明的包内文件缺失：${missing.slice(0, 5).join('、')}${missing.length > 5 ? ` 等 ${missing.length} 项` : ''}`,
    );
  }
}

async function sha256OfFile(filePath: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Buffer);
  }
  return hash.digest('hex');
}

/** 清理投稿缓存目录：删除 >24h 的旧包 / 临时文件与已损坏条目，最多保留最近 20 个包。 */
async function pruneSubmissionCache(cacheRoot: string, keepPath: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(cacheRoot);
  } catch {
    return;
  }
  const now = Date.now();
  const candidates: Array<{ abs: string; mtimeMs: number }> = [];
  for (const name of names) {
    const abs = path.join(cacheRoot, name);
    if (abs === keepPath) continue;
    let info;
    try {
      info = await lstat(abs);
    } catch {
      continue;
    }
    if (info.isSymbolicLink() || !info.isFile()) continue;
    const age = now - info.mtimeMs;
    const isTmp = name.endsWith('.tmp');
    if (age > SUBMISSION_CACHE_TTL_MS || (isTmp && age > 60 * 60 * 1000)) {
      await rm(abs, { force: true }).catch(() => undefined);
      continue;
    }
    if (name.endsWith('.kepcup')) candidates.push({ abs, mtimeMs: info.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const extra of candidates.slice(SUBMISSION_CACHE_MAX_ENTRIES - 1)) {
    await rm(extra.abs, { force: true }).catch(() => undefined);
  }
}

export interface PackedSubmissionDirectory {
  /** 缓存里的 \`.kepcup\` 绝对路径（可直接用于上传）。 */
  path: string;
  sha256: string;
  sizeBytes: number;
  manifest: PluginManifest;
  fileName: string;
}

export async function packPluginSourceDirectory(
  dirPath: string,
  options: { cacheDir: string },
): Promise<PackedSubmissionDirectory> {
  if (!path.isAbsolute(dirPath)) {
    throw new AppError('INVALID_INPUT', '请提供插件源码目录的绝对路径');
  }
  let info;
  try {
    info = await lstat(dirPath);
  } catch {
    throw new AppError('NOT_FOUND', `找不到目录：${dirPath}`);
  }
  if (info.isSymbolicLink()) {
    throw new AppError('PLUGIN_INVALID', '所选路径不能是符号链接');
  }
  if (!info.isDirectory()) {
    throw new AppError('PLUGIN_INVALID', '所选路径不是目录');
  }

  const entries = await collectEntries(dirPath);
  const manifestEntry = entries.find((entry) => entry.name === 'plugin.json');
  if (manifestEntry === undefined) {
    throw new AppError('PLUGIN_INVALID', '源码目录缺少 plugin.json（不是插件源码目录？）');
  }
  const manifest = parsePluginManifestText(
    Buffer.from(manifestEntry.data ?? new Uint8Array()).toString('utf8'),
    { requireUsage: true },
  );
  assertDeclaredEntriesPresent(manifest, entries);

  let bytes: Buffer;
  try {
    bytes = buildZipBuffer(entries, {
      error: (message) => new AppError('PLUGIN_INVALID', message),
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError(
      'PLUGIN_INVALID',
      `无法生成插件包：${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (bytes.length > PLUGIN_PACKAGE_MAX_BYTES) {
    throw new AppError(
      'PLUGIN_INVALID',
      `插件包超过 ${Math.floor(PLUGIN_PACKAGE_MAX_BYTES / 1024 / 1024)}MiB 上限`,
    );
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const cacheRoot = path.join(options.cacheDir, 'plugin-submission');
  await mkdir(cacheRoot, { recursive: true });
  const target = path.join(cacheRoot, `${sha256}.kepcup`);
  let exists = false;
  try {
    const existing = await lstat(target);
    if (existing.isFile() && !existing.isSymbolicLink() && existing.size === bytes.length) {
      // 内容寻址缓存命中必须校验内容哈希：缓存被替换 / 截断时重新打包并原子替换。
      exists = (await sha256OfFile(target).catch(() => null)) === sha256;
    }
  } catch {
    exists = false;
  }
  if (!exists) {
    const tmp = path.join(cacheRoot, `.${sha256}.${randomBytes(4).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, bytes, { mode: 0o600 });
      await rename(tmp, target);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }
  await pruneSubmissionCache(cacheRoot, target);
  return {
    path: target,
    sha256,
    sizeBytes: bytes.length,
    manifest,
    fileName: `${manifest.id.replaceAll('/', '__')}-${manifest.version}.kepcup`,
  };
}
