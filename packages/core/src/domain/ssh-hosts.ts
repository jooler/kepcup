import ssh2 from 'ssh2';
import {
  AppError,
  newId,
  SSH_MAX_JUMP_DEPTH,
  type PluginFieldValue,
  type SshAuthMethod,
  type SshHostKeySource,
  type SshHostKeySummary,
  type SshHostStatus,
  type SshHostSummary,
} from '@kepcup/shared';
import type { Database } from '../data/types.js';
import type { Clock } from '../infra/clock.js';
import type { PermissionRevokedEvent, SshRevocationReason } from '../permissions/revocations.js';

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

  /** Bots currently bound to one host (oldest bot id is not meaningful; sorted for stability). */
  async listBoundBotIds(hostId: string): Promise<string[]> {
    const rows = (await this.#db
      .prepare('select bot_id from ssh_host_bots where host_id = ? order by bot_id asc')
      .all(hostId)) as Array<{ bot_id: string }>;
    return rows.map((row) => row.bot_id);
  }

  /** Idempotent single binding add (`ssh.botHosts.set` / handover); false = already bound. */
  async addBinding(botId: string, hostId: string, at: number): Promise<boolean> {
    const result = await this.#db
      .prepare(
        `insert into ssh_host_bots (host_id, bot_id, created_at) values (?, ?, ?)
         on conflict(host_id, bot_id) do nothing`,
      )
      .run(hostId, botId, at);
    return result.changes > 0;
  }

  /** Idempotent single binding removal (`ssh.botHosts.set` / handover / bot deletion). */
  async removeBinding(botId: string, hostId: string): Promise<boolean> {
    const result = await this.#db
      .prepare('delete from ssh_host_bots where host_id = ? and bot_id = ?')
      .run(hostId, botId);
    return result.changes > 0;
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

  /** Revokes every live grant of one Bot (bot deletion); rows stay for audit. */
  async revokeGrantsForBot(botId: string, at: number): Promise<void> {
    await this.#db
      .prepare('update ssh_host_grants set revoked_at = ? where bot_id = ? and revoked_at is null')
      .run(at, botId);
  }

  /**
   * D152 (P1 jump table): is this host referenced as a jump host by another
   * LIVE host? Deleting it then returns `SSH_HOST_IN_USE_AS_JUMP` (the soft
   * delete never fires the FK's `restrict`). Soft-deleted referrers do not
   * block: their jump rows are cleanup history.
   */
  async isJumpHost(hostId: string): Promise<boolean> {
    const row = (await this.#db
      .prepare(
        `select 1 as referenced from ssh_host_jumps j
           join ssh_hosts h on h.id = j.host_id and h.deleted_at is null
          where j.jump_host_id = ?
          limit 1`,
      )
      .get(hostId)) as { referenced: number } | undefined;
    return row !== undefined;
  }

  /** Drops this host's own jump-chain rows before it is soft-deleted. */
  async deleteJumpsOfHost(hostId: string): Promise<void> {
    await this.#db.prepare('delete from ssh_host_jumps where host_id = ?').run(hostId);
  }

  /**
   * D152 §4.2 (P1): jump host ids of one final host, in `position` order
   * (connection order: position 0 is the first hop the client connects to).
   */
  async listJumps(hostId: string): Promise<string[]> {
    const rows = (await this.#db
      .prepare('select jump_host_id from ssh_host_jumps where host_id = ? order by position asc')
      .all(hostId)) as Array<{ jump_host_id: string }>;
    return rows.map((row) => row.jump_host_id);
  }

  /**
   * Whole-set replacement of one host's jump chain (`ssh.hosts.setJumps`).
   * Delete + insert in one transaction: positions are dense `0..n-1`, so a
   * positional change is a full rewrite (the table has no `created_at`).
   * Callers validate ids / depth / cycles BEFORE calling this.
   */
  async replaceJumps(hostId: string, jumpHostIds: readonly string[]): Promise<void> {
    const next = [...new Set(jumpHostIds)];
    await this.#db.transaction(async (tx) => {
      await tx.prepare('delete from ssh_host_jumps where host_id = ?').run(hostId);
      const insert = tx.prepare(
        'insert into ssh_host_jumps (host_id, jump_host_id, position) values (?, ?, ?)',
      );
      for (const [position, jumpHostId] of next.entries()) {
        await insert.run(hostId, jumpHostId, position);
      }
    });
  }

  /**
   * D152 5A 复审 P1: remove every jump edge touching one plugin's hosts — either
   * as the final host (`host_id`) or as a referenced jump (`jump_host_id`).
   *
   * The plugin uninstall / disable hook runs this BEFORE the instance teardown:
   * a host that is a jump target for another live host would otherwise make
   * `removeByInstance` fail with `SSH_HOST_IN_USE_AS_JUMP` and leave live hosts
   * (and secrets / bindings) behind after the plugin row is gone.
   */
  async deleteJumpsForPlugin(pluginId: string): Promise<number> {
    const result = await this.#db
      .prepare(
        `delete from ssh_host_jumps
          where host_id in (
                  select h.id from ssh_hosts h
                    join plugin_instances pi on pi.id = h.instance_id
                   where h.deleted_at is null and pi.plugin_id = ?
                )
             or jump_host_id in (
                  select h.id from ssh_hosts h
                    join plugin_instances pi on pi.id = h.instance_id
                   where h.deleted_at is null and pi.plugin_id = ?
                )`,
      )
      .run(pluginId, pluginId);
    return result.changes;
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

/**
 * D152 Phase 2 / 审查修正：私钥格式与口令由 `ssh2.utils.parseKey` 在保存前校验，
 * 失败返回 `SSH_KEY_INVALID`（不建主机、不动已存 secret、错误里不携带密钥内容）。
 * 支持 OpenSSH 新格式、PEM PKCS#1 / PKCS#8；不支持 PuTTY PPK（解析失败）。
 */
export function assertSshHostPrivateKeyUsable(
  privateKey: string,
  passphrase: string | null = null,
): void {
  let parsed: ReturnType<typeof ssh2.utils.parseKey>;
  try {
    parsed =
      passphrase !== null && passphrase.length > 0
        ? ssh2.utils.parseKey(privateKey, passphrase)
        : ssh2.utils.parseKey(privateKey);
  } catch {
    throw new AppError('SSH_KEY_INVALID', '私钥格式无法解析，请检查私钥与口令');
  }
  if (parsed instanceof Error || Array.isArray(parsed)) {
    throw new AppError('SSH_KEY_INVALID', '私钥格式无法解析，请检查私钥与口令');
  }
}

/**
 * Validate only when this round touches private-key material (new key, new passphrase,
 * or clearing a passphrase). A label / host edit never decrypts or re-validates an
 * untouched stored key.
 */
export async function validateSshHostPrivateKeySubmission(
  authMethod: SshAuthMethod,
  values: Readonly<Record<string, PluginFieldValue>>,
  readStoredSecret: (key: string) => Promise<string | null>,
  clearedSecrets: readonly string[] = [],
): Promise<void> {
  if (authMethod !== 'private_key') return;
  const submittedKey = sshHostSecretSubmitted(values, 'private_key')
    ? String(values['private_key'])
    : null;
  const submittedPassphrase = sshHostSecretSubmitted(values, 'passphrase')
    ? String(values['passphrase'])
    : null;
  const passphraseCleared = clearedSecrets.includes('passphrase');
  if (submittedKey === null && submittedPassphrase === null && !passphraseCleared) return;
  const key = submittedKey ?? (await readStoredSecret('private_key'));
  if (key === null || key.trim() === '') {
    throw new AppError('SSH_KEY_INVALID', '没有可校验的私钥，请填写私钥');
  }
  let passphrase: string | null;
  if (submittedPassphrase !== null) passphrase = submittedPassphrase;
  else if (passphraseCleared) passphrase = null;
  else {
    const stored = await readStoredSecret('passphrase');
    passphrase = stored !== null && stored.length > 0 ? stored : null;
  }
  assertSshHostPrivateKeyUsable(key, passphrase);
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

const SSH_HOST_AUDITED_FIELDS = [
  'label',
  'host',
  'port',
  'username',
  'authMethod',
  'defaultShell',
  'tags',
  'notes',
] as const;

/**
 * D152 §11.1: which connection fields an edit really changed (for
 * `ssh_host_updated.changed`). Credentials are never named — they live in the
 * instance secrets and are not host columns; `verifiedAt` is listed when the
 * edit cleared the pin.
 */
export function changedSshHostFields(
  prev: SshHostInput,
  next: SshHostInput,
  cleanup: SshHostCleanup,
): string[] {
  const changed: string[] = SSH_HOST_AUDITED_FIELDS.filter((key) => prev[key] !== next[key]);
  if (cleanup.clearVerified) changed.push('verifiedAt');
  return changed;
}

// --- service -------------------------------------------------------------------------

function sameStringList(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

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

  // --- D152 Phase 4A: revocation / handover seams --------------------------------
  /**
   * Revoke every live grant of one host, answering `ssh_grant_revoked` (wired to
   * `SshHostGrants.revokeForHost`). Absent: the store's SQL runs without audit.
   */
  revokeGrantsForHost?: ((hostId: string) => Promise<number>) | undefined;
  /** Revoke the grants of one `(bot, host)` (`SshHostGrants.revokeForBotAndHost`). */
  revokeGrantsForBotHost?: ((botId: string, hostId: string) => Promise<number>) | undefined;
  /** Revoke every grant of one Bot (`SshHostGrants.revokeForBot`, bot deletion). */
  revokeGrantsForBot?: ((botId: string) => Promise<number>) | undefined;
  /** Cancel the pending ssh cards of one host (optionally one Bot); see ApprovalsService. */
  cancelPendingSshForHost?: ((hostId: string, botId?: string) => Promise<unknown>) | undefined;
  /** Cancel every pending ssh card of one Bot (its capability was withdrawn). */
  cancelPendingSshForBot?: ((botId: string) => Promise<unknown>) | undefined;
  /**
   * Deliver a `scope:'ssh'` revocation (TaskHost interrupts the affected tasks).
   * Absent in unit rigs: the cleanup still happens, only the interruption is
   * skipped.
   */
  emitRevocation?: ((event: PermissionRevokedEvent) => Promise<unknown>) | undefined;
  /** Warn sink for best-effort revocation steps (absent = failures are silent). */
  logger?: { warn(context: Record<string, unknown>, message: string): void } | undefined;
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
  /**
   * D152 5A 复审 P1: `setJumps` calls are serialized. Validation reads other
   * hosts' chains (live check + DFS), so two concurrent writes could each pass
   * against the pre-write graph and then both land (`A→B` + `B→A`). The queue
   * makes validate + write a single in-process critical section.
   */
  #jumpsQueue: Promise<void> = Promise.resolve();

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

  // --- jump chains (D152 P1 / Phase 5A, §4.2 / §7.3) ---------------------------

  /**
   * Jump host ids of one final host in connection order (`position 0..n-1`).
   * A pure read: the caller decides whether the host must still be live.
   */
  async listJumps(hostId: string): Promise<string[]> {
    return await this.#store.listJumps(hostId);
  }

  /**
   * `ssh.hosts.setJumps` (65 号文档 §4.2 / §7.3): whole-set replacement of one
   * final host's ProxyJump chain.
   *
   * Validation (fail closed, `SSH_JUMP_INVALID`):
   * - ids are trimmed, de-duplicated (first occurrence wins) and non-empty;
   * - `SSH_MAX_JUMP_DEPTH` = 4 跳板 (最终主机不计入) — decision recorded here:
   *   the cap is the number of jump hosts, not total connections;
   * - no self reference; every jump must be a LIVE host;
   * - the prospective graph must be acyclic and at most 4 hops deep: DFS from
   *   this host over the other hosts' existing chains. The short cycle
   *   `A→B→A` and the long cycle `A→B→C→A` are both rejected, as is any nested
   *   path over 4 hops.
   *
   * A real chain change tears down the capability that was bound to the old
   * route BEFORE the rows are rewritten (same retry-safety rule as bindings):
   * drop this host's sessions (the old route may still be open), revoke its
   * live grants, cancel its pending `ssh_exec` cards, bump the connection
   * generation and finally emit `host_identity_changed` so tasks that used
   * this host are interrupted. Grants are host+command scoped, so a route
   * change at another host cannot silently reuse a grant issued for this one.
   *
   * D152 5A 复审 P1: because a connect that started before the first teardown
   * may finish AFTER the rows were rewritten, the same invalidation runs again
   * after `replaceJumps` (bump + drop sessions + cancel cards). A session can
   * therefore never survive a chain rewrite and be reused with the new rows.
   * Calls are serialized (`#jumpsQueue`) so concurrent rewrites cannot each
   * validate against the old graph and together create a cycle.
   *
   * P2: a host referenced as a jump (`isJumpHost`) may not gain a chain of its
   * own — jump hosts are always reached directly from the previous hop, so a
   * nested chain would be ignored at connect time and could hide depth.
   *
   * Idempotent: an identical chain is a no-op (no teardown, no audit).
   * Returns the normalized chain.
   */
  async setJumps(hostId: string, jumpHostIds: readonly string[]): Promise<string[]> {
    const run = this.#jumpsQueue.then(
      () => this.#setJumpsNow(hostId, jumpHostIds),
      () => this.#setJumpsNow(hostId, jumpHostIds),
    );
    this.#jumpsQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return await run;
  }

  async #setJumpsNow(hostId: string, jumpHostIds: readonly string[]): Promise<string[]> {
    const host = await this.#store.getLive(hostId);
    if (host === null) {
      throw new AppError('SSH_HOST_UNKNOWN', 'SSH 主机不存在或已删除');
    }
    const wanted: string[] = [];
    for (const raw of jumpHostIds) {
      const jumpId = raw.trim();
      if (jumpId.length === 0) {
        throw new AppError('SSH_JUMP_INVALID', '跳板主机 id 不能为空');
      }
      if (!wanted.includes(jumpId)) wanted.push(jumpId);
    }
    if (wanted.length > SSH_MAX_JUMP_DEPTH) {
      throw new AppError(
        'SSH_JUMP_INVALID',
        `跳板链最多 ${SSH_MAX_JUMP_DEPTH} 个跳板（最终主机不计入）`,
        { maxJumpDepth: SSH_MAX_JUMP_DEPTH },
      );
    }
    if (wanted.includes(hostId)) {
      throw new AppError('SSH_JUMP_INVALID', '跳板链不能包含当前主机');
    }
    for (const jumpId of wanted) {
      if ((await this.#store.getLive(jumpId)) === null) {
        throw new AppError('SSH_JUMP_INVALID', '跳板主机不存在或已删除', { jumpHostId: jumpId });
      }
    }
    if (wanted.length > 0) {
      if (await this.#store.isJumpHost(hostId)) {
        throw new AppError(
          'SSH_JUMP_INVALID',
          '该主机正被其它主机用作跳板，不能再配置自己的跳板链',
          { jumpHostId: hostId },
        );
      }
      // Symmetric rule: a chosen jump must not have a chain of its own either.
      // A jump is always dialed directly from the previous hop, so its own chain
      // would be ignored — and allowing both directions would let nesting in
      // through the back door (set the chain first, then reference the host).
      for (const jumpId of wanted) {
        if ((await this.#store.listJumps(jumpId)).length > 0) {
          throw new AppError(
            'SSH_JUMP_INVALID',
            '跳板主机不能再配置自己的跳板链（不支持嵌套跳板）',
            { jumpHostId: jumpId },
          );
        }
      }
    }
    await this.#assertJumpChainAcyclic(hostId, wanted);

    const current = await this.#store.listJumps(hostId);
    if (sameStringList(current, wanted)) return current;

    // Tear down first: a failed rewrite leaves the capability revoked (the
    // conservative side), and a retry still sees the chain as changed.
    this.bumpRevision(hostId);
    await this.#deps.dropSessions(hostId);
    await this.#revokeGrantsForHost(hostId);
    await this.#cancelPendingForHost(hostId);
    await this.#store.replaceJumps(hostId, wanted);
    // Second invalidation AFTER the rewrite: a connect that raced the first
    // teardown may have registered a session under the old route while the rows
    // were being written. Bump + drop again so it cannot be reused (the broker's
    // generation check plus `expectedChain` (identity fields) also fail it closed).
    this.bumpRevision(hostId);
    await this.#deps.dropSessions(hostId);
    await this.#cancelPendingForHost(hostId);
    await this.#auditHost(
      'ssh_host_updated',
      {
        hostId: host.id,
        instanceId: host.instanceId,
        label: host.label,
        host: host.host,
        port: host.port,
        username: host.username,
        authMethod: host.authMethod,
      },
      ['jumps'],
    );
    await this.#emitRevocation({
      scope: 'ssh',
      reason: 'host_identity_changed',
      botIds: await this.#store.listBoundBotIds(host.id),
      hostId: host.id,
    });
    return wanted;
  }

  /**
   * DFS over the prospective jump graph. `path` is branch-local, so a diamond
   * (`A→B`, `A→C`, `B→D`, `C→D`) is allowed while any revisit of this host or
   * of a node already on the branch is a cycle. Depth counts hops along a
   * branch; the chain's own `position` order means sibling `i` is at least
   * `i+1` hops from the final host.
   */
  async #assertJumpChainAcyclic(hostId: string, wanted: readonly string[]): Promise<void> {
    const path = new Set<string>();
    const walk = async (chain: readonly string[], baseDepth: number): Promise<void> => {
      for (const [index, jumpId] of chain.entries()) {
        const depth = baseDepth + index + 1;
        if (depth > SSH_MAX_JUMP_DEPTH) {
          throw new AppError('SSH_JUMP_INVALID', `跳板链超过最大深度（${SSH_MAX_JUMP_DEPTH} 跳）`, {
            maxJumpDepth: SSH_MAX_JUMP_DEPTH,
          });
        }
        if (jumpId === hostId || path.has(jumpId)) {
          throw new AppError('SSH_JUMP_INVALID', '跳板链形成环', { jumpHostId: jumpId });
        }
        path.add(jumpId);
        // The prospective chain replaces this host's stored one; other hosts'
        // chains are read as-is.
        await walk(await this.#store.listJumps(jumpId), depth);
        path.delete(jumpId);
      }
    };
    await walk(wanted, 0);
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
    await validateSshHostPrivateKeySubmission(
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
    // D152 §11.1: inventory audit. Connection fields only — never key / password /
    // passphrase (they live in SecretsService and never enter the service).
    await this.#auditHost('ssh_host_created', {
      hostId: id,
      instanceId: ctx.instanceId,
      ...input,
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
    await validateSshHostPrivateKeySubmission(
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
    if (cleanup.revokeGrants) await this.#revokeGrantsForHost(current.id);
    if (cleanup.dropSessions) {
      this.bumpRevision(current.id);
      await this.#deps.dropSessions(current.id);
    }
    await this.#store.update(current.id, {
      ...next,
      verifiedAt: cleanup.clearVerified ? null : current.verifiedAt,
      updatedAt: now,
    });
    await this.#auditHost(
      'ssh_host_updated',
      {
        hostId: current.id,
        instanceId: current.instanceId,
        ...next,
      },
      changedSshHostFields(prev, next, cleanup),
    );
    // D152 Phase 4A: an identity change (address / username / auth method) invalidates
    // every old card and every in-flight task's assumptions about the host. Cancel the
    // host's pending ssh cards and interrupt the tasks that used it; a credential-only
    // change keeps the cards (the command is still the one the user saw) and the tasks.
    if (cleanup.revokeGrants) {
      await this.#cancelPendingForHost(current.id);
      await this.#emitRevocation({
        scope: 'ssh',
        reason: 'host_identity_changed',
        botIds: await this.#store.listBoundBotIds(current.id),
        hostId: current.id,
      });
    }
    return { label: next.label };
  }

  /**
   * Tear down the host of a deleted instance (also the uninstall cascade): soft delete
   * + detach instance id, drop Bot bindings, revoke grants, delete known host keys and
   * disconnect sessions. Idempotent (a missing / already deleted host is a no-op).
   *
   * D152 Phase 4A: a host referenced as another LIVE host's jump target is refused
   * (`SSH_HOST_IN_USE_AS_JUMP`) before anything is torn down — the soft delete never
   * fires the FK's `restrict`, so this check is the only guard. The deleted host's own
   * pending ssh cards are cancelled and the bound Bots' tasks interrupted (their
   * authorization is gone even though the row survives as history).
   */
  async removeByInstance(instanceId: string): Promise<void> {
    const current = await this.#store.getByInstance(instanceId);
    if (current === null) return;
    if (await this.#store.isJumpHost(current.id)) {
      throw new AppError(
        'SSH_HOST_IN_USE_AS_JUMP',
        '这台主机正被其它主机当作跳板使用，请先解除跳板引用再删除',
      );
    }
    const now = this.#deps.clock.now();
    const botIds = await this.#store.listBoundBotIds(current.id);
    await this.#cancelPendingForHost(current.id);
    await this.#deps.dropSessions(current.id);
    await this.#store.deleteBindings(current.id);
    await this.#store.deleteJumpsOfHost(current.id);
    await this.#revokeGrantsForHost(current.id);
    await this.#store.deleteKeys(current.id);
    this.bumpRevision(current.id);
    await this.#store.softDelete(current.id, now);
    // Snapshot taken BEFORE the soft delete detached the instance id: audit keeps the
    // inventory as it was (the row itself survives as history with instance_id NULL).
    await this.#auditHost('ssh_host_deleted', {
      hostId: current.id,
      instanceId: current.instanceId,
      label: current.label,
      host: current.host,
      port: current.port,
      username: current.username,
      authMethod: current.authMethod,
    });
    await this.#emitRevocation({
      scope: 'ssh',
      reason: 'host_deleted',
      botIds,
      hostId: current.id,
    });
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
   * The removed pair's grants are revoked and its pending ssh cards cancelled in the
   * same pre-write phase; the `scope:'ssh'` revocation (task interruption) is emitted
   * only AFTER the rows are committed (D152 Phase 4A).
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
      await this.#teardownBinding(botId, hostId);
    }
    if (added.length > 0 || removed.length > 0) {
      await this.#store.replaceBindings(botId, wanted, this.#deps.clock.now());
      await this.#deps.audit?.recordSystem('ssh_bot_bindings_changed', {
        botId,
        added,
        removed,
      });
    }
    for (const hostId of removed) {
      await this.#emitRevocation({
        scope: 'ssh',
        reason: 'binding_removed',
        botIds: [botId],
        hostId,
      });
    }
    return await this.#store.listBindings(botId);
  }

  /**
   * D152 Phase 4A: bind one Bot to one live host (handover). Idempotent. The pair's
   * session is always dropped — a handover breaks both sides' sessions (design §9.6),
   * so the new holder starts from a clean connection. Returns whether the row was
   * added.
   */
  async bindBot(botId: string, hostId: string): Promise<boolean> {
    if ((await this.#store.getLive(hostId)) === null) {
      throw new AppError('SSH_HOST_UNKNOWN', 'SSH 主机不存在或已删除');
    }
    const added = await this.#store.addBinding(botId, hostId, this.#deps.clock.now());
    // A session that outlived the previous binding (or the other holder's session on a
    // shared host) must not be inherited by the new holder.
    await this.#deps.dropBotHostSession?.(botId, hostId);
    if (!added) return false;
    await this.#deps.audit?.recordSystem('ssh_bot_bindings_changed', {
      botId,
      added: [hostId],
      removed: [],
    });
    return true;
  }

  /**
   * D152 Phase 4A: remove one binding with its whole capability — session, grants,
   * pending ssh cards, then the row, then the revocation (handover / single unbind).
   * Returns whether the pair was bound.
   */
  async unbindBot(
    botId: string,
    hostId: string,
    reason: SshRevocationReason = 'binding_removed',
  ): Promise<boolean> {
    const current = await this.#store.listBindings(botId);
    if (!current.includes(hostId)) return false;
    await this.#teardownBinding(botId, hostId);
    await this.#store.removeBinding(botId, hostId);
    await this.#deps.audit?.recordSystem('ssh_bot_bindings_changed', {
      botId,
      added: [],
      removed: [hostId],
    });
    await this.#emitRevocation({ scope: 'ssh', reason, botIds: [botId], hostId });
    return true;
  }

  /**
   * D152 §9.6: Bot soft delete. The bots row becomes a placeholder (no FK fires), so
   * its SSH bindings / grants / sessions / pending cards are cleaned here explicitly;
   * the hosts stay. Emits `bot_deleted` without a hostId — TaskHost then interrupts
   * whatever is still running for the bot (normally nothing: runs are aborted first).
   */
  async prepareBotDeletion(botId: string): Promise<void> {
    const hostIds = await this.#store.listBindings(botId);
    for (const hostId of hostIds) {
      await this.#deps.dropBotHostSession?.(botId, hostId);
      await this.#cancelPendingForHost(hostId, botId);
      await this.#store.removeBinding(botId, hostId);
    }
    await this.#revokeGrantsForBot(botId);
    if (hostIds.length > 0) {
      await this.#deps.audit?.recordSystem('ssh_bot_bindings_changed', {
        botId,
        added: [],
        removed: hostIds,
      });
    }
    await this.#emitRevocation({ scope: 'ssh', reason: 'bot_deleted', botIds: [botId] });
  }

  /**
   * D152 5A 复审 P1: drop every jump edge that involves one plugin's hosts.
   * Run from the plugin disable / uninstall hook BEFORE the instance teardown;
   * otherwise a remaining live host that uses another host of the same plugin
   * as a jump blocks `removeByInstance` (`SSH_HOST_IN_USE_AS_JUMP`) and the
   * uninstall leaves live hosts / bindings / secrets behind. Returns the number
   * of deleted edges.
   */
  async clearJumpEdgesForPlugin(pluginId: string): Promise<number> {
    return await this.#store.deleteJumpsForPlugin(pluginId);
  }

  /**
   * D152 §9.6 / Phase 4A: plugin disabled or uninstalled. Every live host loses its
   * sessions, live grants and pending ssh cards; the bindings / hosts stay (disable is
   * reversible; uninstall removes the hosts via the instance teardown). Emits one
   * `plugin_disabled` revocation per host so TaskHost interrupts exactly the tasks
   * that used that host.
   *
   * D152 4B 复审 P2: best effort per STEP — a failing disconnect / grant revoke /
   * card cancel / emit on one host never skips the remaining steps or hosts; each
   * failure is logged and the pass finishes. Returns the hosts processed.
   */
  async revokeAllForPluginDisabled(): Promise<number> {
    const hosts = await this.#store.listLive();
    for (const host of hosts) {
      const botIds = await this.#store.listBoundBotIds(host.id);
      // Bump first: a connect that is still handshaking is cancelled by the broker's
      // post-handshake generation check (it would otherwise become ready after the
      // disconnect and sit there with a now-revoked capability).
      this.bumpRevision(host.id);
      await this.#attempt('drop sessions', { hostId: host.id }, () =>
        this.#deps.dropSessions(host.id),
      );
      await this.#attempt('revoke grants', { hostId: host.id }, () =>
        this.#revokeGrantsForHost(host.id),
      );
      await this.#attempt('cancel pending cards', { hostId: host.id }, () =>
        this.#cancelPendingForHost(host.id),
      );
      await this.#attempt('emit revocation', { hostId: host.id }, () =>
        this.#emitRevocation({
          scope: 'ssh',
          reason: 'plugin_disabled',
          botIds,
          hostId: host.id,
        }),
      );
    }
    return hosts.length;
  }

  /**
   * D152 4B review P1: `io.kepcup/ssh-ops` removed from ONE Bot's effective set
   * (bot profile / `plugins.setBotPlugins`). The Bot loses the capability without
   * losing its bindings: revoke every grant it owns (all hosts, so nothing revives if
   * the plugin is enabled again), cancel all its pending ssh cards, drop every
   * session it holds and interrupt the tasks that used each bound host. Emits
   * `plugin_disabled` per bound host (botIds = this bot).
   *
   * Best effort per step (4B 复审 P2): one failing session drop / card cancel /
   * grant revoke / emit is logged and the rest still runs; the return value counts
   * only the revocations that were actually delivered.
   */
  async revokeForBotCapability(botId: string): Promise<number> {
    // Bindings stay (re-enabling ssh-ops restores the wiring); the capability row is
    // the plugin id, not the binding.
    const boundHostIds = await this.#store.listBindings(botId);
    // Drop every session of the Bot, including stale ones on hosts it is no longer
    // bound to (the broker's key is bot+host, so this is cheap and idempotent).
    for (const host of await this.#store.listLive()) {
      await this.#attempt('drop bot session', { botId, hostId: host.id }, () =>
        this.#deps.dropBotHostSession?.(botId, host.id),
      );
    }
    await this.#attempt('cancel pending cards', { botId }, () =>
      this.#deps.cancelPendingSshForBot?.(botId),
    );
    await this.#attempt('revoke grants', { botId }, () => this.#revokeGrantsForBot(botId));
    let count = 0;
    for (const hostId of boundHostIds) {
      const delivered = await this.#attempt('emit revocation', { botId, hostId }, () =>
        this.#emitRevocation({
          scope: 'ssh',
          reason: 'plugin_disabled',
          botIds: [botId],
          hostId,
        }),
      );
      count += delivered ?? 0;
    }
    return count;
  }

  /**
   * D152 4B review P2: handover binds the target Bot to a host. Before that, clear
   * any capability the TARGET already had for this host — its old grants and its
   * pending ssh cards — so "the new Bot must re-approve" holds even when the target
   * was previously bound (shared host). The binding row itself is handled by
   * {@link bindBot}; no revocation event fires (the target is gaining the host, not
   * losing a capability it keeps).
   */
  async prepareHandoverTarget(botId: string, hostId: string): Promise<void> {
    await this.#deps.dropBotHostSession?.(botId, hostId);
    await this.#revokeGrantsForBotHost(botId, hostId);
    await this.#cancelPendingForHost(hostId, botId);
  }

  /**
   * Session + grants + pending cards of one `(bot, host)`. Runs BEFORE the binding
   * row changes so a retry of a failed removal re-detects the pair as removed.
   */
  async #teardownBinding(botId: string, hostId: string): Promise<void> {
    await this.#deps.dropBotHostSession?.(botId, hostId);
    await this.#revokeGrantsForBotHost(botId, hostId);
    await this.#cancelPendingForHost(hostId, botId);
  }

  /**
   * D152 §11.1 inventory audit: connection fields only (hostId / instanceId / label /
   * host / port / username / authMethod), never a key / password / passphrase.
   */
  async #auditHost(
    action: 'ssh_host_created' | 'ssh_host_updated' | 'ssh_host_deleted',
    host: {
      hostId: string;
      instanceId: string | null;
      label: string;
      host: string;
      port: number;
      username: string;
      authMethod: SshHostInput['authMethod'];
    },
    changed?: readonly string[],
  ): Promise<void> {
    await this.#deps.audit?.recordSystem(action, {
      hostId: host.hostId,
      instanceId: host.instanceId,
      label: host.label,
      host: host.host,
      port: host.port,
      username: host.username,
      authMethod: host.authMethod,
      ...(changed !== undefined ? { changed: [...changed] } : {}),
    });
  }

  async #revokeGrantsForHost(hostId: string): Promise<void> {
    if (this.#deps.revokeGrantsForHost !== undefined) {
      await this.#deps.revokeGrantsForHost(hostId);
      return;
    }
    await this.#store.revokeGrants(hostId, this.#deps.clock.now());
  }

  async #revokeGrantsForBotHost(botId: string, hostId: string): Promise<void> {
    await this.#deps.revokeGrantsForBotHost?.(botId, hostId);
  }

  async #revokeGrantsForBot(botId: string): Promise<void> {
    if (this.#deps.revokeGrantsForBot !== undefined) {
      await this.#deps.revokeGrantsForBot(botId);
      return;
    }
    await this.#store.revokeGrantsForBot(botId, this.#deps.clock.now());
  }

  async #cancelPendingForHost(hostId: string, botId?: string): Promise<void> {
    await this.#deps.cancelPendingSshForHost?.(hostId, botId);
  }

  async #emitRevocation(
    event: PermissionRevokedEvent & { reason: SshRevocationReason },
  ): Promise<number> {
    if (event.botIds.length === 0) return 0;
    const count = await this.#deps.emitRevocation?.(event);
    return typeof count === 'number' ? count : 0;
  }

  /**
   * Runs one revocation step, logging a failure instead of aborting the pass
   * (D152 4B 复审 P2). A rejection of an absent optional dep is still an error
   * worth logging — undefined returns a resolved `undefined`.
   */
  async #attempt<T>(
    step: string,
    context: Record<string, unknown>,
    run: () => Promise<T> | T,
  ): Promise<T | undefined> {
    try {
      return await run();
    } catch (error) {
      this.#deps.logger?.warn(
        {
          ...context,
          step,
          error: error instanceof Error ? error.message : String(error),
        },
        'ssh revocation step failed (continuing)',
      );
      return undefined;
    }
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
