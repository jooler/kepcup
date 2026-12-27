import type {
  CapabilityModelEntry,
  PluginContributionKind,
  PluginConsentConnector,
  PluginConsentIm,
  PluginConsentMail,
  PluginConsentMcp,
  PluginConsentSkill,
  PluginField,
  PluginInstanceKind,
  PluginManifest,
} from '@kepcup/shared';
import {
  capabilityModelEntrySchema,
  mcpHeaderFieldKey,
  pluginConnectorContributionSchema,
  pluginImContributionSchema,
  pluginMailContributionSchema,
  pluginMcpContributionSchema,
  pluginSkillContributionSchema,
} from '@kepcup/shared';
import { MEDIA_ENGINES } from '../media/engines.js';
import type { ConsentItems } from './permissions.js';
import type { PluginProjector, PluginProjectorsDeps, ProjectedKind } from './projectors/index.js';
import { NoopProjector } from './projectors/noop.js';
import { CapabilityModelsProjector } from './projectors/capability-models.js';
import { ConnectorsProjector } from './projectors/connectors.js';
import { ImProjector } from './projectors/im.js';
import { MailProjector } from './projectors/mail.js';
import { McpProjector } from './projectors/mcp.js';
import { SkillsProjector } from './projectors/skills.js';

import { z, type ZodType } from 'zod';

/**
 * Capability kind registry (D105, todo/plugin-platform README §2.1): the single place a
 * contribution kind is described. Projector order, manifest contribution presence, the
 * consent-item mapping and summary count keys all DERIVE from {@link CAPABILITY_KINDS} —
 * adding a capability kind means registering one adapter here (plus the additive shared
 * schema fields), never editing the registry or the projectors barrel.
 *
 * Instance landing (`materializer`) is registered per-core on the PluginInstanceService
 * (`instances.ts#registerMaterializer`) — adapters only declare that instances exist
 * (`hasInstances`) and the kind's built-in form fields.
 */

/** One consent entry of any kind — the union the inspect output arrays hold. */
export type ConsentItem =
  | PluginConsentSkill
  | PluginConsentConnector
  | PluginConsentMcp
  | PluginConsentMail
  | PluginConsentIm
  | CapabilityModelEntry;

/**
 * Where this kind's items live in `ConsentItems` (plural keys of the fixed shared
 * contracts). `'capabilityModels'` exists only in ConsentItems — `PluginSummary['counts']`
 * keeps its five fixed keys (D124 entries surface via `plugins.listCapabilityEntries`,
 * not the plugin-card count badges).
 */
export type CapabilityConsentKey =
  'skills' | 'connectors' | 'mcp' | 'mail' | 'im' | 'capabilityModels' | 'sshHosts';

export interface CapabilityKindAdapter {
  readonly kind: ProjectedKind;
  /** Schema of ONE entry of the manifest's `contributions[kind]` array (shared source). */
  readonly contributionSchema: ZodType;
  /** Consent output / summary counts key (fixed shared contracts). */
  readonly consentKey: CapabilityConsentKey;
  /** Can users create instances of this kind on the plugin card? */
  readonly hasInstances: boolean;
  /**
   * The FULL instance form field list for one plugin: kind built-ins first, then the
   * manifest's declared `instanceFields` (mail, P3). Non-instantiable kinds return [].
   * This is the single source shared by instance-value validation
   * (`PluginInstanceService`) and the `PluginSummary.instanceFields` safe projection.
   */
  instanceFields(manifest: PluginManifest): PluginField[];
  /** Manifest-level: does this manifest carry contributions of this kind? */
  hasContribution(manifest: PluginManifest): boolean;
  /**
   * Maps one projector inspection's items to this kind's consent entries (the projector
   * owns the file reads; the adapter owns what the consent card gets).
   */
  consentItems(inspection: { items: unknown }): ConsentItem[];
  /** The projection engine of this kind (one per registry wiring). */
  createProjector(deps: PluginProjectorsDeps): PluginProjector;
}

function defineCapabilityKind(adapter: CapabilityKindAdapter): CapabilityKindAdapter {
  return adapter;
}

/**
 * D124：能力模型条目 kind 适配器（60 号文档 §1/§2）——固定契约具名常量
 * （todo/capability-model-plugins/README.md「固定契约」），投影顺序末位，
 * 卸载 / 回滚反序。条目 = 纯数据声明，绑定第一方引擎（安装期
 * PLUGIN_ENGINE_UNKNOWN 校验）；实例 = 厂商账号（materializer 落地）。
 */
