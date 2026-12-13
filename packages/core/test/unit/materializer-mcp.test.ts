import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { McpServer, PluginManifest, PluginFieldValue, Settings } from '@kepcup/shared';

import type { Database } from '../../src/data/types.js';

import {
  createMcpMaterializer,
  reconcileMcpInstanceRows,
} from '../../src/plugins/materializers/mcp.js';
import type { McpbInspection, McpbInstanceLaunch } from '../../src/apps/mcpb/install.js';
import type { McpbManifest } from '../../src/apps/mcpb/manifest.js';
import { capabilityKindOf } from '../../src/plugins/kinds.js';

/**
 * mcp 实例 materializer 的补偿与形态切换单测（P4-M2 审查补齐）：纯内存桩——
 * settings / secrets 是内存对象，create 冲突时 header secret 必须精确还原到
 * previousValue（既不丢也不写新值）；auth 形态切换重建 headers 记录并清理多余
 * secret；reconcile 清「实例行在、server 不见」的孤儿行。集成路径（真实 core、
 * RPC、级联卸载）见 plugins-instances.test.ts。
 */

const PLUGIN_ID = 'io.github.tester/mcp-unit';

function manifestOf(
  contribution: PluginManifest['contributions']['mcp'][number] | null,
): PluginManifest {
  return {
    format_version: 1,
    id: PLUGIN_ID,
    name: 'Unit Vendor',
    version: '1.0.0',
    description: '',
    author: { name: 'tester' },
    usage: 'test',
    engines: { kepcup: '>=0.5.11' },
    instances: ['mcp'],
    contributions: {
      skills: [],
      connectors: [],
      mail: [],
      im: [],
      ...(contribution === null ? {} : { mcp: [contribution] }),
    },
    config: { fields: [] },
  } as unknown as PluginManifest;
}

const VENDOR_TEMPLATE = {
  kind: 'http' as const,
  id: 'docs',
  name: '文档服务',
  url: 'https://docs.example.com/openapi/mcp',
  auth: 'headers' as const,
  headers: [{ name: 'Authorization', key: 'token', required: true }],
};

function serverIdOf(instanceId: string): string {
  return `plg_${createHash('sha256').update(`${PLUGIN_ID}#${instanceId}`).digest('hex').slice(0, 12)}`;
}

function makeDeps() {
  let servers: McpServer[] = [];
  // Only `transaction` is reached (the settings fake ignores the handle); the
  // self-reference needs the extraction to avoid a use-before-declaration.
  const db = {} as Database;
  db.transaction = async <T>(fn: (tx: Database) => Promise<T>): Promise<T> => fn(db);
  const secretStore = new Map<string, string>();
  const closed: string[] = [];
  const autoEnabled: { serverId: string; trigger: string }[] = [];
  const released: string[] = [];
  const manifest: McpbManifest = {
    name: 'bundle',
    version: '1.0.0',
    server: { type: 'node', entry_point: 'server/main.py' },
  };
  const inspection: McpbInspection = {
    name: 'bundle',
    version: '1.0.0',
    sha256: 'a'.repeat(64),
    size: 1,
    displayName: '测试包',
    description: '',
    author: '',
    manifest,
    userConfigFields: [
      {
        key: 'token',
        type: 'string',
        title: 'Token',
        description: '',
        required: true,
        sensitive: true,
        masked: false,
        multiple: false,
      },
      {
        key: 'site',
        type: 'string',
        title: '站点',
        description: '',
        required: false,
        sensitive: false,
        masked: false,
        multiple: false,
        default: 'CN',
      },
    ],
    launchCommand: '',
    serverType: 'node',
    runtime: null,
    unpackedSize: 1,
    compatible: true,
    installDir: '/tmp/bundle',
  };
  const launch: McpbInstanceLaunch = {
    name: 'bundle',
    version: '1.0.0',
    sha256: 'a'.repeat(64),
    displayName: '测试包',
    dir: '/tmp/bundle',
    command: '/resolved/uv',
    args: ['run', '--find-links', '/tmp/bundle/wheels', '/tmp/bundle/server/main.py'],
    env: { TOKEN: 'secret:env:token', SITE: 'CN' },
    fields: [],
    manifest,
  };
  const deps = {
    db,
    settings: {
      get: async (): Promise<Settings> => ({ mcpServers: servers }) as Settings,
      async update(patch: Partial<Settings>): Promise<Settings> {
        if (patch.mcpServers !== undefined) servers = patch.mcpServers;
        return { mcpServers: servers } as Settings;
      },
    },
    secrets: {
      getValue: async (name: string) => secretStore.get(name) ?? null,
      setValue: async (name: string, value: string) => void secretStore.set(name, value),
      removeValue: async (name: string) => void secretStore.delete(name),
    },
    mcp: { closeServer: async (serverId: string) => void closed.push(serverId) },
    mcpb: {
      inspect: async () => inspection,
      prepareInstanceLaunch: async () => launch,
      afterServerRemoved: async (_previous: readonly McpServer[], serverId: string) => {
        released.push(serverId);
      },
    },
    disconnector: { removeCustomServer: async () => undefined },
    revokeMcpServerChanges: async () => undefined,
    autoEnable: async (serverId: string, trigger: string) =>
      void autoEnabled.push({ serverId, trigger }),
    tierOf: async () => 'developer' as const,
    logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
  };
  return { deps, servers: () => servers, secretStore, closed, autoEnabled, released };
}

