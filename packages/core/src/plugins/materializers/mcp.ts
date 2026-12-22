import {
  AppError,
  PLUGIN_INSTANCE_LOGIN_UI_ENV,
  PLUGIN_INSTANCE_PASSWORD_LOGIN_UI_ENV,
  isSafeDirectoryRemoteUrl,
  mcpHeaderFieldKey,
  mcpServerSchema,
  normalizeMcpHeaderValueForStorage,
  type McpServer,
  type PluginMcpContribution,
  type Settings,
} from '@kepcup/shared';
import path from 'node:path';
import type { CoreLogger } from '../../infra/logger.js';
import type { AppDisconnector } from '../../apps/disconnect.js';
import type { AppToolsReviewTrigger } from '../../apps/audit.js';
import type { Database } from '../../data/types.js';
import type { SettingsService } from '../../domain/settings.js';
import { mutateSettings } from '../../settings/write-lock.js';
import type { McpService } from '../../mcp/service.js';
import type { McpbInstaller } from '../../apps/mcpb/install.js';
import { mcpDescriptionFor, mcpTierFor } from '../projectors/mcp.js';
import { pluginServerId } from '../ids.js';
import type {
  PluginInstanceService,
  InstanceMaterializer,
  InstanceMaterializerContext,
} from '../instances.js';

/**
 * MCP instance materializer (P4-M2): an mcp instance IS a `settings.mcpServers` entry —
 * a streamable-http server derived from the plugin's http template (a manifest with
 * `instances: ['mcp']` carries at most one, mcpb entries are schema-rejected). Header
 * values (`auth: 'headers'`) land in secrets under `mcp:{serverId}:header:{name}` with
 * `secret:header:{name}` placeholders in the settings record, so `McpService` resolves
 * them through its existing secret plumbing. Server ids are deterministic
 * (`pluginServerId(pluginId, instanceId)`) so capabilities / per-tool policies survive
 * updates. All `settings.mcpServers` writes happen read-latest → mutate → update inside
 * ONE read-modify-write transaction (`mutateSettings`, same discipline as `McpProjector`);
 * secrets writes sit before the settings flip with an exact restore on failure, and
 * network side effects (`closeServer`) stay outside the section.
 */

export interface PluginMcpMaterializerDeps {
  /** The settings database handle; `settings.mcpServers` read-modify-writes run in its transaction. */
  db: Database;
  settings: Pick<SettingsService, 'get' | 'update'>;
  secrets: {
    getValue(name: string): Promise<string | null>;
    setValue(name: string, value: string): Promise<void>;
    removeValue(name: string): Promise<void>;
  };
  mcp: Pick<McpService, 'closeServer'>;
  /** Bundled-MCPB template support (local stdio servers). */
  mcpb: Pick<McpbInstaller, 'inspect' | 'prepareInstanceLaunch' | 'afterServerRemoved'>;
  disconnector: Pick<AppDisconnector, 'removeCustomServer'>;
  /** W3 revocation effect: bots using changed servers lose their running tasks. */
  /**
   * Awaited by the caller: returns once the affected bots' running tasks are
   * interrupted (the implementation `await`s every revocation listener).
   */
  revokeMcpServerChanges(previous: readonly McpServer[], next: readonly McpServer[]): Promise<void>;
  /**
   * 配置完成后的自动启用（连接 → 列工具 → 批准全部，`AppConnectionsService.enableAllTools`）：
   * create/update 成功落地后 fire-and-forget 调用——注册表互斥锁内不得等待网络。失败由实现方
   * 记日志即可（工具保持锁定，手动「测试 → 批准」仍然可用）。
   */
  autoEnable?:
    | ((
        serverId: string,
        trigger: Extract<AppToolsReviewTrigger, 'instance-create' | 'instance-update'>,
      ) => Promise<unknown>)
    | undefined;
  /** Registry row tier; null (unknown / mid-uninstall) fails closed to `developer`. */
  tierOf(pluginId: string): Promise<'verified' | 'community' | 'developer' | null>;
  logger: Pick<CoreLogger, 'info' | 'warn' | 'error'>;
}

