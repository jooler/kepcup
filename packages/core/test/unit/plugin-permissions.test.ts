import { describe, expect, it } from 'vitest';
import type { PluginConsentMcp } from '@kepcup/shared';

import {
  describePermission,
  diffPermissions,
  permissionTokens,
  runtimePermissionTokens,
  unionPermissionTokens,
} from '../../src/plugins/permissions.js';

/**
 * 权限令牌推导（D104 P1-2 步骤 3）：一类一种的小写前缀令牌、mcpb / http 两种 MCP、
 * host 与 scope 的展开；差异只由「新增令牌」判定（只删不增 = 不扩大）；令牌转中文。
 */

const mcpbItem = (overrides: Partial<Extract<PluginConsentMcp, { kind: 'mcpb' }>> = {}) => ({
  kind: 'mcpb' as const,
  id: 'db',
  displayName: 'DB',
  serverType: 'node' as const,
  launchCommand: 'node db',
  runtime: { kind: 'node' as const, available: true },
  mcpbSha256: 'a'.repeat(64),
  unpackedSize: 1,
  userConfigFields: [
    {
      key: 'token',
      title: 'Token',
      type: 'string' as const,
      description: '',
      required: true,
      sensitive: true,
      multiple: false,
      default: undefined,
      min: undefined,
      max: undefined,
    },
  ],
  compatible: true,
  incompatibleReason: null,
  ...overrides,
});

describe('permissionTokens', () => {
  it('derives one token per demanded capability', () => {
    const tokens = permissionTokens({
      skills: [
        {
          name: 'docx',
          description: '',
          runtimeDeps: [],
          compatible: true,
          incompatibleReason: null,
        },
      ],
      connectors: [
        {
          slug: 'notion',
          name: 'notion/mcp',
          title: 'Notion',
          hosts: ['mcp.notion.com', 'api.notion.com'],
          scopes: ['read', 'write'],
          authKind: 'oauth',
        },
      ],
      mcp: [
        mcpbItem(),
        {
          kind: 'http',
          id: 'docs',
          displayName: 'Docs',
          url: 'https://docs.test/mcp',
          host: 'docs.test',
        },
      ],
      mail: [{ id: 'corporate', label: 'Corporate', imapHost: 'imap.x', smtpHost: 'smtp.x' }],
      im: [],
      capabilityModels: [],
      sshHosts: [],
    });
    expect([...tokens].sort()).toEqual([
      'config:db:token',
      'connector:notion',
      'host:api.notion.com',
      'host:docs.test',
      'host:mcp.notion.com',
      'mail:corporate',
      'mcp-http:docs',
      'mcpb:db',
      'runtime:node',
      'scope:notion:read',
      'scope:notion:write',
      'skill:docx',
    ]);
  });

  it('omits the runtime token when the bundle needs none', () => {
    const tokens = permissionTokens({
      skills: [],
      connectors: [],
      mcp: [mcpbItem({ runtime: null, userConfigFields: [] })],
      mail: [],
      im: [],
      capabilityModels: [],
      sshHosts: [],
    });
    expect([...tokens]).toEqual(['mcpb:db']);
  });

  it('adds cap / fixed-header tokens only when the manifest overrides them', () => {
    const tokens = permissionTokens({
      skills: [],
      connectors: [],
      mcp: [
        {
          kind: 'http',
          id: 'noco',
          displayName: 'NocoBase',
          url: '',
          host: '',
          maxTools: 1024,
          fixedHeaders: ['x-mcp-packages'],
        },
        { kind: 'http', id: 'plain', displayName: 'Plain', url: '', host: '', maxTools: 64 },
      ],
      mail: [],
      im: [],
      capabilityModels: [],
      sshHosts: [],
    });
    expect([...tokens].filter((token) => token.startsWith('mcp-http')).sort()).toEqual([
      'mcp-http-cap:noco:1024',
      'mcp-http-header:noco:x-mcp-packages',
      'mcp-http:noco',
      'mcp-http:plain',
    ]);
  });
});

