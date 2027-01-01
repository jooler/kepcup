/**
 * .kepcup 插件包本地预检（投稿前最后一道本机校验）。
 *
 * 口径对齐：
 * - packages/core/src/plugins/submission-precheck.ts（ZIP 结构 / 路径安全 / 符号链接 / 重复路径 /
 *   声明的包内文件存在性 / 单文件 ≤5000 行 / 清单 schema / usage 必填）；
 * - apps/connect/internal/pluginmarket/submission_package.go（≤200MiB、≤5000 条目、
 *   解压 ≤512MiB、plugin.json ≤64KiB、icon ≤64KiB 且 SVG/PNG 魔数、源码扩展名白名单与行数）。
 *
 * 这是对 zod 完整 manifest schema 的**精简复刻**：覆盖顶层字段、贡献数组与路径、字段 schema
 * 的通用规则；不覆盖各能力类型的全部专属约束（如 mail / im 专属字段组合、runtime 静态扫描）。
 * 未覆盖项在 validate_plugin / check_plugin_package 的结果里以 warning 说明。
 */
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import {
  ALLOWED_PLATFORMS,
  countTextLines,
  FIELD_KEY_PATTERN,
  ICON_MAX_BYTES,
  isPluginTextSourceFile,
  isReservedNamespace,
  isUsableIcon,
  isValidPluginId,
  isValidVersion,
  MANIFEST_MAX_BYTES,
  MCP_ID_PATTERN,
  PACKAGE_MAX_BYTES,
  PACKAGE_MAX_ENTRIES,
  PACKAGE_MAX_UNPACKED_BYTES,
  PLUGIN_INSTANCE_KINDS,
  SOURCE_LINE_SCAN_MAX_BYTES,
  SOURCE_MAX_LINES,
  text,
  ToolError,
  hashFile,
} from './lib.mjs';
import { normalizeZipEntryPath, ZipArchive } from './zip.mjs';

export const DEFAULT_PACKAGE_LIMITS = Object.freeze({
  packageMaxBytes: PACKAGE_MAX_BYTES,
  manifestMaxBytes: MANIFEST_MAX_BYTES,
  iconMaxBytes: ICON_MAX_BYTES,
  sourceMaxLines: SOURCE_MAX_LINES,
  maxEntries: PACKAGE_MAX_ENTRIES,
  maxUnpackedBytes: PACKAGE_MAX_UNPACKED_BYTES,
});

const TOP_LEVEL_KEYS = new Set([
  'format_version',
  'id',
  'name',
  'icon',
  'version',
  'description',
  'usage',
  'author',
  'homepage',
  'engines',
  'platforms',
  'contributions',
  'config',
  'instances',
  'runtime',
]);

const FIELD_TYPES = new Set(['string', 'number', 'boolean', 'directory', 'file']);
/** 宿主为 mcp 实例内置生成的字段键（对齐 shared PLUGIN_MCP_BUILTIN_INSTANCE_FIELD_KEYS）。 */
const RESERVED_INSTANCE_FIELD_KEYS = new Set(['label', 'url']);
const FIELD_KEYS = new Set([
  'key',
  'type',
  'title',
  'description',
  'required',
  'sensitive',
  'masked',
  'options',
  'maxLength',
  'multiline',
  'env',
  'multiple',
  'default',
  'min',
  'max',
]);

/** 包内相对路径安全规则（与 shared isSafePluginRelPath 同口径）。 */
export function isSafeRelPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 300) return false;
  if (value.includes('\\') || value.includes(':')) return false;
  if (value.startsWith('/')) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..') return false;
  }
  return true;
}

function runeLength(value) {
  return [...value].length;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isHttpsUrl(value, max = 500) {
  if (typeof value !== 'string' || value.length > max || value.trim() !== value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:';
  } catch {
    return false;
  }
}

function isPublicHttpsUrl(value, max = 2000) {
  if (!isHttpsUrl(value, max)) return false;
  let host;
  try {
    host = new URL(value).hostname.toLowerCase();
  } catch {
    return false;
  }
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    return false;
  }
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
  return host.includes('.');
}

