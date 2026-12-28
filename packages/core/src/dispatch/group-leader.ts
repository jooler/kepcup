import {
  groupLeaderActionApprovalPayloadSchema,
  type Bot,
  type GroupLeaderActionApprovalPayload,
} from '@kepcup/shared';
import type { RunIdentity } from '../agent/types.js';
import type { CoreLogger } from '../infra/logger.js';
import type { ApprovalsService } from '../permissions/approvals.js';
import type { BotsService } from '../domain/bots.js';
import { canManageGroupMemberPair } from '../domain/bots.js';
import type { SidebarService } from '../domain/sidebar.js';
import type { ConversationsService } from '../domain/conversations.js';
import type { WorkdirRuntime } from '../workdir/service.js';
import { SSH_OPS_PLUGIN_ID } from '../ssh/fence.js';
import type { GroupLeaderActionInput, GroupLeaderToolFacade } from '../tools/group-leader-tools.js';
import { announceCreatedBot, proposedBotAvatar } from './bot-creation.js';

/**
 * 分组负责人（分组大管家）宿主侧：
 *
 * 所有跨成员写操作都先校验「发起者是该目标同分组的分组负责人（Active / 在左栏
 * 命名分组里担任 leader / 非管家）」→ 提交 `group_leader_action` 审批卡（阻塞等
 * 用户决定，`NEVER_AUTO_DECIDED` 保证永不被无人值守 / bypass 自动批准）→ 批准后
 * 在执行时**再次校验**并确定性执行：
 *
 * - `create_member`：新建 active 成员，并把新单聊归入负责人的左栏分组；
 * - `delete_member`：`lifecycle.deleteBot`（自身 / 管家 / 项目负责人 / 跨组均拒）；
 * - `set_workdir`：成员直聊 `conversations.openDirect` + `workdirs.select`（路径校验与
 *   active run 拒绝沿用 WorkdirRuntime）；
 * - `set_plugins` / `enable_plugin`：`BotsService.setPluginIds` / `addPluginIds`，写后广播
 *   `bot.updated` / `plugins.changed`（移除 ssh-ops 时撤销该成员的 SSH 能力）。
 *
 * **没有**任何设置 / 更换分组负责人的能力（审批载荷与工具面都不含）；负责人变更只能
 * 由用户在右栏开关操作。
 */

/** 成员删除需要的 lifecycle 子集（start.ts 晚绑定传入）。 */
export interface GroupLeaderLifecycle {
  deleteBot(botId: string): Promise<void>;
  projectConversationIdsOf(botId: string): Promise<string[]>;
}

export interface GroupLeaderHostDeps {
  bots: BotsService;
  conversations: ConversationsService;
  workdirs: WorkdirRuntime;
  approvals: ApprovalsService;
  /** 左栏分组（负责人挂在 `sidebar_sections.leader_bot_id`）。 */
  sidebar: Pick<SidebarService, 'botGroup' | 'assign' | 'layout'>;
  logger: CoreLogger;
  publish: (event: string, payload: unknown) => void;
  /** 删除成员走 lifecycle（晚绑定）；缺省 = 删除操作不可用（测试夹具）。 */
  lifecycle?: (() => GroupLeaderLifecycle | undefined) | GroupLeaderLifecycle | undefined;
  /** 移除成员的 ssh-ops 插件时撤销其 SSH 能力（可选）。 */
  revokeSshForBot?: ((botId: string) => Promise<unknown> | void) | undefined;
  /**
   * 本次运行所属成员主体（团队部署下成员直聊 / 新建成员直聊的 owner 主体）：
   * 取 run 的 `principal_id`（单用户 / 无主体返回 null）。
   */
  ownerPrincipalOf?:
    ((identity: RunIdentity) => string | null | Promise<string | null>) | undefined;
  /**
   * 团队多成员部署（宿主配置了主体目录）：owner 主体缺失 / 查询失败时 fail-closed，
   * 不再以 owner=NULL 建直聊（会生成孤儿直聊）；缺省 / 单用户保持 null 行为。
   */
  principalScoped?: boolean | undefined;
}

