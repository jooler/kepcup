import { describe, expect, it } from 'vitest';
import {
  PLUGIN_FORMAT_VERSION,
  PLUGIN_INSTANCE_KINDS,
  PLUGIN_MANIFEST_MAX_BYTES,
  PLUGIN_MCP_KEY_PATTERN,
  PLUGIN_MAX_CONNECTORS,
  PLUGIN_MAX_MAIL,
  PLUGIN_MAX_MCP,
  PLUGIN_MAX_SKILLS,
  PLUGIN_RESERVED_NAMESPACES,
  PLUGIN_SOURCE_PREFIX,
  isReservedPluginNamespace,
  isSafePluginRelPath,
  mcpHeaderFieldKey,
  mcpHeaderTemplateOf,
  parsePluginSkillSource,
  pluginCapabilitySummary,
  pluginCapabilitySummaryFromCategories,
  pluginFieldSchema,
  pluginFieldSummaryOf,
  pluginFieldValueSchema,
  pluginMcpInstanceLoginSchema,
  capabilityFactsOf,
  pluginIdSchema,
  pluginManifestSchema,
  pluginNamespaceOf,
  pluginRelPathSchema,
  pluginSkillSource,
  pluginVersionSchema,
  type PluginManifest,
} from '../../src/index.js';

/**
 * 插件清单契约（D104，todo/plugin-system/P0a-1-foundation.md 步骤 2.1）：strict schema、
 * 跨贡献去重、相对路径守卫、来源标记往返。清单未知字段一律拒绝——`tier` 之类自声明
 * 进不来。
 */

const minimalManifest = {
  format_version: 1,
  id: 'io.github.alice/doc-tools',
  name: '文档工具集',
  version: '1.2.0',
  usage: '启用即可使用，无需再绑定任何账号。',
  contributions: { skills: [{ dir: 'skills/docx' }] },
} satisfies Record<string, unknown>;

const parse = (input: unknown) => pluginManifestSchema.parse(input);

