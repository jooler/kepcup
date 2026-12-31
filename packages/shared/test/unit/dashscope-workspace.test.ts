import { describe, expect, it } from 'vitest';
import {
  DASHSCOPE_DEFAULT_REGION,
  DASHSCOPE_REGIONS,
  DASHSCOPE_WORKSPACE_ID_PATTERN,
  dashscopeRegionSchema,
  dashscopeWorkspaceBaseUrl,
  dashscopeWorkspaceIdSchema,
  isDashScopePublicBaseUrl,
  providerInstanceSchema,
  resolveProviderBaseUrl,
  settingsSchema,
} from '../../src/index.js';

/**
 * 阿里云百炼业务空间（workspaceId / region）字段与生效 API 根推导
 * （2027-01-01）：实时语音 qwen-audio-4-live 只支持业务空间专属域名
 * `{WorkspaceId}.{region}.maas.aliyuncs.com`，用户填 workspaceId 即自动推导，
 * 不必再手填 API 根地址。
 */

const PUBLIC_ROOT = 'https://dashscope.aliyuncs.com/compatible-mode/v1';

function dashscopeInstance(overrides: Record<string, unknown> = {}) {
  return {
    id: 'dashscope',
    vendor: 'dashscope',
    name: '阿里云百炼',
    baseUrl: PUBLIC_ROOT,
    enabled: true,
    api: 'openai-completions',
    builtinCatalog: false,
    models: [],
    ...overrides,
  };
}

describe('resolveProviderBaseUrl（百炼业务空间自动推导）', () => {
  it('填了 workspaceId：公共根 / 缺省 baseUrl 都推导为业务空间专属根（默认 cn-beijing）', () => {
    expect(DASHSCOPE_DEFAULT_REGION).toBe('cn-beijing');
    const derived = 'https://llm-abc123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    expect(resolveProviderBaseUrl(dashscopeInstance({ workspaceId: 'llm-abc123' }))).toBe(derived);
    expect(
      resolveProviderBaseUrl(dashscopeInstance({ workspaceId: 'llm-abc123', baseUrl: undefined })),
    ).toBe(derived);
    expect(
      resolveProviderBaseUrl(dashscopeInstance({ workspaceId: 'llm-abc123', baseUrl: '   ' })),
    ).toBe(derived);
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({ workspaceId: 'llm-abc123', baseUrl: 'https://dashscope.aliyuncs.com' }),
      ),
    ).toBe(derived);
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({
          workspaceId: 'llm-abc123',
          baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
        }),
      ),
    ).toBe(derived);
    // 裸地域 maas 根（没有业务空间标签）也算公共根。
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({
          workspaceId: 'llm-abc123',
          baseUrl: 'https://cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        }),
      ),
    ).toBe(derived);
    // dashscope-us 公共根（S-2）同样让位于业务空间专属根。
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({
          workspaceId: 'llm-abc123',
          baseUrl: 'https://dashscope-us.aliyuncs.com/compatible-mode/v1',
        }),
      ),
    ).toBe(derived);
    // 地域子域公共根（cn-hongkong）也参与推导。
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({
          workspaceId: 'llm-abc123',
          baseUrl: 'https://cn-hongkong.dashscope.aliyuncs.com/api/v1',
        }),
      ),
    ).toBe(derived);
  });

  it('region 选新加坡 / 美国时用对应地域域名段', () => {
    expect(dashscopeWorkspaceBaseUrl('ws-demo', 'ap-southeast-1')).toBe(
      'https://ws-demo.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({ workspaceId: 'ws-demo', region: 'ap-southeast-1' }),
      ),
    ).toBe('https://ws-demo.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1');
    expect(dashscopeWorkspaceBaseUrl('ws-demo', 'us-east-1')).toBe(
      'https://ws-demo.us-east-1.maas.aliyuncs.com/compatible-mode/v1',
    );
    expect(
      resolveProviderBaseUrl(dashscopeInstance({ workspaceId: 'ws-demo', region: 'us-east-1' })),
    ).toBe('https://ws-demo.us-east-1.maas.aliyuncs.com/compatible-mode/v1');
  });

  it('非法 region 运行时不拼进 host（兜底回退默认地域 cn-beijing，S-3）', () => {
    for (const region of ['cn-hongkong', 'evil.example.com', ''] as const) {
      expect(
        resolveProviderBaseUrl(
          dashscopeInstance({ workspaceId: 'ws-demo', region: region as never }),
        ),
      ).toBe('https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    }
  });

  it('手填的非公共 baseUrl 优先（不被 workspaceId 覆盖）', () => {
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({ workspaceId: 'ws-demo', baseUrl: 'https://mock.local/v1' }),
      ),
    ).toBe('https://mock.local/v1');
    // 已手填好的业务空间专属域名同样原样生效。
    const explicit = 'https://other-ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1';
    expect(
      resolveProviderBaseUrl(dashscopeInstance({ workspaceId: 'ws-demo', baseUrl: explicit })),
    ).toBe(explicit);
    // trial 网关（非公共根白名单）也尊重手填值。
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({
          workspaceId: 'ws-demo',
          baseUrl: 'https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        }),
      ),
    ).toBe('https://trial.cn-beijing.maas.aliyuncs.com/compatible-mode/v1');
    // Coding Plan 专有端点（coding.dashscope.aliyuncs.com）不属于地域子域，
    // 不能被 workspaceId 覆盖（S-1）。
    expect(
      resolveProviderBaseUrl(
        dashscopeInstance({
          workspaceId: 'ws-demo',
          baseUrl: 'https://coding.dashscope.aliyuncs.com/v1',
        }),
      ),
    ).toBe('https://coding.dashscope.aliyuncs.com/v1');
  });

  it('未填 workspaceId：baseUrl 原样返回（缺省为 undefined，由调用方回退厂商默认根）', () => {
    expect(resolveProviderBaseUrl(dashscopeInstance())).toBe(PUBLIC_ROOT);
    expect(resolveProviderBaseUrl(dashscopeInstance({ baseUrl: undefined }))).toBeUndefined();
  });

  it('非百炼实例与非法 workspaceId 不参与推导', () => {
    expect(
      resolveProviderBaseUrl(dashscopeInstance({ vendor: 'volcengine', workspaceId: 'ws-demo' })),
    ).toBe(PUBLIC_ROOT);
    expect(
      resolveProviderBaseUrl(dashscopeInstance({ vendor: null, workspaceId: 'ws-demo' })),
    ).toBe(PUBLIC_ROOT);
    expect(resolveProviderBaseUrl(dashscopeInstance({ workspaceId: 'WS_Invalid' }))).toBe(
      PUBLIC_ROOT,
    );
  });
});

