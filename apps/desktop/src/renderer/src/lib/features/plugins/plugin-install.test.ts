import { describe, expect, it } from 'vitest';
import type { McpbUserConfigField, McpServer, PluginInspectOutput } from '@kepcup/shared';
import {
  buildPluginUserConfig,
  canInstallPlugin,
  clearPluginSensitive,
  initialPluginForm,
  managedServerPluginId,
  managingPluginOfSkill,
  missingPluginConfig,
  pluginIdOfSkillSource,
  preservePluginForm,
} from './plugin-install';

const field = (patch: Partial<McpbUserConfigField> & { key: string }): McpbUserConfigField => ({
  type: 'string',
  title: patch.key,
  description: '',
  required: false,
  sensitive: false,
  masked: false,
  multiple: false,
  ...patch,
});

const mcpbItem = {
  kind: 'mcpb' as const,
  id: 'docs',
  displayName: 'Doc Tools',
  serverType: 'node' as const,
  launchCommand: 'node server.js',
  runtime: null,
  mcpbSha256: 'a'.repeat(64),
  unpackedSize: 1024,
  compatible: true,
  incompatibleReason: null,
  template: false,
  userConfigFields: [
    field({ key: 'api_key', title: 'API Key', required: true, sensitive: true }),
    field({ key: 'port', type: 'number', default: 8080 }),
    field({ key: 'verbose', type: 'boolean', default: true }),
    field({ key: 'roots', type: 'directory', multiple: true }),
  ],
};

const info: PluginInspectOutput = {
  id: 'io.github.alice/doc-tools',
  name: 'Doc Tools',
  version: '1.2.0',
  description: '',
  author: null,
  homepage: null,
  origin: 'local',
  tier: 'developer',
  packageSha256: 'b'.repeat(64),
  sizeBytes: 2048,
  skills: [],
  connectors: [],
  mcp: [
    mcpbItem,
    {
      kind: 'http',
      id: 'web',
      displayName: 'Web Search',
      url: 'https://mcp.example.com/mcp',
      host: 'mcp.example.com',
    },
  ],
  mail: [],
  im: [],
  conflicts: [],
  existing: null,
  update: null,
  installable: true,
  configFields: [],
  capabilitySummary: '提供 1 个工具',
  blockers: [],
};