describe('plugin manifest schema', () => {
  it('accepts the minimal manifest (one skill) with defaults applied', () => {
    const manifest = parse(minimalManifest);
    expect(manifest.format_version).toBe(PLUGIN_FORMAT_VERSION);
    expect(manifest.description).toBe('');
    expect(manifest.contributions.connectors).toEqual([]);
    expect(manifest.contributions.mcp).toEqual([]);
    expect(manifest.contributions.mail).toEqual([]);
  });

  it('is strict: unknown fields like tier / categories are rejected', () => {
    expect(() => parse({ ...minimalManifest, tier: 'verified' })).toThrow();
    expect(() => parse({ ...minimalManifest, categories: ['productivity'] })).toThrow();
    expect(() => parse({ ...minimalManifest, permissions: ['fs'] })).toThrow();
  });

  it('usage defaults to empty for legacy manifests and is capped at 500 chars', () => {
    // 2026-11-03（51 §15.8）：新包必填由安装管线 / validate / 签名脚本强制；
    // schema 对存量已装清单回落空串，保证旧版本可读、可更新。
    expect(parse({ ...minimalManifest, usage: undefined }).usage).toBe('');
    expect(() => parse({ ...minimalManifest, usage: 'x'.repeat(501) })).toThrow();
  });

  it('rejects format_version 2 (schema is the last line of defense)', () => {
    expect(() => parse({ ...minimalManifest, format_version: 2 })).toThrow();
  });

  it('rejects an empty contributions set', () => {
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: { skills: [], connectors: [], mcp: [], mail: [] },
      }),
    ).toThrow(/至少要包含一类贡献/);
  });

  it('rejects a duplicate mcp id across the mcpb / http kinds', () => {
    const manifest = {
      ...minimalManifest,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          { kind: 'mcpb', id: 'dbtools', file: 'mcp/dbtools.mcpb' },
          { kind: 'http', id: 'dbtools', url: 'https://mcp.example.com/mcp' },
        ],
        mail: [],
      },
    };
    const result = pluginManifestSchema.safeParse(manifest);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(['contributions', 'mcp', 1, 'id']);
    }
  });

  it('rejects duplicate skill dirs, connector files, mcpb files and mail ids', () => {
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: { skills: [{ dir: 'skills/a' }, { dir: 'skills/A' }] },
      }),
    ).toThrow(/重复项/);
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: {
          skills: [],
          connectors: [{ file: 'connectors/a/server.json' }, { file: 'connectors/A/server.json' }],
        },
      }),
    ).toThrow(/重复项/);
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            { kind: 'mcpb', id: 'a', file: 'mcp/a.mcpb' },
            { kind: 'mcpb', id: 'b', file: 'mcp/A.mcpb' },
          ],
        },
      }),
    ).toThrow(/重复项/);
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [
            {
              id: 'fast',
              label: 'Fast',
              imap: { host: 'i', port: 993, secure: 'ssl' },
              smtp: { host: 's', port: 465, secure: 'ssl' },
            },
            {
              id: 'FAST',
              label: 'Fast',
              imap: { host: 'i', port: 993, secure: 'ssl' },
              smtp: { host: 's', port: 465, secure: 'ssl' },
            },
          ],
        },
      }),
    ).toThrow(/重复项/);
  });

  it('points the mcpb-file duplicate issue at the index in the full mcp array', () => {
    const result = pluginManifestSchema.safeParse({
      ...minimalManifest,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          { kind: 'http', id: 'docs', url: 'https://mcp.example.com/mcp' },
          { kind: 'mcpb', id: 'a', file: 'mcp/x.mcpb' },
          { kind: 'mcpb', id: 'b', file: 'mcp/X.mcpb' },
        ],
        mail: [],
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      // The index must be the position inside `mcp` (2), not inside the mcpb-only subset (1).
      expect(result.error.issues[0]?.path).toEqual(['contributions', 'mcp', 2, 'file']);
    }
  });

  it('rejects a non-URL http contribution and a non-mcpb file', () => {
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [{ kind: 'http', id: 'docs', url: 'not a url' }],
        },
      }),
    ).toThrow();
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [{ kind: 'mcpb', id: 'a', file: 'mcp/a.zip' }],
        },
      }),
    ).toThrow();
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: { skills: [], connectors: [{ file: 'connectors/a/server.yaml' }] },
      }),
    ).toThrow();
  });

  it('applies the mail defaults (P3: a mail contribution requires instances: [mail])', () => {
    const manifest = parse({
      ...minimalManifest,
      instances: ['mail'],
      contributions: {
        skills: [],
        connectors: [],
        mcp: [],
        mail: [
          {
            id: 'fastmail',
            label: 'Fastmail',
            imap: { host: 'imap.fastmail.com', port: 993, secure: 'ssl' },
            smtp: { host: 'smtp.fastmail.com', port: 465, secure: 'ssl' },
          },
        ],
      },
    }) as PluginManifest;
    const template = manifest.contributions.mail[0]!;
    expect(template.defaultMode).toBe('auto');
    expect(template.defaultPollSec).toBe(300);
    expect(template.minPollSec).toBe(60);
    expect(template.imap.port).toBe(993);
    expect(template.smtp.secure).toBe('ssl');
  });

  it('mail contribution rules: requires instances, at most one, paired hosts, no builtin field keys', () => {
    const vendor = {
      id: 'fastmail',
      label: 'Fastmail',
      imap: { host: 'imap.fastmail.com', port: 993, secure: 'ssl' },
      smtp: { host: 'smtp.fastmail.com', port: 465, secure: 'ssl' },
    };
    // A mail contribution without instances: ['mail'] is rejected.
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: { skills: [], connectors: [], mcp: [], mail: [vendor] },
      }),
    ).toThrow();
    // At most one mail contribution.
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['mail'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [vendor, { ...vendor, id: 'other' }],
        },
      }),
    ).toThrow();
    // Hosts must be locked on both sides or neither.
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['mail'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [{ ...vendor, smtp: { host: '', port: 465, secure: 'ssl' } }],
        },
      }),
    ).toThrow();
    // instanceFields may not shadow the kind's built-in keys and may not repeat.
    const generic = (instanceFields: Array<Record<string, unknown>>): unknown => ({
      ...minimalManifest,
      instances: ['mail'],
      contributions: {
        skills: [],
        connectors: [],
        mcp: [],
        mail: [
          {
            id: 'generic',
            label: '通用邮箱',
            imap: { host: '', port: 993, secure: 'ssl' },
            smtp: { host: '', port: 465, secure: 'ssl' },
            instanceFields,
          },
        ],
      },
    });
    expect(() =>
      parse(
        generic([
          { key: 'password', type: 'string', title: '授权码', required: true, sensitive: true },
        ]),
      ),
    ).toThrow();
    expect(() =>
      parse(
        generic([
          { key: 'vendorPlan', type: 'string', title: '套餐' },
          { key: 'vendorPlan', type: 'string', title: '套餐' },
        ]),
      ),
    ).toThrow();
    expect(
      parse(generic([{ key: 'vendorPlan', type: 'string', title: '套餐' }])).contributions.mail[0]!
        .instanceFields,
    ).toHaveLength(1);
  });

  it('rejects http (non-https) author url / homepage / helpUrl', () => {
    expect(() => parse({ ...minimalManifest, homepage: 'http://example.com' })).toThrow();
    expect(() =>
      parse({ ...minimalManifest, author: { name: 'A', url: 'http://a.example' } }),
    ).toThrow();
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [
            {
              id: 'fastmail',
              label: 'Fast',
              imap: { host: 'i', port: 993, secure: 'ssl' },
              smtp: { host: 's', port: 465, secure: 'ssl' },
              helpUrl: 'http://help.example',
            },
          ],
        },
      }),
    ).toThrow();
  });

  it('exposes the documented limits', () => {
    expect(PLUGIN_MAX_SKILLS).toBe(50);
    expect(PLUGIN_MAX_CONNECTORS).toBe(20);
    expect(PLUGIN_MAX_MCP).toBe(10);
    expect(PLUGIN_MAX_MAIL).toBe(10);
    expect(PLUGIN_MANIFEST_MAX_BYTES).toBe(65536);
    expect(PLUGIN_SOURCE_PREFIX).toBe('plugin://');
    expect(PLUGIN_RESERVED_NAMESPACES).toEqual(['com.kepcup', 'local.kepcup']);
    expect(PLUGIN_MCP_KEY_PATTERN.test('db-tools1')).toBe(true);
    expect(PLUGIN_MCP_KEY_PATTERN.test('Db')).toBe(false);
  });
});

describe('pluginRelPathSchema', () => {
  const rejected = [
    '..',
    '../x',
    'a/../..',
    '/abs',
    '\\back',
    'a\\b',
    'a:b',
    'a//b',
    'a/',
    'a/.',
    'a/..',
    'a\0b',
    'a\nb',
    ''.padEnd(301, 'a'),
  ];
  for (const value of rejected) {
    it(`rejects ${JSON.stringify(value.length > 40 ? `${value.slice(0, 12)}…(${value.length})` : value)}`, () => {
      expect(pluginRelPathSchema.safeParse(value).success).toBe(false);
      expect(isSafePluginRelPath(value)).toBe(false);
    });
  }
  it('accepts normal relative paths', () => {
    expect(pluginRelPathSchema.safeParse('skills/docx/SKILL.md').success).toBe(true);
    expect(pluginRelPathSchema.safeParse('mcp/db.mcpb').success).toBe(true);
  });
});

