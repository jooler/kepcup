import { z } from 'zod';
import { PLUGIN_MARKET_SEARCH_LIMIT_MAX, pluginContributionKindSchema } from './plugins.js';
import { pluginIdSchema, pluginVersionSchema } from './plugin-manifest.js';

/**
 * Signed plugin-marketplace index (D104 P1-1, docs/design/51-plugin-system.md §6.1).
 *
 * Same detached-signature mechanism as the connector directory (design 29 §11.4 / §15.2):
 * `{base}/index.json` + `index.json.sig` (Ed25519 over the EXACT bytes), pulled daily,
 * verified against an independent public-key list, ratcheted against rollbacks, cached.
 * The contract lives here; verification / sync is core's `infra/signed-index.ts`, signing
 * is `scripts/sign-plugin-index.mjs`.
 *
 * Deliberate difference from design 51 §6.1: entries carry no `manifestDigest` (remote
 * rich-text / README fetch is out of scope, DEV-053). `summary.icon` IS carried inline as
 * a data URI so marketplace cards can show the plugin's own icon without any remote image
 * fetch; a missing / unusable icon degrades to the host default icon.
 */

// --- signed-index primitives（原 directory-index 的通用部分；连接器目录通道已移除）---------

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export const indexKeyIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);

/**
 * 编进应用的公钥条目（支持轮换）：`publicKey` 是 Ed25519 **原始** 32 字节公钥的 base64；
 * `validFrom` / `validUntil` 是该密钥可签发索引的 `generatedAt` 范围（毫秒，含起不含止，
 * `validUntil` 缺省 = 无期限）。轮换：先发带新密钥的应用版本，再切签名密钥，旧密钥设
 * `validUntil`，泄露设 `revoked: true`（infra/cloudflare/plugins/README.md）。
 */
export const indexPublicKeySchema = z.object({
  keyId: indexKeyIdSchema,
  publicKey: z.string().length(44).regex(BASE64_PATTERN),
  validFrom: z.number().int().min(0),
  validUntil: z.number().int().min(0).optional(),
  revoked: z.boolean().default(false),
});
export type IndexPublicKey = z.input<typeof indexPublicKeySchema>;

export type IndexKeySelection =
  | { ok: true; key: IndexPublicKey }
  | { ok: false; reason: 'unknown_key' | 'revoked_key' | 'key_not_valid_at' };

/** 按 `keyId` 取验签用的公钥：未知 / 已吊销 / `generatedAt` 不在其有效期内都拒绝。 */
export function selectIndexKey(
  keys: readonly IndexPublicKey[],
  keyId: string,
  generatedAt: number,
): IndexKeySelection {
  const key = keys.find((candidate) => candidate.keyId === keyId);
  if (key === undefined) return { ok: false, reason: 'unknown_key' };
  if (key.revoked === true) return { ok: false, reason: 'revoked_key' };
  if (
    generatedAt < key.validFrom ||
    (key.validUntil !== undefined && generatedAt >= key.validUntil)
  ) {
    return { ok: false, reason: 'key_not_valid_at' };
  }
  return { ok: true, key };
}

/** `generatedAt`：ISO 8601 字符串或 epoch 毫秒；统一规范化为毫秒。 */
export const generatedAtSchema = z
  .union([
    z.number().int().min(1),
    z.string().refine((value) => !Number.isNaN(Date.parse(value)), {
      message: 'generatedAt must be an ISO 8601 date or epoch milliseconds',
    }),
  ])
  .transform((value) => (typeof value === 'number' ? value : Date.parse(value)));

// --- constants -----------------------------------------------------------------------------

/**
 * 官方市场入口根（只 https）：Connect 的插件 API（设计 72 §2.1）。
 * 索引在 `{base}/index`（`PLUGIN_CONNECT_INDEX_FILE`），详情在 `{base}/{encodeURIComponent(id)}`。
 * 已发布客户端曾编译进旧域名 `https://dl.kepcup.com/plugins/v1`（静态签名索引）；
 * 那个旧服务保留给旧版客户端继续用但不再更新，新版直连 Connect。
 */
export const PLUGIN_INDEX_BASE_URL = 'https://connect.yihu.team/api/v1/plugins';
/** 旧官方静态索引根：仅作为老已装插件的 `endpointId` 兼容别名，不再作为新客户端市场地址。 */
export const PLUGIN_INDEX_LEGACY_BASE_URL = 'https://dl.kepcup.com/plugins/v1';
/** 官方 Connect 索引端点文件名（`{base}/index`）。 */
export const PLUGIN_CONNECT_INDEX_FILE = 'index';
/** 自建静态端点的签名索引文件名（`{base}/index.json`）。 */
export const PLUGIN_INDEX_FILE = 'index.json';
export const PLUGIN_INDEX_SIG_FILE = 'index.json.sig';

