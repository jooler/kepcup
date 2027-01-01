import {
  AppError,
  pluginsSubmissionDraftEventPayloadSchema,
  type PluginSubmissionDraft,
  type PluginsSubmissionDraftsListOutput,
  type ReadmeMediaTransferResult,
} from '@kepcup/shared';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';
import { toast } from 'svelte-sonner';
import { errorText, t } from '$lib/i18n';
import { core } from '$lib/rpc/client.svelte';
import {
  getConnectAccountApi,
  parseConnectAccountError,
} from '../connect-account/platform-connect-account';
import {
  getConnectPluginsApi,
  type ConnectPluginsApi,
  type MyPlugin,
} from '../connect-account/platform-connect-plugins';
import {
  canSubmitDraft,
  newPluginIdTaken,
  readmeMediaReasonKey,
  shortReadmeMediaUrl,
  validateMinePassword,
  withTransferredReadme,
} from './mine-view';

/**
 * 本地预审通过 → 5 秒倒计时 → 自动提交服务端（设置 → KepCup Connect → 我的插件 → 待投稿）。
 *
 * 2027-01-01：用户要求「本地审核通过就 5 秒倒计时后直接投稿到服务端，无论用户还在投稿
 * 弹框里、还是已经关了弹框、条目还在待投稿 tab 里，都 5 秒后自动投稿，不要还保留在待投稿」。
 *
 * 设计：
 * - 渲染层全局单例，在应用启动（core 就绪）时就挂上，不依赖 ExtensionMine 挂载：
 *   订阅 `plugins.submission.draft` 事件 + 启动时 `plugins.submission.drafts.list` 扫一遍。
 *   倒计时不受弹框关闭 / 切页签 / 离开设置页 / 组件卸载影响。
 * - 提交路径与手动「立即提交」共用（`submitNow`）：`submitPlugin` / `submitPluginVersion`
 *   + 删本地草稿 + 置顶审核中 + toast + 交给 submissionReviewPoller 轮询。同一条目在途
 *   只发一次请求（定时器与手动同时触发共享同一个 Promise）。
 * - 自动提交默认不加密、不带 README / 更新说明；若此刻该条目的详情弹框正开着且用户已
 *   填写加密选项 / README / 更新说明（`setFormOverride`），以当时表单值为准。表单校验
 *   不通过（如加密口令不合规）不提交，进入 `needs-form` 阻塞态并提示（toast）；用户把
 *   表单改合规（或清除覆盖，走默认不加密）后 `setFormOverride` 会重新计 5 秒，不会永久
 *   卡在待投稿。
 * - 未登录 / 插件 API 不可用：不提交、草稿保留，未登录时提示一次；登录完成或页面恢复后
 *   （`retryBlocked`）重新计 5 秒再试。
 * - 服务端已有同插件 ID / 表单校验失败 / 提交失败等确定性失败：条目不删、显示错误文案，
 *   不自动重试，并把失败标记（按草稿 `updatedAt`）落盘到 localStorage：**重启后不再自动
 *   重试**，直到用户重新选择文件 / 重新预审（`updatedAt` 变化）或手动「提交审核」。
 * - 升级后首次启动（本地还没有持久化状态）：此前已经 passed 的历史草稿记为 legacy，
 *   不自动提交，留给用户手动点；首次启动之后新通过预审的草稿才进入 5 秒倒计时。
 * - 不做「取消 / 暂停」：用户要求不要停留在待投稿。
 */

/** 预审通过后到自动提交的倒计时（毫秒）。 */
export const AUTO_SUBMIT_DELAY_MS = 5_000;

/** 渲染层持久化状态（localStorage）的键。 */
export const AUTO_SUBMIT_PERSIST_KEY = 'kepcup.pluginSubmissionAutoSubmit.v1';

const PERSIST_VERSION = 1;

/** 持久化的失败标记：草稿在 `updatedAt` 这一版因确定性原因自动提交失败。 */
interface PersistedBlock {
  updatedAt: number;
  error: string;
}

interface PersistedAutoSubmitState {
  version: typeof PERSIST_VERSION;
  /** 首次扫描成功并把历史 passed 草稿标为 legacy 之后为 true。 */
  initialized: boolean;
  /** draftId → 失败标记（重启后不再自动重试）。 */
  blocked: Record<string, PersistedBlock>;
  /** draftId → 升级时该草稿的 updatedAt（不自动提交，草稿更新后失效）。 */
  legacy: Record<string, number>;
}