export const capabilityModelKind: CapabilityKindAdapter = defineCapabilityKind({
  kind: 'capability-model',
  contributionSchema: capabilityModelEntrySchema,
  consentKey: 'capabilityModels',
  hasInstances: true,
  instanceFields: capabilityModelInstanceFields,
  hasContribution: (manifest) => (manifest.contributions.capabilityModels ?? []).length > 0,
  consentItems: (inspection) => inspection.items as ConsentItem[],
  createProjector: () => new CapabilityModelsProjector(),
});

/**
 * D152：SSH 主机实例 kind 适配器（65 号文档 §5.2）——官方插件 `io.kepcup/ssh-ops`
 * 只声明 `instances: ['ssh-host']`，表单字段与落库全部在 core：非密连接字段进
 * `ssh_hosts`（`config_json` 恒 `{}`），密钥只进 `SecretsService`。主机不是贡献，
 * 不进 `plugin_items` 账本，所以投影器是空实现（NoopProjector）。
 */
export const sshHostKind: CapabilityKindAdapter = defineCapabilityKind({
  kind: 'ssh-host',
  contributionSchema: z.never(),
  consentKey: 'sshHosts',
  hasInstances: true,
  instanceFields: sshHostInstanceFields,
  hasContribution: () => false,
  consentItems: () => [],
  createProjector: () => new NoopProjector('ssh-host'),
});

/**
 * The registry, in projection order (skills and MCP first, then connectors and mail;
 * uninstall / rollback reverse it). Coverage tests derive from this array.
 */
export const CAPABILITY_KINDS: readonly CapabilityKindAdapter[] = [
  defineCapabilityKind({
    kind: 'skill',
    contributionSchema: pluginSkillContributionSchema,
    consentKey: 'skills',
    hasInstances: false,
    instanceFields: () => [],
    hasContribution: (manifest) => manifest.contributions.skills.length > 0,
    consentItems: (inspection) => inspection.items as ConsentItem[],
    createProjector: (deps) => new SkillsProjector(deps.skills),
  }),
  defineCapabilityKind({
    kind: 'mcp',
    contributionSchema: pluginMcpContributionSchema,
    consentKey: 'mcp',
    hasInstances: true,
    instanceFields: mcpInstanceFields,
    hasContribution: (manifest) => manifest.contributions.mcp.length > 0,
    consentItems: (inspection) => inspection.items as ConsentItem[],
    createProjector: (d) => new McpProjector(d.mcp),
  }),
  defineCapabilityKind({
    kind: 'connector',
    contributionSchema: pluginConnectorContributionSchema,
    consentKey: 'connectors',
    hasInstances: false,
    instanceFields: () => [],
    hasContribution: (manifest) => manifest.contributions.connectors.length > 0,
    consentItems: (inspection) => inspection.items as ConsentItem[],
    createProjector: (deps) => new ConnectorsProjector(deps.connectors),
  }),
  defineCapabilityKind({
    kind: 'mail',
    contributionSchema: pluginMailContributionSchema,
    consentKey: 'mail',
    hasInstances: true,
    instanceFields: mailInstanceFields,
    hasContribution: (manifest) => manifest.contributions.mail.length > 0,
    consentItems: (inspection) => inspection.items as ConsentItem[],
    createProjector: () => new MailProjector(),
  }),
  defineCapabilityKind({
    kind: 'im',
    contributionSchema: pluginImContributionSchema,
    consentKey: 'im',
    hasInstances: true,
    instanceFields: imInstanceFields,
    hasContribution: (manifest) => manifest.contributions.im.length > 0,
    consentItems: (inspection) => inspection.items as ConsentItem[],
    createProjector: () => new ImProjector(),
  }),
  capabilityModelKind,
  sshHostKind,
] satisfies readonly CapabilityKindAdapter[];

/**
 * Mail instance form fields (P3, todo/plugin-platform P3-mail.md §3.1): the kind's
 * built-ins (address / username / password) come first; a GENERIC contribution
 * (hosts declared empty) appends the six endpoint fields as required per-instance
 * entries, a VENDOR one locks its endpoints (never form fields); the manifest's
 * `instanceFields` append last (dup / builtin-key clashes are rejected by the schema).
 * Titles are core-derived zh text — the same posture as every other core-derived
 * user-facing string (P1 review disposition P1-6).
 */
