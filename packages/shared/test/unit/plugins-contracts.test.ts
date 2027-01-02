import { describe, expect, it } from 'vitest';
import {
  APP_RPC_METHODS,
  ERROR_CODES,
  INTERNAL_SYSTEM_EVENTS,
  PLUGIN_ACTIVATION_EVENT,
  RPC_EVENT_NAMES,
  connectorOriginSchema,
  mcpServerSchema,
  PLUGIN_MARKET_SEARCH_QUERY_MAX_LENGTH,
  pluginInspectOutputSchema,
  pluginSummarySchema,
  pluginsInstallInputSchema,
  pluginsMarketplaceSearchInputSchema,
  pluginsInstancesLoginInputSchema,
  pluginsInstancesUpdateInputSchema,
  rpcEventSchemas,
  rpcMethodSchemas,
} from '../../src/index.js';

/**
 * 插件系统 RPC / 事件 / 错误码 / 既有契约改动（D104，P0a-1 步骤 2.2–2.4；市场方法 P1-1 步骤 2.3）：
 * 方法都进了 `APP_RPC_METHODS`、事件与错误码登记、`McpServerSource` 联合、
 * 同意面板与 summary 的 schema 往返。
 */

const PLUGIN_METHODS = [
  'plugins.list',
  'plugins.inspect',
  'plugins.install',
  'plugins.setEnabled',
  'plugins.uninstall',
  'plugins.update',
  'plugins.marketplace.list',
  'plugins.marketplace.refresh',
  'plugins.config.get',
  'plugins.config.set',
  'plugins.instances.list',
  'plugins.instances.create',
  'plugins.instances.update',
  'plugins.instances.login',
  'plugins.instances.delete',
];

const summary = {
  id: 'io.github.alice/doc-tools',
  name: '文档工具集',
  iconDataUri: null,
  version: '1.2.0',
  description: '',
  usage: '启用即可使用。',
  author: null,
  origin: 'local',
  tier: 'developer',
  state: 'installed',
  enabled: true,
  dirPath: '/home/.kepcup/plugins/io.github.alice/doc-tools@1.2.0',
  marketplace: null,
  installedAt: 1,
  updatedAt: 1,
  counts: { skills: 2, connectors: 1, mcp: 1, mail: 0, im: 0 },
  items: [
    { kind: 'skill', ref: 'docx' },
    { kind: 'mcp', ref: 'plg_abc123456789', missing: true },
    { kind: 'connector', ref: 'notion', yielded: true },
  ],
  updateAvailable: null,
  revoked: null,
  configFields: [{ key: 'defaultRepo', title: '默认仓库', type: 'string', required: false }],
  instanceFields: [],
  instanceLogin: {
    field: 'mobile',
    sendCodeTool: 'send_login_code',
    submitTool: 'login_with_code',
    codeField: 'verification_code',
    successText: '登录成功，请点击下方保存按钮，完成账号添加',
  },
  passwordLogin: {
    loginTool: 'login_with_password',
    successText: '登录成功，请点击下方保存按钮，完成账号添加',
  },
  instanceCounts: { mail: 0, mcp: 0, im: 0, ssh: 0 },
  providesInstances: [],
};

describe('plugins RPC / event / error-code contracts', () => {
  it('registers the plugin activation event as an internal system event', () => {
    expect(INTERNAL_SYSTEM_EVENTS.has(PLUGIN_ACTIVATION_EVENT)).toBe(true);
  });
  it('registers all five plugins.* methods in APP_RPC_METHODS', () => {
    for (const method of PLUGIN_METHODS) {
      expect(APP_RPC_METHODS).toContain(method);
      expect(rpcMethodSchemas).toHaveProperty(method);
    }
  });

  it('registers the plugins.changed and plugins.marketplace.updated events', () => {
    expect(RPC_EVENT_NAMES).toContain('plugins.marketplace.updated');
    expect(
      rpcEventSchemas['plugins.marketplace.updated'].safeParse({ generatedAt: 1 }).success,
    ).toBe(true);
    expect(
      rpcEventSchemas['plugins.marketplace.updated'].safeParse({ generatedAt: null }).success,
    ).toBe(true);
  });

  it('registers the plugins.changed event', () => {
    expect(RPC_EVENT_NAMES).toContain('plugins.changed');
    expect(rpcEventSchemas['plugins.changed']!.parse({ ids: ['io.github.a/b'] })).toEqual({
      ids: ['io.github.a/b'],
    });
  });

  it('registers the four PLUGIN_* error codes', () => {
    for (const code of [
      'PLUGIN_INVALID',
      'PLUGIN_INCOMPATIBLE',
      'PLUGIN_CONFLICT',
      'PLUGIN_MANAGED',
    ]) {
      expect(ERROR_CODES).toContain(code);
    }
  });

  it('adds plugin to connectorOriginSchema', () => {
    expect(connectorOriginSchema.options).toContain('plugin');
    expect(connectorOriginSchema.safeParse('plugin').success).toBe(true);
  });
});