function ctxOf(
  manifest: PluginManifest,
  instanceId: string,
  values: Record<string, PluginFieldValue>,
  pluginDir = '/tmp/plugin',
) {
  return {
    pluginId: PLUGIN_ID,
    instanceId,
    kind: 'mcp' as const,
    title: instanceId,
    manifest,
    values,
    pluginDir,
    readStoredSecret: async () => null,
  };
}

describe('mcp materializer compensation & shape switches (P4-M2 review)', () => {
  it('create 冲突（同 id 已存在）时 header secret 精确还原到 previousValue', async () => {
    const { deps, servers, secretStore } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(VENDOR_TEMPLATE);
    const ctx = ctxOf(manifest, 'pli_case1', { token: 'Bearer abc' });
    await materializer.create(ctx);
    const secretName = `mcp:${serverIdOf('pli_case1')}:header:Authorization`;
    expect(secretStore.get(secretName)).toBe('Bearer abc');
    expect(servers()).toHaveLength(1);

    // 模拟"旧值在位"的冲突场景：先把 secret 改成旧值，再对同一 instanceId 重复
    // create（serverId 已存在 → PLUGIN_CONFLICT）。回滚必须把 secret 还原为
    // previousValue（= 'old'），而不是清空或保留新值。
    secretStore.set(secretName, 'old');
    await expect(materializer.create(ctx)).rejects.toMatchObject({ code: 'PLUGIN_CONFLICT' });
    expect(secretStore.get(secretName)).toBe('old');
    expect(servers()).toHaveLength(1);
  });

  it('update：auth none→headers 写 secret，headers→none 清记录与多余 secret；toolPolicies/enabled 保留', async () => {
    const { deps, servers, secretStore } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_case2';
    const serverId = serverIdOf(instanceId);
    const withHeader = manifestOf(VENDOR_TEMPLATE);
    const withoutHeader = manifestOf({
      kind: 'http',
      id: 'docs',
      name: '文档服务',
      url: 'https://docs.example.com/openapi/mcp',
    });

    // 先以无认证模版落地（auth none），再更新为带 header 的模版。
    await materializer.create(ctxOf(withoutHeader, instanceId, { token: 'ignored' }));
    expect(servers()[0]!.auth).toBe('none');
    expect(servers()[0]!.headers).toBeUndefined();

    // 保留用户态：enabled 关 + toolPolicies；update 后应存活。
    const current = servers()[0]!;
    current.enabled = false;
    current.toolPolicies = { read_doc: { approval: 'ask', enabled: false } };

    await materializer.update(ctxOf(withHeader, instanceId, { token: 'Bearer abc' }));
    expect(servers()[0]!.auth).toBe('headers');
    expect(servers()[0]!.headers).toEqual({ Authorization: 'secret:header:Authorization' });
    expect(secretStore.get(`mcp:${serverId}:header:Authorization`)).toBe('Bearer abc');
    expect(servers()[0]!.enabled).toBe(false);
    expect(servers()[0]!.toolPolicies).toEqual({ read_doc: { approval: 'ask', enabled: false } });

    // 切回无认证：headers 记录清空、mcp 侧 secret 删除。
    await materializer.update(ctxOf(withoutHeader, instanceId, { token: 'Bearer abc' }));
    expect(servers()[0]!.auth).toBe('none');
    expect(servers()[0]!.headers).toBeUndefined();
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:Authorization`)).toBeNull();
  });

  it('reconcile 清「实例行在、server 不见」的孤儿行，server 在位的行保留', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(VENDOR_TEMPLATE);
    await materializer.create(ctxOf(manifest, 'pli_alive', { token: 'Bearer abc' }));

    const rows = [
      { id: 'pli_alive', pluginId: PLUGIN_ID, kind: 'mcp' as const },
      { id: 'pli_orphan', pluginId: PLUGIN_ID, kind: 'mcp' as const },
    ];
    const deleted: string[] = [];
    const instances = {
      listKind: (kind: string) => (kind === 'mcp' ? rows : []),
      delete: async (id: string) => void deleted.push(id),
    } as unknown as Parameters<typeof reconcileMcpInstanceRows>[0];

    await reconcileMcpInstanceRows(instances, deps.settings, deps.logger);
    expect(deleted).toEqual(['pli_orphan']);
    expect(servers()).toHaveLength(1);
  });
});

/**
 * 配置完成后的自动启用（连接 → 列工具 → 批准全部）：create / update 成功落地后以
 * 对应 trigger 触发一次；任何失败回滚（secret 还原 / NOT_FOUND）都不触发；autoEnable
 * 自身抛错不影响保存结果（fire-and-forget）；remove 不触发。触发点接线的端到端行为
 * （真批准、真可调用）见 plugins-instances.test.ts / app-tool-lock.test.ts。
 */
describe('mcp materializer auto-enable (config-complete → approve all)', () => {
  it('create 成功触发 instance-create；冲突回滚不触发', async () => {
    const { deps, autoEnabled } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(VENDOR_TEMPLATE);
    await materializer.create(ctxOf(manifest, 'pli_auto1', { token: 'Bearer abc' }));
    expect(autoEnabled).toEqual([
      { serverId: serverIdOf('pli_auto1'), trigger: 'instance-create' },
    ]);

    await expect(
      materializer.create(ctxOf(manifest, 'pli_auto1', { token: 'Bearer abc' })),
    ).rejects.toMatchObject({ code: 'PLUGIN_CONFLICT' });
    expect(autoEnabled).toHaveLength(1);
  });

  it('update 成功触发 instance-update；实例不存在（NOT_FOUND）不触发', async () => {
    const { deps, autoEnabled } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(VENDOR_TEMPLATE);
    await materializer.create(ctxOf(manifest, 'pli_auto2', { token: 'Bearer abc' }));
    expect(autoEnabled).toHaveLength(1);

    await materializer.update(ctxOf(manifest, 'pli_auto2', { token: 'Bearer xyz' }));
    expect(autoEnabled).toEqual([
      { serverId: serverIdOf('pli_auto2'), trigger: 'instance-create' },
      { serverId: serverIdOf('pli_auto2'), trigger: 'instance-update' },
    ]);

    await expect(
      materializer.update(ctxOf(manifest, 'pli_missing', { token: 'Bearer xyz' })),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(autoEnabled).toHaveLength(2);
  });

  it('autoEnable 抛错被吞掉（fire-and-forget），不影响 create / update 的结果', async () => {
    const { deps, servers } = makeDeps();
    deps.autoEnable = async () => {
      throw new Error('connect failed');
    };
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(VENDOR_TEMPLATE);
    await materializer.create(ctxOf(manifest, 'pli_boom', { token: 'Bearer abc' }));
    expect(servers()).toHaveLength(1);
    await materializer.update(ctxOf(manifest, 'pli_boom', { token: 'Bearer xyz' }));
    expect(servers()).toHaveLength(1);
  });

  it('remove 不触发自动启用', async () => {
    const { deps, autoEnabled } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(VENDOR_TEMPLATE);
    await materializer.create(ctxOf(manifest, 'pli_rm', { token: 'Bearer abc' }));
    expect(autoEnabled).toHaveLength(1);
    await materializer.remove(ctxOf(manifest, 'pli_rm', {}));
    expect(autoEnabled).toHaveLength(1);
  });
});

/**
 * 凭据方案（`scheme: 'bearer'`，腾讯文档 MCP）：保存侧只存裸凭据——用户可能自己粘了
 * `Bearer `，发送侧统一补前缀，存储里绝不能出现 `Bearer Bearer x`。只有声明了方案的
 * header 被 strip，同一 server 的其他 header 与未声明的模版完全不变。
 */
describe('mcp materializer header scheme (bearer)', () => {
  const BEARER_TEMPLATE = {
    kind: 'http' as const,
    id: 'docs',
    name: '文档服务',
    url: 'https://docs.example.com/openapi/mcp',
    auth: 'headers' as const,
    headers: [
      { name: 'Authorization', key: 'token', scheme: 'bearer' as const, required: true },
      { name: 'X-Api-Key', key: 'apiKey', required: true },
    ],
  };

  function ctxWithStoredSecret(
    manifest: PluginManifest,
    instanceId: string,
    values: Record<string, PluginFieldValue>,
    stored: Record<string, string> = {},
  ) {
    return {
      ...ctxOf(manifest, instanceId, values),
      readStoredSecret: async (key: string) => stored[key] ?? null,
    };
  }

  it('create：裸 token 原样存、带前缀（含大小写 / 空白变体）只存裸 token', async () => {
    for (const [instanceId, input] of [
      ['pli_bare', 'tok_abc123'],
      ['pli_bearer', 'Bearer tok_abc123'],
      ['pli_lower', 'bearer tok_abc123'],
      ['pli_upper', '  BEARER \n tok_abc123  '],
    ] as const) {
      const { deps, secretStore } = makeDeps();
      const materializer = createMcpMaterializer(deps);
      await materializer.create(
        ctxOf(manifestOf(BEARER_TEMPLATE), instanceId, { token: input, apiKey: 'key-1' }),
      );
      const secretName = `mcp:${serverIdOf(instanceId)}:header:Authorization`;
      expect(secretStore.get(secretName)).toBe('tok_abc123');
    }
  });

  it('同一 server 里未声明方案的 header（API key）保持整值原样，不被 strip', async () => {
    const { deps, secretStore } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    await materializer.create(
      ctxOf(manifestOf(BEARER_TEMPLATE), 'pli_mixed', {
        token: 'Bearer tok_abc123',
        apiKey: 'Bearer not-a-bearer-header',
      }),
    );
    const serverId = serverIdOf('pli_mixed');
    expect(secretStore.get(`mcp:${serverId}:header:Authorization`)).toBe('tok_abc123');
    expect(secretStore.get(`mcp:${serverId}:header:X-Api-Key`)).toBe('Bearer not-a-bearer-header');
  });

  it('模版未声明方案时行为不变（整值写入）', async () => {
    const { deps, secretStore } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    await materializer.create(
      ctxOf(manifestOf(VENDOR_TEMPLATE), 'pli_plain', { token: 'Bearer abc' }),
    );
    expect(secretStore.get(`mcp:${serverIdOf('pli_plain')}:header:Authorization`)).toBe(
      'Bearer abc',
    );
  });

  it('update：沿用已存 secret（旧记录带前缀）时顺带归一成裸 token', async () => {
    const { deps, secretStore } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(BEARER_TEMPLATE);
    const instanceId = 'pli_legacy';
    await materializer.create(
      ctxOf(manifest, instanceId, { token: 'tok_abc123', apiKey: 'key-1' }),
    );
    // 模拟旧版本写下的记录：secret 里带 `Bearer `，实例侧也存着同样带前缀的值。
    const secretName = `mcp:${serverIdOf(instanceId)}:header:Authorization`;
    secretStore.set(secretName, 'Bearer tok_abc123');
    await materializer.update(
      ctxWithStoredSecret(
        manifest,
        instanceId,
        { apiKey: 'key-1' },
        { token: 'Bearer tok_abc123', apiKey: 'key-1' },
      ),
    );
    expect(secretStore.get(secretName)).toBe('tok_abc123');
  });
});

/**
 * 可选 header（`required: false`）：留空 = 不写 secret、不进 `server.headers`、请求不发送；
 * 必填 header 行为不变（缺值仍抛 INVALID_INPUT）。update 的「缺省 = 保留存值」语义同样
 * 适用于可选 header：已保存的值不会因编辑时留空而丢失（清空只能删实例重建）。
 */
describe('mcp materializer optional headers (required: false)', () => {
  const OPTIONAL_ONLY_TEMPLATE = {
    kind: 'http' as const,
    id: 'docs',
    name: '文档服务',
    url: 'https://docs.example.com/openapi/mcp',
    auth: 'headers' as const,
    headers: [
      {
        name: 'x-mcp-packages',
        key: 'packages',
        required: false,
        title: '系统管理能力（可选）',
        description: '留空则只能读写业务数据。',
      },
    ],
  };

  const MIXED_TEMPLATE = {
    kind: 'http' as const,
    id: 'docs',
    name: '文档服务',
    url: 'https://docs.example.com/openapi/mcp',
    auth: 'headers' as const,
    headers: [
      { name: 'Authorization', key: 'token', scheme: 'bearer' as const, required: true },
      { name: 'x-mcp-packages', key: 'packages', required: false },
    ],
  };

  it('可选 header 留空：不写 secret、不进 headers；唯一 header 时 auth = none', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_opt_absent';
    await materializer.create(ctxOf(manifestOf(OPTIONAL_ONLY_TEMPLATE), instanceId, {}));
    const server = servers()[0]!;
    expect(server.auth).toBe('none');
    expect(server.headers).toBeUndefined();
    expect(
      await deps.secrets.getValue(`mcp:${serverIdOf(instanceId)}:header:x-mcp-packages`),
    ).toBeNull();
  });

  it('可选 header 留空 + 必填 Authorization：auth = headers 且只含 Authorization', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_opt_mixed';
    await materializer.create(
      ctxOf(manifestOf(MIXED_TEMPLATE), instanceId, { token: 'Bearer abc' }),
    );
    const server = servers()[0]!;
    expect(server.auth).toBe('headers');
    expect(server.headers).toEqual({ Authorization: 'secret:header:Authorization' });
    const serverId = serverIdOf(instanceId);
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:Authorization`)).toBe('abc');
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-mcp-packages`)).toBeNull();
  });

  it('可选 header 有值：写 secret（方案归一化照常）并列入 headers', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_opt_set';
    const template = {
      ...OPTIONAL_ONLY_TEMPLATE,
      headers: [
        { name: 'x-mcp-packages', key: 'packages', required: false, scheme: 'bearer' as const },
      ],
    };
    await materializer.create(
      ctxOf(manifestOf(template), instanceId, { packages: 'Bearer plugin-acl,plugin-users' }),
    );
    const server = servers()[0]!;
    expect(server.auth).toBe('headers');
    expect(server.headers).toEqual({ 'x-mcp-packages': 'secret:header:x-mcp-packages' });
    expect(await deps.secrets.getValue(`mcp:${serverIdOf(instanceId)}:header:x-mcp-packages`)).toBe(
      'plugin-acl,plugin-users',
    );
  });

  it('必填 header 留空：仍抛 INVALID_INPUT，不落 server', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    await expect(
      materializer.create(ctxOf(manifestOf(VENDOR_TEMPLATE), 'pli_opt_required', {})),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT', message: '缺少 Authorization 的值' });
    expect(servers()).toHaveLength(0);
  });

  it('可选 header 已保存，update 留空：沿用实例 secret，secret 与 header 保留', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(OPTIONAL_ONLY_TEMPLATE);
    const instanceId = 'pli_opt_keep';
    const serverId = serverIdOf(instanceId);
    await materializer.create(ctxOf(manifest, instanceId, { packages: 'plugin-acl' }));
    expect(servers()[0]!.headers).toEqual({
      'x-mcp-packages': 'secret:header:x-mcp-packages',
    });

    // 真实 update：表单留空时 ctx.readStoredSecret 回落到实例 secret。
    await materializer.update({
      ...ctxOf(manifest, instanceId, {}),
      readStoredSecret: async (key: string) => (key === 'packages' ? 'plugin-acl' : null),
    });
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-mcp-packages`)).toBe('plugin-acl');
    expect(servers()[0]!.auth).toBe('headers');
    expect(servers()[0]!.headers).toEqual({
      'x-mcp-packages': 'secret:header:x-mcp-packages',
    });
  });

  it('可选 header 留空且无存值：清掉旧的 mcp 侧镜像（不留孤儿 secret）', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(OPTIONAL_ONLY_TEMPLATE);
    const instanceId = 'pli_opt_stale';
    const serverId = serverIdOf(instanceId);
    await materializer.create(ctxOf(manifest, instanceId, { packages: 'plugin-acl' }));
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-mcp-packages`)).toBe('plugin-acl');

    await materializer.update(ctxOf(manifest, instanceId, {}));
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-mcp-packages`)).toBeNull();
    expect(servers()[0]!.auth).toBe('none');
    expect(servers()[0]!.headers).toBeUndefined();
  });

  it('可选 header 的输入 / 存值只有空白：按留空处理，不写指向空 secret 的 header', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(OPTIONAL_ONLY_TEMPLATE);
    const instanceId = 'pli_opt_blank';
    const serverId = serverIdOf(instanceId);
    await materializer.create(ctxOf(manifest, instanceId, { packages: 'plugin-acl' }));
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-mcp-packages`)).toBe('plugin-acl');

    // A stored whitespace-only secret counts as absent (not as a value whose secret is
    // then removed) — the header stays off and the stale mirror is cleared.
    await materializer.update({
      ...ctxOf(manifest, instanceId, { packages: '   ' }),
      readStoredSecret: async (key: string) => (key === 'packages' ? '   ' : null),
    });
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-mcp-packages`)).toBeNull();
    expect(servers()[0]!.auth).toBe('none');
    expect(servers()[0]!.headers).toBeUndefined();
  });
});

