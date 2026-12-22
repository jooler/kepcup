import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { PluginInstanceSummary } from '@kepcup/shared';
import { buildPluginFixture, createTestStack, makeBot, type TestStack } from '@kepcup/testkit';

import {
  pluginConfigSecretName,
  pluginSecretScope,
  type InstanceMaterializer,
} from '../../src/plugins/instances.js';

import { rawMain } from '../support/raw-db.js';

/**
 * 插件配置与实例机制（D105 P1）：纯实例清单、PLUGIN_UPGRADE_REQUIRED、config 的
 * secrets / config_json 落点与审计不含值、实例 CRUD + materializer 失败回滚、
 * 卸载级联拆实例。
 */

const PLUGIN_ID = 'io.github.tester/mail-x';

const root = mkdtempSync(path.join(tmpdir(), 'plugins-instances-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const stacks: TestStack[] = [];

async function setup(): Promise<TestStack> {
  const stack = await createTestStack({
    mcpbRuntimes: { node: { command: process.execPath, version: '24.0.0' } },
  });
  stacks.push(stack);
  return stack;
}

let fixtureCounter = 0;

async function pureInstanceFixture(
  manifest: Record<string, unknown> = {},
): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(root, `fx-${(fixtureCounter += 1)}`),
    manifest: {
      id: PLUGIN_ID,
      // 缺省：mail 供给规范 + 机制用例的假 materializer（不会真连，锁定端点写占位主机）。
      // 覆盖 `instances` / `contributions` / `config` 的用例直接传 manifest 覆盖。
      instances: ['mail'],
      contributions: {
        skills: [],
        connectors: [],
        mcp: [],
        mail: [
          {
            id: 'generic',
            label: '机制用例',
            imap: { host: 'imap.invalid', port: 993, secure: 'ssl' },
            smtp: { host: 'smtp.invalid', port: 465, secure: 'ssl' },
          },
        ],
      },
      config: {
        fields: [
          { key: 'pollSec', type: 'number', title: '轮询间隔', min: 60, max: 3600 },
          { key: 'apiKey', type: 'string', title: 'API Key', required: true, sensitive: true },
        ],
      },
      ...manifest,
    },
  });
  return { path: built.path, sha256: built.sha256 };
}

function fakeMaterializer(
  behavior: { createError?: Error } = {},
): InstanceMaterializer & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async create(ctx) {
      calls.push(`create:${ctx.instanceId}`);
      if (behavior.createError !== undefined) throw behavior.createError;
      return { title: `邮箱 ${Object.keys(ctx.values).length} 项` };
    },
    async update(ctx) {
      calls.push(`update:${ctx.instanceId}`);
      return {};
    },
    async remove(ctx) {
      calls.push(`remove:${ctx.instanceId}`);
    },
  };
}

async function install(core: TestStack['core'], fixture: { path: string; sha256: string }) {
  return (await core.rpc.call('plugins.install', {
    source: { kind: 'file', path: fixture.path },
    sha256: fixture.sha256,
    userConfig: {},
  })) as { plugin: { id: string } };
}