describe('plugins.instances.update clearSecrets (D152)', () => {
  const base = { id: 'pli_00000000000000000000000000', values: {} };

  it('accepts a legal explicit clear list, and empty values still mean "not submitted"', () => {
    expect(
      pluginsInstancesUpdateInputSchema.safeParse({
        ...base,
        values: { password: '' },
        clearSecrets: ['private_key', 'passphrase'],
      }).success,
    ).toBe(true);
  });

  it('rejects empty keys, duplicates and more than 16 entries', () => {
    expect(
      pluginsInstancesUpdateInputSchema.safeParse({ ...base, clearSecrets: [''] }).success,
    ).toBe(false);
    expect(
      pluginsInstancesUpdateInputSchema.safeParse({
        ...base,
        clearSecrets: ['password', 'password'],
      }).success,
    ).toBe(false);
    expect(
      pluginsInstancesUpdateInputSchema.safeParse({
        ...base,
        clearSecrets: Array.from({ length: 17 }, (_, index) => `field_${index}`),
      }).success,
    ).toBe(false);
  });
});

describe('mcpServerSourceSchema union', () => {
  it('keeps a plugin source with an embedded mcpb ref', () => {
    const server = mcpServerSchema.parse({
      id: 'plg_abc123456789',
      name: 'DB tools',
      transport: 'stdio',
      command: '/managed/node/bin/node',
      enabled: true,
      source: {
        kind: 'plugin',
        pluginId: 'io.github.alice/doc-tools',
        version: '1.2.0',
        key: 'dbtools',
        mcpb: { name: 'dbtools', version: '0.5.0', sha256: 'a'.repeat(64) },
      },
    });
    expect(server.source).toEqual({
      kind: 'plugin',
      pluginId: 'io.github.alice/doc-tools',
      version: '1.2.0',
      key: 'dbtools',
      mcpb: { name: 'dbtools', version: '0.5.0', sha256: 'a'.repeat(64) },
    });
  });

  it('keeps an mcpb source', () => {
    const server = mcpServerSchema.parse({
      id: 'mcpb_x',
      name: 'x',
      transport: 'stdio',
      command: 'node',
      enabled: true,
      source: { kind: 'mcpb', name: 'echo', version: '1.0.0', sha256: 'b'.repeat(64) },
    });
    expect(server.source).toEqual({
      kind: 'mcpb',
      name: 'echo',
      version: '1.0.0',
      sha256: 'b'.repeat(64),
    });
  });

  it('drops a malformed plugin source but keeps the server valid', () => {
    const server = mcpServerSchema.parse({
      id: 'x',
      name: 'x',
      transport: 'stdio',
      command: 'node',
      enabled: true,
      source: { kind: 'plugin', pluginId: 'io.github.a/b', version: '1.0.0' },
    });
    expect(server.source).toBeUndefined();
  });
});

