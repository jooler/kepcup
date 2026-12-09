import {
  AppError,
  newId,
  type PluginField,
  type PluginFieldValue,
  type PluginInstanceKind,
  type PluginInstanceSummary,
  type PluginManifest,
} from '@kepcup/shared';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { Database } from '../data/types.js';
import { pluginServerId } from './ids.js';
import { capabilityKindOf } from './kinds.js';
import type { PluginRegistry } from './registry.js';
import type { PluginStore } from './store.js';

/**
 * Plugin instances (D105, todo/plugin-platform README §2.2 / §4.3): user-created
 * capability units (mailbox accounts first — mail lands P3). Non-sensitive values live
 * in `plugin_instances.config_json` — except for kinds whose materializer declares
 * `persistsConfig: false` (D152 ssh-host: the domain row `ssh_hosts` is the single
 * source of truth, config_json stays `{}`). Sensitive ones live in secrets under
 * `plugin:{pluginId|/ → :}:instance:{instanceId}:{fieldKey}`. Every mutation runs on the
 * PluginRegistry's mutex (injected reference — never a second lock), and deletes tear
 * domain data down through the kind's registered materializer BEFORE the row goes.
 */

// --- secret naming --------------------------------------------------------------

/**
 * Secret names allow only `[a-z0-9:_-]`, plugin ids contain `/`, `.` and `_`: the
 * `_u` / `_d` / `_s` escapes (every output `_` is always followed by its escape char,
 * so decoding is deterministic) keep the mapping injective and the names greppable.
 */
export function pluginSecretScope(pluginId: string): string {
  const encoded = pluginId.replaceAll('_', '_u').replaceAll('.', '_d').replaceAll('/', '_s');
  return `plugin:${encoded}`;
}

/** Secret names cap at 128 chars (SECRET_NAME_PATTERN); fail before any domain landing. */
function assertSecretNameFits(name: string): void {
  if (name.length > 128) {
    throw new AppError('INVALID_INPUT', '插件标识过长，无法安全保存敏感配置');
  }
}

export function pluginConfigSecretName(pluginId: string, key: string): string {
  const name = `${pluginSecretScope(pluginId)}:config:${key}`;
  assertSecretNameFits(name);
  return name;
}

export function pluginInstanceSecretName(
  pluginId: string,
  instanceId: string,
  key: string,
): string {
  const name = `${pluginSecretScope(pluginId)}:instance:${instanceId}:${key}`;
  assertSecretNameFits(name);
  return name;
}

// --- field value validation -------------------------------------------------------

export interface SplitFieldValues {
  /** Non-sensitive values → config_json. */
  nonSensitive: Record<string, PluginFieldValue>;
  /** Sensitive values → secrets (serialized when not already strings). */
  sensitive: Record<string, string>;
}

function isEmptyValue(value: PluginFieldValue | undefined): boolean {
  // Whitespace-only strings count as empty: the materializer trims header values, so a
  // stored `'   '` would otherwise show "已设置" in the form while nothing is sent.
  return (
    value === undefined ||
    (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0)
  );
}

function checkScalar(field: PluginField, value: unknown): void {
  if (typeof value === 'string') {
    const maxLength = field.maxLength ?? 10_000;
    if (value.length > maxLength) {
      throw new AppError('INVALID_INPUT', `${field.title} 过长（最多 ${maxLength} 个字符）`);
    }
    if (field.options !== undefined && !field.options.includes(value)) {
      throw new AppError('INVALID_INPUT', `${field.title} 只能是：${field.options.join(' / ')}`);
    }
    return;
  }
  if (typeof value === 'boolean') {
    if (field.type !== 'boolean') {
      throw new AppError('INVALID_INPUT', `${field.title} 只接受文本`);
    }
    return;
  }
  if (typeof value === 'number') {
    if (field.type !== 'number') throw new AppError('INVALID_INPUT', `${field.title} 只接受数字`);
    if (field.min !== undefined && value < field.min) {
      throw new AppError('INVALID_INPUT', `${field.title} 不能小于 ${field.min}`);
    }
    if (field.max !== undefined && value > field.max) {
      throw new AppError('INVALID_INPUT', `${field.title} 不能大于 ${field.max}`);
    }
    return;
  }
  throw new AppError('INVALID_INPUT', `${field.title} 的值类型不合法`);
}

