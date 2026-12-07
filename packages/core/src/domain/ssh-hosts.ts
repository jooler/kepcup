import {
  AppError,
  newId,
  type PluginFieldValue,
  type SshAuthMethod,
  type SshHostKeySource,
  type SshHostKeySummary,
  type SshHostStatus,
  type SshHostSummary,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';

/**
 * SSH host inventory (D152, docs/design/65-ssh-ops.md §4.1 / §5.4 / §5.5).
 *
 * One host = one `ssh-host` plugin instance. NON-SENSITIVE connection fields live ONLY
 * in `ssh_hosts` — `plugin_instances.config_json` stays `{}` (the materializer declares
 * `persistsConfig: false`) — while private key / passphrase / password live ONLY in
 * `SecretsService` (instance secrets). Nothing here touches networking: Phase 1 only
 * stores, edits and soft-deletes inventory rows.
 *
 * Cleanup rules on host identity changes (design §6.3 rule 4):
 * - `host` / `port` change → delete that host's `ssh_known_hosts`, clear `verified_at`,
 *   revoke live grants, drop sessions;
 * - `username` / `auth_method` change → keep `ssh_known_hosts`, clear `verified_at`,
 *   revoke live grants, drop sessions;
 * - a submitted (non-empty) `private_key` / `passphrase` / `password` → drop sessions
 *   only (command grants are independent of credentials);
 * - label / tags / notes / default_shell change → plain update.
 *
 * Broker / known-hosts / grants services land in later phases; Phase 2 wires
 * `dropSessions` to `SshBroker.disconnectHost` and `statusOf` to the live session map.
 */

// --- rows -------------------------------------------------------------------------

export interface SshHostRow {
  id: string;
  instanceId: string | null;
  label: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  defaultShell: string | null;
  tags: string;
  notes: string;
  verifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface SshHostInsert {
  id: string;
  instanceId: string | null;
  label: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  defaultShell: string | null;
  tags: string;
  notes: string;
  /** Always null on create: trusting a host key only happens in the settings page. */
  verifiedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface SshHostUpdate {
  label: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  defaultShell: string | null;
  tags: string;
  notes: string;
  verifiedAt: number | null;
  updatedAt: number;
}

interface SshHostSqlRow {
  id: string;
  instance_id: string | null;
  label: string;
  host: string;
  port: number;
  username: string;
  auth_method: string;
  default_shell: string | null;
  tags: string;
  notes: string;
  verified_at: number | null;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
}

interface SshKnownHostSqlRow {
  key_type: string;
  fingerprint_sha256: string;
  source: string;
  created_at: number;
  updated_at: number;
}

/** Full `ssh_known_hosts` row (including the base64 key blob); core-internal only. */
export interface SshKnownHostKeyRow {
  hostId: string;
  hostPortKey: string;
  keyType: string;
  fingerprintSha256: string;
  /** base64 key blob; never leaves core (no RPC / log / event). */
  publicKey: string;
  source: SshHostKeySource;
  createdAt: number;
  updatedAt: number;
}

interface SshKnownHostFullSqlRow {
  host_id: string;
  host_port_key: string;
  key_type: string;
  fingerprint_sha256: string;
  public_key: string;
  source: string;
  created_at: number;
  updated_at: number;
}

const HOST_COLUMNS =
  'id, instance_id, label, host, port, username, auth_method, default_shell, tags, notes, verified_at, created_at, updated_at, deleted_at';

function hostFromRow(row: SshHostSqlRow): SshHostRow {
  return {
    id: row.id,
    instanceId: row.instance_id,
    label: row.label,
    host: row.host,
    port: row.port,
    username: row.username,
    authMethod: row.auth_method as SshAuthMethod,
    defaultShell: row.default_shell,
    tags: row.tags,
    notes: row.notes,
    verifiedAt: row.verified_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

// --- store ------------------------------------------------------------------------

/** Every query filters `deleted_at is null`: soft-deleted hosts are audit history only. */
export class SshHostsStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async listLive(): Promise<SshHostRow[]> {
    const rows = (await this.#db
      .prepare(
        `select ${HOST_COLUMNS} from ssh_hosts where deleted_at is null order by created_at asc, id asc`,
      )
      .all()) as SshHostSqlRow[];
    return rows.map(hostFromRow);
  }

  /**
   * Live host of one row id. Phase 1 does not call it; Phase 2/3 uses it for the
   * broker / pre-execution re-checks (`verified_at`, identity fields).
   */
  async getLive(id: string): Promise<SshHostRow | null> {
    const row = (await this.#db
      .prepare(`select ${HOST_COLUMNS} from ssh_hosts where id = ? and deleted_at is null`)
      .get(id)) as SshHostSqlRow | undefined;
    return row === undefined ? null : hostFromRow(row);
  }

  /** The live host of one plugin instance (1:1; null when the instance has none). */
  async getByInstance(instanceId: string): Promise<SshHostRow | null> {
    const row = (await this.#db
      .prepare(
        `select ${HOST_COLUMNS} from ssh_hosts
         where instance_id = ? and deleted_at is null order by created_at asc, id asc limit 1`,
      )
      .get(instanceId)) as SshHostSqlRow | undefined;
    return row === undefined ? null : hostFromRow(row);
  }

  async insert(row: SshHostInsert): Promise<void> {
    await this.#db
      .prepare(
        `insert into ssh_hosts
           (id, instance_id, label, host, port, username, auth_method, default_shell, tags, notes,
            verified_at, created_at, updated_at, deleted_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null)`,
      )
      .run(
        row.id,
        row.instanceId,
        row.label,
        row.host,
        row.port,
        row.username,
        row.authMethod,
        row.defaultShell,
        row.tags,
        row.notes,
        row.verifiedAt,
        row.createdAt,
        row.updatedAt,
      );
  }

  async update(id: string, patch: SshHostUpdate): Promise<void> {
    await this.#db
      .prepare(
        `update ssh_hosts
            set label = ?, host = ?, port = ?, username = ?, auth_method = ?, default_shell = ?,
                tags = ?, notes = ?, verified_at = ?, updated_at = ?
          where id = ? and deleted_at is null`,
      )
      .run(
        patch.label,
        patch.host,
        patch.port,
        patch.username,
        patch.authMethod,
        patch.defaultShell,
        patch.tags,
        patch.notes,
        patch.verifiedAt,
        patch.updatedAt,
        id,
      );
  }

  /** Soft delete + detach from the instance (the row stays for audit / history). */
  async softDelete(id: string, at: number): Promise<void> {
    await this.#db
      .prepare(
        `update ssh_hosts set deleted_at = ?, instance_id = null, updated_at = ?
          where id = ? and deleted_at is null`,
      )
      .run(at, at, id);
  }

  /**
   * Is this host bound to the bot (`ssh_host_bots`) **and** still live? The join on
   * `deleted_at is null` is part of the authorization gate: a soft-deleted host is
   * never "bound" even if a binding row somehow survived.
   */
  async isBound(hostId: string, botId: string): Promise<boolean> {
    const row = (await this.#db
      .prepare(
        `select 1 as bound from ssh_host_bots b
           join ssh_hosts h on h.id = b.host_id and h.deleted_at is null
          where b.host_id = ? and b.bot_id = ?
          limit 1`,
      )
      .get(hostId, botId)) as { bound: number } | undefined;
    return row !== undefined;
  }

  /**
   * Live host ids bound to the bot, oldest host first (`created_at`). Soft-deleted
   * hosts never appear (their binding row is cleanup history).
   */
  async listBindings(botId: string): Promise<string[]> {
    const rows = (await this.#db
      .prepare(
        `select b.host_id as host_id from ssh_host_bots b
           join ssh_hosts h on h.id = b.host_id and h.deleted_at is null
          where b.bot_id = ?
          order by h.created_at asc, h.id asc`,
      )
      .all(botId)) as Array<{ host_id: string }>;
    return rows.map((row) => row.host_id);
  }

  /** Live host rows bound to the bot, oldest first (`created_at`) — `ssh_hosts` / prompt source. */
  async listBoundLive(botId: string): Promise<SshHostRow[]> {
    const rows = (await this.#db
      .prepare(
        `select ${HOST_COLUMNS} from ssh_hosts
          where deleted_at is null
            and exists (
              select 1 from ssh_host_bots b
               where b.host_id = ssh_hosts.id and b.bot_id = ?
            )
          order by created_at asc, id asc`,
      )
      .all(botId)) as SshHostSqlRow[];
    return rows.map(hostFromRow);
  }

  /** Host keys of one host, WITHOUT `public_key` (display projection only). */
  async listKeys(hostId: string): Promise<SshHostKeySummary[]> {
    const rows = (await this.#db
      .prepare(
        `select key_type, fingerprint_sha256, source, created_at, updated_at
           from ssh_known_hosts where host_id = ? order by key_type asc`,
      )
      .all(hostId)) as SshKnownHostSqlRow[];
    return rows.map((row) => ({
      keyType: row.key_type,
      fingerprintSha256: row.fingerprint_sha256,
      source: row.source as SshHostKeySummary['source'],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * Trusted rows of ONE `(hostId, hostPortKey)` — the matching scope of design §4.4
   * ("连接某一跳时，只看该跳 host_id + 当前 host_port_key 的行"). Includes the key
   * blob because `SshKnownHostsService.verify` compares fingerprints inside core.
   */
  async keysForAddress(hostId: string, hostPortKey: string): Promise<SshKnownHostKeyRow[]> {
    const rows = (await this.#db
      .prepare(
        `select host_id, host_port_key, key_type, fingerprint_sha256, public_key, source,
                created_at, updated_at
           from ssh_known_hosts
          where host_id = ? and host_port_key = ?
          order by key_type asc`,
      )
      .all(hostId, hostPortKey)) as SshKnownHostFullSqlRow[];
    return rows.map((row) => ({
      hostId: row.host_id,
      hostPortKey: row.host_port_key,
      keyType: row.key_type,
      fingerprintSha256: row.fingerprint_sha256,
      publicKey: row.public_key,
      source: row.source as SshHostKeySource,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  /**
   * `user_pin`: upsert the presented `(host_id, host_port_key, key_type)` row while
   * keeping other key types of the same address (multi-algorithm pinning, §6.3 rule 3).
   * `created_at` stays the first-seen time.
   */
  async upsertKey(row: {
    hostId: string;
    hostPortKey: string;
    keyType: string;
    fingerprintSha256: string;
    publicKey: string;
    source: SshHostKeySource;
    now: number;
  }): Promise<void> {
    await this.#db
      .prepare(
        `insert into ssh_known_hosts
           (host_id, host_port_key, key_type, fingerprint_sha256, public_key, source,
            created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?, ?)
         on conflict(host_id, host_port_key, key_type) do update set
           fingerprint_sha256 = excluded.fingerprint_sha256,
           public_key = excluded.public_key,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(
        row.hostId,
        row.hostPortKey,
        row.keyType,
        row.fingerprintSha256,
        row.publicKey,
        row.source,
        row.now,
        row.now,
      );
  }

  /** Drops every pinned key type of one address (`user_replaced` / identity change). */
  async deleteKeysForAddress(hostId: string, hostPortKey: string): Promise<void> {
    await this.#db
      .prepare('delete from ssh_known_hosts where host_id = ? and host_port_key = ?')
      .run(hostId, hostPortKey);
  }

  /** Marks the live host verified (only the settings-page trust flow calls this). */
  async setVerifiedAt(hostId: string, at: number): Promise<void> {
    await this.#db
      .prepare(
        'update ssh_hosts set verified_at = ?, updated_at = ? where id = ? and deleted_at is null',
      )
      .run(at, at, hostId);
  }

  async deleteBindings(hostId: string): Promise<void> {
    await this.#db.prepare('delete from ssh_host_bots where host_id = ?').run(hostId);
  }

  /**
   * Whole-set replacement of one Bot's bindings (`ssh.botHosts.set`). Other Bots are
   * untouched; surviving bindings keep their original `created_at` (the row is
   * delete + insert inside one transaction, same shape as `mail_account_bots`).
   * Callers validate that every id is a live host BEFORE calling this.
   */
  async replaceBindings(botId: string, hostIds: readonly string[], now: number): Promise<void> {
    const next = [...new Set(hostIds)];
    await this.#db.transaction(async (tx) => {
      const existing = (await tx
        .prepare('select host_id, created_at from ssh_host_bots where bot_id = ?')
        .all(botId)) as Array<{ host_id: string; created_at: number }>;
      const createdAt = new Map(existing.map((row) => [row.host_id, row.created_at]));
      await tx.prepare('delete from ssh_host_bots where bot_id = ?').run(botId);
      const insert = tx.prepare(
        'insert into ssh_host_bots (host_id, bot_id, created_at) values (?, ?, ?)',
      );
      for (const hostId of next) {
        await insert.run(hostId, botId, createdAt.get(hostId) ?? now);
      }
    });
  }

  async deleteKeys(hostId: string): Promise<void> {
    await this.#db.prepare('delete from ssh_known_hosts where host_id = ?').run(hostId);
  }

  /** Revokes every live grant of one host; rows stay for audit (`revoked_at`). */
  async revokeGrants(hostId: string, at: number): Promise<void> {
    await this.#db
      .prepare('update ssh_host_grants set revoked_at = ? where host_id = ? and revoked_at is null')
      .run(at, hostId);
  }
}

// --- validation / normalization (pure; unit-tested) ---------------------------------

/** Normalized, validated connection fields (the domain half of the instance form). */
export interface SshHostInput {
  label: string;
  host: string;
  port: number;
  username: string;
  authMethod: SshAuthMethod;
  defaultShell: string | null;
  tags: string;
  notes: string;
}

/** Which secret field the auth method requires (design §5.3 conditional requirement). */
export function sshHostCredentialFieldOf(authMethod: SshAuthMethod): 'private_key' | 'password' {
  return authMethod === 'password' ? 'password' : 'private_key';
}

/** Is this round's submission carrying a non-empty value for that secret field? */
export function sshHostSecretSubmitted(
  values: Readonly<Record<string, PluginFieldValue>>,
  key: 'private_key' | 'passphrase' | 'password',
): boolean {
  const raw = values[key];
  return typeof raw === 'string' && raw.trim() !== '';
}

export interface SshHostSubmittedSecrets {
  privateKey: boolean;
  passphrase: boolean;
  password: boolean;
}

/** Reads one round's submitted secrets (used for the credential-change cleanup rule). */
export function sshHostSubmittedSecretsOf(
  values: Readonly<Record<string, PluginFieldValue>>,
  clearedSecrets: readonly string[] = [],
): SshHostSubmittedSecrets {
  // An explicit clear changes credentials exactly like a new value (the broker must drop
  // the sessions that were authenticated with the removed secret).
  const cleared = new Set(clearedSecrets);
  return {
    privateKey: sshHostSecretSubmitted(values, 'private_key') || cleared.has('private_key'),
    passphrase: sshHostSecretSubmitted(values, 'passphrase') || cleared.has('passphrase'),
    password: sshHostSecretSubmitted(values, 'password') || cleared.has('password'),
  };
}

/**
 * Conditional credential requirement (65 号文档 §5.3): `private_key` auth needs a
 * submitted private key OR a stored one; `password` auth needs a submitted password OR
 * a stored one. Keys in `clearedSecrets` count as NOT stored — deleting the credential
 * the current auth method needs is refused, so no un-authenticatable host is left behind.
 *
 * Switching auth methods never auto-deletes the old secret; removing it is the explicit
 * `clearSecrets` update option (D152 审查 P1).
 *
 * TODO(Phase 2): ssh2.utils.parseKey on the submitted private key → SSH_KEY_INVALID
 * (this phase only checks presence).
 */
export async function assertSshHostCredential(
  authMethod: SshAuthMethod,
  values: Readonly<Record<string, PluginFieldValue>>,
  readStoredSecret: (key: string) => Promise<string | null>,
  clearedSecrets: readonly string[] = [],
): Promise<void> {
  const field = sshHostCredentialFieldOf(authMethod);
  if (sshHostSecretSubmitted(values, field)) return;
  if (!clearedSecrets.includes(field)) {
    const stored = await readStoredSecret(field);
    if (stored !== null && stored.trim() !== '') return;
  }
  throw new AppError('INVALID_INPUT', field === 'private_key' ? '请填写私钥' : '请填写密码');
}

function rawString(
  values: Readonly<Record<string, PluginFieldValue>>,
  key: string,
  title: string,
): string | undefined {
  const raw = values[key];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new AppError('INVALID_INPUT', `${title} 只接受文本`);
  return raw;
}

function rawPort(values: Readonly<Record<string, PluginFieldValue>>): number | undefined {
  const raw = values.port;
  if (raw === undefined) return undefined;
  if (typeof raw === 'number') return raw;
  // An explicitly empty submission means "keep the current port" (the UI clears the
  // input rather than omitting it); the caller falls back to the stored row / 22.
  if (typeof raw === 'string') return raw.trim() === '' ? undefined : Number(raw);
  throw new AppError('INVALID_INPUT', '端口只接受数字');
}

/**
 * Validates + normalizes one submission. Missing keys fall back to `fallback` (the
 * current row on update) — never to `config_json`, which stays `{}` for ssh-host. A
 * present-but-invalid value is always an error (it never silently keeps the old one).
 */
export function normalizeSshHostInput(
  values: Readonly<Record<string, PluginFieldValue>>,
  fallback: SshHostInput | null,
): SshHostInput {
  const labelRaw = rawString(values, 'label', '主机名称');
  const label = (labelRaw ?? fallback?.label ?? '').trim();
  if (label.length === 0) throw new AppError('INVALID_INPUT', '请填写主机名称');
  if (label.length > 100) throw new AppError('INVALID_INPUT', '主机名称过长（最多 100 个字符）');

  const hostRaw = rawString(values, 'host', '主机地址');
  const hostValue = hostRaw ?? fallback?.host;
  if (hostValue === undefined || hostValue.trim() === '') {
    throw new AppError('INVALID_INPUT', '请填写主机地址');
  }
  let host = hostValue.trim();
  // IPv6 literal without brackets is the canonical storage form (the broker hands it to
  // net.connect as-is; `hostPortKey` re-brackets it for known_hosts). Strip a MATCHED
  // pair of brackets; a lone bracket is a typo and is refused.
  if (host.startsWith('[') || host.endsWith(']')) {
    if (!(host.startsWith('[') && host.endsWith(']'))) {
      throw new AppError('INVALID_INPUT', 'IPv6 地址的方括号必须成对出现');
    }
    host = host.slice(1, -1);
    if (host.length === 0) throw new AppError('INVALID_INPUT', '请填写主机地址');
  }
  if (host.length > 255) throw new AppError('INVALID_INPUT', '主机地址过长（最多 255 个字符）');
  if (/\s/.test(host)) {
    throw new AppError('INVALID_INPUT', '主机地址不能包含空白或换行');
  }

  const usernameRaw = rawString(values, 'username', '用户名');
  const usernameValue = usernameRaw ?? fallback?.username;
  if (usernameValue === undefined || usernameValue.trim() === '') {
    throw new AppError('INVALID_INPUT', '请填写用户名');
  }
  const username = usernameValue.trim();
  if (username.length > 64) throw new AppError('INVALID_INPUT', '用户名过长（最多 64 个字符）');
  if (username.includes('@')) {
    // 避免 `user@host` 旁路：主机地址与用户名分开存、分开校验。
    throw new AppError('INVALID_INPUT', '用户名不能包含 @');
  }

  const authRaw = rawString(values, 'auth_method', '认证方式');
  const authMethod = authRaw ?? fallback?.authMethod ?? 'private_key';
  if (authMethod !== 'private_key' && authMethod !== 'password') {
    throw new AppError('INVALID_INPUT', '认证方式只能是 private_key 或 password');
  }

  const port = rawPort(values) ?? fallback?.port ?? 22;
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new AppError('INVALID_INPUT', '端口必须是 1–65535 的整数');
  }

  const shellRaw = rawString(values, 'default_shell', '默认 shell');
  const shellValue = shellRaw !== undefined ? shellRaw.trim() : (fallback?.defaultShell ?? null);
  const defaultShell = shellValue === null || shellValue === '' ? null : shellValue;
  if (defaultShell !== null) {
    if (defaultShell.length > 256) {
      throw new AppError('INVALID_INPUT', '默认 shell 过长（最多 256 个字符）');
    }
    if (!defaultShell.startsWith('/')) {
      throw new AppError('INVALID_INPUT', '默认 shell 必须是绝对路径（以 / 开头）');
    }
  }

  const tagsRaw = rawString(values, 'tags', '标签');
  const tags = (tagsRaw ?? fallback?.tags ?? '').trim();
  if (tags.length > 200) throw new AppError('INVALID_INPUT', '标签过长（最多 200 个字符）');

  const notesRaw = rawString(values, 'notes', '备注');
  const notes = (notesRaw ?? fallback?.notes ?? '').trim();
  if (notes.length > 2000) throw new AppError('INVALID_INPUT', '备注过长（最多 2000 个字符）');

  return { label, host, port, username, authMethod, defaultShell, tags, notes };
}

/** What an update must tear down, derived purely from the before/after rows. */
export interface SshHostCleanup {
  deleteKnownHosts: boolean;
  clearVerified: boolean;
  revokeGrants: boolean;
  dropSessions: boolean;
}

export function sshHostCleanupForChange(
  prev: SshHostInput,
  next: SshHostInput,
  submittedSecrets: SshHostSubmittedSecrets,
): SshHostCleanup {
  const addressChanged = prev.host !== next.host || prev.port !== next.port;
  const authIdentityChanged =
    prev.username !== next.username || prev.authMethod !== next.authMethod;
  const credentialChanged =
    submittedSecrets.privateKey || submittedSecrets.passphrase || submittedSecrets.password;
  return {
    deleteKnownHosts: addressChanged,
    clearVerified: addressChanged || authIdentityChanged,
    revokeGrants: addressChanged || authIdentityChanged,
    dropSessions: addressChanged || authIdentityChanged || credentialChanged,
  };
}

// --- service -------------------------------------------------------------------------

export interface SshHostsServiceDeps {
  db: Database;
  clock: Clock;
  /**
   * Disconnects every session of one host (all Bots). Phase 2 wires
   * `SshBroker.disconnectHost`; awaited so an update never lands while the old
   * connection is still alive.
   */
  dropSessions: (hostId: string) => Promise<void>;
  /**
   * Drops the session of ONE `(botId, hostId)` (Phase 3C binding removal). Wired to
   * `SshBroker.disconnect` in start.ts; absent in unit tests / disabled hosts.
   */
  dropBotHostSession?: ((botId: string, hostId: string) => Promise<void>) | undefined;
  /** Audit sink for `ssh_bot_bindings_changed` (Phase 3C); absent = no audit. */
  audit?: { recordSystem(action: string, detail: Record<string, unknown>): unknown } | undefined;
  /**
   * Live status for `ssh.hosts.list` (`SshBroker.statusOf`). Defaults to
   * `disconnected` when no broker is assembled (Phase 1 / disabled hosts).
   */
  statusOf?: ((hostId: string) => SshHostStatus) | undefined;
}

export interface SshHostInstanceContext {
  instanceId: string;
  values: Readonly<Record<string, PluginFieldValue>>;
  /** Reads one of this instance's stored secrets (null = none). */
  readStoredSecret(key: string): Promise<string | null>;
  /** Sensitive field keys this round explicitly deletes (`clearSecrets`); absent = none. */
  clearedSecrets?: readonly string[];
}

export class SshHostsService {
  readonly #deps: SshHostsServiceDeps;
  readonly #store: SshHostsStore;
  /**
   * In-memory connection generation per host (not persisted): bumped on every change
   * that invalidates in-flight connects / live sessions (identity, credentials, delete).
   * The broker captures it before connecting and re-checks after the handshake, closing
   * the window where a session was established with a credential / address that was
   * changed while the connect was in flight.
   */
  readonly #revisions = new Map<string, number>();

  constructor(deps: SshHostsServiceDeps) {
    this.#deps = deps;
    this.#store = new SshHostsStore(deps.db);
  }

  /** Connection generation of one host; 0 when never invalidated in this process. */
  revisionOf(hostId: string): number {
    return this.#revisions.get(hostId) ?? 0;
  }

  /** Invalidates in-flight connects of this host (see `revisionOf`). */
  bumpRevision(hostId: string): void {
    this.#revisions.set(hostId, this.revisionOf(hostId) + 1);
  }

  /** Create the host behind a NEW `ssh-host` instance (no network, verified_at NULL). */
  async createFromInstance(ctx: SshHostInstanceContext): Promise<{ id: string; label: string }> {
    const input = normalizeSshHostInput(ctx.values, null);
    await assertSshHostCredential(
      input.authMethod,
      ctx.values,
      ctx.readStoredSecret,
      ctx.clearedSecrets ?? [],
    );
    const now = this.#deps.clock.now();
    const id = newId('ssh');
    await this.#store.insert({
      id,
      instanceId: ctx.instanceId,
      ...input,
      verifiedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    return { id, label: input.label };
  }

  /** Merge this round's submission over the live row and apply identity cleanup. */
  async updateFromInstance(ctx: SshHostInstanceContext): Promise<{ label: string }> {
    const current = await this.#store.getByInstance(ctx.instanceId);
    if (current === null) throw new AppError('NOT_FOUND', '该实例的 SSH 主机已不存在');
    const prev = inputOfRow(current);
    const next = normalizeSshHostInput(ctx.values, prev);
    const clearedSecrets = ctx.clearedSecrets ?? [];
    await assertSshHostCredential(
      next.authMethod,
      ctx.values,
      ctx.readStoredSecret,
      clearedSecrets,
    );
    const cleanup = sshHostCleanupForChange(
      prev,
      next,
      sshHostSubmittedSecretsOf(ctx.values, clearedSecrets),
    );
    const now = this.#deps.clock.now();
    // Cleanup BEFORE the row write: a failure part-way leaves the host in the
    // conservative state (untrusted / unauthorized) and a retry re-detects the change
    // only if the row still differs — so tear down first, then write.
    if (cleanup.deleteKnownHosts) await this.#store.deleteKeys(current.id);
    if (cleanup.revokeGrants) await this.#store.revokeGrants(current.id, now);
    if (cleanup.dropSessions) {
      this.bumpRevision(current.id);
      await this.#deps.dropSessions(current.id);
    }
    await this.#store.update(current.id, {
      ...next,
      verifiedAt: cleanup.clearVerified ? null : current.verifiedAt,
      updatedAt: now,
    });
    return { label: next.label };
  }

  /**
   * Tear down the host of a deleted instance (also the uninstall cascade): soft delete
   * + detach instance id, drop Bot bindings, revoke grants, delete known host keys and
   * disconnect sessions. Idempotent (a missing / already deleted host is a no-op).
   */
  async removeByInstance(instanceId: string): Promise<void> {
    const current = await this.#store.getByInstance(instanceId);
    if (current === null) return;
    const now = this.#deps.clock.now();
    await this.#store.deleteBindings(current.id);
    await this.#store.revokeGrants(current.id, now);
    await this.#store.deleteKeys(current.id);
    this.bumpRevision(current.id);
    await this.#deps.dropSessions(current.id);
    await this.#store.softDelete(current.id, now);
  }

  /**
   * D152 update-race closeout: called by the instance service AFTER this round's new
   * secrets were written and `clearSecrets` removed. `updateFromInstance` ran before
   * the secret write, so an in-flight connect could still authenticate with the OLD
   * credential; bump the generation and drop sessions again. No-op for missing hosts.
   */
  async invalidateForInstance(instanceId: string): Promise<void> {
    const current = await this.#store.getByInstance(instanceId);
    if (current === null) return;
    this.bumpRevision(current.id);
    await this.#deps.dropSessions(current.id);
  }

  /** One live host by row id (broker / known-hosts re-checks); null = soft-deleted. */
  async get(id: string): Promise<SshHostRow | null> {
    return await this.#store.getLive(id);
  }

  /** Live host inventory in `ssh.hosts.list` shape (oldest first, keys without public_key). */
  async listSummaries(): Promise<SshHostSummary[]> {
    return await this.#summariesOf(await this.#store.listLive());
  }

  /**
   * `ssh_host_bots` check used by the exec service / tools (bot+host authorization）。
   * Requires the host to be live as well (see {@link SshHostsStore.isBound}).
   */
  async isBound(botId: string, hostId: string): Promise<boolean> {
    return await this.#store.isBound(hostId, botId);
  }

  /** Live host ids bound to the bot (oldest host first). */
  async listBindings(botId: string): Promise<string[]> {
    return await this.#store.listBindings(botId);
  }

  /**
   * D152 §4.3 / §9.6: whole-set replacement of one Bot's host bindings
   * (`ssh.botHosts.set`). Duplicates are collapsed; every id must be a LIVE host
   * (`SSH_HOST_UNKNOWN` otherwise — a soft-deleted host can never be re-bound).
   *
   * Teardown order is deliberate: the removed `(botId, hostId)` sessions are dropped
   * BEFORE the binding rows change, so a failed teardown leaves the bindings untouched
   * and a retry repeats it. Writing first would make the removal un-retryable (the
   * second call no longer sees anything as "removed") while a stale session survived.
   *
   * The audit records only added / removed ids (never host credentials); the row is
   * written only when the set actually changed.
   */
  async setBindings(botId: string, hostIds: readonly string[]): Promise<string[]> {
    const wanted = [...new Set(hostIds)];
    for (const hostId of wanted) {
      if ((await this.#store.getLive(hostId)) === null) {
        throw new AppError('SSH_HOST_UNKNOWN', 'SSH 主机不存在或已删除');
      }
    }
    const current = await this.#store.listBindings(botId);
    const currentSet = new Set(current);
    const wantedSet = new Set(wanted);
    const added = wanted.filter((hostId) => !currentSet.has(hostId));
    const removed = current.filter((hostId) => !wantedSet.has(hostId));

    for (const hostId of removed) {
      await this.#deps.dropBotHostSession?.(botId, hostId);
    }
    if (added.length > 0 || removed.length > 0) {
      await this.#store.replaceBindings(botId, wanted, this.#deps.clock.now());
      await this.#deps.audit?.recordSystem('ssh_bot_bindings_changed', {
        botId,
        added,
        removed,
      });
    }
    return await this.#store.listBindings(botId);
  }

  /**
   * Live hosts bound to the bot in `ssh.hosts.list` shape, ordered by `created_at`.
   * This is the single source for the `ssh_hosts` tool, the `<ssh_hosts>` prompt
   * section and the run-start "has bindings" gate.
   */
  async listBoundHostSummaries(botId: string): Promise<SshHostSummary[]> {
    return await this.#summariesOf(await this.#store.listBoundLive(botId));
  }

  async #summariesOf(rows: readonly SshHostRow[]): Promise<SshHostSummary[]> {
    return await Promise.all(
      rows.map(async (row) => ({
        id: row.id,
        instanceId: row.instanceId,
        label: row.label,
        host: row.host,
        port: row.port,
        username: row.username,
        authMethod: row.authMethod,
        defaultShell: row.defaultShell,
        tags: row.tags,
        notes: row.notes,
        verifiedAt: row.verifiedAt,
        // Live session status from the broker (Phase 2); `disconnected` without one.
        status: this.#deps.statusOf?.(row.id) ?? ('disconnected' as const),
        keys: await this.#store.listKeys(row.id),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    );
  }
}

function inputOfRow(row: SshHostRow): SshHostInput {
  return {
    label: row.label,
    host: row.host,
    port: row.port,
    username: row.username,
    authMethod: row.authMethod,
    defaultShell: row.defaultShell,
    tags: row.tags,
    notes: row.notes,
  };
}
