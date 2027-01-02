import type { Orchestrator } from '../dispatch/orchestrator.js';
import type { Scheduler } from '../scheduler/scheduler.js';
import type { WikiOwner } from '@kepcup/shared';
import { JobRetryLaterError, type JobRow, type JobsService } from '../domain/jobs.js';
import { providerFailureKind } from '../agent/models.js';
import type { SettingsService } from '../domain/settings.js';
import { runConversationSummaryJob } from '../agent/loops/conversation-summary.js';
import { runConversationCompactionJob } from '../agent/loops/conversation-compaction.js';
import type { AgentEngine } from '../agent/types.js';
import { builtinModelRef, type LlmPurpose, type LlmRouter } from '../agent/llm-router.js';
import type { BotsService } from '../domain/bots.js';
import type { ConversationsService } from '../domain/conversations.js';
import { projectScopeOf } from '../domain/project-scope.js';
import type { MessagesService } from '../domain/messages.js';
import type { UsageService } from '../domain/usage.js';
import type { RunsService } from '../domain/runs.js';
import type { SecretsService } from '../domain/secrets.js';
import type { CoreLogger } from '../infra/logger.js';
import type { Clock } from '../infra/clock.js';
import { runReflectionJob } from '../memory/reflection.js';
import { runProfileCurationJob } from '../memory/profile-curation.js';
import { runConsolidationJob } from '../memory/consolidation.js';
import { runVecRebuildJob } from '../memory/vec-rebuild.js';
import type { MemoryService } from '../memory/service.js';
import { runSkillAuthoringJob } from '../skills/authoring.js';
import type { SkillsService } from '../skills/registry.js';
import { runWikiIngestJob } from '../wiki/ingest.js';
import { runWikiLintJob } from '../wiki/lint.js';
import { runWikiRemoveSourceJob } from '../wiki/remove-source-job.js';
import { checkEnqueueFileSource } from '../wiki/file-source-check.js';
import type { WikiService } from '../wiki/service.js';
import type { WikiIndexFor } from '../wiki/fts.js';
import type { ScheduleService } from '../schedule/service.js';
import type { WatchService } from '../watch/service.js';
import type { TriggerService } from '../trigger/service.js';
import type { MailService } from '../mail/service.js';
import type { ChannelRoutingService } from '../routing/service.js';
import type { ToolGateway } from '../gateway/index.js';
import type { AttachmentsService } from '../domain/attachments.js';
import type { SandboxBackend } from '../sandbox/types.js';
import type { AppPaths } from '../infra/paths.js';
import { JOB_RETENTION_MS } from '@kepcup/shared';

const POLL_INTERVAL_MS = 500;

/** 瞬时厂商错误（限流 / 网络 / 5xx）的 job 重试退避：30s、60s …（封顶 15 分钟）。 */
const JOB_PROVIDER_RETRY_BASE_MS = 30_000;
const JOB_PROVIDER_RETRY_MAX_MS = 15 * 60_000;

export function jobProviderRetryDelayMs(attempts: number): number {
  const exponent = Math.max(0, attempts - 1);
  return Math.min(JOB_PROVIDER_RETRY_BASE_MS * 2 ** exponent, JOB_PROVIDER_RETRY_MAX_MS);
}

import { DeferredJobError } from '../memory/vec-rebuild.js';

