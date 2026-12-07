import {
  AppError,
  newId,
  type PluginFieldValue,
  type SshAuthMethod,
  type SshHostKeySummary,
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
 * Broker / known-hosts / grants services land in later phases; Phase 1 wires
 * `dropSessions` to a no-op in `start.ts`.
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

  async deleteBindings(hostId: string): Promise<void> {
    await this.#db.prepare('delete from ssh_host_bots where host_id = ?').run(hostId);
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
  const host = hostValue.trim();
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
   * Disconnects every session of one host. Phase 1 wires a no-op (nothing to disconnect
   * yet); Phase 2 wires `SshBroker.disconnectHost` here and adds a spy test.
   */
  dropSessions: (hostId: string) => void;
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

  constructor(deps: SshHostsServiceDeps) {
    this.#deps = deps;
    this.#store = new SshHostsStore(deps.db);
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
    if (cleanup.dropSessions) this.#deps.dropSessions(current.id);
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
    this.#deps.dropSessions(current.id);
    await this.#store.softDelete(current.id, now);
  }

  /** Live host inventory in `ssh.hosts.list` shape (oldest first, keys without public_key). */
  async listSummaries(): Promise<SshHostSummary[]> {
    const rows = await this.#store.listLive();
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
        // Phase 1 has no broker: every host is disconnected by definition.
        status: 'disconnected' as const,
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
