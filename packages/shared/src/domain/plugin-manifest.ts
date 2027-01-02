import { z } from 'zod';
import { MCP_TOOLS_PER_SERVER_OVERRIDE_MAX } from '../constants.js';
import { connectorNameSchema } from './connector-catalog.js';
import { imMediaKindSchema, imSetupSchema, imTransportSchema } from './im.js';
import { MCP_HEADER_SCHEMES } from './mcp-header.js';
import { mailModeSchema, mailSecureSchema } from './mail.js';
import { sanitizeDisplayText } from './text-sanitize.js';

/**
 * Plugin manifest (`plugin.json`, D104, docs/design/51-plugin-system.md §3).
 *
 * Pure zod schemas and pure functions only — no Node API (this file is consumed by the
 * renderer too). Core (`packages/core/src/plugins/manifest-loader.ts`) reads the text,
 * checks `format_version` / byte budget and runs the schema; every unknown field is a
 * rejection (`strictObject`), so a manifest can never self-declare trust (`tier`,
 * `permissions`, …).
 *
 * D124 (docs/design/60-capability-model-plugins.md §2) adds the declarative
 * capability-model contribution (`contributions.capabilityModels`：一个模型一条) and the
 * `'capability-model'` instance kind — the mail / mcp / im recipe: the contribution is
 * the supply spec, instances are user-added, execution stays in first-party engines.
 *
 * D125 (docs/design/61-plugin-runtime-platform.md §2) adds the optional `runtime`
 * section (形态 B 执行型插件)：包内带代码、宿主外子进程按 IPC 协议执行。分级与存在性
 * 校验在 P2 安装管线；旧应用读到该段即 `PLUGIN_UPGRADE_REQUIRED`。
 */

export const PLUGIN_FORMAT_VERSION = 1;
export const PLUGIN_MANIFEST_FILE = 'plugin.json';
export const PLUGIN_MANIFEST_MAX_BYTES = 64 * 1024;
export const PLUGIN_SOURCE_PREFIX = 'plugin://';
/** Namespaces a marketplace / local install must never claim (builtin-only and local-connections). */
export const PLUGIN_RESERVED_NAMESPACES = ['com.kepcup', 'local.kepcup'] as const;
/** Package-stable contribution id (mcp / mail): keys become parts of server ids and template ids. */
export const PLUGIN_MCP_KEY_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const PLUGIN_MAX_SKILLS = 50;
export const PLUGIN_MAX_CONNECTORS = 20;
export const PLUGIN_MAX_MCP = 10;
export const PLUGIN_MAX_MAIL = 10;
export const PLUGIN_MAX_IM = 10;
export const PLUGIN_MAX_CAPABILITY_MODELS = 32;

/** Contribution kinds (defined here so plugin-manifest.ts stays dependency-free; plugins.ts re-exports). */
/**
 * 贡献 / 投影类别（市场索引 categories、摘要回退与账本 ref 共用）。D124 追加
 * `'capability-model'`（能力模型条目，60 号文档 §2）——随包不含 capabilityModels
 * 贡献的旧宿主在逐条校验的索引层跳过含该类别的条目（plugin-index.ts 的条目级
 * 校验语义），整份索引不受影响。
 */
export const pluginContributionKindSchema = z.enum([
  'skill',
  'connector',
  'mcp',
  'mail',
  'im',
  'capability-model',
]);
export type PluginContributionKind = z.infer<typeof pluginContributionKindSchema>;

// --- declarative fields / instances (D105, todo/plugin-platform README §2.2–2.3) ---------

/**
 * Form field keys shared by MCPB `user_config`, plugin `config.fields` and instance
 * fields — same rule as the MCPB loader (`apps/mcpb/manifest.ts`).
 */
export const PLUGIN_FIELD_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/**
 * Instantiable capability kinds a pure-instance manifest may declare.
 *
 * D152（docs/design/65-ssh-ops.md §5.2）追加 `'ssh-host'`：SSH 主机是插件实例，字段由
 * core 的 `ssh-host` kind 适配器内置（清单不声明实例字段），执行留在宿主内核。
 */
export const PLUGIN_INSTANCE_KINDS = ['mail', 'mcp', 'im', 'capability-model', 'ssh-host'] as const;
export const pluginInstanceKindSchema = z.enum(PLUGIN_INSTANCE_KINDS);
export type PluginInstanceKind = z.infer<typeof pluginInstanceKindSchema>;
export const PLUGIN_MAX_INSTANCES = 4;
export const PLUGIN_MAX_CONFIG_FIELDS = 32;
/** Icon bytes cap: larger files are ignored (the UI falls back to the default icon). */
export const PLUGIN_ICON_MAX_BYTES = 256 * 1024;
/**
 * Marketplace index icon cap: the signed index carries the package icon inline (data URI),
 * so it stays much smaller than the installed-tree cap. A declared icon above this is not
 * embedded; market cards fall back to the default icon.
 */
export const PLUGIN_MARKET_ICON_MAX_BYTES = 64 * 1024;

const PLUGIN_ICON_MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const PLUGIN_ICON_BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

function base64Encode(bytes: Uint8Array): string {
  let out = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index]!;
    const second = index + 1 < bytes.length ? bytes[index + 1]! : 0;
    const third = index + 2 < bytes.length ? bytes[index + 2]! : 0;
    out += PLUGIN_ICON_BASE64[first >> 2]!;
    out += PLUGIN_ICON_BASE64[((first & 0x03) << 4) | (second >> 4)]!;
    out +=
      index + 1 < bytes.length ? PLUGIN_ICON_BASE64[((second & 0x0f) << 2) | (third >> 6)]! : '=';
    out += index + 2 < bytes.length ? PLUGIN_ICON_BASE64[third & 0x3f]! : '=';
  }
  return out;
}

function looksLikeSvgIcon(bytes: Uint8Array): boolean {
  const head = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 512))).trimStart();
  return head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'));
}

function looksLikeIcon(bytes: Uint8Array, ext: string): boolean {
  if (ext === '.png') {
    return PNG_SIGNATURE.every((value, index) => bytes[index] === value);
  }
  return looksLikeSvgIcon(bytes);
}

/**
 * Inlines package icon bytes as a data URI, using the same extension / magic-byte / size
 * rules everywhere they are read (installed tree and the signed marketplace index).
 * Returns null for an unsupported extension, an empty / oversized payload or bad bytes.
 */
export function pluginIconDataUriFromBytes(
  iconPath: string,
  bytes: Uint8Array,
  options: { maxBytes?: number } = {},
): string | null {
  const ext = iconPath.slice(iconPath.lastIndexOf('.')).toLowerCase();
  const mime = PLUGIN_ICON_MIME_BY_EXT[ext];
  if (mime === undefined) return null;
  const maxBytes = options.maxBytes ?? PLUGIN_ICON_MAX_BYTES;
  if (bytes.length === 0 || bytes.length > maxBytes) return null;
  if (!looksLikeIcon(bytes, ext)) return null;
  return `data:${mime};base64,${base64Encode(bytes)}`;
}

/**
 * True for a value the renderer can safely put in `<img src>` as an icon: an SVG / PNG
 * data URI within the installed-icon cap. Used to sanitize signed-index input (an old or
 * custom index may carry anything) before it reaches `PluginMarketEntry`.
 */
export function isPluginIconDataUri(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^data:image\/(?:svg\+xml|png);base64,(.*)$/.exec(value);
  if (match === null) return false;
  const body = match[1]!;
  if (body.length === 0 || body.length % 4 !== 0) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false;
  return Math.floor((body.length * 3) / 4) <= PLUGIN_ICON_MAX_BYTES;
}

/** One form value: MCPB user_config, plugin config and instance fields all use this union. */
export const pluginFieldValueSchema = z.union([
  // D152：标量字符串上限提到 64 KiB——实例字段新增的 `maxLength` 上限同值，SSH 私钥
  // （32768 字符）这类长文本要能通过 `plugins.instances.*` 的 RPC 输入校验。字段级有效
  // 上限仍是 `field.maxLength ?? 10000`，由 core 的 checkScalar 执行；这里只放宽传输层。
  z.string().max(65_536),
  z.number(),
  z.boolean(),
  // 数组元素保持 10 KiB（本次没有多值长字段；放宽会扩大所有数组值的输入面）。
  z.array(z.string().max(10_000)).max(100),
]);
export type PluginFieldValue = z.infer<typeof pluginFieldValueSchema>;

