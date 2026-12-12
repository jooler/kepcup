import { describe, expect, it } from 'vitest';
import {
  AppError,
  pluginManifestSchema,
  type PluginFieldValue,
  type PluginManifest,
} from '@kepcup/shared';
import {
  runInstanceLoginAction,
  type InstanceLoginBundleField,
  type InstanceLoginDeps,
  type InstanceLoginLaunch,
} from '../../src/plugins/instance-login.js';

const PLUGIN_ID = 'io.kepcup/shiyanpai-post';

const MOBILE_FIELD: InstanceLoginBundleField = {
  key: 'mobile',
  title: '登录手机号',
  type: 'string',
  required: true,
  sensitive: false,
  multiple: false,
};

const TOKEN_FIELD: InstanceLoginBundleField = {
  key: 'token',
  title: '凭据',
  type: 'string',
  required: false,
  sensitive: true,
  multiple: false,
};

const EMAIL_FIELD: InstanceLoginBundleField = {
  key: 'email',
  title: '登录邮箱',
  type: 'string',
  required: true,
  sensitive: false,
  multiple: false,
};

const PASSWORD_FIELD: InstanceLoginBundleField = {
  key: 'password',
  title: '登录密码',
  type: 'string',
  required: true,
  sensitive: true,
  multiple: false,
};

function manifest(overrides: Record<string, unknown> = {}): PluginManifest {
  return pluginManifestSchema.parse({
    format_version: 1,
    id: PLUGIN_ID,
    name: '实研派投稿',
    version: '0.2.1',
    description: '',
    usage: '添加条目并登录后让 Bot 投稿。',
    author: { name: 'KepCup' },
    engines: { kepcup: '>=0.6.14' },
    instances: ['mcp'],
    contributions: {
      skills: [],
      connectors: [],
      mail: [],
      im: [],
      mcp: [
        {
          kind: 'mcpb',
          id: 'shiyanpai',
          file: 'mcp/shiyanpai-post.mcpb',
          instanceFields: [
            { key: 'mobile', type: 'string', title: '登录手机号', required: true },
            { key: 'token', type: 'string', title: '凭据', required: false, sensitive: true },
          ],
        },
      ],
    },
    ...overrides,
  });
}

interface Call {
  tool: string;
  args: Record<string, unknown>;
  launch: InstanceLoginLaunch;
}

function setup(
  options: {
    manifestOverride?: PluginManifest;
    fields?: InstanceLoginBundleField[];
    consumable?: boolean;
    stored?: Record<string, string>;
    toolResult?: { isError: boolean; text: string };
    toolError?: Error;
    callToolOverride?: InstanceLoginDeps['callTool'];
    /** false = 包内 manifest 没有 kepcup 登录块。 */
    kepcup?: boolean;
    /** true = 包内 manifest 同时声明账号密码登录块。 */
    passwordLogin?: boolean;
    /** 追加一个启动参数（用于验证 secret:env: 占位也会在 args 里替换）。 */
    secretArg?: string;
  } = {},
) {
  const calls: Call[] = [];
  const launched: Record<string, PluginFieldValue>[] = [];
  const deps: InstanceLoginDeps = {
    manifestOf: async () => options.manifestOverride ?? manifest(),
    pluginDirOf: async () => '/home/.kepcup/plugins/io.kepcup/shiyanpai-post@0.2.1',
    isConsumable: async () => options.consumable ?? true,
    inspect: async () => ({
      userConfigFields: options.fields ?? [MOBILE_FIELD, TOKEN_FIELD],
      manifest:
        options.kepcup === false
          ? {}
          : {
              kepcup: {
                instanceLogin: {
                  field: 'mobile',
                  sendCodeTool: 'send_login_code',
                  submitTool: 'login_with_code',
                  codeField: 'verification_code',
                  successText: '登录成功，请点击下方保存按钮，完成账号添加',
                },
                ...(options.passwordLogin === true
                  ? {
                      passwordLogin: {
                        loginTool: 'login_with_password',
                        successText: '登录成功，请点击下方保存按钮，完成账号添加',
                      },
                    }
                  : {}),
              },
            },
    }),
    prepareInstanceLaunch: async ({ values }) => {
      launched.push(values);
      const declared = new Set((options.fields ?? [MOBILE_FIELD, TOKEN_FIELD]).map((f) => f.key));
      return {
        command: 'node',
        args: [
          '/home/.kepcup/toolchains/mcpb/shiyanpai-post@0.2.1/server.mjs',
          ...(options.secretArg !== undefined ? [options.secretArg] : []),
        ],
        env: {
          ...(values.mobile !== undefined ? { SHIYANPAI_MOBILE: String(values.mobile) } : {}),
          ...(values.email !== undefined ? { SHIYANPAI_EMAIL: String(values.email) } : {}),
          // 与 renderLaunch 一致：敏感字段渲染成 secret:env: 占位。
          ...(declared.has('password') ? { SHIYANPAI_PASSWORD: 'secret:env:password' } : {}),
          ...(declared.has('token') ? { SHIYANPAI_TOKEN: 'secret:env:token' } : {}),
        },
      };
    },
    ...(options.stored !== undefined
      ? {
          resolveStoredSecret: async (key: string) => options.stored?.[key] ?? null,
        }
      : {}),
    callTool:
      options.callToolOverride ??
      (async (launch, tool, args) => {
        calls.push({ tool, args, launch });
        if (options.toolError !== undefined) throw options.toolError;
        return options.toolResult ?? { isError: false, text: 'ok' };
      }),
  };
  return { deps, calls, launched };
}