type Resolved =
  | { ok: true; target: Bot; actor: Bot; sectionId: string; sectionName: string }
  | { ok: false; message: string };

type OwnerPrincipalResult = { ok: true; principal: string | null } | { ok: false; message: string };

function fail(message: string): { ok: false; message: string } {
  return { ok: false, message };
}

export class GroupLeaderHost implements GroupLeaderToolFacade {
  readonly #deps: GroupLeaderHostDeps;

  constructor(deps: GroupLeaderHostDeps) {
    this.#deps = deps;
  }

  #lifecycle(): GroupLeaderLifecycle | undefined {
    const value = this.#deps.lifecycle;
    return typeof value === 'function' ? value() : value;
  }

  /** 发起者（active 分组负责人）与目标成员（同分组 active、非管家、非自己、不在访谈中）。 */
  async #resolve(actorId: string | null, targetBotId: string): Promise<Resolved> {
    if (actorId === null) return fail('当前执行没有 Bot 身份');
    const actor = await this.#deps.bots.get(actorId);
    if (actor === null || actor.status !== 'active') return fail('发起操作的员工不存在或已删除');
    if (actor.setupState === 'interviewing') return fail('发起操作的员工仍在初始化访谈中');
    if (actor.systemRole === 'butler') return fail('管家不能作为分组负责人管理成员');
    const actorGroup = await this.#deps.sidebar.botGroup(actor.id);
    if (actorGroup.sectionName === null) return fail('你还没有分组，不能管理成员');
    if (actorGroup.leaderBotId !== actor.id) return fail('只有分组负责人可以管理本组成员');
    if (targetBotId === actor.id) return fail('不能对自己执行这个操作');
    const target = await this.#deps.bots.get(targetBotId);
    if (target === null || target.status !== 'active')
      return fail(`员工 ${targetBotId} 不存在或已删除`);
    if (target.setupState === 'interviewing') {
      return fail(`员工「${target.name}」仍在初始化访谈中，暂不能管理`);
    }
    if (target.systemRole === 'butler') return fail('不能操作管家');
    const targetGroup = await this.#deps.sidebar.botGroup(target.id);
    if (!canManageGroupMemberPair(actor, target, { actor: actorGroup, target: targetGroup })) {
      return fail(`员工「${target.name}」不在你负责的分组（${actorGroup.sectionName}）里`);
    }
    return {
      ok: true,
      target,
      actor,
      sectionId: actorGroup.sectionId,
      sectionName: actorGroup.sectionName,
    };
  }

  /** 发起者自身的 active 负责人资格（create_member 用）。 */
  async #resolveActor(
    actorId: string | null,
  ): Promise<
    | { ok: true; actor: Bot; sectionId: string; sectionName: string }
    | { ok: false; message: string }
  > {
    if (actorId === null) return fail('当前执行没有 Bot 身份');
    const actor = await this.#deps.bots.get(actorId);
    if (actor === null || actor.status !== 'active') return fail('发起操作的员工不存在或已删除');
    if (actor.setupState === 'interviewing') return fail('发起操作的员工仍在初始化访谈中');
    if (actor.systemRole === 'butler') return fail('管家不能作为分组负责人管理成员');
    const actorGroup = await this.#deps.sidebar.botGroup(actor.id);
    if (actorGroup.sectionName === null) return fail('你还没有分组，不能创建组内成员');
    if (actorGroup.leaderBotId !== actor.id) return fail('只有分组负责人可以管理本组成员');
    return {
      ok: true,
      actor,
      sectionId: actorGroup.sectionId,
      sectionName: actorGroup.sectionName,
    };
  }

  async #buildPayload(
    identity: RunIdentity,
    input: GroupLeaderActionInput,
  ): Promise<
    { ok: true; payload: GroupLeaderActionApprovalPayload } | { ok: false; message: string }
  > {
    const botId = identity.botId;
    switch (input.action) {
      case 'create_member': {
        const actor = await this.#resolveActor(botId);
        if (!actor.ok) return actor;
        const label = actor.sectionName;
        const details = [
          input.bio.length > 0 ? `简介：${input.bio}` : '简介：（未填写）',
          input.expertise.length > 0 ? `擅长：${input.expertise}` : '擅长：（未填写）',
          input.responsibilities.length > 0
            ? `职责：${input.responsibilities}`
            : '职责：（未填写）',
          `自动归入分组：${label}`,
        ];
        return {
          ok: true,
          payload: {
            action: 'create_member',
            actorBotId: actor.actor.id,
            targetBotName: input.name,
            summary: `在本分组（${label}）新建成员「${input.name}」`,
            details,
            newMember: {
              name: input.name,
              bio: input.bio,
              expertise: input.expertise,
              responsibilities: input.responsibilities,
            },
          },
        };
      }
      case 'delete_member': {
        const resolved = await this.#resolve(botId, input.botId);
        if (!resolved.ok) return resolved;
        const { target } = resolved;
        return {
          ok: true,
          payload: {
            action: 'delete_member',
            actorBotId: resolved.actor.id,
            targetBotId: target.id,
            targetBotName: target.name,
            summary: `删除本组成员「${target.name}」（${target.id}）`,
            details: [
              '删除后该成员的消息保留，但工作区、记忆、Wiki、技能与配置会被清理，不可恢复。',
              '不能删除管家与项目组负责人；该成员如果是项目组负责人会被拒绝。',
            ],
          },
        };
      }
      case 'set_workdir': {
        const resolved = await this.#resolve(botId, input.botId);
        if (!resolved.ok) return resolved;
        const { target } = resolved;
        return {
          ok: true,
          payload: {
            action: 'set_workdir',
            actorBotId: resolved.actor.id,
            targetBotId: target.id,
            targetBotName: target.name,
            summary: `把成员「${target.name}」的工作目录设为 ${input.path}`,
            details: [`目录：${input.path}`],
            path: input.path,
          },
        };
      }
      case 'set_plugins': {
        const resolved = await this.#resolve(botId, input.botId);
        if (!resolved.ok) return resolved;
        const { target } = resolved;
        return {
          ok: true,
          payload: {
            action: 'set_plugins',
            actorBotId: resolved.actor.id,
            targetBotId: target.id,
            targetBotName: target.name,
            summary:
              input.pluginIds.length === 0
                ? `清空成员「${target.name}」启用的插件`
                : `把成员「${target.name}」启用的插件设为 ${input.pluginIds.length} 个`,
            details:
              input.pluginIds.length === 0
                ? ['插件：将清空该成员的所有启用插件']
                : input.pluginIds.map((id) => `插件：${id}`),
            pluginIds: input.pluginIds,
          },
        };
      }
      case 'enable_plugin': {
        const resolved = await this.#resolve(botId, input.botId);
        if (!resolved.ok) return resolved;
        const { target } = resolved;
        return {
          ok: true,
          payload: {
            action: 'enable_plugin',
            actorBotId: resolved.actor.id,
            targetBotId: target.id,
            targetBotName: target.name,
            summary: `为成员「${target.name}」启用插件 ${input.pluginId}`,
            details: [`插件：${input.pluginId}`],
            pluginIds: [input.pluginId],
          },
        };
      }
    }
  }

  async request(
    identity: RunIdentity,
    input: GroupLeaderActionInput,
    options?: { signal?: AbortSignal },
  ): Promise<{ ok: boolean; message: string }> {
    const built = await this.#buildPayload(identity, input);
    if (!built.ok) return { ok: false, message: built.message };
    const parsed = groupLeaderActionApprovalPayloadSchema.safeParse(built.payload);
    if (!parsed.success) {
      return { ok: false, message: '操作参数不合法，未发送确认' };
    }
    const payload = parsed.data;
    // create_member / set_workdir 需要 owner 主体（开成员直聊）。在出确认卡之前解析：
    // 多主体部署下解析不到就 fail-closed，不出卡也不执行（单用户保持 null 行为）。
    const owner = this.#needsOwner(payload.action)
      ? await this.#ownerPrincipalOf(identity)
      : ({ ok: true, principal: null } as const);
    if (!owner.ok) return { ok: false, message: owner.message };
    let outcome;
    try {
      outcome = await this.#deps.approvals.request(
        identity,
        'group_leader_action',
        payload as unknown as Record<string, unknown>,
        options?.signal !== undefined ? { signal: options.signal } : {},
      );
    } catch (error) {
      return {
        ok: false,
        message: `提交确认失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (outcome.decision !== 'approved') {
      return outcome.decision === 'denied'
        ? { ok: false, message: '用户拒绝了这个操作，未做任何修改。' }
        : { ok: false, message: '操作已取消（未获得确认），未做任何修改。' };
    }
    return await this.#execute(payload, owner.principal);
  }

  #needsOwner(action: GroupLeaderActionApprovalPayload['action']): boolean {
    return action === 'create_member' || action === 'set_workdir';
  }

  /**
   * 本次 run 的主体（团队部署下成员直聊的 owner）：
   * - 有主体（非空字符串）→ 透传；
   * - 缺失 / 解析异常：单用户（未配置 principalScoped）降级为 null（旧行为）；
   *   多主体部署 fail-closed（不以 owner=NULL 建孤儿直聊）。
   */
  async #ownerPrincipalOf(identity: RunIdentity): Promise<OwnerPrincipalResult> {
    const scoped = this.#deps.principalScoped === true;
    const missing = (): OwnerPrincipalResult =>
      scoped
        ? { ok: false, message: '无法确认本次操作所属的成员主体，未执行。' }
        : { ok: true, principal: null };
    const resolver = this.#deps.ownerPrincipalOf;
    if (resolver === undefined) return missing();
    try {
      const value = await resolver(identity);
      return typeof value === 'string' && value.length > 0
        ? { ok: true, principal: value }
        : missing();
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'group leader owner principal lookup failed',
      );
      return missing();
    }
  }

  async #execute(
    payload: GroupLeaderActionApprovalPayload,
    ownerPrincipalId: string | null = null,
  ): Promise<{ ok: boolean; message: string }> {
    const { actorBotId } = payload;
    try {
      switch (payload.action) {
        case 'create_member':
          return await this.#createMember(actorBotId, payload, ownerPrincipalId);
        case 'delete_member':
        case 'set_workdir':
        case 'set_plugins':
        case 'enable_plugin': {
          const targetId = payload.targetBotId;
          if (targetId === undefined) return fail('缺少目标成员');
          const resolved = await this.#resolve(actorBotId, targetId);
          if (!resolved.ok) return resolved;
          if (payload.action === 'delete_member') return await this.#deleteMember(resolved.target);
          if (payload.action === 'set_workdir') {
            return await this.#setWorkdir(resolved.target, payload.path ?? '', ownerPrincipalId);
          }
          if (payload.action === 'set_plugins') {
            return await this.#setPlugins(resolved.target, payload.pluginIds ?? []);
          }
          return await this.#enablePlugin(resolved.target, payload.pluginIds?.[0] ?? '');
        }
      }
    } catch (error) {
      this.#deps.logger.warn(
        {
          actorBotId,
          action: payload.action,
          error: error instanceof Error ? error.message : String(error),
        },
        'group leader action failed',
      );
      return {
        ok: false,
        message: `操作未完成：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async #createMember(
    actorBotId: string,
    payload: GroupLeaderActionApprovalPayload,
    ownerPrincipalId: string | null = null,
  ): Promise<{ ok: boolean; message: string }> {
    const actor = await this.#resolveActor(actorBotId);
    if (!actor.ok) return actor;
    const member = payload.newMember;
    if (member === undefined || member.name.trim().length === 0) return fail('缺少新成员名字');
    const active = await this.#deps.bots.listActive();
    const bot = await this.#deps.bots.create({
      identity: {
        name: member.name.trim(),
        bio: member.bio,
        avatar: proposedBotAvatar(active.length),
      },
      role: { expertise: member.expertise, responsibilities: member.responsibilities },
    });
    const opened = await this.#deps.conversations.openDirect(
      bot.id,
      ownerPrincipalId !== null ? { ownerPrincipalId } : undefined,
    );
    // 新成员的单聊归入负责人的左栏分组（不改 bot.kind 领域分类）。
    await this.#deps.sidebar.assign(opened.conversation.id, actor.sectionId);
    announceCreatedBot(
      { publish: this.#deps.publish },
      { bot, conversation: opened.conversation, opened: opened.created },
    );
    this.#deps.publish('sidebar.changed', { layout: await this.#deps.sidebar.layout() });
    return {
      ok: true,
      message: `已创建成员「${bot.name}」（${bot.id}），归入分组「${actor.sectionName}」。`,
    };
  }

  async #deleteMember(target: Bot): Promise<{ ok: boolean; message: string }> {
    const lifecycle = this.#lifecycle();
    if (lifecycle === undefined) return fail('成员删除服务未就绪，未删除');
    const projectIds = await lifecycle.projectConversationIdsOf(target.id);
    await lifecycle.deleteBot(target.id);
    this.#deps.publish('bot.deleted', { id: target.id });
    for (const conversation of await this.#deps.conversations.listDirectByBot(target.id)) {
      this.#deps.publish('conversation.updated', { conversation });
    }
    for (const conversationId of projectIds) {
      const conversation = await this.#deps.conversations.get(conversationId);
      if (conversation)
        this.#deps.publish('conversation.updated', {
          conversation: { ...conversation, bot: conversation.bot ?? undefined },
        });
    }
    return { ok: true, message: `已删除成员「${target.name}」（${target.id}）。` };
  }

  async #setWorkdir(
    target: Bot,
    path: string,
    ownerPrincipalId: string | null = null,
  ): Promise<{ ok: boolean; message: string }> {
    if (path.trim().length === 0) return fail('工作目录路径不能为空');
    const { conversation, created } = await this.#deps.conversations.openDirect(
      target.id,
      ownerPrincipalId !== null ? { ownerPrincipalId } : undefined,
    );
    if (created) {
      this.#deps.publish('conversation.updated', {
        conversation: { ...conversation, bot: target },
      });
    }
    const workdir = await this.#deps.workdirs.select(conversation.id, path);
    return {
      ok: true,
      message: `已把成员「${target.name}」的私聊工作目录设为 ${workdir.name}（${workdir.path}）。`,
    };
  }

  async #setPlugins(target: Bot, pluginIds: string[]): Promise<{ ok: boolean; message: string }> {
    const before = new Set(target.profile.runtime.plugin_ids ?? []);
    const bot = await this.#deps.bots.setPluginIds(target.id, pluginIds);
    await this.#afterPluginsChanged(bot, before);
    const count = bot.profile.runtime.plugin_ids?.length ?? 0;
    return {
      ok: true,
      message:
        count === 0
          ? `已清空成员「${bot.name}」的启用插件。`
          : `已把成员「${bot.name}」的启用插件设为 ${count} 个。`,
    };
  }

  async #enablePlugin(target: Bot, pluginId: string): Promise<{ ok: boolean; message: string }> {
    if (pluginId.length === 0) return fail('缺少插件 id');
    const before = new Set(target.profile.runtime.plugin_ids ?? []);
    const { bot, added } = await this.#deps.bots.addPluginIds(target.id, [pluginId]);
    if (added) await this.#afterPluginsChanged(bot, before);
    return {
      ok: true,
      message: added
        ? `已为成员「${bot.name}」启用插件 ${pluginId}。`
        : `成员「${bot.name}」已启用插件 ${pluginId}，无需重复启用。`,
    };
  }

  async #afterPluginsChanged(bot: Bot, before: ReadonlySet<string>): Promise<void> {
    const after = bot.profile.runtime.plugin_ids ?? [];
    this.#deps.publish('bot.updated', { bot });
    this.#deps.publish('plugins.changed', {
      ids: [...new Set([...before, ...after])],
    });
    if (before.has(SSH_OPS_PLUGIN_ID) && !after.includes(SSH_OPS_PLUGIN_ID)) {
      try {
        await this.#deps.revokeSshForBot?.(bot.id);
      } catch (error) {
        this.#deps.logger.warn(
          { botId: bot.id, error: error instanceof Error ? error.message : String(error) },
          'ssh capability revoke after group leader plugin change failed',
        );
      }
    }
  }
}