function mailInstanceFields(manifest: PluginManifest): PluginField[] {
  const contribution = manifest.contributions.mail[0];
  const fields: PluginField[] = [
    {
      key: 'address',
      type: 'string',
      title: '邮箱地址',
      description: '',
      required: true,
      sensitive: false,
      masked: false,
      multiple: false,
    },
    {
      key: 'username',
      type: 'string',
      title: '登录用户名',
      description: '不填则使用邮箱地址',
      required: false,
      sensitive: false,
      masked: false,
      multiple: false,
    },
    {
      key: 'password',
      type: 'string',
      title: '授权码',
      description:
        '在邮箱服务商设置里生成的授权码，不是网页登录密码。如果不知道如何获取授权码，可以向任意数字员工咨询。',
      required: true,
      sensitive: true,
      masked: false,
      multiple: false,
    },
  ];
  if (contribution !== undefined && contribution.imap.host === '') {
    fields.push(
      {
        key: 'imapHost',
        type: 'string',
        title: '收信服务器',
        description: '例如 imap.example.com',
        required: true,
        sensitive: false,
        masked: false,
        multiple: false,
      },
      {
        key: 'imapPort',
        type: 'number',
        title: '收信端口',
        description: '通常是 993',
        required: true,
        sensitive: false,
        masked: false,
        multiple: false,
      },
      {
        key: 'imapSecure',
        type: 'string',
        title: '收信加密方式',
        description: '填 ssl 或 starttls，通常 ssl',
        required: true,
        sensitive: false,
        masked: false,
        multiple: false,
      },
      {
        key: 'smtpHost',
        type: 'string',
        title: '发信服务器',
        description: '例如 smtp.example.com',
        required: true,
        sensitive: false,
        masked: false,
        multiple: false,
      },
      {
        key: 'smtpPort',
        type: 'number',
        title: '发信端口',
        description: '通常是 465',
        required: true,
        sensitive: false,
        masked: false,
        multiple: false,
      },
      {
        key: 'smtpSecure',
        type: 'string',
        title: '发信加密方式',
        description: '填 ssl 或 starttls，通常 ssl',
        required: true,
        sensitive: false,
        masked: false,
        multiple: false,
      },
    );
  }
  fields.push(...(contribution?.instanceFields ?? []));
  return fields;
}

/**
 * IM instance form fields (D107, 54 号文档 §2)：`qrcode` 建号（首发）没有表单——
 * token 走扫码确认（core 内存 pending → secrets），内置字段为空；`secret` 建号
 * （wecom-app 等后置插件）由清单声明 sensitive 字段作为密钥，内置 `bot_token`
 * 只为 secret 插件保留兜底。manifest 的 `instanceFields` 追加在后（schema 已查重
 * 并拒绝与内置键冲突）。
 */
function imInstanceFields(manifest: PluginManifest): PluginField[] {
  const contribution = manifest.contributions.im[0];
  const fields: PluginField[] = [];
  if (contribution !== undefined && contribution.setup === 'secret') {
    fields.push({
      key: 'bot_token',
      type: 'string',
      title: 'Bot 凭据',
      description: '由 IM 服务商颁发的 Bot 访问凭据',
      required: true,
      sensitive: true,
      masked: false,
      multiple: false,
    });
  }
  fields.push(...(contribution?.instanceFields ?? []));
  return fields;
}

/**
 * MCP instance form fields (P4-M2): built-ins come first — `label` (optional display
 * name) plus the generic-template `url` (required, only when the http template declares
 * `url: ''`); each locked header template contributes a sensitive value field (required
 * unless the template declares `required: false`; the header value never lives in the
 * manifest) — EXCEPT fixed-value headers (`value`), which have no field and are always
 * sent; the manifest's `instanceFields` append
 * last (dup / builtin-key clashes are rejected by the schema). A manifest without
 * `instances: ['mcp']` has no instance form (fixed-projection contributions only).
 * Titles are core-derived zh text — the same posture as every other core-derived
 * user-facing string (P1 review disposition P1-6).
 */
