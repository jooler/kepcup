import {
  AppError,
  permissionModeStateSchema,
  type PermissionMode,
  type PermissionModeSource,
  type PermissionModeState,
} from '@kepcup/shared';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { PermissionModeRecord, PermissionModeStore } from './mode-store.js';

type ElevatedMode = Exclude<PermissionMode, 'manual'>;

interface ModeEntry {
  mode: ElevatedMode;
  enabledAt: number;
  until: number | null;
}

export interface PermissionModeDeps {
  clock: Clock;
  logger: CoreLogger;
  /** Publishes `permissions.mode.changed`. */
  publish: (state: PermissionModeState) => void;
  /**
   * Maps a run's conversation to the conversation that owns its setting:
   * a `bot_direct` pair conversation inherits from the delegation's
   * originating chat (resolved from the run, D157 — no single owner per
   * conversation), a board-card chat inherits from its project conversation.
   */
  resolveScope?: (conversationId: string, context?: PermissionScopeContext) => Promise<string>;
  /** Global unattended switch — when on, every conversation runs at `bypass`. */
  unattended?: { effective(): Promise<{ enabled: boolean }> };
  /**
   * Persistent side (main 0090). Absent = memory only (embedded / unit-test
   * call sites keep their old behaviour). Present = load on construction and
   * write through on every change, so a restart restores the last level.
   */
  store?: PermissionModeStore;
  /**
   * 62.11 C14 host ceiling: a `set` above this level throws
   * `PERMISSION_CEILING` (e.g. the host forbids the sandbox-escaping
   * `bypass`). Absent = unrestricted (single-user status quo).
   */
  ceiling?: PermissionMode;
}

/** Read context for scope resolution (D157: bot_direct resolves per run). */
export interface PermissionScopeContext {
  runId?: string | null;
  botId?: string | null;
}

/** Strength order used by the host ceiling comparison (C14). */
const MODE_STRENGTH: Readonly<Record<PermissionMode, number>> = {
  manual: 0,
  auto: 1,
  bypass: 2,
};

/** The mode a conversation actually runs at, with inheritance resolved. */
export interface EffectivePermissionMode {
  mode: PermissionMode;
  source: PermissionModeSource;
  /** The conversation that actually holds the setting; null when not inherited. */
  inheritedFrom: string | null;
  enabledAt: number | null;
  until: number | null;
}

/**
 * Per-conversation permission level (docs/design/13-permissions.md「权限级别」).
 *
 * Three levels: `manual` (default), `auto` (routine approvals are decided for
 * the user), `bypass` (every approval is skipped and commands may leave the
 * sandbox; a hard command guard still refuses catastrophic commands and the
 * app data directory).
 *
 * Settings are per conversation; delegated work and board-card chats inherit
 * the setting of the conversation they started from, and the global unattended
 * switch forces `bypass` everywhere.
 *
 * With a `store` the elevated levels persist across restarts (main 0090):
 * construction loads the stored rows (dropping expired ones and rows above the
 * host ceiling), `set` writes through before touching the in-memory map, and
 * clearing / expiry deletes the row. Without a store nothing leaves memory.
 */
export class PermissionModeService {
  readonly #deps: PermissionModeDeps;
  readonly #entries = new Map<string, ModeEntry>();
  /**
   * Startup restore (async now). Every reader / writer awaits it first: a load
   * finishing after a `set` would otherwise overwrite the newer level.
   */
  readonly #ready: Promise<void>;

  constructor(deps: PermissionModeDeps) {
    this.#deps = deps;
    this.#ready = this.#loadStored();
  }