/**
 * The single field schema (`PluginField`, README §4.1). Hosts auto-build every form
 * (MCPB user_config / plugin config / instance fields) from it; constraints mirror the
 * MCPB loader so shared-schema output checks never reject a validated MCPB field.
 */
export const pluginFieldSchema = z.strictObject({
  key: z.string().regex(PLUGIN_FIELD_KEY_PATTERN),
  type: z.enum(['string', 'number', 'boolean', 'directory', 'file']),
  title: z.string().min(1).max(200),
  description: z.string().max(2000).default(''),
  required: z.boolean().default(false),
  sensitive: z.boolean().default(false),
  /** 非敏感字符串的掩码展示（Token / Key 类 config 字段）：回显「`-` 及其之前 + 6 个 `*`
   *  + 末 4 位」，眼睛按钮切换明文；`sensitive: true` 时忽略（密码框永不回显值）。
   *  仅 `type: 'string'` 且 `multiple: false` 有效（其余组合 schema 直接拒绝）。 */
  masked: z.boolean().default(false),
  /**
   * 字符串字段的固定取值集合（D152，65 号 §5.3）：表单渲染为下拉，core 的
   * `checkScalar` 校验成员资格。非空、≤32 项、每项 1..100 字符；仅 `type: 'string'`
   * 有效（其余组合 schema 直接拒绝）。
   */
  options: z.array(z.string().min(1).max(100)).min(1).max(32).optional(),
  /**
   * 字符串字段的字符上限（D152，65 号 §5.3）：整数 1..65536，缺省 10000。
   * 仅 `type: 'string'` 有效；core 的 `checkScalar` 按 `maxLength ?? 10000` 执行。
   */
  maxLength: z.number().int().min(1).max(65_536).optional(),
  /**
   * 字符串字段多行输入（D152）：表单渲染为 textarea（敏感私钥 / passphrase 用）。
   * 仅 `type: 'string'` 且 `multiple: false` 有效（与 `masked` 同一条组合规则）。
   */
  multiline: z.boolean().optional(),
  /** 命令环境注入（v1 仅 `config.fields` 语义有效）：声明后该字段的值在 Bot 任务命令
   *  里以同名环境变量出现——非敏感取 config_json，`sensitive: true` 从 secrets 解密；
   *  值同时登记进 secrets redact 名单（模型上下文只有 `$VAR` 字面量，回显被打码）。
   *  instanceFields（多实例同名冲突）与 MCPB user_config（自带 `secret:env:{key}` 占位）
   *  不注入。保留名（PATH / NODE_OPTIONS / LD_* 等，见 isReservedPluginEnvName）在
   *  schema 层即拒绝——env 是插件值进入命令环境的通道，不得抢占宿主 / 解释器变量。 */
  env: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/).optional(),
  multiple: z.boolean().default(false),
  default: pluginFieldValueSchema.optional(),
  min: z.number().optional(),
  max: z.number().optional(),
}).superRefine((field, ctx) => {
  if (field.env !== undefined && isReservedPluginEnvName(field.env)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['env'],
      message: `env "${field.env}" is a reserved variable name`,
    });
  }
  if (field.masked && (field.type !== 'string' || field.multiple)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['masked'],
      message: 'masked requires type "string" and multiple: false',
    });
  }
  // D152：表单约束只对字符串字段有意义——其它类型上的声明是清单笔误，整份拒绝
  // （fail closed；不静默忽略，避免作者以为约束生效）。
  if (field.options !== undefined && field.type !== 'string') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['options'],
      message: 'options requires type "string"',
    });
  }
  // 实例值传输层对 multiple 字段要求数组，而 options 下拉是单值——两者组合必然
  // 语义矛盾（保存永远失败），清单层直接拒绝。
  if (field.options !== undefined && field.multiple) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['options'],
      message: 'options requires multiple: false',
    });
  }
  if (field.maxLength !== undefined && field.type !== 'string') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['maxLength'],
      message: 'maxLength requires type "string"',
    });
  }
  if (field.multiline !== undefined && (field.type !== 'string' || field.multiple)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['multiline'],
      message: 'multiline requires type "string" and multiple: false',
    });
  }
  // 数组元素传输上限是 10 KiB（pluginFieldValueSchema），多值字段声明更大的 maxLength
  // 只会产生永远收不到合法值的字段——在清单层直接拒绝（fail closed）。
  if (field.multiple && field.maxLength !== undefined && field.maxLength > 10_000) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['maxLength'],
      message: 'maxLength above 10000 requires multiple: false (array element cap is 10000)',
    });
  }
});
export type PluginField = z.infer<typeof pluginFieldSchema>;

/** 插件 `env` 的保留名黑名单：插件值不得抢占宿主 / 解释器 / 代理 / 云凭据变量——
 *  否则第三方清单可借 `NODE_OPTIONS` / `BASH_ENV` / `LD_PRELOAD` 之类在免沙箱命令
 *  （exempt / bypass）里执行任意代码（提权）。schema 层拒绝 + registry / exempt
 *  双层过滤（defense in depth）。 */
const PLUGIN_ENV_RESERVED_EXACT = new Set([
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TZ', 'LANG',
  'NODE_OPTIONS', 'BASH_ENV', 'ENV', 'CD_PATH', 'PERL5OPT', 'RUBYOPT', 'PYTHONSTARTUP',
  'PYTHONPATH', 'PYTHONHOME', 'PIP_CACHE_DIR', 'XDG_CACHE_HOME', 'CARGO_HOME', 'UV_CACHE_DIR',
  'PYTHONPYCACHEPREFIX', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY', 'NPM_CONFIG_CACHE',
]);

const PLUGIN_ENV_RESERVED_PREFIXES = ['LC_', 'LD_', 'DYLD_', 'GIT_', 'NPM_CONFIG_', 'PIP_', 'AWS_'];

export function isReservedPluginEnvName(name: string): boolean {
  const upper = name.toUpperCase();
  if (PLUGIN_ENV_RESERVED_EXACT.has(upper)) return true;
  return PLUGIN_ENV_RESERVED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * Safe projection of a declared field for `PluginSummary` / inspect output: the shape
 * the auto-built form needs, minus `default` (manifest-authored text never travels into
 * snapshots through the summary path).
 */
export const pluginFieldSummarySchema = z.strictObject({
  key: z.string(),
  title: z.string(),
  type: z.enum(['string', 'number', 'boolean', 'directory', 'file']),
  required: z.boolean(),
  description: z.string().optional(),
  sensitive: z.boolean().optional(),
  masked: z.boolean().optional(),
  /** D152：string 字段的下拉选项（表单渲染 + 成员校验）。 */
  options: z.array(z.string().min(1).max(100)).min(1).max(32).optional(),
  /** D152：string 字段的字符上限（缺省 = 10000，由 core checkScalar 执行）。 */
  maxLength: z.number().int().min(1).max(65_536).optional(),
  /** D152：string 字段多行输入（textarea）。 */
  multiline: z.boolean().optional(),
  env: z.string().optional(),
  multiple: z.boolean().optional(),
  /** number 字段的表单预约束（D105 P4）：数值本身无文案面，随安全投影携带。 */
  min: z.number().optional(),
  max: z.number().optional(),
});
export type PluginFieldSummary = z.infer<typeof pluginFieldSummarySchema>;

export function pluginFieldSummaryOf(field: PluginField): PluginFieldSummary {
  return {
    key: field.key,
    title: field.title,
    type: field.type,
    required: field.required,
    ...(field.description !== '' ? { description: field.description } : {}),
    ...(field.sensitive ? { sensitive: true } : {}),
    ...(field.masked ? { masked: true } : {}),
    ...(field.options !== undefined ? { options: field.options } : {}),
    ...(field.maxLength !== undefined ? { maxLength: field.maxLength } : {}),
    ...(field.multiline ? { multiline: true } : {}),
    ...(field.env !== undefined ? { env: field.env } : {}),
    ...(field.multiple ? { multiple: true } : {}),
    ...(field.min !== undefined ? { min: field.min } : {}),
    ...(field.max !== undefined ? { max: field.max } : {}),
  };
}

/** Same shape as the Registry namespace rule (`反向域名/名字`). */
export const pluginIdSchema = connectorNameSchema;
export const pluginVersionSchema = z
  .string()
  .max(64)
  .regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/);

/** `io.github.alice/doc-tools` → `io.github.alice`（lower-cased）。 */
export function pluginNamespaceOf(id: string): string {
  return id.slice(0, id.indexOf('/')).toLowerCase();
}

export function isReservedPluginNamespace(namespace: string): boolean {
  return (PLUGIN_RESERVED_NAMESPACES as readonly string[]).includes(namespace.toLowerCase());
}

