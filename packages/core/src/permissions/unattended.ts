import { AppError, unattendedStateSchema, type UnattendedState } from '@kepcup/shared';
import type { SettingsService } from '../domain/settings.js';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';

export interface UnattendedDeps {
  settings: SettingsService;
  clock: Clock;
  logger: CoreLogger;
  /** Publishes `unattended.changed` (and the port-B tray notification). */
  publish: (state: UnattendedState) => void;
  /**
   * 62.11 C14: a host that injects principals (`CoreServicesOptions.principals`)
   * runs the engine for several humans — the global unattended switch would
   * push every conversation of everyone to `bypass`, so it is switched off
   * unconditionally: `effective()` always reports off (all global branches
   * collapse naturally) and `enable` is refused with `FORBIDDEN`. `disable`
   * stays allowed so a stored on-state can still be cleaned up.
   */
  principalsActive?: boolean;
}

/**
 * Unattended mode (docs/design/13-permissions.md "无人值守模式"): global,
 * opt-in, optionally time-boxed. While active, approvals auto-approve (the
 * approvals service owns that decision); the data directory stays untouchable.
 * State persists in settings.unattended; only the UI / tray RPCs write it.
 */
export class UnattendedService {
  readonly #deps: UnattendedDeps;

  constructor(deps: UnattendedDeps) {
    this.#deps = deps;
  }

  async get(): Promise<UnattendedState> {
    return (await this.#deps.settings.get()).unattended;
  }

  /** Current state with the time box applied (auto-off past `until`). */
  async effective(): Promise<UnattendedState> {
    // 62.11 C14: with principals in scope the global switch never applies
    // (read-only short-circuit — no settings write on this path).
    if (this.#deps.principalsActive === true) {
      return unattendedStateSchema.parse({ enabled: false, until: null, enabledAt: null });
    }
    const state = await this.get();
    if (!state.enabled) return state;
    if (state.until !== null && this.#deps.clock.now() >= state.until) {
      return await this.disable('时间到，自动关闭');
    }
    return state;
  }

  async enable(input: { hours: number | null; acknowledgeRisk: true }): Promise<UnattendedState> {
    if (this.#deps.principalsActive === true) {
      throw new AppError(
        'FORBIDDEN',
        '多主体环境下不能开启全局无人值守模式（每个会话请使用各自的授权级别）',
      );
    }
    const now = this.#deps.clock.now();
    const state = unattendedStateSchema.parse({
      enabled: true,
      until: input.hours !== null ? now + input.hours * 3_600_000 : null,
      enabledAt: now,
    });
    await this.#save(state);
    this.#deps.logger.warn({ until: state.until }, 'unattended mode enabled');
    return state;
  }

  async disable(reason?: string): Promise<UnattendedState> {
    const current = await this.get();
    if (!current.enabled) return current;
    const state = unattendedStateSchema.parse({ enabled: false, until: null, enabledAt: null });
    await this.#save(state);
    this.#deps.logger.info({ reason: reason ?? 'manual' }, 'unattended mode disabled');
    return state;
  }

  /** Expiry check for timers; safe to call when already off. */
  async checkExpiry(): Promise<UnattendedState> {
    return await this.effective();
  }

  async #save(state: UnattendedState): Promise<void> {
    await this.#deps.settings.update({ unattended: state });
    this.#deps.publish(state);
  }
}
