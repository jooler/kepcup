import {
  AppError,
  newUlid,
  relayPushResultSchema,
  type Approval,
  type RelayPushRequest,
  type RelayPushResult,
  type RemoteDeviceId,
  type RemotePushTokenRegistration,
} from '@kepcup/shared';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { EventBus } from '../infra/events.js';
import type { CoreEventsMap } from '../start-types.js';
import type { Database } from '../data/types.js';

/**
 * 远程推送（APNs，官方中转；阶段 2 的 anchor 侧）：手机端经配对密文 RPC
 * `remote.registerPushToken` 上报 device token，anchor 落本地 `remote_push_tokens`；
 * 对话里产生授权请求（`approval.created`）时，向每台登记了 token 的已配对设备
 * 发 `push.request` 帧，由中转用自持 APNs 密钥唤醒 iPhone 原生壳。
 *
 * 约束：
 *  - 隐私：推送正文只用中转兜底通用文案（不传 `payload`），绝不带审批详情 / 命令 /
 *    工具参数 / 用户输入 / 对话正文；token 是 bearer 凭证，不进日志。
 *  - 不阻塞审批主流程：触发发送是 fire-and-forget；结果没等到只记日志（超时清理
 *    待决表），失败不影响审批本身。
 *  - 同一请求幂等：同一授权请求只推一次（approvalId 去重）；同一 requestId 在途
 *    期间重复结果只认第一次。
 *  - `push.result`：`unregistered` / `invalid` 清掉该设备 token（仅当仍是本次发送
 *    用的那串，避免误清新上报的）；`disabled` / `throttled` / 可重试 `failed` 只记。
 */

/** 待决推送：requestId → 目标设备与本次使用的 token（超时 / 结果到达即移除）。 */
interface PendingPush {
  deviceId: string;
  token: string;
  approvalId: string;
  timer: ReturnType<typeof setTimeout>;
}

/** 授权请求去重窗：同一 approval 在该窗口内只推一次（事件可能重复投递）。 */
const APPROVAL_DEDUPE_TTL_MS = 10 * 60 * 1000;
const APPROVAL_DEDUPE_MAX = 256;
/** 等 `push.result` 的超时（中转通常亚秒级返回；超时只记日志）。 */
export const DEFAULT_PUSH_RESULT_TIMEOUT_MS = 15_000;

interface TokenRow {
  device_id: string;
  platform: 'ios';
  token: string;
  environment: 'production' | 'sandbox';
  updated_at: number;
}

export interface RemotePushServiceDeps {
  db: Database;
  clock: Clock;
  logger: CoreLogger;
  events: EventBus<CoreEventsMap>;
  /**
   * 出站：经 anchor→中转 的在线连接发一帧 `push.request`。返回 false = 当前无
   * 在线中转（帧未发出，只记日志）。实现由 RemoteHub 提供。
   */
  send: (deviceId: string, request: RelayPushRequest) => Promise<boolean>;
  /** 测试注入：等 push.result 的超时（毫秒）。 */
  resultTimeoutMs?: number;
}

export class RemotePushService {
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #logger: CoreLogger;
  readonly #events: EventBus<CoreEventsMap>;
  readonly #send: RemotePushServiceDeps['send'];
  readonly #timeoutMs: number;
  /** requestId → 待决推送。 */
  readonly #pending = new Map<string, PendingPush>();
  /** approvalId → 首次推送时刻（去重窗）。 */
  readonly #pushedApprovals = new Map<string, number>();
  #started = false;

  constructor(deps: RemotePushServiceDeps) {
    this.#db = deps.db;
    this.#clock = deps.clock;
    this.#logger = deps.logger;
    this.#events = deps.events;
    this.#send = deps.send;
    this.#timeoutMs = deps.resultTimeoutMs ?? DEFAULT_PUSH_RESULT_TIMEOUT_MS;
  }