/**
 * In-package relative POSIX path: non-empty, ≤300 chars, no backslash / colon / control
 * characters, not starting with `/`, and no empty / `.` / `..` segment (so no trailing slash).
 */
export function isSafePluginRelPath(value: string): boolean {
  if (value.length === 0 || value.length > 300) return false;
  if (value.includes('\\') || value.includes(':')) return false;
  if (value.startsWith('/')) return false;
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const segments = value.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return false;
  }
  return true;
}

export const pluginRelPathSchema = z
  .string()
  .refine(isSafePluginRelPath, { message: 'unsafe relative path' });

/**
 * 顶层 `dist/` 是插件打包产物目录：非执行型插件整目录忽略；仅当 manifest 的
 * `runtime.entry` 位于顶层 `dist/` 之下时才保留（执行型插件如 `dist/main.js`）。
 * 路径比较大小写不敏感（macOS 默认 APFS 等文件系统不区分大小写，`Dist/` 同属 dist）。
 * 供 `kepcup-app pack`（app-validator）打包时判定（core 投稿已改为只接受已打包好的
 * `.kepcup` 文件，不再从源码目录打包）；读取 / 解析失败按非执行型处理（后续 manifest
 * 校验兜底）。
 */
export function pluginRuntimeEntryUnderDist(manifestText: string | null): boolean {
  if (manifestText === null) return false;
  try {
    const parsed: unknown = JSON.parse(manifestText);
    if (typeof parsed !== 'object' || parsed === null) return false;
    const runtime = (parsed as { runtime?: unknown }).runtime;
    if (typeof runtime !== 'object' || runtime === null) return false;
    const entry = (runtime as { entry?: unknown }).entry;
    if (typeof entry !== 'string') return false;
    const normalized = entry.replace(/^(?:\.\/)+/, '').toLowerCase();
    return normalized.startsWith('dist/');
  } catch {
    return false;
  }
}

/**
 * 校验 plugin.json 声明的包内路径是否都真实存在于归档的文件条目中（精确大小写匹配）。
 * 返回缺失项的人类可读列表（空 = 全部存在）。
 * 供 core 投稿预审（`submission-precheck.ts`）与 `kepcup-app pack`（`app-validator`）共用，
 * 避免两边声明文件存在性判定的口径漂移（归档只写文件条目，目录由文件路径推导）。
 */
export function missingDeclaredPluginEntries(
  manifest: PluginManifest,
  entryNames: Iterable<string>,
): string[] {
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const name of entryNames) {
    files.add(name);
    const parts = name.split('/');
    for (let index = 1; index < parts.length; index += 1) {
      dirs.add(parts.slice(0, index).join('/'));
    }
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
  return missing;
}

/**
 * Plugin icon file (top-level `icon`): a plain in-package path ending in `.svg` or
 * `.png`. The host reads it for `PluginSummary.iconDataUri` and falls back to its
 * built-in default icon when the field is absent or the file is unusable.
 */
export const pluginIconPathSchema = pluginRelPathSchema.refine(
  (value) => /\.(svg|png)$/i.test(value),
  { message: 'icon must end in .svg or .png' },
);

/** Skill source marker written into `skill_library.source_url`: `plugin://{pluginId}/{skillName}`. */
export function pluginSkillSource(pluginId: string, skillName: string): string {
  return `${PLUGIN_SOURCE_PREFIX}${pluginId}/${skillName}`;
}

/**
 * Splits a source marker after the prefix by `/` — exactly three segments
 * (namespace, name, skill name) yields the plugin id and skill name, anything else is null.
 */
export function parsePluginSkillSource(
  sourceUrl: string,
): { pluginId: string; skillName: string } | null {
  if (!sourceUrl.startsWith(PLUGIN_SOURCE_PREFIX)) return null;
  const rest = sourceUrl.slice(PLUGIN_SOURCE_PREFIX.length);
  const parts = rest.split('/');
  if (parts.length !== 3) return null;
  const [namespace, name, skillName] = parts;
  if (
    namespace === undefined ||
    name === undefined ||
    skillName === undefined ||
    namespace.length === 0 ||
    name.length === 0 ||
    skillName.length === 0
  ) {
    return null;
  }
  return { pluginId: `${namespace}/${name}`, skillName };
}

// --- capability summary (README §2.3) -----------------------------------------

/** What the one-line capability summary is derived from (counts only — names where the manifest has them). */
export interface PluginCapabilityFacts {
  skills: number;
  connectors: number;
  mcp: number;
  mail: number;
  im: number;
  /** D124：能力模型条目数（一个模型一条）。 */
  capabilityModels: number;
  instances: readonly PluginInstanceKind[];
  /** Up to two skill display names from the manifest (shown in parentheses). */
  skillNames: readonly string[];
}

export function capabilityFactsOf(manifest: PluginManifest): PluginCapabilityFacts {
  return {
    skills: manifest.contributions.skills.length,
    connectors: manifest.contributions.connectors.length,
    mcp: manifest.contributions.mcp.length,
    mail: manifest.contributions.mail.length,
    im: manifest.contributions.im.length,
    capabilityModels: (manifest.contributions.capabilityModels ?? []).length,
    instances: manifest.instances ?? [],
    skillNames: manifest.contributions.skills
      .map((skill) => skill.displayName ?? skill.dir.split('/').pop() ?? skill.dir)
      .slice(0, 2),
  };
}

/**
 * One readable line describing what an installed plugin provides (market card, installed
 * card and consent panel reuse it). Manifest text passes through {@link sanitizeDisplayText}
 * (control / bidi / zero-width characters collapsed or removed — same rule as every other
 * untrusted display string).
 */
export function pluginCapabilitySummary(facts: PluginCapabilityFacts): string {
  const parts: string[] = [];
  if (facts.skills > 0) {
    const names = facts.skillNames
      .slice(0, 2)
      .map((name) => sanitizeDisplayText(name, 30))
      .filter((name) => name !== '');
    parts.push(`${facts.skills} 个技能${names.length > 0 ? `（${names.join('、')}）` : ''}`);
  }
  if (facts.connectors > 0) parts.push(`${facts.connectors} 个连接`);
  if (facts.mcp > 0) parts.push(`${facts.mcp} 个工具`);
  // D124：能力模型条目 = 「一个模型一条」的模型清单（用户在 Bot 详情勾选启用）。
  if (facts.capabilityModels > 0) parts.push(`${facts.capabilityModels} 个模型`);
  // P3: a mail contribution is the instance provisioning spec, not a capability unit —
  // the instances tail below is the user-facing line for it. D107: im is the same shape.
  // D124: capability-model 同配方（厂商账号实例，凭据入 secrets）。
  const tail: string[] = [];
  if (facts.instances.includes('mail')) tail.push('可添加多个邮箱账号');
  if (facts.instances.includes('mcp')) tail.push('可添加自定义工具');
  if (facts.instances.includes('im')) tail.push('可添加 IM 账号（如微信），收发消息');
  if (facts.instances.includes('capability-model')) tail.push('可添加多个厂商账号');
  // D152：SSH 主机库存（官方 ssh-ops 插件；主机是实例，凭据入 secrets）。
  if (facts.instances.includes('ssh-host')) tail.push('可添加多个 SSH 主机');
  const head =
    parts.length > 0
      ? `提供 ${parts.slice(0, -1).join('、')}${parts.length > 1 ? ' 与 ' : ''}${parts[parts.length - 1]!}`
      : '';
  const summary =
    tail.length > 0 ? (head !== '' ? `${head}；${tail.join('；')}` : tail.join('；')) : head;
  return sanitizeDisplayText(summary === '' ? '提供扩展能力' : summary, 200);
}

/**
 * Market-card fallback (D105 P4): the signed index only guarantees the contribution
 * kinds (`categories`), so entries that predate the index's `capabilitySummary` field
 * get this coarser line derived from the kinds alone — same tone, no counts or names.
 */
export function pluginCapabilitySummaryFromCategories(
  categories: readonly PluginContributionKind[],
): string {
  const labels: string[] = [];
  if (categories.includes('skill')) labels.push('技能');
  if (categories.includes('connector')) labels.push('连接');
  if (categories.includes('mcp')) labels.push('工具');
  if (categories.includes('mail')) labels.push('邮件');
  if (categories.includes('im')) labels.push('即时通讯');
  if (categories.includes('capability-model')) labels.push('模型');
  return sanitizeDisplayText(
    labels.length === 0 ? '提供扩展能力' : `提供${labels.join('、')}能力`,
    200,
  );
}