/** A bundled MCPB exposed as a per-account template (one local server per instance). */
async function mcpbTemplateFixture(): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(root, `fx-mcpb-${(fixtureCounter += 1)}`),
    mcpb: [
      {
        id: 'echo',
        mcpb: {
          manifest: {
            user_config: {
              token: { type: 'string', title: 'Token', required: true, sensitive: true },
            },
            server: {
              type: 'node',
              entry_point: 'server/index.cjs',
              mcp_config: {
                command: 'node',
                args: ['${__dirname}/server/index.cjs'],
                env: { TOKEN: '${user_config.token}' },
              },
            },
          },
        },
      },
    ],
    manifest: {
      id: PLUGIN_ID,
      instances: ['mcp'],
      contributions: {
        skills: [],
        connectors: [],
        mcp: [
          {
            kind: 'mcpb',
            id: 'echo',
            name: 'Echo 账号',
            file: 'mcp/echo.mcpb',
            instanceFields: [
              { key: 'note', type: 'string', title: '备注', required: false },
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
    },
  });
  return { path: built.path, sha256: built.sha256 };
}

const requireFromTest = createRequire(import.meta.url);

/** 一个真的能「发码 / 登录」的临时 MCPB server（把环境里的手机号回显，便于断言）。 */
function loginServerSource(): string {
  const serverModule = JSON.stringify(
    requireFromTest.resolve('@modelcontextprotocol/sdk/server/index.js'),
  );
  const stdioModule = JSON.stringify(
    requireFromTest.resolve('@modelcontextprotocol/sdk/server/stdio.js'),
  );
  const typesModule = JSON.stringify(requireFromTest.resolve('@modelcontextprotocol/sdk/types.js'));
  return `'use strict';
const { Server } = require(${serverModule});
const { StdioServerTransport } = require(${stdioModule});
const { ListToolsRequestSchema, CallToolRequestSchema } = require(${typesModule});
const server = new Server({ name: 'login-bundle', version: '1.0.0' }, { capabilities: { tools: {} } });
const text = (value) => ({ content: [{ type: 'text', text: value }] });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'send_code', description: 'send', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    { name: 'login_with_code', description: 'login', inputSchema: { type: 'object', properties: { verification_code: { type: 'string' } }, required: ['verification_code'] } },
    { name: 'login_with_password', description: 'password login', inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const name = request.params.name;
  const args = request.params.arguments ?? {};
  if (name === 'send_code') return text('sent:' + String(process.env.MOBILE ?? 'MISSING'));
  if (name === 'login_with_code') {
    if (args.verification_code === '246810') return text('ok:' + String(process.env.MOBILE ?? 'MISSING'));
    return { content: [{ type: 'text', text: '验证码输入有误' }], isError: true };
  }
  if (name === 'login_with_password') {
    // 成功只在拿到真实 env 时返回，用来证明宿主把未保存的密码注入了临时进程。
    if (process.env.EMAIL === 'user@example.com' && process.env.PASSWORD === 'secret-pass') {
      return text('pw-ok');
    }
    return { content: [{ type: 'text', text: 'missing password env' }], isError: true };
  }
  return { content: [{ type: 'text', text: 'unknown' }], isError: true };
});
server.connect(new StdioServerTransport());
`;
}

async function passwordLoginTemplateFixture(): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(root, `fx-pw-login-${(fixtureCounter += 1)}`),
    mcpb: [
      {
        id: 'poster',
        mcpb: {
          serverSource: loginServerSource(),
          manifest: {
            user_config: {
              email: { type: 'string', title: '登录邮箱', required: true },
              password: {
                type: 'string',
                title: '登录密码',
                required: true,
                sensitive: true,
              },
            },
            server: {
              type: 'node',
              entry_point: 'server/index.cjs',
              mcp_config: {
                command: 'node',
                args: ['${__dirname}/server/index.cjs'],
                env: {
                  EMAIL: '${user_config.email}',
                  PASSWORD: '${user_config.password}',
                },
              },
            },
            kepcup: {
              passwordLogin: {
                loginTool: 'login_with_password',
                successText: '登录成功，请点击下方保存按钮，完成账号添加',
              },
            },
          },
        },
      },
    ],
    manifest: {
      id: 'io.github.tester/password-login',
      instances: ['mcp'],
      contributions: {
        skills: [],
        connectors: [],
        mail: [],
        mcp: [
          {
            kind: 'mcpb',
            id: 'poster',
            file: 'mcp/poster.mcpb',
            instanceFields: [
              { key: 'email', type: 'string', title: '登录邮箱', required: true },
              {
                key: 'password',
                type: 'string',
                title: '登录密码',
                required: true,
                sensitive: true,
              },
            ],
          },
        ],
      },
    },
  });
  return { path: built.path, sha256: built.sha256 };
}

async function loginTemplateFixture(): Promise<{ path: string; sha256: string }> {
  const built = await buildPluginFixture({
    dir: path.join(root, `fx-login-${(fixtureCounter += 1)}`),
    mcpb: [
      {
        id: 'login',
        mcpb: {
          serverSource: loginServerSource(),
          manifest: {
            user_config: {
              mobile: { type: 'string', title: '登录手机号', required: true },
            },
            server: {
              type: 'node',
              entry_point: 'server/index.cjs',
              mcp_config: {
                command: 'node',
                args: ['${__dirname}/server/index.cjs'],
                env: { MOBILE: '${user_config.mobile}' },
              },
            },
            kepcup: {
              instanceLogin: {
                field: 'mobile',
                sendCodeTool: 'send_code',
                submitTool: 'login_with_code',
                codeField: 'verification_code',
                successText: '登录成功，请点击下方保存按钮，完成账号添加',
              },
            },
          },
        },
      },
    ],
    manifest: {
      id: 'io.github.tester/login-x',
      instances: ['mcp'],
      contributions: {
        skills: [],
        connectors: [],
        mail: [],
        mcp: [
          {
            kind: 'mcpb',
            id: 'login',
            file: 'mcp/login.mcpb',
            instanceFields: [
              { key: 'mobile', type: 'string', title: '登录手机号', required: true },
            ],
          },
        ],
      },
    },
  });
  return { path: built.path, sha256: built.sha256 };
}

// P3：mail 内置实例字段（address / username / password）已生效——实例机制的通用用例
// 也按真实字段提交（address / password 必填）。
const MAIL_VALUES = { address: 'bot@example.com', password: 'authcode' };

const instanceRows = (core: TestStack['core']) =>
  rawMain(core.services).prepare('select * from plugin_instances').all() as Array<
    Record<string, unknown>
  >;