function mcpInstanceFields(manifest: PluginManifest): PluginField[] {
  if (manifest.instances?.includes('mcp') !== true) return [];
  const contribution = manifest.contributions.mcp[0];
  const fields: PluginField[] = [
    {
      key: 'label',
      type: 'string',
      title: '备注名',
      description: '选填，默认使用插件名；多个账号时建议填写便于区分',
      required: false,
      sensitive: false,
      masked: false,
      multiple: false,
    },
  ];
  if (contribution === undefined) {
    fields.push({
      key: 'url',
      type: 'string',
      title: 'MCP 服务地址',
      description: 'https:// 开头的公网 MCP 端点地址',
      required: true,
      sensitive: false,
      masked: false,
      multiple: false,
    });
    return fields;
  }
  if (contribution.kind === 'mcpb') {
    // Template mode: the bundled local server's per-account form is the manifest's
    // instanceFields (the host reads the same keys when rendering the launch env).
    fields.push(...(contribution.instanceFields ?? []));
    return fields;
  }
  if (contribution.url === '') {
    fields.push({
      key: 'url',
      type: 'string',
      title: 'MCP 服务地址',
      description: 'https:// 开头的公网 MCP 端点地址',
      required: true,
      // A URL can itself be the credential (vendor plugins set `urlSensitive`).
      sensitive: contribution.urlSensitive === true,
      masked: false,
      multiple: false,
    });
  }
  for (const header of contribution.headers ?? []) {
    // 固定值 header（`value`）由清单给出、恒定发送：不生成实例表单字段。
    if (header.value !== undefined) continue;
    fields.push({
      key: mcpHeaderFieldKey(header),
      type: 'string',
      title: header.title ?? header.name,
      // 声明了凭据方案（如 `scheme: 'bearer'`）的 header 由插件补前缀，用户只粘裸凭据。
      description:
        header.description ??
        (header.scheme === 'bearer'
          ? `${header.name} 请求头的值：粘贴服务商发放的 token 即可，Bearer 前缀由插件自动补`
          : `${header.name} 请求头的值，按服务商要求整值粘贴（要 Bearer 前缀就连前缀一起写，如 Bearer <token>）`),
      required: header.required !== false,
      sensitive: true,
      masked: false,
      multiple: false,
    });
  }
  fields.push(...(contribution.instanceFields ?? []));
  return fields;
}

/**
 * Capability-model instance form fields (D124, 60 号文档 §2)：实例 = 厂商账号，
 * 凭据表单由引擎声明——该插件条目 `engine` 并集对应的 `MEDIA_ENGINES[engine].
 * credentialFields` 去重（保序：条目声明序；同名键以首个引擎的声明为准）。
 * 引擎在安装期已校验（PLUGIN_ENGINE_UNKNOWN），这里对未知引擎防御性跳过
 * （旧版本清单 / 手工构造的 manifest 不至于让实例表单崩溃）。
 *
 * D125 P4（DEV-114 方案 1）：执行型插件（manifest 含 `runtime`）的实例字段来自
 * `runtime.instanceFields` 声明面——执行型条目不填 `engine`，凭据只在插件自己的
 * 声明里；声明序在前，随后才是数据型条目的引擎凭据（混合插件两者并在一个表单里）。
 */
function capabilityModelInstanceFields(manifest: PluginManifest): PluginField[] {
  const fields: PluginField[] = [];
  const seen = new Set<string>();
  for (const field of manifest.runtime?.instanceFields ?? []) {
    if (seen.has(field.key)) continue;
    seen.add(field.key);
    fields.push(field);
  }
  for (const entry of manifest.contributions.capabilityModels ?? []) {
    if (entry.engine === undefined) continue;
    const engine = MEDIA_ENGINES[entry.engine];
    if (engine === undefined) continue;
    for (const field of engine.credentialFields) {
      if (seen.has(field.key)) continue;
      seen.add(field.key);
      fields.push(field);
    }
  }
  return fields;
}

/**
 * SSH host instance form fields (D152, 65 号文档 §5.3): the kind's built-ins, in form
 * order. The manifest never declares these — the plugin ships no instanceFields — so a
 * manifest cannot rewrite the credential surface. Sensitive fields land only in
 * `SecretsService`; every other value is written by the ssh-host materializer into
 * `ssh_hosts` (`plugin_instances.config_json` stays `{}`). Conditional requirements
 * (private_key for `private_key` auth, password for `password` auth) are NOT expressible
 * in the generic schema — the materializer validates them.
 */
