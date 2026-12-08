import {
  SSH_MAX_JUMP_DEPTH,
  sanitizeDisplayText,
  type SshConfigCandidate,
  type SshHostSummary,
} from '@kepcup/shared';

/**
 * 扩展中心 →「SSH 主机」表单的纯逻辑（D152 Phase 1B，65 号文档 §5.3）。
 *
 * 主机实例的非密字段由 core 的 `ssh-host` kind 内置（`sshHostInstanceFields()`），
 * 表单本身用通用 `PluginFieldForm` 渲染；这里只放不依赖 Svelte / DOM 的部分：
 * 初始值、条件必填、显式清除（`clearSecrets`）的交互与展示 key，便于 node 单测。
 *
 * **安全前提**：这里只处理表单值，不读取、不缓存密钥明文。敏感字段在编辑时永远
 * 从空值开始（`SshHostSummary` 根本不含凭据），`storedSensitiveKeys` 只用于
 * 「已设置」占位与「清除」判定。
 */

// --- initial values ----------------------------------------------------------

/**
 * 表单初值：新增 = 端口 22 + 私钥认证；编辑 = 现场字段，敏感值一律不预填
 * （`SshHostSummary` 不含凭据；留空 = 保留已存 secret，core 的 update 语义）。
 */
export function initialSshHostValues(host: SshHostSummary | null): Record<string, unknown> {
  if (host === null) {
    return { port: 22, auth_method: 'private_key' };
  }
  return {
    label: host.label,
    host: host.host,
    port: host.port,
    username: host.username,
    auth_method: host.authMethod,
    default_shell: host.defaultShell ?? '',
    tags: host.tags,
    notes: host.notes,
  };
}

// --- validation --------------------------------------------------------------

/** 与 `ssh.form.error.*` 一一对应（i18n key 由调用方过 `t()`）。 */
export type SshHostFormErrorKey =
  | 'ssh.form.error.labelRequired'
  | 'ssh.form.error.hostRequired'
  | 'ssh.form.error.hostWhitespace'
  | 'ssh.form.error.usernameRequired'
  | 'ssh.form.error.usernameAt'
  | 'ssh.form.error.portInvalid'
  | 'ssh.form.error.shellAbsolute'
  | 'ssh.form.error.privateKeyRequired'
  | 'ssh.form.error.passwordRequired'
  | 'ssh.form.error.clearConflict';

function textOf(values: Readonly<Record<string, unknown>>, key: string): string {
  const raw = values[key];
  return typeof raw === 'string' ? raw : '';
}

/** 「这一轮真的提交了这个值」：空串 / 纯空白 / 空数组都算未提交。 */
function hasSubmittedValue(raw: unknown): boolean {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'string') return raw.trim() !== '';
  if (Array.isArray(raw)) return raw.length > 0;
  return true;
}

/**
 * 客户端预校验（core 的 materializer 仍做同一套权威校验，这里只为即时反馈）。
 * 返回 i18n key 或 null。规则见设计 §5.3：
 *
 * - `label` 非空；`host` 非空且不含空白 / 换行；`username` 非空且不含 `@`；
 * - `port` 为空 = 用默认 22，否则必须是 1–65535 的整数；
 * - `default_shell` 为空或以 `/` 开头；
 * - `auth_method='private_key'` 需要新私钥或「已设置且未被清除」；`password` 同理；
 * - 同一敏感 key 既有非空新值又在 `clearSecrets` 里 = 意图冲突。
 */
export function validateSshHostForm(
  values: Readonly<Record<string, unknown>>,
  storedSensitiveKeys: readonly string[],
  clearSecrets: readonly string[],
): SshHostFormErrorKey | null {
  const label = textOf(values, 'label').trim();
  if (label === '') return 'ssh.form.error.labelRequired';

  const host = textOf(values, 'host').trim();
  if (host === '') return 'ssh.form.error.hostRequired';
  if (/\s/.test(host)) return 'ssh.form.error.hostWhitespace';

  const username = textOf(values, 'username').trim();
  if (username === '') return 'ssh.form.error.usernameRequired';
  if (username.includes('@')) return 'ssh.form.error.usernameAt';

  const portRaw = values.port;
  const portEmpty =
    portRaw === undefined ||
    portRaw === null ||
    (typeof portRaw === 'string' && portRaw.trim() === '');
  if (!portEmpty) {
    const port =
      typeof portRaw === 'number'
        ? portRaw
        : typeof portRaw === 'string'
          ? Number(portRaw.trim())
          : Number.NaN;
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      return 'ssh.form.error.portInvalid';
    }
  }

  const shell = textOf(values, 'default_shell').trim();
  if (shell !== '' && !shell.startsWith('/')) return 'ssh.form.error.shellAbsolute';

  const authMethod = textOf(values, 'auth_method') === 'password' ? 'password' : 'private_key';
  const stored = new Set(storedSensitiveKeys);
  const cleared = new Set(clearSecrets);
  const credentialReady = (key: string): boolean =>
    hasSubmittedValue(values[key]) || (stored.has(key) && !cleared.has(key));

  if (authMethod === 'private_key' && !credentialReady('private_key')) {
    return 'ssh.form.error.privateKeyRequired';
  }
  if (authMethod === 'password' && !credentialReady('password')) {
    return 'ssh.form.error.passwordRequired';
  }

  for (const key of clearSecrets) {
    if (hasSubmittedValue(values[key])) return 'ssh.form.error.clearConflict';
  }
  return null;
}