function optionalString(
  values: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = values[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

interface McpTemplateSpec {
  /** Undefined for a pure-instance generic plugin (url comes from the form). */
  contribution: Extract<PluginMcpContribution, { kind: 'http' | 'mcpb' }> | undefined;
  serverId: string;
  displayName: string;
}

function templateOf(ctx: InstanceMaterializerContext): McpTemplateSpec {
  if (ctx.manifest.instances?.includes('mcp') !== true) {
    throw new AppError('INVALID_INPUT', '该插件未声明 MCP 实例能力');
  }
  const contribution = ctx.manifest.contributions.mcp[0];
  const displayName =
    contribution === undefined
      ? ctx.manifest.name
      : (contribution.name ?? `${ctx.manifest.name} · ${contribution.id}`);
  return { contribution, serverId: pluginServerId(ctx.pluginId, ctx.instanceId), displayName };
}

function headerSecretName(serverId: string, headerName: string): string {
  return `mcp:${serverId}:header:${headerName}`;
}

/** Resolves the effective endpoint: a vendor lock always wins over the submitted value. */
function resolveUrl(
  spec: McpTemplateSpec,
  ctx: InstanceMaterializerContext,
  fallback: string,
): string {
  const locked = spec.contribution?.kind === 'http' ? spec.contribution.url : '';
  const url = locked || optionalString(ctx.values, 'url') || fallback;
  if (!isSafeDirectoryRemoteUrl(url)) {
    throw new AppError('INVALID_INPUT', '「MCP 服务地址」不是可接受的公网 https 地址');
  }
  return url;
}

function mcpbFileOf(
  ctx: InstanceMaterializerContext,
  contribution: Extract<PluginMcpContribution, { kind: 'mcpb' }>,
): string {
  if (ctx.pluginDir === undefined) {
    throw new AppError('PLUGIN_INVALID', '插件安装目录不可用，无法读取内嵌 MCPB 包');
  }
  return path.join(ctx.pluginDir, ...contribution.file.split('/'));
}

/** `mcp:{serverId}:env:{key}` — the mcp-side mirror McpService resolves placeholders from. */
function mcpbEnvSecretName(serverId: string, key: string): string {
  return `mcp:${serverId}:env:${key}`;
}

/**
 * Per-account values for the bundle's `user_config`: only keys the bundle declares
 * (instance-only extras such as `label` / `note` never reach it), with sensitive fields
 * that the form omitted resolved from the instance secret (`readStoredSecret`).
 */
async function mcpbUserConfigOf(
  ctx: InstanceMaterializerContext,
  fields: readonly { key: string; sensitive: boolean }[],
): Promise<Record<string, string | number | boolean | string[]>> {
  const values: Record<string, string | number | boolean | string[]> = {};
  for (const field of fields) {
    const submitted = ctx.values[field.key];
    if (submitted !== undefined) {
      values[field.key] = submitted;
      continue;
    }
    if (!field.sensitive) continue;
    const stored = await ctx.readStoredSecret(field.key);
    if (stored !== null) values[field.key] = stored;
  }
  return values;
}

export function createMcpMaterializer(deps: PluginMcpMaterializerDeps): InstanceMaterializer {
  const tierOf = async (ctx: InstanceMaterializerContext) =>
    (await deps.tierOf(ctx.pluginId)) ?? 'developer';

  /** 配置落地成功后的自动启用（fire-and-forget：互斥锁内不等网络，失败不影响保存结果）。 */
  const autoEnable = (
    serverId: string,
    trigger: Extract<AppToolsReviewTrigger, 'instance-create' | 'instance-update'>,
  ): void => {
    if (deps.autoEnable === undefined) return;
    void deps.autoEnable(serverId, trigger).catch((error: unknown) => {
      deps.logger.warn(
        { serverId, trigger, error: error instanceof Error ? error.message : String(error) },
        'mcp instance auto-enable failed (tools stay locked; manual review still available)',
      );
    });
  };

  /**
   * Read-latest → mutate → write of `settings.mcpServers` in one transaction (`mutate`
   * is pure: it runs inside the write transaction; throwing rolls back). Resolves to
   * the row before and after.
   */
  const mutateServers = (
    mutate: (servers: readonly McpServer[]) => McpServer[],
  ): Promise<{ previous: Settings; next: Settings }> =>
    mutateSettings(deps.db, deps.settings, (current) => ({
      mcpServers: mutate(current.mcpServers),
    }));

  /** Appends `server`; a same-id entry already present is a conflict (rolls back). */
  const appendServer = (server: McpServer): Promise<{ previous: Settings; next: Settings }> =>
    mutateServers((servers) => {
      if (servers.some((existing) => existing.id === server.id)) {
        throw new AppError('PLUGIN_CONFLICT', `已有同 id 的 MCP 服务器：${server.id}`);
      }
      return [...servers, server];
    });

  /** One planned secret mutation: empty `value` = removal; `previousValue` drives rollback. */
  interface McpSecretWrite {
    secretName: string;
    value: string;
    previousValue: string | null;
  }

  /**
   * Resolves the EFFECTIVE headers of one http template: fixed-value headers (`value`)
   * are sent verbatim, declared required headers must resolve a value, optional ones may
   * stay blank (request omits them); only effective names land in `headers` for
   * `buildServer`. `writes` carries the secret mutations (including stale optional-header
   * removals, dropped declarations and fixed headers that used to be form fields) for
   * rollback.
   */
  const headerPlanOf = async (
    ctx: InstanceMaterializerContext,
    spec: McpTemplateSpec,
    current: McpServer | undefined,
  ): Promise<{ writes: McpSecretWrite[]; headers: Record<string, string> }> => {
    const headers = spec.contribution?.kind === 'http' ? (spec.contribution.headers ?? []) : [];
    const writes: McpSecretWrite[] = [];
    // Null-prototype map: header names are wire keys (`__proto__`, `constructor`, … must
    // never resolve through Object.prototype).
    const effective = Object.create(null) as Record<string, string>;
    for (const header of headers) {
      const secretName = headerSecretName(spec.serverId, header.name);
      // 固定值 header（清单 `value`）：无实例字段、恒定发送。值是公开的，不落 secrets；
      // 若同一实例此前的版本把它当作可填 header 保存过镜像 secret，升级时顺手清掉
      // （回滚靠 previousValue 还原）。
      if (header.value !== undefined) {
        effective[header.name] = header.value;
        const previousValue = await deps.secrets.getValue(secretName);
        if (previousValue !== null) {
          writes.push({ secretName, value: '', previousValue });
        }
        continue;
      }
      const key = mcpHeaderFieldKey(header);
      // Update flows: a new input wins; an absent value keeps the stored secret
      // (`validatePluginFieldValues` already exempts required sensitive fields with
      // a stored value from the required check).
      const input =
        optionalString(ctx.values, key) ?? (await ctx.readStoredSecret(key)) ?? undefined;
      // Whitespace-only (including a stored empty string) counts as absent: it must not
      // produce a header whose secret is immediately removed.
      const present = input !== undefined && input.trim() !== '';
      if (!present) {
        if (header.required !== false) {
          throw new AppError('INVALID_INPUT', `缺少 ${header.name} 的值`);
        }
        // 可选 header 留空 = 关闭该能力：不进 `headers`、请求不发送。上一次保存过
        // （或旧版本必填时写过）的 mcp 侧镜像要清掉，回滚靠 previousValue 还原。
        // Defensive: a same-name declaration that already set the header wins — a removal
        // must never undo a set for a name the server still references.
        if (header.name in effective) continue;
        const previousValue = await deps.secrets.getValue(secretName);
        if (previousValue !== null) {
          writes.push({ secretName, value: '', previousValue });
        }
        continue;
      }
      // 清单声明了凭据方案（如 `scheme: 'bearer'`）时只存裸凭据：用户可能自己粘了
      // `Bearer `，发送侧统一补前缀，避免出现 `Bearer Bearer x`。未声明的 header
      // （API key 等）与以前完全一样，值原样写入。顺带把旧记录里的前缀在下次更新时归一。
      const value = normalizeMcpHeaderValueForStorage(header.scheme, input);
      writes.push({ secretName, value, previousValue: await deps.secrets.getValue(secretName) });
      effective[header.name] = `secret:header:${header.name}`;
    }
    // Headers dropped by a template change lose their mcp-side secrets (restored on
    // rollback). The instance-side secret under `plugin:{scope}:instance:{id}:{key}`
    // keeps its stale value until the instance is deleted — PluginInstanceService
    // prefix-sweeps it there, and a later re-declaration of the header would
    // transparently pick it up again.
    for (const name of Object.keys(current?.headers ?? {})) {
      if (headers.some((header) => header.name === name)) continue;
      const secretName = headerSecretName(spec.serverId, name);
      writes.push({
        secretName,
        value: '',
        previousValue: await deps.secrets.getValue(secretName),
      });
    }
    return { writes, headers: effective };
  };

  const applySecretWrites = async (writes: McpSecretWrite[]): Promise<void> => {
    for (const write of writes) {
      if (write.value === '') {
        await deps.secrets.removeValue(write.secretName);
      } else {
        await deps.secrets.setValue(write.secretName, write.value);
      }
    }
  };

  const revertSecretWrites = async (writes: McpSecretWrite[]): Promise<void> => {
    for (const write of writes) {
      if (write.previousValue === null) {
        await deps.secrets.removeValue(write.secretName);
      } else {
        await deps.secrets.setValue(write.secretName, write.previousValue);
      }
    }
  };

  const buildServer = async (
    ctx: InstanceMaterializerContext,
    spec: McpTemplateSpec,
    url: string,
    keep: McpServer | undefined,
    effectiveHeaders: Record<string, string>,
  ): Promise<McpServer> => {
    const hasHeaders = Object.keys(effectiveHeaders).length > 0;
    const tier = mcpTierFor(await tierOf(ctx));
    const description = mcpDescriptionFor(await tierOf(ctx), spec.contribution?.description);
    const server = mcpServerSchema.parse({
      id: spec.serverId,
      name: spec.displayName,
      transport: 'http',
      url,
      enabled: keep?.enabled ?? true,
      // 编辑备注 / 手机号 / 凭据不是权限收紧：沿用用户对该 server 的免审批设置，
      // 否则每次保存都会把 autoApprove 重置为关，触发 mcpRevocationsBetween 撤销
      // 工具并中断使用该 server 的 Bot 的全部运行中任务（按 Bot 粒度）。
      autoApprove: keep?.autoApprove ?? false,
      auth: hasHeaders ? 'headers' : 'none',
      ...(hasHeaders ? { headers: effectiveHeaders } : {}),
      ...(spec.contribution?.kind === 'http' && spec.contribution.maxTools !== undefined
        ? { maxTools: spec.contribution.maxTools }
        : {}),
      source: { kind: 'instance', pluginId: ctx.pluginId, instanceId: ctx.instanceId },
      ...(tier !== undefined ? { tier } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    if (keep?.toolPolicies !== undefined) server.toolPolicies = keep.toolPolicies;
    return server;
  };

  /** Unpack / reuse the bundle and render this account's launch spec. */
  const mcpbLaunchFor = async (ctx: InstanceMaterializerContext, spec: McpTemplateSpec) => {
    const contribution = spec.contribution;
    if (contribution?.kind !== 'mcpb') {
      throw new AppError('INVALID_INPUT', '该插件的 MCP 模版不是内嵌 MCPB 包');
    }
    const file = mcpbFileOf(ctx, contribution);
    const info = await deps.mcpb.inspect(file);
    const launch = await deps.mcpb.prepareInstanceLaunch({
      filePath: file,
      values: await mcpbUserConfigOf(ctx, info.userConfigFields),
    });
    return { file, contribution, launch, fields: info.userConfigFields };
  };

  /** Mirror submitted sensitive user_config values to the mcp-side env secrets. */
  const mcpbWritesOf = async (
    ctx: InstanceMaterializerContext,
    spec: McpTemplateSpec,
    fields: readonly { key: string; sensitive: boolean }[],
  ): Promise<{ secretName: string; value: string; previousValue: string | null }[]> => {
    const writes: { secretName: string; value: string; previousValue: string | null }[] = [];
    for (const field of fields) {
      if (!field.sensitive) continue;
      const submitted = ctx.values[field.key];
      // Absent = keep the stored secret (update flow). A create with a required
      // sensitive field cannot reach here without a value (instance validation).
      if (submitted === undefined) continue;
      const secretName = mcpbEnvSecretName(spec.serverId, field.key);
      writes.push({
        secretName,
        value: String(submitted),
        previousValue: await deps.secrets.getValue(secretName),
      });
    }
    return writes;
  };

  const buildMcpbServer = async (
    ctx: InstanceMaterializerContext,
    spec: McpTemplateSpec,
    launch: Awaited<ReturnType<typeof mcpbLaunchFor>>['launch'],
    keep: McpServer | undefined,
  ): Promise<McpServer> => {
    const tier = mcpTierFor(await tierOf(ctx));
    const description = mcpDescriptionFor(await tierOf(ctx), spec.contribution?.description);
    const server = mcpServerSchema.parse({
      id: spec.serverId,
      name: spec.displayName,
      transport: 'stdio',
      command: launch.command,
      args: launch.args,
      // 宿主支持管理界面实例登录：插件据此在普通进程里隐藏发码 / 密码登录工具。
      env: {
        ...launch.env,
        [PLUGIN_INSTANCE_LOGIN_UI_ENV]: '1',
        [PLUGIN_INSTANCE_PASSWORD_LOGIN_UI_ENV]: '1',
      },
      enabled: keep?.enabled ?? true,
      // 同 buildServer：实例编辑不是权限收紧，保留用户设置的 autoApprove。
      autoApprove: keep?.autoApprove ?? false,
      auth: 'none',
      source: {
        kind: 'instance',
        pluginId: ctx.pluginId,
        instanceId: ctx.instanceId,
        mcpb: { name: launch.name, version: launch.version, sha256: launch.sha256 },
      },
      ...(tier !== undefined ? { tier } : {}),
      ...(description !== undefined ? { description } : {}),
    });
    if (keep?.toolPolicies !== undefined) server.toolPolicies = keep.toolPolicies;
    return server;
  };

  return {
    async create(ctx) {
      const spec = templateOf(ctx);
      if (spec.contribution?.kind === 'mcpb') {
        // Local bundled MCPB per account: unpack (once, shared) + render this account's
        // launch env, then register a stdio server just like a fixed MCPB projection.
        const { launch, fields } = await mcpbLaunchFor(ctx, spec);
        const writes = await mcpbWritesOf(ctx, spec, fields);
        const server = await buildMcpbServer(ctx, spec, launch, undefined);
        try {
          await applySecretWrites(writes);
          await appendServer(server);
        } catch (error) {
          await revertSecretWrites(writes);
          throw error;
        }
        autoEnable(spec.serverId, 'instance-create');
        return {
          title:
            optionalString(ctx.values, 'label') ??
            optionalString(ctx.values, 'note') ??
            ctx.manifest.name,
        };
      }
      const url = resolveUrl(spec, ctx, '');
      const plan = await headerPlanOf(ctx, spec, undefined);
      const server = await buildServer(ctx, spec, url, undefined, plan.headers);
      try {
        // Header secrets land before the settings flip (same shape as update); a
        // failure anywhere in this block restores every header secret to its
        // previous value — PluginInstanceService's own create compensation only
        // removes the instance-secret namespace, so the `mcp:{serverId}:header:*`
        // mirror is this materializer's responsibility.
        await applySecretWrites(plan.writes);
        // Read-modify-write section (one transaction — same discipline as McpProjector).
        await appendServer(server);
      } catch (error) {
        await revertSecretWrites(plan.writes);
        throw error;
      }
      // 配置完成即自动启用（连接 → 列工具 → 批准全部）：Bot 分配后立即可用，无需手动复核。
      autoEnable(spec.serverId, 'instance-create');
      return { title: optionalString(ctx.values, 'label') ?? ctx.manifest.name };
    },

    async update(ctx) {
      const spec = templateOf(ctx);
      const current = (await deps.settings.get()).mcpServers.find(
        (server) =>
          server.id === spec.serverId &&
          server.source?.kind === 'instance' &&
          server.source.instanceId === ctx.instanceId,
      );
      if (current === undefined) {
        // Defensive (the instance row owns this server); never silently re-create.
        throw new AppError('NOT_FOUND', 'MCP 服务实例不存在或已被移除');
      }
      if (spec.contribution?.kind === 'mcpb') {
        const { launch, fields } = await mcpbLaunchFor(ctx, spec);
        const writes = await mcpbWritesOf(ctx, spec, fields);
        const server = await buildMcpbServer(ctx, spec, launch, current);
        let settingsCommitted = false;
        try {
          await applySecretWrites(writes);
          const { previous, next } = await mutateServers((servers) =>
            servers.map((existing) => (existing.id === spec.serverId ? server : existing)),
          );
          settingsCommitted = true;
          await deps.revokeMcpServerChanges(previous.mcpServers, next.mcpServers);
        } catch (error) {
          // settings 已落盘时 revoke 失败不能再回滚 secrets（否则新 settings 引用旧值）。
          if (!settingsCommitted) await revertSecretWrites(writes);
          throw error;
        }
        await deps.mcp.closeServer(spec.serverId);
        autoEnable(spec.serverId, 'instance-update');
        return {
          title:
            optionalString(ctx.values, 'label') ??
            optionalString(ctx.values, 'note') ??
            ctx.manifest.name,
        };
      }
      const url = resolveUrl(spec, ctx, current.url ?? '');
      const plan = await headerPlanOf(ctx, spec, current);
      const server = await buildServer(ctx, spec, url, current, plan.headers);
      let settingsCommitted = false;
      try {
        // Secrets land before the settings flip; any failure inside this block
        // restores every header secret to its previous value (create has the same
        // shape — PluginInstanceService's own compensation only covers the instance
        // secret namespace, so the `mcp:{serverId}:header:*` mirror is reverted here).
        await applySecretWrites(plan.writes);
        const { previous, next } = await mutateServers((servers) =>
          servers.map((existing) => (existing.id === spec.serverId ? server : existing)),
        );
        settingsCommitted = true;
        await deps.revokeMcpServerChanges(previous.mcpServers, next.mcpServers);
      } catch (error) {
        // settings 已落盘时 revoke 失败不能再回滚 secrets（否则新 settings 引用旧值）。
        if (!settingsCommitted) await revertSecretWrites(plan.writes);
        throw error;
      }
      // Network side effect outside the section: drop the cached connection so the
      // next call reconnects with the new endpoint / credentials.
      await deps.mcp.closeServer(spec.serverId);
      // 凭据 / 端点刚换过：重连测试并重新批准全部待复核工具（含定义已变的），保持「配置
      // 完成即完整可用」。失败只记日志——工具保持锁定，手动复核仍然可用。
      autoEnable(spec.serverId, 'instance-update');
      return { title: optionalString(ctx.values, 'label') ?? ctx.manifest.name };
    },

    async remove(ctx) {
      const serverId = pluginServerId(ctx.pluginId, ctx.instanceId);
      // Mirrors `mcp.removeServer` / `McpProjector.#removeOne`, best effort — an
      // uninstall cascade must finish.
      let previousServers: readonly McpServer[] = [];
      try {
        const { previous, next } = await mutateServers((servers) =>
          servers.filter((server) => server.id !== serverId),
        );
        previousServers = previous.mcpServers;
        if (previousServers.some((server) => server.id === serverId)) {
          await deps.revokeMcpServerChanges(previousServers, next.mcpServers);
        }
      } catch (error) {
        deps.logger.warn(
          {
            instanceId: ctx.instanceId,
            error: error instanceof Error ? error.message : String(error),
          },
          'mcp instance removal: settings update failed',
        );
      }
      try {
        // Revokes tokens / clears `mcp:{id}:*` secrets (incl. header secrets) / drops
        // the connection row when one exists.
        await deps.disconnector.removeCustomServer(serverId);
      } catch (error) {
        deps.logger.warn(
          {
            instanceId: ctx.instanceId,
            error: error instanceof Error ? error.message : String(error),
          },
          'mcp instance removal: removeCustomServer failed',
        );
      }
      try {
        await deps.mcp.closeServer(serverId);
      } catch (error) {
        deps.logger.warn(
          {
            instanceId: ctx.instanceId,
            error: error instanceof Error ? error.message : String(error),
          },
          'mcp instance removal: closeServer failed',
        );
      }
      try {
        // Reference-counted: removes the extracted bundle only when the last instance
        // referencing it is gone (plugin-owned fixed MCPB servers keep their slot).
        await deps.mcpb.afterServerRemoved(previousServers, serverId);
      } catch (error) {
        deps.logger.warn(
          {
            instanceId: ctx.instanceId,
            error: error instanceof Error ? error.message : String(error),
          },
          'mcp instance removal: releasing bundled MCPB failed',
        );
      }
    },
  };
}

/**
 * Startup reconciliation (mirrors `reconcileMailInstanceRows`, DEV-065 shape): the
 * create flow's "instance row written, server landing failed" crash window leaves an
 * orphan instance row whose `settings.mcpServers` entry is gone — sweep it on boot.
 */
export async function reconcileMcpInstanceRows(
  instances: PluginInstanceService,
  settings: { get(): Promise<Settings> },
  logger: CoreLogger,
): Promise<void> {
  const present = new Set((await settings.get()).mcpServers.map((server) => server.id));
  for (const row of await instances.listKind('mcp')) {
    if (present.has(pluginServerId(row.pluginId, row.id))) continue;
    logger.info(
      { instanceId: row.id, pluginId: row.pluginId },
      'mcp instance reconciliation: removing orphan instance row',
    );
    void instances.delete(row.id).catch((error: unknown) => {
      logger.warn(
        { instanceId: row.id, error: error instanceof Error ? error.message : String(error) },
        'mcp instance reconciliation: orphan row cleanup failed',
      );
    });
  }
}