describe('plugin identity helpers', () => {
  it('extracts the lower-cased namespace', () => {
    expect(pluginNamespaceOf('io.github.Alice/doc-tools')).toBe('io.github.alice');
    expect(pluginNamespaceOf('com.kepcup/starter-skills')).toBe('com.kepcup');
  });

  it('detects reserved namespaces case-insensitively', () => {
    expect(isReservedPluginNamespace('com.kepcup')).toBe(true);
    expect(isReservedPluginNamespace('Local.KepCup')).toBe(true);
    expect(isReservedPluginNamespace('io.github.alice')).toBe(false);
  });

  it('pluginIdSchema matches the Registry namespace rule', () => {
    expect(pluginIdSchema.safeParse('io.github.alice/doc-tools').success).toBe(true);
    expect(pluginIdSchema.safeParse('com.kepcup/starter-skills').success).toBe(true);
    expect(pluginIdSchema.safeParse('no-slash').success).toBe(false);
    expect(pluginIdSchema.safeParse('ns/..').success).toBe(false);
  });

  it('pluginVersionSchema accepts semver and rejects loose strings', () => {
    expect(pluginVersionSchema.safeParse('1.2.0').success).toBe(true);
    expect(pluginVersionSchema.safeParse('1.2.0-beta.1+build').success).toBe(true);
    expect(pluginVersionSchema.safeParse('1.2').success).toBe(false);
    expect(pluginVersionSchema.safeParse('v1.2.0').success).toBe(false);
  });
});

describe('plugin skill source marker', () => {
  it('round-trips', () => {
    const source = pluginSkillSource('io.github.alice/doc-tools', 'docx');
    expect(source).toBe('plugin://io.github.alice/doc-tools/docx');
    expect(parsePluginSkillSource(source)).toEqual({
      pluginId: 'io.github.alice/doc-tools',
      skillName: 'docx',
    });
  });

  const malformed = [
    '',
    'preset://io.github.alice/x/docx',
    'plugin://io.github.alice',
    'plugin://io.github.alice/',
    'plugin://io.github.alice/x/',
    'plugin://io.github.alice/x/docx/extra',
    'plugin:////docx',
    'https://example.com/a/b',
  ];
  for (const value of malformed) {
    it(`returns null for ${value === '' ? 'empty string' : value}`, () => {
      expect(parsePluginSkillSource(value)).toBeNull();
    });
  }
});

describe('declarative fields & instances (D105)', () => {
  it('a pure-instance manifest with config fields is valid', () => {
    // P3：mail 实例声明必须伴随 mail 贡献（供给规范），纯实例形态只剩 mcp。
    const manifest = parse({
      format_version: 1,
      id: 'app.kepcup.example/tools-x',
      name: '示例工具',
      version: '1.0.0',
      usage: '启用即可使用。',
      instances: ['mcp'],
      config: {
        fields: [{ key: 'pollSec', type: 'number', title: '轮询间隔（秒）', min: 60, max: 3600 }],
      },
    });
    expect(manifest.instances).toEqual(['mcp']);
    expect(manifest.config?.fields[0]?.key).toBe('pollSec');
    expect(manifest.config?.fields[0]?.required).toBe(false);
    // 反向校验：instances 带 mail 而无 mail 贡献 → 拒绝（审查 P2-1）。
    expect(() =>
      parse({
        format_version: 1,
        id: 'app.kepcup.example/mail-y',
        name: '示例邮件',
        version: '1.0.0',
        instances: ['mail'],
      }),
    ).toThrow();
  });

  it('accepts env declarations on config fields and rejects malformed names', () => {
    // config.fields[].env：合法大写 env 名接受，投影进 summary（命令环境注入用）。
    const manifest = pluginManifestSchema.parse({
      ...minimalManifest,
      config: {
        fields: [{ key: 'apiToken', type: 'string', title: 'Token', env: 'MINERU_TOKEN' }],
      },
    });
    expect(manifest.config?.fields[0]?.env).toBe('MINERU_TOKEN');
    const summary = pluginFieldSummaryOf(manifest.config!.fields[0]!);
    expect(summary.env).toBe('MINERU_TOKEN');
    // 非法 env 名（小写 / 数字开头 / 含连字符）拒绝。
    for (const bad of ['mineru_token', '1TOKEN', 'MINERU-TOKEN', '']) {
      expect(
        pluginManifestSchema.safeParse({
          ...minimalManifest,
          config: { fields: [{ key: 'a', type: 'string', title: 'A', env: bad }] },
        }).success,
        `env "${bad}" should be rejected`,
      ).toBe(false);
    }
    // 保留名拒绝（NODE_OPTIONS / BASH_ENV / LD_* 等——插件值不得抢占宿主 / 解释器变量）。
    for (const reserved of [
      'PATH',
      'HOME',
      'NODE_OPTIONS',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'GIT_DIR',
      'NPM_CONFIG_CACHE',
      'AWS_SECRET_ACCESS_KEY',
    ]) {
      expect(
        pluginManifestSchema.safeParse({
          ...minimalManifest,
          config: { fields: [{ key: 'a', type: 'string', title: 'A', env: reserved }] },
        }).success,
        `env "${reserved}" should be rejected as reserved`,
      ).toBe(false);
    }
    // masked 只对非 multiple 的 string 字段有效（其余组合 schema 拒绝）。
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        config: { fields: [{ key: 'a', type: 'number', title: 'A', masked: true }] },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        config: {
          fields: [{ key: 'a', type: 'string', title: 'A', masked: true, multiple: true }],
        },
      }).success,
    ).toBe(false);
  });

  it('rejects duplicate config keys and duplicate instance kinds', () => {
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        config: {
          fields: [
            { key: 'a', type: 'string', title: 'A' },
            { key: 'a', type: 'string', title: 'A2' },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        instances: ['mail', 'mail'],
      }).success,
    ).toBe(false);
  });

  it('rejects unknown instance kinds and bad field shapes', () => {
    expect(pluginManifestSchema.safeParse({ ...minimalManifest, instances: ['sms'] }).success).toBe(
      false,
    );
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        config: { fields: [{ key: 'a', type: 'json', title: 'A' }] },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        config: { fields: [{ key: 'has space', type: 'string', title: 'A' }] },
      }).success,
    ).toBe(false);
  });

  it('caps config fields and instances at the documented limits', () => {
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        config: {
          fields: Array.from({ length: 33 }, (_, i) => ({
            key: `f${i}`,
            type: 'string',
            title: `F${i}`,
          })),
        },
      }).success,
    ).toBe(false);
    // Only two kinds exist; >4 entries is structurally impossible without duplicates, so
    // the cap is asserted through the duplicate rejection above.
  });
});