// --- contributions -----------------------------------------------------------

const httpsUrl = (max: number) =>
  z
    .string()
    .url()
    .max(max)
    .refine((value) => value.startsWith('https://'), { message: 'must be an https URL' });

/** Display fields of a packaged skill folder; only builtin plugins use them, others may omit. */
export const pluginSkillContributionSchema = z.strictObject({
  dir: pluginRelPathSchema,
  displayName: z.string().max(100).optional(),
  summary: z.string().max(500).optional(),
  icon: z.string().max(64).optional(),
  section: z.string().max(64).optional(),
  tryIt: z.string().max(500).optional(),
  version: z.string().max(32).optional(),
  vendored: z.boolean().optional(),
});
export type PluginSkillContribution = z.infer<typeof pluginSkillContributionSchema>;

export const pluginConnectorContributionSchema = z.strictObject({
  file: pluginRelPathSchema.refine((value) => value.endsWith('.json'), {
    message: 'connector contribution must be a .json file',
  }),
});
export type PluginConnectorContribution = z.infer<typeof pluginConnectorContributionSchema>;

const pluginMcpIdSchema = z.string().regex(PLUGIN_MCP_KEY_PATTERN);
const pluginMcpDescriptionSchema = z.string().max(200);
const pluginMcpNameSchema = z.string().max(100);

/**
 * Header name for an http MCP template. Narrower than the RFC 7230 token set on
 * purpose: the value lands in secrets as `mcp:{serverId}:header:{name}`
 * (`SECRET_NAME_PATTERN` = alnum / `:` / `_` / `-`, ≤128 total incl. the ≤64-char
 * server id), so `. ! # $ % …` names would only fail later at instance create with
 * an opaque keystore error. Real-world header names stay covered.
 */
const PLUGIN_MCP_HEADER_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;

/**
 * 固定值 header 不得用于凭据（值在公开清单里）。凭据类 header 必须走 `key` + secrets。
 */
const PLUGIN_MCP_FIXED_HEADER_CREDENTIAL_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
]);

/**
 * One locked header of an http MCP template (P4-M2): `name` is the wire header, `key`
 * is the instance field supplying its value (defaults to the lower-cased header name).
 * The value itself never lives in the manifest — the materializer writes it to secrets.
 *
 * `value` (2026-12) is the exception: a FIXED header. It declares the wire value in the
 * manifest, generates no instance field, and is sent on every request. It is public, so
 * it must never carry a credential — it exists for capability switches (for example a
 * server-side "expose all package APIs" header). Mutually exclusive with `key` (a form
 * field), `scheme` (credential normalisation) and the field-only `title` / `description`
 * overrides; `required: false` is rejected because a fixed header cannot be blank.
 */
export const pluginMcpHeaderTemplateSchema = z
  .strictObject({
    name: z.string().regex(PLUGIN_MCP_HEADER_NAME_PATTERN, {
      message: 'invalid HTTP header name',
    }),
    key: z.string().regex(PLUGIN_FIELD_KEY_PATTERN).optional(),
    /**
     * 凭据方案（可选）：声明后该 header 的值按方案归一化——保存时 strip 前缀只存裸凭据，
     * 发送时按需补前缀（见 `mcp-header.ts`）。未声明的 header 值原样透传，所以这条规则
     * 不会波及通用 MCP / 其他 header / API key 类 secret。
     */
    scheme: z.enum(MCP_HEADER_SCHEMES).optional(),
    /**
     * 固定值 header（可选，2026-12）：声明后**不生成实例表单字段**，实例请求恒定携带该值。
     * 值写在公开清单里，只能放非敏感的能力开关，绝不能放凭据。
     */
    value: z
      .string()
      .min(1)
      .max(2000)
      .refine((value) => value.trim() === value, {
        message: 'value must not have leading/trailing whitespace',
      })
      .refine((value) => !/[\r\n]/.test(value), {
        message: 'value must not contain line breaks',
      })
      .refine((value) => !value.startsWith('secret:'), {
        message: 'value must not look like a secret placeholder',
      })
      .refine((value) => /^[\t\x20-\x7e]+$/.test(value), {
        message: 'value must be printable ASCII (TAB allowed)',
      })
      .optional(),
    /**
     * 默认 true。false = 实例表单非必填：首次保存留空时不写 secret、请求不发送该 header；
     * 编辑时留空沿用已存值（实例更新「缺省 = 保留」的通用语义）。
     */
    required: z.boolean().default(true),
    /** 表单标题覆盖（缺省用 header 名）。用户可见文案，遵守 §8 禁词。 */
    title: z.string().min(1).max(200).optional(),
    /** 表单说明覆盖（缺省按 scheme 生成）。用户可见文案。 */
    description: z.string().max(2000).optional(),
  })
  .superRefine((header, ctx) => {
    if (header.value === undefined) return;
    const fail = (
      field: 'value' | 'key' | 'scheme' | 'required' | 'title' | 'description',
      message: string,
    ) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    if (PLUGIN_MCP_FIXED_HEADER_CREDENTIAL_NAMES.has(header.name.toLowerCase())) {
      fail('value', '固定值 header 不能用于凭据类 header（请改用 key + secrets）');
    }
    if (header.key !== undefined) {
      fail('key', '固定值 header 不能同时声明 key（不会生成实例表单字段）');
    }
    if (header.scheme !== undefined) {
      fail('scheme', '固定值 header 不能声明凭据方案（值不是用户凭据）');
    }
    if (header.required === false) {
      fail('required', '固定值 header 恒定发送，不能设为非必填');
    }
    if (header.title !== undefined) {
      fail('title', '固定值 header 不生成实例表单字段，title 无意义');
    }
    if (header.description !== undefined) {
      fail('description', '固定值 header 不生成实例表单字段，description 无意义');
    }
  });
export type PluginMcpHeaderTemplate = z.infer<typeof pluginMcpHeaderTemplateSchema>;

/** 清单里某个 http 模板声明的 header（按名字，大小写不敏感）；未声明时 undefined。 */
export function mcpHeaderTemplateOf(
  contribution: Pick<Extract<PluginMcpContribution, { kind: 'http' }>, 'headers'> | undefined,
  headerName: string,
): PluginMcpHeaderTemplate | undefined {
  const wanted = headerName.toLowerCase();
  return contribution?.headers?.find((header) => header.name.toLowerCase() === wanted);
}

/**
 * The instance field key a header template feeds when the manifest omits an explicit one.
 * Fixed-value headers ({@link pluginMcpHeaderTemplateSchema} `value`) have no form field;
 * callers skip them before asking (the fallback name is only kept for tolerant callers).
 */
export function mcpHeaderFieldKey(header: PluginMcpHeaderTemplate): string {
  return header.key ?? header.name.toLowerCase();
}

/** MCP tool names a manifest may reference (MCP allows letters/digits/_/-/. after the first char). */
export const PLUGIN_MCP_TOOL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * 实例登录动作（MCPB 实例模版）：账号表单在保存前先登录时，宿主按这里的两个工具名
 * **临时拉起该 MCPB** 并调用插件自己的发码 / 登录工具——凭据仍由插件保存，宿主不
 * 接触 token。`field` 是触发登录的字段（必须是 bundle `user_config` 的键，如手机号），
 * `codeField` 是登录工具的验证码参数名。
 *
 * 声明位置是 **MCPB 包内 `manifest.json` 的 `kepcup.instanceLogin`**（不是 plugin.json）：
 * MCPB 清单解析是 looseObject，旧宿主会忽略这个块、照常安装（只是不渲染登录区），
 * 新宿主读取它并渲染「发送验证码 → 验证码 → 登录」。
 */
export const pluginMcpInstanceLoginSchema = z.strictObject({
  /** 触发登录的实例字段键（必须是该贡献 instanceFields 之一，如 `mobile`）。 */
  field: z.string().regex(PLUGIN_FIELD_KEY_PATTERN),
  /** 发送验证码的工具：无参数调用。 */
  sendCodeTool: z.string().regex(PLUGIN_MCP_TOOL_NAME_PATTERN),
  /** 登录工具：以 `{ [codeField]: code }` 调用。 */
  submitTool: z.string().regex(PLUGIN_MCP_TOOL_NAME_PATTERN),
  /** 登录工具的验证码参数名（缺省 `verification_code`）。 */
  codeField: z.string().regex(PLUGIN_FIELD_KEY_PATTERN).default('verification_code'),
  /** 登录成功提示（缺省用宿主文案；≤200 字，符合用户可见文案禁词）。 */
  successText: z.string().min(1).max(200).optional(),
});
export type PluginMcpInstanceLogin = z.infer<typeof pluginMcpInstanceLoginSchema>;

