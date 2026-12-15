import { z } from 'zod';
import { SSH_MAX_JUMP_DEPTH } from '../constants.js';

/**
 * SSH 运维展示 / RPC 契约（D152，docs/design/65-ssh-ops.md §5.2 / §6.3 / §7.4 / §9.2）。
 *
 * 与 `sshExecApprovalPayloadSchema`（`types.ts`）同一安全边界：**这里没有任何密钥材料**
 * ——主机凭据只在 `SecretsService`，host key 只回传 key type + SHA256 指纹（不回传
 * public key / 私钥），grant 只回传脱敏展示串。渲染层用它画主机列表 / 指纹确认 /
 * Bot 勾选 / 授权列表，Bot 与模型上下文拿不到这些快照。
 *
 * 命名与现有领域契约一致：RPC 输入 / 输出为 `ssh<Domain><Action>{Input,Output}Schema`，
 * 展示行（summary）用 `z.strictObject`（多一个字段就是契约漂移，直接拒绝）。
 */

// --- enums -------------------------------------------------------------------

/**
 * 主机连接状态（§7.4，对标 `mcp.server_status`）。`ssh.host_status` 事件只推变化，
 * `ssh.hosts.list` 的初始快照带同一枚举。
 *
 * - `unverified`：没有 pin 过 host key（首次信任只能在设置页发生）；
 * - `host_key_mismatch`：有 pin 但 presented key 不匹配（可能中间人 / 主机重装）；
 * - `forbidden`：Bot 未绑定主机 / 插件未生效 / 网络策略为 none 等授权性拒绝；
 * - `error`：其它失败（`detail` 带脱敏文案，稳定错误码见设计 §7.4）。
 */
export const SSH_HOST_STATUS_VALUES = [
  'disconnected',
  'connecting',
  'verifying_host_key',
  'authenticating',
  'ready',
  'unverified',
  'host_key_mismatch',
  'auth_failed',
  'forbidden',
  'error',
] as const;
export const sshHostStatusSchema = z.enum(SSH_HOST_STATUS_VALUES);
export type SshHostStatus = z.infer<typeof sshHostStatusSchema>;

/**
 * 稳定错误码（设计 §7.4 全量 19 个）：模型侧只看到码 + 安全文案；RPC / 工具返回、
 * 审批与审计共用同一枚举（不拼自由字符串，避免文案漂移与前端分支漏判）。
 */
export const SSH_ERROR_CODES = [
  'SSH_UNSUPPORTED_HOST',
  'SSH_HOST_UNKNOWN',
  'SSH_HOST_FORBIDDEN',
  'SSH_HOST_UNVERIFIED',
  'SSH_HOST_KEY_MISMATCH',
  'SSH_AUTH_FAILED',
  'SSH_CONNECT_FAILED',
  'SSH_NETWORK_DISABLED',
  'SSH_TIMEOUT',
  'SSH_OUTPUT_LIMIT',
  'SSH_COMMAND_TOO_LONG',
  'SSH_SECRET_IN_COMMAND',
  'SSH_FENCE',
  'SSH_APPROVAL_TIMEOUT',
  'SSH_GRANT_INVALID',
  'SSH_JUMP_INVALID',
  'SSH_JUMP_NOT_SUPPORTED',
  'SSH_HOST_IN_USE_AS_JUMP',
  'SSH_KEY_INVALID',
] as const;
export const sshErrorCodeSchema = z.enum(SSH_ERROR_CODES);
export type SshErrorCode = z.infer<typeof sshErrorCodeSchema>;

export const sshAuthMethodSchema = z.enum(['private_key', 'password']);
export type SshAuthMethod = z.infer<typeof sshAuthMethodSchema>;

export const sshHostKeySourceSchema = z.enum(['user_pin', 'user_replaced']);
export type SshHostKeySource = z.infer<typeof sshHostKeySourceSchema>;

/** 命令级持续授权的动作类别（P0 只产生 `exec`；P1 用后两者）。 */
export const sshGrantVerbSchema = z.enum(['exec', 'sftp_read', 'sftp_write']);
export type SshGrantVerb = z.infer<typeof sshGrantVerbSchema>;

// --- shared scalar guards ----------------------------------------------------