describe('mcp http template (P4-M2)', () => {
  const base = {
    format_version: 1,
    id: 'app.kepcup.example/doc-x',
    name: '文档平台',
    version: '1.0.0',
    usage: '启用后在插件卡里添加服务。',
    instances: ['mcp'],
    contributions: { skills: [], connectors: [] },
  } satisfies Record<string, unknown>;

  it('vendor lock: url + headers template with an explicit field key parses with defaults', () => {
    const manifest = parse({
      ...base,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          {
            kind: 'http',
            id: 'docs',
            name: '文档服务',
            url: 'https://docs.example.com/openapi/mcp',
            auth: 'headers',
            headers: [{ name: 'Authorization', key: 'token' }],
          },
        ],
      },
    });
    const entry = manifest.contributions.mcp[0];
    if (entry.kind !== 'http') throw new Error('expected http');
    expect(entry.auth).toBe('headers');
    expect(entry.urlSensitive).toBeUndefined();
    expect(mcpHeaderFieldKey(entry.headers![0]!)).toBe('token');
  });

  it('header scheme: `scheme: bearer` 可选声明并保留；未知方案被拒', () => {
    const manifest = parse({
      ...base,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          {
            kind: 'http',
            id: 'docs',
            url: 'https://docs.example.com/openapi/mcp',
            auth: 'headers',
            headers: [
              { name: 'Authorization', key: 'token', scheme: 'bearer' },
              { name: 'X-Api-Key', key: 'apiKey' },
            ],
          },
        ],
      },
    });
    const entry = manifest.contributions.mcp[0];
    if (entry.kind !== 'http') throw new Error('expected http');
    expect(entry.headers?.[0]?.scheme).toBe('bearer');
    expect(entry.headers?.[1]?.scheme).toBeUndefined();
    // 按名字查模板（大小写不敏感）——发送侧归一化就靠它定位声明。
    expect(mcpHeaderTemplateOf(entry, 'authorization')?.scheme).toBe('bearer');
    expect(mcpHeaderTemplateOf(entry, 'X-API-KEY')?.scheme).toBeUndefined();
    expect(mcpHeaderTemplateOf(entry, 'X-Other')).toBeUndefined();
    expect(mcpHeaderTemplateOf(undefined, 'Authorization')).toBeUndefined();

    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/openapi/mcp',
              auth: 'headers',
              headers: [{ name: 'Authorization', scheme: 'basic' }],
            },
          ],
        },
      }).success,
    ).toBe(false);
  });

  it('header template: required / title / description 解析；required 缺省 true；未知键仍被拒', () => {
    const manifest = parse({
      ...base,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          {
            kind: 'http',
            id: 'docs',
            url: 'https://docs.example.com/openapi/mcp',
            auth: 'headers',
            headers: [
              { name: 'Authorization', key: 'token', scheme: 'bearer' },
              {
                name: 'x-mcp-packages',
                key: 'packages',
                required: false,
                title: '系统管理能力（可选）',
                description: '留空则只能读写业务数据。',
              },
            ],
          },
        ],
      },
    });
    const entry = manifest.contributions.mcp[0];
    if (entry.kind !== 'http') throw new Error('expected http');
    expect(entry.headers?.[0]?.required).toBe(true);
    expect(entry.headers?.[1]).toMatchObject({
      required: false,
      title: '系统管理能力（可选）',
      description: '留空则只能读写业务数据。',
    });

    // strictObject：未知 header 键仍然被拒（新增字段不是开放字典）。
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/openapi/mcp',
              auth: 'headers',
              headers: [{ name: 'Authorization', unknown: true }],
            },
          ],
        },
      }).success,
    ).toBe(false);
  });

  it('header 名称大小写不敏感去重：同名不同 key 也被拒', () => {
    const withHeaders = (headers: Array<Record<string, unknown>>) =>
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/openapi/mcp',
              auth: 'headers',
              headers,
            },
          ],
        },
      });

    // 同名（key 不同）与同名不同大小写 = 同一根 wire header：一律拒绝。
    for (const headers of [
      [
        { name: 'X-Api-Key', key: 'primary' },
        { name: 'X-Api-Key', key: 'secondary' },
      ],
      [
        { name: 'X-Api-Key', key: 'primary' },
        { name: 'x-api-key', key: 'secondary' },
      ],
    ]) {
      const result = withHeaders(headers);
      expect(result.success).toBe(false);
      if (result.success) continue;
      const issue = result.error.issues.find((item) => item.path.includes('headers'));
      expect(issue?.path).toEqual(['contributions', 'mcp', 0, 'headers', 1, 'name']);
      expect(issue?.message).toContain('header 名称重复');
    }
  });

  it('fixed-value header: parses without a field key', () => {
    const manifest = parse({
      ...base,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          {
            kind: 'http',
            id: 'docs',
            url: 'https://docs.example.com/openapi/mcp',
            auth: 'headers',
            headers: [
              { name: 'Authorization', key: 'token', scheme: 'bearer' },
              { name: 'x-mcp-packages', value: '@*' },
            ],
          },
        ],
      },
    });
    const entry = manifest.contributions.mcp[0];
    if (entry.kind !== 'http') throw new Error('expected http');
    expect(entry.headers?.[1]).toMatchObject({
      name: 'x-mcp-packages',
      value: '@*',
      required: true,
    });
    // 固定值 header 不生成实例字段：字段键只看可填 header。
    expect(mcpHeaderFieldKey(entry.headers![0])).toBe('token');

    // 固定值 header 不参与实例字段键去重（它没有字段）。
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/openapi/mcp',
              auth: 'headers',
              headers: [
                { name: 'X-Flag', value: 'on' },
                { name: 'X-Flag-2', key: 'x-flag' },
              ],
            },
          ],
        },
      }).success,
    ).toBe(true);
  });

  it('fixed-value header: conflicting fields, credential names and malformed values are rejected', () => {
    const withHeaders = (headers: Array<Record<string, unknown>>) =>
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/openapi/mcp',
              auth: 'headers',
              headers,
            },
          ],
        },
      });
    const expectIssueAt = (headers: Array<Record<string, unknown>>, field: string) => {
      const result = withHeaders(headers);
      expect(result.success).toBe(false);
      if (result.success) return;
      expect(result.error.issues.some((issue) => issue.path.at(-1) === field)).toBe(true);
    };

    expectIssueAt([{ name: 'X-Flag', value: 'on', key: 'flag' }], 'key');
    expectIssueAt([{ name: 'X-Flag', value: 'on', scheme: 'bearer' }], 'scheme');
    expectIssueAt([{ name: 'X-Flag', value: 'on', required: false }], 'required');
    expectIssueAt([{ name: 'X-Flag', value: 'on', title: 'Flag' }], 'title');
    expectIssueAt([{ name: 'X-Flag', value: 'on', description: 'always on' }], 'description');
    // 空值 / 前后空白 / 换行都不是可发送的固定 header 值。
    expect(withHeaders([{ name: 'X-Flag', value: '' }]).success).toBe(false);
    expect(withHeaders([{ name: 'X-Flag', value: ' on' }]).success).toBe(false);
    expect(withHeaders([{ name: 'X-Flag', value: 'a\r\nb' }]).success).toBe(false);
    // 固定值不能被发送侧误当成 secrets 占位符（env / header 两种前缀都不行）。
    expect(withHeaders([{ name: 'X-Flag', value: 'secret:header:token' }]).success).toBe(false);
    expect(withHeaders([{ name: 'X-Flag', value: 'secret:env:token' }]).success).toBe(false);
    // 值会进入 HTTP header：只允许可打印 ASCII + TAB。
    expect(withHeaders([{ name: 'X-Flag', value: '中文' }]).success).toBe(false);
    expect(withHeaders([{ name: 'X-Flag', value: 'a\u0000b' }]).success).toBe(false);
    // 固定值不能用于凭据类 header（必须走 key + secrets）。
    expect(withHeaders([{ name: 'Authorization', value: 'Bearer x' }]).success).toBe(false);
    expect(withHeaders([{ name: 'Cookie', value: 'a=b' }]).success).toBe(false);
  });

  it('fixed-projection http contributions reject headers (the projector never sends them)', () => {
    const result = pluginManifestSchema.safeParse({
      ...minimalManifest,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          {
            kind: 'http',
            id: 'fixed',
            url: 'https://mcp.example.com/mcp',
            auth: 'headers',
            headers: [{ name: 'X-Flag', value: 'on' }],
          },
        ],
      },
    });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(
      result.error.issues.some(
        (issue) =>
          issue.path.join('.') === 'contributions.mcp' && issue.message.includes('headers'),
      ),
    ).toBe(true);
  });

  it('maxTools: http 模版可放宽工具数上限；越界被拒', () => {
    const manifest = parse({
      ...base,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          {
            kind: 'http',
            id: 'docs',
            url: 'https://docs.example.com/openapi/mcp',
            maxTools: 512,
          },
        ],
      },
    });
    const entry = manifest.contributions.mcp[0];
    if (entry.kind !== 'http') throw new Error('expected http');
    expect(entry.maxTools).toBe(512);

    const withMax = (maxTools: number) =>
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            { kind: 'http', id: 'docs', url: 'https://docs.example.com/openapi/mcp', maxTools },
          ],
        },
      });
    expect(withMax(0).success).toBe(false);
    expect(withMax(1025).success).toBe(false);
    expect(withMax(1.5).success).toBe(false);
    // mcpb 模版没有 maxTools 字段（strictObject），只能由 http 贡献声明。
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'mcpb',
              id: 'bundle',
              file: 'mcp/bundle.mcpb',
              instanceFields: [{ key: 'token', type: 'string', title: 'Token' }],
              maxTools: 128,
            },
          ],
        },
      }).success,
    ).toBe(false);
  });

  it('generic template: empty url + urlSensitive parses; header key defaults to lower-cased name', () => {
    const manifest = parse({
      ...base,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [{ kind: 'http', id: 'any', url: '', urlSensitive: true }],
      },
    });
    const entry = manifest.contributions.mcp[0];
    if (entry.kind !== 'http') throw new Error('expected http');
    expect(entry.url).toBe('');
    expect(entry.urlSensitive).toBe(true);
    expect(entry.auth).toBe('none');
    expect(entry.headers).toBeUndefined();
  });

  it('pairing: mcpb template requires instanceFields; >1 mcp template rejected; empty url without instances rejected', () => {
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [{ kind: 'mcpb', id: 'bundled', file: 'mcp/x.mcpb' }],
        },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'mcpb',
              id: 'bundled',
              file: 'mcp/x.mcpb',
              instanceFields: [
                {
                  key: 'token',
                  type: 'string',
                  title: 'Token',
                  required: true,
                  sensitive: true,
                },
              ],
            },
          ],
        },
      }).success,
    ).toBe(true);
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            { kind: 'http', id: 'a', url: 'https://a.example.com/mcp' },
            { kind: 'http', id: 'b', url: 'https://b.example.com/mcp' },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...minimalManifest,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [{ kind: 'http', id: 'generic', url: '' }],
        },
      }).success,
    ).toBe(false);
  });

  it('template field-key clashes: builtin keys, duplicate header keys, instanceFields clashes rejected', () => {
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: '',
              headers: [{ name: 'Label' }], // lower-cases to the builtin `label`
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/mcp',
              auth: 'headers',
              headers: [{ name: 'A' }, { name: 'a' }], // case-insensitive key collision
            },
          ],
        },
      }).success,
    ).toBe(false);
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/mcp',
              instanceFields: [{ key: 'url', type: 'string', title: 'URL' }],
            },
          ],
        },
      }).success,
    ).toBe(false);
    // auth 'none' with declared headers is a contradiction.
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'http',
              id: 'docs',
              url: 'https://docs.example.com/mcp',
              headers: [{ name: 'Authorization' }],
            },
          ],
        },
      }).success,
    ).toBe(false);
    // auth 'headers' without headers is a contradiction.
    expect(
      pluginManifestSchema.safeParse({
        ...base,
        contributions: {
          skills: [],
          connectors: [],
          mcp: [{ kind: 'http', id: 'docs', url: 'https://docs.example.com/mcp', auth: 'headers' }],
        },
      }).success,
    ).toBe(false);
  });

  it('without instances(mcp) the legacy fixed-projection shape still parses (url required)', () => {
    const manifest = parse({
      ...minimalManifest,
      contributions: {
        skills: [],
        connectors: [],
        mcp: [{ kind: 'http', id: 'fixed', url: 'https://mcp.example.com/mcp' }],
      },
    });
    const entry = manifest.contributions.mcp[0];
    if (entry.kind !== 'http') throw new Error('expected http');
    expect(entry.auth).toBe('none');
  });
});

