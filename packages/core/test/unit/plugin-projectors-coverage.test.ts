import { describe, expect, it } from 'vitest';
import {
  capabilityModelEntrySchema,
  pluginContributionKindSchema,
  pluginConnectorContributionSchema,
  pluginImContributionSchema,
  pluginMailContributionSchema,
  pluginManifestSchema,
  pluginMcpContributionSchema,
  pluginSkillContributionSchema,
} from '@kepcup/shared';

import { CAPABILITY_KINDS } from '../../src/plugins/kinds.js';
import {
  createPluginProjectors,
  PLUGIN_PROJECTOR_ORDER,
  type PluginProjectorsDeps,
} from '../../src/plugins/projectors/index.js';

/**
 * 投影器覆盖率（照 settings-adapters-coverage.test.ts），D105 起从能力类型注册表
 * （`CAPABILITY_KINDS`）派生：贡献适配器恰好覆盖 `pluginContributionKindSchema` 的
 * 全部 kind、顺序即投影顺序、每个适配器都能造出投影器并引用 shared 的条目 schema——
 * 新增贡献类别漏注册适配器时这里失败。
 *
 * D152：`ssh-host` 是**纯实例** kind（主机在 `ssh_hosts`，不进 `plugin_items` 账本，
 * 也没有清单贡献）：它不参与贡献 schema 覆盖，只追加在投影顺序末尾。
 */

const noopLogger = { info() {}, warn() {}, error() {} };

// The coverage test only reads `kind`; every projector stores its deps untouched, so
// structural fakes are enough here.
const deps = {
  skills: { skills: {}, logger: noopLogger },
  mcp: {
    settings: {},
    mcpb: {},
    mcp: {},
    disconnector: {},
    revokeMcpServerChanges: () => {},
    logger: noopLogger,
  },
  connectors: {
    catalog: {},
    connectionStore: {},
    disconnector: {},
    connections: {},
    events: {},
    logger: noopLogger,
  },
} as never as PluginProjectorsDeps;

const CONTRIBUTION_SCHEMAS = {
  skill: pluginSkillContributionSchema,
  mcp: pluginMcpContributionSchema,
  connector: pluginConnectorContributionSchema,
  mail: pluginMailContributionSchema,
  im: pluginImContributionSchema,
  // D124：capability-model 条目（manifest.contributions.capabilityModels，可选数组）。
  'capability-model': capabilityModelEntrySchema,
} as const;

const emptyMailManifest = pluginManifestSchema.parse({
  format_version: 1,
  id: 'io.a/b',
  name: 'x',
  version: '1.0.0',
  usage: '启用即可使用。',
  // P3：纯实例形态只剩 mcp（mail 声明必须伴随供给规范贡献）。
  instances: ['mcp'],
});