/**
 * 实例表单字段：可选 header 的 `title` / `description` 覆盖生效；未声明时回落到
 * header 名与按 scheme 生成的说明；`required` 缺省 true。
 */
describe('mcp instance form fields (optional header overrides)', () => {
  it('required 缺省 / title / description 覆盖，敏感与掩码语义不变', () => {
    const manifest = manifestOf({
      kind: 'http',
      id: 'docs',
      url: 'https://docs.example.com/openapi/mcp',
      auth: 'headers',
      headers: [
        { name: 'Authorization', key: 'token', scheme: 'bearer', required: true },
        {
          name: 'x-mcp-packages',
          key: 'packages',
          required: false,
          title: '系统管理能力（可选）',
          description: '留空则只能读写业务数据。',
        },
      ],
    });
    const fields = capabilityKindOf('mcp').instanceFields(manifest);
    expect(fields.find((field) => field.key === 'token')).toMatchObject({
      title: 'Authorization',
      required: true,
      sensitive: true,
      masked: false,
      multiple: false,
    });
    expect(fields.find((field) => field.key === 'token')?.description).toContain('Bearer');
    expect(fields.find((field) => field.key === 'packages')).toMatchObject({
      title: '系统管理能力（可选）',
      description: '留空则只能读写业务数据。',
      required: false,
      sensitive: true,
      masked: false,
      multiple: false,
    });
  });

  it('固定值 header 不生成实例表单字段（只有备注名）', () => {
    const manifest = manifestOf({
      kind: 'http',
      id: 'docs',
      url: 'https://docs.example.com/openapi/mcp',
      auth: 'headers',
      headers: [
        { name: 'Authorization', key: 'token', scheme: 'bearer' },
        { name: 'x-mcp-packages', value: '@*' },
      ],
    });
    const keys = capabilityKindOf('mcp')
      .instanceFields(manifest)
      .map((field) => field.key);
    expect(keys).toEqual(['label', 'token']);
  });
});