describe('mcpb instance login action (实例表单登录区)', () => {
  it('pluginMcpInstanceLoginSchema：接受声明的工具并补 codeField 默认值', () => {
    expect(
      pluginMcpInstanceLoginSchema.parse({
        field: 'mobile',
        sendCodeTool: 'send_login_code',
        submitTool: 'login_with_code',
      }),
    ).toEqual({
      field: 'mobile',
      sendCodeTool: 'send_login_code',
      submitTool: 'login_with_code',
      codeField: 'verification_code',
    });
    expect(
      pluginMcpInstanceLoginSchema.parse({
        field: 'mobile',
        sendCodeTool: 'send_login_code',
        submitTool: 'login_with_code',
        codeField: 'code',
        successText: '登录成功，请点击下方保存按钮，完成账号添加',
      }).successText,
    ).toBe('登录成功，请点击下方保存按钮，完成账号添加');
  });

  it('pluginMcpInstanceLoginSchema：拒绝未知键 / 非法工具名 / 超长文案', () => {
    for (const value of [
      { field: 'mobile', sendCodeTool: 'send_login_code', submitTool: 'login_with_code', extra: 1 },
      { field: 'mobile', sendCodeTool: '', submitTool: 'login_with_code' },
      { field: 'mobile', sendCodeTool: 'send login', submitTool: 'login_with_code' },
      { field: 'bad field', sendCodeTool: 'send_login_code', submitTool: 'login_with_code' },
      {
        field: 'mobile',
        sendCodeTool: 'send_login_code',
        submitTool: 'login_with_code',
        successText: 'x'.repeat(201),
      },
    ]) {
      expect(pluginMcpInstanceLoginSchema.safeParse(value).success).toBe(false);
    }
  });

  it('plugin.json 不接受 instanceLogin：声明住在 MCPB 包内 manifest，旧宿主才装得上', () => {
    expect(
      pluginManifestSchema.safeParse({
        format_version: 1,
        id: 'app.kepcup.example/login-x',
        name: '手机号登录工具',
        version: '1.0.0',
        usage: '添加条目并登录后使用。',
        instances: ['mcp'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [
            {
              kind: 'mcpb',
              id: 'login',
              file: 'mcp/login.mcpb',
              instanceFields: [
                { key: 'mobile', type: 'string', title: '登录手机号', required: true },
              ],
              instanceLogin: {
                field: 'mobile',
                sendCodeTool: 'send_login_code',
                submitTool: 'login_with_code',
              },
            },
          ],
        },
      }).success,
    ).toBe(false);
  });
});