function sshHostInstanceFields(): PluginField[] {
  return [
    {
      key: 'label',
      type: 'string',
      title: '主机名称',
      description: '便于识别的展示名',
      required: true,
      sensitive: false,
      masked: false,
      multiple: false,
      maxLength: 100,
    },
    {
      key: 'host',
      type: 'string',
      title: '主机地址',
      description: '主机名或 IP，不含 user@ 前缀',
      required: true,
      sensitive: false,
      masked: false,
      multiple: false,
      maxLength: 255,
    },
    {
      key: 'port',
      type: 'number',
      title: '端口',
      description: '默认 22',
      required: false,
      sensitive: false,
      masked: false,
      multiple: false,
      default: 22,
      min: 1,
      max: 65_535,
    },
    {
      key: 'username',
      type: 'string',
      title: '用户名',
      description: '远程登录用户',
      required: true,
      sensitive: false,
      masked: false,
      multiple: false,
      maxLength: 64,
    },
    {
      key: 'auth_method',
      type: 'string',
      title: '认证方式',
      description: '私钥或密码',
      required: true,
      sensitive: false,
      masked: false,
      multiple: false,
      options: ['private_key', 'password'],
      default: 'private_key',
    },
    {
      key: 'private_key',
      type: 'string',
      title: '私钥',
      description: 'OpenSSH / PEM 私钥全文，只保存在本机钥匙串',
      required: false,
      sensitive: true,
      masked: false,
      multiple: false,
      multiline: true,
      maxLength: 32_768,
    },
    {
      key: 'passphrase',
      type: 'string',
      title: '私钥口令',
      description: '私钥带口令时填写，只保存在本机钥匙串',
      required: false,
      sensitive: true,
      masked: false,
      multiple: false,
      multiline: true,
      maxLength: 4096,
    },
    {
      key: 'password',
      type: 'string',
      title: '密码',
      description: '密码认证时填写，只保存在本机钥匙串',
      required: false,
      sensitive: true,
      masked: false,
      multiple: false,
      maxLength: 4096,
    },
    {
      key: 'default_shell',
      type: 'string',
      title: '默认 shell',
      description: '例如 /bin/bash；留空使用远程用户默认 shell',
      required: false,
      sensitive: false,
      masked: false,
      multiple: false,
      maxLength: 256,
    },
    {
      key: 'tags',
      type: 'string',
      title: '标签',
      description: '逗号分隔，仅用于展示与筛选',
      required: false,
      sensitive: false,
      masked: false,
      multiple: false,
      maxLength: 200,
    },
    {
      key: 'notes',
      type: 'string',
      title: '备注',
      description: '非密备注',
      required: false,
      sensitive: false,
      masked: false,
      multiple: false,
      maxLength: 2000,
    },
  ];
}

/**
 * Kind id → adapter. Accepts both the contribution kinds and the instance kinds
 * (D124: `'capability-model'` is an instance kind that is not a contribution kind of
 * the fixed five-kind union, yet carries a full adapter).
 */
export function capabilityKindOf(
  kind: PluginContributionKind | PluginInstanceKind,
): CapabilityKindAdapter {
  const adapter = CAPABILITY_KINDS.find((candidate) => candidate.kind === kind);
  if (adapter === undefined) {
    throw new Error(`capability kind not registered: ${kind}`);
  }
  return adapter;
}

/** The single per-kind switch in the registry: where an inspection's items land. */
export function mergeConsentItems(
  items: ConsentItems,
  key: CapabilityConsentKey,
  values: readonly ConsentItem[],
): void {
  switch (key) {
    case 'skills':
      items.skills.push(...(values as PluginConsentSkill[]));
      break;
    case 'connectors':
      items.connectors.push(...(values as PluginConsentConnector[]));
      break;
    case 'mcp':
      items.mcp.push(...(values as PluginConsentMcp[]));
      break;
    case 'mail':
      items.mail.push(...(values as PluginConsentMail[]));
      break;
    case 'im':
      items.im.push(...(values as PluginConsentIm[]));
      break;
    case 'capabilityModels':
      items.capabilityModels.push(...(values as CapabilityModelEntry[]));
      break;
    case 'sshHosts':
      // D152：SSH 主机是实例（`ssh_hosts`），不是清单贡献——没有同意条目可合并。
      break;
  }
}