/**
 * 固定值 header（清单 `value`，2026-12）：无实例表单字段，请求恒定携带清单里的值，
 * 值不落 secrets；从「可填 header」升级为固定值时清掉旧的 mcp 侧镜像。
 */
describe('mcp materializer fixed-value headers', () => {
  const FIXED_TEMPLATE = {
    kind: 'http' as const,
    id: 'docs',
    name: '文档服务',
    url: 'https://docs.example.com/openapi/mcp',
    auth: 'headers' as const,
    maxTools: 512,
    headers: [
      { name: 'Authorization', key: 'token', scheme: 'bearer' as const, required: true },
      { name: 'x-mcp-packages', value: '@*' },
    ],
  };

  it('create：固定值原样进 headers、不写 secret；可填 header 照常写 secret', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_fixed_create';
    const serverId = serverIdOf(instanceId);
    await materializer.create(ctxOf(manifestOf(FIXED_TEMPLATE), instanceId, { token: 'abc' }));
    const server = servers()[0]!;
    expect(server.auth).toBe('headers');
    expect(server.maxTools).toBe(512);
    expect(server.headers).toEqual({
      Authorization: 'secret:header:Authorization',
      'x-mcp-packages': '@*',
    });
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-mcp-packages`)).toBeNull();
  });

  it('固定值 header 是唯一 header 时 auth = headers，且不产生 secret', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_fixed_only';
    const serverId = serverIdOf(instanceId);
    await materializer.create(
      ctxOf(
        manifestOf({
          kind: 'http',
          id: 'docs',
          url: 'https://docs.example.com/openapi/mcp',
          auth: 'headers',
          headers: [{ name: 'x-flag', value: 'on' }],
        }),
        instanceId,
        {},
      ),
    );
    const server = servers()[0]!;
    expect(server.auth).toBe('headers');
    expect(server.maxTools).toBeUndefined();
    expect(server.headers).toEqual({ 'x-flag': 'on' });
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:x-flag`)).toBeNull();
  });

  it('update：可填 header 改为固定值后清掉旧 secret，请求改用清单值', async () => {
    const { deps, servers, secretStore } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_fixed_migrate';
    const serverId = serverIdOf(instanceId);
    const fillable = manifestOf({
      kind: 'http',
      id: 'docs',
      name: '文档服务',
      url: 'https://docs.example.com/openapi/mcp',
      auth: 'headers',
      headers: [
        { name: 'Authorization', key: 'token', scheme: 'bearer' },
        { name: 'x-mcp-packages', key: 'packages' },
      ],
    });
    await materializer.create(
      ctxOf(fillable, instanceId, { token: 'abc', packages: 'plugin-acl' }),
    );
    expect(secretStore.get(`mcp:${serverId}:header:x-mcp-packages`)).toBe('plugin-acl');

    await materializer.update(ctxOf(manifestOf(FIXED_TEMPLATE), instanceId, { token: 'abc' }));
    expect(servers()[0]!.headers).toEqual({
      Authorization: 'secret:header:Authorization',
      'x-mcp-packages': '@*',
    });
    expect(secretStore.get(`mcp:${serverId}:header:x-mcp-packages`)).toBeUndefined();
  });

  it('update：settings 已提交后 revoke 失败不回滚新 secret', async () => {
    const { deps, servers } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const instanceId = 'pli_fixed_revoke_fail';
    const serverId = serverIdOf(instanceId);
    await materializer.create(ctxOf(manifestOf(FIXED_TEMPLATE), instanceId, { token: 'old' }));
    deps.revokeMcpServerChanges = async () => {
      throw new Error('revoke failed');
    };
    await expect(
      materializer.update(ctxOf(manifestOf(FIXED_TEMPLATE), instanceId, { token: 'new' })),
    ).rejects.toThrow('revoke failed');
    // settings 已经指向新 server，secret 必须保留新值（回滚会制造 settings ↔ secret 不一致）。
    expect(await deps.secrets.getValue(`mcp:${serverId}:header:Authorization`)).toBe('new');
    expect(servers()[0]!.headers).toEqual({
      Authorization: 'secret:header:Authorization',
      'x-mcp-packages': '@*',
    });
  });
});