describe('plugin field schema (D105: MCPB user_config 泛化)', () => {
  it('accepts a full field and applies defaults', () => {
    const field = pluginFieldSchema.parse({ key: 'apiKey', type: 'string', title: 'API Key' });
    expect(field).toMatchObject({
      key: 'apiKey',
      type: 'string',
      title: 'API Key',
      description: '',
      required: false,
      sensitive: false,
      multiple: false,
    });
    expect('default' in field).toBe(false);
  });

  it('is strict: unknown keys are rejected, not stripped', () => {
    expect(
      pluginFieldSchema.safeParse({ key: 'a', type: 'string', title: 'A', placeholder: 'x' })
        .success,
    ).toBe(false);
  });

  it('pluginFieldSummaryOf drops default and keeps the form-relevant bits', () => {
    const field = pluginFieldSchema.parse({
      key: 'apiKey',
      type: 'string',
      title: 'API Key',
      required: true,
      sensitive: true,
      default: 'never-travels',
    });
    const summary = pluginFieldSummaryOf(field);
    expect(summary).toEqual({
      key: 'apiKey',
      title: 'API Key',
      type: 'string',
      required: true,
      sensitive: true,
    });
  });
});

describe('capability summary (D105)', () => {
  it('describes contributions with names and instance offers', () => {
    const manifest = parse({
      format_version: 1,
      id: 'io.github.alice/doc-tools',
      name: '文档工具集',
      version: '1.2.0',
      usage: '启用后连接 Notion 账号并勾选绑定；技能启用即可使用。',
      contributions: {
        skills: [{ dir: 'skills/docx', displayName: 'Word 工具' }, { dir: 'skills/pptx' }],
        connectors: [{ file: 'connectors/notion.json' }],
        mcp: [],
        mail: [
          {
            id: 'generic',
            label: '通用',
            imap: { host: '', port: 993, secure: 'ssl' },
            smtp: { host: '', port: 465, secure: 'ssl' },
          },
        ],
      },
      instances: ['mail'],
    });
    expect(pluginCapabilitySummary(capabilityFactsOf(manifest))).toBe(
      '提供 2 个技能（Word 工具、pptx） 与 1 个连接；可添加多个邮箱账号',
    );
    // contributions 可整体省略（纯实例插件，P3 起只剩 mcp）；解析输出恒为完整对象。
    const pure = parse({
      format_version: 1,
      id: 'app.kepcup.example/tools-only',
      name: '纯工具',
      version: '1.0.0',
      usage: '启用即可使用。',
      instances: ['mcp'],
    });
    expect(pure.contributions).toEqual({
      skills: [],
      connectors: [],
      mcp: [],
      mail: [],
      im: [],
    });
  });

  it('sanitizes untrusted skill names', () => {
    const summary = pluginCapabilitySummary({
      skills: 1,
      connectors: 0,
      mcp: 0,
      mail: 0,
      im: 0,
      capabilityModels: 0,
      instances: [],
      skillNames: ['a\nb\u202ec'],
    });
    expect(summary).not.toMatch(/[\n\u202e]/);
  });

  it('falls back for a pure-instance manifest', () => {
    expect(
      pluginCapabilitySummary({
        skills: 0,
        connectors: 0,
        mcp: 0,
        mail: 0,
        im: 0,
        capabilityModels: 0,
        instances: ['mcp'],
        skillNames: [],
      }),
    ).toBe('可添加自定义工具');
    expect(
      pluginCapabilitySummary({
        skills: 0,
        connectors: 0,
        mcp: 0,
        mail: 0,
        im: 0,
        capabilityModels: 0,
        instances: ['im'],
        skillNames: [],
      }),
    ).toBe('可添加 IM 账号（如微信），收发消息');
  });

  it('counts capability model entries and the vendor-account tail (D124)', () => {
    expect(
      pluginCapabilitySummary({
        skills: 0,
        connectors: 0,
        mcp: 0,
        mail: 0,
        im: 0,
        capabilityModels: 20,
        instances: ['capability-model'],
        skillNames: [],
      }),
    ).toBe('提供 20 个模型；可添加多个厂商账号');
  });

  it('offers SSH hosts in the instances tail (D152)', () => {
    expect(
      pluginCapabilitySummary({
        skills: 0,
        connectors: 0,
        mcp: 0,
        mail: 0,
        im: 0,
        capabilityModels: 0,
        instances: ['ssh-host'],
        skillNames: [],
      }),
    ).toBe('可添加多个 SSH 主机');
    // ssh-only 清单（官方 ssh-ops）：摘要行来自实例 tail，而不是贡献计数。
    const sshOnly = parse({
      format_version: 1,
      id: 'io.kepcup/ssh-ops',
      name: 'SSH 运维',
      version: '0.1.0',
      usage: '安装后添加主机并测试连接。',
      instances: ['ssh-host'],
    });
    expect(pluginCapabilitySummary(capabilityFactsOf(sshOnly))).toBe('可添加多个 SSH 主机');
  });

  it('derives the coarse market fallback from categories alone (P4)', () => {
    expect(pluginCapabilitySummaryFromCategories(['skill', 'mcp'])).toBe('提供技能、工具能力');
    expect(pluginCapabilitySummaryFromCategories(['mail'])).toBe('提供邮件能力');
    expect(pluginCapabilitySummaryFromCategories(['capability-model'])).toBe('提供模型能力');
    expect(pluginCapabilitySummaryFromCategories([])).toBe('提供扩展能力');
  });
});