/** Re-purges terminal jobs once a day while the runner is up (BR-P10-008). */
const JOB_PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface JobsRunnerDeps {
  engine: AgentEngine;
  /**
   * D72 P6 后台路由：无内置模型时后台 loop 改走外部 Agent。缺省 = 只用内置
   * 模型（无内置模型的 loop 照旧跳过）。
   */
  router?: LlmRouter | undefined;
  scheduler: Scheduler;
  jobs: JobsService;
  settings: SettingsService;
  bots: BotsService;
  conversations: ConversationsService;
  messages: MessagesService;
  usage: UsageService;
  runs: RunsService;
  /** Secret redaction for background-loop run steps (BR-P09-001). */
  secrets: SecretsService;
  orchestrator: Orchestrator;
  logger: CoreLogger;
  memory: MemoryService;
  /** P08 skills domain (skill_authoring / skill_suggestion consumers). */
  skills?: SkillsService | undefined;
  /** P09 wiki domain (wiki_ingest / wiki_lint / wiki_suggestion consumers). */
  wiki?: WikiService | undefined;
  /** Per-owner wiki_fts resolver (D92 T1b: bot memory.db / project wiki.db). */
  wikiIndexFor?: WikiIndexFor | undefined;
  /** P10 schedule domain (schedule_fire consumer). */
  schedules?: ScheduleService | undefined;
  /** W7 watch domain (watch_alert consumer). */
  watches?: WatchService | undefined;
  /** D146 trigger domain (trigger_fire consumer). */
  triggers?: TriggerService | undefined;
  /** D84 mail domain (mail_alert consumer). */
  mail?: MailService | undefined;
  /** D107 IM domain (im_alert / im_forward consumer). */
  im?:
    | { runAlertJob(job: JobRow): Promise<void>; runForwardJob(job: JobRow): Promise<void> }
    | undefined;
  /** D156 通道路由服务（channel_route consumer：后台路由 Agent）。 */
  routing?: ChannelRoutingService | undefined;
  /** D88 P2 handover host (handover_copy consumer: the background wiki / widget copy). */
  handover?: { runCopyJob(job: JobRow): Promise<void> } | undefined;
  /** Sandbox backend for the skill generation loop (P08). */
  sandbox?: SandboxBackend | undefined;
  paths?: AppPaths | undefined;
  /** Core event bus (P08: message.created for authoring notifications). */
  publish?: ((event: string, payload: unknown) => void) | undefined;
  /** Gateway (P09 wiki file sources: copy only within the accessible range). */
  gateway?: ToolGateway | undefined;
  /** Attachments (P09 wiki attachment sources). */
  attachments?: AttachmentsService | undefined;
  clock: Clock;
  timeZone?: string | undefined;
  /** 团队多成员部署（宿主配置了主体目录）：反思等后台循环的受众按主体隔离。 */
  principalScoped?: boolean | undefined;
}

/**
 * Persistent background job queue: claims pending jobs and runs them through
 * the scheduler at background priority. `running` jobs found at startup are
 * reset by JobsService on boot; a job failing three times is marked failed.
 *
 * P08: `skill_suggestion` (reflection output) and `skill_authoring`
 * (create_skill) both drive the skill generation loop. P09: `wiki_suggestion`
 * registers a `wiki_ingest` job; `wiki_ingest` / `wiki_lint` run the wiki
 * maintenance loop (serialized per bot through the wiki service mutex).
 */
export class JobsRunner {
  readonly #deps: JobsRunnerDeps;
  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  readonly #inFlight = new Set<string>();
  #lastPurgeAt = 0;

  constructor(deps: JobsRunnerDeps) {
    this.#deps = deps;
  }