describe('isDashScopePublicBaseUrl', () => {
  it('识别百炼公共根与非公共根', () => {
    expect(isDashScopePublicBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe(
      true,
    );
    expect(isDashScopePublicBaseUrl('https://dashscope-intl.aliyuncs.com/compatible-mode/v1')).toBe(
      true,
    );
    expect(isDashScopePublicBaseUrl('https://cn-beijing.dashscope.aliyuncs.com/api/v1')).toBe(true);
    expect(isDashScopePublicBaseUrl('https://cn-hongkong.dashscope.aliyuncs.com/api/v1')).toBe(true);
    expect(isDashScopePublicBaseUrl('https://dashscope-us.aliyuncs.com/compatible-mode/v1')).toBe(
      true,
    );
    expect(isDashScopePublicBaseUrl('https://us-east-1.maas.aliyuncs.com')).toBe(true);
    expect(
      isDashScopePublicBaseUrl('https://cn-beijing.maas.aliyuncs.com/compatible-mode/v1'),
    ).toBe(true);
    expect(isDashScopePublicBaseUrl('https://ap-southeast-1.maas.aliyuncs.com')).toBe(true);
    // 非地域子域 / 专有平面不算公共根（S-1）。
    expect(isDashScopePublicBaseUrl('https://coding.dashscope.aliyuncs.com/v1')).toBe(false);
    expect(isDashScopePublicBaseUrl('https://foo.bar.dashscope.aliyuncs.com/v1')).toBe(false);
    expect(isDashScopePublicBaseUrl('https://ws-demo.cn-beijing.maas.aliyuncs.com')).toBe(false);
    expect(isDashScopePublicBaseUrl('https://trial.cn-beijing.maas.aliyuncs.com')).toBe(false);
    expect(isDashScopePublicBaseUrl('https://mock.local/v1')).toBe(false);
    expect(isDashScopePublicBaseUrl('not a url')).toBe(false);
  });
});

describe('providerInstanceSchema：workspaceId / region 校验', () => {
  it('百炼实例可带合法 workspaceId 与 region（settingsSchema 解析后保留）', () => {
    const settings = settingsSchema.parse({
      modelProviders: [dashscopeInstance({ workspaceId: 'llm-abc123', region: 'ap-southeast-1' })],
    });
    expect(settings.modelProviders[0]).toMatchObject({
      workspaceId: 'llm-abc123',
      region: 'ap-southeast-1',
    });
    expect(DASHSCOPE_REGIONS).toEqual(['cn-beijing', 'ap-southeast-1', 'us-east-1']);
    expect(dashscopeRegionSchema.safeParse('cn-hongkong').success).toBe(false);
  });

  it('workspaceId 非法字符 / 长度被拒绝（只允许 DNS 标签：小写字母、数字、连字符）', () => {
    expect(DASHSCOPE_WORKSPACE_ID_PATTERN.test('ws-demo-1')).toBe(true);
    for (const bad of [
      '',
      'WS-demo',
      'ws_demo',
      'ws.demo',
      '-ws',
      'ws-',
      'a'.repeat(64),
      '工作空间',
    ]) {
      expect(dashscopeWorkspaceIdSchema.safeParse(bad).success, bad).toBe(false);
      expect(
        providerInstanceSchema.safeParse(dashscopeInstance({ workspaceId: bad })).success,
        bad,
      ).toBe(false);
    }
  });

  it('非百炼实例（volcengine / vendor=null）带 workspaceId 或 region 被拒绝', () => {
    for (const vendor of ['volcengine', null]) {
      expect(
        providerInstanceSchema.safeParse(
          dashscopeInstance({ id: 'x', vendor, workspaceId: 'ws-demo' }),
        ).success,
      ).toBe(false);
      expect(
        providerInstanceSchema.safeParse(
          dashscopeInstance({ id: 'x', vendor, region: 'cn-beijing' }),
        ).success,
      ).toBe(false);
    }
  });
});