describe('im contribution (D107, 54 号文档 §2)', () => {
  const imWechat = {
    id: 'wechat',
    label: '微信',
    transport: 'ilink',
    apiBase: 'https://ilinkai.weixin.qq.com',
    setup: 'qrcode',
    features: { inbound: true, outbound: true, media: ['text'] },
  };

  it('applies the schema defaults and pairs with instances: [im]', () => {
    const manifest = parse({
      ...minimalManifest,
      instances: ['im'],
      contributions: { skills: [], connectors: [], mcp: [], mail: [], im: [imWechat] },
    });
    const contribution = manifest.contributions.im[0]!;
    expect(contribution.features.media).toEqual(['text']);
    // 与 mail 的 instanceFields 同姿态：省略即 undefined（create 时空表单语义相同）。
    expect(contribution.instanceFields).toBeUndefined();
    // transport / setup enums are additive road-maps (54 §2.4); ilink is the shipped one.
    expect(contribution.transport).toBe('ilink');
    expect(contribution.setup).toBe('qrcode');
    // D156：未声明 routing 时缺省 'direct'（旧清单逐个扇出行为）。
    expect(contribution.routing).toBe('direct');
  });

  it('accepts routing: agent (D156) and rejects unknown routing values', () => {
    const manifest = parse({
      ...minimalManifest,
      instances: ['im'],
      contributions: {
        skills: [],
        connectors: [],
        mcp: [],
        mail: [],
        im: [{ ...imWechat, routing: 'agent' }],
      },
    });
    expect(manifest.contributions.im[0]!.routing).toBe('agent');
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [{ ...imWechat, routing: 'magic' }],
        },
      }),
    ).toThrow();
  });

  it('requires the bidirectional instances pairing and at most one contribution', () => {
    // 贡献没有 instances: ['im'] → 拒。
    expect(() =>
      parse({
        ...minimalManifest,
        contributions: { skills: [], connectors: [], mcp: [], mail: [], im: [imWechat] },
      }),
    ).toThrow();
    // instances: ['im'] 没有贡献 → 拒。
    expect(() => parse({ ...minimalManifest, instances: ['im'] })).toThrow();
    // 至多一份。
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [imWechat, { ...imWechat, id: 'other' }],
        },
      }),
    ).toThrow();
  });

  it('enforces transport / apiBase / setup rules', () => {
    // 未知 transport 拒。
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [{ ...imWechat, transport: 'sms' }],
        },
      }),
    ).toThrow();
    // 非 https / 空白端点拒。
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [{ ...imWechat, apiBase: 'http://ilinkai.weixin.qq.com' }],
        },
      }),
    ).toThrow();
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [{ ...imWechat, apiBase: ' https://ilinkai.weixin.qq.com' }],
        },
      }),
    ).toThrow();
    // 未知 setup 拒。
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [{ ...imWechat, setup: 'oauth' }],
        },
      }),
    ).toThrow();
  });

  it('qrcode setup forbids sensitive instance fields; secret setup requires one', () => {
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [
            {
              ...imWechat,
              instanceFields: [
                {
                  key: 'corp_secret',
                  type: 'string',
                  title: '应用密钥',
                  description: '',
                  required: true,
                  sensitive: true,
                  multiple: false,
                },
              ],
            },
          ],
        },
      }),
    ).toThrow();
    // secret 建号：至少一个 sensitive 字段。
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [{ ...imWechat, setup: 'secret' }],
        },
      }),
    ).toThrow();
    const secret = parse({
      ...minimalManifest,
      instances: ['im'],
      contributions: {
        skills: [],
        connectors: [],
        mcp: [],
        mail: [],
        im: [
          {
            ...imWechat,
            transport: 'wecom-app',
            setup: 'secret',
            instanceFields: [
              {
                key: 'corp_secret',
                type: 'string',
                title: '应用密钥',
                description: '',
                required: true,
                sensitive: true,
                multiple: false,
              },
            ],
          },
        ],
      },
    });
    expect(secret.contributions.im[0]!.setup).toBe('secret');
  });

  it('webhook transport cannot declare inbound', () => {
    expect(() =>
      parse({
        ...minimalManifest,
        instances: ['im'],
        contributions: {
          skills: [],
          connectors: [],
          mcp: [],
          mail: [],
          im: [
            {
              ...imWechat,
              transport: 'webhook',
              features: { inbound: true, outbound: true, media: ['text'] },
            },
          ],
        },
      }),
    ).toThrow();
  });

  it('counts im in capability facts / market fallback', () => {
    expect(pluginCapabilitySummaryFromCategories(['im'])).toBe('提供即时通讯能力');
  });
});

