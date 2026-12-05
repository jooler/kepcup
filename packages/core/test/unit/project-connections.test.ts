import { describe, expect, it } from 'vitest';
import type { MailAccount, McpServer, ProjectPluginConnection } from '@kepcup/shared';
import {
  EMPTY_PROJECT_CONNECTIONS,
  projectConnectionSetsOf,
  projectConnectionsFor,
} from '../../src/plugins/project-connections.js';
import { serverForBot, serversForBot } from '../../src/mcp/service.js';
import { visibleMailAccounts } from '../../src/mail/service.js';
import { mailBoundFor } from '../../src/tools/mail-tools.js';

/**
 * 项目级连接授权（D105 P2 扩展）的生效语义：勾选集 = 项目会话内的精确授权集，
 * 与成员 Bot 自己的绑定取并集；非项目会话（空集）行为与现状一致。
 */

const row = (
  pluginId: string,
  kind: ProjectPluginConnection['kind'],
  refId: string,
): ProjectPluginConnection => ({ pluginId, kind, refId });

function mailAccount(id: string, pluginId: string | null): MailAccount {
  return {
    id,
    address: `${id}@example.com`,
    label: id,
    provider: 'custom',
    imapHost: 'imap.example.com',
    imapPort: 993,
    imapSecure: 'ssl',
    smtpHost: 'smtp.example.com',
    smtpPort: 465,
    smtpSecure: 'ssl',
    username: id,
    mode: 'auto',
    pollIntervalSec: 300,
    status: 'idle',
    listen: 'idle',
    lastError: null,
    lastOkAt: null,
    unseenCount: null,
    botIds: [],
    alertPausedBotIds: [],
    instanceId: pluginId === null ? null : `pli_${id}`,
    pluginId,
    pluginName: pluginId,
    createdAt: 1,
    updatedAt: 1,
  };
}

function instanceServer(pluginId: string, instanceId: string, enabled = true): McpServer {
  return {
    id: `plg_${instanceId}`,
    name: instanceId,
    transport: 'stdio',
    command: 'echo',
    enabled,
    autoApprove: false,
    source: { kind: 'instance', pluginId, instanceId },
  };
}

describe('projectConnectionSetsOf / projectConnectionsFor', () => {
  it('按 kind 分组、同一 refId 去重', () => {
    const sets = projectConnectionSetsOf([
      row('p', 'mail', 'mal_a'),
      row('p', 'mail', 'mal_a'),
      row('p', 'connector', 'conn_1'),
      row('p', 'im', 'ima_1'),
      row('p', 'mcp', 'pli_1'),
    ]);
    expect([...sets.mail]).toEqual(['mal_a']);
    expect([...sets.connector]).toEqual(['conn_1']);
    expect([...sets.im]).toEqual(['ima_1']);
    expect([...sets.mcp]).toEqual(['pli_1']);
  });

  it('空行 / 非项目会话 = 空集（常量单例）', async () => {
    expect(projectConnectionSetsOf([])).toBe(EMPTY_PROJECT_CONNECTIONS);
    let calls = 0;
    const projects = {
      pluginConnectionsOf: async () => {
        calls += 1;
        return [row('p', 'mail', 'mal_a')];
      },
    };
    expect(await projectConnectionsFor(projects, null)).toBe(EMPTY_PROJECT_CONNECTIONS);
    expect(calls).toBe(0);
    expect([...(await projectConnectionsFor(projects, 'conv_project')).mail]).toEqual(['mal_a']);
    expect(calls).toBe(1);
  });
});

describe('MCP 实例：项目级授权的实例行并入 Bot 自己的勾选', () => {
  it('未绑定到成员 Bot 的项目实例在项目会话内放行；非项目会话不可见', () => {
    const server = instanceServer('io.github.tester/mcp', 'pli_a');
    const enabled = new Set(['io.github.tester/mcp']);
    // 非项目会话（无 projectInstanceIds）：Bot 没勾 => 不可见。
    expect(serverForBot(server, [], enabled)).toBe(false);
    // 项目会话：项目授权了该实例 => 可见。
    expect(serverForBot(server, [], enabled, new Set(['pli_a']))).toBe(true);
    // 其它实例不受影响。
    expect(serverForBot(server, [], enabled, new Set(['pli_other']))).toBe(false);
  });

  it('插件未在本项目启用时，项目授权实例也不放行（启用集仍是最外层门槛）', () => {
    const server = instanceServer('io.github.tester/mcp', 'pli_a');
    expect(serverForBot(server, [], new Set(), new Set(['pli_a']))).toBe(false);
    expect(
      serverForBot(
        instanceServer('io.github.tester/mcp', 'pli_a', false),
        [],
        new Set(['io.github.tester/mcp']),
        new Set(['pli_a']),
      ),
    ).toBe(false);
  });

  it('serversForBot 与 Bot 自己的勾选取并集（顺序沿用入参）', () => {
    const servers = [instanceServer('p', 'pli_a'), instanceServer('p', 'pli_b')];
    const enabled = new Set(['p']);
    expect(serversForBot(servers, ['plg_pli_b'], enabled).map((s) => s.id)).toEqual(['plg_pli_b']);
    expect(
      serversForBot(servers, [], enabled, new Set(['pli_a', 'pli_b'])).map((s) => s.id),
    ).toEqual(['plg_pli_a', 'plg_pli_b']);
  });
});

describe('邮箱：项目级授权账号与 Bot 自己的绑定取并集', () => {
  const bound = mailAccount('mal_bound', 'io.github.tester/mail');
  const projectOnly = mailAccount('mal_project', 'io.github.tester/mail');
  const disabledPlugin = mailAccount('mal_disabled', 'io.github.tester/other');
  const enabled = new Set(['io.github.tester/mail']);

  // 与 MailService.accountsForBot 同语义的最小 stub：绑定集 ∪ 传进来的额外账号集。
  const mailStub = {
    accountsForBot: async (botId: string, extra?: ReadonlySet<string>) => {
      void botId;
      return [bound, ...[projectOnly, disabledPlugin].filter((account) => extra?.has(account.id))];
    },
  };

  it('非项目会话只看绑定；项目会话里未绑定的授权账号也可见', async () => {
    expect(await mailBoundFor(mailStub, 'bot', enabled)).toBe(true); // 有绑定
    expect(
      visibleMailAccounts(await mailStub.accountsForBot('bot'), enabled).map((a) => a.id),
    ).toEqual(['mal_bound']);
    expect(
      visibleMailAccounts(
        await mailStub.accountsForBot('bot', new Set(['mal_project'])),
        enabled,
      ).map((a) => a.id),
    ).toEqual(['mal_bound', 'mal_project']);
  });

  it('项目授权账号的属主插件未启用时仍不可见（启用集是最外层门槛）', async () => {
    expect(
      visibleMailAccounts(
        await mailStub.accountsForBot('bot', new Set(['mal_disabled'])),
        enabled,
      ).map((a) => a.id),
    ).toEqual(['mal_bound']);
  });

  it('只有项目授权账号、没有绑定时：项目会话内 mailBound 为真，非项目会话为假', async () => {
    const unbound = {
      accountsForBot: async (botId: string, extra?: ReadonlySet<string>) => {
        void botId;
        return extra?.has('mal_project') ? [projectOnly] : [];
      },
    };
    expect(await mailBoundFor(unbound, 'bot', enabled)).toBe(false);
    expect(await mailBoundFor(unbound, 'bot', enabled, new Set(['mal_project']))).toBe(true);
    expect(await mailBoundFor(unbound, null, enabled, new Set(['mal_project']))).toBe(false);
  });
});
