import { readdirSync } from 'node:fs';
import { rmSync } from '../infra/fs-rm.js';
import path from 'node:path';
import { AppError } from '@kepcup/shared';
import type { AppPaths } from '../infra/paths.js';
import { projectRoot, workspacePathFor } from '../infra/paths.js';
import {
  collectRequestPayloadPathsForRuns,
  RunRequestPayloadStore,
} from '../infra/run-payload-store.js';
import type { CoreLogger } from '../infra/logger.js';
import type { ConversationsService } from './conversations.js';
import type { MessagesService } from './messages.js';
import type { AttachmentsService } from './attachments.js';
import type { JobsService } from './jobs.js';
import type { BotsService } from './bots.js';
import type { BotHomeService } from './bot-home.js';
import type { ProjectsService } from './projects.js';
import type { GrantsService } from '../permissions/grants.js';
import type { Database } from '../data/types.js';

export interface LifecycleDeps {
  paths: AppPaths;
  logger: CoreLogger;
  mainDb: Database;
  runsDb: Database;
  bots: BotsService;
  conversations: ConversationsService;
  /** Project membership lookups for the lead guard (D92 T1a). */
  projects: ProjectsService;
  /**
   * D154: occupancy scan for the deletion preview. Optional so minimal test
   * harnesses keep working; absent / failing info degrades to 0 / 0 / true
   * (the preview must never block deleting a bot).
   */
  botHome?: Pick<BotHomeService, 'info'>;