describe('payload round-trips', () => {
  it('pluginSummarySchema round-trips', () => {
    expect(pluginSummarySchema.parse(summary)).toEqual(summary);
    // 实例登录动作是可选块：缺省 = 该插件不提供登录。
    const {
      instanceLogin: _instanceLogin,
      passwordLogin: _passwordLogin,
      ...withoutLogin
    } = summary;
    expect(pluginSummarySchema.parse(withoutLogin)).toEqual(withoutLogin);
  });

  it('pluginsInstancesLoginInputSchema：submit 必须带验证码，send-code / login 不需要', () => {
    expect(
      pluginsInstancesLoginInputSchema.safeParse({
        pluginId: 'io.github.alice/doc-tools',
        values: { mobile: '13800000000' },
        action: 'send-code',
      }).success,
    ).toBe(true);
    expect(
      pluginsInstancesLoginInputSchema.safeParse({
        pluginId: 'io.github.alice/doc-tools',
        values: { mobile: '13800000000' },
        action: 'submit',
      }).success,
    ).toBe(false);
    expect(
      pluginsInstancesLoginInputSchema.safeParse({
        pluginId: 'io.github.alice/doc-tools',
        instanceId: `pli_${'a'.repeat(26)}`,
        values: { mobile: '13800000000' },
        action: 'submit',
        code: '246810',
      }).success,
    ).toBe(true);
    expect(
      pluginsInstancesLoginInputSchema.safeParse({
        pluginId: 'io.github.alice/doc-tools',
        values: { email: 'user@example.com', password: 'secret-pass' },
        action: 'login',
      }).success,
    ).toBe(true);
  });

  it('pluginSummarySchema requires the ssh instance count (D152)', () => {
    // 旧 4 键夹具（mail/mcp/im）缺 ssh：契约是必填，不做默认值兜底。
    const legacyCounts = { mail: 0, mcp: 0, im: 0 };
    expect(
      pluginSummarySchema.safeParse({ ...summary, instanceCounts: legacyCounts }).success,
    ).toBe(false);
    expect(
      pluginSummarySchema.safeParse({
        ...summary,
        instanceCounts: { ...legacyCounts, ssh: 1 },
      }).success,
    ).toBe(true);
  });

  it('pluginInspectOutputSchema round-trips', () => {
    const inspect = {
      id: 'io.github.alice/doc-tools',
      name: '文档工具集',
      version: '1.2.0',
      description: '',
      author: null,
      homepage: null,
      origin: 'local',
      tier: 'developer',
      packageSha256: 'c'.repeat(64),
      sizeBytes: 1024,
      skills: [
        {
          name: 'docx',
          description: 'Word tools',
          runtimeDeps: ['pandoc'],
          compatible: true,
          incompatibleReason: null,
        },
      ],
      connectors: [
        {
          slug: 'notion',
          name: 'test.notion/mcp',
          title: 'Notion',
          hosts: ['api.notion.com'],
          scopes: [],
          authKind: 'oauth',
        },
      ],
      mcp: [
        {
          kind: 'mcpb',
          id: 'dbtools',
          displayName: 'DB tools',
          serverType: 'node',
          launchCommand: '/managed/node/bin/node /dir/index.cjs',
          runtime: { kind: 'node', available: true },
          mcpbSha256: 'd'.repeat(64),
          unpackedSize: 10,
          userConfigFields: [],
          template: false,
          compatible: true,
          incompatibleReason: null,
        },
        {
          kind: 'http',
          id: 'docs',
          displayName: 'Docs',
          url: 'https://mcp.example.com/mcp',
          host: 'mcp.example.com',
        },
      ],
      mail: [
        {
          id: 'fastmail',
          label: 'Fastmail',
          imapHost: 'imap.fastmail.com',
          smtpHost: 'smtp.fastmail.com',
        },
      ],
      im: [
        {
          id: 'wechat',
          label: '微信',
          transport: 'ilink',
          apiHost: 'ilinkai.weixin.qq.com',
          inbound: true,
          outbound: true,
        },
      ],
      conflicts: [{ kind: 'skill', ref: 'docx', withWhat: '公共技能 docx（预置）' }],
      existing: null,
      update: null,
      installable: false,
      blockers: ['与公共技能 docx 冲突'],
      configFields: [],
      capabilitySummary: '提供 1 个连接与 1 个技能',
    };
    expect(pluginInspectOutputSchema.parse(inspect)).toEqual(inspect);
  });

  it('pluginsInstallInputSchema defaults userConfig to {}', () => {
    const input = pluginsInstallInputSchema.parse({
      source: { kind: 'file', path: '/tmp/x.kepcup' },
      sha256: 'e'.repeat(64),
    });
    expect(input.userConfig).toEqual({});
  });
});

describe('plugins.marketplace.search input schema (design 72 §3.1)', () => {
  it('counts the query length in Unicode code points (same as the server rune count)', () => {
    // 100 个中文 / 100 个 emoji 都合法：emoji 占 2 个 UTF-16 码元（.max 会误拒），按码点 / rune 计为 100。
    expect(
      pluginsMarketplaceSearchInputSchema.safeParse({
        query: '中'.repeat(PLUGIN_MARKET_SEARCH_QUERY_MAX_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      pluginsMarketplaceSearchInputSchema.safeParse({
        query: '😀'.repeat(PLUGIN_MARKET_SEARCH_QUERY_MAX_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      pluginsMarketplaceSearchInputSchema.safeParse({
        query: 'a'.repeat(PLUGIN_MARKET_SEARCH_QUERY_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      pluginsMarketplaceSearchInputSchema.safeParse({
        query: '😀'.repeat(PLUGIN_MARKET_SEARCH_QUERY_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    // trim 后为空 -> 拒绝；首尾空白不计入长度。
    expect(pluginsMarketplaceSearchInputSchema.safeParse({ query: '   ' }).success).toBe(false);
    expect(
      pluginsMarketplaceSearchInputSchema.parse({
        query: `  ${'a'.repeat(PLUGIN_MARKET_SEARCH_QUERY_MAX_LENGTH)}  `,
      }),
    ).toEqual({ query: 'a'.repeat(PLUGIN_MARKET_SEARCH_QUERY_MAX_LENGTH) });
  });
});