describe('plugin install form helpers', () => {
  it('seeds one form per embedded MCPB', () => {
    expect(initialPluginForm(info)).toEqual({
      docs: { api_key: '', port: '8080', verbose: true, roots: '' },
    });
  });

  it('lists missing required fields per MCPB, prefixed with the display name', () => {
    const form = initialPluginForm(info);
    expect(missingPluginConfig(info, form)).toEqual(['「Doc Tools」API Key']);
    expect(missingPluginConfig(info, { ...form, docs: { ...form.docs, api_key: '  ' } })).toEqual([
      '「Doc Tools」API Key',
    ]);
    expect(missingPluginConfig(info, { ...form, docs: { ...form.docs, api_key: 'k' } })).toEqual(
      [],
    );
  });

  it('treats an empty required sensitive field as kept (not missing) only for updates', () => {
    const form = initialPluginForm(info);
    const updating: PluginInspectOutput = {
      ...info,
      existing: { version: '1.1.0' },
      update: { from: '1.1.0', permissionsExpanded: false, added: [] },
    };
    // P1-2 keepSecrets：更新时敏感留空 = 保留已存 secret，不算缺项（否则确认按钮永远禁用）。
    expect(missingPluginConfig(updating, form)).toEqual([]);
    expect(
      missingPluginConfig(updating, { ...form, docs: { ...form.docs, api_key: 'rotated' } }),
    ).toEqual([]);
    // 全新安装没有已存 secret 可保留：必填敏感仍必须填。
    expect(missingPluginConfig(info, form)).toEqual(['「Doc Tools」API Key']);
  });

  it('instance templates never ask for credentials at install time', () => {
    const template: PluginInspectOutput = {
      ...info,
      mcp: [{ ...mcpbItem, template: true }],
    };
    expect(initialPluginForm(template)).toEqual({});
    expect(missingPluginConfig(template, {})).toEqual([]);
    expect(buildPluginUserConfig(template, {})).toEqual({ docs: {} });
  });

  it('builds typed userConfig per MCPB, keeping empty objects', () => {
    const form = initialPluginForm(info);
    expect(buildPluginUserConfig(info, { ...form, docs: { ...form.docs, api_key: 'sk' } })).toEqual(
      {
        docs: { api_key: 'sk', port: 8080, verbose: true },
      },
    );
    // No values at all: the mcpb id is still present with an empty object.
    expect(buildPluginUserConfig(info, { docs: {} })).toEqual({ docs: {} });
  });

  it('clears only sensitive fields after submit', () => {
    const form = initialPluginForm(info);
    expect(clearPluginSensitive(info, { ...form, docs: { ...form.docs, api_key: 'sk' } })).toEqual({
      docs: { api_key: '', port: '8080', verbose: true, roots: '' },
    });
  });

  it('preservePluginForm keeps user-entered values across a re-inspect', () => {
    const previous = { docs: { api_key: 'sk-1', port: '9090', verbose: false, roots: '/data' } };
    const next = preservePluginForm(info, initialPluginForm(info), previous);
    expect(next).toEqual({
      docs: { api_key: 'sk-1', port: '9090', verbose: false, roots: '/data' },
    });
    // 未填过的字段取（重新检视后的）默认值
    expect(
      preservePluginForm(info, initialPluginForm(info), { docs: { api_key: 'sk-1' } }),
    ).toEqual({ docs: { api_key: 'sk-1', port: '8080', verbose: true, roots: '' } });
    // 重新检视后消失的 MCPB 不保留；新出现的 MCPB 用默认值。
    const noMcp: PluginInspectOutput = { ...info, mcp: [] };
    expect(preservePluginForm(noMcp, initialPluginForm(noMcp), previous)).toEqual({});
    // 实例模板（template = true）不建表单，也不保留值。
    const template: PluginInspectOutput = { ...info, mcp: [{ ...mcpbItem, template: true }] };
    expect(preservePluginForm(template, initialPluginForm(template), previous)).toEqual({});
  });

  it('gates the confirm button on installable and complete config', () => {
    expect(canInstallPlugin(info, [])).toBe(true);
    expect(canInstallPlugin(info, ['「Doc Tools」API Key'])).toBe(false);
    expect(canInstallPlugin({ ...info, installable: false }, [])).toBe(false);
  });

  it('gates the confirm button on the acknowledged permission diff (updates only)', () => {
    const expanded: PluginInspectOutput = {
      ...info,
      existing: { version: '1.0.0' },
      update: { from: '1.0.0', permissionsExpanded: true, added: ['新增网络主机 api.x.com'] },
    };
    expect(canInstallPlugin(expanded, [], false)).toBe(false);
    expect(canInstallPlugin(expanded, [], true)).toBe(true);
    // 权限不扩大：无需勾选即可确认。
    const notExpanded: PluginInspectOutput = {
      ...expanded,
      update: { from: '1.0.0', permissionsExpanded: false, added: [] },
    };
    expect(canInstallPlugin(notExpanded, [], false)).toBe(true);
  });

  it('parses plugin skill sources round-trip and rejects malformed ones', () => {
    expect(pluginIdOfSkillSource('plugin://io.github.alice/doc-tools/pdf-guide')).toBe(
      'io.github.alice/doc-tools',
    );
    expect(pluginIdOfSkillSource('builtin:///skills/pdf-guide')).toBeNull();
    expect(pluginIdOfSkillSource('plugin://no-skill-name')).toBeNull();
    expect(pluginIdOfSkillSource('plugin://a/b/')).toBeNull();
    expect(pluginIdOfSkillSource('')).toBeNull();
  });

  it('a skill is plugin-managed only when its source plugin is actually installed', () => {
    const installed = (ids: string[], loaded = true) => ({
      loaded,
      has: (id: string) => ids.includes(id),
    });
    const docTools = 'plugin://io.github.alice/doc-tools/pdf-guide';
    expect(managingPluginOfSkill(docTools, installed(['io.github.alice/doc-tools']))).toBe(
      'io.github.alice/doc-tools',
    );
    // 插件系统上线前装的预置：来源指向的内置 id 不在清单里 → 孤儿，按普通技能给卸载入口
    expect(
      managingPluginOfSkill(
        'plugin://com.kepcup/starter-skills/docx',
        installed(['io.github.alice/doc-tools']),
      ),
    ).toBeNull();
    // 清单尚未拉到：先按受管处理，不闪错误按钮
    expect(managingPluginOfSkill(docTools, installed([], false))).toBe('io.github.alice/doc-tools');
    // 非插件来源从不受管
    expect(managingPluginOfSkill('https://github.com/x/y', installed([], false))).toBeNull();
    expect(managingPluginOfSkill('', installed(['io.github.alice/doc-tools']))).toBeNull();
  });

  it('reads the plugin id off managed MCP servers', () => {
    const managed: McpServer = {
      id: 'plg_0123456789ab',
      name: 'Doc Tools',
      transport: 'stdio',
      command: 'node',
      args: [],
      cwd: null,
      env: {},
      enabled: true,
      auth: 'none',
      oauth: null,
      source: {
        kind: 'plugin',
        pluginId: 'io.github.alice/doc-tools',
        version: '1.2.0',
        key: 'docs',
      },
    } as unknown as McpServer;
    expect(managedServerPluginId(managed)).toBe('io.github.alice/doc-tools');
    expect(
      managedServerPluginId({
        ...managed,
        source: { kind: 'mcpb', name: 'x', version: '1', sha256: 'c'.repeat(64) },
      } as unknown as McpServer),
    ).toBeNull();
    expect(managedServerPluginId({ ...managed, source: undefined } as unknown as McpServer)).toBe(
      null,
    );
  });

  it('treats instance-source servers (plugin tool services) as plugin-managed', () => {
    // P4-M2 实例落地：腾讯文档这类工具服务的 server（http 模板 + Authorization），
    // 与固定投影一样受管——结构化字段由 core 守卫看护，渲染层同口径隐藏编辑入口。
    const instance: McpServer = {
      id: 'plg_d79c1488bbcd',
      name: '腾讯文档',
      transport: 'http',
      url: 'https://docs.qq.com/openapi/mcp',
      enabled: true,
      auth: 'headers',
      headers: { Authorization: 'secret:header:Authorization' },
      oauth: null,
      source: { kind: 'instance', pluginId: 'app.kepcup/mcp-tencent-docs', instanceId: 'docs' },
    } as unknown as McpServer;
    expect(managedServerPluginId(instance)).toBe('app.kepcup/mcp-tencent-docs');
  });
});