function parseBlocked(value: unknown): Record<string, PersistedBlock> {
  const out: Record<string, PersistedBlock> = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'object' || raw === null) continue;
    const candidate = raw as { updatedAt?: unknown; error?: unknown };
    if (typeof candidate.updatedAt !== 'number' || typeof candidate.error !== 'string') continue;
    out[id] = { updatedAt: candidate.updatedAt, error: candidate.error };
  }
  return out;
}

function parseLegacy(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (typeof value !== 'object' || value === null) return out;
  for (const [id, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'number') continue;
    out[id] = raw;
  }
  return out;
}

export type AutoSubmitPhase =
  'counting' | 'submitting' | 'needs-auth' | 'needs-form' | 'unavailable' | 'failed';

export interface AutoSubmitEntry {
  phase: AutoSubmitPhase;
  /** 计划自动提交时刻（epoch ms）；仅 counting 阶段有值。 */
  deadline: number | null;
  /** 最近一次失败文案（已本地化）；无错误为 null。 */
  error: string | null;
  /** 提交中正在转存 README 图片（按钮文案细分）。 */
  transferringMedia: boolean;
  /** 本次计时对应的草稿版本（updatedAt）：同版本重复事件不重新计时。 */
  attemptUpdatedAt: number;
}

/** 详情弹框当前表单值（仅当弹框开着、针对该草稿时生效）。 */
export interface AutoSubmitFormOverride {
  draftId: string;
  encrypted: boolean;
  password: string;
  passwordConfirm: string;
  readmeMarkdown: string;
  releaseNotes: string;
}

export type AuthState = 'ready' | 'signed-out' | 'unavailable';

export type SubmitFailureReason =
  'invalid' | 'auth' | 'unavailable' | 'validation' | 'conflict' | 'failed';

export type SubmitOutcome =
  | {
      ok: true;
      plugin: MyPlugin;
      auto: boolean;
      transferResult: ReadmeMediaTransferResult | null;
    }
  | { ok: false; reason: SubmitFailureReason; error: string | null };

export interface SubmittedEvent {
  draftId: string;
  plugin: MyPlugin;
  /** true = 倒计时自动提交；false = 手动「立即提交」。 */
  auto: boolean;
  /** README 图片转存结果（无 README 转存时 null），由界面弹提示。 */
  transferResult: ReadmeMediaTransferResult | null;
}

export interface SubmissionAutoSubmitterDeps {
  now: () => number;
  setTimeoutFn: (handler: () => void, ms: number) => unknown;
  clearTimeoutFn: (handle: unknown) => void;
  getPluginsApi: () => ConnectPluginsApi | null;
  checkAuth: () => Promise<AuthState>;
  listDrafts: () => Promise<PluginSubmissionDraft[]>;
  removeDraft: (id: string) => Promise<void>;
  subscribeDraftEvents: (handler: (payload: unknown) => void) => () => void;
  /** 拉取服务端插件 id 列表（未挂载「我的插件」页时用来判定插件 ID 冲突）；失败返回 null。 */
  fetchRemotePluginIds: (api: ConnectPluginsApi) => Promise<readonly string[] | null>;
  /** 读取持久化状态（localStorage 字符串）；无 / 失败返回 null。 */
  readPersisted: () => string | null;
  /** 写入持久化状态（失败时静默忽略）。 */
  writePersisted: (value: string) => void;
  toast: {
    success: (message: string) => void;
    error: (message: string) => void;
    warning: (message: string) => void;
  };
}

function connectReasonOf(caught: unknown): string {
  const parsed = parseConnectAccountError(caught);
  const code = (caught as { code?: string } | undefined)?.code ?? parsed.code ?? undefined;
  return errorText(code, parsed.message);
}

/** 倒计时剩余秒数（向上取整、最少 1 秒；没有计时返回 null）。 */
export function autoSubmitSecondsRemaining(deadline: number | null, now: number): number | null {
  if (deadline === null) return null;
  return Math.max(1, Math.ceil((deadline - now) / 1000));
}

