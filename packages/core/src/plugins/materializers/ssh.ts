import { AppError } from '@kepcup/shared';
import { sshHostSubmittedSecretsOf, type SshHostsService } from '../../domain/ssh-hosts.js';
import type { InstanceMaterializer } from '../instances.js';

/**
 * SSH host instance materializer (D152, docs/design/65-ssh-ops.md §5.2 / §5.4).
 *
 * The instance IS an inventory row: create lands `ssh_hosts` with `verified_at NULL` (no
 * network — trust only happens on the settings page in Phase 2), update merges the
 * submission over the live row and applies host-identity cleanup, remove soft-deletes
 * the row and tears bindings / grants / known hosts / sessions down. `persistsConfig:
 * false` keeps `plugin_instances.config_json` at `{}`: non-sensitive connection fields
 * live ONLY in `ssh_hosts` (design §5.5 dual-source ban); secrets stay in
 * `SecretsService` (written by the generic instance service).
 *
 * Private key format / passphrase validation (`ssh2.utils.parseKey` → `SSH_KEY_INVALID`)
 * lives in the domain service's create/update path (`validateSshHostPrivateKeySubmission`).
 */
export function createSshMaterializer(hosts: SshHostsService): InstanceMaterializer {
  return {
    persistsConfig: false,

    async create(ctx) {
      const host = await hosts.createFromInstance({
        instanceId: ctx.instanceId,
        values: ctx.values,
        readStoredSecret: ctx.readStoredSecret,
        clearedSecrets: ctx.clearedSecrets ?? [],
      });
      return { title: host.label };
    },

    async update(ctx) {
      const host = await hosts.updateFromInstance({
        instanceId: ctx.instanceId,
        values: ctx.values,
        readStoredSecret: ctx.readStoredSecret,
        clearedSecrets: ctx.clearedSecrets ?? [],
      });
      return { title: host.label };
    },

    // D152 update race: `update()` above runs BEFORE the new secrets are written, so a
    // session authenticated with the old credential could still be connecting. Called
    // after the secret write: bump the host generation and drop sessions again. Only a
    // REAL credential change invalidates — label / tags / notes / default_shell edits
    // must not drop live sessions (65 号文档 §5.4).
    async afterSecretsWritten(ctx) {
      const submitted = sshHostSubmittedSecretsOf(ctx.values, ctx.clearedSecrets ?? []);
      if (submitted.privateKey || submitted.passphrase || submitted.password) {
        await hosts.invalidateForInstance(ctx.instanceId);
      }
    },

    async remove(ctx) {
      await hosts.removeByInstance(ctx.instanceId);
    },
  };
}

/**
 * Fail-closed stand-in for assemblies without `sshOps` (team / tests): instance creation
 * and edits report SSH_UNSUPPORTED_HOST instead of silently landing a plugin instance
 * that nothing can ever use. Removal is a no-op (nothing was ever landed; the generic
 * row / secret cleanup still runs).
 */
export function createDisabledSshMaterializer(): InstanceMaterializer {
  const unavailable = (): never => {
    throw new AppError('SSH_UNSUPPORTED_HOST', 'SSH 运维仅在桌面应用可用');
  };
  return {
    persistsConfig: false,
    create() {
      return unavailable();
    },
    update() {
      return unavailable();
    },
    async remove() {
      // No domain data can exist on a disabled assembly.
    },
  };
}
