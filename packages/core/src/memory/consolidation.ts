import {
  AppError,
  MEMORY_CONSOLIDATION_BATCH,
  type AppNoticePayload,
  type Bot,
} from '@kepcup/shared';
import { completeStructured } from '../agent/structured.js';
import type { AgentEngine } from '../agent/types.js';
import type { Clock } from '../infra/clock.js';
import type { JobRow } from '../domain/jobs.js';
import type { RunsService } from '../domain/runs.js';
import type { SettingsService } from '../domain/settings.js';
import type { UsageService } from '../domain/usage.js';
import type { CoreLogger } from '../infra/logger.js';
import type { MemoryKind } from '@kepcup/shared';
import {
  consolidationOutputSchema,
  consolidationParametersSchema,
  type ConsolidationOutput,
} from './schemas.js';
import type { MemoryService } from './service.js';
import type { MemoryStore, ScopedMemoryItem } from './store.js';
import { localDateKey } from './local-date.js';
import { recordLoopUsage, type LoopUsageDeps } from './loop-utils.js';
import {
  builtinModelRef,
  builtinRoute,
  routeFor,
  type LlmRoute,
  type LlmRouter,
} from '../agent/llm-router.js';
import { providerFailureKind } from '../agent/models.js';
import {
  CONSOLIDATION_FAILURE_META,
  CONSOLIDATION_NOTICE_WINDOW_MS,
  consolidationModelFallbackNotice,
  consolidationModelUnavailableMessage,
  consolidationModelUnavailableNotice,
} from './consolidation-failure.js';

export interface ConsolidationJobDeps extends LoopUsageDeps {
  engine: AgentEngine;
  /** D72 P6：无内置模型时改走外部 Agent；缺省只用内置模型。 */
  router?: LlmRouter | undefined;
  settings: SettingsService;
  runs: RunsService;
  usage: UsageService;
  memory: MemoryService;
  logger: CoreLogger;
  job: JobRow;
  timeZone: string;
  clock: Clock;
  /** 失败通知里带上 Bot 名称（可缺省：单测精简装配）。 */
  bots?: { get(id: string): Promise<Bot | null> } | undefined;
  /** 内部事件发布（JobsRunner 注入的是事件总线 emit）；发 app.notice + platform.notify。 */
  publish?: ((event: string, payload: unknown) => void) | undefined;
}

/**
 * 同一模型的通知节流：多个 Bot 同时失败只提醒一次，避免系统通知刷屏。
 * key = 配置的后台任务模型 ref（不是回退后的模型）。
 */
const lastNoticeAt = new Map<string, number>();

/**
 * 测试用：清空通知节流状态。节流表是模块级内存态（跨 Bot / 跨 job 共享），
 * 集成测试用同一个 mock 模型 id 跑多轮场景时需要显式复位。
 */
export function resetConsolidationNoticeThrottleForTests(): void {
  lastNoticeAt.clear();
}

function shouldNotifyModelUnavailable(modelRef: string, now: number): boolean {
  const last = lastNoticeAt.get(modelRef);
  if (last !== undefined && now - last < CONSOLIDATION_NOTICE_WINDOW_MS) return false;
  lastNoticeAt.set(modelRef, now);
  return true;
}

const CONSOLIDATION_KINDS: MemoryKind[] = [
  'fact',
  'preference',
  'commitment',
  'feedback',
  'episode',
  'lesson',
  'self_note',
];

/**
 * memory_consolidation background loop (docs/dev/phases/P07-memory.md 任务 9):
 * once per bot per local day. Expired items are superseded directly (no
 * model); the model merges near-duplicates and summarizes episodes per kind
 * batch. Reflection-style loops never throw into the conversation.
 */