  async effective(
    conversationId: string | null,
    context?: PermissionScopeContext,
  ): Promise<EffectivePermissionMode> {
    await this.#ready;
    const requested = conversationId ?? '';
    const scope = await this.#scopeOf(requested, context);
    const entry = requested.length > 0 ? await this.#liveEntry(scope) : null;
    const inheritedFrom = scope !== requested ? scope : null;
    const unattended = await this.#deps.unattended?.effective();
    if (unattended?.enabled === true) {
      return {
        mode: 'bypass',
        source: 'unattended',
        inheritedFrom,
        enabledAt: entry?.enabledAt ?? null,
        until: entry?.until ?? null,
      };
    }
    if (entry === null) {
      return {
        mode: 'manual',
        source: 'conversation',
        inheritedFrom,
        enabledAt: null,
        until: null,
      };
    }
    return {
      mode: entry.mode,
      source: 'conversation',
      inheritedFrom,
      enabledAt: entry.enabledAt,
      until: entry.until,
    };
  }

  /** Current state; expired time boxes fall back to `manual` first. */
  async get(
    conversationId: string | null,
    context?: PermissionScopeContext,
  ): Promise<PermissionModeState> {
    const effective = await this.effective(conversationId, context);
    return permissionModeStateSchema.parse({
      conversationId: conversationId ?? '',
      ...effective,
    });
  }

  /** The mode the conversation runs at (inheritance and unattended applied). */
  async modeOf(
    conversationId: string | null,
    context?: PermissionScopeContext,
  ): Promise<PermissionMode> {
    return (await this.effective(conversationId, context)).mode;
  }

  /** True while the conversation runs with every approval skipped. */
  async isBypass(
    conversationId: string | null,
    context?: PermissionScopeContext,
  ): Promise<boolean> {
    return (await this.effective(conversationId, context)).mode === 'bypass';
  }