describe('runInstanceLoginAction（MCPB 实例登录动作）', () => {
  it('send-code 调用声明的发码工具，参数为空', async () => {
    const { deps, calls, launched } = setup();
    await runInstanceLoginAction(deps, {
      pluginId: PLUGIN_ID,
      values: { mobile: '13800000000', token: 'secret-token', label: 'jerr' },
      action: 'send-code',
    });
    // label 是表单专用键（不是 bundle user_config），不会进进程环境。
    expect(launched).toEqual([{ mobile: '13800000000', token: 'secret-token' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tool).toBe('send_login_code');
    expect(calls[0]!.args).toEqual({});
    // secret:env: 占位在临时进程里替换成实际值（不写 secrets 表）。
    expect(calls[0]!.launch.env).toEqual({
      SHIYANPAI_MOBILE: '13800000000',
      SHIYANPAI_TOKEN: 'secret-token',
      // 标记宿主发起的登录动作：插件只在带这个变量的临时进程里暴露登录工具。
      KEPCUP_INSTANCE_LOGIN: '1',
      // 同时带上「宿主支持管理界面登录」标记（与普通实例进程一致）。
      KEPCUP_INSTANCE_LOGIN_UI: '1',
      // 以及「宿主支持账号密码登录」标记；旧宿主没有它时插件会把登录工具暴露给 Bot。
      KEPCUP_INSTANCE_PASSWORD_LOGIN_UI: '1',
    });
  });

  it('login 调用声明的密码登录工具，参数为空，账号 / 密码经 env 注入', async () => {
    const { deps, calls, launched } = setup({
      passwordLogin: true,
      fields: [EMAIL_FIELD, PASSWORD_FIELD],
    });
    await runInstanceLoginAction(deps, {
      pluginId: PLUGIN_ID,
      values: { email: 'user@example.com', password: 'secret-pass' },
      action: 'login',
    });
    expect(launched).toEqual([{ email: 'user@example.com', password: 'secret-pass' }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.tool).toBe('login_with_password');
    expect(calls[0]!.args).toEqual({});
    expect(calls[0]!.launch.env.SHIYANPAI_PASSWORD).toBe('secret-pass');
    expect(calls[0]!.launch.env.KEPCUP_INSTANCE_LOGIN).toBe('1');
    expect(calls[0]!.launch.env.KEPCUP_INSTANCE_PASSWORD_LOGIN_UI).toBe('1');
  });

  it('secret:env: 占位在启动参数里也会替换成真实值', async () => {
    const { deps, calls } = setup({
      passwordLogin: true,
      fields: [EMAIL_FIELD, PASSWORD_FIELD],
      secretArg: 'secret:env:password',
    });
    await runInstanceLoginAction(deps, {
      pluginId: PLUGIN_ID,
      values: { email: 'user@example.com', password: 'secret-pass' },
      action: 'login',
    });
    expect(calls[0]!.launch.args.at(-1)).toBe('secret-pass');
    expect(calls[0]!.launch.args.some((arg) => arg.startsWith('secret:env:'))).toBe(false);
  });

  it('包内没有 passwordLogin 块时拒绝密码登录', async () => {
    const { deps, calls } = setup();
    await expect(
      runInstanceLoginAction(deps, {
        pluginId: PLUGIN_ID,
        values: { email: 'user@example.com', password: 'secret-pass' },
        action: 'login',
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_LOGIN_UNAVAILABLE' });
    expect(calls).toEqual([]);
  });

  it('submit 用清单声明的验证码参数名调用登录工具', async () => {
    const { deps, calls } = setup();
    await runInstanceLoginAction(deps, {
      pluginId: PLUGIN_ID,
      values: { mobile: '13800000000', token: 'secret-token' },
      action: 'submit',
      code: ' 246810 ',
    });
    expect(calls[0]!.tool).toBe('login_with_code');
    expect(calls[0]!.args).toEqual({ verification_code: '246810' });
  });

  it('编辑场景：缺失的敏感字段从已存 secret 补齐', async () => {
    const { deps, calls, launched } = setup({ stored: { token: 'stored-token' } });
    await runInstanceLoginAction(deps, {
      pluginId: PLUGIN_ID,
      instanceId: 'pli_1',
      values: { mobile: '13800000000' },
      action: 'send-code',
    });
    expect(launched[0]).toEqual({ mobile: '13800000000', token: 'stored-token' });
    expect(calls[0]!.launch.env.SHIYANPAI_TOKEN).toBe('stored-token');
  });

  it('编辑场景：清空敏感输入（空串）仍沿用已存 secret', async () => {
    const { deps, calls, launched } = setup({ stored: { token: 'stored-token' } });
    await runInstanceLoginAction(deps, {
      pluginId: PLUGIN_ID,
      instanceId: 'pli_1',
      values: { mobile: '13800000000', token: '' },
      action: 'send-code',
    });
    expect(launched[0]).toEqual({ mobile: '13800000000', token: 'stored-token' });
    expect(calls[0]!.launch.env.SHIYANPAI_TOKEN).toBe('stored-token');
  });

  it('插件拒绝时把工具文案原样抛给调用方', async () => {
    const { deps } = setup({ toolResult: { isError: true, text: '验证码输入有误' } });
    await expect(
      runInstanceLoginAction(deps, {
        pluginId: PLUGIN_ID,
        values: { mobile: '13800000000', token: 'secret-token' },
        action: 'submit',
        code: '111111',
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_LOGIN_FAILED', message: '验证码输入有误' });
  });

  it('缺少登录必需的敏感值时明确报错，且不调用工具', async () => {
    const { deps, calls } = setup();
    await expect(
      runInstanceLoginAction(deps, {
        pluginId: PLUGIN_ID,
        values: { mobile: '13800000000' },
        action: 'send-code',
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_LOGIN_UNAVAILABLE' });
    expect(calls).toEqual([]);
  });

  it('包内没有 instanceLogin 登录块时拒绝登录', async () => {
    const { deps } = setup({ kepcup: false });
    await expect(
      runInstanceLoginAction(deps, {
        pluginId: PLUGIN_ID,
        values: { mobile: '13800000000' },
        action: 'send-code',
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_LOGIN_UNAVAILABLE' });
  });

  it('插件停用时拒绝登录', async () => {
    const { deps } = setup({ consumable: false });
    await expect(
      runInstanceLoginAction(deps, {
        pluginId: PLUGIN_ID,
        values: { mobile: '13800000000', token: 'secret-token' },
        action: 'send-code',
      }),
    ).rejects.toMatchObject({ code: 'PLUGIN_DISABLED' });
  });

  it('默认工具调用抛出的错误原样上抛（连接失败等）', async () => {
    const failure = new AppError('PLUGIN_LOGIN_UNAVAILABLE', '无法启动插件的登录服务');
    const { deps } = setup({ toolError: failure });
    await expect(
      runInstanceLoginAction(deps, {
        pluginId: PLUGIN_ID,
        values: { mobile: '13800000000', token: 'secret-token' },
        action: 'send-code',
      }),
    ).rejects.toBe(failure);
  });

  it('成功时不返回任何值（凭据由插件自己保存）', async () => {
    const { deps } = setup();
    const result = await runInstanceLoginAction(deps, {
      pluginId: PLUGIN_ID,
      values: { mobile: '13800000000', token: 'secret-token' },
      action: 'send-code',
    });
    expect(result).toBeUndefined();
  });
});