/** 判断已装插件行里的 `marketplace` 值是否属于旧官方市场 endpointId（升级兼容别名）。 */
export function isLegacyOfficialPluginEndpointId(value: string | null | undefined): boolean {
  if (typeof value !== 'string') return false;
  return value.replace(/\/+$/, '') === PLUGIN_INDEX_LEGACY_BASE_URL;
}
/**
 * 已装插件行里的 `marketplace` 是否属于当前市场：当前 endpointId 本身（尾斜杠归一），
 * 或在官方端点（`official`）下的旧官方 endpointId 别名；自建端点不享受别名。
 * 注册表与 MarketplaceService 共用这一判据（更新 / 撤销 / 预览一致）。
 */
export function isMarketplaceEndpointMatch(
  stored: string | null | undefined,
  endpointId: string,
  official: boolean,
): boolean {
  if (typeof stored !== 'string') return false;
  const normalized = stored.replace(/\/+$/, '');
  if (normalized === endpointId.replace(/\/+$/, '')) return true;
  return official && isLegacyOfficialPluginEndpointId(normalized);
}
/** 索引体积上限；超过即拒绝（防内存 / 磁盘耗尽）。 */
export const PLUGIN_INDEX_MAX_BYTES = 8 * 1024 * 1024;
export const PLUGIN_INDEX_SIG_MAX_BYTES = 1024;
/** 条目数上限。 */
export const PLUGIN_INDEX_MAX_ENTRIES = 5000;
/** 撤销名单上限。 */
export const PLUGIN_INDEX_MAX_REVOKED = 1000;
/**
 * 单个插件包的体积上限：200MiB（209715200 字节，设计 72 §4.3 / 用户拍板）。
 * 与服务端 `pluginmarket.MaxPackageBytes` 一致；投稿直传预签名 PUT 也用它做上限。
 */
export const PLUGIN_PACKAGE_MAX_BYTES = 209_715_200;

/**
 * 生产公钥列表。**空 = 市场关闭**。这是编译进应用的
 * 信任锚：只能通过应用发版增删，绝不从设置 / 环境运行时读取。私钥只存在于发布侧
 * （CI 机密 / 本机 `.env` 的 `KEPCUP_PLUGIN_SIGNING_KEY`），与这里永不同处。
 */
export const PLUGIN_INDEX_PUBLIC_KEYS: readonly IndexPublicKey[] = [
  {
    keyId: 'kepcup-plugins-2026-1',
    publicKey: '743SNAR3ZSUjoNZETb/NV1WDup6fFPtMcLT5LXrjtDw=',
    validFrom: Date.UTC(2026, 9, 27),
    revoked: false,
  },
];

/** 同步节奏：每日 + 失败约 1 小时重试 + ±10% 抖动 + 3 天算过期。 */
export const PLUGIN_INDEX_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const PLUGIN_INDEX_RETRY_MS = 60 * 60 * 1000;
export const PLUGIN_INDEX_SYNC_JITTER_RATIO = 0.1;
export const PLUGIN_INDEX_INITIAL_DELAY_MS = { min: 20_000, max: 120_000 } as const;
export const PLUGIN_INDEX_STALE_AFTER_MS = 3 * 24 * 60 * 60 * 1000;

// --- index schema --------------------------------------------------------------------------

const pluginSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);

/**
 * 包下载地址：https 绝对 URL，或 Connect 下发的同源根相对路径（设计 72 §2.2 第 5 条，
 * 例如 `/api/v1/plugins/{id}/versions/{version}/package`）。相对路径由核心同步层按索引
 * 端点 origin 解析成绝对 URL，渲染层 / 下载层拿到的都是绝对地址。
 */
const packageDownloadUrl = (max: number) =>
  z
    .string()
    .max(max)
    .refine(
      (value) => {
        if (value.startsWith('/') && !value.startsWith('//')) return true;
        try {
          const parsed = new URL(value);
          return parsed.protocol === 'https:';
        } catch {
          return false;
        }
      },
      { message: 'must be an https URL or a root-relative path' },
    );