export class SubmissionAutoSubmitter {
  #deps: SubmissionAutoSubmitterDeps;
  /** 当前已知的本地待投稿条目（来自启动扫描 + `plugins.submission.draft` 事件）。 */
  #drafts = new SvelteMap<string, PluginSubmissionDraft>();
  #entries = $state<Record<string, AutoSubmitEntry>>({});
  #timers = new SvelteMap<string, unknown>();
  #inFlight = new SvelteMap<string, Promise<SubmitOutcome>>();
  #listeners = new SvelteSet<(event: SubmittedEvent) => void>();
  #formOverride: AutoSubmitFormOverride | null = null;
  #remoteIdsProvider: () => readonly string[] | null = () => null;
  /** 未登录提示每个条目只提示一次（重新计时时复位）。 */
  #authToastShown = new SvelteSet<string>();
  #offEvents: (() => void) | null = null;
  #startPromise: Promise<void> | null = null;
  /** 持久化的确定性失败标记（重启后跳过自动提交）。 */
  #blocked: Record<string, PersistedBlock> = {};
  /** 升级时已有的历史 passed 草稿（不自动提交；草稿 updatedAt 变化后失效）。 */
  #legacy: Record<string, number> = {};
  #persistedInitialized = false;
  #persistedLoaded = false;
  /** 本次会话通过事件见过的条目：升级首次扫描时不把它们当成历史存量。 */
  #seenEvents = new SvelteSet<string>();
  #scanning = false;
  #scanFailed = false;

  constructor(deps: SubmissionAutoSubmitterDeps) {
    this.#deps = deps;
  }

  /**
   * 应用启动挂载：订阅草稿事件并扫描现有草稿。
   * - 首次启动（本地没有持久化状态）：历史 passed 草稿记为 legacy，不自动提交。
   * - 之后启动：对仍是 passed 且没有失败标记的条目重新计 5 秒。
   * 重复调用幂等；启动失败（如订阅抛错）会重置缓存允许下次重试。
   */
  start(): Promise<void> {
    if (this.#startPromise !== null) return this.#startPromise;
    const promise = this.#startInternal().catch(() => {
      if (this.#startPromise === promise) this.#startPromise = null;
    });
    this.#startPromise = promise;
    return promise;
  }