describe('capability kind registry (D105 + D124 + D152)', () => {
  it('covers every contribution kind exactly once, and PLUGIN_PROJECTOR_ORDER derives from it', () => {
    expect(CAPABILITY_KINDS.map((adapter) => adapter.kind)).toEqual([...PLUGIN_PROJECTOR_ORDER]);
    // D152：ssh-host 是纯实例 kind，不是清单贡献类别——贡献覆盖只看其余适配器。
    const contributionKinds = CAPABILITY_KINDS.map((adapter) => adapter.kind).filter(
      (kind) => kind !== 'ssh-host',
    );
    // D124 起注册表含 'capability-model'（实例 kind，投影末位）；P4 起该值也收编进
    // pluginContributionKindSchema（市场索引 categories 需要）——两集合恒相等。
    expect([...contributionKinds].sort()).toEqual([...pluginContributionKindSchema.options].sort());
    // D152：capability-model 之后只有 ssh-host（投影顺序末位）。
    expect(CAPABILITY_KINDS[CAPABILITY_KINDS.length - 1]?.kind).toBe('ssh-host');
    expect(CAPABILITY_KINDS[CAPABILITY_KINDS.length - 2]?.kind).toBe('capability-model');
    expect(new Set(CAPABILITY_KINDS.map((adapter) => adapter.kind)).size).toBe(
      CAPABILITY_KINDS.length,
    );
    expect(new Set(contributionKinds).size).toBe(pluginContributionKindSchema.options.length);
  });

  it('every adapter references the shared entry schema of its kind', () => {
    for (const adapter of CAPABILITY_KINDS) {
      if (adapter.kind === 'ssh-host') {
        // D152：纯实例 kind 不接受任何贡献条目（z.never）。
        expect(adapter.contributionSchema.safeParse({}).success).toBe(false);
        continue;
      }
      expect(adapter.contributionSchema).toBe(CONTRIBUTION_SCHEMAS[adapter.kind]);
    }
  });

  it('every adapter builds exactly its projector, and consent keys are unique', () => {
    const projectors = createPluginProjectors(deps);
    expect(projectors.map((projector) => projector.kind)).toEqual(
      CAPABILITY_KINDS.map((adapter) => adapter.kind),
    );
    const consentKeys = CAPABILITY_KINDS.map((adapter) => adapter.consentKey);
    expect(new Set(consentKeys).size).toBe(consentKeys.length);
    for (const adapter of CAPABILITY_KINDS) {
      expect(Array.isArray(adapter.instanceFields(emptyMailManifest))).toBe(true);
      expect(typeof adapter.hasContribution).toBe('function');
      expect(typeof adapter.consentItems).toBe('function');
    }
  });

  it('hasContribution mirrors the manifest contribution arrays', () => {
    const parse = (extra: Record<string, unknown>) =>
      pluginManifestSchema.parse({
        format_version: 1,
        id: 'io.a/b',
        name: 'x',
        version: '1.0.0',
        usage: '启用即可使用。',
        ...extra,
      });
    // A contribution-less manifest is legal via `instances`; every kind reports false.
    const empty = parse({ instances: ['mcp'] });
    for (const adapter of CAPABILITY_KINDS) {
      expect(adapter.hasContribution(empty)).toBe(false);
    }
    const byKind = {
      skill: parse({ contributions: { skills: [{ dir: 'skills/docx' }] } }),
      connector: parse({ contributions: { connectors: [{ file: 'connectors/x.json' }] } }),
      mcp: parse({
        contributions: { mcp: [{ kind: 'http', id: 'docs', url: 'https://mcp.example.com/mcp' }] },
      }),
      mail: parse({
        instances: ['mail'],
        contributions: {
          mail: [
            {
              id: 'fastmail',
              label: 'Fastmail',
              imap: { host: 'imap.fastmail.com', port: 993, secure: 'ssl' },
              smtp: { host: 'smtp.fastmail.com', port: 465, secure: 'ssl' },
            },
          ],
        },
      }),
      im: parse({
        instances: ['im'],
        contributions: {
          im: [
            {
              id: 'wechat',
              label: '微信',
              transport: 'ilink',
              apiBase: 'https://ilinkai.weixin.qq.com',
              setup: 'qrcode',
              features: { inbound: true, outbound: true, media: ['text'] },
            },
          ],
        },
      }),
      'capability-model': parse({
        instances: ['capability-model'],
        contributions: {
          capabilityModels: [
            { id: 'qwen-image', capability: 'image', model: 'qwen-image', engine: 'dashscope' },
          ],
        },
      }),
    } as const;
    // D152：ssh-host 是纯实例 kind，`byKind` 不含它的条目形态。
    for (const adapter of CAPABILITY_KINDS) {
      if (adapter.kind === 'ssh-host') continue;
      expect(adapter.hasContribution(byKind[adapter.kind])).toBe(true);
      for (const other of CAPABILITY_KINDS) {
        if (other !== adapter) expect(other.hasContribution(byKind[adapter.kind])).toBe(false);
      }
    }
    // ssh-host 对任意贡献 manifest 恒 false（主机不是清单贡献）。
    const sshHostAdapter = CAPABILITY_KINDS.find((adapter) => adapter.kind === 'ssh-host')!;
    for (const manifest of [empty, ...Object.values(byKind)]) {
      expect(sshHostAdapter.hasContribution(manifest)).toBe(false);
    }
  });

  it('every projector implements update (P1-2): a new contribution kind cannot skip the update flow', () => {
    const projectors = createPluginProjectors(deps);
    for (const projector of projectors) {
      expect(typeof projector.update).toBe('function');
    }
  });

  it('instance kinds are exactly mail + im + mcp + capability-model + ssh-host (all materializers landed)', () => {
    for (const adapter of CAPABILITY_KINDS) {
      expect(adapter.hasInstances).toBe(
        adapter.kind === 'mail' ||
          adapter.kind === 'im' ||
          adapter.kind === 'mcp' ||
          adapter.kind === 'capability-model' ||
          adapter.kind === 'ssh-host',
      );
    }
  });
});