  /**
   * 订阅 `approval.created`：授权请求产生时向已登记 token 的设备推送。返回解绑函数
   * （RemoteHub.close 统一回收）；重复 start 幂等。
   */
  start(): () => void {
    if (this.#started) return () => {};
    this.#started = true;
    const off = this.#events.on('approval.created', (payload) => {
      // 事件总线的 emit 不等待异步 handler：fire-and-forget，不让推送拖慢 / 打断审批。
      void this.handleApprovalCreated(payload).catch((error: unknown) => {
        this.#logger.warn(
          { error: error instanceof Error ? error.message : String(error) },
          'remote push: approval fan-out failed',
        );
      });
    });
    return () => {
      this.#started = false;
      off();
      this.dispose();
    };
  }

  /** 回收：清掉待决超时定时器与去重表（close / 测试 teardown 用）。 */
  dispose(): void {
    for (const pending of this.#pending.values()) clearTimeout(pending.timer);
    this.#pending.clear();
    this.#pushedApprovals.clear();
  }

  /**
   * `remote.registerPushToken`（已配对设备经密文 RPC 上报）：按设备 id upsert，并校对
   * 该设备存在且未撤销（已撤销 / 不存在 → NOT_FOUND）。
   */
  async registerToken(deviceId: string, input: RemotePushTokenRegistration): Promise<void> {
    const device = (await this.#db
      .prepare('select revoked_at from remote_devices where device_id = ?')
      .get(deviceId)) as { revoked_at: number | null } | undefined;
    if (device === undefined || device.revoked_at !== null) {
      throw new AppError('NOT_FOUND', '设备不存在或已撤销');
    }
    const now = this.#clock.now();
    await this.#db
      .prepare(
        `insert into remote_push_tokens (device_id, platform, token, environment, updated_at)
         values (?, ?, ?, ?, ?)
         on conflict(device_id) do update set
           platform = excluded.platform,
           token = excluded.token,
           environment = excluded.environment,
           updated_at = excluded.updated_at`,
      )
      .run(deviceId, input.platform, input.token, input.environment, now);
    this.#logger.info({ did: deviceId, platform: input.platform }, 'remote push: token registered');
  }

  /** 清掉某设备的推送登记（撤销 / 解绑 / token 失效时）。 */
  async clearToken(deviceId: string): Promise<void> {
    await this.#db.prepare('delete from remote_push_tokens where device_id = ?').run(deviceId);
  }

  /** 设备撤销 / 解绑：清 token 并撤销该设备在途推送的待决项（不再等结果）。 */
  async clearForDevice(deviceId: string): Promise<void> {
    for (const [requestId, pending] of this.#pending) {
      if (pending.deviceId === deviceId) this.#clearPending(requestId);
    }
    await this.clearToken(deviceId);
  }

  /** 已登记的推送目标（仅未撤销设备）。 */
  async listTargets(): Promise<
    Array<{
      deviceId: string;
      token: string;
      platform: 'ios';
      environment: 'production' | 'sandbox';
    }>
  > {
    const rows = (await this.#db
      .prepare(
        `select t.device_id, t.platform, t.token, t.environment, t.updated_at
         from remote_push_tokens t
         join remote_devices d on d.device_id = t.device_id
         where d.revoked_at is null`,
      )
      .all()) as unknown as TokenRow[];
    return rows.map((row) => ({
      deviceId: row.device_id,
      token: row.token,
      platform: row.platform,
      environment: row.environment,
    }));
  }

  /**
   * `approval.created` 处理：只在真正弹卡等待用户决定时（`status === 'pending'` 且
   * 非自动裁决）向全部已登记 token 的已配对设备推一次通用通知。
   *
   * 自动授权 / 自动拒绝（unattended / auto / bypass 静态放行、决策模型 `safe`、
   * `submitNonBlocking` 自动档等 `#autoDecideSync` 路径）同样会发布
   * `approval.created`（供 UI 记一条已自动决定的折叠记录），但那不是等用户的卡，
   * 不能触发推送；事件异步投递，发送前再按库内当前状态复核一次（已 resolved /
   * 自动决定的不推）。同一 approval 去重；无 token / 无在线中转只记日志。
   */
  async handleApprovalCreated(payload: {
    conversationId: string | null;
    approval: Approval;
  }): Promise<void> {
    const approval = payload.approval;
    if (!isCardAwaitingUser(approval)) {
      this.#logger.debug(
        { approvalId: approval.id, status: approval.status, autoApproved: approval.autoApproved },
        'remote push: skipped non-card approval',
      );
      return;
    }
    if (!(await this.#stillAwaitingUser(approval.id))) return;
    if (!this.#markApprovalOnce(approval.id)) return;
    let targets: Awaited<ReturnType<RemotePushService['listTargets']>>;
    try {
      targets = await this.listTargets();
    } catch (error) {
      this.#logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'remote push: list targets failed',
      );
      return;
    }
    if (targets.length === 0) return;
    for (const target of targets) {
      await this.pushToDevice(target.deviceId, target.token, target.environment, approval.id);
    }
  }

  /**
   * 库内当前状态复核：仅 `pending` 且非自动决定的审批还在等用户。行不存在（事件
   * 不带库行的测试夹具 / 审批已被清理）时沿用事件本身已做的判定，不阻断真弹卡推送。
   */
  async #stillAwaitingUser(approvalId: string): Promise<boolean> {
    try {
      const row = (await this.#db
        .prepare('select status, auto_approved from approvals where id = ?')
        .get(approvalId)) as { status: string; auto_approved: number } | undefined;
      if (row === undefined) return true;
      return row.status === 'pending' && row.auto_approved === 0;
    } catch (error) {
      this.#logger.warn(
        { approvalId, error: error instanceof Error ? error.message : String(error) },
        'remote push: approval state recheck failed',
      );
      return true;
    }
  }

  /** 单设备推送：构造通用请求 → 发帧 → 记待决超时。失败只记日志、永不抛出。 */
  private async pushToDevice(
    deviceId: string,
    token: string,
    environment: 'production' | 'sandbox',
    approvalId: string,
  ): Promise<void> {
    const request: RelayPushRequest = {
      requestId: newUlid(),
      token,
      platform: 'ios',
      environment,
      // 不传 payload：走中转兜底通用文案（KepCup / 有新的授权请求），
      // 杜绝审批详情、命令、工具参数、用户输入、对话正文进入推送。
    };
    const timer = setTimeout(() => {
      void this.#onTimeout(request.requestId);
    }, this.#timeoutMs);
    timer.unref?.();
    this.#pending.set(request.requestId, { deviceId, token, approvalId, timer });
    let sent = false;
    try {
      sent = await this.#send(deviceId, request);
    } catch (error) {
      this.#logger.warn(
        { did: deviceId, error: error instanceof Error ? error.message : String(error) },
        'remote push: send failed',
      );
    }
    if (!sent) {
      // 中转不在线（按需连接 / 断线退避）：撤掉待决项，等下次授权请求再说。
      this.#clearPending(request.requestId);
      this.#logger.info({ did: deviceId, approvalId }, 'remote push: relay offline, skipped');
    }
  }

  /**
   * `push.result` 帧到达：`unregistered` / `invalid` 清掉该设备 token（仅当仍是本次
   * 发送用的那串）；`disabled` / `throttled` / 可重试 `failed` 只记日志。
   */
  async handleResult(result: RelayPushResult, did?: RemoteDeviceId): Promise<void> {
    const pending = this.#pending.get(result.requestId);
    if (result.status === 'unregistered' || result.status === 'invalid') {
      if (pending !== undefined) {
        this.#clearPending(result.requestId);
        await this.#clearTokenIfMatches(pending.deviceId, pending.token);
      } else if (did !== undefined) {
        // 待决表已超时清掉但设备 id 仍在：仍按失效处理（只清登记，不影响其它设备）。
        await this.#clearTokenForUnknownRequest(did);
      }
      return;
    }
    this.#clearPending(result.requestId);
    if (result.status === 'sent') {
      this.#logger.debug({ did: pending?.deviceId ?? did }, 'remote push: sent');
      return;
    }
    if (result.status === 'disabled') {
      // 中转未配 APNs（官方中转部署配置前）：降级不发送，不算错误，只记一次。
      this.#logger.info({ did: pending?.deviceId ?? did }, 'remote push: relay push disabled');
      return;
    }
    this.#logger.warn(
      {
        did: pending?.deviceId ?? did,
        status: result.status,
        httpStatus: result.httpStatus,
        reason: result.reason,
        retryable: result.retryable,
      },
      'remote push: delivery not confirmed',
    );
  }

  /** 与本次推送所用 token 一致才清（避免误清设备刚重新上报的新 token）。 */
  async #clearTokenIfMatches(deviceId: string, token: string): Promise<void> {
    const row = (await this.#db
      .prepare('select token from remote_push_tokens where device_id = ?')
      .get(deviceId)) as { token: string } | undefined;
    if (row === undefined || row.token !== token) return;
    await this.clearToken(deviceId);
    this.#logger.warn({ did: deviceId }, 'remote push: stale token cleared');
  }

  async #clearTokenForUnknownRequest(deviceId: string): Promise<void> {
    const row = (await this.#db
      .prepare('select token from remote_push_tokens where device_id = ?')
      .get(deviceId)) as { token: string } | undefined;
    if (row === undefined) return;
    await this.clearToken(deviceId);
    this.#logger.warn({ did: deviceId }, 'remote push: stale token cleared');
  }

  async #onTimeout(requestId: string): Promise<void> {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    this.#pending.delete(requestId);
    this.#logger.warn(
      { did: pending.deviceId, approvalId: pending.approvalId },
      'remote push: result timeout',
    );
  }

  #clearPending(requestId: string): void {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    this.#pending.delete(requestId);
  }

  /** 同一 approval 去重窗内只推一次；顺带清理过期项与超量条目。 */
  #markApprovalOnce(approvalId: string): boolean {
    const now = this.#clock.now();
    for (const [id, at] of this.#pushedApprovals) {
      if (now - at >= APPROVAL_DEDUPE_TTL_MS) this.#pushedApprovals.delete(id);
    }
    if (this.#pushedApprovals.has(approvalId)) return false;
    this.#pushedApprovals.set(approvalId, now);
    while (this.#pushedApprovals.size > APPROVAL_DEDUPE_MAX) {
      const oldest = this.#pushedApprovals.keys().next().value;
      if (oldest === undefined) break;
      this.#pushedApprovals.delete(oldest);
    }
    return true;
  }
}

/**
 * 真正弹卡：审批处于待用户决定的 `pending`，且不是自动裁决（自动授权 / 自动拒绝
 * 的行带 `autoApproved: true` 且已 resolved）。
 */
export function isCardAwaitingUser(approval: Pick<Approval, 'status' | 'autoApproved'>): boolean {
  return approval.status === 'pending' && approval.autoApproved !== true;
}

/** 测试辅助：解析 `push.result` 帧 `data`（hub 与测试共用同一 schema）。 */
export function parseRelayPushResult(data: unknown): RelayPushResult | null {
  const parsed = relayPushResultSchema.safeParse(data);
  return parsed.success ? parsed.data : null;
}