describe('mcp materializer: bundled MCPB template (one account per instance)', () => {
  const BUNDLED_TEMPLATE = {
    kind: 'mcpb' as const,
    id: 'aliyun',
    name: '阿里云 OpenAPI',
    file: 'mcp/aliyun.mcpb',
    instanceFields: [
      { key: 'note', type: 'string' as const, title: '备注', required: false },
      { key: 'token', type: 'string' as const, title: 'Token', required: true, sensitive: true },
      { key: 'site', type: 'string' as const, title: '站点', required: false },
    ],
  };

  it('create lands a stdio server with the bundle source and mirrored env secrets', async () => {
    const { deps, servers, secretStore, autoEnabled } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(BUNDLED_TEMPLATE);
    const instanceId = 'pli_aliyun1';
    const serverId = serverIdOf(instanceId);

    const result = await materializer.create(
      ctxOf(manifest, instanceId, { token: 'ak-secret', site: 'CN', note: '生产账号' }),
    );

    expect(result.title).toBe('生产账号');
    expect(servers()).toHaveLength(1);
    const server = servers()[0]!;
    expect(server.transport).toBe('stdio');
    expect(server.command).toBe('/resolved/uv');
    expect(server.source).toEqual({
      kind: 'instance',
      pluginId: PLUGIN_ID,
      instanceId,
      mcpb: { name: 'bundle', version: '1.0.0', sha256: 'a'.repeat(64) },
    });
    expect(server.env).toEqual({
      TOKEN: 'secret:env:token',
      SITE: 'CN',
      KEPCUP_INSTANCE_LOGIN_UI: '1',
      KEPCUP_INSTANCE_PASSWORD_LOGIN_UI: '1',
    });
    expect(secretStore.get(`mcp:${serverId}:env:token`)).toBe('ak-secret');
    expect(autoEnabled).toEqual([{ serverId, trigger: 'instance-create' }]);
  });

  it('update replaces the env secret and note; remove releases the bundle slot', async () => {
    const { deps, servers, secretStore, released } = makeDeps();
    const materializer = createMcpMaterializer(deps);
    const manifest = manifestOf(BUNDLED_TEMPLATE);
    const instanceId = 'pli_aliyun2';
    const serverId = serverIdOf(instanceId);

    await materializer.create(ctxOf(manifest, instanceId, { token: 'old', note: '旧' }));
    await materializer.update(ctxOf(manifest, instanceId, { token: 'new', note: '新' }));

    expect(secretStore.get(`mcp:${serverId}:env:token`)).toBe('new');
    expect(servers()).toHaveLength(1);

    await materializer.remove({
      pluginId: PLUGIN_ID,
      instanceId,
      kind: 'mcp',
      title: '新',
    });
    expect(servers()).toEqual([]);
    expect(released).toEqual([serverId]);
  });
});