/** 主机 id（`ssh_` + ULID）；同仓库其它 RPC 输入一致只要求非空。 */
const sshHostIdSchema = z.string().min(1);
const sshBotIdSchema = z.string().min(1);
const sshPortSchema = z.number().int().min(1).max(65535);
/** SSH key type（`ssh-ed25519` / `ssh-rsa` / `ecdsa-sha2-nistp256` …）。 */
const sshKeyTypeSchema = z.string().min(1).max(100);
/**
 * SHA256 指纹（展示 / 比较用，形如 `SHA256:…`）。不钉 base64 细节：不同 ssh2 /
 * OpenSSH 版本的编码细节可能变化，比较语义在 core（known_hosts 服务）。
 */
const sshFingerprintSchema = z.string().min(1).max(200);

// --- host snapshots ----------------------------------------------------------

/**
 * `ssh_known_hosts` 一行的展示投影（§4.4）。**不含 publicKey**：UI 只展示 key type
 * 与 SHA256 指纹；公钥原文留在 core / DB，渲染层与模型都看不到。
 */
export const sshHostKeySummarySchema = z.strictObject({
  keyType: sshKeyTypeSchema,
  fingerprintSha256: sshFingerprintSchema,
  source: sshHostKeySourceSchema,
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SshHostKeySummary = z.infer<typeof sshHostKeySummarySchema>;

/**
 * 主机库存的展示行（`ssh.hosts.list` 元素）。`instanceId` 指向 `plugin_instances`
 * （插件卸载后 materializer 软删并置 NULL）；`status` 是此刻的会话状态快照
 * （未连接 = `disconnected`，与事件同一枚举）。
 */
export const sshHostSummarySchema = z.strictObject({
  id: sshHostIdSchema,
  instanceId: z.string().nullable(),
  label: z.string().max(100),
  host: z.string().min(1).max(255),
  port: sshPortSchema,
  username: z.string().min(1).max(64),
  authMethod: sshAuthMethodSchema,
  /** 空 = 远程用户默认 shell（`null` 也接受：DB 列可空）。 */
  defaultShell: z.string().max(256).nullable(),
  /** 逗号分隔，仅展示 / 筛选（设计 §4.1）。 */
  tags: z.string().max(200),
  notes: z.string().max(2000),
  /** 用户完成指纹确认后置位；主机身份字段变更会清空。 */
  verifiedAt: z.number().nullable(),
  status: sshHostStatusSchema,
  keys: z.array(sshHostKeySummarySchema),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SshHostSummary = z.infer<typeof sshHostSummarySchema>;

/**
 * 测试连接时探测到的 presented key（§6.3）：只有 key type + 指纹，**没有 key 内容**。
 * 用户在设置页看到指纹、显式确认后才由 core 重新探测并落库。
 */
export const sshHostProbeKeySchema = z.strictObject({
  keyType: sshKeyTypeSchema,
  fingerprintSha256: sshFingerprintSchema,
});
export type SshHostProbeKey = z.infer<typeof sshHostProbeKeySchema>;

/**
 * 失败发生在跳板链上的哪一跳（D152 审查修正）。最终主机的测试面板不能把
 * 跳板的 presented key 当作最终主机的密钥展示，也不能提供最终主机的信任 / 替换
 * 入口——用户必须回到该跳板主机自己的行上重新测试并确认。
 */
export const sshHostTestFailedHopSchema = z.strictObject({
  hostId: sshHostIdSchema,
  label: z.string().max(100),
});
export type SshHostTestFailedHop = z.infer<typeof sshHostTestFailedHopSchema>;

// --- host RPC ----------------------------------------------------------------

export const sshHostsListOutputSchema = z.strictObject({
  hosts: z.array(sshHostSummarySchema),
});
export type SshHostsListOutput = z.infer<typeof sshHostsListOutputSchema>;

export const sshHostTestInputSchema = z.strictObject({ hostId: sshHostIdSchema });
export type SshHostTestInput = z.infer<typeof sshHostTestInputSchema>;

/**
 * `ssh.hosts.test` 输出：探测 / 认证结果。`needsHostKey` = 呈现的 key 还没有被 pin
 * （UI 展示指纹并给「信任」入口）；`mismatch` 只在有 pin 且不匹配时出现（展示旧 / 新
 * 指纹）；`errorCode` 是设计 §7.4 的稳定错误码（探测阶段失败也有）。
 */
export const sshHostTestOutputSchema = z.strictObject({
  hostId: sshHostIdSchema,
  status: sshHostStatusSchema,
  presentedKeys: z.array(sshHostProbeKeySchema),
  needsHostKey: z.boolean(),
  mismatch: z
    .strictObject({
      expected: z.array(sshHostProbeKeySchema),
      presented: z.array(sshHostProbeKeySchema),
    })
    .optional(),
  /** 失败源是跳板链上的某一跳时出现；此时不得为最终主机提供信任 / 替换。 */
  failedHop: sshHostTestFailedHopSchema.optional(),
  errorCode: sshErrorCodeSchema.optional(),
});
export type SshHostTestOutput = z.infer<typeof sshHostTestOutputSchema>;

/**
 * 首次信任 / 替换主机密钥的输入（§6.3 / §9.5）。
 *
 * **安全决策：这里不接收 `publicKey`。** core 必须按 `hostId` 重新探测主机、核对
 * presented key 的 SHA256 指纹与入参一致后，自己把 key 内容落进 `ssh_known_hosts`。
 * 若接受渲染层提交的公钥，等价于让 UI 决定信任哪把 key（或伪造一把 key），信任根
 * 就从「core 探测到的真实 presented key」变成「客户端提交的字符串」——中间人场景
 * 下无意义，还开了篡改入口。`keyType` + `fingerprintSha256` 只用于确认「用户看到的
 * 就是探测到的这把」。
 */
export const sshHostTrustKeyInputSchema = z.strictObject({
  hostId: sshHostIdSchema,
  keyType: sshKeyTypeSchema,
  fingerprintSha256: sshFingerprintSchema,
});
export type SshHostTrustKeyInput = z.infer<typeof sshHostTrustKeyInputSchema>;

/** 显式替换不匹配的主机密钥（source = `user_replaced`）；同样不接收 publicKey。 */
export const sshHostReplaceKeyInputSchema = sshHostTrustKeyInputSchema;
export type SshHostReplaceKeyInput = z.infer<typeof sshHostReplaceKeyInputSchema>;

export const sshHostListKeysInputSchema = z.strictObject({ hostId: sshHostIdSchema });
export type SshHostListKeysInput = z.infer<typeof sshHostListKeysInputSchema>;

export const sshHostListKeysOutputSchema = z.strictObject({
  keys: z.array(sshHostKeySummarySchema),
});
export type SshHostListKeysOutput = z.infer<typeof sshHostListKeysOutputSchema>;

/**
 * 跳板链写入（§4.2 / §5.3，P1 使用）。`proxy_jump` 不是实例字段——创建时跳板主机
 * 可能还不存在，所以单独写 `ssh_host_jumps`。空数组合法（显式清空）；非空链由 core
 * 校验 live / 深度（上限 4，`SSH_MAX_JUMP_DEPTH`）/ DFS 环检测，非法返回
 * `SSH_JUMP_INVALID`。
 */
export const sshHostSetJumpsInputSchema = z.strictObject({
  hostId: sshHostIdSchema,
  jumpHostIds: z.array(sshHostIdSchema).max(SSH_MAX_JUMP_DEPTH),
});
export type SshHostSetJumpsInput = z.infer<typeof sshHostSetJumpsInputSchema>;

/**
 * 跳板链回读（§4.2 / §7.3，P1）。只返回跳板 host id（按 position 顺序，position 0
 * 是客户端先连的一跳）；label / `user@host:port` 由 `ssh.hosts.list` 的同一份库存
 * 投影解析。未知 / 已删除主机返回 `SSH_HOST_UNKNOWN`。
 */
export const sshHostListJumpsInputSchema = z.strictObject({ hostId: sshHostIdSchema });
export type SshHostListJumpsInput = z.infer<typeof sshHostListJumpsInputSchema>;

export const sshHostListJumpsOutputSchema = z.strictObject({
  hostIds: z.array(sshHostIdSchema),
});
export type SshHostListJumpsOutput = z.infer<typeof sshHostListJumpsOutputSchema>;

// --- ssh_config import (D152 Phase 5C, design §15 P1) -------------------------

/**
 * 输入文本上限 256 KiB。RPC 层在读取用户显式选择的路径后按字节再校验一次；
 * 超限直接拒绝，不做截断解析（半份配置比没有更危险）。
 */
export const SSH_CONFIG_MAX_BYTES = 256 * 1024;
/** 一次解析最多返回的候选数（防止超大 config 撑爆渲染层 / 选择列表）。 */
export const SSH_CONFIG_MAX_CANDIDATES = 100;

/**
 * `ssh_config` 中一个可导入的 `Host` 块（只读解析，**不导入任何密钥**）。
 *
 * - `alias`：`Host` 后的别名（同时作为 `label`）；
 * - `host` / `port` / `username`：填充添加表单；
 * - `identityFileHint`：`IdentityFile` 原始字符串（`~` 不展开、不读取文件），只用于
 *   在表单里提示用户「配置里原本指向哪个文件」；私钥仍要用户自己粘贴。
 *
 * 含 `ProxyCommand` / `ProxyJump` / `StrictHostKeyChecking` / `UserKnownHostsFile` /
 * `Include` / `LocalCommand` / `PermitLocalCommand` / `RemoteCommand` 的块不会被导入；
 * 通配 / 多别名 / `Match` 块也不会。
 */
export const sshConfigCandidateSchema = z.strictObject({
  alias: z.string().min(1).max(100),
  label: z.string().min(1).max(100),
  host: z.string().min(1).max(255),
  port: sshPortSchema,
  username: z.string().min(1).max(64),
  identityFileHint: z.string().min(1).max(1024).optional(),
});
export type SshConfigCandidate = z.infer<typeof sshConfigCandidateSchema>;

/** 只读解析一个用户显式选择的 `ssh_config` 文件（桌面本地路径）。 */
export const sshHostParseConfigInputSchema = z.strictObject({
  path: z.string().min(1).max(4096),
});
export type SshHostParseConfigInput = z.infer<typeof sshHostParseConfigInputSchema>;

export const sshHostParseConfigOutputSchema = z.strictObject({
  candidates: z.array(sshConfigCandidateSchema).max(SSH_CONFIG_MAX_CANDIDATES),
});
export type SshHostParseConfigOutput = z.infer<typeof sshHostParseConfigOutputSchema>;

// --- Bot ↔ host bindings (ssh_host_bots) -------------------------------------

export const sshBotHostsListInputSchema = z.strictObject({ botId: sshBotIdSchema });
export type SshBotHostsListInput = z.infer<typeof sshBotHostsListInputSchema>;

export const sshBotHostsListOutputSchema = z.strictObject({
  hostIds: z.array(sshHostIdSchema),
});
export type SshBotHostsListOutput = z.infer<typeof sshBotHostsListOutputSchema>;

/**
 * 整体替换该 Bot 绑定主机集（`ssh_host_bots`，对标 `mail_account_bots`）。绑定只看
 * 本表——项目叠加的插件启用不会自动绑定主机（设计决策 3）。
 */
export const sshBotHostsSetInputSchema = z.strictObject({
  botId: sshBotIdSchema,
  hostIds: z.array(sshHostIdSchema),
});
export type SshBotHostsSetInput = z.infer<typeof sshBotHostsSetInputSchema>;

// --- command-level standing grants (ssh_host_grants) -------------------------

/**
 * 一条命令级持续授权的展示行（§4.5 / §9.2）。**不含 action hash / 命令原文**：
 * `actionPreview` 是脱敏 + 截断后的展示串（≤512），不参与匹配。
 */
export const sshGrantSummarySchema = z.strictObject({
  id: z.string().min(1),
  botId: sshBotIdSchema,
  hostId: sshHostIdSchema,
  /** null = 对该 Bot 总是允许（`bot` 作用域的 grant）。 */
  conversationId: z.string().min(1).nullable(),
  verb: sshGrantVerbSchema,
  actionPreview: z.string().max(512),
  createdAt: z.number(),
  expiresAt: z.number(),
  lastUsedAt: z.number().nullable(),
  revokedAt: z.number().nullable(),
});
export type SshGrantSummary = z.infer<typeof sshGrantSummarySchema>;

/** 授权列表筛选：两者都可省略（省略 = 不过滤）。 */
export const sshGrantsListInputSchema = z.strictObject({
  botId: sshBotIdSchema.optional(),
  hostId: sshHostIdSchema.optional(),
});
export type SshGrantsListInput = z.infer<typeof sshGrantsListInputSchema>;

export const sshGrantsListOutputSchema = z.strictObject({
  grants: z.array(sshGrantSummarySchema),
});
export type SshGrantsListOutput = z.infer<typeof sshGrantsListOutputSchema>;

/** 撤销一条授权（写 `revoked_at`，行保留审计；同时断会话 / 取消待决审批）。 */
export const sshGrantRevokeInputSchema = z.strictObject({
  grantId: z.string().min(1),
});
export type SshGrantRevokeInput = z.infer<typeof sshGrantRevokeInputSchema>;