/** One marketplace entry; per-entry validation happens in core so a bad entry skips alone. */
export const pluginIndexEntrySchema = z.object({
  id: pluginIdSchema,
  version: pluginVersionSchema,
  tier: z.enum(['verified', 'community']),
  /** 整包 `.kepcup` 字节的 sha256（下载后强校验）。 */
  sha256: pluginSha256Schema,
  size: z.number().int().min(1).max(PLUGIN_PACKAGE_MAX_BYTES),
  /**
   * 包下载地址：官方索引指向 Connect 的
   * `/api/v1/plugins/{id}/versions/{version}/package`（绝对 URL 或同源相对路径），
   * 旧 / 自建端点仍可为内容寻址的 https URL（CI 写 `{download-base}/{sha256}.kepcup`）。
   */
  downloadUrl: packageDownloadUrl(500),
  /**
   * 加密插件包（外层 AES-256-GCM 分块容器，设计 72 §5）：下载前需先 unlock。
   * 旧索引 / 未加密条目缺省 false，按未加密处理（§2.2 第 3 条）。
   */
  encrypted: z.boolean().default(false),
  engines: z.object({ kepcup: z.string().min(1).max(100) }).optional(),
  platforms: z
    .array(z.enum(['darwin', 'win32', 'linux']))
    .min(1)
    .optional(),
  /** 签名时由贡献推导的类别（skill / connector / mcp / mail / im / capability-model，至多 6 类）。 */
  categories: z.array(pluginContributionKindSchema).max(6),
  /** 签名时由贡献推导的一句话能力概述（D105 P4）；老索引没有此字段，消费端按 categories 回退推导。 */
  capabilitySummary: z.string().max(200).optional(),
  /**
   * D125 P4：执行型包的 CI 静态扫描结果（`scripts/scan-plugin-runtime.mjs` 写入）。
   * `fail` 的包根本不会被签名（签名脚本拒绝出包），因此索引里只可能见到 pass / warn；
   * 非执行型包没有该字段。老客户端不识别、按缺省忽略。
   */
  runtimeScan: z
    .object({
      status: z.enum(['pass', 'warn']),
      errors: z.array(z.string().max(500)).max(50).default([]),
      warnings: z.array(z.string().max(500)).max(50).default([]),
    })
    .optional(),
  summary: z.object({
    name: z.string().min(1).max(100),
    description: z.string().max(500).default(''),
    author: z.string().max(100).nullable().default(null),
    /**
     * Package icon inlined by the signer (`data:image/svg+xml;base64,…` /
     * `data:image/png;base64,…`, ≤ `PLUGIN_MARKET_ICON_MAX_BYTES` raw). Old indexes and
     * packages without an icon carry null; the market card then shows the default icon.
     * Not range-checked here: a bad value must not drop the whole entry — core sanitizes
     * with `isPluginIconDataUri` before exposing it to the renderer.
     */
    icon: z.string().nullable().default(null),
  }),
  updatedAt: z.number().int().min(0),
});
export type PluginIndexEntry = z.infer<typeof pluginIndexEntrySchema>;

export const pluginIndexRevokedSchema = z.object({
  id: pluginIdSchema,
  version: pluginVersionSchema.optional(),
  action: z.enum(['warn', 'disable']).default('warn'),
  reason: z.string().max(200).default(''),
});
export type PluginIndexRevoked = z.infer<typeof pluginIndexRevokedSchema>;

/**
 * 索引信封。`entries` 在这里只校验为数组：逐条的 `pluginIndexEntrySchema` 校验由 core 做
 * （`MarketplaceSync.entries()`），坏条目单独跳过（新版市场里出现老客户端不认识的形状不应
 * 让整份索引失效）。`revoked` 有默认值，CI 脚本仍始终写它。
 */
export const pluginIndexSchema = z.object({
  version: z.literal(1),
  generatedAt: generatedAtSchema,
  /**
   * 设计 72 §2.2：Connect 直接下发索引（固定 `connect-direct`），客户端不再用它验签；
   * 兼容旧解析器仍可带，但改为可选并忽略（自定义签名端点仍按需读取）。
   */
  keyId: indexKeyIdSchema.optional(),
  entries: z.array(z.unknown()).max(PLUGIN_INDEX_MAX_ENTRIES),
  revoked: z.array(pluginIndexRevokedSchema).max(PLUGIN_INDEX_MAX_REVOKED).default([]),
});
export type PluginIndex = z.infer<typeof pluginIndexSchema>;

/**
 * Connect 服务端搜索响应（`GET /api/v1/plugins/search`）：`{ entries: [...] }`，条目形状与索引条目一致，
 * 逐条校验交给 core（`MarketplaceSync`，坏条目单独跳过），与索引 `entries` 同一口径。
 */
export const pluginIndexSearchResponseSchema = z.object({
  entries: z.array(z.unknown()).max(PLUGIN_MARKET_SEARCH_LIMIT_MAX),
});
export type PluginIndexSearchResponse = z.infer<typeof pluginIndexSearchResponseSchema>;