describe('ssh-host field extensions (D152, docs/design/65-ssh-ops.md §5.2)', () => {
  it('accepts ssh-host as a pure-instance kind', () => {
    expect(PLUGIN_INSTANCE_KINDS).toContain('ssh-host');
    const manifest = parse({
      format_version: 1,
      id: 'io.kepcup/ssh-ops',
      name: 'SSH 运维',
      version: '0.1.0',
      usage: '到扩展中心 → 已安装 → SSH 运维添加主机并确认指纹。',
      instances: ['ssh-host'],
    });
    expect(manifest.instances).toEqual(['ssh-host']);
  });

  it('accepts options / maxLength / multiline on string fields and passes them to the summary', () => {
    const select = pluginFieldSchema.parse({
      key: 'auth_method',
      type: 'string',
      title: '认证方式',
      options: ['private_key', 'password'],
      maxLength: 20,
    });
    expect(pluginFieldSummaryOf(select)).toMatchObject({
      options: ['private_key', 'password'],
      maxLength: 20,
    });
    // multiline: false 与缺省同义，不进 summary（只投影 true）。
    expect(pluginFieldSummaryOf(select).multiline).toBeUndefined();

    const privateKey = pluginFieldSchema.parse({
      key: 'private_key',
      type: 'string',
      title: '私钥',
      sensitive: true,
      multiline: true,
      maxLength: 32_768,
    });
    const summary = pluginFieldSummaryOf(privateKey);
    expect(summary).toMatchObject({ multiline: true, sensitive: true, maxLength: 32_768 });
    expect('default' in summary).toBe(false);
  });

  it('rejects invalid options / maxLength / multiline combinations (fail closed)', () => {
    const field = (overrides: Record<string, unknown>) =>
      pluginFieldSchema.safeParse({ key: 'a', type: 'string', title: 'A', ...overrides });
    // options：非空、≤32 项、每项 1..100 字符。
    expect(field({ options: [] }).success).toBe(false);
    expect(field({ options: Array.from({ length: 33 }, (_, i) => `o${i}`) }).success).toBe(false);
    expect(field({ options: ['x'.repeat(101)] }).success).toBe(false);
    expect(field({ options: ['x'.repeat(100)] }).success).toBe(true);
    // options 下拉是单值；multiple 字段的实例值要求数组——组合语义矛盾（P2-7）。
    expect(field({ options: ['a', 'b'], multiple: true }).success).toBe(false);
    expect(field({ options: ['a', 'b'] }).success).toBe(true);
    // maxLength：整数 1..65536。
    expect(field({ maxLength: 0 }).success).toBe(false);
    expect(field({ maxLength: 65_537 }).success).toBe(false);
    expect(field({ maxLength: 1.5 }).success).toBe(false);
    expect(field({ maxLength: 65_536 }).success).toBe(true);
    // 三个字段都只对 type: 'string' 有意义（multiline: false 出现在非 string 字段同样拒绝）。
    expect(field({ type: 'number', multiline: true }).success).toBe(false);
    expect(field({ type: 'number', multiline: false }).success).toBe(false);
    expect(field({ type: 'number', options: ['a'] }).success).toBe(false);
    expect(field({ type: 'number', maxLength: 10 }).success).toBe(false);
    // multiline 与 multiple 互斥（镜像 masked 的组合规则）。
    expect(field({ multiple: true, multiline: true }).success).toBe(false);
    // 多值字段的数组元素传输上限是 10 KiB：maxLength 超过它永远收不到合法值。
    expect(field({ multiple: true, maxLength: 20_000 }).success).toBe(false);
    expect(field({ multiple: true, maxLength: 10_000 }).success).toBe(true);
    expect(field({ maxLength: 20_000 }).success).toBe(true);
  });

  it('pluginFieldValueSchema accepts a 32 KiB private key but keeps the 64 KiB transport cap', () => {
    // D152：标量字符串上限从 10 KiB 提到 64 KiB，32768 字符的私钥能过 RPC 输入校验；
    // 字段级有效上限仍是 `field.maxLength ?? 10000`，由 core checkScalar 执行。
    expect(pluginFieldValueSchema.safeParse('x'.repeat(32_768)).success).toBe(true);
    expect(pluginFieldValueSchema.safeParse('x'.repeat(65_536)).success).toBe(true);
    expect(pluginFieldValueSchema.safeParse('x'.repeat(65_537)).success).toBe(false);
    // 数组元素仍是 10 KiB（本次没有多值长字段）。
    expect(pluginFieldValueSchema.safeParse(['x'.repeat(10_001)]).success).toBe(false);
  });
});