/**
 * 账号密码登录动作（MCPB 实例模版，2026-12）：与验证码登录并列，适用于上游只有
 * 邮箱 / 用户名 + 密码的服务。宿主在实例表单里渲染一个「登录」按钮，用**尚未保存**
 * 的表单值临时拉起该 MCPB，调用插件自己的 `loginTool`；账号 / 密码字段来自
 * user_config（密码字段 `sensitive`），凭据仍由插件保存，宿主不接触 session。
 *
 * 声明位置同样是包内 `manifest.json` 的 `kepcup` 块：旧宿主会忽略未知子键，
 * 插件在这些版本上应继续把登录工具暴露给 Bot。
 */
export const pluginMcpPasswordLoginSchema = z.strictObject({
  /** 登录工具：无参数调用；账号 / 密码由插件从 user_config 注入的环境变量读取。 */
  loginTool: z.string().regex(PLUGIN_MCP_TOOL_NAME_PATTERN),
  /** 登录成功提示（缺省用宿主文案；≤200 字，符合用户可见文案禁词）。 */
  successText: z.string().min(1).max(200).optional(),
});
export type PluginMcpPasswordLogin = z.infer<typeof pluginMcpPasswordLoginSchema>;

export const pluginMcpContributionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('mcpb'),
    id: pluginMcpIdSchema,
    name: pluginMcpNameSchema.optional(),
    description: pluginMcpDescriptionSchema.optional(),
    file: pluginRelPathSchema.refine((value) => value.endsWith('.mcpb'), {
      message: 'mcpb contribution must be a .mcpb file',
    }),
    /**
     * Template mode (`instances: ['mcp']`): one bundled local server per user account.
     * Every MCPB `user_config` field must be mirrored here (same key / type / sensitive)
     * — the host builds the per-account form from this list and renders the launch env
     * per instance. Instance-only extras (`note`, ...) are allowed.
     */
    instanceFields: z.array(pluginFieldSchema).max(16).optional(),
  }).superRefine((contribution, ctx) => {
    refineMcpInstanceFields(contribution.instanceFields ?? [], ctx);
  }),
  z.strictObject({
    kind: z.literal('http'),
    id: pluginMcpIdSchema,
    name: pluginMcpNameSchema.optional(),
    description: pluginMcpDescriptionSchema.optional(),
    // The https / public-host check is core's job (it reuses isSafeDirectoryRemoteUrl).
    // '' (P4-M2) declares a GENERIC template — the URL becomes a required per-instance
    // field; a non-empty value is a vendor LOCK. Only meaningful alongside
    // `instances: ['mcp']` (pairing is enforced in `pluginManifestSchema`); without that
    // declaration the contribution keeps its legacy fixed-projection semantics and ''
    // is rejected (a fixed server needs a real endpoint).
    url: z
      .string()
      .max(2000)
      .refine((value) => value === '' || value.trim() === value, {
        message: 'url must not have leading/trailing whitespace',
      })
      .refine((value) => value === '' || z.string().url().safeParse(value).success, {
        message: 'url must be a valid URL',
      }),
    auth: z.enum(['none', 'headers']).default('none'),
    headers: z.array(pluginMcpHeaderTemplateSchema).max(8).optional(),
    /**
     * 该模版落地的服务器工具数上限覆盖（2026-12）：缺省沿用宿主 64；官方大型集成可放宽到
     * 硬顶 {@link MCP_TOOLS_PER_SERVER_OVERRIDE_MAX}。只影响 `tools/list` 截断，不改权限。
     * 落在 `McpServer.maxTools`（受管字段，用户不可编辑）。
     */
    maxTools: z.number().int().min(1).max(MCP_TOOLS_PER_SERVER_OVERRIDE_MAX).optional(),
    /**
     * Generic-template only: when the URL itself carries the credential (e.g. a
     * per-user key embedded in the endpoint), mark the built-in `url` instance field
     * sensitive so it lands in secrets instead of `config_json`.
     */
    urlSensitive: z.boolean().optional(),
    /** Vendor-extra form fields, appended after the kind's built-ins (≤16). */
    instanceFields: z.array(pluginFieldSchema).max(16).optional(),
  }).superRefine((contribution, ctx) => refineMcpHttpTemplate(contribution, ctx)),
]);
export type PluginMcpContribution = z.infer<typeof pluginMcpContributionSchema>;

/**
 * Instance form keys the mcp kind adapter generates itself — never manifest-declarable
 * (`instanceFields` entries with these keys are rejected by the schema below): `label`
 * is the per-instance display name, `url` the generic-template endpoint.
 */
export const PLUGIN_MCP_BUILTIN_INSTANCE_FIELD_KEYS: readonly string[] = ['label', 'url'] as const;

/** The static shape of an http mcp contribution (avoids a circular `z.infer` in the helper). */
type PluginMcpHttpTemplateShape = {
  kind: 'http';
  id: string;
  name?: string;
  description?: string;
  url: string;
  auth: 'none' | 'headers';
  headers?: PluginMcpHeaderTemplate[];
  maxTools?: number;
  urlSensitive?: boolean;
  instanceFields?: PluginField[];
};

/**
 * Per-account template field keys: built-ins are generated by the host (`label`, and
 * `url` for the generic http form); a manifest-declared field may not shadow them, and
 * duplicate keys are rejected because the form is keyed by them.
 */
function refineMcpInstanceFields(fields: readonly PluginField[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>(PLUGIN_MCP_BUILTIN_INSTANCE_FIELD_KEYS);
  fields.forEach((field, index) => {
    if (seen.has(field.key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['instanceFields', index, 'key'],
        message: `字段与内置实例字段或其它字段重名：${field.key}`,
      });
    }
    seen.add(field.key);
  });
}

/** Template-level validation shared by the http branch: header shape + field-key clashes. */
function refineMcpHttpTemplate(
  contribution: PluginMcpHttpTemplateShape,
  ctx: z.RefinementCtx,
): void {
  const headers = contribution.headers ?? [];
  if (contribution.auth === 'headers' && headers.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['auth'],
      message: "auth: 'headers' 需要至少声明一个 headers 条目",
    });
  }
  if (contribution.auth === 'none' && headers.length > 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['headers'],
      message: "auth: 'none' 时不能声明 headers",
    });
  }
  const seen = new Set<string>(PLUGIN_MCP_BUILTIN_INSTANCE_FIELD_KEYS);
  // HTTP header names are case-insensitive: `Authorization` / `authorization` would land
  // on the same wire header (and the materializer keeps one `effective` entry per name),
  // so a duplicate declaration is a manifest bug even with distinct field keys.
  const seenNames = new Set<string>();
  headers.forEach((header, index) => {
    // Fixed-value headers generate no instance field, so they take no field key.
    if (header.value === undefined) {
      const key = mcpHeaderFieldKey(header);
      if (seen.has(key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['headers', index],
          message: `header 字段键与内置字段或其它 header 冲突：${key}`,
        });
      }
      seen.add(key);
    }
    const name = header.name.toLowerCase();
    if (seenNames.has(name)) {
      ctx.addIssue({
        code: 'custom',
        path: ['headers', index, 'name'],
        message: `header 名称重复：${header.name}`,
      });
    }
    seenNames.add(name);
  });
  (contribution.instanceFields ?? []).forEach((field, index) => {
    if (PLUGIN_MCP_BUILTIN_INSTANCE_FIELD_KEYS.includes(field.key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['instanceFields', index, 'key'],
        message: `字段与内置实例字段重名：${field.key}`,
      });
    }
    if (seen.has(field.key)) {
      ctx.addIssue({
        code: 'custom',
        path: ['instanceFields', index, 'key'],
        message: `实例字段重复：${field.key}`,
      });
    }
    seen.add(field.key);
  });
}

/**
 * Mail contribution (D105 P3): the provisioning spec of ONE mail instance kind. The
 * kind adapter owns the built-in form fields ({@link PLUGIN_MAIL_BUILTIN_INSTANCE_FIELD_KEYS});
 * these manifest fields are instance DEFAULTS and LOCKS — a vendor plugin declares
 * non-empty hosts (locked, hidden from the form), the generic plugin declares empty
 * hosts and the endpoints become required per-instance fields. `defaultMode` /
 * `defaultPollSec` / `minPollSec` seed new accounts; the global 60 s poll floor stays a
 * hard limit. A manifest carries at most one entry and only alongside
 * `instances: ['mail']` (enforced in `pluginManifestSchema`).
 */