/**
 * Validates submitted values against declared fields and splits them. Semantics shared
 * by plugin config and instances: unknown keys are rejected; a sensitive field absent
 * from the submission keeps its stored secret (`hasStoredSecret`); a required field must
 * resolve to a submitted value, a declared default, or (sensitive) a stored secret.
 */
export async function validatePluginFieldValues(
  fields: readonly PluginField[],
  submitted: Readonly<Record<string, PluginFieldValue>>,
  options: {
    hasStoredSecret: (key: string) => Promise<boolean>;
    /**
     * 更新路径且领域行持有非密字段（`InstanceMaterializer.persistsConfig === false`，
     * 如 ssh-host）时为 true：缺省的必填**非密**字段由 materializer 合并现有领域行后
     * 校验，通用层不报必填（`config_json` 里没有可回填的存量值）。敏感字段仍按
     * `hasStoredSecret` 判定。
     */
    allowMissingNonSensitive?: boolean;
  },
): Promise<SplitFieldValues> {
  const byKey = new Map(fields.map((field) => [field.key, field]));
  for (const key of Object.keys(submitted)) {
    if (!byKey.has(key)) throw new AppError('INVALID_INPUT', `未声明的配置项：${key}`);
  }
  const split: SplitFieldValues = { nonSensitive: {}, sensitive: {} };
  for (const field of fields) {
    const raw = submitted[field.key];
    if (isEmptyValue(raw)) {
      const satisfied =
        !field.required ||
        !isEmptyValue(field.default) ||
        (field.sensitive
          ? await options.hasStoredSecret(field.key)
          : options.allowMissingNonSensitive === true);
      if (!satisfied) {
        throw new AppError('INVALID_INPUT', `请填写必填配置项：${field.title}`);
      }
      continue;
    }
    if (field.multiple) {
      if (!Array.isArray(raw)) throw new AppError('INVALID_INPUT', `${field.title} 接受多个值`);
      for (const item of raw) checkScalar(field, item);
    } else {
      if (Array.isArray(raw)) throw new AppError('INVALID_INPUT', `${field.title} 只接受单个值`);
      checkScalar(field, raw);
    }
    if (field.sensitive) {
      split.sensitive[field.key] = typeof raw === 'string' ? raw : JSON.stringify(raw);
    } else {
      split.nonSensitive[field.key] = raw as PluginFieldValue;
    }
  }
  return split;
}

/**
 * The declared non-sensitive keys this round actually submitted, empty strings included
 * (`validatePluginFieldValues` drops empty values from `nonSensitive`, which is right for
 * config_json but hides an explicit "clear" from a domain-row materializer).
 */
function nonSensitiveSubmission(
  fields: readonly PluginField[],
  submitted: Readonly<Record<string, PluginFieldValue>>,
): Record<string, PluginFieldValue> {
  const values: Record<string, PluginFieldValue> = {};
  for (const field of fields) {
    if (field.sensitive) continue;
    const raw = submitted[field.key];
    if (raw === undefined) continue;
    values[field.key] = raw;
  }
  return values;
}

// --- store ------------------------------------------------------------------------

export interface PluginInstanceRow {
  id: string;
  pluginId: string;
  kind: PluginInstanceKind;
  title: string;
  configJson: string;
  createdAt: number;
  updatedAt: number;
}

interface InstanceDbRow {
  id: string;
  plugin_id: string;
  kind: string;
  title: string;
  config_json: string;
  created_at: number;
  updated_at: number;
}