  /**
   * Switches the level. `auto` / `bypass` require the explicit risk
   * acknowledgement the UI dialog sends (`acknowledgeRisk: true`); a
   * programmatic caller cannot widen permissions silently.
   */
  async set(input: {
    conversationId: string;
    mode: PermissionMode;
    hours?: number | null;
    acknowledgeRisk?: true;
  }): Promise<PermissionModeState> {
    if (input.conversationId.length === 0) {
      throw new AppError('INVALID_INPUT', '缺少对话 id');
    }
    await this.#ready;
    const scope = await this.#scopeOf(input.conversationId);
    if (input.mode === 'manual') return await this.#clear(scope, input.conversationId);
    if (input.acknowledgeRisk !== true) {
      throw new AppError('INVALID_INPUT', '提升权限级别需要在弹框中确认风险');
    }
    // 62.11 C14: the host may cap the highest selectable level (e.g. forbid
    // the sandbox-escaping `bypass`). Lowering / clearing is always allowed.
    const ceiling = this.#deps.ceiling;
    if (ceiling !== undefined && MODE_STRENGTH[input.mode] > MODE_STRENGTH[ceiling]) {
      throw new AppError(
        'PERMISSION_CEILING',
        `授权级别超出允许的上限：本环境不允许使用「${input.mode}」这一级`,
      );
    }
    const now = this.#deps.clock.now();
    const hours = input.hours ?? null;
    const entry: ModeEntry = {
      mode: input.mode,
      enabledAt: now,
      until: hours !== null ? now + hours * 3_600_000 : null,
    };
    // 先落库再改内存：写库失败时内存与库不出现分叉。
    await this.#deps.store?.upsert({
      conversationId: scope,
      mode: entry.mode,
      enabledAt: entry.enabledAt,
      until: entry.until,
      updatedAt: now,
    });
    this.#entries.set(scope, entry);
    this.#deps.logger.warn(
      { conversationId: scope, mode: entry.mode, until: entry.until },
      'permission level raised',
    );
    const state = await this.get(input.conversationId);
    this.#deps.publish(state);
    return state;
  }

  /**
   * Drops the in-process cache only (no production caller). Persisted rows are
   * deliberately left alone — clearing the map must not turn into "reset every
   * conversation on restart"; the next process start loads them back.
   */
  clearAll(): void {
    this.#entries.clear();
  }

  async #clear(scope: string, requested: string): Promise<PermissionModeState> {
    // 降回 manual 必须先把行删掉再改内存：反过来的话，删行失败时界面显示
    // manual、库里仍是 auto，重启会静默把权限恢复回去（安全方向相反）。
    // 这里失败就抛给调用方，内存保持原级别。
    const removed = ((await this.#deps.store?.delete(scope)) ?? 0) > 0;
    const had = this.#entries.delete(scope);
    if (had || removed) {
      this.#deps.logger.info({ conversationId: scope }, 'permission level reset');
    }
    const state = await this.get(requested);
    if (had || removed) this.#deps.publish(state);
    return state;
  }

  /** Startup: restore persisted levels, dropping expired / over-ceiling rows. */
  async #loadStored(): Promise<void> {
    const store = this.#deps.store;
    if (store === undefined) return;
    let records: PermissionModeRecord[];
    try {
      records = await store.list();
    } catch (error) {
      // 持久化只是附加能力：读不出来就按 manual 启动，不要连累宿主启动。
      this.#deps.logger.error(
        { reason: error instanceof Error ? error.message : String(error) },
        'failed to load stored permission levels; starting from manual',
      );
      return;
    }
    const now = this.#deps.clock.now();
    const ceiling = this.#deps.ceiling;
    for (const record of records) {
      if (record.until !== null && record.until <= now) {
        await this.#dropStored(record.conversationId);
        continue;
      }
      if (ceiling !== undefined && MODE_STRENGTH[record.mode] > MODE_STRENGTH[ceiling]) {
        // 库里的旧数据可能来自更宽松的宿主（或升级后收紧的上限）：不放宽，
        // 丢弃该行并记 warn，读路径回落 manual。
        this.#deps.logger.warn(
          {
            conversationId: record.conversationId,
            mode: record.mode,
            ceiling,
          },
          'stored permission level above host ceiling; dropping',
        );
        await this.#dropStored(record.conversationId);
        continue;
      }
      this.#entries.set(record.conversationId, {
        mode: record.mode,
        enabledAt: record.enabledAt,
        until: record.until,
      });
    }
  }

  /**
   * Best-effort row removal for read paths (expiry / startup cleanup): a busy
   * or broken DB must not break approval decisions. An expired row that stays
   * behind is ignored by `#loadStored` anyway and retried on the next read.
   */
  async #dropStored(scope: string): Promise<boolean> {
    try {
      return ((await this.#deps.store?.delete(scope)) ?? 0) > 0;
    } catch (error) {
      this.#deps.logger.warn(
        {
          conversationId: scope,
          reason: error instanceof Error ? error.message : String(error),
        },
        'failed to delete stored permission level',
      );
      return false;
    }
  }

  async #scopeOf(conversationId: string, context?: PermissionScopeContext): Promise<string> {
    if (conversationId.length === 0) return conversationId;
    return (await this.#deps.resolveScope?.(conversationId, context)) ?? conversationId;
  }

  async #liveEntry(scope: string): Promise<ModeEntry | null> {
    const entry = this.#entries.get(scope);
    if (entry === undefined) return null;
    if (entry.until !== null && this.#deps.clock.now() >= entry.until) {
      this.#entries.delete(scope);
      await this.#dropStored(scope);
      this.#deps.logger.info({ conversationId: scope }, 'permission level expired');
      // 过期发布延后到微任务：`effective()` 常被审批 / 执行路径同步读取，
      // 不要从读取路径的调用栈中间同步向外发事件。微任务回调不能返回
      // promise（rejection 无人接收）：读库失败只记日志。
      queueMicrotask(() => {
        void this.get(scope)
          .then((state) => this.#deps.publish(state))
          .catch((error) => {
            this.#deps.logger.warn(
              {
                conversationId: scope,
                error: error instanceof Error ? error.message : String(error),
              },
              'publishing an expired permission level failed',
            );
          });
      });
      return null;
    }
    return entry;
  }
}