export const pluginMailContributionSchema = z
  .strictObject({
    id: pluginMcpIdSchema,
    label: z.string().min(1).max(60),
    imap: z.strictObject({
      // Trim discipline: a whitespace-padded host must not pass as a vendor lock
      // (core would only fail at create time with a confusing message).
      host: z
        .string()
        .max(253)
        .refine((value) => value === '' || value.trim() === value, {
          message: 'host must not have leading/trailing whitespace',
        }),
      port: z.number().int().min(1).max(65535).default(993),
      secure: mailSecureSchema.default('ssl'),
    }),
    smtp: z.strictObject({
      host: z
        .string()
        .max(253)
        .refine((value) => value === '' || value.trim() === value, {
          message: 'host must not have leading/trailing whitespace',
        }),
      port: z.number().int().min(1).max(65535).default(465),
      secure: mailSecureSchema.default('ssl'),
    }),
    defaultMode: mailModeSchema.default('auto'),
    defaultPollSec: z.number().int().min(60).max(21600).default(300),
    minPollSec: z.number().int().min(60).max(21600).default(60),
    helpUrl: httpsUrl(500).optional(),
    /** Vendor-extra form fields, appended after the kind's built-ins (≤16). */
    instanceFields: z.array(pluginFieldSchema).max(16).optional(),
  })
  .superRefine((contribution, ctx) => {
    // Locks are per-protocol pairs: locking one side only is a manifest authoring bug.
    if ((contribution.imap.host === '') !== (contribution.smtp.host === '')) {
      ctx.addIssue({
        code: 'custom',
        path: ['imap', 'host'],
        message: 'IMAP 与 SMTP 必须同时锁定或同时留空',
      });
    }
    const declared = contribution.instanceFields ?? [];
    const seen = new Set<string>();
    declared.forEach((field, index) => {
      if (PLUGIN_MAIL_BUILTIN_INSTANCE_FIELD_KEYS.includes(field.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['instanceFields', index, 'key'],
          message: `字段与内置实例字段重名：${field.key}`,
        });
      }
      if (seen.has(field.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['instanceFields', index, 'key'],
          message: `实例字段重复：${field.key}`,
        });
      }
      seen.add(field.key);
    });
  });
export type PluginMailContribution = z.infer<typeof pluginMailContributionSchema>;

/**
 * Instance form keys the mail kind adapter generates itself — never manifest-declarable
 * (`instanceFields` entries with these keys are rejected by the schema above).
 */
export const PLUGIN_MAIL_BUILTIN_INSTANCE_FIELD_KEYS: readonly string[] = [
  'address',
  'username',
  'password',
  'imapHost',
  'imapPort',
  'imapSecure',
  'smtpHost',
  'smtpPort',
  'smtpSecure',
] as const;

/**
 * IM 贡献（D107，docs/design/54-im-channel.md §2）：一个 `im` 实例 kind 的供给规范——
 * transport 决定宿主会话实现与建号 UI（首发 `ilink` = 个人微信 iLink Bot API，D108），
 * `apiBase` 在 transport 要求端点时必填且锁定（https 公网），`features` 是声明面
 * （宿主按 transport 实际实现裁剪）。与 mail 同规则：至多一份、必须与
 * `instances: ['im']` 双向配对（enforced in `pluginManifestSchema`）。
 * 建号交叉规则：`qrcode` 扫码流程没有表单，不得声明 sensitive 实例字段；
 * `secret` 表单建号至少声明一个 sensitive 字段作为密钥。
 */
export const pluginImContributionSchema = z
  .strictObject({
    id: pluginMcpIdSchema,
    label: z.string().min(1).max(60),
    transport: imTransportSchema,
    // Trim 纪律同 mail host：空白填充的端点不能当锁定值通过（否则 core 到建号时才报错）。
    // 注意 z.string().url() 走 WHATWG 解析会先吞首尾空白，trim 校验必须在其之前对原始值做。
    apiBase: z
      .string()
      .max(500)
      .refine((value) => value.trim() === value, {
        message: 'apiBase must not have leading/trailing whitespace',
      })
      .refine((value) => value.startsWith('https://'), { message: 'must be an https URL' })
      .refine((value) => {
        try {
          new URL(value);
          return true;
        } catch {
          return false;
        }
      }),
    setup: imSetupSchema,
    /**
     * D156 入站路由形态：'direct'（默认，旧清单行为）= 绑定集合逐个扇出；
     * 'agent' = 绑定 ≥2 个 Bot 时由 core 预置的后台路由 Agent 决策转发给谁。
     */
    routing: z.enum(['direct', 'agent']).default('direct'),
    features: z.strictObject({
      inbound: z.boolean(),
      outbound: z.boolean(),
      media: z.array(imMediaKindSchema).max(8).default([]),
    }),
    /** Vendor-extra form fields, appended after the kind's built-ins (≤16). */
    instanceFields: z.array(pluginFieldSchema).max(16).optional(),
  })
  .superRefine((contribution, ctx) => {
    const declared = contribution.instanceFields ?? [];
    const seen = new Set<string>();
    declared.forEach((field, index) => {
      if (seen.has(field.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['instanceFields', index, 'key'],
          message: `实例字段重复：${field.key}`,
        });
      }
      seen.add(field.key);
      // 扫码流程没有表单：sensitive 字段没有收集入口，声明了就永远建不成号。
      if (contribution.setup === 'qrcode' && field.sensitive) {
        ctx.addIssue({
          code: 'custom',
          path: ['instanceFields', index, 'sensitive'],
          message: 'qrcode 建号不得声明敏感实例字段（扫码流程没有表单）',
        });
      }
    });
    if (contribution.setup === 'secret' && !declared.some((field) => field.sensitive)) {
      ctx.addIssue({
        code: 'custom',
        path: ['instanceFields'],
        message: 'secret 建号至少声明一个敏感实例字段作为密钥',
      });
    }
    // webhook 单向推送没有入站面；声明 inbound 是清单笔误（54 §2.4 路标）。
    if (contribution.transport === 'webhook' && contribution.features.inbound) {
      ctx.addIssue({
        code: 'custom',
        path: ['features', 'inbound'],
        message: 'webhook 传输不支持入站',
      });
    }
  });
export type PluginImContribution = z.infer<typeof pluginImContributionSchema>;

/**
 * Instance form keys the im kind adapter generates itself — never manifest-declarable
 * (`instanceFields` entries with these keys are rejected by the schema above).
 */
export const PLUGIN_IM_BUILTIN_INSTANCE_FIELD_KEYS: readonly string[] = ['bot_token'] as const;

/**
 * `runtime.network.allow` 条目形状（61 §2 注）：精确 host 或 `*.domain` 通配。
 * 形状校验只挡明显笔误（空串 / 带协议前缀 / 路径 / 端口）；匹配语义（大小写、
 * 通配边界、SSRF）在 P2 宿主侧强制。
 */
const PLUGIN_RUNTIME_NETWORK_ALLOW_PATTERN =
  /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/i;

/** `runtime.timeouts` 的键形状：`<contract>.<method>`，如 `media.generateImage`。 */
const PLUGIN_RUNTIME_TIMEOUT_KEY_PATTERN = /^[a-z][a-z0-9-]*\.[A-Za-z][A-Za-z0-9]*$/;

/**
 * 插件可声明的单次调用超时上限（15 分钟，与视频契约对齐）。
 *
 * 调用级超时**由插件按自己的厂商协议声明**（`runtime.timeouts`），宿主只钳制上限——
 * 同步出图、异步排队、视频生成的合理时长差异很大，应用不用一个固定值干涉插件实现。
 * 未声明时用契约默认（`capabilityContractTimeout`）；看门狗击杀阈值即该值。
 */
export const PLUGIN_RUNTIME_MAX_CALL_TIMEOUT_MS = 15 * 60_000;

/**
 * 执行型插件清单增量段（D125，docs/design/61-plugin-runtime-platform.md §2）：manifest
 * 含 `runtime` 即执行型（形态 B）——包内携带代码、由宿主外子进程按 61 §3.2 协议执行，
 * 条目解析落到托管适配器（HostedAdapter）。形状按 61 §2 原样；声明校验的分级执行
 * （`runtime` 仅 builtin / verified / developer 层级允许、有 `runtime` ⇒ 至少一条执行型
 * 可消费的贡献、entry 文件存在性与 hostApi 解析）是 P2 安装管线的事——schema 层只做
 * 形状与路径安全。旧应用读到本段即 `PLUGIN_UPGRADE_REQUIRED`（既有增量字段规则）。
 */