// --- explicit secret clearing ------------------------------------------------

/**
 * 加入 / 移出 `clearSecrets`（去重、幂等）。`clear=true` 表示「删除这个已存凭据」。
 * 返回新数组，便于直接赋给 `$state`。
 */
export function toggleClearSensitiveKey(
  clearSecrets: readonly string[],
  key: string,
  clear: boolean,
): string[] {
  const next = new Set(clearSecrets);
  if (clear) next.add(key);
  else next.delete(key);
  return [...next];
}

/**
 * 提交前去掉空的敏感值：空串在 core 里本就等于「未提交」，显式剔除可避免把
 * 空字符串写进请求体（也避免和 `clearSecrets` 语义混在一起）。
 */
export function stripEmptySensitiveValues(
  values: Readonly<Record<string, unknown>>,
  sensitiveKeys: readonly string[],
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...values };
  for (const key of sensitiveKeys) {
    if (!hasSubmittedValue(result[key])) delete result[key];
  }
  return result;
}

// --- RPC payloads ------------------------------------------------------------

/** `plugins.instances.create` 的 SSH 主机载荷：只有 create 必需的三个字段。 */
export interface SshHostCreatePayload {
  pluginId: string;
  kind: 'ssh-host';
  values: Record<string, unknown>;
}

/**
 * 新增主机的提交载荷。**永不含 `clearSecrets`**：新建没有已存凭据可清；空敏感值
 * 一律剔除（留空 = 不提交）。
 */
export function sshHostCreatePayload(
  pluginId: string,
  values: Readonly<Record<string, unknown>>,
  sensitiveKeys: readonly string[],
): SshHostCreatePayload {
  return {
    pluginId,
    kind: 'ssh-host',
    values: stripEmptySensitiveValues(values, sensitiveKeys),
  };
}

/** `plugins.instances.update` 的 SSH 主机载荷：`clearSecrets` 只在显式非空时出现。 */
export interface SshHostUpdatePayload {
  id: string;
  values: Record<string, unknown>;
  clearSecrets?: string[];
}

/**
 * 编辑主机的提交载荷。清除键只保留「当前字段里敏感」的那些（core 也会拒绝非敏感
 * 键），去重后仅在非空时带上 `clearSecrets`——避免把空数组当成「清除全部」的歧义。
 */
export function sshHostUpdatePayload(
  id: string,
  values: Readonly<Record<string, unknown>>,
  sensitiveKeys: readonly string[],
  clearSecrets: readonly string[],
): SshHostUpdatePayload {
  const cleared = [...new Set(clearSecrets.filter((key) => sensitiveKeys.includes(key)))];
  const payload: SshHostUpdatePayload = {
    id,
    values: stripEmptySensitiveValues(values, sensitiveKeys),
  };
  if (cleared.length > 0) payload.clearSecrets = cleared;
  return payload;
}

// --- ssh_config import (D152 Phase 5C) ---------------------------------------

/**
 * Prefill the add-host form from one parsed `ssh_config` candidate.
 *
 * Only non-secret connection fields are taken over; authentication switches to
 * `private_key` (the candidate carries no credential), and any private key already
 * typed by the user is kept. A previously typed `password` is removed: it belongs to
 * the old authentication method and must not be submitted and written to the secret
 * store as an unused credential. `passphrase` stays (it pairs with the private key).
 * `identityFileHint` is **not** put in `values` — it is a display-only hint
 * (`sshConfigIdentityHint`); the file is never read or imported.
 */
export function applySshConfigCandidate(
  values: Readonly<Record<string, unknown>>,
  candidate: SshConfigCandidate,
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...values,
    label: candidate.label,
    host: candidate.host,
    port: candidate.port,
    username: candidate.username,
    auth_method: 'private_key',
  };
  delete next.password;
  return next;
}

