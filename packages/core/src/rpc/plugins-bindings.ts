import { z } from 'zod';
import {
  AppError,
  okOutputSchema,
  pluginsConfigGetInputSchema,
  pluginsConfigGetOutputSchema,
  pluginsConfigSetInputSchema,
  pluginsInstallInputSchema,
  pluginsInstallOutputSchema,
  pluginsInstancesCreateInputSchema,
  pluginsInstancesCreateOutputSchema,
  pluginsInstancesDeleteInputSchema,
  pluginsInstancesListInputSchema,
  pluginsInstancesLoginInputSchema,
  pluginsInstancesListOutputSchema,
  pluginsInstancesUpdateInputSchema,
  pluginsInstancesUpdateOutputSchema,
  pluginsListCapabilityEntriesOutputSchema,
  pluginsListOutputSchema,
  pluginsMarketplaceListOutputSchema,
  pluginsMarketplaceRefreshOutputSchema,
  pluginsMarketplaceDetailInputSchema,
  pluginsMarketplaceDetailOutputSchema,
  pluginsMarketplaceSearchInputSchema,
  pluginsMarketplaceSearchOutputSchema,
  pluginsSubmissionPrecheckInputSchema,
  pluginsSubmissionPrecheckOutputSchema,
  pluginsSubmissionDraftsListOutputSchema,
  pluginsSubmissionDraftStartInputSchema,
  pluginsSubmissionDraftStartOutputSchema,
  pluginsSubmissionDraftRemoveInputSchema,
  pluginsRuntimeListOutputSchema,
  pluginsRuntimeRestartInputSchema,
  pluginsSetBotCapabilityEntriesInputSchema,
  pluginsSetBotPluginsInputSchema,
  pluginsEnableForBotsInputSchema,
  pluginsSetEnabledInputSchema,
  pluginsSetEnabledOutputSchema,
  pluginsTestCapabilityEntryInputSchema,
  pluginsUninstallInputSchema,
  pluginsUpdateInputSchema,
  pluginsUpdateOutputSchema,
  pluginsInspectInputSchema,
  pluginInspectOutputSchema,
  type PluginCapabilityEntryGroup,
  type PluginInstanceKind,
  type PluginSource,
} from '@kepcup/shared';
import { MEDIA_ENGINES } from '../media/engines.js';
import { pluginServerId } from '../plugins/ids.js';
import { runInstanceLoginAction } from '../plugins/instance-login.js';
import { precheckPluginSubmission } from '../plugins/submission-precheck.js';
import type { CoreServices } from '../start.js';
import { currentRemoteSource } from '../remote/audit.js';
import { SSH_OPS_PLUGIN_ID } from '../ssh/fence.js';
import type { RpcMethodSpec } from './server.js';

function method<I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
  handle: (value: z.infer<I>) => Promise<z.infer<O>>,
): RpcMethodSpec {
  return { input, output, handle: handle as (value: unknown) => Promise<unknown> };
}

const voidInput = z.void();

const RESYNC_AFTER_MS = 10 * 60_000;

/**
 * `plugins.*`（D104 P0a-2）：已安装列表、同意面板推导、本地安装、启停、卸载；
 * `plugins.marketplace.*`（P1-1）：市场视图与手动刷新。file / folder 来源是主机本地路径，
 * 远程端点上一律拒绝（marketplace 来源经 core 下载，允许远程端点使用）。
 */