export const pluginRuntimeSectionSchema = z
  .strictObject({
    /** 包内相对路径，打包单文件 JS（ESM），如 'dist/main.js'。 */
    entry: z.string().min(1).max(300),
    /** 期望的 Host API semver 范围，如 '^1'；语义解析与不匹配拒绝在 P2 宿主握手。 */
    hostApi: z.string().min(1).max(32),
    /** 域名白名单：精确 host 或 '*.domain'；缺省 = 该插件不得用 host.net。 */
    network: z
      .strictObject({
        allow: z
          .array(
            z.string().min(1).max(253).regex(PLUGIN_RUNTIME_NETWORK_ALLOW_PATTERN, {
              message: '必须是精确 host 或 *.domain 通配',
            }),
          )
          .max(32),
      })
      .optional(),
    /**
     * D125 P4（DEV-114 方案 1）：执行型插件的实例字段声明面——复用 D105 的
     * `pluginFieldSchema`（表单 / 校验 / secrets 管线全部沿用），`sensitive: true`
     * 的值走实例 secrets（`plugin:{pluginId}:instance:{instanceId}:{key}`），调用时
     * 经 `invoke.context.credentials` 注入。声明序去重；与数据型条目的引擎凭据字段
     * 并集构成实例表单（core `capabilityModelInstanceFields`）。
     */
    instanceFields: z.array(pluginFieldSchema).max(16).optional(),
    /**
     * 方法级调用超时覆盖（毫秒）：key = `<contract>.<method>`（如 `media.generateImage`）。
     * 插件按自己的厂商协议声明合理时长（同步出图 / 异步排队差异大），宿主只钳制上限
     * {@link PLUGIN_RUNTIME_MAX_CALL_TIMEOUT_MS}；未声明的方走契约默认（`contracts.ts`）。
     * 键形状在此校验；方法是否属于已注册契约由安装管线校验（core）。
     */
    timeouts: z
      .record(
        z
          .string()
          .min(3)
          .max(64)
          .regex(PLUGIN_RUNTIME_TIMEOUT_KEY_PATTERN, {
            message: '必须是 <contract>.<method> 形式，如 media.generateImage',
          }),
        z.number().int().min(1_000).max(PLUGIN_RUNTIME_MAX_CALL_TIMEOUT_MS),
      )
      .optional(),
    /** 每插件进程内调用并发上限（v1 运行时恒串行排队，本字段预留）。 */
    maxConcurrent: z.number().int().min(1).max(4).default(1),
  })
  .superRefine((runtime, ctx) => {
    const seenFields = new Set<string>();
    (runtime.instanceFields ?? []).forEach((field, index) => {
      if (seenFields.has(field.key)) {
        ctx.addIssue({
          code: 'custom',
          path: ['instanceFields', index, 'key'],
          message: `实例字段重复：${field.key}`,
        });
      }
      seenFields.add(field.key);
    });
    // Trim 纪律同 mail/im host：空白填充的路径不能当合法 entry 通过（否则 P2 到
    // 安装管线才以令人困惑的方式失败）。
    if (runtime.entry.trim() !== runtime.entry) {
      ctx.addIssue({
        code: 'custom',
        path: ['entry'],
        message: 'entry must not have leading/trailing whitespace',
      });
    }
    // 包内相对路径（禁 `..`、绝对路径、反斜杠 / 控制字符）——复用既有
    // `isSafePluginRelPath` 单一事实来源（与 icon / 贡献 dir / file 同规则）。
    if (!isSafePluginRelPath(runtime.entry)) {
      ctx.addIssue({
        code: 'custom',
        path: ['entry'],
        message: 'runtime.entry 必须是包内相对路径（禁 .. 与绝对路径）',
      });
    }
  });
export type PluginRuntimeSection = z.infer<typeof pluginRuntimeSectionSchema>;

/**
 * 能力模型条目（D124，docs/design/60-capability-model-plugins.md §2）：插件声明的一个
 * 可调用媒体模型——用户视角「一个模型一条」，插件粒度 = 平台协议族。执行逻辑不住在
 * 插件里：`engine` 绑定 core 内置引擎注册表（安装期校验未知引擎拒绝），插件永远只是
 * 数据。`capability` 用独立七值枚举（既有 `ModelCapability` 去掉 `'chat'`，不引入跨
 * 文件耦合）；`params` 是引擎参数默认/覆盖（引擎逐键白名单消费，未知键忽略）；
 * `instance` 在插件多实例时显式指定，缺省用唯一实例。`id` 复用既有贡献 id 规则
 * （`PLUGIN_MCP_KEY_PATTERN`，mcp / mail / im 同款），插件内唯一性交给
 * `pluginManifestSchema` 的 superRefine；声明条目必须同时
 * `instances: ['capability-model']`（enforced in `pluginManifestSchema`）。
 */
export const capabilityModelEntrySchema = z.strictObject({
  id: pluginMcpIdSchema,
  capability: z.enum([
    'image',
    'video',
    'tts',
    'asr',
    'realtime',
    'embedding',
    'rerank',
    'multimodal',
  ]),
  /** 厂商模型 id，如 'qwen-image-2.0'。 */
  model: z.string().min(1).max(200),
  /**
   * MEDIA_ENGINES 键，安装期校验（PLUGIN_ENGINE_UNKNOWN）。**可省略**（D125，61 §2）：
   * 执行型插件（manifest 含 `runtime` 段）的条目不填 `engine`——执行逻辑来自插件自身
   * 代码，条目解析落到托管适配器（HostedAdapter）；省略时必须声明 `runtime`
   * （enforced in `pluginManifestSchema`），数据型条目（有 engine）语义不变。
   */
  engine: z.string().min(1).max(64).optional(),
  /** 缺省用 model。 */
  displayName: z.string().max(100).optional(),
  /** 呈现给用户与模型的能力说明。 */
  description: z.string().max(500).optional(),
  /** 引擎参数默认/覆盖（如 size 档位），键为引擎白名单消费。 */
  params: z.record(z.string(), z.unknown()).optional(),
  /** 多实例时显式指定实例 id，缺省用插件唯一实例。 */
  instance: z.string().optional(),
});
export type CapabilityModelEntry = z.infer<typeof capabilityModelEntrySchema>;

// --- manifest ----------------------------------------------------------------