  async #startInternal(): Promise<void> {
    if (this.#offEvents === null) {
      this.#offEvents = this.#deps.subscribeDraftEvents((payload) => this.handleEvent(payload));
    }
    this.#loadPersisted();
    await this.#scanAndArm(!this.#persistedInitialized);
  }

  #loadPersisted(): void {
    if (this.#persistedLoaded) return;
    this.#persistedLoaded = true;
    let parsed: PersistedAutoSubmitState | null = null;
    try {
      const raw = this.#deps.readPersisted();
      if (raw !== null && raw.length > 0) {
        const json: unknown = JSON.parse(raw);
        if (typeof json === 'object' && json !== null) {
          const candidate = json as Record<string, unknown>;
          if (candidate.version === PERSIST_VERSION) {
            parsed = {
              version: PERSIST_VERSION,
              initialized: candidate.initialized === true,
              blocked: parseBlocked(candidate.blocked),
              legacy: parseLegacy(candidate.legacy),
            };
          }
        }
      }
    } catch {
      parsed = null;
    }
    this.#blocked = parsed?.blocked ?? {};
    this.#legacy = parsed?.legacy ?? {};
    this.#persistedInitialized = parsed?.initialized ?? false;
  }

  #savePersisted(): void {
    try {
      const state: PersistedAutoSubmitState = {
        version: PERSIST_VERSION,
        initialized: this.#persistedInitialized,
        blocked: this.#blocked,
        legacy: this.#legacy,
      };
      this.#deps.writePersisted(JSON.stringify(state));
    } catch {
      // 持久化失败不影响本次会话内的自动提交行为。
    }
  }

  /** 拉取草稿列表并对可自动提交的条目计时（启动与列表失败后的补扫共用）。 */
  async #scanAndArm(firstRun: boolean): Promise<void> {
    if (this.#scanning) return;
    this.#scanning = true;
    try {
      let listed: PluginSubmissionDraft[] | null = null;
      try {
        listed = await this.#deps.listDrafts();
      } catch {
        listed = null;
      }
      this.#scanFailed = listed === null;
      let persistedChanged = false;
      if (listed !== null) {
        for (const draft of listed) {
          const existing = this.#drafts.get(draft.id);
          // 扫描期间到达的更新事件比列表结果新（updatedAt 更大）时不回退。
          if (existing !== undefined && existing.updatedAt > draft.updatedAt) continue;
          this.#drafts.set(draft.id, draft);
        }
        // 列表里已经不存在的草稿：清掉它的持久化标记。
        for (const id of Object.keys(this.#blocked)) {
          if (!this.#drafts.has(id)) {
            delete this.#blocked[id];
            persistedChanged = true;
          }
        }
        for (const id of Object.keys(this.#legacy)) {
          if (!this.#drafts.has(id)) {
            delete this.#legacy[id];
            persistedChanged = true;
          }
        }
      }
      // 草稿有了新的 updatedAt（重新选择文件 / 重新预审通过）：旧标记失效。
      for (const draft of this.#drafts.values()) {
        const blocked = this.#blocked[draft.id];
        if (blocked !== undefined && blocked.updatedAt !== draft.updatedAt) {
          delete this.#blocked[draft.id];
          persistedChanged = true;
        }
        const legacyAt = this.#legacy[draft.id];
        if (legacyAt !== undefined && legacyAt !== draft.updatedAt) {
          delete this.#legacy[draft.id];
          persistedChanged = true;
        }
      }
      // 失败标记落盘过：重启后不再自动重试，恢复错误文案供界面显示（手动提交仍可用）。
      for (const [id, blocked] of Object.entries(this.#blocked)) {
        const draft = this.#drafts.get(id);
        if (draft === undefined || !this.#isEligiblePassed(draft)) continue;
        if (blocked.updatedAt !== draft.updatedAt) continue;
        if (this.#entries[id] === undefined && !this.#inFlight.has(id)) {
          this.#setEntry(id, {
            phase: 'failed',
            deadline: null,
            error: blocked.error,
            transferringMedia: false,
            attemptUpdatedAt: draft.updatedAt,
          });
        }
      }
      // 升级后首次扫描成功：此前已经 passed 的历史草稿记为 legacy，不自动提交（留给用户手动）。
      if (firstRun && listed !== null) {
        for (const draft of this.#drafts.values()) {
          if (this.#seenEvents.has(draft.id)) continue;
          if (!this.#isEligiblePassed(draft)) continue;
          if (this.#legacy[draft.id] !== draft.updatedAt) {
            this.#legacy[draft.id] = draft.updatedAt;
            persistedChanged = true;
          }
        }
        if (!this.#persistedInitialized) {
          this.#persistedInitialized = true;
          persistedChanged = true;
        }
      }
      for (const id of Object.keys(this.#entries)) {
        const draft = this.#drafts.get(id);
        if (draft === undefined || !this.#isEligiblePassed(draft)) this.#clearState(id);
      }
      for (const draft of this.#drafts.values()) {
        if (!this.#isEligiblePassed(draft)) continue;
        if (this.#entries[draft.id] !== undefined) continue;
        if (this.#inFlight.has(draft.id)) continue;
        if (this.#isBlockedOrLegacy(draft)) continue;
        this.#arm(draft.id, draft.updatedAt);
      }
      if (persistedChanged) this.#savePersisted();
    } finally {
      this.#scanning = false;
    }
  }

  /** 测试 / 卸载清理：取消全部计时并解绑事件。 */
  dispose(): void {
    for (const id of [...this.#timers.keys()]) this.#cancelTimer(id);
    this.#entries = {};
    this.#offEvents?.();
    this.#offEvents = null;
    this.#startPromise = null;
    this.#listeners.clear();
    this.#drafts.clear();
    this.#inFlight.clear();
    this.#authToastShown.clear();
    this.#formOverride = null;
    this.#remoteIdsProvider = () => null;
    this.#blocked = {};
    this.#legacy = {};
    this.#persistedLoaded = false;
    this.#seenEvents.clear();
  }

  /** 事件入口（`plugins.submission.draft` 原始载荷）。 */
  handleEvent(payload: unknown): void {
    const parsed = pluginsSubmissionDraftEventPayloadSchema.safeParse(payload);
    if (!parsed.success) return;
    const { id, draft } = parsed.data;
    this.#seenEvents.add(id);
    if (draft === null) {
      this.#drafts.delete(id);
      this.#clearState(id);
      if (this.#forgetMarks(id)) this.#savePersisted();
      return;
    }
    this.#drafts.set(id, draft);
    if (this.#forgetStaleMarks(id, draft.updatedAt)) this.#savePersisted();
    if (!this.#isEligiblePassed(draft)) {
      // 预审中 / 失败 / 被回退：取消该条目的计时与状态。
      this.#clearState(id);
      return;
    }
    const entry = this.#entries[id];
    if (entry !== undefined && entry.attemptUpdatedAt === draft.updatedAt) return;
    if (this.#inFlight.has(id)) return;
    if (this.#isBlockedOrLegacy(draft)) return;
    // 新一轮预审通过（新的 updatedAt）：清掉旧的失败 / 计时状态重新计 5 秒。
    this.#clearState(id);
    this.#arm(id, draft.updatedAt);
  }

  /** 登录完成 / 页面恢复后调用：被登录或 API 不可用挡住的条目重新计 5 秒再试。 */
  retryBlocked(): void {
    for (const [id, entry] of Object.entries(this.#entries)) {
      if (entry.phase !== 'needs-auth' && entry.phase !== 'unavailable') continue;
      const draft = this.#drafts.get(id);
      if (draft === undefined || !this.#isEligiblePassed(draft)) {
        this.#clearState(id);
        continue;
      }
      this.#authToastShown.delete(id);
      this.#arm(id, draft.updatedAt);
    }
    // 启动时列表拉取失败过（core 尚未连接等）：页面恢复后补扫一遍。
    if (this.#scanFailed && !this.#scanning && this.#persistedLoaded) {
      void this.#scanAndArm(!this.#persistedInitialized);
    }
  }

  /**
   * 注册详情弹框当前表单值（弹框关闭 / 切到别的草稿 / 组件卸载时传 null）。
   * 处于 `needs-form`（表单校验失败停表）的条目：表单改合规、或清除覆盖（走默认不加密）
   * 后重新计 5 秒，避免条目永久卡在待投稿。
   */
  setFormOverride(override: AutoSubmitFormOverride | null): void {
    this.#formOverride = override;
    let persistedChanged = false;
    for (const [id, entry] of Object.entries(this.#entries)) {
      if (entry.phase !== 'needs-form') continue;
      const draft = this.#drafts.get(id);
      if (draft === undefined || !this.#isEligiblePassed(draft)) continue;
      const effective = override !== null && override.draftId === id ? override : null;
      const encrypted = effective?.encrypted === true;
      const problem = validateMinePassword(
        encrypted,
        encrypted ? (effective?.password ?? '') : '',
        effective?.passwordConfirm ?? '',
      );
      if (problem !== null) continue;
      if (this.#blocked[id] !== undefined) {
        delete this.#blocked[id];
        persistedChanged = true;
      }
      this.#authToastShown.delete(id);
      this.#arm(id, draft.updatedAt);
    }
    if (persistedChanged) this.#savePersisted();
  }

  /** 注册已加载的服务端插件 id 快照（「我的插件」页挂载时提供；未挂载返回 null 自行拉取）。 */
  setRemotePluginIdsProvider(provider: (() => readonly string[] | null) | null): void {
    this.#remoteIdsProvider = provider ?? (() => null);
  }

  /** 提交成功（自动或手动）后通知：页面据此更新列表 / 置顶 / 关闭弹框 / 切「审核中」。 */
  onSubmitted(listener: (event: SubmittedEvent) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  deadlineOf(draftId: string): number | null {
    return this.#entries[draftId]?.deadline ?? null;
  }

  errorOf(draftId: string): string | null {
    return this.#entries[draftId]?.error ?? null;
  }

  isSubmitting(draftId: string): boolean {
    return this.#entries[draftId]?.phase === 'submitting';
  }

  isTransferringMedia(draftId: string): boolean {
    return this.#entries[draftId]?.transferringMedia === true;
  }

  entryOf(draftId: string): AutoSubmitEntry | null {
    return this.#entries[draftId] ?? null;
  }

  /**
   * 立即提交（弹框「立即提交」按钮 / 定时器到点共用）：同一草稿在途只发一次请求。
   * `override` 缺省使用已注册的弹框表单值。
   */
  async submitNow(
    draftId: string,
    override?: AutoSubmitFormOverride | null,
  ): Promise<SubmitOutcome> {
    const inFlight = this.#inFlight.get(draftId);
    if (inFlight !== undefined) return inFlight;
    let draft = this.#drafts.get(draftId);
    if (draft === undefined) {
      try {
        const listed = await this.#deps.listDrafts();
        for (const item of listed) {
          const existing = this.#drafts.get(item.id);
          // 列表快照可能比期间到达的事件旧：不回退更新的版本。
          if (existing !== undefined && existing.updatedAt > item.updatedAt) continue;
          this.#drafts.set(item.id, item);
        }
      } catch {
        // 拉取失败按找不到处理
      }
      draft = this.#drafts.get(draftId);
    }
    const again = this.#inFlight.get(draftId);
    if (again !== undefined) return again;
    if (draft === undefined) return { ok: false, reason: 'invalid', error: null };
    const effective =
      override !== undefined
        ? override
        : this.#formOverride !== null && this.#formOverride.draftId === draftId
          ? this.#formOverride
          : null;
    return this.#submit(draft, false, effective);
  }

  #submit(
    draft: PluginSubmissionDraft,
    auto: boolean,
    override: AutoSubmitFormOverride | null,
  ): Promise<SubmitOutcome> {
    const existing = this.#inFlight.get(draft.id);
    if (existing !== undefined) return existing;
    let settle!: (outcome: SubmitOutcome) => void;
    const promise = new Promise<SubmitOutcome>((resolve) => {
      settle = resolve;
    });
    // 先占住在途槽位再调用 #doSubmit：即使 #doSubmit 同步抛错也不会重复发请求。
    this.#inFlight.set(draft.id, promise);
    void this.#doSubmit(draft, auto, override)
      .catch((caught: unknown): SubmitOutcome => ({
        ok: false,
        reason: 'failed',
        error: caught instanceof Error ? caught.message : null,
      }))
      .then((outcome) => {
        if (this.#inFlight.get(draft.id) === promise) this.#inFlight.delete(draft.id);
        settle(outcome);
      });
    return promise;
  }

  async #doSubmit(
    draft: PluginSubmissionDraft,
    auto: boolean,
    override: AutoSubmitFormOverride | null,
  ): Promise<SubmitOutcome> {
    const id = draft.id;
    this.#cancelTimer(id);
    const precheck = draft.precheck;
    if (!this.#isEligiblePassed(draft) || precheck === null) {
      return { ok: false, reason: 'invalid', error: null };
    }
    const encrypted = override?.encrypted === true;
    const password = encrypted ? (override?.password ?? '') : '';
    const passwordConfirm = override?.passwordConfirm ?? '';
    const readmeMarkdown = override?.readmeMarkdown ?? '';
    const releaseNotes = override?.releaseNotes ?? '';
    const base = {
      deadline: null,
      error: null,
      transferringMedia: false,
      attemptUpdatedAt: draft.updatedAt,
    };
    const setPhase = (patch: Partial<AutoSubmitEntry>): void => {
      this.#setEntry(id, { ...base, phase: 'submitting', ...patch });
    };

    setPhase({ phase: 'submitting' });

    try {
      const api = this.#deps.getPluginsApi();
      if (api === null) {
        setPhase({ phase: 'unavailable' });
        return { ok: false, reason: 'unavailable', error: t('plugins.mine.unavailable') };
      }

      const auth = await this.#deps.checkAuth();
      if (auth !== 'ready') {
        const phase: AutoSubmitPhase = auth === 'signed-out' ? 'needs-auth' : 'unavailable';
        setPhase({ phase });
        const message = t('plugins.mine.loginToSubmit');
        if (auto && auth === 'signed-out' && !this.#authToastShown.has(id)) {
          this.#authToastShown.add(id);
          this.#deps.toast.warning(message);
        }
        return {
          ok: false,
          reason: auth === 'signed-out' ? 'auth' : 'unavailable',
          error: message,
        };
      }

      const passwordProblem = validateMinePassword(encrypted, password, passwordConfirm);
      if (passwordProblem !== null) {
        const error = t(passwordProblem);
        setPhase({ phase: 'needs-form', error });
        if (this.#drafts.has(id)) this.#recordBlocked(id, draft.updatedAt, error);
        if (auto) this.#deps.toast.warning(error);
        return { ok: false, reason: 'validation', error };
      }

      if (await this.#pluginIdTaken(api, draft)) {
        const error = t('plugins.mine.pluginIdExists');
        setPhase({ phase: 'failed', error });
        if (this.#drafts.has(id)) this.#recordBlocked(id, draft.updatedAt, error);
        if (auto) this.#deps.toast.error(error);
        return { ok: false, reason: 'conflict', error };
      }

      if (draft.kind === 'new' && readmeMarkdown.trim().length > 0) {
        setPhase({ phase: 'submitting', transferringMedia: true });
      }
      const { value: submitted, transferResult } = await withTransferredReadme(
        draft.kind === 'new' ? readmeMarkdown : '',
        draft.kind === 'new' ? (api.transferReadmeMedia?.bind(api) ?? null) : null,
        async (finalReadme) => {
          setPhase({ phase: 'submitting' });
          if (draft.kind === 'version') {
            const targetPluginId = draft.targetPluginId;
            if (targetPluginId === null) {
              throw new AppError('INVALID_INPUT', '投稿新版本需要指定目标插件');
            }
            return await api.submitPluginVersion({
              pluginId: targetPluginId,
              version: precheck.version,
              filePath: draft.filePath,
              fileName: precheck.fileName,
              sha256: precheck.sha256,
              sizeBytes: precheck.sizeBytes,
              encrypted,
              ...(encrypted ? { password } : {}),
              ...(releaseNotes.trim().length > 0 ? { releaseNotes } : {}),
            });
          }
          return await api.submitPlugin({
            filePath: draft.filePath,
            fileName: precheck.fileName,
            pluginId: precheck.pluginId,
            version: precheck.version,
            sha256: precheck.sha256,
            sizeBytes: precheck.sizeBytes,
            encrypted,
            ...(encrypted ? { password } : {}),
            ...(finalReadme.trim().length > 0 ? { readmeMarkdown: finalReadme } : {}),
          });
        },
      );
      // 提交成功后本地待投稿条目使命完成：只删本地记录，不删用户选择的 .kepcup 文件。
      try {
        await this.#deps.removeDraft(id);
      } catch {
        // 删除本地条目失败不影响已提交的投稿；事件 / 下次扫描会重新对齐。
      }
      this.#drafts.delete(id);
      this.#clearState(id);
      this.#forgetMarks(id);
      this.#savePersisted();
      this.#deps.toast.success(t('plugins.mine.submitted'));
      // 页面未挂载（没有人接收 onSubmitted）：README 转存的警告在这里提示，避免静默丢失。
      if (this.#listeners.size === 0) this.#notifyTransferWarnings(transferResult);
      for (const listener of [...this.#listeners]) {
        try {
          listener({ draftId: id, plugin: submitted, auto, transferResult });
        } catch {
          // 监听方异常不影响提交结果
        }
      }
      return { ok: true, plugin: submitted, auto, transferResult };
    } catch (caught) {
      const error = t('plugins.mine.actionFailed', { reason: connectReasonOf(caught) });
      if (this.#drafts.has(id)) {
        setPhase({ phase: 'failed', error });
        this.#recordBlocked(id, draft.updatedAt, error);
      }
      if (auto) this.#deps.toast.error(error);
      return { ok: false, reason: 'failed', error };
    }
  }

  /** README 转存警告（页面未挂载时的兜底提示；挂在页上时由 ExtensionMine 统一提示）。 */
  #notifyTransferWarnings(result: ReadmeMediaTransferResult | null): void {
    if (result === null) return;
    if (result.skippedOverLimit > 0) {
      this.#deps.toast.warning(
        t('plugins.mine.mediaLimit', {
          max: result.maxImages,
          count: result.skippedOverLimit,
        }),
      );
    }
    if (result.warnings.length > 0) {
      const shown = result.warnings.slice(0, 3).map((warning) =>
        t('plugins.mine.mediaWarningItem', {
          url: shortReadmeMediaUrl(warning.url),
          reason: t(readmeMediaReasonKey(warning.reason)),
        }),
      );
      const rest = result.warnings.length - shown.length;
      const details = rest > 0 ? shown.join('; ') + ' (+' + rest + ')' : shown.join('; ');
      this.#deps.toast.warning(t('plugins.mine.mediaWarnings', { details }));
    }
  }

  async #pluginIdTaken(api: ConnectPluginsApi, draft: PluginSubmissionDraft): Promise<boolean> {
    if (draft.kind !== 'new' || draft.precheck === null) return false;
    let ids: readonly string[] | null = this.#remoteIdsProvider();
    if (ids === null) ids = await this.#deps.fetchRemotePluginIds(api);
    if (ids === null) return false;
    return newPluginIdTaken(
      draft,
      ids.map((id) => ({ id })),
    );
  }

  #isEligiblePassed(draft: PluginSubmissionDraft): boolean {
    return draft.status === 'passed' && draft.precheck !== null && canSubmitDraft(draft);
  }

  #isBlockedOrLegacy(draft: PluginSubmissionDraft): boolean {
    const blocked = this.#blocked[draft.id];
    if (blocked !== undefined && blocked.updatedAt === draft.updatedAt) return true;
    return this.#legacy[draft.id] === draft.updatedAt;
  }

  #recordBlocked(id: string, updatedAt: number, error: string): void {
    this.#blocked[id] = { updatedAt, error };
    this.#savePersisted();
  }

  /** 删除指定条目的所有持久化标记；返回是否有变化。 */
  #forgetMarks(id: string): boolean {
    let changed = false;
    if (this.#blocked[id] !== undefined) {
      delete this.#blocked[id];
      changed = true;
    }
    if (this.#legacy[id] !== undefined) {
      delete this.#legacy[id];
      changed = true;
    }
    return changed;
  }

  /** 草稿 updatedAt 变化后清掉过期标记；返回是否有变化。 */
  #forgetStaleMarks(id: string, updatedAt: number): boolean {
    let changed = false;
    const blocked = this.#blocked[id];
    if (blocked !== undefined && blocked.updatedAt !== updatedAt) {
      delete this.#blocked[id];
      changed = true;
    }
    const legacyAt = this.#legacy[id];
    if (legacyAt !== undefined && legacyAt !== updatedAt) {
      delete this.#legacy[id];
      changed = true;
    }
    return changed;
  }

  #setEntry(id: string, entry: AutoSubmitEntry): void {
    this.#entries = { ...this.#entries, [id]: entry };
  }

  #arm(id: string, attemptUpdatedAt: number): void {
    this.#cancelTimer(id);
    this.#setEntry(id, {
      phase: 'counting',
      deadline: this.#deps.now() + AUTO_SUBMIT_DELAY_MS,
      error: null,
      transferringMedia: false,
      attemptUpdatedAt,
    });
    const handle = this.#deps.setTimeoutFn(() => {
      this.#timers.delete(id);
      const entry = this.#entries[id];
      if (entry === undefined || entry.phase !== 'counting') return;
      if (entry.attemptUpdatedAt !== attemptUpdatedAt) return;
      void this.#fire(id);
    }, AUTO_SUBMIT_DELAY_MS);
    this.#timers.set(id, handle);
  }

  async #fire(id: string): Promise<void> {
    const draft = this.#drafts.get(id);
    if (draft === undefined || !this.#isEligiblePassed(draft)) {
      this.#clearState(id);
      return;
    }
    await this.#submit(draft, true, this.#overrideFor(id));
  }

  #overrideFor(id: string): AutoSubmitFormOverride | null {
    return this.#formOverride !== null && this.#formOverride.draftId === id
      ? this.#formOverride
      : null;
  }

  #clearState(id: string): void {
    this.#cancelTimer(id);
    this.#authToastShown.delete(id);
    if (this.#entries[id] === undefined) return;
    const next = { ...this.#entries };
    delete next[id];
    this.#entries = next;
  }

  #cancelTimer(id: string): void {
    const handle = this.#timers.get(id);
    if (handle === undefined) return;
    this.#deps.clearTimeoutFn(handle);
    this.#timers.delete(id);
  }
}

async function checkConnectAuth(): Promise<AuthState> {
  const accountApi = getConnectAccountApi();
  if (accountApi === null) return 'unavailable';
  try {
    const status = await accountApi.status();
    return status.authenticated ? 'ready' : 'signed-out';
  } catch {
    return 'signed-out';
  }
}

function readLocalStorage(key: string): string | null {
  try {
    const storage = globalThis.localStorage ?? null;
    return storage === null ? null : storage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // 存储不可用（配额 / 隐私模式）时忽略：本次会话内仍然按内存状态工作。
  }
}

/** 渲染层单例：应用启动（App）即挂载，不依赖「我的插件」页是否打开。 */
export const submissionAutoSubmitter = new SubmissionAutoSubmitter({
  now: () => Date.now(),
  setTimeoutFn: (handler, ms) => setTimeout(handler, ms),
  clearTimeoutFn: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  getPluginsApi: () => getConnectPluginsApi(),
  checkAuth: checkConnectAuth,
  listDrafts: async () => {
    const result = (await core.call(
      'plugins.submission.drafts.list',
      undefined,
    )) as PluginsSubmissionDraftsListOutput;
    return Array.isArray(result?.drafts) ? result.drafts : [];
  },
  removeDraft: async (id) => {
    await core.call('plugins.submission.drafts.remove', { id });
  },
  subscribeDraftEvents: (handler) => core.onEvent('plugins.submission.draft', handler),
  fetchRemotePluginIds: async (api) => {
    try {
      const result = await api.listMyPlugins();
      return (result.items ?? []).map((plugin) => plugin.id);
    } catch {
      return null;
    }
  },
  readPersisted: () => readLocalStorage(AUTO_SUBMIT_PERSIST_KEY),
  writePersisted: (value) => writeLocalStorage(AUTO_SUBMIT_PERSIST_KEY, value),
  toast: {
    success: (message) => toast.success(message),
    error: (message) => toast.error(message),
    warning: (message) => toast.warning(message),
  },
});