describe('diffPermissions', () => {
  it('expands only on tokens the old set lacks; removals never expand', () => {
    const old = permissionTokens({
      skills: [
        { name: 'a', description: '', runtimeDeps: [], compatible: true, incompatibleReason: null },
      ],
      connectors: [],
      mcp: [],
      mail: [{ id: 'x', label: '', imapHost: '', smtpHost: '' }],
      im: [],
      capabilityModels: [],
      sshHosts: [],
    });
    // Same size but a different skill: still an expansion (the set is what counts).
    const grown = permissionTokens({
      skills: [
        { name: 'a', description: '', runtimeDeps: [], compatible: true, incompatibleReason: null },
        { name: 'b', description: '', runtimeDeps: [], compatible: true, incompatibleReason: null },
      ],
      connectors: [],
      mcp: [],
      mail: [{ id: 'x', label: '', imapHost: '', smtpHost: '' }],
      im: [],
      capabilityModels: [],
      sshHosts: [],
    });
    expect(diffPermissions(old, grown)).toEqual({ expanded: true, added: ['skill:b'] });
    // 只删不增: not an expansion.
    expect(diffPermissions(grown, old)).toEqual({ expanded: false, added: [] });
    // Identical sets: not an expansion either.
    expect(diffPermissions(old, old)).toEqual({ expanded: false, added: [] });
  });

  it('sorts the added tokens', () => {
    const added = diffPermissions(new Set(), new Set(['mail:z', 'skill:a', 'mcpb:m']));
    expect(added.added).toEqual(['mail:z', 'mcpb:m', 'skill:a']);
  });
});

describe('describePermission', () => {
  it('renders the documented examples', () => {
    expect(describePermission('skill:docx')).toBe('新增技能 docx（对所有 Bot 可见）');
    expect(describePermission('host:api.x.com')).toBe('新增网络主机 api.x.com');
    expect(describePermission('scope:notion:write')).toBe('应用 notion 新增授权范围 write');
    expect(describePermission('mcpb:db')).toBe('新增本地 MCP 服务器 db');
    expect(describePermission('runtime:node')).toBe('需要 Node.js 运行时');
    expect(describePermission('runtime:uv')).toBe('需要 uv 运行时');
    expect(describePermission('config:db:token')).toBe('MCP 服务器 db 新增配置项 token');
    expect(describePermission('mcp-http:docs')).toBe('新增远端 MCP 服务器 docs');
    expect(describePermission('connector:x')).toBe('新增连接应用 x');
    expect(describePermission('mail:x')).toBe('新增邮件模板 x');
    expect(describePermission('im:wechat')).toBe('新增即时通讯通道 wechat');
  });

  it('returns unknown tokens verbatim', () => {
    expect(describePermission('future:thing')).toBe('future:thing');
    expect(describePermission('nocolon')).toBe('nocolon');
  });
});

/**
 * D125 P4（61 §7）：执行型插件的能力披露参与扩权 diff——网络域名新增或敏感实例
 * 字段新增 = 重新同意；数据型插件（runtime null）不产生 token。
 */
describe('runtimePermissionTokens（D125 P4）', () => {
  it('data plugins produce no tokens (zero change)', () => {
    expect([...runtimePermissionTokens(null)]).toEqual([]);
    expect([...runtimePermissionTokens(undefined)]).toEqual([]);
  });

  it('one token per network domain (lowercased) and per credential field', () => {
    const tokens = runtimePermissionTokens({
      hostApi: '^1',
      networkDomains: ['API.example.com', '*.example.org'],
      credentialFields: ['apiKey', 'secretKey'],
      storageQuotaBytes: 1024,
    });
    expect([...tokens].sort()).toEqual([
      'plugin-credential:apiKey',
      'plugin-credential:secretKey',
      'plugin-network:*.example.org',
      'plugin-network:api.example.com',
    ]);
  });

  it('expanding either list re-consents; removing never does', () => {
    const v1 = unionPermissionTokens(new Set(), {
      hostApi: '^1',
      networkDomains: ['api.example.com'],
      credentialFields: ['apiKey'],
      storageQuotaBytes: 1,
    });
    const v2 = unionPermissionTokens(new Set(), {
      hostApi: '^1',
      networkDomains: ['api.example.com', 'cdn.example.com'],
      credentialFields: ['apiKey', 'secretKey'],
      storageQuotaBytes: 1,
    });
    const expanded = diffPermissions(v1, v2);
    expect(expanded.expanded).toBe(true);
    expect(expanded.added).toEqual([
      'plugin-credential:secretKey',
      'plugin-network:cdn.example.com',
    ]);
    expect(diffPermissions(v2, v1).expanded).toBe(false);
  });

  it('describePermission renders the two runtime lines', () => {
    expect(describePermission('plugin-network:api.example.com')).toBe(
      '执行型插件新增可访问的网络域名 api.example.com',
    );
    expect(describePermission('plugin-credential:apiKey')).toBe(
      '执行型插件新增实例凭据字段 apiKey（只保存你填写的值）',
    );
  });
});