export const pluginManifestSchema = z
  .strictObject({
    format_version: z.literal(PLUGIN_FORMAT_VERSION),
    id: pluginIdSchema,
    name: z.string().min(1).max(100),
    /** Package-relative icon file (`.svg` / `.png`); absent = the host's default icon. */
    icon: pluginIconPathSchema.optional(),
    version: pluginVersionSchema,
    description: z.string().max(1000).default(''),
    /**
     * 启用说明（2026-11-03，docs/design/51-plugin-system.md §15.8）：插件自己的
     * 「启用之后要做什么」——「启用即用」还是「需要连接 / 添加账号再勾选绑定」。
     * 用户在 Bot 详情操作插件 30 秒后，core 把操作状态连同此说明一起发给 Bot，
     * 由它判断是否提醒用户完成遗漏的步骤。清单作者文案不可信：进提示词前经
     * `sanitizeDisplayText` 清洗。
     *
     * 新安装 / 市场发布**必填**（安装管线 `requireUsage`、`kepcup-app validate` 与
     * 签名脚本拒绝空值）；schema 对存量已装清单回落空串，保证 2026-11-03 之前装的
     * 旧版本仍可读取与更新。
     */
    usage: z.string().max(500).default(''),
    author: z
      .strictObject({
        name: z.string().min(1).max(200),
        url: httpsUrl(500).optional(),
      })
      .optional(),
    homepage: httpsUrl(500).optional(),
    engines: z.strictObject({ kepcup: z.string().min(1).max(100) }).optional(),
    platforms: z
      .array(z.enum(['darwin', 'win32', 'linux']))
      .min(1)
      .optional(),
    contributions: z
      .strictObject({
        skills: z.array(pluginSkillContributionSchema).max(PLUGIN_MAX_SKILLS).default([]),
        connectors: z
          .array(pluginConnectorContributionSchema)
          .max(PLUGIN_MAX_CONNECTORS)
          .default([]),
        mcp: z.array(pluginMcpContributionSchema).max(PLUGIN_MAX_MCP).default([]),
        mail: z.array(pluginMailContributionSchema).max(PLUGIN_MAX_MAIL).default([]),
        im: z.array(pluginImContributionSchema).max(PLUGIN_MAX_IM).default([]),
        // D124：能力模型条目可选声明（其余贡献缺省空数组；这里省略 = 未声明，兼容旧清单）。
        capabilityModels: z
          .array(capabilityModelEntrySchema)
          .max(PLUGIN_MAX_CAPABILITY_MODELS)
          .optional(),
      })
      // D105：纯实例插件（只声明 `instances`）可以整个省略 contributions；解析输出恒为完整对象。
      .prefault({}),
    /** Plugin-level global config (host auto-builds the form; ≤32 fields). */
    config: z
      .strictObject({ fields: z.array(pluginFieldSchema).max(PLUGIN_MAX_CONFIG_FIELDS) })
      .optional(),
    /** Pure-instance capability kinds this plugin provides (no contributions needed). */
    instances: z.array(pluginInstanceKindSchema).max(PLUGIN_MAX_INSTANCES).optional(),
    // D125：执行型插件增量段（形态 B，61 §2）——含本段即带代码插件，宿主外子进程执行。
    runtime: pluginRuntimeSectionSchema.optional(),
  })
  .superRefine((manifest, ctx) => {
    const { skills, connectors, mcp, mail, im, capabilityModels = [] } = manifest.contributions;
    if (
      skills.length +
        connectors.length +
        mcp.length +
        mail.length +
        im.length +
        (manifest.instances?.length ?? 0) <
      1
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions'],
        message: '插件至少要包含一类贡献或实例能力',
      });
    }
    // Entries carry their index in the containing array so the issue path points at the
    // offending item even when the duplicated values come from a filtered subset (mcpb files).
    const dup = (
      entries: ReadonlyArray<readonly [string, number]>,
      path: readonly (string | number)[],
      field: string,
    ) => {
      const seen = new Set<string>();
      for (const [value, index] of entries) {
        const key = value.toLowerCase();
        if (seen.has(key)) {
          ctx.addIssue({
            code: 'custom',
            path: [...path, index, field],
            message: `包内有重复项：${value}`,
          });
        }
        seen.add(key);
      }
    };
    dup(
      skills.map((skill, index) => [skill.dir, index] as const),
      ['contributions', 'skills'],
      'dir',
    );
    dup(
      connectors.map((connector, index) => [connector.file, index] as const),
      ['contributions', 'connectors'],
      'file',
    );
    dup(
      mcp.map((contribution, index) => [contribution.id, index] as const),
      ['contributions', 'mcp'],
      'id',
    );
    dup(
      mcp.flatMap((contribution, index) =>
        contribution.kind === 'mcpb' ? [[contribution.file, index] as const] : [],
      ),
      ['contributions', 'mcp'],
      'file',
    );
    dup(
      mail.map((template, index) => [template.id, index] as const),
      ['contributions', 'mail'],
      'id',
    );
    // D124：能力模型条目 id 插件内查重（id 是 plugin_items 账本 ref 与 Bot 勾选键）。
    dup(
      capabilityModels.map((entry, index) => [entry.id, index] as const),
      ['contributions', 'capabilityModels'],
      'id',
    );
    // D105 P3: a mail contribution IS the mail-instance provisioning spec — exactly one
    // per manifest, and ONLY together with the `instances: ['mail']` declaration. The
    // reverse holds too (review P2-1): a declared mail instance kind without its
    // provisioning spec would render a form whose fields can never satisfy create.
    if (mail.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'mail'],
        message: '邮件实例能力只能声明一个配置',
      });
    }
    if (mail.length > 0 && !manifest.instances?.includes('mail')) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'mail'],
        message: "声明邮件贡献时必须同时声明 instances: ['mail']",
      });
    }
    if (mail.length === 0 && manifest.instances?.includes('mail')) {
      ctx.addIssue({
        code: 'custom',
        path: ['instances'],
        message: "声明 instances: ['mail'] 时必须同时声明一份邮件贡献",
      });
    }
    // D107：im 贡献 = im 实例供给规范，与 mail 同规则（双向配对、至多一份）。
    if (im.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'im'],
        message: 'IM 实例能力只能声明一个配置',
      });
    }
    if (im.length > 0 && !manifest.instances?.includes('im')) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'im'],
        message: "声明 IM 贡献时必须同时声明 instances: ['im']",
      });
    }
    if (im.length === 0 && manifest.instances?.includes('im')) {
      ctx.addIssue({
        code: 'custom',
        path: ['instances'],
        message: "声明 instances: ['im'] 时必须同时声明一份 IM 贡献",
      });
    }
    // D124：能力模型条目 = 'capability-model' 实例的供给规范——声明条目就必须声明该
    // 实例 kind（实例表单由引擎 credentialFields 生成，没有条目就没有引擎可指向）。
    // 反向不强制（instances: ['capability-model'] 可先于条目声明，语义归 P2 安装管线）。
    if (capabilityModels.length > 0 && !manifest.instances?.includes('capability-model')) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'capabilityModels'],
        message: "声明能力模型条目时必须同时声明 instances: ['capability-model']",
      });
    }
    // D125：执行型条目（不填 engine）必须与 `runtime` 段配对——条目解析落到本插件的
    // 托管适配器（HostedAdapter），没有 runtime 就没有执行体；数据型条目（有 engine）
    // 语义不变（安装期校验 MEDIA_ENGINES，D124）。反向（有 runtime ⇒ 至少一条执行型
    // 可消费的贡献）与层级限制归 P2 安装管线。
    capabilityModels.forEach((entry, index) => {
      if (entry.engine === undefined && manifest.runtime === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributions', 'capabilityModels', index, 'engine'],
          message: '不填 engine 的执行型条目必须同时声明 runtime 段',
        });
      }
    });
    // P4-M2 mcp instance templates: an `http` or `mcpb` contribution is a per-instance
    // TEMPLATE only when the manifest declares `instances: ['mcp']` (at most one — a
    // pure-instance generic plugin declares none and gets the built-in url/label form),
    // and keeps the legacy fixed-projection semantics otherwise. The generic '' URL is
    // template-mode-only. An `mcpb` template must mirror its user_config fields into
    // `instanceFields` (the per-account form is built from the manifest, not the bundle).
    if (manifest.instances?.includes('mcp') === true) {
      if (manifest.contributions.mcp.length > 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributions', 'mcp'],
          message: 'MCP 实例能力只能声明一个模版配置',
        });
      }
      for (const entry of manifest.contributions.mcp) {
        if (entry.kind === 'mcpb' && (entry.instanceFields ?? []).length === 0) {
          ctx.addIssue({
            code: 'custom',
            path: ['contributions', 'mcp'],
            message: '实例化 mcpb 模版必须在 instanceFields 声明每个账号要填写的字段',
          });
        }
      }
    } else {
      if (
        manifest.contributions.mcp.some(
          (entry) => entry.kind === 'http' && entry.url === '',
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributions', 'mcp'],
          message: "url 留空表示通用模版，必须同时声明 instances: ['mcp']",
        });
      }
      if (
        manifest.contributions.mcp.some(
          (entry) => entry.kind === 'http' && (entry.headers ?? []).length > 0,
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributions', 'mcp'],
          message: "headers 只能与 instances: ['mcp'] 的实例模版一起声明（固定 http 贡献不发送 headers）",
        });
      }
      if (
        manifest.contributions.mcp.some(
          (entry) => entry.kind === 'mcpb' && entry.instanceFields !== undefined,
        )
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributions', 'mcp'],
          message: "mcpb 的 instanceFields 只能与 instances: ['mcp'] 一起声明",
        });
      }
    }
    // Declarative fields / instances (D105): duplicate config keys and duplicate
    // instance kinds are rejected up front — the host builds forms keyed by them.
    if (manifest.config !== undefined) {
      const seenFields = new Set<string>();
      manifest.config.fields.forEach((field, index) => {
        if (seenFields.has(field.key)) {
          ctx.addIssue({
            code: 'custom',
            path: ['config', 'fields', index, 'key'],
            message: `配置字段重复：${field.key}`,
          });
        }
        seenFields.add(field.key);
      });
    }
    if (manifest.instances !== undefined) {
      const seenKinds = new Set<PluginInstanceKind>();
      manifest.instances.forEach((kind, index) => {
        if (seenKinds.has(kind)) {
          ctx.addIssue({
            code: 'custom',
            path: ['instances', index],
            message: `实例能力类型重复：${kind}`,
          });
        }
        seenKinds.add(kind);
      });
    }
  });
export type PluginManifest = z.infer<typeof pluginManifestSchema>;