/**
 * `IdentityFile` hint for the form notice; null when the block had none. Sanitized
 * for display (bidi / zero-width / control characters removed) even though the core
 * parser already drops unsafe hints.
 */
export function sshConfigIdentityHint(candidate: SshConfigCandidate): string | null {
  if (candidate.identityFileHint === undefined) return null;
  const hint = sanitizeDisplayText(candidate.identityFileHint, 1024);
  return hint.length > 0 ? hint : null;
}

/** Display-only projection of one import candidate (everything sanitized). */
export interface SshConfigCandidateDisplay {
  label: string;
  endpoint: string;
  identityFileHint: string | null;
}

/**
 * Renders a candidate for the import list / confirmation text. Alias, host and
 * username come from a local file and are treated as untrusted display text: control
 * and bidi formatting characters are stripped before they reach the DOM.
 */
export function sshConfigCandidateDisplay(
  candidate: SshConfigCandidate,
): SshConfigCandidateDisplay {
  const label = sanitizeDisplayText(candidate.label, 100);
  const username = sanitizeDisplayText(candidate.username, 64);
  const host = sanitizeDisplayText(candidate.host, 255);
  return {
    label,
    endpoint: `${username.length > 0 ? username : '?'}@${host.length > 0 ? host : '?'}:${candidate.port}`,
    identityFileHint: sshConfigIdentityHint(candidate),
  };
}

// --- list / display helpers --------------------------------------------------

/** 只保留属于这些实例的主机行（`host.instanceId` 与 `plugin_instances.id` 1:1）。 */
export function sshHostsForPlugin(
  hosts: readonly SshHostSummary[],
  instanceIds: readonly string[],
): SshHostSummary[] {
  const ids = new Set(instanceIds);
  return hosts.filter((host) => host.instanceId !== null && ids.has(host.instanceId));
}

export type SshHostAuthLabelKey = 'ssh.auth.privateKey' | 'ssh.auth.password';

/** 认证方式展示 key（`private_key` / `password`；未知值按私钥显示，不与 core 分歧）。 */
export function sshHostAuthLabelKey(authMethod: string | null | undefined): SshHostAuthLabelKey {
  return authMethod === 'password' ? 'ssh.auth.password' : 'ssh.auth.privateKey';
}

export type SshHostVerificationLabelKey = 'ssh.status.unverified' | 'ssh.status.verified';

/** `verified_at` 只表达「用户确认过 host key」；Phase 1 不展示指纹 / 公钥。 */
export function sshHostVerificationLabelKey(
  verifiedAt: number | null | undefined,
): SshHostVerificationLabelKey {
  return verifiedAt === null || verifiedAt === undefined
    ? 'ssh.status.unverified'
    : 'ssh.status.verified';
}

/** 列表副标题：`username@host:port`（主机字段本身不含 `user@`）。 */
export function sshHostEndpoint(host: Pick<SshHostSummary, 'username' | 'host' | 'port'>): string {
  return `${host.username}@${host.host}:${host.port}`;
}

// --- jump chain (ProxyJump, D152 Phase 5A) -----------------------------------

/** 与 `ssh.form.error.jump*` / `ssh.jumps.*` 一一对应（调用方过 `t()`）。 */
export type SshJumpFormErrorKey =
  | 'ssh.form.error.jumpDepth'
  | 'ssh.form.error.jumpSelf'
  | 'ssh.form.error.jumpUnknown'
  | 'ssh.form.error.jumpUnverified';

/** 编辑页跳板多选的一行：只含展示事实与可选择性。 */
export interface SshJumpCandidate {
  hostId: string;
  label: string;
  endpoint: string;
  /** 主机密钥已由用户确认（`verified_at` 非空）。 */
  verified: boolean;
  selected: boolean;
  /** 未选中且未验证的主机不能新选为跳板（已选中的可以取消）。 */
  disabled: boolean;
}

/**
 * 跳板候选：排除当前主机自己；其它主机全部列出。只禁用「未选中且未验证」的
 * 候选——已选中的未验证项必须仍可取消（主机 re-key 后 `verified_at` 被清空，
 * 用户要能先解开旧链）。
 */
export function sshJumpCandidates(
  hosts: readonly SshHostSummary[],
  currentHostId: string,
  selectedIds: readonly string[],
): SshJumpCandidate[] {
  const selected = new Set(selectedIds);
  return hosts
    .filter((host) => host.id !== currentHostId)
    .map((host) => ({
      hostId: host.id,
      label: host.label,
      endpoint: sshHostEndpoint(host),
      verified: host.verifiedAt !== null,
      selected: selected.has(host.id),
      disabled: host.verifiedAt === null && !selected.has(host.id),
    }));
}