describe('plugin config & instances (D105 P1)', () => {
  it('纯实例清单：inspect 正确、可安装；通用模版实例 CRUD 全通（P4-M2 materializer）', async () => {
    const { core } = await setup();
    // P3：纯实例形态（无贡献）只剩 mcp；mail 声明必须伴随供给规范贡献。
    const fixture = await pureInstanceFixture({
      instances: ['mcp'],
      contributions: null,
    });
    const inspect = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'file', path: fixture.path },
    })) as {
      installable: boolean;
      configFields: Array<{ key: string }>;
      capabilitySummary: string;
    };
    expect(inspect.installable).toBe(true);
    expect(inspect.configFields.map((field) => field.key)).toEqual(['pollSec', 'apiKey']);
    expect(inspect.capabilitySummary).toBe('可添加自定义工具');

    const { plugin } = await install(core, fixture);
    expect(plugin.id).toBe(PLUGIN_ID);
    const list = (await core.rpc.call('plugins.list', undefined)) as {
      plugins: Array<{
        id: string;
        providesInstances: string[];
        instanceCounts: { mail: number; mcp: number; im: number; ssh: number };
        configFields: Array<{ key: string }>;
      }>;
    };
    const summary = list.plugins.find((entry) => entry.id === PLUGIN_ID)!;
    expect(summary.providesInstances).toEqual(['mcp']);
    expect(summary.instanceCounts).toEqual({ mail: 0, mcp: 0, im: 0, ssh: 0 });
    expect(summary.configFields).toHaveLength(2);

    // P4-M2：mcp 实例化落地——通用模版（无贡献）表单 = label + url；create 写出
    // settings server（instance source、developer 分级、autoApprove 关），删除级联清场。
    const settings = core.services.domain!.settings;
    const servers = async () => (await settings.get()).mcpServers;
    await expect(
      core.rpc.call('plugins.instances.create', {
        pluginId: PLUGIN_ID,
        values: {},
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // 纯空白与空值同义：不能把 `'   '` 存成 secret / config，否则表单显示「已设置」
    // 而请求侧按空值处理（materializer 会 trim），两边状态不一致。
    await expect(
      core.rpc.call('plugins.instances.create', {
        pluginId: PLUGIN_ID,
        values: { url: '   ' },
      }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    const created = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: { url: 'https://mcp.example.com/mcp' },
    })) as { instance: { id: string; title: string } };
    expect(created.instance.title).toBe('Fixture');
    expect(await servers()).toHaveLength(1);
    const server = (await servers())[0]!;
    expect(server.id).toMatch(/^plg_[0-9a-f]{12}$/);
    expect(server).toMatchObject({
      transport: 'http',
      url: 'https://mcp.example.com/mcp',
      auth: 'none',
      autoApprove: false,
      tier: 'developer',
      enabled: true,
    });
    expect(server.source).toMatchObject({ kind: 'instance', pluginId: PLUGIN_ID });
    // 注入：instance 来源 = 插件启用 ∧ 本 Bot 勾选（`mcp_server_ids`）——未勾选不可见，
    // 勾选后可见（P4-M2 审查修订，与 mail/im 的账号绑定同语义）。
    expect(await core.services.mcp!.serversForBot([], new Set([PLUGIN_ID]))).toEqual([]);
    const injected = await core.services.mcp!.serversForBot([server.id], new Set([PLUGIN_ID]));
    expect(injected.map((entry) => entry.id)).toEqual([server.id]);
    // 审查 M3：项目级连接授权（mcp 的 refId = 实例 id）在实例删除后一并清掉。
    const a = await makeBot(core, '授权甲');
    const b = await makeBot(core, '授权乙');
    const { conversation } = (await core.rpc.call('projects.create', {
      title: '实例授权项目',
      leadBotId: a.id,
      memberBotIds: [a.id, b.id],
    })) as { conversation: { id: string } };
    await core.rpc.call('projects.plugins.set', {
      conversationId: conversation.id,
      pluginIds: [PLUGIN_ID],
    });
    await core.rpc.call('projects.plugins.setConnections', {
      conversationId: conversation.id,
      pluginId: PLUGIN_ID,
      kind: 'mcp',
      refIds: [created.instance.id],
    });
    expect(await core.services.domain!.projects.pluginConnectionsOf(conversation.id)).toEqual([
      { pluginId: PLUGIN_ID, kind: 'mcp', refId: created.instance.id },
    ]);

    // 删除级联：实例删除 → server 摘除 + 实例行清场 + 项目连接授权行清掉。
    await core.rpc.call('plugins.instances.delete', { id: created.instance.id });
    expect(await servers()).toHaveLength(0);
    expect(instanceRows(core)).toHaveLength(0);
    expect(await core.services.domain!.projects.pluginConnectionsOf(conversation.id)).toEqual([]);
  });

  it('内嵌 MCPB 实例模版：安装不填凭据，账号创建时才落 AK，多账号各自独立', async () => {
    const { core } = await setup();
    const fixture = await mcpbTemplateFixture();
    const inspected = (await core.rpc.call('plugins.inspect', {
      source: { kind: 'file', path: fixture.path },
    })) as { mcp: Array<{ kind: string; template?: boolean; userConfigFields: unknown[] }> };
    expect(inspected.mcp[0]).toMatchObject({ kind: 'mcpb', template: true });
    expect(inspected.mcp[0]!.userConfigFields).toHaveLength(1);

    // Install must not require the bundle's required user_config.
    await install(core, fixture);
    const settings = core.services.domain!.settings;
    const servers = async () => (await settings.get()).mcpServers;
    expect(await servers()).toHaveLength(0);

    const createdA = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: { token: 'token-a', note: '生产账号' },
    })) as { instance: { id: string; title: string } };
    const createdB = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: { token: 'token-b', note: '测试账号' },
    })) as { instance: { id: string; title: string } };
    expect(createdA.instance.title).toBe('生产账号');
    expect(createdB.instance.title).toBe('测试账号');
    expect(await servers()).toHaveLength(2);

    const a = (await servers())[0]!;
    const b = (await servers())[1]!;
    expect(a.transport).toBe('stdio');
    expect(a.command).toBe(process.execPath);
    // 普通实例进程带「宿主支持管理界面登录」标记：插件据此隐藏发码 / 登录工具。
    expect(a.env).toEqual({
      TOKEN: 'secret:env:token',
      KEPCUP_INSTANCE_LOGIN_UI: '1',
      KEPCUP_INSTANCE_PASSWORD_LOGIN_UI: '1',
    });
    expect(a.source).toMatchObject({
      kind: 'instance',
      pluginId: PLUGIN_ID,
      mcpb: { name: 'echo-bundle', version: '1.0.0' },
    });
    expect(b.source).toMatchObject({ kind: 'instance', pluginId: PLUGIN_ID });
    expect(await core.services.domain!.secrets.getValue(`mcp:${a.id}:env:token`)).toBe('token-a');
    expect(await core.services.domain!.secrets.getValue(`mcp:${b.id}:env:token`)).toBe('token-b');

    // Per-Bot assignment is the existing mcp_server_ids selection.
    expect(await core.services.mcp!.serversForBot([a.id], new Set([PLUGIN_ID]))).toHaveLength(1);
    expect((await core.services.mcp!.serversForBot([b.id], new Set([PLUGIN_ID])))[0]!.id).toBe(
      b.id,
    );

    const bundleDir = path.join(core.services.paths!.toolchainsDir, 'mcpb', 'echo-bundle@1.0.0');
    expect(existsSync(bundleDir)).toBe(true);
    await core.rpc.call('plugins.instances.delete', { id: createdA.instance.id });
    expect(await servers()).toHaveLength(1);
    await core.rpc.call('plugins.instances.delete', { id: createdB.instance.id });
    expect(await servers()).toHaveLength(0);
    expect(existsSync(bundleDir)).toBe(false);

    // Plugin uninstall cascades through the instance materializer and releases the bundle.
    await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: { token: 'token-c', note: '待卸载' },
    });
    expect(await servers()).toHaveLength(1);
    expect(existsSync(bundleDir)).toBe(true);
    await core.rpc.call('plugins.uninstall', { id: PLUGIN_ID });
    expect(await servers()).toHaveLength(0);
    expect(existsSync(bundleDir)).toBe(false);
  });

  it('MCPB 实例编辑（备注 / 凭据）保留 autoApprove 与 toolPolicies，不把免审批重置为关', async () => {
    const { core } = await setup();
    const fixture = await mcpbTemplateFixture();
    await install(core, fixture);
    const created = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: { token: 'token-a', note: '改名前' },
    })) as { instance: { id: string } };
    const settings = core.services.domain!.settings;
    const before = (await settings.get()).mcpServers[0]!;
    // 用户在该 server 上打开了免审批（settings.update，插件守卫放行 autoApprove）。
    await settings.update({
      mcpServers: [{ ...before, autoApprove: true, toolPolicies: { echo: { approval: 'auto' } } }],
    });

    // 编辑条目（换凭据 / 改备注）不是权限收紧：autoApprove、toolPolicies 沿用。
    await core.rpc.call('plugins.instances.update', {
      id: created.instance.id,
      values: { token: 'token-b', note: '改名后' },
    });
    const after = (await settings.get()).mcpServers.find((server) => server.id === before.id)!;
    expect(after.autoApprove).toBe(true);
    expect(after.toolPolicies).toEqual({ echo: { approval: 'auto' } });
    expect(after.enabled).toBe(true);
    // 新凭据照常落地（编辑没有丢掉本次提交的敏感值）。
    expect(await core.services.domain!.secrets.getValue(`mcp:${after.id}:env:token`)).toBe(
      'token-b',
    );
  });

  it('编辑已有实例的登录动作成功后关闭缓存的 MCP 连接（下一次调用按新凭据重连）', async () => {
    const { core } = await setup();
    const fixture = await loginTemplateFixture();
    await install(core, fixture);
    const created = (await core.rpc.call('plugins.instances.create', {
      pluginId: 'io.github.tester/login-x',
      values: { mobile: '13800000000' },
    })) as { instance: { id: string } };
    const closeServer = vi.spyOn(core.services.mcp!, 'closeServer');
    const call = (input: Record<string, unknown>) =>
      core.rpc.call('plugins.instances.login', {
        pluginId: 'io.github.tester/login-x',
        instanceId: created.instance.id,
        ...input,
      });

    await expect(call({ values: { mobile: '13800000000' }, action: 'send-code' })).resolves.toEqual(
      { ok: true },
    );
    expect(closeServer).not.toHaveBeenCalled();

    await expect(
      call({ values: { mobile: '13800000000' }, action: 'submit', code: '246810' }),
    ).resolves.toEqual({ ok: true });
    expect(closeServer).toHaveBeenCalledTimes(1);
    expect(String(closeServer.mock.calls[0]![0])).toMatch(/^plg_[0-9a-f]{12}$/);
  });

  it('mcp 厂商模版：锁定端点 + headers 走 secrets 占位，更新轮换凭据', async () => {
    const { core } = await setup();
    const fixture = await pureInstanceFixture({
      instances: ['mcp'],
      contributions: {
        skills: [],
        connectors: [],
        mail: [],
        im: [],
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
    await install(core, fixture);
    const settings = core.services.domain!.settings;
    const servers = async () => (await settings.get()).mcpServers;
    const secrets = core.services.domain!.secrets;

    const created = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: { label: '我的文档', token: 'Bearer abc' },
    })) as { instance: { id: string; title: string } };
    expect(created.instance.title).toBe('我的文档');
    expect(await servers()).toHaveLength(1);
    const server = (await servers())[0]!;
    expect(server).toMatchObject({
      transport: 'http',
      url: 'https://docs.example.com/openapi/mcp',
      auth: 'headers',
    });
    // settings 里只落占位符，真实值在 secrets（mcp:{id}:header:{name}）。
    expect(server.headers).toEqual({ Authorization: 'secret:header:Authorization' });
    expect(server.id).toMatch(/^plg_[0-9a-f]{12}$/);
    expect(await secrets.getValue(`mcp:${server.id}:header:Authorization`)).toBe('Bearer abc');

    // 更新：令牌轮换 → secrets 覆盖、server 保持锁定端点；URL 不可改（锁定）。
    await core.rpc.call('plugins.instances.update', {
      id: created.instance.id,
      values: { token: 'Bearer def' },
    });
    expect((await servers())[0]!.url).toBe('https://docs.example.com/openapi/mcp');
    expect(await secrets.getValue(`mcp:${server.id}:header:Authorization`)).toBe('Bearer def');

    // 删除：server 摘除 + header secret 清扫。
    await core.rpc.call('plugins.instances.delete', { id: created.instance.id });
    expect(await servers()).toHaveLength(0);
    expect(await secrets.getValue(`mcp:${server.id}:header:Authorization`)).toBeNull();
    expect(instanceRows(core)).toHaveLength(0);
  });

  it('PLUGIN_UPGRADE_REQUIRED：未知字段 / 未知实例类型都提示升级而不是报包无效', async () => {
    const { core } = await setup();
    const unknownField = await buildPluginFixture({
      dir: path.join(root, `fx-${(fixtureCounter += 1)}`),
      manifest: { id: 'io.github.tester/future' },
      rawManifest: JSON.stringify({
        format_version: 1,
        id: 'io.github.tester/future',
        name: '来自未来',
        version: '1.0.0',
        skills: [{ dir: 'skills/docx' }],
        future_section: { x: 1 },
      }),
    });
    await expect(
      core.rpc.call('plugins.inspect', { source: { kind: 'file', path: unknownField.path } }),
    ).rejects.toMatchObject({ code: 'PLUGIN_UPGRADE_REQUIRED' });

    const unknownKind = await buildPluginFixture({
      dir: path.join(root, `fx-${(fixtureCounter += 1)}`),
      manifest: { id: 'io.github.tester/sms' },
      rawManifest: JSON.stringify({
        format_version: 1,
        id: 'io.github.tester/sms',
        name: '短信',
        version: '1.0.0',
        instances: ['sms'],
      }),
    });
    await expect(
      core.rpc.call('plugins.inspect', { source: { kind: 'file', path: unknownKind.path } }),
    ).rejects.toMatchObject({ code: 'PLUGIN_UPGRADE_REQUIRED' });
  });

  it('config.set：敏感值只进 secrets，config_json 不含值，审计不含值；敏感项留存语义', async () => {
    const { core } = await setup();
    const fixture = await pureInstanceFixture();
    await install(core, fixture);

    await expect(
      core.rpc.call('plugins.config.set', {
        id: PLUGIN_ID,
        values: { pollSec: 300, apiKey: 'sk-plugin-config' },
      }),
    ).resolves.toMatchObject({ ok: true });

    const stored = rawMain(core.services)
      .prepare('select config_json from plugins where id = ?')
      .get(PLUGIN_ID) as { config_json: string };
    expect(JSON.parse(stored.config_json)).toEqual({ pollSec: 300 });
    expect(stored.config_json).not.toContain('sk-plugin-config');
    expect(
      await core.services.domain!.secrets.getValue(pluginConfigSecretName(PLUGIN_ID, 'apiKey')),
    ).toBe('sk-plugin-config');

    const read = (await core.rpc.call('plugins.config.get', { id: PLUGIN_ID })) as {
      values: Record<string, unknown>;
      storedSensitiveKeys: string[];
    };
    expect(read.values).toEqual({ pollSec: 300 });
    expect(read.storedSensitiveKeys).toEqual(['apiKey']);

    // 未提交的敏感项保留存值；非敏感项整体替换（pollSec 清掉）。
    await core.rpc.call('plugins.config.set', { id: PLUGIN_ID, values: {} });
    const after = (await core.rpc.call('plugins.config.get', { id: PLUGIN_ID })) as {
      values: Record<string, unknown>;
      storedSensitiveKeys: string[];
    };
    expect(after.values).toEqual({});
    expect(after.storedSensitiveKeys).toEqual(['apiKey']);

    // 必填（apiKey）已无提交但有存值 → 满足；未知键拒绝。
    await expect(
      core.rpc.call('plugins.config.set', { id: PLUGIN_ID, values: { nope: 'x' } }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    // 清掉存值后必填不再满足。
    core.services.domain!.secrets.removeValue(pluginConfigSecretName(PLUGIN_ID, 'apiKey'));
    await expect(
      core.rpc.call('plugins.config.set', { id: PLUGIN_ID, values: {} }),
    ).rejects.toMatchObject({ code: 'INVALID_INPUT' });

    const audits = rawMain(core.services)
      .prepare("select detail_json from audit_log where action = 'plugin_config_set'")
      .all() as Array<{ detail_json: string }>;
    expect(audits.length).toBeGreaterThanOrEqual(1);
    for (const row of audits) {
      expect(row.detail_json).not.toContain('sk-plugin-config');
      expect(JSON.parse(row.detail_json)).toEqual({ pluginId: PLUGIN_ID });
    }
  });

  it('P4 审查 P1-1：更新删除 config 字段后，getConfig 按新清单投影、表单仍可保存（旧键随全量替换清除）', async () => {
    const { core } = await setup();
    const v1 = await pureInstanceFixture({
      version: '1.0.0',
      config: {
        fields: [
          { key: 'pollSec', type: 'number', title: '轮询间隔', min: 60, max: 3600 },
          { key: 'legacy', type: 'string', title: '已废弃字段' },
          { key: 'apiKey', type: 'string', title: 'API Key', required: true, sensitive: true },
        ],
      },
    });
    await install(core, v1);
    await core.rpc.call('plugins.config.set', {
      id: PLUGIN_ID,
      values: { pollSec: 300, legacy: 'stale', apiKey: 'sk-plugin-config' },
    });
    expect(
      JSON.parse(
        (
          rawMain(core.services)
            .prepare('select config_json from plugins where id = ?')
            .get(PLUGIN_ID) as {
            config_json: string;
          }
        ).config_json,
      ),
    ).toEqual({ pollSec: 300, legacy: 'stale' });

    // 同 id 更新到删除了 legacy 字段的 v2。
    const v2 = await pureInstanceFixture({ version: '1.1.0' });
    await install(core, v2);

    // get 投影到当前清单声明键：legacy 不再出给表单（否则表单整对象回传会被
    // setConfig 的未知键拒绝，且 UI 无途径清掉 → 设置永久存不了）。
    const read = (await core.rpc.call('plugins.config.get', { id: PLUGIN_ID })) as {
      values: Record<string, unknown>;
      storedSensitiveKeys: string[];
    };
    expect(read.values).toEqual({ pollSec: 300 });
    expect(read.storedSensitiveKeys).toEqual(['apiKey']);

    // 保存成功；config_json 里的旧键随全量替换清除。
    await core.rpc.call('plugins.config.set', { id: PLUGIN_ID, values: { pollSec: 600 } });
    expect(
      JSON.parse(
        (
          rawMain(core.services)
            .prepare('select config_json from plugins where id = ?')
            .get(PLUGIN_ID) as {
            config_json: string;
          }
        ).config_json,
      ),
    ).toEqual({ pollSec: 600 });
  });

  it('实例 CRUD：materializer 落领域数据、敏感值入 secrets、失败回滚不留孤儿行', async () => {
    const { core } = await setup();
    const fixture = await pureInstanceFixture();
    await install(core, fixture);
    const materializer = fakeMaterializer();
    core.services.pluginInstances!.registerMaterializer('mail', materializer);

    const created = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: MAIL_VALUES,
    })) as { instance: PluginInstanceSummary };
    expect(created.instance.kind).toBe('mail');
    expect(created.instance.values).toEqual({ address: MAIL_VALUES.address });
    expect(materializer.calls).toHaveLength(1);

    const list = (await core.rpc.call('plugins.instances.list', {
      pluginId: PLUGIN_ID,
    })) as { instances: PluginInstanceSummary[] };
    expect(list.instances).toHaveLength(1);
    const summary = (await core.rpc.call('plugins.list', undefined)) as {
      plugins: Array<{ id: string; instanceCounts: { mail: number } }>;
    };
    // P3 口径：instanceCounts.mail 按 mail_accounts 活跃账号统计——假 materializer
    // 不落真实账号，实例行存在也计 0。
    expect(summary.plugins.find((entry) => entry.id === PLUGIN_ID)!.instanceCounts.mail).toBe(0);

    await core.rpc.call('plugins.instances.update', {
      id: created.instance.id,
      values: MAIL_VALUES,
    });
    expect(materializer.calls).toContain(`update:${created.instance.id}`);

    await core.rpc.call('plugins.instances.delete', { id: created.instance.id });
    expect(materializer.calls).toContain(`remove:${created.instance.id}`);
    expect(instanceRows(core)).toHaveLength(0);

    // materializer 失败：实例行回滚，错误上抛。
    const failing = fakeMaterializer({ createError: new Error('domain landing failed') });
    core.services.pluginInstances!.registerMaterializer('mail', failing);
    await expect(
      core.rpc.call('plugins.instances.create', { pluginId: PLUGIN_ID, values: MAIL_VALUES }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(instanceRows(core)).toHaveLength(0);
  });

  it('卸载级联：先经 materializer 拆实例，再删插件行与实例行；remove 失败不阻断卸载', async () => {
    const { core } = await setup();
    const fixture = await pureInstanceFixture();
    await install(core, fixture);
    let failRemove = false;
    const materializer = fakeMaterializer();
    const originalRemove = materializer.remove.bind(materializer);
    materializer.remove = async (ctx) => {
      materializer.calls.push(`remove:${ctx.instanceId}`);
      if (failRemove) throw new Error('domain teardown failed');
      return originalRemove(ctx);
    };
    core.services.pluginInstances!.registerMaterializer('mail', materializer);
    const { instance } = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: MAIL_VALUES,
    })) as { instance: PluginInstanceSummary };
    expect(instanceRows(core)).toHaveLength(1);

    // 级联对 materializer 失败取 best-effort：卸载必须完成，失败只记日志。
    failRemove = true;
    await core.rpc.call('plugins.uninstall', { id: PLUGIN_ID });
    expect(materializer.calls).toContain(`remove:${instance.id}`);
    expect(instanceRows(core)).toHaveLength(0);
    expect(
      rawMain(core.services).prepare('select 1 from plugins where id = ?').get(PLUGIN_ID),
    ).toBeUndefined();
  });

  it('崩溃恢复：卸载中途崩溃（state=uninstalling 留有实例行）→ recoverInterrupted 不留实例孤儿', async () => {
    const { core } = await setup();
    const fixture = await pureInstanceFixture();
    await install(core, fixture);
    const materializer = fakeMaterializer();
    core.services.pluginInstances!.registerMaterializer('mail', materializer);
    const { instance } = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: MAIL_VALUES,
    })) as { instance: PluginInstanceSummary };

    // 模拟：卸载把行标成 uninstalling 后进程死亡。
    rawMain(core.services)
      .prepare("update plugins set state = 'uninstalling' where id = ?")
      .run(PLUGIN_ID);

    const recovered = await core.services.plugins!.recoverInterrupted();
    expect(recovered).toBe(1);
    expect(materializer.calls).toContain(`remove:${instance.id}`);
    expect(instanceRows(core)).toHaveLength(0);
    expect(
      rawMain(core.services).prepare('select 1 from plugins where id = ?').get(PLUGIN_ID),
    ).toBeUndefined();
  });

  it('update：materializer 失败时行值原样保留（无补偿窗口）；成功后合并落库', async () => {
    const { core } = await setup();
    const fixture = await pureInstanceFixture();
    await install(core, fixture);
    let failUpdate = false;
    const materializer = fakeMaterializer();
    const originalUpdate = materializer.update.bind(materializer);
    materializer.update = async (ctx) => {
      if (failUpdate) throw new Error('domain update failed');
      return originalUpdate(ctx);
    };
    core.services.pluginInstances!.registerMaterializer('mail', materializer);
    const { instance } = (await core.rpc.call('plugins.instances.create', {
      pluginId: PLUGIN_ID,
      values: MAIL_VALUES,
    })) as { instance: PluginInstanceSummary };

    failUpdate = true;
    await expect(
      core.rpc.call('plugins.instances.update', { id: instance.id, values: MAIL_VALUES }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
    const row = rawMain(core.services)
      .prepare('select config_json, updated_at from plugin_instances where id = ?')
      .get(instance.id) as { config_json: string; updated_at: number };
    expect(JSON.parse(row.config_json)).toEqual(instance.values);

    failUpdate = false;
    const updated = (await core.rpc.call('plugins.instances.update', {
      id: instance.id,
      values: MAIL_VALUES,
    })) as { instance: PluginInstanceSummary };
    expect(updated.instance.id).toBe(instance.id);
  });

  it('FK CASCADE 兜底：直接删插件行时实例行随之消失', async () => {
    const { core } = await setup();
    const fixture = await pureInstanceFixture();
    await install(core, fixture);
    core.services.pluginInstances!.registerMaterializer('mail', fakeMaterializer());
    await core.rpc.call('plugins.instances.create', { pluginId: PLUGIN_ID, values: MAIL_VALUES });
    expect(instanceRows(core)).toHaveLength(1);
    rawMain(core.services).prepare('delete from plugins where id = ?').run(PLUGIN_ID);
    expect(instanceRows(core)).toHaveLength(0);
  });

  it('插件标识的 secrets 转义无歧义：易碰撞对与真实键互不冲突；实例敏感值落地并可枚举', async () => {
    // 转义单射性（`_u/_d/_s`）：`x._y` 与 `x_.y` 这类 id 编码后必须不同。
    expect(pluginSecretScope('io.a/x._y')).not.toBe(pluginSecretScope('io.a/x_.y'));
    expect(pluginSecretScope('io.a/b')).not.toBe(pluginSecretScope('io.a_s/b'));

    const { core } = await setup();
    const fixture = await pureInstanceFixture({
      // 换一个 id 避免与其它用例的 secrets 混淆（本测试有独立 stack，其实不必要，稳妥起见）。
      id: 'io.github.tester/mail-y',
    });
    await install(core, fixture);
    const fields: Array<{ key: string; type: string; sensitive: boolean; required: boolean }> = [];
    const materializer: InstanceMaterializer & { seen?: Record<string, unknown> } = {
      async create(_ctx) {
        return { title: '邮箱' };
      },
      async update() {
        return {};
      },
      async remove() {},
    };
    void materializer;
    void fields;
    // 通过 config 路径验证敏感值经转义键落 secrets（实例敏感值路径 P3 才有字段）。
    await core.rpc.call('plugins.config.set', {
      id: 'io.github.tester/mail-y',
      values: { apiKey: 'sk-instance-test' },
    });
    const names = await core.services.domain!.secrets.names();
    const scope = `${pluginSecretScope('io.github.tester/mail-y')}:`;
    expect(names.filter((name) => name.startsWith(scope))).toEqual([
      pluginConfigSecretName('io.github.tester/mail-y', 'apiKey'),
    ]);
  });
});