  messages: MessagesService;
  attachments: AttachmentsService;
  jobs: JobsService;
  grants: GrantsService;
  /** Aborts active runs of a conversation / bot before rows are removed. */
  abortRunsForConversation(conversationId: string): Promise<void>;
  abortRunsForBot(botId: string): Promise<void>;
  /** Cancels one bot's runs in one conversation (P05 member removal). */
  abortRunsForBotInConversation(botId: string, conversationId: string): void | Promise<void>;
  /** Notifies the project turn coordinator that a member left (P05). */
  onProjectMemberRemoved(botId: string, conversationId: string): void | Promise<void>;
  /**
   * D71 cross-bot delegations: active ones touching the deleted conversation /
   * bot end as `cancelled` (rows kept; B's run aborted). Runs BEFORE the run
   * aborts so the settle hook stays silent. No-op when absent.
   */
  delegations?:
    | {
        onConversationDeleted(conversationId: string): void | Promise<void>;
        prepareBotDeletion(botId: string): void | Promise<void>;
      }
    | undefined;
  /**
   * D73 P1 app-tool grants (`app_tool_grants`): a deleted bot loses all of them, a bot
   * removed from a project loses the ones scoped to that conversation. Conversation
   * deletion cascades through the foreign key. No-op when absent.
   */
  appGrants?:
    | {
        revokeForBot(botId: string): Promise<number>;
        revokeForBotInConversation(botId: string, conversationId: string): Promise<number>;
      }
    | undefined;
  /**
   * git 远程操作的持续授权（`git_remote_grants`）：与 app-tool grants 同级联——删除 Bot
   * 撤销全部，移出项目组撤销该对话范围（Bot 级保留）。No-op when absent.
   */
  gitRemoteGrants?:
    | {
        revokeForBot(botId: string): Promise<number>;
        revokeForBotInConversation(botId: string, conversationId: string): Promise<number>;
      }
    | undefined;
  /**
   * D73 P2 taint rows (`app_taint`, no foreign keys): a deleted conversation loses all of its
   * rows, a deleted bot the rows of its own direct conversations (its project rows keep the
   * project's taint until they expire). No-op when absent.
   */
  taint?:
    | {
        deleteForConversation(conversationId: string): Promise<number>;
        deleteForBotInConversations(
          botId: string,
          conversationIds: readonly string[],
        ): Promise<number>;
      }
    | undefined;
  /** P07 memory cascades (承诺 void / 连接关闭), no-op when memory absent. */
  memory?:
    | {
        onConversationDeleted(conversationId: string, memberBotIds: string[]): void | Promise<void>;
        onProjectMemberRemoved(botId: string, conversationId: string): void | Promise<void>;
        prepareBotDeletion(botId: string): void | Promise<void>;
        /** Deletion-dialog count; 0 without opening a missing database. */
        memoryItemCount(botId: string): Promise<number>;
      }
    | undefined;
  /** P08 skills cascades (bot_skills rows + library GC), no-op when absent. */
  skills?:
    | {
        prepareBotDeletion(botId: string): void | Promise<void>;
        /** Deletion-dialog count. */
        skillCount(botId: string): Promise<number>;
      }
    | undefined;
  /**
   * Bot OKR（docs/design/75-bot-okr.md）：删除 Bot 时清掉它的 OKR 行并取消它的空闲提醒计时。
   * No-op when absent.
   */
  okr?:
    | {
        prepareBotDeletion(botId: string): void | Promise<void>;
      }
    | undefined;
  /** P09 wiki cascades (mutex drop + deletion-dialog count), no-op when absent. */
  wiki?:
    | {
        prepareBotDeletion(botId: string): void | Promise<void>;
        /** D92 T1b WP9: drains the project wiki's maintenance mutex. */
        prepareProjectDeletion(projectId: string): Promise<void>;
        wikiPageCount(botId: string): Promise<number>;
      }
    | undefined;
  /**
   * D92 T1b WP9 project wiki index connections: a deleted project's wiki.db is
   * closed BEFORE its directory (and the file with it) is removed.
   */
  wikiIndex?:
    | {
        closeProject(projectId: string): Promise<void>;
      }
    | undefined;
  /** P10 schedule cascades (删除/取消任务), no-op when absent. */
  schedules?:
    | {
        deleteForConversation(conversationId: string): Promise<number>;
        prepareBotDeletion(botId: string): Promise<number>;
        cancelForBotInConversation(botId: string, conversationId: string): Promise<number>;
      }
    | undefined;
  /**
   * D90 workbench todos (no-op when absent): a deleted conversation / bot or a bot removed from
   * a project sends the todos that depended on it back to draft with a reason.
   */
  workbench?:
    | {
        /** Before the conversation row goes (the project FK is `ON DELETE SET NULL`). */
        onConversationDeleting(conversationId: string): void | Promise<void>;
        /** After the bot / membership change took effect. */
        onExecutorChanged(): void | Promise<void>;
      }
    | undefined;
  /**
   * Project board (D103). Before the project conversation row goes: purge board
   * todos (they are not removed by a foreign key). Columns and side rows then
   * cascade with the conversation.
   */
  board?:
    | {
        onProjectDeleting(projectId: string): void | Promise<void>;
        onMemberRemoved?(projectId: string, botId: string): Promise<void>;
        onBotDeleting?(botId: string): Promise<void>;
      }
    | undefined;
  /** D146 trigger cascades (删除 / 取消触发器), no-op when absent. */
  triggers?:
    | {
        deleteForConversation(conversationId: string): Promise<number>;
        prepareBotDeletion(botId: string): Promise<number>;
        cancelForBotInConversation(botId: string, conversationId: string): Promise<number>;
      }
    | undefined;
  /** W7 watch cascades (删除监看), no-op when absent. */
  watches?:
    | {
        deleteForConversation(conversationId: string): Promise<number>;
        prepareBotDeletion(botId: string): Promise<number>;
        removeForBotInConversation(botId: string, conversationId: string): Promise<number>;
      }
    | undefined;
  /** D84：删除 Bot 时去掉它的邮箱绑定，账号保留。 */
  mail?:
    | {
        prepareBotDeletion(botId: string): Promise<number>;
      }
    | undefined;
  /** D107（54 号文档）：删除 Bot 时去掉它的 IM 绑定，账号保留。 */
  im?:
    | {
        prepareBotDeletion(botId: string): Promise<number>;
      }
    | undefined;
  /**
   * D152 SSH 运维：删除 Bot 时去掉它的主机绑定、撤销 grants、断会话、取消待决
   * ssh 审批并发 `bot_deleted` 撤销事件（主机保留）。No-op when SSH is absent.
   */
  ssh?:
    | {
        prepareBotDeletion(botId: string): Promise<void>;
        /**
         * D152 审查修正：Bot 被移出项目会话时，撤销该 (Bot, 会话) 的 SSH 会话级
         * 授权、取消待决 ssh 卡并发撤销事件（与 projects.plugins.set 移除叠加一致）。
         */
        removeProjectMember?(botId: string, conversationId: string): Promise<void>;
      }
    | undefined;
  /**
   * D81 bot-widget cascades: conversation deletion cascades through the foreign
   * key (`widgets.conversation_id`); a deleted bot's rows go here — the bots
   * row becomes a tombstone, so `bot_id`'s FK never fires. No-op when absent.
   */
  widgets?:
    | {
        prepareBotDeletion(botId: string): Promise<number>;
      }
    | undefined;
  /**
   * D72 P5 external-agent sessions (agent_sessions rows + best-effort
   * `session/delete` on the agent side). The agents' own on-disk history is
   * not KepCup's to manage. No-op when absent.
   */
  agentSessions?:
    | {
        onConversationDeleted(conversationId: string): void | Promise<void>;
        prepareBotDeletion(botId: string): void | Promise<void>;
        onProjectMemberRemoved(botId: string, conversationId: string): void | Promise<void>;
      }
    | undefined;
  /**
   * P11 browser cascades (close pages / clear the bot's session partition).
   * Runs after the runs of the deleted scope are aborted, so in-flight page
   * operations observe the close and fail cleanly (BR-P11 race protection:
   * permanent closes also tombstone the pair/bot against late ensurePage).
   */
  browser?:
    | {
        closeForConversation(conversationId: string, memberBotIds: string[]): Promise<void>;
        closeForBotInConversation(botId: string, conversationId: string): Promise<void>;
        prepareBotDeletion(botId: string): Promise<void>;
      }
    | undefined;
}

