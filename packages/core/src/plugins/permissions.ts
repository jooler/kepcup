import { MCP_TOOLS_PER_SERVER_MAX } from '@kepcup/shared';
import type {
  CapabilityModelEntry,
  PluginConsentConnector,
  PluginConsentIm,
  PluginConsentMail,
  PluginConsentMcp,
  PluginConsentSkill,
  PluginRuntimeDisclosure,
} from '@kepcup/shared';

/**
 * Permission-token derivation for plugin updates (D104 P1-2 step 3): the consent
 * items a manifest produces are normalized into one token per demanded capability
 * (skill name, connector slug, host, OAuth scope, MCP server, runtime, config
 * field, mail template). A new version "expands permissions" iff its token set
 * has tokens the installed version's set lacks — only removals never expand.
 * Pure functions; the consent panel diff (P1-3) reuses `describePermission`.
 */

export interface ConsentItems {
  skills: PluginConsentSkill[];
  connectors: PluginConsentConnector[];
  mcp: PluginConsentMcp[];
  mail: PluginConsentMail[];
  im: PluginConsentIm[];
  /**
   * D124：能力模型条目（条目 = 纯数据声明，绑定第一方引擎，无主机 / 凭据面）——
   * 进同意视图供确认卡展示，但**不参与权限 token**（引擎绑定在安装期由
   * PLUGIN_ENGINE_UNKNOWN 校验，条目增删不算扩权）。
   */
  capabilityModels: CapabilityModelEntry[];
  /**
   * D152：SSH 主机库存是**实例**（`ssh_hosts`），不是清单贡献——没有同意条目、
   * 不产生权限 token（主机授权走 `ssh_host_bots` / 审批与命令级 grant，Phase 3）。
   */
  sshHosts: never[];
}

/** Canonical permission tokens of one consent view (one kind per prefix, prefix + colon). */
export function permissionTokens(items: ConsentItems): Set<string> {
  const tokens = new Set<string>();
  for (const skill of items.skills) tokens.add(`skill:${skill.name}`);
  for (const connector of items.connectors) {
    tokens.add(`connector:${connector.slug}`);
    for (const host of connector.hosts) tokens.add(`host:${host.toLowerCase()}`);
    for (const scope of connector.scopes) tokens.add(`scope:${connector.slug}:${scope}`);
  }
  for (const item of items.mcp) {
    if (item.kind === 'mcpb') {
      tokens.add(`mcpb:${item.id}`);
      if (item.runtime !== null) tokens.add(`runtime:${item.runtime.kind}`);
      for (const field of item.userConfigFields) tokens.add(`config:${item.id}:${field.key}`);
    } else {
      tokens.add(`mcp-http:${item.id}`);
      tokens.add(`host:${item.host.toLowerCase()}`);
      // 工具上限覆盖与固定 header 也属于插件声明的能力面：变更 / 扩大需要重新同意。
      if (item.maxTools !== undefined && item.maxTools !== MCP_TOOLS_PER_SERVER_MAX) {
        tokens.add(`mcp-http-cap:${item.id}:${item.maxTools}`);
      }
      for (const name of item.fixedHeaders ?? []) {
        tokens.add(`mcp-http-header:${item.id}:${name.toLowerCase()}`);
      }
    }
  }
  for (const template of items.mail) tokens.add(`mail:${template.id}`);
  for (const contribution of items.im) {
    tokens.add(`im:${contribution.id}`);
    tokens.add(`host:${contribution.apiHost.toLowerCase()}`);
  }
  return tokens;
}

/**
 * D125 P4（61 §7）：执行型插件的能力披露也参与扩权 diff——更新后 `network.allow`
 * 新增域名或实例表单新增敏感字段 = 重新同意（D104 P1-2 既有机制延伸）。数据型插件
 * （runtime === null）不产生 token，行为不变。
 */
export function runtimePermissionTokens(
  runtime: PluginRuntimeDisclosure | null | undefined,
): Set<string> {
  const tokens = new Set<string>();
  if (runtime === null || runtime === undefined) return tokens;
  for (const domain of runtime.networkDomains) {
    tokens.add(`plugin-network:${domain.toLowerCase()}`);
  }
  for (const field of runtime.credentialFields) tokens.add(`plugin-credential:${field}`);
  return tokens;
}

/** 合并 consent items 与运行时披露的 token 集合（两处 diff 的同一入口）。 */
export function unionPermissionTokens(
  items: Set<string>,
  runtime: PluginRuntimeDisclosure | null | undefined,
): Set<string> {
  return new Set([...items, ...runtimePermissionTokens(runtime)]);
}

export interface PermissionDiff {
  /** The new set demands at least one token the old set did not. */
  expanded: boolean;
  /** Tokens only the new set has, sorted (stable for snapshots / tests). */
  added: string[];
}
/** `expanded` = tokens present in the new set but missing from the old one (只删不增 = 不扩大). */
export function diffPermissions(
  oldTokens: ReadonlySet<string>,
  newTokens: ReadonlySet<string>,
): PermissionDiff {
  const added = [...newTokens].filter((token) => !oldTokens.has(token)).sort();
  return { expanded: added.length > 0, added };
}

function runtimeLabel(kind: string): string {
  return kind === 'node' ? 'Node.js' : kind === 'python' ? 'Python' : kind === 'uv' ? 'uv' : kind;
}

/** One token → one Chinese line for the consent panel's "new permissions" list. */
export function describePermission(token: string): string {
  const colon = token.indexOf(':');
  if (colon <= 0) return token;
  const prefix = token.slice(0, colon);
  const rest = token.slice(colon + 1);
  switch (prefix) {
    case 'skill':
      return `新增技能 ${rest}（对所有 Bot 可见）`;
    case 'connector':
      return `新增连接应用 ${rest}`;
    case 'host':
      return `新增网络主机 ${rest}`;
    case 'scope': {
      const sep = rest.indexOf(':');
      return sep > 0
        ? `应用 ${rest.slice(0, sep)} 新增授权范围 ${rest.slice(sep + 1)}`
        : `新增授权范围 ${rest}`;
    }
    case 'mcpb':
      return `新增本地 MCP 服务器 ${rest}`;
    case 'mcp-http':
      return `新增远端 MCP 服务器 ${rest}`;
    case 'mcp-http-cap': {
      const sep = rest.indexOf(':');
      return sep > 0
        ? `远端 MCP 服务器 ${rest.slice(0, sep)} 的工具上限变为 ${rest.slice(sep + 1)}`
        : `远端 MCP 服务器的工具上限变为 ${rest}`;
    }
    case 'mcp-http-header': {
      const sep = rest.indexOf(':');
      return sep > 0
        ? `远端 MCP 服务器 ${rest.slice(0, sep)} 新增固定请求头 ${rest.slice(sep + 1)}`
        : `新增固定请求头 ${rest}`;
    }
    case 'runtime':
      return `需要 ${runtimeLabel(rest)} 运行时`;
    case 'config': {
      const sep = rest.indexOf(':');
      return sep > 0
        ? `MCP 服务器 ${rest.slice(0, sep)} 新增配置项 ${rest.slice(sep + 1)}`
        : `新增配置项 ${rest}`;
    }
    case 'mail':
      return `新增邮件模板 ${rest}`;
    case 'im':
      return `新增即时通讯通道 ${rest}`;
    case 'plugin-network':
      return `执行型插件新增可访问的网络域名 ${rest}`;
    case 'plugin-credential':
      return `执行型插件新增实例凭据字段 ${rest}（只保存你填写的值）`;
    default:
      return token;
  }
}