describe('MCPB 实例登录动作（plugins.instances.login）', () => {
  it('用未保存的表单值临时拉起 MCPB：发码 / 登录 / 验证码错误 / 停用拒绝', async () => {
    const { core } = await setup();
    const fixture = await loginTemplateFixture();
    await install(core, fixture);
    const call = (input: Record<string, unknown>) =>
      core.rpc.call('plugins.instances.login', {
        pluginId: 'io.github.tester/login-x',
        ...input,
      });

    // 必填的手机号没填：在拉起进程前就失败。
    await expect(call({ values: {}, action: 'send-code' })).rejects.toMatchObject({
      code: 'MCPB_INVALID',
    });

    await expect(call({ values: { mobile: '13800000000' }, action: 'send-code' })).resolves.toEqual(
      { ok: true },
    );

    await expect(
      call({ values: { mobile: '13800000000' }, action: 'submit', code: '111111' }),
    ).rejects.toMatchObject({ code: 'PLUGIN_LOGIN_FAILED', message: '验证码输入有误' });

    await expect(
      call({ values: { mobile: '13800000000' }, action: 'submit', code: '246810' }),
    ).resolves.toEqual({ ok: true });

    // 停用插件后不再能登录（不启动临时进程）。
    await core.rpc.call('plugins.setEnabled', {
      id: 'io.github.tester/login-x',
      enabled: false,
    });
    await expect(
      call({ values: { mobile: '13800000000' }, action: 'send-code' }),
    ).rejects.toMatchObject({ code: 'PLUGIN_DISABLED' });
  });

  it('密码登录：未保存的邮箱 / 密码注入临时进程，成功后不写实例行', async () => {
    const { core } = await setup();
    const fixture = await passwordLoginTemplateFixture();
    await install(core, fixture);
    const call = (input: Record<string, unknown>) =>
      core.rpc.call('plugins.instances.login', {
        pluginId: 'io.github.tester/password-login',
        ...input,
      });

    await expect(
      call({
        values: { email: 'user@example.com', password: 'secret-pass' },
        action: 'login',
      }),
    ).resolves.toEqual({ ok: true });
    // 临时进程只用于登录：不产生实例行 / MCP server。
    expect(instanceRows(core)).toHaveLength(0);
    expect((await core.services.domain!.settings.get()).mcpServers).toHaveLength(0);
  });
});
