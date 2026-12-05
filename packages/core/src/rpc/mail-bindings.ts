import { z } from 'zod';
import {
  AppError,
  mailAccountGetOutputSchema,
  mailAccountIdInputSchema,
  mailAccountSetBotsInputSchema,
  mailAccountUpdateInputSchema,
  mailAccountsListOutputSchema,
  mailBindingResumeInputSchema,
  mailBotSetAccountsInputSchema,
  okOutputSchema,
} from '@kepcup/shared';
import type { CoreServices } from '../start.js';
import type { RpcMethodSpec } from './server.js';

const voidInput = z.void();

function method<I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
  handle: (value: z.infer<I>) => Promise<z.infer<O>>,
): RpcMethodSpec {
  return { input, output, handle: handle as (value: unknown) => Promise<unknown> };
}

/**
 * `mail.*`（D84；P3 收敛）：扩展中心的账号管理。返回值不含授权码。
 * 建号 / 测连已收敛到实例层（`plugins.instances.create` → mail materializer），
 * 这里只剩既有账号的管理动作；`mail.accounts.delete` 对实例账号由渲染端改走
 * `plugins.instances.delete`（core 拒绝直接删实例账号，防绕过级联）。
 */
export function bindMailMethods(services: CoreServices): Record<string, RpcMethodSpec> {
  const mail = () => {
    if (services.mail === null) throw new AppError('NOT_IMPLEMENTED', '邮件模块未就绪');
    return services.mail;
  };
  return {
    'mail.accounts.list': method(voidInput, mailAccountsListOutputSchema, async () => ({
      accounts: await mail().list(),
    })),
    'mail.accounts.get': method(
      mailAccountIdInputSchema,
      mailAccountGetOutputSchema,
      async (input) => ({
        account: await mail().get(input.id),
      }),
    ),
    'mail.accounts.update': method(
      mailAccountUpdateInputSchema,
      mailAccountGetOutputSchema,
      async (input) => ({
        account: await mail().update(input),
      }),
    ),
    'mail.accounts.delete': method(mailAccountIdInputSchema, okOutputSchema, async (input) => {
      const account = await mail().get(input.id);
      if (account.instanceId !== null) {
        // 实例账号的删除 = 删除实例（级联拆账号）。直删会留下悬空的 plugin_instances 行。
        throw new AppError(
          'INVALID_INPUT',
          '该邮箱来自插件，请在所属插件的卡片上删除（会一并清除账号与绑定）',
        );
      }
      await mail().delete(input.id);
      // 数据卫生（审查 M3）：账号删除后清掉项目级连接授权里对它的引用。
      //
      // 能走到这里的只有非实例账号（实例账号上面已拒），所以这条不是「删实例账号」的主
      // 路径——那条走 plugins.instances.delete 的删前收集。它覆盖的是账号与实例解绑之后
      // 的残留：plugin_instances 行被删时 mail_accounts.instance_id 走 ON DELETE SET
      // NULL（0058），账号仍在、pluginId 变 null，而它的项目授权行还在（正常卸载会经
      // removePluginFromAll 清掉，只有绕过卸载的删行才留得下来）。授权行按 ref_id 删，
      // 不依赖当下的 pluginId，所以这里确实清得到；用例见 mail-service-fixes 的
      // 「解绑后删除仍清授权行」。
      await services.domain?.projects.purgeConnections('mail', [input.id]);
      return { ok: true as const };
    }),
    'mail.accounts.setBots': method(
      mailAccountSetBotsInputSchema,
      mailAccountGetOutputSchema,
      async (input) => {
        const before = await mail().get(input.id);
        const account = await mail().setBots(input.id, input.botIds);
        // 绑定变化影响插件激活是否完整：30 秒合并后通报相关 Bot（51 号文档 §15.8）。
        for (const botId of new Set([...before.botIds, ...input.botIds])) {
          services.pluginBotNotice?.note(botId);
        }
        return { account };
      },
    ),
    'mail.bots.setAccounts': method(
      mailBotSetAccountsInputSchema,
      okOutputSchema,
      async (input) => {
        const before = (await mail().list())
          .filter((account) => account.botIds.includes(input.botId))
          .map((account) => account.id);
        await mail().setAccountsForBot(input.botId, input.accountIds);
        if (JSON.stringify([...before].sort()) !== JSON.stringify([...input.accountIds].sort())) {
          services.pluginBotNotice?.note(input.botId);
        }
        return { ok: true as const };
      },
    ),
    'mail.accounts.pause': method(
      mailAccountIdInputSchema,
      mailAccountGetOutputSchema,
      async (input) => ({
        account: await mail().pause(input.id),
      }),
    ),
    'mail.accounts.resume': method(
      mailAccountIdInputSchema,
      mailAccountGetOutputSchema,
      async (input) => ({
        account: await mail().resume(input.id),
      }),
    ),
    'mail.bindings.resume': method(
      mailBindingResumeInputSchema,
      mailAccountGetOutputSchema,
      async (input) => ({
        account: await mail().resumeAlerts(input.accountId, input.botId),
      }),
    ),
  };
}