/** 校验一组 PluginField（config.fields / instanceFields），返回错误与警告。 */
export function validateFieldList(fields, where, errors, warnings) {
  if (!Array.isArray(fields)) {
    errors.push(`${where} 必须是数组。`);
    return;
  }
  const seen = new Set();
  fields.forEach((field, index) => {
    const at = `${where}[${index}]`;
    if (!isPlainObject(field)) {
      errors.push(`${at} 必须是对象。`);
      return;
    }
    for (const key of Object.keys(field)) {
      if (!FIELD_KEYS.has(key)) errors.push(`${at} 含未声明字段：${key}`);
    }
    const key = text(field.key);
    if (!FIELD_KEY_PATTERN.test(key)) {
      errors.push(`${at}.key 不合法（只能包含字母、数字、下划线与连字符，1–64 字符）。`);
    } else if (seen.has(key)) {
      errors.push(`${at}.key 与其它字段重名：${key}`);
    } else {
      seen.add(key);
    }
    if (!FIELD_TYPES.has(field.type)) {
      errors.push(`${at}.type 必须是 string / number / boolean / directory / file 之一。`);
    }
    if (
      typeof field.title !== 'string' ||
      field.title.length === 0 ||
      runeLength(field.title) > 200
    ) {
      errors.push(`${at}.title 必须是 1–200 字符的字符串。`);
    }
    if (
      field.description !== undefined &&
      (typeof field.description !== 'string' || runeLength(field.description) > 2000)
    ) {
      errors.push(`${at}.description 必须是 ≤2000 字符的字符串。`);
    }
    for (const flag of ['required', 'sensitive', 'masked', 'multiple']) {
      if (field[flag] !== undefined && typeof field[flag] !== 'boolean') {
        errors.push(`${at}.${flag} 必须是布尔值。`);
      }
    }
    if (field.masked === true && (field.type !== 'string' || field.multiple === true)) {
      errors.push(`${at}.masked 只能用于 type=string 且 multiple=false 的字段。`);
    }
    if (field.sensitive === true && field.default !== undefined) {
      warnings.push(`${at} 是敏感字段却声明了 default（敏感字段的默认值不会被读取，建议删除）。`);
    }
    if (field.default !== undefined) {
      const expected =
        field.type === 'number' ? 'number' : field.type === 'boolean' ? 'boolean' : 'string';
      const checkScalar = (value) => typeof value === expected;
      const ok =
        field.multiple === true
          ? Array.isArray(field.default) && field.default.every(checkScalar)
          : checkScalar(field.default);
      if (!ok) warnings.push(`${at}.default 与字段类型（${field.type}）不一致。`);
    }
  });
}

/**
 * 读取并校验一个 .kepcup 插件包。
 * 路径不存在 / 不是文件 / 不是绝对路径时抛 ToolError；包内容不合规返回 ok=false + errors[]。
 * @param {string} filePath
 * @param {{ limits?: typeof DEFAULT_PACKAGE_LIMITS }} [options]
 */