/** 勾选 / 取消一个跳板；返回新数组（保持首次勾选顺序，去重）。 */
export function toggleSshJumpHost(
  selectedIds: readonly string[],
  hostId: string,
  selected: boolean,
): string[] {
  const next = selectedIds.filter((id) => id !== hostId);
  if (selected) next.push(hostId);
  return next;
}

/**
 * 客户端预校验（core 的 `setJumps` 仍做权威校验：live / 深度 / DFS 环检测）。
 * 返回 i18n key 或 null。
 */
export function validateSshJumpSelection(
  selectedIds: readonly string[],
  hosts: readonly SshHostSummary[],
  currentHostId: string,
): SshJumpFormErrorKey | null {
  const unique = new Set(selectedIds);
  if (unique.size > SSH_MAX_JUMP_DEPTH) return 'ssh.form.error.jumpDepth';
  if (unique.has(currentHostId)) return 'ssh.form.error.jumpSelf';
  const byId = new Map(hosts.map((host) => [host.id, host]));
  for (const hostId of unique) {
    const host = byId.get(hostId);
    if (host === undefined) return 'ssh.form.error.jumpUnknown';
    if (host.verifiedAt === null) return 'ssh.form.error.jumpUnverified';
  }
  return null;
}

/**
 * 列表行里的链展示：`label (user@host:port) → …`。未知 id（刚被删除）回退 id，
 * 不隐藏坏链的存在。空链返回空串（调用方不渲染）。
 */
export function sshJumpChainText(
  jumpHostIds: readonly string[],
  hosts: readonly SshHostSummary[],
): string {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  return jumpHostIds
    .map((hostId) => {
      const host = byId.get(hostId);
      return host === undefined ? hostId : `${host.label} (${sshHostEndpoint(host)})`;
    })
    .join(' → ');
}

/**
 * 主机列表行需要展示的投影——**只有展示事实**：label / endpoint / 认证方式与验证
 * 状态的 i18n key。`SshHostSummary.keys`（key type + 指纹）与任何凭据字段都不进
 * 这个对象；组件只拿它渲染，从源头上避免把公钥 / known_hosts 内容带进列表。
 */
export interface SshHostListFacts {
  label: string;
  endpoint: string;
  authLabelKey: SshHostAuthLabelKey;
  verifiedLabelKey: SshHostVerificationLabelKey;
}

export function sshHostListFacts(host: SshHostSummary): SshHostListFacts {
  return {
    label: host.label,
    endpoint: sshHostEndpoint(host),
    authLabelKey: sshHostAuthLabelKey(host.authMethod),
    verifiedLabelKey: sshHostVerificationLabelKey(host.verifiedAt),
  };
}

/**
 * 表单字段标题 / 说明的 i18n key（core 内置字段的 title 是核心派生中文，表单按
 * key 映射成当前语言；未知字段回退 core 自带文案）。
 */
const SSH_FORM_FIELD_TEXT_KEYS = {
  label: { title: 'ssh.form.label.title', description: 'ssh.form.label.description' },
  host: { title: 'ssh.form.host.title', description: 'ssh.form.host.description' },
  port: { title: 'ssh.form.port.title', description: 'ssh.form.port.description' },
  username: { title: 'ssh.form.username.title', description: 'ssh.form.username.description' },
  auth_method: {
    title: 'ssh.form.authMethod.title',
    description: 'ssh.form.authMethod.description',
  },
  private_key: {
    title: 'ssh.form.privateKey.title',
    description: 'ssh.form.privateKey.description',
  },
  passphrase: {
    title: 'ssh.form.passphrase.title',
    description: 'ssh.form.passphrase.description',
  },
  password: { title: 'ssh.form.password.title', description: 'ssh.form.password.description' },
  default_shell: {
    title: 'ssh.form.defaultShell.title',
    description: 'ssh.form.defaultShell.description',
  },
  tags: { title: 'ssh.form.tags.title', description: 'ssh.form.tags.description' },
  notes: { title: 'ssh.form.notes.title', description: 'ssh.form.notes.description' },
} as const;

export type SshHostFormFieldTextKeys =
  (typeof SSH_FORM_FIELD_TEXT_KEYS)[keyof typeof SSH_FORM_FIELD_TEXT_KEYS];

/** 字段 key → 本地化文案 key；不是内置 SSH 字段时返回 null（调用方保留原值）。 */
export function sshHostFormFieldTextKeys(key: string): SshHostFormFieldTextKeys | null {
  if (!Object.prototype.hasOwnProperty.call(SSH_FORM_FIELD_TEXT_KEYS, key)) return null;
  return SSH_FORM_FIELD_TEXT_KEYS[key as keyof typeof SSH_FORM_FIELD_TEXT_KEYS];
}