export function bindPluginsMethods(services: CoreServices): Record<string, RpcMethodSpec> {
  const registry = () => {
    if (services.plugins === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
    return services.plugins;
  };
  const marketplace = () => {
    if (services.marketplace === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
    return services.marketplace;
  };
  const instances = () => {
    if (services.pluginInstances === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
    return services.pluginInstances;
  };
  const runtime = () => {
    if (services.pluginRuntime === null) throw new AppError('NOT_IMPLEMENTED', '插件运行时未就绪');
    return services.pluginRuntime;
  };
  const submissionDrafts = () => {
    if (services.submissionDrafts === null) {
      throw new AppError('NOT_IMPLEMENTED', '插件投稿草稿服务未就绪');
    }
    return services.submissionDrafts;
  };
  const assertLocalSource = (source: PluginSource): void => {
    // P0a only has file / folder; P1 adds `marketplace` additively (allowed from remote).
    const kind = source.kind as 'file' | 'folder' | 'marketplace';
    if (kind !== 'marketplace' && currentRemoteSource() !== null) {
      throw new AppError('INVALID_INPUT', '远程端点不能从主机本地路径安装插件');
    }
  };
  return {
    'plugins.list': method(voidInput, pluginsListOutputSchema, async () => ({
      plugins: await registry().list(),
    })),
    /**
     * P2 注入模型：整体替换 Bot 的插件启用集（`profile_json.runtime.plugin_ids`，其余
     * Profile 字段不动）。远程端点允许（无本地路径语义）。写后广播 `bot.updated` +
     * `plugins.changed`（ids = 去重后的新旧并集，让扩展中心与右栏两侧都刷新）。
     */
    'plugins.setBotPlugins': method(
      pluginsSetBotPluginsInputSchema,
      okOutputSchema,
      async (input) => {
        const domain = services.domain;
        if (domain === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
        const before = new Set(
          (await domain.bots.get(input.botId))?.profile.runtime.plugin_ids ?? [],
        );
        const bot = await domain.bots.setPluginIds(input.botId, input.pluginIds);
        // D152 4B 审查 P1：把 ssh-ops 从这个 Bot 的启用集移除也是撤销入口——撤销它的
        // grants、取消待决 ssh 卡、断会话并中断用过主机的任务（ssh 服务内部的
        // emitRevocation 包装顺带发 `tasks.interrupted`）。绑定保留。
        if (
          before.has(SSH_OPS_PLUGIN_ID) &&
          !(bot.profile.runtime.plugin_ids ?? []).includes(SSH_OPS_PLUGIN_ID)
        ) {
          await services.sshHosts?.revokeForBotCapability(bot.id);
        }
        services.events.emit('bot.updated', { bot });
        services.events.emit('plugins.changed', {
          ids: [...new Set([...before, ...input.pluginIds])],
        });
        return { ok: true as const };
      },
    ),
    /**
     * D105 P5（P4 审查 P2-2 处置）：合并追加一个插件到多个 Bot 的启用集。整批先校验
     * （存在 + 活跃），再逐个写——`addPluginIds` 内的插件已安装校验对每个 Bot 恒定，
     * 因此所有失败都发生在**任何写入之前**（不会落一半）。已启用的 Bot 幂等跳过（不发
     * 事件）；写过的 Bot 各广播 `bot.updated`，`plugins.changed` 只发一次（ids = 该插件）。
     */
    'plugins.enableForBots': method(
      pluginsEnableForBotsInputSchema,
      okOutputSchema,
      async (input) => {
        const domain = services.domain;
        if (domain === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
        // 整批预检必须在任何写入前完成：软删除的 Bot 也在这里拒绝（addPluginIds 内部
        // 才检查 status 的话，排在前面的 Bot 已经被写进去了）。
        for (const botId of input.botIds) {
          const bot = await domain.bots.getOrThrow(botId);
          if (bot.status !== 'active') {
            throw new AppError('CONVERSATION_READ_ONLY', `员工 ${botId} 已删除`);
          }
        }
        let touched = 0;
        for (const botId of input.botIds) {
          const { bot, added } = await domain.bots.addPluginIds(botId, [input.pluginId]);
          if (!added) continue;
          touched += 1;
          services.events.emit('bot.updated', { bot });
        }
        if (touched > 0) {
          services.events.emit('plugins.changed', { ids: [input.pluginId] });
        }
        return { ok: true as const };
      },
    ),
    'plugins.inspect': method(
      pluginsInspectInputSchema,
      pluginInspectOutputSchema,
      async (input) => {
        assertLocalSource(input.source);
        return registry().inspect(input.source);
      },
    ),
    'plugins.install': method(
      pluginsInstallInputSchema,
      pluginsInstallOutputSchema,
      async (input) => {
        assertLocalSource(input.source);
        return {
          plugin: await registry().install({
            source: input.source,
            sha256: input.sha256,
            userConfig: input.userConfig,
            acknowledgeDiff: input.acknowledgeDiff,
            via: input.source.kind,
          }),
        };
      },
    ),
    'plugins.update': method(
      pluginsUpdateInputSchema,
      pluginsUpdateOutputSchema,
      async (input) => ({
        plugin: await registry().update({
          id: input.id,
          ...(input.version !== undefined ? { version: input.version } : {}),
          ...(input.password !== undefined ? { password: input.password } : {}),
          sha256: input.sha256,
          userConfig: input.userConfig,
          acknowledgeDiff: input.acknowledgeDiff,
          via: 'marketplace',
        }),
      }),
    ),
    'plugins.setEnabled': method(
      pluginsSetEnabledInputSchema,
      pluginsSetEnabledOutputSchema,
      async (input) => ({ plugin: await registry().setEnabled(input.id, input.enabled) }),
    ),
    'plugins.uninstall': method(pluginsUninstallInputSchema, okOutputSchema, async (input) => {
      await registry().uninstall(input.id);
      return { ok: true as const };
    }),
    'plugins.marketplace.list': method(voidInput, pluginsMarketplaceListOutputSchema, async () => {
      const market = marketplace();
      const sync = await market.current();
      const status = await market.status();
      if (sync === null) return { status, entries: [] };
      // 距上次成功同步超过 10 分钟（或从未同步）→ 后台补一次，不等待。
      if (status.lastSync === null || Date.now() - status.lastSync > RESYNC_AFTER_MS) {
        void sync.sync().catch(() => undefined);
      }
      return { status, entries: await registry().marketplaceEntries() };
    }),
    'plugins.marketplace.refresh': method(
      voidInput,
      pluginsMarketplaceRefreshOutputSchema,
      async () => {
        const market = marketplace();
        const sync = await market.current();
        if (sync === null) return { status: await market.status() };
        await sync.sync();
        return { status: await market.status() };
      },
    ),
    /**
     * 设计 72 §3.1 / §7：插件详情（README markdown / 截图媒体 / 版本列表）。只有官方
     * Connect 端点提供；自建静态市场或拉取失败返回 null（页面退回索引字段）。
     */
    'plugins.marketplace.detail': method(
      pluginsMarketplaceDetailInputSchema,
      pluginsMarketplaceDetailOutputSchema,
      async (input) => {
        const market = marketplace();
        return { detail: await market.detail(input.id) };
      },
    ),
    /**
     * 设计 72 §3.1 市场搜索：市场 tab 搜索时并发请求 Connect 搜索，返回命中条目（与
     * `plugins.marketplace.list` 同形）；服务端命中而本地索引没有的条目已由
     * `searchMarketplace` 并入本地索引，下次 `list` / 安装都能解析到。
     */
    'plugins.marketplace.search': method(
      pluginsMarketplaceSearchInputSchema,
      pluginsMarketplaceSearchOutputSchema,
      async (input) => ({ entries: await registry().searchMarketplace(input.query) }),
    ),
    /**
     * 设计 72 §4.3 / §7 第 5 条：投稿前本地预审——入参为已打包好的 .kepcup 插件包文件
     * （不支持选择文件夹）；静态预检（体积 / ZIP / manifest / 声明文件 / 单文件 ≤5000 行）
     * 后解压到系统临时目录，由独立预审 agent（pi loop 只读）做防恶意代码审查，并计算
     * sha256 与大小。本地路径在远程端点一律拒绝。
     */
    'plugins.submission.precheck': method(
      pluginsSubmissionPrecheckInputSchema,
      pluginsSubmissionPrecheckOutputSchema,
      async (input) => {
        if (currentRemoteSource() !== null) {
          throw new AppError('INVALID_INPUT', '远程端点不能读取主机本地路径');
        }
        return precheckPluginSubmission(input.path, {
          resolveRoute: async () =>
            services.llmRouter === null
              ? null
              : await services.llmRouter.resolveDefault('plugin_review'),
        });
      },
    ),
    /**
     * 本地待投稿条目（扩展中心 → 我的 → 待投稿）：列表 / 新建或重新选择文件并后台预审 /
     * 删除。预审由 core 托管（离开界面不中断、结果落盘）；本地路径在远程端点一律拒绝。
     */
    'plugins.submission.drafts.list': method(
      voidInput,
      pluginsSubmissionDraftsListOutputSchema,
      async () => {
        if (currentRemoteSource() !== null) {
          throw new AppError('INVALID_INPUT', '远程端点不能读取主机本地投稿条目');
        }
        return { drafts: submissionDrafts().list() };
      },
    ),
    'plugins.submission.drafts.start': method(
      pluginsSubmissionDraftStartInputSchema,
      pluginsSubmissionDraftStartOutputSchema,
      async (input) => {
        if (currentRemoteSource() !== null) {
          throw new AppError('INVALID_INPUT', '远程端点不能读取主机本地路径');
        }
        return { draft: await submissionDrafts().start(input) };
      },
    ),
    'plugins.submission.drafts.remove': method(
      pluginsSubmissionDraftRemoveInputSchema,
      okOutputSchema,
      async (input) => {
        if (currentRemoteSource() !== null) {
          throw new AppError('INVALID_INPUT', '远程端点不能修改主机本地投稿条目');
        }
        await submissionDrafts().remove(input.id);
        return { ok: true as const };
      },
    ),
    // D105 P1：插件配置与实例。值里有敏感项时只进 secrets，出参 / 审计都不带值。
    'plugins.config.get': method(
      pluginsConfigGetInputSchema,
      pluginsConfigGetOutputSchema,
      async (input) => registry().getConfig(input.id),
    ),
    'plugins.config.set': method(pluginsConfigSetInputSchema, okOutputSchema, async (input) => {
      await registry().setConfig(input.id, input.values);
      return { ok: true as const };
    }),
    'plugins.instances.list': method(
      pluginsInstancesListInputSchema,
      pluginsInstancesListOutputSchema,
      async (input) => ({ instances: await instances().list(input.pluginId) }),
    ),
    'plugins.instances.create': method(
      pluginsInstancesCreateInputSchema,
      pluginsInstancesCreateOutputSchema,
      async (input) => ({
        instance: await instances().create(
          input.pluginId,
          input.values,
          input.kind as PluginInstanceKind | undefined,
        ),
      }),
    ),
    'plugins.instances.update': method(
      pluginsInstancesUpdateInputSchema,
      pluginsInstancesUpdateOutputSchema,
      async (input) => ({
        instance: await instances().update(input.id, input.values, {
          ...(input.clearSecrets !== undefined ? { clearSecrets: input.clearSecrets } : {}),
        }),
      }),
    ),
    // MCPB 实例登录动作：用表单里未保存的值临时拉起该 MCPB，调插件自己的发码 /
    // 登录工具。凭据由插件保存，这里不接触 token；编辑场景的敏感字段从已存 secret 补齐。
    'plugins.instances.login': method(
      pluginsInstancesLoginInputSchema,
      okOutputSchema,
      async (input) => {
        const pluginRegistry = registry();
        const mcpb = services.mcpb;
        if (mcpb === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
        const instanceId = input.instanceId;
        if (instanceId !== undefined) {
          const owner = await instances().ownerOf(instanceId);
          if (owner === null || owner.pluginId !== input.pluginId) {
            throw new AppError('NOT_FOUND', '条目不存在或不属于该插件');
          }
        }
        await runInstanceLoginAction(
          {
            manifestOf: (id) => pluginRegistry.manifestOf(id),
            pluginDirOf: (id) => pluginRegistry.pluginDirOf(id),
            isConsumable: (id) => pluginRegistry.isConsumable(id),
            inspect: (filePath) => mcpb.inspect(filePath),
            prepareInstanceLaunch: (launchInput) => mcpb.prepareInstanceLaunch(launchInput),
            ...(instanceId !== undefined
              ? {
                  resolveStoredSecret: (key: string) =>
                    instances().readStoredSecret(input.pluginId, instanceId, key),
                }
              : {}),
          },
          {
            pluginId: input.pluginId,
            ...(instanceId !== undefined ? { instanceId } : {}),
            values: input.values,
            action: input.action,
            ...(input.code !== undefined ? { code: input.code } : {}),
          },
        );
        // 已有实例的登录（验证码 / 密码）换到了新凭据：插件可能把它存在自己的位置
        // （如实研派投稿的 session 文件）。丢掉缓存的 MCP 连接，让下一次工具调用按新
        // 凭据重新拉起实例进程；不依赖用户随后是否点「保存」。
        if (instanceId !== undefined && input.action !== 'send-code') {
          await services.mcp
            ?.closeServer(pluginServerId(input.pluginId, instanceId))
            .catch(() => undefined);
        }
        return { ok: true as const };
      },
    ),
    'plugins.instances.delete': method(
      pluginsInstancesDeleteInputSchema,
      okOutputSchema,
      async (input) => {
        // 删实例 = 删账号（绑定随之消失）：先记下绑定过该实例的 Bot，删除后补一条激活通报。
        const affected = new Set<string>();
        // 项目级连接授权（D105 P2 扩展）按 kind 记录的是具体的账号 / 实例 id：删除前先
        // 把该实例名下的 refId 收齐（删完就查不到映射），删完再清授权行（审查 M3）。
        const mailRefIds: string[] = [];
        const imRefIds: string[] = [];
        for (const account of (await services.im?.listAccounts()) ?? []) {
          if (account.instanceId !== input.id) continue;
          imRefIds.push(account.id);
          for (const botId of account.botIds) affected.add(botId);
        }
        for (const account of (await services.mail?.list()) ?? []) {
          if (account.instanceId !== input.id) continue;
          mailRefIds.push(account.id);
          for (const botId of account.botIds) affected.add(botId);
        }
        await instances().delete(input.id);
        const projects = services.domain?.projects;
        await projects?.purgeConnections('mail', mailRefIds);
        await projects?.purgeConnections('im', imRefIds);
        // mcp 的 refId 就是实例 id 本身（`source.instanceId`）。
        await projects?.purgeConnections('mcp', [input.id]);
        for (const botId of affected) services.pluginBotNotice?.note(botId);
        return { ok: true as const };
      },
    ),
    // --- D124 能力模型条目（60 号文档 §3/§5） ---------------------------------
    /**
     * 已装插件的条目全集（Bot 详情勾选 UI 的数据源）：按插件分组，条目行带
     * 能力 / 模型 / 引擎与实例配置状态（instanceState + configured）。
     * D124 P4 起 builtin 只读目录插件经 `manifestOf` 的 builtin 回退同样入列
     * （生产构建无 builtin 目录）；清单不可读的插件跳过。
     */
    'plugins.listCapabilityEntries': method(
      voidInput,
      pluginsListCapabilityEntriesOutputSchema,
      async () => {
        const pluginRegistry = registry();
        const groups: PluginCapabilityEntryGroup[] = [];
        for (const summary of await pluginRegistry.list()) {
          if (summary.state !== 'installed') continue;
          const manifest = await pluginRegistry.manifestOf(summary.id);
          const entries = manifest?.contributions.capabilityModels ?? [];
          if (manifest === null || entries.length === 0) continue;
          const instanceRows = (await instances().list(summary.id)).filter(
            (row) => row.kind === 'capability-model',
          );
          const requiredOf = (engine: string) =>
            (MEDIA_ENGINES[engine]?.credentialFields ?? []).filter((field) => field.required);
          // D125 P4：执行型条目的必填凭据来自 `runtime.instanceFields`（DEV-123）——
          // 与数据型条目的引擎凭据同一口径（required + 已存 secret / 非敏感值），
          // 否则实例行存在但 Key 被删 / 更新新增必填字段时仍显示「已配置」。
          const runtimeRequired = (manifest?.runtime?.instanceFields ?? []).filter(
            (field) => field.required,
          );
          groups.push({
            pluginId: summary.id,
            pluginName: summary.name,
            tier: summary.tier,
            entries: entries.map((entry) => {
              // 执行体来源逐条判定（混合插件：有 engine 的条目仍由第一方引擎执行）。
              const source: 'engine' | 'plugin' = entry.engine !== undefined ? 'engine' : 'plugin';
              const required =
                source === 'plugin' ? runtimeRequired : requiredOf(entry.engine ?? '');
              const configured = (row?: {
                values: Record<string, unknown>;
                storedSensitiveKeys: string[];
              }): boolean =>
                row === undefined
                  ? false
                  : required.every((field) =>
                      field.sensitive
                        ? row.storedSensitiveKeys.includes(field.key)
                        : row.values[field.key] !== undefined && row.values[field.key] !== '',
                    );
              const explicit =
                entry.instance !== undefined
                  ? instanceRows.find((row) => row.id === entry.instance)
                  : undefined;
              const instanceState =
                instanceRows.length === 0 ? 'none' : instanceRows.length === 1 ? 'single' : 'multi';
              return {
                entryId: entry.id,
                capability: entry.capability,
                model: entry.model,
                displayName: entry.displayName ?? null,
                // 执行型条目（不填 engine）engine 恒 null（执行体来自插件代码，61 §2）。
                engine: entry.engine ?? null,
                source,
                instanceState,
                configured:
                  explicit !== undefined
                    ? configured(explicit)
                    : instanceRows.length === 1
                      ? configured(instanceRows[0])
                      : instanceState === 'multi'
                        ? instanceRows.some((row) => configured(row))
                        : false,
              };
            }),
          });
        }
        return { plugins: groups };
      },
    ),
    /**
     * 整集替换 Bot 的启用条目集（`profile_json.runtime.capability_entries`，≤16）。
     * 与 `plugins.setBotPlugins` 同模式：先整批校验（插件已装且条目存在，未知 ref
     * 整批拒绝并列出违规项），再单字段写入；写后广播 `bot.updated` + `plugins.changed`
     * （ids = 新旧并集，让 Bot 详情与插件详情两侧都刷新）。
     */
    'plugins.setBotCapabilityEntries': method(
      pluginsSetBotCapabilityEntriesInputSchema,
      okOutputSchema,
      async (input) => {
        const domain = services.domain;
        if (domain === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
        const pluginRegistry = registry();
        // 整批预检在任何写入之前：按插件聚合条目声明，未知 ref 一次性列出。
        // `null` = 清单不可读 / 未安装（与「已装但无该条目」区分，违规项文案才准确）。
        const byPlugin = new Map<string, Set<string> | null>();
        for (const ref of input.entries) {
          if (!byPlugin.has(ref.plugin)) {
            const manifest = await pluginRegistry.manifestOf(ref.plugin);
            byPlugin.set(
              ref.plugin,
              manifest === null
                ? null
                : new Set(manifest.contributions.capabilityModels?.map((entry) => entry.id) ?? []),
            );
          }
        }
        const invalid: string[] = [];
        for (const ref of input.entries) {
          const known = byPlugin.get(ref.plugin);
          if (known === undefined || known === null) {
            invalid.push(`${ref.plugin}/${ref.entry}（插件未安装）`);
            continue;
          }
          if (!known.has(ref.entry)) {
            invalid.push(`${ref.plugin}/${ref.entry}（条目不存在）`);
          }
        }
        if (invalid.length > 0) {
          throw new AppError('INVALID_INPUT', `未知的模型条目引用：${invalid.join('；')}`, {
            invalid,
          });
        }
        const bot = await domain.bots.get(input.botId);
        const before = new Set(
          (bot?.profile.runtime.capability_entries ?? []).map((r) => r.plugin),
        );
        await domain.bots.setCapabilityEntries(input.botId, input.entries);
        const updated = await domain.bots.getOrThrow(input.botId);
        services.events.emit('bot.updated', { bot: updated });
        services.events.emit('plugins.changed', {
          ids: [...new Set([...before, ...input.entries.map((ref) => ref.plugin)])],
        });
        return { ok: true as const };
      },
    ),
    /** 条目级连通性测试：凭据取实例（keyOverride 支持未保存先测），探针同 testCapability。 */
    'plugins.testCapabilityEntry': method(
      pluginsTestCapabilityEntryInputSchema,
      okOutputSchema,
      async (input) => {
        const media = services.media;
        if (media === null) throw new AppError('NOT_IMPLEMENTED', '插件模块未就绪');
        await media.testCapabilityEntry(input.pluginId, input.entryId, {
          ...(input.instanceId !== undefined ? { instanceId: input.instanceId } : {}),
          ...(input.keyOverride !== undefined ? { keyOverride: input.keyOverride } : {}),
        });
        return { ok: true as const };
      },
    ),
    // --- D125 P2 插件运行时 -------------------------------------------------
    /** 全部执行型插件：状态机 + 最近错误 + 每次调用历史（环形 50 条，最新在前）。 */
    'plugins.runtime.list': method(voidInput, pluginsRuntimeListOutputSchema, async () => ({
      plugins: await runtime().list(),
    })),
    /** 终止并重新拉起进程（kill switch / 调试）；失败按插件错误码上抛。 */
    'plugins.runtime.restart': method(
      pluginsRuntimeRestartInputSchema,
      okOutputSchema,
      async (input) => {
        await runtime().restart(input.pluginId);
        return { ok: true as const };
      },
    ),
  };
}