/**
 * Deletion cascades for P01/P02 (docs/dev/03-data-model.md "删除级联"). Later
 * phases extend these methods as their tables appear.
 */
export class LifecycleService {
  constructor(private readonly deps: LifecycleDeps) {}

  /**
   * Runs one optional cascade; a failure is logged, never aborts the deletion.
   * An async cascade is awaited, so a rejection lands here instead of escaping
   * as an unhandled rejection, and the steps after it do not overtake it.
   */
  async #cascade(
    message: string,
    context: Record<string, string>,
    run: () => void | Promise<unknown>,
  ): Promise<void> {
    try {
      await run();
    } catch (error) {
      this.deps.logger.warn(
        { ...context, error: error instanceof Error ? error.message : String(error) },
        message,
      );
    }
  }

  /** Physically deletes a conversation and everything scoped to it. */
  async deleteConversation(conversationId: string): Promise<void> {
    const { mainDb, runsDb, paths } = this.deps;
    const payloadStore = new RunRequestPayloadStore(paths);
    const conv = await this.deps.conversations.getOrThrow(conversationId);

    // D71: delegations sent from / delivered into this conversation end first
    // (before the aborts below, so their settle hook does not post cards).
    try {
      await this.deps.delegations?.onConversationDeleted(conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { conversationId, error: error instanceof Error ? error.message : String(error) },
        'delegation conversation cascade failed',
      );
    }

    await this.deps.abortRunsForConversation(conversationId);
    await this.#cascade('agent session conversation cascade failed', { conversationId }, () =>
      this.deps.agentSessions?.onConversationDeleted(conversationId),
    );
    await this.#cascade('taint conversation cascade failed', { conversationId }, async () =>
      this.deps.taint?.deleteForConversation(conversationId),
    );

    // P07: commitments made in this conversation are void for every member
    // (docs/dev/03-data-model.md 删除级联) — while the member rows still exist.
    const memberBotIds = await this.deps.conversations.memberBotIds(conversationId);
    try {
      await this.deps.memory?.onConversationDeleted(conversationId, memberBotIds);
    } catch (error) {
      this.deps.logger.warn(
        { conversationId, error: error instanceof Error ? error.message : String(error) },
        'memory conversation cascade failed',
      );
    }

    // P11: the members' browser pages for this conversation are closed
    // (permanent — a late in-flight ensurePage cannot resurrect them).
    try {
      await this.deps.browser?.closeForConversation(conversationId, memberBotIds);
    } catch (error) {
      this.deps.logger.warn(
        { conversationId, error: error instanceof Error ? error.message : String(error) },
        'browser conversation cascade failed',
      );
    }

    // D90: todos assigned to this project (or scheduled in it) fall back to draft before the FK
    // nulls their assignee column and the schedules disappear.
    await this.#cascade('workbench conversation cascade failed', { conversationId }, () =>
      this.deps.workbench?.onConversationDeleting(conversationId),
    );
    // D103: board todos have no FK to the project. Purge them before the row
    // delete; board_columns / board_cards then cascade with the conversation.
    if (conv.type === 'project') {
      // Card conversations go first (runs.db / FTS / attachments). The project
      // row is deleted below, after this await.
      try {
        await this.deps.board?.onProjectDeleting(conversationId);
      } catch (error) {
        this.deps.logger.warn(
          { conversationId, error: error instanceof Error ? error.message : String(error) },
          'board project cascade failed',
        );
      }
    }
    // P10: the conversation's schedules are deleted (03-data-model 删除级联;
    // the FK also cascades on the conversations row delete below).
    try {
      await this.deps.schedules?.deleteForConversation(conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { conversationId, error: error instanceof Error ? error.message : String(error) },
        'schedule conversation cascade failed',
      );
    }
    // W7: the conversation's watches are deleted (FK cascades too; this also
    // tells the interface and re-arms the worker).
    try {
      await this.deps.watches?.deleteForConversation(conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { conversationId, error: error instanceof Error ? error.message : String(error) },
        'watch conversation cascade failed',
      );
    }

    // D92 T1b WP9: a project wiki's in-flight maintenance keeps owning the
    // wiki until it settles — drain the mutex before the rows / directory go
    // (queued wiki jobs are cancelled right below).
    if (conv.type === 'project') {
      try {
        await this.deps.wiki?.prepareProjectDeletion(conversationId);
      } catch (error) {
        this.deps.logger.warn(
          { conversationId, error: error instanceof Error ? error.message : String(error) },
          'wiki project cleanup failed',
        );
      }
    }

    // Jobs are cancelled BEFORE the run rows: a reflection job claimed in
    // between would otherwise re-create a run row after the delete (P07).
    await this.deps.jobs.cancelByConversation(conversationId);

    // Runs live in runs.db (cross-database references are id-only).
    const requestPayloadPaths = await collectRequestPayloadPathsForRuns(
      runsDb,
      'r.conversation_id = ?',
      conversationId,
    );
    await runsDb.prepare('delete from runs where conversation_id = ?').run(conversationId);
    for (const localPath of requestPayloadPaths) payloadStore.remove(localPath);

    // FTS is not FK-linked; clear it explicitly, the rest cascades. The
    // search index owns the statement (SQLite FTS5, PostgreSQL `messages_search`;
    // a dialect without an index skips it).
    await this.deps.messages.clearConversationSearchIndex(conversationId, mainDb);
    // Approvals have no FK; clean them by hand. Pending ones were already
    // cancelled by abortRunsForConversation. Grants cascade via FK.
    await mainDb.prepare('delete from approvals where conversation_id = ?').run(conversationId);
    // Run-change records (P04) have no FK on conversation_id; the workdir's
    // files and shadow repository are untouched (docs/dev/03-data-model.md).
    await mainDb.prepare('delete from run_changes where conversation_id = ?').run(conversationId);
    // 分组负责人挂在 Bot 与用户的单聊所在左栏分组：删掉这条单聊 → 清该 Bot 的负责人标记。
    if (
      conv.type === 'direct' &&
      conv.directBotId !== null &&
      !conv.readOnly &&
      conv.ownerPrincipalId === undefined
    ) {
      await mainDb
        .prepare('update sidebar_sections set leader_bot_id = null where leader_bot_id = ?')
        .run(conv.directBotId);
    }
    // Episodes and the rest of the conversation-scoped rows cascade via FK
    // (D92 T1a WP2: episodes.conversation_id ON DELETE CASCADE).
    await mainDb.prepare('delete from conversations where id = ?').run(conversationId);
    this.deps.attachments.deleteConversationFiles(conversationId);
    this.#deleteConversationWorkspaces(conversationId);

    // D92 T1b WP9: the project wiki (git), wiki-store and wiki.db die together
    // with the project; the pooled connection closes BEFORE the file is removed.
    if (conv.type === 'project') {
      await this.#cascade('project wiki index close failed', { conversationId }, async () =>
        this.deps.wikiIndex?.closeProject(conversationId),
      );
      rmSync(projectRoot(this.deps.paths, conversationId), { recursive: true, force: true });
    }

    this.deps.logger.info({ conversationId, type: conv.type }, 'conversation deleted');
  }

  /** Every bot's workspace for this conversation (docs/dev/03-data-model.md, P02). */
  #deleteConversationWorkspaces(conversationId: string): void {
    const workspacesRoot = path.join(this.deps.paths.home, 'bots');
    try {
      const botDirs = readdirSync(workspacesRoot, { withFileTypes: true }).filter((e) =>
        e.isDirectory(),
      );
      for (const botDir of botDirs) {
        rmSync(path.join(workspacesRoot, botDir.name, 'workspaces', conversationId), {
          recursive: true,
          force: true,
        });
      }
    } catch {
      // No bots directory (nothing created yet).
    }
  }

  /**
   * Deletes a bot: cancels its runs, turns its row into an id-only
   * placeholder, makes direct conversations read-only (queue cleared) and
   * removes the bot data directory. Message history is kept.
   */
  async deleteBot(botId: string): Promise<void> {
    const { runsDb, paths } = this.deps;
    const payloadStore = new RunRequestPayloadStore(paths);
    const bot = await this.deps.bots.getOrThrow(botId);
    // D70：管家不可删除——在任何级联（含中止 run）之前拒绝。
    if (bot.systemRole === 'butler') {
      throw new AppError('BOT_UNDELETABLE', '管家不能删除');
    }
    // D92 T1a：项目组负责人不可删除——先更换负责人（同管家守卫，任何级联之前）。
    const ledProjects = await this.deps.projects.ledProjectsOf(botId);
    if (ledProjects.length > 0) {
      throw new AppError('PROJECT_LEAD_REQUIRED', this.#leadBlockMessage(ledProjects), {
        projects: ledProjects,
      });
    }

    // D71: delegations this bot sent or received end before its runs abort.
    try {
      await this.deps.delegations?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'delegation bot cascade failed',
      );
    }

    await this.deps.abortRunsForBot(botId);
    await this.#cascade('agent session bot cascade failed', { botId }, () =>
      this.deps.agentSessions?.prepareBotDeletion(botId),
    );

    // Project memberships go first so the turn coordinator skips the bot in
    // every project it was in (docs/dev/03-data-model.md 删除 Bot, P05 row).
    const projectIds = await this.projectConversationIdsOf(botId);
    for (const conversationId of projectIds)
      await this.deps.onProjectMemberRemoved(botId, conversationId);
    await this.deps.mainDb.prepare('delete from conversation_members where bot_id = ?').run(botId);
    await this.#cascade('app tool grant bot cascade failed', { botId }, async () =>
      this.deps.appGrants?.revokeForBot(botId),
    );
    await this.#cascade('git remote grant bot cascade failed', { botId }, async () =>
      this.deps.gitRemoteGrants?.revokeForBot(botId),
    );
    await this.#cascade('taint bot cascade failed', { botId }, async () =>
      this.deps.taint?.deleteForBotInConversations(
        botId,
        (await this.deps.conversations.listDirectByBot(botId)).map((conv) => conv.id),
      ),
    );

    for (const conv of await this.deps.conversations.listDirectByBot(botId)) {
      await this.deps.conversations.setReadOnly(conv.id, true);
    }
    // Board cards this bot executes: clear the assignee. Not the direct-chat loop.
    await this.#cascade('board bot cascade failed', { botId }, async () =>
      this.deps.board?.onBotDeleting?.(botId),
    );

    // P09: drain + drop the wiki maintenance mutex chain BEFORE the run rows
    // die — an in-flight maintenance loop still appends steps to its run and
    // writes the wiki, so it must settle first (BR-P09-010): run_steps has a
    // FOREIGN KEY on runs(id) and a step insert after the row was deleted
    // would throw inside the engine loop. After the drain the loop is fully
    // settled; queued maintenance observes the deletion through its own
    // re-checks (BR-P08-007), so it can never resurrect bots/{id}/wiki, and
    // the directory dies with bots/{id}/ below (03-data-model.md 删除 Bot:
    // bots/{id}/ 整个目录，含 wiki)。
    try {
      await this.deps.wiki?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'wiki bot cleanup failed',
      );
    }
    const requestPayloadPaths = await collectRequestPayloadPathsForRuns(
      runsDb,
      'r.bot_id = ?',
      botId,
    );
    await runsDb.prepare('delete from runs where bot_id = ?').run(botId);
    for (const localPath of requestPayloadPaths) payloadStore.remove(localPath);
    // The bot's background jobs go before the data they would write: a
    // skill_authoring job claimed after this point would otherwise re-create
    // bots/{id}/ directories and bot_skills rows (BR-P08-007; the running one
    // is handled by the pre-promote double-check in the authoring loop).
    await this.deps.jobs.cancelByBot(botId);
    // P10: the bot's schedules are deleted alongside its jobs
    // (03-data-model.md 删除 Bot: "schedules、jobs | 删除 / 取消").
    try {
      await this.deps.schedules?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'schedule bot cleanup failed',
      );
    }
    // W7: the bot's watches are deleted (its watch_alert jobs were cancelled above).
    try {
      await this.deps.watches?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'watch bot cleanup failed',
      );
    }
    try {
      await this.deps.mail?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'mail bot cleanup failed',
      );
    }
    try {
      await this.deps.im?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'im bot cleanup failed',
      );
    }
    // D152: the bot loses every SSH capability (bindings, grants, sessions, pending
    // ssh cards, in-flight tasks); the hosts themselves stay.
    try {
      await this.deps.ssh?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'ssh bot cleanup failed',
      );
    }
    // D81: the bot's widgets (versions / docs cascade with the widgets rows;
    // the bots row turns into a tombstone below, so the FK alone never fires).
    try {
      await this.deps.widgets?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'widget bot cleanup failed',
      );
    }
    // P11: every page of the bot closes, the session partition storage and
    // its directory on disk are removed, and the bot is tombstoned so an
    // aborted run's late ensurePage fails instead of resurrecting the session.
    try {
      await this.deps.browser?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'browser bot cleanup failed',
      );
    }
    // Approval rows lose their bot context (placeholder bots keep no profile);
    // grants are deleted outright (docs/dev/03-data-model.md 删除级联, P03).
    await this.deps.mainDb
      .prepare('update approvals set bot_id = null where bot_id = ?')
      .run(botId);
    await this.deps.grants.deleteForBot(botId);
    // P08: bot_skills rows go first; library versions only this bot referenced
    // are collected here (03-data-model.md 删除 Bot, P08 row). The authored
    // skills directory dies with bots/{id}/ below.
    try {
      await this.deps.skills?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'skills bot cleanup failed',
      );
    }
    // Bot OKR rows / reminder timers follow the bot (avoid recover warning about a deleted bot).
    try {
      await this.deps.okr?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'okr bot cleanup failed',
      );
    }
    await this.deps.bots.markDeleted(botId);
    // P07: close the pooled memory.db connection before the directory (which
    // contains memory.db) is removed. profile_items are kept (shared layer).
    try {
      await this.deps.memory?.prepareBotDeletion(botId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, error: error instanceof Error ? error.message : String(error) },
        'memory bot cleanup failed',
      );
    }
    rmSync(path.join(paths.home, 'bots', botId), { recursive: true, force: true });

    // D90: todos this bot executed (or led) fall back to draft.
    await this.#cascade('workbench bot cascade failed', { botId }, () =>
      this.deps.workbench?.onExecutorChanged(),
    );
    this.deps.logger.info({ botId }, 'bot deleted');
  }

  /**
   * Removes one bot from one project and runs the per-conversation cascade
   * (docs/dev/03-data-model.md "从项目组中移除 Bot", P05): cancel its runs in this
   * conversation, delete the member row, revoke this pair's grants, delete
   * this pair's workspace. History messages stay (sender keeps its name).
   */
  async removeProjectMember(conversationId: string, botId: string): Promise<void> {
    await this.deps.bots.getOrThrow(botId);
    await this.deps.conversations.getOrThrow(conversationId);

    await this.deps.onProjectMemberRemoved(botId, conversationId);
    await this.#cascade(
      'agent session project-removal cascade failed',
      { botId, conversationId },
      () => this.deps.agentSessions?.onProjectMemberRemoved(botId, conversationId),
    );

    // P07: the bot's commitments made in this project are voided.
    try {
      await this.deps.memory?.onProjectMemberRemoved(botId, conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'memory project-removal cascade failed',
      );
    }

    // P10: the bot's schedules in this project are cancelled
    // (03-data-model.md 从项目组中移除 Bot).
    try {
      await this.deps.schedules?.cancelForBotInConversation(botId, conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'schedule project-removal cascade failed',
      );
    }
    // D146: the bot's triggers in this project are cancelled.
    try {
      await this.deps.triggers?.cancelForBotInConversation(botId, conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'trigger project-removal cascade failed',
      );
    }
    // W7: the bot's watches in this project are deleted.
    try {
      await this.deps.watches?.removeForBotInConversation(botId, conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'watch project-removal cascade failed',
      );
    }

    // P11: the bot's page for this project is closed (permanent — the pair's
    // workspace dies here too).
    try {
      await this.deps.browser?.closeForBotInConversation(botId, conversationId);
    } catch (error) {
      this.deps.logger.warn(
        { botId, conversationId, error: error instanceof Error ? error.message : String(error) },
        'browser project-removal cascade failed',
      );
    }

    // D92 T1b WP9: the removed member's queued project wiki ingests die with
    // the membership; already-ingested sources stay (executor-pays already
    // spent). Its jobs in OTHER conversations are untouched.
    await this.deps.jobs.cancelPendingByBotInConversation(botId, conversationId, 'wiki_ingest');

    await this.deps.mainDb
      .prepare('delete from conversation_members where conversation_id = ? and bot_id = ?')
      .run(conversationId, botId);
    await this.deps.grants.revokeForBotInConversation(botId, conversationId);
    await this.#cascade(
      'app tool grant project-removal cascade failed',
      { botId, conversationId },
      async () => this.deps.appGrants?.revokeForBotInConversation(botId, conversationId),
    );
    await this.#cascade(
      'git remote grant project-removal cascade failed',
      { botId, conversationId },
      async () => this.deps.gitRemoteGrants?.revokeForBotInConversation(botId, conversationId),
    );
    // D152：SSH 会话级 grant / 待决卡 / 在途任务同样随成员移除撤销（在 approvals 的
    // bot_id 置空之前调用，才能按 (bot, conversation) 匹配到待决 ssh 卡）。
    await this.#cascade('ssh project-removal cascade failed', { botId, conversationId }, async () =>
      this.deps.ssh?.removeProjectMember?.(botId, conversationId),
    );
    await this.deps.mainDb
      .prepare('update approvals set bot_id = null where bot_id = ? and conversation_id = ?')
      .run(botId, conversationId);
    rmSync(workspacePathFor(this.deps.paths, botId, conversationId), {
      recursive: true,
      force: true,
    });

    await this.#cascade(
      'board project-removal cascade failed',
      { botId, conversationId },
      async () => this.deps.board?.onMemberRemoved?.(conversationId, botId),
    );
    await this.#cascade('workbench project-removal cascade failed', { botId, conversationId }, () =>
      this.deps.workbench?.onExecutorChanged(),
    );
    this.deps.logger.info({ conversationId, botId }, 'project member removed');
  }

  /**
   * Project conversation ids the bot currently belongs to. Public because the
   * RPC layer must capture them BEFORE deleteBot drops the member rows —
   * afterwards the affected projects are unenumerable, yet their open member
   * lists still need a conversation.updated push (deleted bot renders as id).
   */
  async projectConversationIdsOf(botId: string): Promise<string[]> {
    const rows = (await this.deps.mainDb
      .prepare(
        "select c.id as id from conversations c join conversation_members m on m.conversation_id = c.id where m.bot_id = ? and c.type = 'project'",
      )
      .all(botId)) as Array<{ id: string }>;
    return rows.map((r) => r.id);
  }

  /** Stats shown in the confirmation dialog before deleting a bot. */
  async deletionPreview(botId: string): Promise<{
    conversations: number;
    messages: number;
    memoryItems: number;
    wikiPages: number;
    skills: number;
    ledProjects: Array<{ id: string; title: string | null }>;
    homeBytes: number;
    homeFiles: number;
    homeTruncated: boolean;
  }> {
    const { mainDb } = this.deps;
    // Open direct chats only. A card conversation also has direct_bot_id, and
    // it is hidden from the chat list; counting it would show the user a
    // chat they cannot see.
    const conversations = (await mainDb
      .prepare(
        "select count(*) as n from conversations where type = 'direct' and direct_bot_id = ? and read_only = 0",
      )
      .get(botId)) as { n: number };
    const messages = (await mainDb
      .prepare('select count(*) as n from messages where sender_bot_id = ?')
      .get(botId)) as { n: number };
    const home = this.#homeOccupancy(botId);
    return {
      conversations: conversations.n,
      messages: messages.n,
      memoryItems: (await this.deps.memory?.memoryItemCount(botId)) ?? 0,
      wikiPages: (await this.deps.wiki?.wikiPageCount(botId)) ?? 0,
      skills: (await this.deps.skills?.skillCount(botId)) ?? 0,
      ledProjects: await this.deps.projects.ledProjectsOf(botId),
      homeBytes: home.bytes,
      homeFiles: home.files,
      homeTruncated: home.truncated,
    };
  }

  /**
   * D154 §9: best-effort Bot Home occupancy for the delete confirmation.
   * Absent home, unsafe path (`BOT_HOME_INVALID`) and any other failure all
   * degrade to `0 / 0 / truncated` ("no confirmed occupancy"): the preview is
   * informational and must never block deleting the bot. Only unexpected
   * failures are logged; the invalid-path case is an expected degraded state.
   */
  #homeOccupancy(botId: string): { bytes: number; files: number; truncated: boolean } {
    const degraded = { bytes: 0, files: 0, truncated: true };
    if (this.deps.botHome === undefined) return degraded;
    try {
      const info = this.deps.botHome.info(botId);
      // An absent home has no confirmed occupancy either (design 67 §9).
      if (!info.exists) return degraded;
      return { bytes: info.bytes, files: info.files, truncated: info.truncated };
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'BOT_HOME_INVALID')) {
        this.deps.logger.warn(
          { botId, error: error instanceof Error ? error.message : String(error) },
          'bot home deletion preview degraded',
        );
      }
      return degraded;
    }
  }

  #leadBlockMessage(led: Array<{ id: string; title: string | null }>): string {
    const names = led.map((project) => project.title ?? project.id).join('、');
    return `该员工是 ${led.length} 个项目组的负责人，请先更换：${names}`;
  }
}