function instanceFromRow(row: InstanceDbRow): PluginInstanceRow {
  return {
    id: row.id,
    pluginId: row.plugin_id,
    kind: row.kind as PluginInstanceKind,
    title: row.title,
    configJson: row.config_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class PluginInstanceStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async list(pluginId: string): Promise<PluginInstanceRow[]> {
    const rows = (await this.#db
      .prepare('select * from plugin_instances where plugin_id = ? order by created_at asc, id asc')
      .all(pluginId)) as InstanceDbRow[];
    return rows.map(instanceFromRow);
  }

  async listKind(kind: PluginInstanceKind): Promise<PluginInstanceRow[]> {
    const rows = (await this.#db
      .prepare('select * from plugin_instances where kind = ? order by created_at asc, id asc')
      .all(kind)) as InstanceDbRow[];
    return rows.map(instanceFromRow);
  }

  async get(id: string): Promise<PluginInstanceRow | null> {
    const row = (await this.#db.prepare('select * from plugin_instances where id = ?').get(id)) as
      InstanceDbRow | undefined;
    return row === undefined ? null : instanceFromRow(row);
  }

  async insert(row: PluginInstanceRow): Promise<void> {
    await this.#db
      .prepare(
        `insert into plugin_instances (id, plugin_id, kind, title, config_json, created_at, updated_at)
         values (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.id, row.pluginId, row.kind, row.title, row.configJson, row.createdAt, row.updatedAt);
  }

  async update(
    id: string,
    patch: { title?: string; configJson?: string; updatedAt: number },
  ): Promise<void> {
    const columns: string[] = ['updated_at = ?'];
    const values: Array<string | number> = [patch.updatedAt];
    if (patch.title !== undefined) {
      columns.push('title = ?');
      values.push(patch.title);
    }
    if (patch.configJson !== undefined) {
      columns.push('config_json = ?');
      values.push(patch.configJson);
    }
    await this.#db
      .prepare(`update plugin_instances set ${columns.join(', ')} where id = ?`)
      .run(...values, id);
  }

  async delete(id: string): Promise<void> {
    await this.#db.prepare('delete from plugin_instances where id = ?').run(id);
  }

  /**
   * Live instance count per instantiable kind (drives `PluginSummary.instanceCounts`).
   * D152: `ssh` counts live `ssh_hosts` rows under this plugin's `ssh-host` instances —
   * the host inventory is the truth, `plugin_instances.config_json` stays `{}`.
   */
  async countsOf(
    pluginId: string,
  ): Promise<{ mail: number; mcp: number; im: number; ssh: number }> {
    const rows = (await this.#db
      .prepare(
        "select kind, count(*) as n from plugin_instances where plugin_id = ? and kind in ('mail','mcp','im','ssh-host') group by kind",
      )
      .all(pluginId)) as Array<{ kind: string; n: number }>;
    const counts = { mail: 0, mcp: 0, im: 0, ssh: 0 };
    for (const row of rows) {
      if (row.kind === 'mail' || row.kind === 'mcp' || row.kind === 'im') counts[row.kind] = row.n;
    }
    const ssh = (await this.#db
      .prepare(
        `select count(*) as n from ssh_hosts
         where deleted_at is null
           and instance_id in (
             select id from plugin_instances where plugin_id = ? and kind = 'ssh-host'
           )`,
      )
      .get(pluginId)) as { n: number };
    counts.ssh = ssh.n;
    return counts;
  }
}

// --- materializer -------------------------------------------------------------------

export interface InstanceMaterializerContext {
  pluginId: string;
  instanceId: string;
  kind: PluginInstanceKind;
  title: string;
  /** The installed plugin's manifest (contribution locks / defaults live there). */
  manifest: PluginManifest;
  /** Submitted values (sensitive ones included — materializers land credentials). */
  values: Readonly<Record<string, PluginFieldValue>>;
  /**
   * Absolute installed plugin tree (absent only in old unit-test stubs). Local-code
   * templates (bundled MCPB) read their bundle from here.
   */
  pluginDir?: string | undefined;
  /**
   * Reads one of this instance's stored secrets (null = none). Update flows that
   * re-test a connection need the CURRENT credential when the form omitted it.
   * Keys listed in {@link clearedSecrets} already read as null: validation must see
   * the credential as about to be deleted.
   */
  readStoredSecret(key: string): Promise<string | null>;
  /**
   * D152: sensitive field keys this round explicitly deletes (`clearSecrets`). Empty on
   * create. The generic service removes those secrets AFTER the materializer succeeds;
   * a materializer re-checking conditional credentials must treat them as absent.
   * Optional so existing materializer fixtures stay source-compatible (the service
   * always passes it; undeclared = none).
   */
  clearedSecrets?: readonly string[];
}

export interface InstanceMaterializer {
  /**
   * D152: when false the non-sensitive values are NOT persisted in
   * `plugin_instances.config_json` (it stays `{}` on create AND update) — the domain
   * row is their single source of truth (ssh-host: `ssh_hosts`, 65 号文档 §5.5).
   * The materializer still receives this round's submitted non-sensitive values.
   * Defaults to true (config_json is the store for every other kind).
   */
  readonly persistsConfig?: boolean;
  /**
   * Land domain data for a NEW instance (the plugin_instances row and the instance
   * secrets ALREADY exist — a materializer may resolve credentials through secrets
   * while landing, e.g. before starting a session). NOTE: `values` carries
   * non-sensitive values as-is, but sensitive values arrive as STRINGS — numbers /
   * arrays were JSON.stringify'd on their way into secrets.
   */
  create(ctx: InstanceMaterializerContext): Promise<{ title?: string }>;
  /** Update domain data after an edit; may return a new title. */
  update(ctx: InstanceMaterializerContext): Promise<{ title?: string }>;
  /**
   * D152: runs AFTER this round's new secrets were written and explicit `clearSecrets`
   * removed, but BEFORE the instance row commit. `update()` runs before the secret
   * write (a materializer failure must leave secrets untouched), so a kind that keeps
   * live connections (ssh-host) uses this hook to invalidate sessions that could have
   * authenticated with the previous credential. Missing hook = no post-secret work.
   */
  afterSecretsWritten?(ctx: InstanceMaterializerContext): Promise<void>;
  /** Tear domain data down; MUST be idempotent (missing domain rows = success). */
  remove(ctx: {
    pluginId: string;
    instanceId: string;
    kind: PluginInstanceKind;
    title: string;
  }): Promise<void>;
}

// --- service --------------------------------------------------------------------------

export interface PluginInstanceServiceDeps {
  registry: PluginRegistry;
  pluginStore: PluginStore;
  store: PluginInstanceStore;
  secrets: {
    hasValue(name: string): Promise<boolean>;
    getValue(name: string): Promise<string | null>;
    setValue(name: string, value: string): Promise<void>;
    removeValue(name: string): Promise<void>;
    /** All stored secret names (prefix scans for instance-secret enumeration / cleanup). */
    names(): Promise<string[]>;
  };
  clock: Clock;
  logger: CoreLogger;
  events: { emit(name: 'plugins.changed', payload: { ids: string[] }): void };
  audit?: { recordSystem(action: string, detail: Record<string, unknown>): unknown } | undefined;
}

export class PluginInstanceService {
  readonly #deps: PluginInstanceServiceDeps;
  readonly #materializers = new Map<PluginInstanceKind, InstanceMaterializer>();

  constructor(deps: PluginInstanceServiceDeps) {
    this.#deps = deps;
  }

  /** One materializer per instantiable kind; mail landed P3, custom-mcp lands P4-M2. */
  registerMaterializer(kind: PluginInstanceKind, materializer: InstanceMaterializer): void {
    if (!capabilityKindOf(kind).hasInstances) {
      throw new AppError('PLUGIN_INVALID', `能力类型 ${kind} 不支持实例`);
    }
    this.#materializers.set(kind, materializer);
  }

  /** Unknown / uninstalled plugin → []（卸载后界面残留调用幂等返回空，不报错）。 */
  async list(pluginId: string): Promise<PluginInstanceSummary[]> {
    const rows: PluginInstanceSummary[] = [];
    for (const row of await this.#deps.store.list(pluginId)) {
      rows.push(await this.#summaryOf(row));
    }
    return rows;
  }

  /** One kind's rows across all plugins (P3: the mail startup reconciliation). */
  async listKind(kind: PluginInstanceKind): Promise<PluginInstanceRow[]> {
    return await this.#deps.store.listKind(kind);
  }

  /**
   * Owning plugin of one instance (mail's password / poll-bounds resolution and the
   * mail→plugin decoration in start.ts read through this). Null = no such instance.
   */
  async ownerOf(
    instanceId: string,
  ): Promise<{ pluginId: string; kind: PluginInstanceKind } | null> {
    const row = await this.#deps.store.get(instanceId);
    return row === null ? null : { pluginId: row.pluginId, kind: row.kind };
  }

  /**
   * 读取实例已存敏感字段（D-实例登录动作：编辑场景表单不回传 secret，登录前用
   * 已存值补齐）。只读；值不落日志、不进摘要。
   */
  async readStoredSecret(
    pluginId: string,
    instanceId: string,
    key: string,
  ): Promise<string | null> {
    return await this.#deps.secrets.getValue(pluginInstanceSecretName(pluginId, instanceId, key));
  }

  create(
    pluginId: string,
    values: Readonly<Record<string, PluginFieldValue>>,
    kindHint?: PluginInstanceKind,
  ): Promise<PluginInstanceSummary> {
    return this.#deps.registry.runExclusive(() => this.#createLocked(pluginId, values, kindHint));
  }

  async #createLocked(
    pluginId: string,
    values: Readonly<Record<string, PluginFieldValue>>,
    kindHint: PluginInstanceKind | undefined,
  ): Promise<PluginInstanceSummary> {
    const { row, manifest } = await this.#pluginForInstances(pluginId);
    const kind = this.#resolveKind(manifest.instances ?? [], kindHint);
    const materializer = this.#materializerOf(kind);
    // D152: ssh-host owns its non-sensitive values in `ssh_hosts` — config_json stays
    // `{}` by KIND (fail closed even if a materializer forgot to declare it).
    const persistsConfig = kind !== 'ssh-host' && materializer.persistsConfig !== false;
    const fields = capabilityKindOf(kind).instanceFields(manifest);
    const split = await validatePluginFieldValues(fields, values, {
      hasStoredSecret: async () => false,
    });
    const now = this.#deps.clock.now();
    const instanceId = newId('pli');
    await this.#deps.store.insert({
      id: instanceId,
      pluginId,
      kind,
      title: row.id,
      // D152: a domain-row kind (ssh-host) leaves config_json empty — single source.
      configJson: persistsConfig ? JSON.stringify(split.nonSensitive) : '{}',
      createdAt: now,
      updatedAt: now,
    });
    // Secrets land BEFORE the materializer: landing may need them resolvable through
    // secrets (the mail materializer starts a session that reads the password back).
    // One try covers secrets + materializer + title write: a failure anywhere tears the
    // domain row down FIRST (best effort — the materializer may have landed data before
    // failing), then the secrets and the instance row, so no live orphan can survive.
    try {
      await this.#writeInstanceSecrets(pluginId, instanceId, split.sensitive);
      const instance = (await this.#deps.store.get(instanceId))!;
      const result = await materializer.create({
        pluginId,
        instanceId,
        kind,
        title: instance.title,
        manifest,
        values: { ...split.nonSensitive, ...split.sensitive },
        pluginDir: (await this.#deps.registry.pluginDirOf(pluginId)) ?? undefined,
        readStoredSecret: async (key) =>
          this.#deps.secrets.getValue(pluginInstanceSecretName(pluginId, instanceId, key)),
        clearedSecrets: [],
      });
      if (result.title !== undefined && result.title !== instance.title) {
        await this.#deps.store.update(instanceId, { title: result.title, updatedAt: now });
      }
    } catch (error) {
      const current = await this.#deps.store.get(instanceId);
      try {
        await materializer.remove({
          pluginId,
          instanceId,
          kind,
          title: current?.title ?? pluginId,
        });
      } catch (teardownError) {
        this.#deps.logger.warn(
          {
            pluginId,
            instanceId,
            error: teardownError instanceof Error ? teardownError.message : String(teardownError),
          },
          'plugin instance create compensation: materializer remove failed (continuing)',
        );
      }
      await this.#removeInstanceSecrets(pluginId, instanceId);
      await this.#deps.store.delete(instanceId);
      throw error;
    }
    this.#deps.audit?.recordSystem('plugin_instance_create', { pluginId, instanceId, kind });
    this.#deps.events.emit('plugins.changed', { ids: [pluginId] });
    return this.#summaryOf((await this.#deps.store.get(instanceId))!);
  }

  update(
    id: string,
    values: Readonly<Record<string, PluginFieldValue>>,
    options: { clearSecrets?: readonly string[] } = {},
  ): Promise<PluginInstanceSummary> {
    return this.#deps.registry.runExclusive(() => this.#updateLocked(id, values, options));
  }

  async #updateLocked(
    id: string,
    values: Readonly<Record<string, PluginFieldValue>>,
    options: { clearSecrets?: readonly string[] } = {},
  ): Promise<PluginInstanceSummary> {
    const instance = await this.#deps.store.get(id);
    if (instance === null) throw new AppError('NOT_FOUND', `没有这个实例：${id}`);
    const manifest = await this.#deps.registry.manifestOf(instance.pluginId);
    if (manifest === null) {
      throw new AppError('PLUGIN_INVALID', '插件内容不可读，无法修改实例');
    }
    const fields = capabilityKindOf(instance.kind).instanceFields(manifest);
    const materializer = this.#materializers.get(instance.kind);
    // D152 fail closed: ssh-host may never fall back to config_json — without its
    // materializer there is nowhere legitimate for the edit to land.
    if (instance.kind === 'ssh-host' && materializer === undefined) {
      throw new AppError('PLUGIN_INVALID', 'SSH 主机实例的存储未就绪，无法修改');
    }
    // D152: `persistsConfig` is forced off BY KIND for ssh-host (a materializer that
    // forgets to declare it can never silently land connection fields in config_json).
    const persistsConfig = instance.kind !== 'ssh-host' && materializer?.persistsConfig !== false;
    // D152 explicit clear: only declared sensitive fields; a submitted value for the
    // same key is ambiguous and refused (the intent cannot be both "set" and "delete").
    const byKey = new Map(fields.map((field) => [field.key, field]));
    const clearSecrets = [...new Set(options.clearSecrets ?? [])];
    for (const key of clearSecrets) {
      const field = byKey.get(key);
      if (field === undefined || !field.sensitive) {
        throw new AppError('INVALID_INPUT', `不能清除未声明的敏感字段：${key}`);
      }
      if (!isEmptyValue(values[key])) {
        throw new AppError('INVALID_INPUT', `字段 ${field.title} 不能同时提交新值并要求清除`);
      }
    }
    const cleared = new Set(clearSecrets);
    const split = await validatePluginFieldValues(fields, values, {
      hasStoredSecret: async (key) =>
        cleared.has(key)
          ? false
          : this.#deps.secrets.hasValue(
              pluginInstanceSecretName(instance.pluginId, instance.id, key),
            ),
      ...(persistsConfig ? {} : { allowMissingNonSensitive: true }),
    });
    // Materializer FIRST (same ordering as update has always had): a failure leaves the
    // stored row and secrets exactly as they were — no compensation window. (Create is
    // the mirror image: secrets precede the materializer there, see #createLocked.)
    const merged = { ...this.#storedValues(instance), ...split.nonSensitive };
    const now = this.#deps.clock.now();
    let title = instance.title;
    let materializerCtx: InstanceMaterializerContext | null = null;
    if (materializer !== undefined) {
      materializerCtx = {
        pluginId: instance.pluginId,
        instanceId: instance.id,
        kind: instance.kind,
        title: instance.title,
        manifest,
        // `persistsConfig: false`: hand over THIS round's submitted non-sensitive values
        // as-is — including explicit empty strings, so the materializer can tell
        // "omitted (keep)" from "cleared" (tags / notes / default_shell).
        values: {
          ...(persistsConfig ? merged : nonSensitiveSubmission(fields, values)),
          ...split.sensitive,
        },
        pluginDir: (await this.#deps.registry.pluginDirOf(instance.pluginId)) ?? undefined,
        readStoredSecret: async (key) =>
          cleared.has(key)
            ? null
            : this.#deps.secrets.getValue(
                pluginInstanceSecretName(instance.pluginId, instance.id, key),
              ),
        clearedSecrets: clearSecrets,
      };
      const result = await materializer.update(materializerCtx);
      if (result.title !== undefined) title = result.title;
    }
    // D152: only after the materializer accepted the edit — write this round's new
    // secrets, then delete the explicitly cleared keys (idempotent), then commit the row
    // (title / config). A materializer failure above leaves every secret untouched.
    await this.#writeInstanceSecrets(instance.pluginId, instance.id, split.sensitive);
    for (const key of clearSecrets) {
      await this.#deps.secrets.removeValue(
        pluginInstanceSecretName(instance.pluginId, instance.id, key),
      );
    }
    // D152 update-race closeout: the hook sees the NEW secrets already in place, so a
    // connection established with the previous credential can be invalidated here.
    if (materializer?.afterSecretsWritten !== undefined && materializerCtx !== null) {
      await materializer.afterSecretsWritten(materializerCtx);
    }
    await this.#deps.store.update(id, {
      ...(title !== instance.title ? { title } : {}),
      // `persistsConfig: false`: keep config_json at `{}` — the domain row is the truth.
      ...(persistsConfig ? { configJson: JSON.stringify(merged) } : {}),
      updatedAt: now,
    });
    this.#deps.audit?.recordSystem('plugin_instance_update', {
      pluginId: instance.pluginId,
      instanceId: instance.id,
      kind: instance.kind,
    });
    this.#deps.events.emit('plugins.changed', { ids: [instance.pluginId] });
    return this.#summaryOf((await this.#deps.store.get(id))!);
  }

  delete(id: string): Promise<void> {
    return this.#deps.registry.runExclusive(() => this.#deleteLocked(id, false));
  }

  async #deleteLocked(id: string, bestEffort: boolean): Promise<void> {
    const instance = await this.#deps.store.get(id);
    if (instance === null) return;
    const materializer = this.#materializers.get(instance.kind);
    if (materializer !== undefined) {
      try {
        await materializer.remove({
          pluginId: instance.pluginId,
          instanceId: instance.id,
          kind: instance.kind,
          title: instance.title,
        });
      } catch (error) {
        // Direct deletes surface the failure (retryable); the uninstall cascade only
        // logs — uninstall must complete either way.
        if (!bestEffort) throw error;
        this.#deps.logger.warn(
          {
            pluginId: instance.pluginId,
            instanceId: instance.id,
            error: error instanceof Error ? error.message : String(error),
          },
          'plugin instance teardown: materializer remove failed (continuing)',
        );
      }
    }
    await this.#removeInstanceSecrets(instance.pluginId, instance.id);
    await this.#deps.store.delete(instance.id);
    this.#deps.audit?.recordSystem('plugin_instance_delete', {
      pluginId: instance.pluginId,
      instanceId: instance.id,
      kind: instance.kind,
    });
    if (!bestEffort) this.#deps.events.emit('plugins.changed', { ids: [instance.pluginId] });
  }

  /**
   * Registry uninstall hook (README §2.2: 卸载 = 级联删除全部实例): materializer teardown
   * first (idempotent, best effort), then the rows; FK CASCADE covers the rest.
   */
  async deleteAllOf(pluginId: string): Promise<void> {
    const instances = await this.#deps.store.list(pluginId);
    if (instances.length === 0) return;
    for (const instance of instances) {
      await this.#deleteLocked(instance.id, true);
    }
    this.#deps.events.emit('plugins.changed', { ids: [pluginId] });
  }

  // --- internals -----------------------------------------------------------------

  async #pluginForInstances(pluginId: string): Promise<{
    row: { id: string };
    manifest: NonNullable<Awaited<ReturnType<PluginRegistry['manifestOf']>>>;
  }> {
    const row = await this.#deps.pluginStore.get(pluginId);
    // 注意：builtin 只读目录插件（D124 P4）在这里与未知插件同待遇（NOT_FOUND）——
    // `plugin_instances.plugin_id` 外键引用 `plugins(id)`（0056/0075），而 D104 内置
    // 插件不入该表，实例行无处挂靠。builtin 数据包的完整实例面（凭据 / 测试连接）
    // 走市场安装路径（用户实际分发渠道）；builtin 来源只承担条目投影与 Bot 勾选校验。
    if (row === null) throw new AppError('NOT_FOUND', `没有已安装的插件：${pluginId}`);
    if (row.state !== 'installed') {
      throw new AppError('INVALID_INPUT', `插件当前状态（${row.state}）不允许添加实例`);
    }
    if (!row.enabled) throw new AppError('INVALID_INPUT', '插件已停用，请先启用再添加实例');
    const manifest = await this.#deps.registry.manifestOf(pluginId);
    if (manifest === null) {
      throw new AppError('PLUGIN_INVALID', '插件内容不可读，无法管理实例');
    }
    return { row, manifest };
  }

  #resolveKind(
    declared: readonly PluginInstanceKind[],
    hint: PluginInstanceKind | undefined,
  ): PluginInstanceKind {
    if (declared.length === 0) {
      throw new AppError('INVALID_INPUT', '该插件没有声明可添加的实例能力');
    }
    const kind = hint ?? (declared.length === 1 ? declared[0]! : undefined);
    if (kind === undefined) {
      throw new AppError('INVALID_INPUT', '该插件提供多种实例能力，请指定类型');
    }
    if (!declared.includes(kind)) {
      throw new AppError('INVALID_INPUT', `该插件不提供 ${kind} 实例`);
    }
    return kind;
  }

  #materializerOf(kind: PluginInstanceKind): InstanceMaterializer {
    const adapter = capabilityKindOf(kind);
    if (!adapter.hasInstances) {
      throw new AppError('PLUGIN_INVALID', `能力类型 ${kind} 不支持实例`);
    }
    const materializer = this.#materializers.get(kind);
    if (materializer === undefined) {
      // mcp (custom servers) lands in P4-M2 — until then create stops here.
      throw new AppError('INVALID_INPUT', '该能力类型的实例创建尚未在本版本开放');
    }
    return materializer;
  }

  #storedValues(instance: PluginInstanceRow): Record<string, PluginFieldValue> {
    try {
      return JSON.parse(instance.configJson) as Record<string, PluginFieldValue>;
    } catch {
      return {};
    }
  }

  async #writeInstanceSecrets(
    pluginId: string,
    instanceId: string,
    sensitive: Record<string, string>,
  ): Promise<void> {
    for (const [key, value] of Object.entries(sensitive)) {
      await this.#deps.secrets.setValue(pluginInstanceSecretName(pluginId, instanceId, key), value);
    }
  }

  /**
   * Stored secret keys of one instance, discovered by PREFIX SCAN over the secrets
   * table (not by the declared field set): a manifest update that renames or drops a
   * field can never strand a secret, and cleanup enumerates exactly what exists.
   */
  async #storedInstanceSecretKeys(pluginId: string, instanceId: string): Promise<string[]> {
    const prefix = `${pluginSecretScope(pluginId)}:instance:${instanceId}:`;
    return (await this.#deps.secrets.names())
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length))
      .sort();
  }

  async #removeInstanceSecrets(pluginId: string, instanceId: string): Promise<void> {
    const prefix = `${pluginSecretScope(pluginId)}:instance:${instanceId}:`;
    for (const name of await this.#deps.secrets.names()) {
      if (name.startsWith(prefix)) await this.#deps.secrets.removeValue(name);
    }
  }

  async #summaryOf(instance: PluginInstanceRow): Promise<PluginInstanceSummary> {
    const storedSensitiveKeys = await this.#storedInstanceSecretKeys(
      instance.pluginId,
      instance.id,
    );
    return {
      id: instance.id,
      pluginId: instance.pluginId,
      kind: instance.kind,
      title: instance.title,
      values: this.#storedValues(instance),
      storedSensitiveKeys,
      // P4-M2：mcp 实例的授权勾选以 server id 为键（`mcp_server_ids`），由 core 派生，
      // 渲染端不复刻哈希逻辑。
      ...(instance.kind === 'mcp'
        ? { serverId: pluginServerId(instance.pluginId, instance.id) }
        : {}),
      createdAt: instance.createdAt,
      updatedAt: instance.updatedAt,
    };
  }
}