  async start(): Promise<void> {
    if (!this.#stopped) return;
    this.#stopped = false;
    await this.#purgeOldTerminalJobs();
    const tick = async () => {
      if (this.#stopped) return;
      if (this.#deps.clock.now() - this.#lastPurgeAt >= JOB_PURGE_INTERVAL_MS) {
        await this.#purgeOldTerminalJobs();
      }
      await this.#claimAndRun();
      this.#timer = setTimeout(tick, POLL_INTERVAL_MS);
      this.#timer.unref?.();
    };
    await tick();
  }

  /**
   * Terminal jobs (done / failed / cancelled) older than JOB_RETENTION_MS are
   * deleted — every schedule fire and guard retry leaves a terminal row, so
   * the table would grow without bound (BR-P10-008). Pending and running rows
   * are never touched, so parked deliveries and deferred work survive.
   */
  async #purgeOldTerminalJobs(): Promise<void> {
    this.#lastPurgeAt = this.#deps.clock.now();
    try {
      const deleted = await this.#deps.jobs.purgeTerminalOlderThan(
        this.#lastPurgeAt - JOB_RETENTION_MS,
      );
      if (deleted > 0) this.#deps.logger.info({ deleted }, 'purged terminal jobs past retention');
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'terminal jobs purge failed',
      );
    }
  }

  stop(): void {
    this.#stopped = true;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  async #claimAndRun(): Promise<void> {
    // One claim per tick keeps the loop responsive to shutdown.
    const job = await this.#deps.jobs.claimNext(JOBS_LEFT_PENDING);
    if (!job || this.#inFlight.has(job.id)) return;
    this.#inFlight.add(job.id);
    this.#deps.scheduler.submit({
      // Response triggers (schedule_fire / event_delivery) submit at priority
      // 1, matching their run-layer priority (orchestrator) — the global
      // background-loop cap (BACKGROUND_LOOP_CONCURRENCY) must not gate a
      // due schedule behind long background loops (BR-P10-004).
      priority: RESPONSE_TRIGGER_JOBS.has(job.type) ? 1 : 2,
      provider: await this.#providerFor(job),
      key: `job:${job.id}`,
      run: async () => {
        try {
          await this.#runJob(job);
          await this.#deps.jobs.complete(job.id);
        } catch (error) {
          if (error instanceof DeferredJobError) {
            await this.#deps.jobs.defer(job.id, this.#deps.clock.now() + 60_000);
          } else {
            const message = error instanceof Error ? error.message : String(error);
            const kind = providerFailureKind(error);
            if (kind === 'permanent') {
              // 区域 / 鉴权 / 模型不存在类错误：重试不会恢复，立即终态失败（不再
              // 立即重排成 pending 每 500ms 再跑一遍）；只记一条 warn，错误文案
              // 已带模型名与设置指引（由调用方拼好）。
              this.#deps.logger.warn(
                { jobId: job.id, type: job.type, botId: job.bot_id, permanent: true, err: message },
                'job failed permanently (provider error, no retry)',
              );
              await this.#deps.jobs.fail(job.id, message, { permanent: true });
            } else if (kind === 'transient') {
              const retryInMs = jobProviderRetryDelayMs(job.attempts);
              this.#deps.logger.warn(
                {
                  jobId: job.id,
                  type: job.type,
                  botId: job.bot_id,
                  retryInMs,
                  err: message,
                },
                'job failed (provider transient, backoff retry)',
              );
              await this.#deps.jobs.fail(job.id, message, { retryDelayMs: retryInMs });
            } else {
              this.#deps.logger.warn(
                { jobId: job.id, type: job.type, botId: job.bot_id, err: error },
                'job failed',
              );
              await this.#deps.jobs.fail(job.id, message);
              if (error instanceof JobRetryLaterError) {
                await this.#deps.jobs.postpone(job.id, this.#deps.clock.now() + error.delayMs);
              }
            }
          }
        } finally {
          this.#inFlight.delete(job.id);
        }
      },
    });
  }

  async #runJob(job: JobRow): Promise<void> {
    switch (job.type) {
      case 'conversation_summary':
        await runConversationSummaryJob({ ...this.#deps, job });
        return;
      case 'conversation_compaction':
        // D151：滚动摘要 + 压缩边界（priority 2，同摘要；旧 conversation_summary
        // 仅保留给升级期遗留的 pending job）。
        await runConversationCompactionJob({ ...this.#deps, job });
        return;
      case 'reflection':
        await runReflectionJob({ ...this.#deps, job });
        return;
      case 'profile_curation':
        await runProfileCurationJob({ ...this.#deps, job });
        return;
      case 'memory_consolidation':
        await runConsolidationJob({
          ...this.#deps,
          job,
          timeZone: this.#deps.timeZone ?? 'UTC',
        });
        return;
      case 'memory_vec_rebuild':
        await runVecRebuildJob({
          memory: this.#deps.memory,
          jobs: this.#deps.jobs,
          logger: this.#deps.logger,
          clock: this.#deps.clock,
        });
        return;
      case 'skill_authoring':
      case 'skill_suggestion':
        // P08: both task sources run the same generation loop. The
        // reflection's enqueue gate already resolved the evidence of a
        // skill_suggestion to distinct runs; the job type decides whether
        // success leaves the skill disabled (skill_suggestion, model intent)
        // or activates it (skill_authoring / create_skill, user intent).
        if (
          this.#deps.skills === undefined ||
          this.#deps.sandbox === undefined ||
          this.#deps.paths === undefined
        ) {
          throw new Error('skills domain not wired; cannot run skill authoring');
        }
        await runSkillAuthoringJob({
          engine: this.#deps.engine,
          router: this.#deps.router,
          sandbox: this.#deps.sandbox,
          paths: this.#deps.paths,
          settings: this.#deps.settings,
          bots: this.#deps.bots,
          conversations: this.#deps.conversations,
          publish: (event, payload) => {
            if (this.#deps.publish !== undefined) this.#deps.publish(event, payload);
          },
          jobs: this.#deps.jobs,
          runs: this.#deps.runs,
          secrets: this.#deps.secrets,
          usage: this.#deps.usage,
          skills: this.#deps.skills,
          logger: this.#deps.logger,
          job,
        });
        return;
      case 'wiki_suggestion': {
        // P09 consumes the P07 reflection suggestion: validate the source,
        // then register the actual ingest job (dedupe collapses repeats).
        if (job.bot_id === null) return;
        const wiki = this.#requireWiki();
        const payload = JSON.parse(job.payload_json) as {
          sourceType?: string;
          ref?: string;
          note?: string;
          responseRunId?: string | null;
        };
        const rawType = payload.sourceType;
        const sourceType = rawType === 'workspace_file' ? 'file' : rawType;
        if (sourceType !== 'attachment' && sourceType !== 'url' && sourceType !== 'file') {
          this.#deps.logger.info(
            { botId: job.bot_id, sourceType: rawType },
            'wiki suggestion dropped (unknown source type)',
          );
          return;
        }
        // The queued ingest job must not receive a relative file ref: its
        // `wiki_maintenance` identity has no task cwd and would resolve it
        // against the workdir / workspace (wrong for a home or explicit
        // workspace task). Resolve here with the originating run's identity
        // (`responseRunId` is the run the reflection summarized) and store the
        // absolute path. A turn run has no `task_cwd`, so the gateway falls
        // back to the workdir / workspace exactly as before.
        let sourceRef = payload.ref ?? '';
        // file 来源登记前预检（2026-12）：反思 loop 会对同一个目录反复提建议，
        // 不预检就登记一个必定失败的任务——三次重试后弹一条 app.notice，
        // 用户看到的便是「Wiki 入库失败：… (EISDIR)」。目录 / 不存在 / 越界
        // 的 ref 在这里丢弃，不登记 job、不产生失败通知；判定口径与
        // wiki_enqueue 工具、wiki_ingest job 共用（wiki/file-source-check.ts）。
        if (sourceType === 'file') {
          if (job.conversation_id === null) {
            this.#deps.logger.info(
              { botId: job.bot_id, ref: payload.ref },
              'wiki suggestion dropped (file source needs a conversation)',
            );
            return;
          }
          if (this.#deps.gateway !== undefined) {
            const verdict = await checkEnqueueFileSource({
              gateway: this.#deps.gateway,
              identity: {
                runId:
                  typeof payload.responseRunId === 'string' && payload.responseRunId.length > 0
                    ? payload.responseRunId
                    : `wiki_${this.#deps.clock.now()}`,
                botId: job.bot_id,
                conversationId: job.conversation_id,
                // Read-only check; the loop type lets the gateway resolve the
                // originating task's cwd (a turn row has task_cwd = null).
                loopType: 'task',
              },
              ref: payload.ref ?? '',
            });
            if (!verdict.ok) {
              this.#deps.logger.info(
                { botId: job.bot_id, ref: payload.ref, reason: verdict.message },
                'wiki suggestion dropped (unusable source)',
              );
              return;
            }
            sourceRef = verdict.resolvedPath;
          }
        }
        const outcome = await wiki.enqueueIngest({
          owner: await this.#wikiSuggestionOwner(job.bot_id, job.conversation_id),
          botId: job.bot_id,
          conversationId: job.conversation_id,
          source: {
            sourceType,
            ref: sourceRef,
            note: payload.note ?? '',
          },
          createdBy: { kind: 'bot', id: job.bot_id },
        });
        if (!outcome.ok) {
          this.#deps.logger.info(
            { botId: job.bot_id, ref: payload.ref, reason: outcome.message },
            'wiki suggestion dropped (unusable source)',
          );
        }
        return;
      }
      case 'wiki_ingest':
        if (
          this.#deps.wiki === undefined ||
          this.#deps.sandbox === undefined ||
          this.#deps.paths === undefined ||
          this.#deps.gateway === undefined ||
          this.#deps.attachments === undefined
        ) {
          throw new Error('wiki domain not wired; cannot run wiki ingest');
        }
        await runWikiIngestJob({
          engine: this.#deps.engine,
          router: this.#deps.router,
          sandbox: this.#deps.sandbox,
          paths: this.#deps.paths,
          settings: this.#deps.settings,
          bots: this.#deps.bots,
          conversations: this.#deps.conversations,
          messages: this.#deps.messages,
          attachments: this.#deps.attachments,
          jobs: this.#deps.jobs,
          runs: this.#deps.runs,
          secrets: this.#deps.secrets,
          usage: this.#deps.usage,
          gateway: this.#deps.gateway,
          indexFor: this.#requireWikiIndexFor(),
          wiki: this.#deps.wiki,
          publish: (event, payload) => {
            if (this.#deps.publish !== undefined) this.#deps.publish(event, payload);
          },
          logger: this.#deps.logger,
          clock: this.#deps.clock,
          job,
        });
        return;
      case 'wiki_lint':
        if (
          this.#deps.wiki === undefined ||
          this.#deps.sandbox === undefined ||
          this.#deps.paths === undefined ||
          this.#deps.gateway === undefined
        ) {
          throw new Error('wiki domain not wired; cannot run wiki lint');
        }
        await runWikiLintJob({
          engine: this.#deps.engine,
          router: this.#deps.router,
          sandbox: this.#deps.sandbox,
          paths: this.#deps.paths,
          settings: this.#deps.settings,
          bots: this.#deps.bots,
          runs: this.#deps.runs,
          secrets: this.#deps.secrets,
          usage: this.#deps.usage,
          gateway: this.#deps.gateway,
          indexFor: this.#requireWikiIndexFor(),
          conversations: this.#deps.conversations,
          wiki: this.#deps.wiki,
          jobs: this.#deps.jobs,
          publish: (event, payload) => {
            if (this.#deps.publish !== undefined) this.#deps.publish(event, payload);
          },
          logger: this.#deps.logger,
          clock: this.#deps.clock,
          job,
        });
        return;
      case 'schedule_fire':
        // P10: the timer/catch-up enqueued this occurrence; the guard checks,
        // mailbox delivery and row bookkeeping live in the schedule service.
        if (this.#deps.schedules === undefined) {
          throw new Error('schedule domain not wired; cannot run schedule_fire');
        }
        await this.#deps.schedules.runFireJob(job);
        return;
      case 'trigger_fire':
        // D146: app_start evaluation enqueued this boot's fire (dedupe
        // trigger_fire:{id}:boot:{bootId}); the guard, delivery and row
        // bookkeeping live in the trigger service.
        if (this.#deps.triggers === undefined) {
          throw new Error('trigger domain not wired; cannot run trigger_fire');
        }
        await this.#deps.triggers.runFireJob(job);
        return;
      case 'workflow_run':
        // D74 P1：后台运行工作流——作业只负责用任务体系建一条工作流任务（任务卡 /
        // 可取消 / 占任务并发），步骤执行由任务 run 承担（自身失败重试不重复副作用）。
        await this.#deps.orchestrator.runWorkflowJob(job);
        return;
      case 'watch_alert':
        // W7: the edge was committed with this job (dedupe watch:{id}:{seq}:{hash});
        // the alert card + the bot's wake are posted here, idempotently.
        if (this.#deps.watches === undefined) {
          throw new Error('watch domain not wired; cannot run watch_alert');
        }
        await this.#deps.watches.runAlertJob(job);
        return;
      case 'mail_alert':
        if (this.#deps.mail === undefined) {
          throw new Error('mail domain not wired; cannot run mail_alert');
        }
        await this.#deps.mail.runAlertJob(job);
        return;
      case 'im_alert':
        // D109：IM 入站唤醒。卡片 + 对话轮由作业投递（幂等：dedupeKey + 卡片/唤醒查重）。
        if (this.#deps.im === undefined) {
          throw new Error('im domain not wired; cannot run im_alert');
        }
        await this.#deps.im.runAlertJob(job);
        return;
      case 'im_forward':
        // D110：Bot 最终回复向开启同步的 IM 账号转发（幂等：dedupeKey im_forward:{messageId}:{accountId}）。
        if (this.#deps.im === undefined) {
          throw new Error('im domain not wired; cannot run im_forward');
        }
        await this.#deps.im.runForwardJob(job);
        return;
      case 'channel_route':
        // D156：多绑定 IM 账号入站路由（去重键 im_route:{accountId}:{msgId}）。
        // 后台路由 Agent 决定交给哪个 Bot；同一账号串行，忙则延后。
        if (this.#deps.routing === undefined) {
          throw new Error('routing domain not wired; cannot run channel_route');
        }
        await this.#deps.routing.runRouteJob(job);
        return;
      case 'handover_copy':
        // D88 P2: the background stage of a confirmed handover (wiki pages, widgets). The
        // host marks its items and settles the handover; a throw retries the job.
        if (this.#deps.handover === undefined) {
          throw new Error('handover host not wired; cannot run handover_copy');
        }
        await this.#deps.handover.runCopyJob(job);
        return;
      case 'wiki_remove_source':
        // D92 T1b WP10: delete one project-wiki source under the maintenance
        // mutex. Calls no model; ACL / NOT_FOUND failures settle as done.
        if (this.#deps.wiki === undefined) {
          throw new Error('wiki domain not wired; cannot run wiki_remove_source');
        }
        await runWikiRemoveSourceJob({ wiki: this.#deps.wiki, logger: this.#deps.logger, job });
        return;
      case 'event_delivery':
        // P10 (BR-P10-006): an event response trigger parked for quiet hours —
        // persistent across restarts; re-checks happen in the orchestrator.
        await this.#deps.orchestrator.deliverParkedEvent(job);
        return;
      case 'delegation_delivery':
        // D71：跨 Bot 委派在 B 的免打扰时段内排队，到点重新过投递闸门。
        await this.#deps.orchestrator.deliverParkedDelegation(job);
        return;
      case 'delegation_followup':
        // 委派结果 follow-up outbox 退避重试（失败的投递保留 pending 行）。
        await this.#deps.orchestrator.deliverDelegationFollowup(job);
        return;
      default:
        // Loop types from later phases are registered by then; unknown types
        // fail so they are visible instead of looping forever.
        throw new Error(`No handler for job type "${job.type}"`);
    }
  }

  #requireWiki(): WikiService {
    if (this.#deps.wiki === undefined) {
      throw new Error('wiki domain not wired; cannot run wiki suggestion');
    }
    return this.#deps.wiki;
  }

  /**
   * The wiki a reflection-suggested source belongs to: the shared PROJECT wiki
   * when the reflection ran in a project group (群聊里的沉淀留在项目 wiki) and
   * the bot is still a member; otherwise the bot's own wiki.
   */
  async #wikiSuggestionOwner(botId: string, conversationId: string | null): Promise<WikiOwner> {
    if (conversationId !== null) {
      const conversation = await this.#deps.conversations.get(conversationId);
      const projectId = projectScopeOf(conversation);
      if (projectId !== null) {
        const members = await this.#deps.conversations.memberBotIds(projectId);
        if (members.includes(botId)) return { kind: 'project', id: projectId };
      }
    }
    return { kind: 'bot', id: botId };
  }

  #requireWikiIndexFor(): WikiIndexFor {
    if (this.#deps.wikiIndexFor === undefined) {
      throw new Error('wiki domain not wired; cannot resolve the wiki index');
    }
    return this.#deps.wikiIndexFor;
  }

  /**
   * Scheduler concurrency key of a job: `agent:{id}` only when the D72 P6
   * router sends its model calls to an external agent; built-in routes keep
   * the pre-P6 key (the app light / main model's provider) exactly (审查 C4).
   */
  async #providerFor(job: JobRow): Promise<string> {
    // D88 P2: the handover copy makes no model calls — never take a model provider's slot.
    if (job.type === 'handover_copy') return 'host:handover_copy';
    // D92 T1b WP10: same for wiki_remove_source — a file/git-only action.
    if (job.type === 'wiki_remove_source') return 'host:wiki_remove_source';
    // D74 P1: workflow_run 只入队 / 启动任务，不直接调模型，不占模型 provider 名额。
    if (job.type === 'workflow_run') return 'host:workflow_run';
    const purpose = JOB_PURPOSES[job.type];
    const router = this.#deps.router;
    if (purpose !== undefined && router !== undefined) {
      const route = await router.resolveForBot(await this.#routeBotId(job), purpose);
      if (route !== null) return route.provider;
    }
    const ref = builtinModelRef('summary', await this.#deps.settings.get(), null);
    const index = ref.indexOf('/');
    return index > 0 ? ref.slice(0, index) : 'unknown';
  }

  /** The bot a job's loop routes for (a direct chat's summary / compaction: its bot, as the loop does). */
  async #routeBotId(job: JobRow): Promise<string | null> {
    if (job.bot_id !== null) return job.bot_id;
    if (
      (job.type === 'conversation_summary' || job.type === 'conversation_compaction') &&
      job.conversation_id !== null
    ) {
      return (await this.#deps.conversations.get(job.conversation_id))?.directBotId ?? null;
    }
    return null;
  }
}

/** Background job type → the router purpose of its model calls (D72 P6). */
const JOB_PURPOSES: Readonly<Record<string, LlmPurpose>> = {
  conversation_summary: 'summary',
  // D151：对话压缩复用摘要的后台模型链。
  conversation_compaction: 'summary',
  reflection: 'reflection',
  profile_curation: 'profile_curation',
  memory_consolidation: 'consolidation',
  skill_authoring: 'skill_authoring',
  skill_suggestion: 'skill_authoring',
  wiki_ingest: 'wiki_maintenance',
  wiki_lint: 'wiki_maintenance',
  // D156：消息路由复用「后台任务模型」链（message_routing → background_main）。
  channel_route: 'message_routing',
};

/**
 * Response-trigger jobs (schedule_fire / event_delivery / D71 delegation_delivery):
 * priority 1 like their run-layer triggers — they are not background loops
 * (BR-P10-004).
 */
const RESPONSE_TRIGGER_JOBS: ReadonlySet<string> = new Set([
  'schedule_fire',
  // D146：条件触发器的唤醒作业是响应触发（优先级 1）。
  'trigger_fire',
  'event_delivery',
  'delegation_delivery',
  'delegation_followup',
  'watch_alert',
  'mail_alert',
  // D109：IM 入站唤醒是响应触发（调度优先级 1）；im_forward 只发消息不调模型，
  // 走后台优先级，不在此列。
  'im_alert',
]);

/** Job types that stay pending forever (none since P09 consumed wiki_suggestion). */
const JOBS_LEFT_PENDING: readonly string[] = [];