export async function runConsolidationJob(deps: ConsolidationJobDeps): Promise<void> {
  const botId = deps.job.bot_id;
  if (botId === null) throw new Error('memory_consolidation job requires a bot');
  if (!(await deps.memory.hasMemoryDb(botId))) return; // nothing to consolidate

  const store = await deps.memory.storeFor(botId);
  // D72 P4 / P6：没有内置模型、也没有可用于后台的外部 Agent 时只做不经模型的
  // 过期失效，跳过合并（不建 run）。
  const route = await routeFor(deps, 'consolidation', botId);
  if (route === null) {
    const expired = await store.expirePastValidUntil(deps.clock.now());
    // Recorded like a finished consolidation: the hourly scheduler only
    // deduplicates pending jobs and would otherwise re-enqueue every hour.
    await store.setMeta(
      'last_consolidation_date',
      localDateKey(new Date(deps.clock.now()), deps.timeZone),
    );
    deps.logger.info(
      { botId, expired },
      'memory consolidation skipped: no model for background calls',
    );
    return;
  }
  const primaryModel = route.modelRef;
  const loadBot = async (): Promise<Bot | null> => {
    try {
      return (await deps.bots?.get(botId)) ?? null;
    } catch {
      return null;
    }
  };
  const loadBotName = async (): Promise<string | null> => {
    try {
      return (await loadBot())?.profile.identity.name ?? null;
    } catch {
      return null;
    }
  };
  const emitNotice = (notice: AppNoticePayload, now: number): void => {
    if (!shouldNotifyModelUnavailable(primaryModel, now)) return;
    deps.publish?.('app.notice', notice);
    deps.publish?.('platform.notify', {
      conversationId: null,
      title: 'KepCup',
      body: notice.text,
    });
  };
  const writeFailureMeta = async (input: {
    failedModel: string;
    reason: string;
    fallbackModel?: string;
    now: number;
  }): Promise<void> => {
    try {
      await store.setMeta(
        CONSOLIDATION_FAILURE_META,
        JSON.stringify({
          model: primaryModel,
          failedModel: input.failedModel,
          at: input.now,
          day: localDateKey(new Date(input.now), deps.timeZone),
          reason: input.reason.replace(/\s+/g, ' ').trim().slice(0, 300),
          ...(input.fallbackModel !== undefined ? { fallbackModel: input.fallbackModel } : {}),
        }),
      );
    } catch {
      // 失败记录写不进去不影响终态失败与通知。
    }
  };
  // 优雅降级：后台任务模型不可用（403 / 区域限制 / 鉴权 / 模型不存在）时，
  // 回退到 Bot 当前主对话模型再试一次（不同模型才回退），不改用户设置。
  const mainModelRef = builtinModelRef('conversation', await deps.settings.get(), await loadBot());
  const mainRoute = builtinRoute(route.engine, mainModelRef);
  let fallbackRoute: LlmRoute | null =
    mainRoute !== null && mainRoute.modelRef !== primaryModel ? mainRoute : null;
  let activeRoute: LlmRoute = route;
  let activePurpose: 'consolidation' | 'conversation' = 'consolidation';
  /** 主（后台）模型已因永久错误失败：即使回退也失败，也必须按永久失败收尾。 */
  let primaryPermanentFailure: { model: string; reason: string; error: unknown } | null = null;
  /** 回退尝试本身失败时的模型与原因（用于拼合并记录错误文案）。 */
  let fallbackFailure: { model: string; reason: string } | null = null;
  // 通过函数读取：这两个状态在嵌套的 consolidateKind 里赋值，避免 TS 把外层
  // 读到的类型收窄成初始值 null（进而变成 never）。
  const currentPrimaryFailure = () => primaryPermanentFailure;
  const currentFallbackFailure = () => fallbackFailure;
  const run = await deps.runs.create({
    botId,
    conversationId: null,
    loopType: 'memory_consolidation',
    triggerReason: 'background',
    triggerMessageIds: [],
  });
  await deps.runs.update(run.id, { status: 'running' });

  const consolidateKind = async (
    kind: MemoryKind,
    batch: ScopedMemoryItem[],
  ): Promise<ConsolidationOutput> => {
    const call = async (target: {
      route: LlmRoute;
      purpose: 'consolidation' | 'conversation';
    }): Promise<ConsolidationOutput> =>
      await completeStructured<ConsolidationOutput>({
        complete: (req) => target.route.engine.complete(req),
        resolveRoute: async () =>
          target.purpose === 'consolidation'
            ? await routeFor(deps, 'consolidation', botId)
            : builtinRoute(
                route.engine,
                builtinModelRef('conversation', await deps.settings.get(), await loadBot()),
              ),
        identity: { runId: run.id, botId, conversationId: null, loopType: 'memory_consolidation' },
        model: target.route.modelRef,
        systemPrompt: CONSOLIDATION_PROMPT,
        messages: [
          {
            role: 'user',
            content: `<items kind="${kind}">\n${batch
              .map(
                (item) =>
                  `- id=${item.id} created=${new Date(item.createdAt).toISOString()}：${item.content}`,
              )
              .join('\n')}\n</items>`,
            timestamp: Date.now(),
          },
        ],
        parametersSchema: consolidationParametersSchema,
        schema: consolidationOutputSchema,
        onUsage: async (usage) =>
          recordLoopUsage(
            deps,
            run.id,
            'memory_consolidation',
            target.route.modelRef,
            usage,
            botId,
          ),
      });
    try {
      return await call({ route: activeRoute, purpose: activePurpose });
    } catch (error) {
      if (fallbackRoute !== null && providerFailureKind(error) === 'permanent') {
        const failedModel = activeRoute.modelRef;
        primaryPermanentFailure ??= {
          model: failedModel,
          reason: errorMessage(error),
          error,
        };
        deps.logger.info(
          { botId, from: failedModel, to: fallbackRoute.modelRef },
          'consolidation model unavailable; falling back to bot main model',
        );
        const fallback = fallbackRoute;
        try {
          const output = await call({ route: fallback, purpose: 'conversation' });
          activeRoute = fallback;
          activePurpose = 'conversation';
          fallbackRoute = null;
          return output;
        } catch (fallbackError) {
          const reason = errorMessage(fallbackError);
          fallbackFailure = { model: fallback.modelRef, reason };
          deps.logger.warn(
            {
              botId,
              primaryModel: failedModel,
              fallbackModel: fallback.modelRef,
              err: reason,
            },
            'consolidation fallback model failed too',
          );
          throw fallbackError;
        }
      }
      throw error;
    }
  };

  try {
    // 过期条目直接失效，不经模型（任务 9）。
    const now = deps.clock.now();
    const expired = await store.expirePastValidUntil(now);
    if (expired > 0) {
      deps.logger.info({ botId, expired }, 'consolidation expired items');
    }

    for (const kind of CONSOLIDATION_KINDS) {
      const batch = await store.activeByKind(kind, MEMORY_CONSOLIDATION_BATCH);
      if (batch.length < 2) continue; // nothing to merge in this batch
      const output = await consolidateKind(kind, batch);
      // Awaited: the job (and the date below) settles only after the merges and
      // their vector writes; their errors fail the run and the job.
      await applyOperations(deps, botId, output);
    }

    const completedAt = deps.clock.now();
    await store.setMeta(
      'last_consolidation_date',
      localDateKey(new Date(completedAt), deps.timeZone),
    );
    const completedPrimaryFailure = currentPrimaryFailure();
    if (completedPrimaryFailure === null) {
      // 成功即清掉之前的永久失败记录（下次照常）。
      if ((await store.getMeta(CONSOLIDATION_FAILURE_META)) !== null) {
        await store.setMeta(CONSOLIDATION_FAILURE_META, '');
      }
    } else {
      // 后台任务模型不可用、本次靠回退到主对话模型完成：同样记下失败（当天
      // 不再重复入队 / 不再消耗主模型额度），并通知用户一次。
      const fallbackModel = activeRoute.modelRef;
      await writeFailureMeta({
        failedModel: completedPrimaryFailure.model,
        reason: completedPrimaryFailure.reason,
        fallbackModel,
        now: completedAt,
      });
      emitNotice(
        consolidationModelFallbackNotice({
          model: primaryModel,
          fallbackModel,
          botName: await loadBotName(),
          reason: completedPrimaryFailure.reason,
        }),
        completedAt,
      );
    }
    await deps.runs.update(run.id, { status: 'completed' });
  } catch (error) {
    const raw = errorMessage(error);
    const primaryFailure = currentPrimaryFailure();
    const lastFallbackFailure = currentFallbackFailure();
    const permanent = primaryFailure !== null || providerFailureKind(error) === 'permanent';
    if (!permanent) {
      await deps.runs.update(run.id, { status: 'failed', error: raw });
      throw error;
    }
    const failedModel = primaryFailure?.model ?? activeRoute.modelRef;
    // 通知与文案的主角是「配置的后台任务模型」（primaryModel），回退模型的
    // 报错不能张冠李戴到另一个模型名下。
    const noticeModel = primaryFailure !== null ? primaryModel : failedModel;
    let reason = primaryFailure?.reason ?? raw;
    if (primaryFailure !== null) {
      if (lastFallbackFailure !== null) {
        reason = `${primaryFailure.reason}；回退到主对话模型「${lastFallbackFailure.model}」也失败：${lastFallbackFailure.reason}`;
      } else if (error !== primaryFailure.error) {
        reason = `${primaryFailure.reason}；主对话模型「${activeRoute.modelRef}」后续也失败：${raw}`;
      }
    }
    const composed = consolidationModelUnavailableMessage({ model: noticeModel, reason });
    await deps.runs.update(run.id, { status: 'failed', error: composed });
    const now = deps.clock.now();
    await writeFailureMeta({
      failedModel,
      reason: primaryFailure?.reason ?? raw,
      now,
    });
    emitNotice(
      consolidationModelUnavailableNotice({
        model: noticeModel,
        botName: await loadBotName(),
        reason,
      }),
      now,
    );
    const source = primaryFailure?.error ?? error;
    const code =
      source !== null &&
      typeof source === 'object' &&
      typeof (source as { code?: unknown }).code === 'string'
        ? (source as { code: string }).code
        : 'PROVIDER_UNAVAILABLE';
    throw new AppError(code, composed, {
      model: failedModel,
      permanent: true,
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Latest non-null timestamp, or null when no item carries one. */
function latestOf(
  items: Array<{ dueAt: number | null; validUntil: number | null }>,
  pick: (item: { dueAt: number | null; validUntil: number | null }) => number | null,
): number | null {
  const values = items.map(pick).filter((value): value is number => value !== null);
  return values.length > 0 ? Math.max(...values) : null;
}

/**
 * C12 (62.05 §3): a consolidation batch merges only entries of the SAME
 * source principal (NULL groups with NULL). Mixing principals would launder
 * one principal's private content into an entry visible in another's
 * audience; off-batch entries are left active for their own group's next pass.
 */
async function sameSourceBatch(itemIds: string[], store: MemoryStore): Promise<ScopedMemoryItem[]> {
  const fetched: ScopedMemoryItem[] = [];
  for (const id of itemIds) {
    const item = await store.getItem(id);
    if (item !== null && item.status === 'active') fetched.push(item);
  }
  if (fetched.length === 0) return [];
  const source = fetched[0]!.sourcePrincipalId ?? null;
  return fetched.filter((item) => (item.sourcePrincipalId ?? null) === source);
}

/**
 * Merging must not launder constraints away (BR-P07-002): sensitivity and
 * privacy take the strongest value (any sensitive ⇒ sensitive, any private ⇒
 * private), due/valid dates keep the LATEST so a merged commitment never
 * becomes due (or expire) earlier than any of its sources.
 */
async function applyOperations(
  deps: ConsolidationJobDeps,
  botId: string,
  output: ConsolidationOutput,
): Promise<void> {
  for (const operation of output.operations) {
    // Re-acquired per operation: embedItem awaits the embedder in between and
    // the db pool may evict (close) the connection (BR-P07-005).
    const store = await deps.memory.storeFor(botId);
    switch (operation.op) {
      case 'merge': {
        const items = await sameSourceBatch(operation.itemIds, store);
        if (items.length < 2) continue;
        for (const item of items) await store.supersede(item.id);
        const merged = await store.insert({
          kind: items[0]!.kind,
          content: operation.content,
          subject: null,
          source: items.some((item) => item.source === 'explicit') ? 'explicit' : 'inferred',
          evidence: items.flatMap((item) => item.evidence),
          origin: items[0]!.origin,
          originConversationId: items[0]!.originConversationId,
          // C12: the merged entry keeps the batch's source principal — merges
          // never cross that boundary (see sameSourceBatch).
          sourcePrincipalId: items[0]!.sourcePrincipalId,
          confidence: Math.max(...items.map((item) => item.confidence)),
          sensitivity: items.some((item) => item.sensitivity === 'sensitive')
            ? 'sensitive'
            : 'normal',
          dueAt: latestOf(items, (item) => item.dueAt),
          validUntil: latestOf(items, (item) => item.validUntil),
          supersedes: items[0]!.id,
        });
        // The consolidation product must stay KNN-searchable (BR-P07-002).
        await deps.memory.embedItem(botId, merged);
        break;
      }
      case 'expire': {
        for (const id of operation.itemIds) {
          const item = await store.getItem(id);
          if (item !== null && item.status === 'active') await store.supersede(id);
        }
        break;
      }
      case 'summarize_episodes': {
        const items = await sameSourceBatch(operation.itemIds, store);
        if (items.length === 0) continue;
        for (const item of items) await store.supersede(item.id);
        const summarized = await store.insert({
          kind: 'episode',
          content: operation.content,
          subject: null,
          source: 'inferred',
          evidence: items.flatMap((item) => item.evidence),
          origin: items[0]!.origin,
          originConversationId: items[0]!.originConversationId,
          // C12: keep the batch's source principal (no cross-principal merge).
          sourcePrincipalId: items[0]!.sourcePrincipalId,
          confidence: 0.9,
          sensitivity: items.some((item) => item.sensitivity === 'sensitive')
            ? 'sensitive'
            : 'normal',
          validUntil: latestOf(items, (item) => item.validUntil),
        });
        await deps.memory.embedItem(botId, summarized);
        break;
      }
    }
  }
}

const CONSOLIDATION_PROMPT = [
  'You consolidate one kind of a digital employee\'s memories (the "sleep" pass).',
  'merge: several entries saying the same thing become one entry (keep the wording, not a list).',
  'expire: entries that are no longer true or useful.',
  'summarize_episodes: compress a series of related episodes into one milestone summary.',
  'Be conservative: when in doubt, keep the entries untouched (empty operations).',
  'Call submit with the operations.',
].join('\n');