export async function inspectPackageFile(filePath, options = {}) {
  const limits = { ...DEFAULT_PACKAGE_LIMITS, ...(options.limits ?? {}) };
  if (typeof filePath !== 'string' || filePath === '' || !path.isAbsolute(filePath)) {
    throw new ToolError('INVALID_INPUT', 'package_path 必须是本机绝对路径（.kepcup 文件）。');
  }
  let info;
  try {
    info = await lstat(filePath);
  } catch {
    throw new ToolError('NOT_FOUND', `找不到插件包文件：${filePath}`);
  }
  if (info.isSymbolicLink()) {
    throw new ToolError('INVALID_INPUT', '插件包路径不能是符号链接。');
  }
  if (!info.isFile()) {
    throw new ToolError(
      'INVALID_INPUT',
      'package_path 不是文件（不支持目录，请传入 .kepcup 插件包）。',
    );
  }
  const errors = [];
  const warnings = [];
  const result = {
    ok: false,
    filePath,
    fileName: path.basename(filePath),
    sizeBytes: info.size,
    sha256: null,
    pluginId: null,
    version: null,
    name: null,
    description: null,
    author: null,
    usagePresent: false,
    hasRuntime: false,
    entries: { files: 0, directories: 0 },
    unpackedBytes: 0,
    maxSourceLines: 0,
    maxSourceLinesFile: null,
    errors,
    warnings,
  };
  if (!filePath.toLowerCase().endsWith('.kepcup')) {
    errors.push('插件包文件名必须以 .kepcup 结尾。');
  }
  if (info.size <= 0) {
    errors.push('插件包为空。');
    return result;
  }
  if (info.size > limits.packageMaxBytes) {
    errors.push(`插件包超过 ${Math.floor(limits.packageMaxBytes / 1024 / 1024)}MiB 上限。`);
    return result;
  }
  const hashed = await hashFile(filePath);
  result.sizeBytes = hashed.sizeBytes;
  result.sha256 = hashed.sha256;
  if (hashed.sizeBytes > limits.packageMaxBytes) {
    errors.push(`插件包超过 ${Math.floor(limits.packageMaxBytes / 1024 / 1024)}MiB 上限。`);
    return result;
  }

  let zip;
  try {
    zip = await ZipArchive.open(filePath, { label: '.kepcup' });
  } catch (error) {
    errors.push(
      `不是有效的 .kepcup ZIP 包：${error instanceof Error ? error.message : String(error)}`,
    );
    return result;
  }
  try {
    const entries = zip.entries;
    if (entries.length === 0) {
      errors.push('插件包为空（没有任何 ZIP 条目）。');
      return result;
    }
    if (entries.length > limits.maxEntries) {
      errors.push(`插件包条目数超过 ${limits.maxEntries} 个上限。`);
      return result;
    }
    const files = new Map();
    const seen = new Map();
    let fileCount = 0;
    let directoryCount = 0;
    let unpacked = 0;
    for (const entry of entries) {
      const isDir = entry.name.endsWith('/');
      let safe;
      try {
        safe = normalizeZipEntryPath(entry.name, isDir);
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
        continue;
      }
      if (entry.isSymlink) {
        errors.push(`包内含符号链接，已拒绝：${safe}`);
        continue;
      }
      const key = safe.toLowerCase();
      if (seen.has(key)) {
        errors.push(`包内含重复路径（大小写不敏感）：${seen.get(key)} / ${safe}`);
        continue;
      }
      seen.set(key, safe);
      if (isDir) {
        directoryCount += 1;
        continue;
      }
      fileCount += 1;
      unpacked += entry.size;
      if (unpacked > limits.maxUnpackedBytes) {
        errors.push(
          `插件包解压后超过 ${Math.floor(limits.maxUnpackedBytes / 1024 / 1024)}MiB 上限。`,
        );
        return result;
      }
      files.set(safe, entry);
    }
    result.entries = { files: fileCount, directories: directoryCount };
    result.unpackedBytes = unpacked;
    if (fileCount === 0) {
      errors.push('插件包里没有任何文件。');
      return result;
    }

    const manifestEntry = files.get('plugin.json');
    let manifest = null;
    if (manifestEntry === undefined) {
      errors.push('插件包根目录缺少 plugin.json。');
    } else if (manifestEntry.size > limits.manifestMaxBytes) {
      errors.push(`plugin.json 超过 ${Math.floor(limits.manifestMaxBytes / 1024)}KiB 上限。`);
    } else {
      let manifestText;
      try {
        manifestText = (
          await zip.read(manifestEntry, { maxBytes: limits.manifestMaxBytes })
        ).toString('utf8');
      } catch (error) {
        errors.push(
          `读取 plugin.json 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (manifestText !== undefined) {
        try {
          const parsed = JSON.parse(manifestText);
          if (!isPlainObject(parsed)) errors.push('plugin.json 必须是 JSON 对象。');
          else manifest = parsed;
        } catch (error) {
          errors.push(
            `plugin.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }

    if (manifest !== null) {
      checkManifestFields(manifest, errors, warnings, result);
      // icon 文件校验
      if (typeof manifest.icon === 'string' && manifest.icon.trim() !== '') {
        const iconDecl = manifest.icon;
        if (!isSafeRelPath(iconDecl)) {
          errors.push(`plugin.json 的 icon 路径不安全：${iconDecl}`);
        } else {
          const iconEntry = files.get(iconDecl);
          if (iconEntry === undefined) {
            // 缺失已在 missingDeclaredPluginEntries 检查中报告
          } else if (iconEntry.size > limits.iconMaxBytes) {
            errors.push(
              `图标 ${iconDecl} 超过 ${Math.floor(limits.iconMaxBytes / 1024)}KiB 上限。`,
            );
          } else {
            try {
              const data = await zip.read(iconEntry, { maxBytes: limits.iconMaxBytes });
              if (data.length === 0) errors.push(`图标 ${iconDecl} 为空。`);
              else if (!isUsableIcon(iconDecl, data)) {
                errors.push(`图标 ${iconDecl} 不是可用的 SVG / PNG 文件。`);
              }
            } catch (error) {
              errors.push(
                `读取图标失败：${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
      }
      // 声明的包内文件存在性
      const declared = missingDeclaredEntries(manifest, files);
      for (const item of declared) errors.push(`plugin.json 声明的包内文件缺失：${item}`);
      // 单文件 ≤5000 行（文本源码）
      // 口径说明（与 core `countPluginSourceLines` 一致）：CRLF / CR / LF 都算换行；
      // 服务端 submission_package.go 只数 `\n`（纯 CR 文件本地会偏严，只误拒不会漏放，保持现状）。
      for (const [name, entry] of files) {
        if (!isPluginTextSourceFile(name)) continue;
        try {
          const prefix = await zip.readPrefix(entry, SOURCE_LINE_SCAN_MAX_BYTES);
          const content = prefix.toString('utf8');
          const lfLines =
            (content.match(/\n/g)?.length ?? 0) +
            (content.length > 0 && !content.endsWith('\n') ? 1 : 0);
          const lines = Math.max(lfLines, countTextLines(content));
          if (lines > result.maxSourceLines) {
            result.maxSourceLines = lines;
            result.maxSourceLinesFile = name;
          }
          if (lines > limits.sourceMaxLines) {
            errors.push(`源码文件超过 ${limits.sourceMaxLines} 行：${name}（${lines} 行）`);
          }
        } catch (error) {
          errors.push(
            `扫描源码行数失败（${name}）：${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  } finally {
    await zip.close();
  }
  result.ok = errors.length === 0;
  return result;
}

function missingDeclaredEntries(manifest, files) {
  const dirs = new Set();
  for (const name of files.keys()) {
    const parts = name.split('/');
    for (let index = 1; index < parts.length; index += 1) dirs.add(parts.slice(0, index).join('/'));
  }
  const missing = [];
  if (
    typeof manifest.icon === 'string' &&
    manifest.icon.trim() !== '' &&
    !files.has(manifest.icon)
  ) {
    missing.push(`图标 ${manifest.icon}`);
  }
  const contributions = isPlainObject(manifest.contributions) ? manifest.contributions : {};
  if (Array.isArray(contributions.skills)) {
    for (const skill of contributions.skills) {
      if (!isPlainObject(skill) || typeof skill.dir !== 'string') continue;
      const dir = skill.dir.replace(/\/$/, '');
      if (!dirs.has(dir)) missing.push(`技能目录 ${dir}`);
      if (!files.has(`${dir}/SKILL.md`)) missing.push(`${dir}/SKILL.md`);
    }
  }
  if (Array.isArray(contributions.connectors)) {
    for (const connector of contributions.connectors) {
      if (
        isPlainObject(connector) &&
        typeof connector.file === 'string' &&
        !files.has(connector.file)
      ) {
        missing.push(connector.file);
      }
    }
  }
  if (Array.isArray(contributions.mcp)) {
    for (const mcp of contributions.mcp) {
      if (
        isPlainObject(mcp) &&
        mcp.kind === 'mcpb' &&
        typeof mcp.file === 'string' &&
        !files.has(mcp.file)
      ) {
        missing.push(mcp.file);
      }
    }
  }
  if (
    isPlainObject(manifest.runtime) &&
    typeof manifest.runtime.entry === 'string' &&
    !files.has(manifest.runtime.entry)
  ) {
    missing.push(`runtime.entry ${manifest.runtime.entry}`);
  }
  return missing;
}

export function checkManifestFields(manifest, errors, warnings, result = {}) {
  for (const key of Object.keys(manifest)) {
    if (!TOP_LEVEL_KEYS.has(key)) {
      errors.push(
        `plugin.json 含未声明字段：${key}（清单是严格 schema，不能自述 tier / permissions 等字段）。`,
      );
    }
  }
  if (manifest.format_version !== 1) {
    errors.push(
      manifest.format_version === undefined
        ? 'plugin.json 缺少 format_version（必须为 1）。'
        : `plugin.json 的 format_version 必须为 1（收到 ${JSON.stringify(manifest.format_version)}）。`,
    );
  }
  const id = manifest.id;
  if (typeof id !== 'string' || !isValidPluginId(id)) {
    errors.push(
      'plugin.json 的 id 不合法（应为 <namespace>/<name>，3–200 字符，如 io.github.alice/my-plugin）。',
    );
  } else {
    result.pluginId = id;
    if (isReservedNamespace(id)) {
      errors.push(`插件 id 使用了保留命名空间（com.kepcup / local.kepcup）：${id}`);
    }
  }
  const version = manifest.version;
  if (typeof version !== 'string' || !isValidVersion(version)) {
    errors.push('plugin.json 的 version 不合法（应为 semver，如 1.0.0）。');
  } else {
    result.version = version;
  }
  if (typeof manifest.name !== 'string' || text(manifest.name) === '') {
    errors.push('plugin.json 缺少 name（插件名称，1–100 字符）。');
  } else if (runeLength(manifest.name) > 100) {
    errors.push('plugin.json 的 name 超过 100 字符。');
  } else {
    result.name = manifest.name;
  }
  if (manifest.description !== undefined) {
    if (typeof manifest.description !== 'string')
      errors.push('plugin.json 的 description 必须是字符串。');
    else if (runeLength(manifest.description) > 1000)
      errors.push('plugin.json 的 description 超过 1000 字符。');
    else result.description = manifest.description;
  }
  if (manifest.usage === undefined) {
    errors.push('plugin.json 缺少必填的 usage（启用说明：≤500 字符，写清启用后还要做什么）。');
  } else if (typeof manifest.usage !== 'string') {
    errors.push('plugin.json 的 usage 必须是字符串。');
  } else if (text(manifest.usage) === '') {
    errors.push('plugin.json 的 usage 不能为空（写清启用后还要做什么，≤500 字符）。');
  } else if (runeLength(manifest.usage) > 500) {
    errors.push('plugin.json 的 usage 超过 500 字符。');
  } else {
    result.usagePresent = true;
  }
  if (manifest.icon !== undefined) {
    if (typeof manifest.icon !== 'string' || !/\.(svg|png)$/i.test(manifest.icon)) {
      errors.push('plugin.json 的 icon 必须是包内 .svg 或 .png 文件的相对路径。');
    }
  } else {
    warnings.push('plugin.json 未声明 icon：正式投稿建议提供包内图标（市场卡片会回落默认图标）。');
  }
  if (manifest.author !== undefined) {
    if (!isPlainObject(manifest.author)) {
      errors.push('plugin.json 的 author 必须是 { name, url? } 对象。');
    } else {
      if (
        typeof manifest.author.name !== 'string' ||
        text(manifest.author.name) === '' ||
        runeLength(manifest.author.name) > 200
      ) {
        errors.push('plugin.json 的 author.name 必须是 1–200 字符的字符串。');
      } else {
        result.author = manifest.author.name;
      }
      if (manifest.author.url !== undefined && !isHttpsUrl(manifest.author.url)) {
        errors.push('plugin.json 的 author.url 必须是 https URL。');
      }
    }
  } else {
    warnings.push('plugin.json 未声明 author（有助于用户判断来源）。');
  }
  if (manifest.homepage !== undefined && !isHttpsUrl(manifest.homepage)) {
    errors.push('plugin.json 的 homepage 必须是 ≤500 字符的 https URL。');
  } else if (manifest.homepage === undefined) {
    warnings.push('plugin.json 未声明 homepage。');
  }
  if (manifest.engines !== undefined) {
    if (!isPlainObject(manifest.engines)) {
      errors.push('plugin.json 的 engines 必须是对象（如 { "kepcup": ">=0.6.14" }）。');
    } else {
      for (const key of Object.keys(manifest.engines)) {
        if (key !== 'kepcup') errors.push(`plugin.json 的 engines 含未声明字段：${key}`);
      }
      if (manifest.engines.kepcup !== undefined) {
        if (
          typeof manifest.engines.kepcup !== 'string' ||
          text(manifest.engines.kepcup) === '' ||
          manifest.engines.kepcup.length > 100
        ) {
          errors.push(
            'plugin.json 的 engines.kepcup 必须是 1–100 字符的版本范围（如 ">=0.6.14"）。',
          );
        }
      } else {
        warnings.push('plugin.json 的 engines 没有声明 kepcup 版本范围。');
      }
    }
  } else {
    warnings.push('plugin.json 未声明 engines.kepcup。');
  }
  if (manifest.platforms !== undefined) {
    if (!Array.isArray(manifest.platforms) || manifest.platforms.length === 0) {
      errors.push('plugin.json 的 platforms 必须是非空数组（darwin / win32 / linux）。');
    } else {
      for (const platform of manifest.platforms) {
        if (!ALLOWED_PLATFORMS.has(platform)) {
          errors.push(
            `plugin.json 的 platforms 含不支持的值：${JSON.stringify(platform)}（只允许 darwin / win32 / linux）。`,
          );
        }
      }
    }
  }
  const contributions = manifest.contributions;
  let contributionCount = 0;
  if (contributions !== undefined) {
    if (!isPlainObject(contributions)) {
      errors.push('plugin.json 的 contributions 必须是对象。');
    } else {
      const allowed = new Set(['skills', 'connectors', 'mcp', 'mail', 'im', 'capabilityModels']);
      for (const key of Object.keys(contributions)) {
        if (!allowed.has(key))
          errors.push(`plugin.json 的 contributions 含未声明的贡献类型：${key}`);
      }
      const caps = { skills: 50, connectors: 20, mcp: 10, mail: 10, im: 10, capabilityModels: 32 };
      for (const [key, cap] of Object.entries(caps)) {
        const list = contributions[key];
        if (list === undefined) continue;
        if (!Array.isArray(list)) {
          errors.push(`contributions.${key} 必须是数组。`);
          continue;
        }
        if (list.length > cap) errors.push(`contributions.${key} 超过 ${cap} 条上限。`);
        contributionCount += list.length;
      }
      const instancesIncludeMcp =
        Array.isArray(manifest.instances) && manifest.instances.includes('mcp');
      // 对齐 shared plugin-manifest.ts：mcp 实例能力只能声明一个模版配置。
      if (instancesIncludeMcp && Array.isArray(contributions.mcp) && contributions.mcp.length > 1) {
        errors.push("instances: ['mcp'] 时 contributions.mcp 只能声明一个模版配置。");
      }
      // 对齐 shared plugin-manifest.ts：能力模型条目须声明 instances:['capability-model']，
      // 且不填 engine 的执行型条目必须同时声明 runtime 段。
      const capabilityModels = Array.isArray(contributions.capabilityModels)
        ? contributions.capabilityModels
        : [];
      if (
        capabilityModels.length > 0 &&
        !(Array.isArray(manifest.instances) && manifest.instances.includes('capability-model'))
      ) {
        errors.push(
          "声明能力模型条目（contributions.capabilityModels）时必须同时声明 instances: ['capability-model']。",
        );
      }
      capabilityModels.forEach((entry, index) => {
        if (isPlainObject(entry) && entry.engine === undefined && manifest.runtime === undefined) {
          errors.push(
            `contributions.capabilityModels[${index}] 是不填 engine 的执行型条目，必须同时声明 runtime 段。`,
          );
        }
      });
      const skillDirs = new Set();
      if (Array.isArray(contributions.skills)) {
        contributions.skills.forEach((skill, index) => {
          const at = `contributions.skills[${index}]`;
          if (!isPlainObject(skill) || !isSafeRelPath(skill.dir)) {
            errors.push(`${at}.dir 必须是安全的包内相对路径。`);
            return;
          }
          if (skillDirs.has(skill.dir)) errors.push(`${at}.dir 重复：${skill.dir}`);
          skillDirs.add(skill.dir);
        });
      }
      const connectorFiles = new Set();
      if (Array.isArray(contributions.connectors)) {
        contributions.connectors.forEach((connector, index) => {
          const at = `contributions.connectors[${index}]`;
          if (
            !isPlainObject(connector) ||
            !isSafeRelPath(connector.file) ||
            !connector.file.endsWith('.json')
          ) {
            errors.push(`${at}.file 必须是安全的包内 .json 相对路径。`);
            return;
          }
          if (connectorFiles.has(connector.file)) errors.push(`${at}.file 重复：${connector.file}`);
          connectorFiles.add(connector.file);
        });
      }
      const mcpIds = new Set();
      const mcpFiles = new Set();
      if (Array.isArray(contributions.mcp)) {
        contributions.mcp.forEach((mcp, index) => {
          const at = `contributions.mcp[${index}]`;
          if (!isPlainObject(mcp)) {
            errors.push(`${at} 必须是对象。`);
            return;
          }
          if (typeof mcp.id !== 'string' || !MCP_ID_PATTERN.test(mcp.id)) {
            errors.push(`${at}.id 不合法（[a-z0-9][a-z0-9-]{0,31}）。`);
          } else if (mcpIds.has(mcp.id)) {
            errors.push(`${at}.id 重复：${mcp.id}`);
          } else {
            mcpIds.add(mcp.id);
          }
          if (
            mcp.name !== undefined &&
            (typeof mcp.name !== 'string' || runeLength(mcp.name) > 100)
          ) {
            errors.push(`${at}.name 必须是 ≤100 字符的字符串。`);
          }
          if (
            mcp.description !== undefined &&
            (typeof mcp.description !== 'string' || runeLength(mcp.description) > 200)
          ) {
            errors.push(`${at}.description 必须是 ≤200 字符的字符串。`);
          }
          if (mcp.instanceFields !== undefined) {
            if (!Array.isArray(mcp.instanceFields) || mcp.instanceFields.length > 16) {
              errors.push(`${at}.instanceFields 必须是 ≤16 项的数组。`);
            } else {
              validateFieldList(mcp.instanceFields, `${at}.instanceFields`, errors, warnings);
              // 内置 label / url 由宿主生成，清单字段不得占用这两个保留键。
              mcp.instanceFields.forEach((field, fieldIndex) => {
                if (
                  isPlainObject(field) &&
                  typeof field.key === 'string' &&
                  RESERVED_INSTANCE_FIELD_KEYS.has(field.key)
                ) {
                  errors.push(
                    `${at}.instanceFields[${fieldIndex}].key 使用了宿主内置保留键：${field.key}（label / url）。`,
                  );
                }
              });
            }
          }
          if (mcp.kind === 'mcpb') {
            if (!isSafeRelPath(mcp.file) || !mcp.file.endsWith('.mcpb')) {
              errors.push(`${at}.file 必须是安全的包内 .mcpb 相对路径。`);
            } else if (mcpFiles.has(mcp.file)) {
              errors.push(`${at}.file 重复：${mcp.file}`);
            } else {
              mcpFiles.add(mcp.file);
            }
            if (instancesIncludeMcp === true) {
              if (!Array.isArray(mcp.instanceFields) || mcp.instanceFields.length === 0) {
                errors.push(
                  `实例模版（instances: ['mcp']）的 mcpb 贡献必须在 instanceFields 声明每个账号要填写的字段。`,
                );
              }
            } else if (mcp.instanceFields !== undefined) {
              errors.push("mcpb 的 instanceFields 只能与 instances: ['mcp'] 一起声明。");
            }
          } else if (mcp.kind === 'http') {
            if (typeof mcp.url !== 'string') {
              errors.push(`${at}.url 必须是字符串。`);
            } else if (mcp.url === '') {
              if (!instancesIncludeMcp)
                errors.push("http 贡献 url 留空表示通用模版，必须同时声明 instances: ['mcp']。");
            } else if (!isPublicHttpsUrl(mcp.url)) {
              errors.push(`${at}.url 必须是公网 https 地址：${mcp.url}`);
            }
          } else {
            errors.push(`${at}.kind 必须是 mcpb 或 http。`);
          }
        });
      }
      const mailCount = Array.isArray(contributions.mail) ? contributions.mail.length : 0;
      const imCount = Array.isArray(contributions.im) ? contributions.im.length : 0;
      const instanceKinds = Array.isArray(manifest.instances) ? manifest.instances : [];
      if (mailCount > 1) errors.push('邮件贡献最多只能声明 1 份。');
      if (mailCount > 0 && !instanceKinds.includes('mail')) {
        errors.push("声明邮件贡献时必须同时声明 instances: ['mail']。");
      }
      if (mailCount === 0 && instanceKinds.includes('mail')) {
        errors.push("声明 instances: ['mail'] 时必须同时声明一份邮件贡献。");
      }
      if (imCount > 1) errors.push('IM 贡献最多只能声明 1 份。');
      if (imCount > 0 && !instanceKinds.includes('im')) {
        errors.push("声明 IM 贡献时必须同时声明 instances: ['im']。");
      }
      if (imCount === 0 && instanceKinds.includes('im')) {
        errors.push("声明 instances: ['im'] 时必须同时声明一份 IM 贡献。");
      }
    }
  }
  const instances = manifest.instances;
  let instanceCount = 0;
  if (instances !== undefined) {
    if (!Array.isArray(instances) || instances.length === 0 || instances.length > 4) {
      errors.push('plugin.json 的 instances 必须是 1–4 项的数组。');
    } else {
      const seenKinds = new Set();
      for (const kind of instances) {
        if (!PLUGIN_INSTANCE_KINDS.has(kind)) {
          errors.push(`plugin.json 的 instances 含不支持的实例类型：${JSON.stringify(kind)}`);
        } else if (seenKinds.has(kind)) {
          errors.push(`plugin.json 的 instances 重复声明：${kind}`);
        }
        seenKinds.add(kind);
      }
      instanceCount = instances.length;
    }
  }
  if (contributionCount + instanceCount < 1) {
    errors.push('plugin.json 至少要声明一类贡献（contributions）或实例能力（instances）。');
  }
  if (manifest.config !== undefined) {
    if (!isPlainObject(manifest.config) || !Array.isArray(manifest.config.fields)) {
      errors.push('plugin.json 的 config 必须是 { fields: [...] }。');
    } else if (manifest.config.fields.length > 32) {
      errors.push('config.fields 超过 32 个字段上限。');
    } else {
      for (const key of Object.keys(manifest.config)) {
        if (key !== 'fields') errors.push(`config 含未声明字段：${key}`);
      }
      validateFieldList(manifest.config.fields, 'config.fields', errors, warnings);
    }
  }
  if (manifest.runtime !== undefined) {
    result.hasRuntime = true;
    if (!isPlainObject(manifest.runtime) || !isSafeRelPath(manifest.runtime.entry)) {
      errors.push('plugin.json 的 runtime.entry 必须是安全的包内相对路径。');
    } else if (!/\.(js|mjs)$/i.test(manifest.runtime.entry)) {
      errors.push('plugin.json 的 runtime.entry 必须是 .js / .mjs 单文件 ESM。');
    } else {
      warnings.push(
        '执行型插件（runtime）的源码静态扫描不在本地预检范围内，请在仓库内运行 scripts/scan-plugin-runtime.mjs。',
      );
    }
  }
}
