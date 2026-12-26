import {
  AppError,
  DEFAULT_RELAY_URL,
  mergeCoalescedRunProgress,
  RELAY_PROTOCOL_VERSION,
  relayPushResultSchema,
  RPC_EVENT_NAMES,
  relayEndpointSchema,
  relayHelloPayloadSchema,
  relayPairingPayloadSchema,
  type PairedDevice,
  type PairingOffer,
  type RelayEnvelope,
  type RelayPushRequest,
  type RemoteAnchorState,
  type RemotePushTokenRegistration,
  type RemoteStatusOutput,
  type RpcEventName,
  type RpcMethodSpec,
  type RpcTransport,
} from '@kepcup/shared';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { EventBus } from '../infra/events.js';
import type { CoreEventsMap } from '../start-types.js';
import type { Database } from '../data/types.js';
import type { AuditService } from '../domain/audit.js';
import type { SecretsService } from '../domain/secrets.js';
import type { SettingsService } from '../domain/settings.js';
import { createRpcServer, type RpcServerHandle } from '../rpc/server.js';
import { withConnectionScope } from '../rpc/connection-scope.js';
import { currentRemoteDeviceId, withRemoteSource } from './audit.js';
import { FrameCodec, RelayProtocolError, type SessionKeys } from './codec.js';
import { PairingService, type PairingOutcomeFrames } from './pairing.js';
import { RemotePushService } from './push.js';
import { RelayClient, type RelayClientOptions } from './relay-client.js';
import type { PresenceService } from '../collab/presence.js';
import { withClientIdentityBinding } from '../collab/identity-binding.js';

/**
 * 收发中枢（D96 §4.2）：端点注册表（`remote:{deviceId}`），每个在线遥控端点
 * 实例化一个 `createRpcServer`，绑定与本机 renderer **同一份 handlers**
 *（`services.appMethods`）——功能对等由此免费获得。事件总线订阅 → `event` 帧
 * 广播；`run.progress` 等高频事件合流 ≤10Hz（保留最新）；rpc 响应帧带目标
 * `did` 定向。本机 renderer 的直连路径（MessagePort）零改动。
 */

/** 合流的高频事件（§4.2：同类 ≤10Hz、保留最新；key 再按 runId 细分）。 */
const COALESCED_EVENTS = new Set<RpcEventName>(['run.progress']);
/** 合流冲刷周期（10Hz）。 */
const COALESCE_FLUSH_MS = 100;
/**
 * viewer_left 的清端点宽限期：手机切网时新连接的 hello 可能早于旧 socket 迟到的
 * close，宽限内任何该 did 的入站帧都会取消清理，避免误杀活端点。
 */
const VIEWER_LEFT_GRACE_MS = 5_000;
/**
 * 按需连接的驻留窗（运营成本，2026-10 修订）：配对刚确认或最后一台设备刚离开后，
 * 中转连接再保持这么久——手机 done → hello 的自举间隙、PWA 刷新 / 弱网重连都落
 * 在窗口内，不用回桌面重新准备。窗口结束仍无人用即断开，不空转。导出供测试钉策略。
 */
export const RELAY_IDLE_LINGER_MS = 2 * 60 * 1000;
/** 远程端点（配对设备）连接上下文 id：语音对话模式等会话级即时态的归属标识。 */
export function remoteConnectionId(deviceId: string): string {
  return `remote:${deviceId}`;
}
/** 仅本机可调的方法（测试缝 + 宿主仓库写操作）：不暴露给任何远程端点（hub 端点与会话端点共用）。 */
export const LOCAL_ONLY_METHODS = new Set([
  'remote.testInjectPairing',
  'git.stage',
  'git.unstage',
  'git.discard',
  'git.commit',
  'git.checkout',
  'git.pull',
  'git.push',
  'git.fetch',
  'git.branchCreate',
  'git.branchDelete',
  'git.branchRename',
  'git.undoCommit',
  'git.remoteAdd',
  'git.remoteSetUrl',
  'git.remoteRemove',
  'git.stashPush',
  'git.stashApply',
  'git.stashDrop',
  'git.stashDropAll',
  'git.tagCreate',
  'git.tagDelete',
  'git.pushTags',
  'git.merge',
  'git.rebase',
  'git.rebaseAbort',
  'git.branchDeleteRemote',
  'git.tagDeleteRemote',
  'git.tagListRemote',
  'git.worktreeCreate',
]);
/**
 * 未发送的输入内容（共享草稿正文，D120）只留本机：经中转或远程连接的端点
 *（RemoteHub / SessionHub）既收不到草稿事件，也不能调用草稿 RPC。用户未发送前
 * 的正文绝不进入中转帧、也不出现在其它客户端输入框（团队服务器按成员分桶的
 * 草稿同步不走这两条连接）。
 */
export const REMOTE_BLOCKED_DRAFT_EVENTS: ReadonlySet<string> = new Set([
  'collab.draftChanged',
  'collab.draftOwnerChanged',
  'collab.draftCleared',
]);
export const REMOTE_BLOCKED_DRAFT_METHODS: ReadonlySet<string> = new Set([
  'collab.draft.get',
  'collab.draft.claim',
  'collab.draft.update',
  'collab.draft.release',
  'collab.draft.send',
]);
/** 远程端点调用被拦截的草稿 RPC 时的统一拒绝（fail-closed）。 */
export function remoteDraftBlockedError(): AppError {
  return new AppError('FORBIDDEN', '草稿不通过远程连接同步');
}

interface Endpoint {
  deviceId: string;
  codec: FrameCodec;
  server: RpcServerHandle;
  onData: ((data: unknown) => void) | null;
  transport: RpcTransport;
}

/** RelayClient 的结构子集（DI 接缝：测试注入假中转客户端）。 */
export interface RelayClientLike {
  readonly state: RemoteAnchorState;
  readonly url: string;
  connect(): void;
  send(envelope: RelayEnvelope): void;
  sendAll(envelopes: readonly RelayEnvelope[]): void;
  close(): void;
  /** 可选：立即放弃当前连接并按当前地址重连（系统唤醒后不等退避）。 */
  reconnectNow?(): void;
}

/** 远程宿主形态选项（D102）：`CoreServicesOptions.remote`，桌面缺省 undefined。 */
export interface RemoteHostOptions {
  /** 测试注入：不真连 WSS；headless 服务端（D102）注入直连监听适配层。 */
  relayClientFactory?: (options: RelayClientOptions) => RelayClientLike;
  /**
   * 常驻连接（D102 headless）：开启后只要 remoteEnabled 就保持连接，不进入按需
   * 断线的 idle 驻留策略——常驻服务端的监听零边际成本，且 idle 拆线后入站帧会被
   * `#relay === null` 直接丢弃，远程客户端将无法再连上。桌面路径缺省 false 不变。
   */
  alwaysOn?: boolean;
}

export interface RemoteHubDeps extends RemoteHostOptions {
  db: Database;
  secrets: SecretsService;
  settings: SettingsService;
  events: EventBus<CoreEventsMap>;
  audit: AuditService;
  clock: Clock;
  logger: CoreLogger;
  /** 与本机 renderer 同一份 handlers（bindAppMethods 产物）；getter 保证拿到最终版。 */
  appMethods: () => Record<string, RpcMethodSpec>;
  /** D119：端点断开时清该设备的在线状态（配对模式 clientId = deviceId）。 */
  presence: Pick<PresenceService, 'leave'>;
  /** D120：端点断开时释放该设备持有的草稿租约。 */
  releaseDrafts: (clientId: string) => void;
  /**
   * 端点断开 / 被重连替换时释放它持有的会话级即时态（语音对话模式）：归该
   * 端点连接（`remote:${deviceId}`）所有的条目。
   */
  releaseVoiceMode: (connectionId: string) => void;
  /**
   * 端点建立（hello 校验通过）时推当前状态快照（core.status / platform.autostart）。
   * 与本地通道绑定时 pushStatusTo 的契约对齐：App 的启动门槛等的是 core.status，
   * 而事件扇出只在「变化」时发生——core 早已 ready 的情况下手机永远等不到首帧，
   * 会卡在「核心服务启动中」。
   */
  pushInitialEventsTo: (server: RpcServerHandle) => void;
}

export class RemoteHub {
  readonly #deps: RemoteHubDeps;
  readonly pairing: PairingService;
  /** 远程推送（APNs）：token 登记 + 授权请求触发 push.request + 结果处理。 */
  readonly push: RemotePushService;
  #relay: RelayClientLike | null = null;
  #anchorState: RemoteAnchorState = 'off';
  #anchorReason: string | undefined;
  /** 拆连接期间屏蔽 close() 的 'off' 回调，避免终态前多发布一帧。 */
  #suppressRelayState = false;
  readonly #endpoints = new Map<string, Endpoint>();
  /** 合流缓冲：`${event}:${runId}` → 最新 payload（保留最新，定时冲刷）。 */
  readonly #coalesced = new Map<string, { name: RpcEventName; payload: unknown }>();
  #coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  /** viewer_left 宽限期定时器：did → timer。入站帧或实际清理时移除。 */
  readonly #pendingLeftCleanup = new Map<string, ReturnType<typeof setTimeout>>();
  /** 按需连接的驻留定时器（到点重估，仍无人用即断开）。 */
  #lingerTimer: ReturnType<typeof setTimeout> | null = null;
  /** 配对码过期定时器（到点重估：窗口结束且无设备 → 断开）。 */
  #offerTimer: ReturnType<typeof setTimeout> | null = null;
  #unsubscribers: Array<() => void> = [];
  #closed = false;

  constructor(deps: RemoteHubDeps) {
    this.#deps = deps;
    this.pairing = new PairingService({
      db: deps.db,
      secrets: deps.secrets,
      clock: deps.clock,
      logger: deps.logger,
      events: deps.events,
      audit: deps.audit,
    });
    this.push = new RemotePushService({
      db: deps.db,
      clock: deps.clock,
      logger: deps.logger,
      events: deps.events,
      send: (deviceId, request) => this.#sendPushRequest(deviceId, request),
    });
  }

  /** 启动 / 重配（start.ts 在 ready 后调用；设置变化后也调用）。 */
  start(): void {
    this.#unsubscribers.push(this.push.start());
    this.#unsubscribers.push(
      this.#deps.events.on('settings.changed', () => {
        this.#scheduleSync();
      }),
    );
    for (const name of RPC_EVENT_NAMES) {
      if (REMOTE_BLOCKED_DRAFT_EVENTS.has(name)) continue;
      this.#unsubscribers.push(
        this.#deps.events.on(name, (payload) => {
          this.#fanOut(name, payload);
        }),
      );
    }
    this.#scheduleSync();
  }

  /**
   * 兜底调度 syncConfig（审查修复 P0）：headless 二次启动时 DB 里 remoteEnabled
   * 已是 true，start() 在 createCoreServices 内部被调——此时宿主的
   * relayClientFactory 目标（DirectRelayServer）尚未就绪，工厂 throw 会变成
   * unhandledRejection 直接崩进程（宿主随后会显式 syncConfig 补建连接，功能自愈）。
   */
  #scheduleSync(): void {
    void this.syncConfig().catch((error) => {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'remote: syncConfig failed (will retry on next host sync)',
      );
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    for (const unsubscribe of this.#unsubscribers) unsubscribe();
    this.#unsubscribers = [];
    this.#relay?.close();
    this.#relay = null;
    for (const timer of this.#pendingLeftCleanup.values()) clearTimeout(timer);
    this.#pendingLeftCleanup.clear();
    this.#cancelLinger();
    this.#cancelOfferTimer();
    for (const endpoint of this.#endpoints.values()) await this.#dropEndpoint(endpoint.deviceId);
    if (this.#coalesceTimer !== null) {
      clearTimeout(this.#coalesceTimer);
      this.#coalesceTimer = null;
    }
  }

  /**
   * 读设置 + 按需连接策略，建立 / 保持 / 断开 anchor 连接。连接只在「有用」时
   * 存在：① 有未过期配对码（连接手机开窗，手机随时可能扫码）；② 有已配对设备
   * 在线；③ 存在未撤销的已配对设备（手机可能随时重连——常驻连接，不再让手机
   * 失联后无法唤醒桌面）；④ 旧语义的驻留窗（无已配对设备时兼容保留）。仅打开
   * 开关且无已配对设备不建立连接。
   */
  async syncConfig(): Promise<void> {
    await this.#evaluateRelay();
  }

  async #evaluateRelay(): Promise<void> {
    if (this.#closed) return;
    const settings = await this.#deps.settings.get();
    if (!settings.remoteEnabled) {
      await this.#dropRelay('off');
      return;
    }
    if (
      this.#endpoints.size > 0 ||
      this.pairing.hasActiveOffer() ||
      (await this.pairing.hasPairedDevices()) ||
      this.#deps.alwaysOn === true
    ) {
      this.#cancelLinger();
      await this.#ensureRelayConnection();
      return;
    }
    if (this.#relay === null) {
      await this.#setAnchorState('idle');
      return;
    }
    // 连着但已无人要用：驻留窗内保持现状（手机重连 / done→hello 自举都落在窗里），
    // 到点仍无人用即断开。
    if (this.#lingerTimer === null) this.#startLinger();
  }

  /** 确保中转客户端存在且指向当前配置地址（原 syncConfig 建连段）。 */
  async #ensureRelayConnection(): Promise<void> {
    const settings = await this.#deps.settings.get();
    // 存储值不合法时回退默认并留痕（审查修复：原先 .catch 静默吞掉，配置坏了
    // 只会表现为「连的不是我以为的地址」）。
    const parsedUrl = relayEndpointSchema.safeParse(settings.remoteRelayUrl);
    if (!parsedUrl.success) {
      this.#deps.logger.warn(
        { stored: settings.remoteRelayUrl, fallback: DEFAULT_RELAY_URL },
        'remote: 存储的中转地址不合法，回退默认值',
      );
    }
    const relayUrl = parsedUrl.success ? parsedUrl.data : DEFAULT_RELAY_URL;
    const sessionId = await this.pairing.sessionUlid();
    if (this.#relay !== null) {
      // 地址没变就不折腾；变了先断（close 会回 off，connect 走 connecting→online）。
      if (this.#relay.url.startsWith(`${relayUrl.replace(/\/+$/, '')}/`)) {
        // 但 error 态（退避重连等待中）例外：此刻连接正被需要（配对码窗口 /
        // 设备在线），等退避到点最长 5 分钟手机会白等——立即拨号（幂等，
        // connect 成功后退避重置 1s）。
        if (this.#relay.state === 'error') this.#relay.connect();
        return;
      }
      this.#relay.close();
      this.#relay = null;
    }
    const relay =
      this.#deps.relayClientFactory !== undefined
        ? this.#deps.relayClientFactory({
            relayUrl,
            sessionId,
            clock: this.#deps.clock,
            logger: this.#deps.logger,
            onStateChange: (state, reason) =>
              this.#setAnchorState(state, reason).catch((error: unknown) => {
                this.#deps.logger.warn(
                  { error: error instanceof Error ? error.message : String(error) },
                  'relay state change failed',
                );
              }),
            onFrame: (envelope) =>
              this.#onRelayFrame(envelope).catch((error: unknown) => {
                this.#deps.logger.warn(
                  { error: error instanceof Error ? error.message : String(error) },
                  'relay frame dispatch failed',
                );
              }),
          })
        : new RelayClient({
            relayUrl,
            sessionId,
            clock: this.#deps.clock,
            logger: this.#deps.logger,
            onStateChange: (state, reason) =>
              this.#setAnchorState(state, reason).catch((error: unknown) => {
                this.#deps.logger.warn(
                  { error: error instanceof Error ? error.message : String(error) },
                  'relay state change failed',
                );
              }),
            onFrame: (envelope) =>
              this.#onRelayFrame(envelope).catch((error: unknown) => {
                this.#deps.logger.warn(
                  { error: error instanceof Error ? error.message : String(error) },
                  'relay frame dispatch failed',
                );
              }),
          });
    this.#relay = relay;
    relay.connect();
  }

  /** 拆掉中转连接与所有端点（开关关 → 'off'；按需策略下无人用 → 'idle'）。 */
  async #dropRelay(state: RemoteAnchorState): Promise<void> {
    this.#cancelLinger();
    const relay = this.#relay;
    this.#relay = null;
    // close() 会同步回调 'off'：屏蔽掉，终态一次到位（否则 off→idle 两帧，
    // 设置页状态文案闪一下）。
    this.#suppressRelayState = true;
    try {
      relay?.close();
    } finally {
      this.#suppressRelayState = false;
    }
    for (const timer of this.#pendingLeftCleanup.values()) clearTimeout(timer);
    this.#pendingLeftCleanup.clear();
    for (const endpoint of this.#endpoints.values()) await this.#dropEndpoint(endpoint.deviceId);
    await this.#setAnchorState(state);
  }

  #startLinger(): void {
    this.#lingerTimer = setTimeout(() => {
      this.#lingerTimer = null;
      // 到点仍无人用（无码、无在线设备、无已配对设备）即拆；期间来了码 / 设备则
      // 重估走建连分支。不能回到 evaluate 的「再驻留一次」分支，否则无人用也会
      // 无限续期。
      void (async () => {
        if (
          this.#endpoints.size > 0 ||
          this.pairing.hasActiveOffer() ||
          (await this.pairing.hasPairedDevices())
        ) {
          await this.#evaluateRelay();
          return;
        }
        await this.#dropRelay('idle');
      })().catch((error) => {
        this.#deps.logger.warn({ error }, 'relay linger cleanup failed');
      });
    }, RELAY_IDLE_LINGER_MS);
    // 纯内存重估定时器：不该拖住进程退出。
    this.#lingerTimer.unref?.();
  }

  #cancelLinger(): void {
    if (this.#lingerTimer !== null) {
      clearTimeout(this.#lingerTimer);
      this.#lingerTimer = null;
    }
  }

  #armOfferTimer(expiresAt: number): void {
    this.#cancelOfferTimer();
    const delay = Math.max(0, expiresAt - this.#deps.clock.now());
    this.#offerTimer = setTimeout(() => {
      this.#offerTimer = null;
      // 配对码窗口结束：无设备在线即断开（有设备走端点/驻留路径，不受影响）。
      // 重估后补发状态：常驻连接（已配对设备 / alwaysOn）状态不变，但
      // hasActiveOffer 已由 true → false，休眠抑制与托盘需要这一帧。
      void this.#evaluateRelay()
        .then(() => this.#publishAnchorState())
        .catch((error) => {
          this.#deps.logger.warn({ error }, 'relay offer timer evaluation failed');
        });
    }, delay);
    this.#offerTimer.unref?.();
  }

  #cancelOfferTimer(): void {
    if (this.#offerTimer !== null) {
      clearTimeout(this.#offerTimer);
      this.#offerTimer = null;
    }
  }

  // --- remote.* RPC handlers（bindings.ts 委托到这里）--------------------------

  async status(): Promise<RemoteStatusOutput> {
    const settings = await this.#deps.settings.get();
    const onlineDeviceIds = [...this.#endpoints.keys()];
    return {
      enabled: settings.remoteEnabled,
      relayUrl: settings.remoteRelayUrl,
      anchor: this.#anchorState,
      ...(this.#anchorReason !== undefined ? { anchorReason: this.#anchorReason } : {}),
      sessionId: settings.remoteEnabled ? await this.pairing.sessionUlid() : null,
      onlineDeviceIds,
      hasActiveOffer: this.pairing.hasActiveOffer(),
      pendingPairing: this.pairing.pendingRequests(),
    };
  }

  async createPairing(): Promise<PairingOffer> {
    const settings = await this.#deps.settings.get();
    if (!settings.remoteEnabled) {
      throw new AppError('INVALID_STATE', '远程遥控未开启（先打开总开关）');
    }
    const offer = await this.pairing.createOffer(settings.remoteRelayUrl);
    // 按需连接：配对码窗口开启才算「有用」，此刻才去连中转（手机随时可能扫码）。
    this.#armOfferTimer(offer.expiresAt);
    await this.#evaluateRelay();
    // 已有常驻连接时状态不变，但 hasActiveOffer 已翻转，补发一帧。
    await this.#publishAnchorState();
    return offer;
  }

  async confirmPairing(
    requestId: string,
    accept: boolean,
  ): Promise<
    { status: 'paired'; device: PairedDevice } | { status: 'declined' } | { status: 'gone' }
  > {
    // 与 createPairing 对称的门槛（审查修复）：开关关着时回执帧必无处可发
    //（relay 已按需拆线），确认只会登记出手机永远收不到 done 的设备行。
    if (!(await this.#deps.settings.get()).remoteEnabled) {
      throw new AppError('INVALID_STATE', '远程遥控未开启（先打开总开关）');
    }
    const outcome = await this.pairing.confirm(requestId, accept);
    for (const frames of outcome.frames) this.#sendOutcome(frames);
    if (outcome.status === 'paired' && outcome.device !== undefined) {
      // 配对码已消耗但手机的 hello 还在路上：重估会进驻留窗（而非立刻断开），
      // 覆盖 done → hello 的自举间隙。
      this.#cancelOfferTimer();
      await this.#evaluateRelay();
      // 配对码 consumed：常驻连接状态不变时也要把 hasActiveOffer → false 推出去。
      await this.#publishAnchorState();
      return { status: 'paired', device: outcome.device };
    }
    if (outcome.status === 'declined') return { status: 'declined' };
    return { status: 'gone' };
  }

  async revokeDevice(deviceId: string): Promise<PairedDevice> {
    const device = await this.pairing.revoke(deviceId);
    // 解绑即清该设备的推送登记与在途待决（token 不再使用，避免残留）。
    await this.push.clearForDevice(deviceId);
    const endpoint = this.#endpoints.get(deviceId);
    if (endpoint !== undefined) {
      // 先发密文 kick（设备侧知道原因并自行断开），再清端点。
      this.#sendTo(endpoint, 'kick', { reason: 'revoked' } satisfies { reason: 'revoked' });
      await this.#dropEndpoint(deviceId);
    }
    // 撤销最后一台设备后常驻条件消失：重估回落 idle 语义（无设备离线时也走
    // 驻留窗 → 到点断开）。有设备在线时 dropEndpoint 已重估过，这里幂等。
    await this.#evaluateRelay();
    await this.#publishAnchorState();
    return device;
  }

  async devices(): Promise<{ devices: PairedDevice[] }> {
    return { devices: await this.pairing.listDevices((deviceId) => this.#endpoints.has(deviceId)) };
  }

  /**
   * `remote.registerPushToken`：手机端（已配对设备端点）上报 APNs device token，
   * 绑定到当前调用的端点设备（不信入参 / 拒绝本机调用）。
   */
  async registerPushToken(input: RemotePushTokenRegistration): Promise<{ ok: true }> {
    const deviceId = currentRemoteDeviceId();
    if (deviceId === null) {
      throw new AppError('INVALID_STATE', '仅已配对设备可上报推送 token');
    }
    await this.push.registerToken(deviceId, input);
    return { ok: true as const };
  }

  /**
   * 出站 `push.request` 帧（明文 `data`，仅 anchor → 中转）：中转不在线时返回 false
   * （不发），由 RemotePushService 记日志跳过；不抛错、不影响主流程。
   */
  async #sendPushRequest(deviceId: string, request: RelayPushRequest): Promise<boolean> {
    if (this.#closed || this.#relay === null || this.#relay.state !== 'online') return false;
    const sid = await this.pairing.sessionUlid();
    // await 期间中转可能已断：再确认一次。
    if (this.#closed || this.#relay === null || this.#relay.state !== 'online') return false;
    const envelope: RelayEnvelope = {
      v: RELAY_PROTOCOL_VERSION,
      sid,
      type: 'push.request',
      did: deviceId,
      n: 0,
      data: request,
    };
    this.#relay.send(envelope);
    return true;
  }

  async configGet(): Promise<{ enabled: boolean; relayUrl: string }> {
    const settings = await this.#deps.settings.get();
    return { enabled: settings.remoteEnabled, relayUrl: settings.remoteRelayUrl };
  }

  async configSet(patch: { enabled?: boolean; relayUrl?: string }): Promise<{
    enabled: boolean;
    relayUrl: string;
  }> {
    const settings = await this.#deps.settings.update({
      ...(patch.enabled !== undefined ? { remoteEnabled: patch.enabled } : {}),
      ...(patch.relayUrl !== undefined ? { remoteRelayUrl: patch.relayUrl } : {}),
    });
    void this.syncConfig();
    return { enabled: settings.remoteEnabled, relayUrl: settings.remoteRelayUrl };
  }

  // --- 中转帧入口（RelayClient.onFrame）---------------------------------------

  async #onRelayFrame(envelope: RelayEnvelope): Promise<void> {
    if (this.#closed || this.#relay === null) return;
    if (envelope.type === 'push.result') {
      // 中转对 push.request 的结果（明文 data）：清失效 token / 记日志，不抛错。
      const parsed = relayPushResultSchema.safeParse(envelope.data);
      if (parsed.success) await this.push.handleResult(parsed.data, envelope.did);
      return;
    }
    if (envelope.type === 'signal') {
      // viewer_left（WP6 加固，DO → anchor 定向）：设备断开，宽限后清端点——
      // 设备列表 / 托盘的在线状态不再虚高；宽限内的任何入站帧（重连的旧 socket
      // 迟到 close）会取消清理，见 #scheduleLeftCleanup。
      const info = envelope.info;
      if (info?.kind === 'viewer_left' && typeof info.did === 'string') {
        this.#scheduleLeftCleanup(info.did);
        return;
      }
      this.#deps.logger.debug({ info: info?.kind }, 'relay signal (anchor side)');
      return;
    }
    if (envelope.type === 'error') {
      this.#deps.logger.warn({ info: envelope.info?.kind }, 'relay error frame');
      return;
    }
    const did = envelope.did;
    if (did === undefined) return;
    if (envelope.type === 'pairing') {
      const payload = relayPairingPayloadSchema.safeParse(envelope.data);
      if (!payload.success) return;
      const outcome = this.pairing.handleRequest(envelope, payload.data);
      for (const frames of outcome.frames) this.#sendOutcome(frames);
      return;
    }
    if (envelope.type === 'rpc' || envelope.type === 'hello' || envelope.type === 'event') {
      await this.#deliverEncrypted(envelope, did);
      return;
    }
    // kick / pong / ping 不应到达 anchor（DO 处理或发给 viewer）。
  }

  /** 解密并投递 viewer → anchor 的密文帧（hello / rpc / event 回流）。 */
  async #deliverEncrypted(envelope: RelayEnvelope, did: string): Promise<void> {
    let endpoint = this.#endpoints.get(did);
    let replaced: Endpoint | null = null;
    if (endpoint !== undefined && envelope.type === 'hello') {
      // 重连自举（§4.4）：viewer 换 socket 后 hello 重来。先验证密钥仍在（撤销 →
      // kick），再重建端点并移植旧 codec 的双向计数（WP6 审查修复 P0/P1：出站
      // 续号——viewer 持久化的入站水位不会被打回归零的计数判成重放；入站窗口
      // 保留——同一条捕获的 hello 无法被不可信中转重放）。旧端点保持到 hello
      // 校验通过才关闭：重放与撤销都不会打断在途 RPC。viewer 密钥流整体重启
      // （桌面重启 / 重装，无旧 codec 可移植）由 viewer 侧入站窗口每连接重建兜底。
      const keys = await this.pairing.deviceKeys(did);
      if (keys === null) {
        // 配对被撤销 / 密钥已清：踢掉旧端点。
        this.#sendTo(endpoint, 'kick', { reason: 'auth_failed' });
        await this.#dropEndpoint(did);
        return;
      }
      replaced = endpoint;
      endpoint = await this.#createEndpoint(did, keys);
      endpoint.codec.adoptCountersFrom(replaced.codec);
    } else if (endpoint === undefined) {
      if (envelope.type !== 'hello') return; // 未自举先说话：忽略
      const keys = await this.pairing.deviceKeys(did);
      if (keys === null) {
        // 未配对 / 已撤销的设备发来密文帧 → 无从解密，忽略（DO 侧它仍在会话里，
        // 若其行为异常会触发限流；设备侧拿不到任何明文）。
        this.#deps.logger.warn({ did }, 'remote: frame from unknown device ignored');
        return;
      }
      endpoint = await this.#createEndpoint(did, keys);
    }
    let opened: { complete: boolean; payload?: unknown };
    try {
      opened = endpoint.codec.open(envelope);
    } catch (error) {
      if (error instanceof RelayProtocolError) {
        this.#deps.logger.warn({ did, code: error.code }, 'remote frame rejected');
        if (error.code === 'AUTH_FAILED') {
          this.#sendTo(endpoint, 'kick', { reason: 'auth_failed' });
          await this.#dropEndpoint(did);
        }
        this.#closeReplaced(replaced);
        return;
      }
      throw error;
    }
    // 该设备有能通过校验的新帧即视为活着：取消 viewer_left 的待清理（重连竞态
    // 保护）。放在解密成功之后（审查修复）：中转伪造的带 did 垃圾帧不应为僵尸
    // 端点无限续命。
    const pendingCleanup = this.#pendingLeftCleanup.get(did);
    if (pendingCleanup !== undefined) {
      clearTimeout(pendingCleanup);
      this.#pendingLeftCleanup.delete(did);
    }
    if (!opened.complete) {
      this.#closeReplaced(replaced);
      return;
    }
    if (envelope.type === 'hello') {
      const hello = relayHelloPayloadSchema.safeParse(opened.payload);
      if (!hello.success) {
        this.#closeReplaced(replaced);
        return;
      }
      const verdict = await this.pairing.verifyReconnect(did, hello.data.token);
      if (!verdict.ok) {
        this.#sendTo(endpoint, 'kick', { reason: verdict.reason });
        await this.#dropEndpoint(did);
        this.#closeReplaced(replaced);
        return;
      }
      this.#closeReplaced(replaced);
      // 同一设备的新连接（页面 reload / 重连）替换旧端点：旧连接的语音模式归属
      // 一并释放；仍在语音模式里的页面会在重连成功（onConnected）后重新置真。
      if (replaced !== null) this.#deps.releaseVoiceMode(remoteConnectionId(did));
      // 状态快照先行（本地通道绑定同款契约）：App 等 core.status 才开始加载数据。
      this.#deps.pushInitialEventsTo(endpoint.server);
      this.#deps.events.emit('remote.deviceChanged', {
        change: 'online',
        device: { ...verdict.device, online: true },
      });
      await this.#publishAnchorState();
      return;
    }
    this.#closeReplaced(replaced);
    // rpc / event 回流：直接喂该端点的 birpc server。
    endpoint.onData?.(opened.payload);
  }

  /** hello 重自举收尾：关闭被替换的旧端点（已关闭的 birpc 再关会抛，吞掉）。 */
  #closeReplaced(replaced: Endpoint | null): void {
    if (replaced === null) return;
    try {
      replaced.server.close();
    } catch {
      // 关闭中的 birpc 再关会抛，忽略。
    }
  }

  // --- 端点生命周期 ------------------------------------------------------------

  async #createEndpoint(deviceId: string, keys: SessionKeys): Promise<Endpoint> {
    const sid = await this.pairing.sessionUlid();
    const codec = new FrameCodec(keys, sid, 'anchor');
    const endpoint: Endpoint = {
      deviceId,
      codec,
      server: null as never,
      onData: null,
      transport: {
        post: (data) => {
          // birpc v4：请求 `{t:'q', i:<nanoid>}` / 响应 `{t:'s', i}`；rid 透传到
          // envelope 供观测（中转不读）。
          const raw = data as { i?: unknown };
          const rid = typeof raw.i === 'string' && raw.i.length > 0 ? raw.i : undefined;
          this.#sendTo(endpoint, 'rpc', data, rid);
        },
        onData: (handler) => {
          endpoint.onData = handler;
          return () => {
            if (endpoint.onData === handler) endpoint.onData = null;
          };
        },
        close: async () => this.#dropEndpoint(deviceId),
      },
    };
    // 同一份 handlers，包一层远程来源标记（审计带 remote:{deviceId}，§5.3）。
    // 测试缝只注册本机（审查修复）：远程端点的方法表里不该出现 remote.testInjectPairing。
    const methods: Record<string, RpcMethodSpec> = {};
    for (const [name, spec] of Object.entries(this.#deps.appMethods())) {
      if (LOCAL_ONLY_METHODS.has(name)) continue;
      if (REMOTE_BLOCKED_DRAFT_METHODS.has(name)) {
        methods[name] = {
          ...spec,
          handle: () => {
            throw remoteDraftBlockedError();
          },
        };
        continue;
      }
      methods[name] = {
        ...spec,
        handle: (input) => withRemoteSource(deviceId, () => spec.handle(input)),
      };
    }
    // D119/D120：配对端点的客户端身份恒等于已认证 deviceId；presence、草稿、
    // 消息与审批归属都不接受自报的其它 id。
    const boundMethods = withClientIdentityBinding(methods, {
      boundClientId: deviceId,
      bindClient: () => {
        // 已认证 deviceId 不可更换。
      },
    });
    endpoint.server = createRpcServer({
      transport: endpoint.transport,
      methods: withConnectionScope(boundMethods, remoteConnectionId(deviceId)),
      onError: (method, error) => {
        this.#deps.logger.warn({ did: deviceId, method, code: error.code }, 'remote rpc failed');
      },
    });
    this.#endpoints.set(deviceId, endpoint);
    // 端点建立即「有用」：取消驻留窗（设备回来了就不拆连接）。
    if (!this.#closed) await this.#evaluateRelay();
    return endpoint;
  }

  async #dropEndpoint(deviceId: string): Promise<void> {
    const endpoint = this.#endpoints.get(deviceId);
    if (endpoint === undefined) return;
    this.#endpoints.delete(deviceId);
    this.#deps.presence.leave({ clientId: deviceId });
    this.#deps.releaseDrafts(deviceId);
    this.#deps.releaseVoiceMode(remoteConnectionId(deviceId));
    try {
      endpoint.server.close();
    } catch {
      // 关闭中的 birpc 再关会抛，忽略。
    }
    const device = await this.pairing.deviceView(deviceId);
    if (device !== null) {
      this.#deps.events.emit('remote.deviceChanged', {
        change: 'offline',
        device: { ...device, online: false },
      });
    }
    await this.#publishAnchorState();
    // 最后一个端点也没了且连接还在 → 重估（多半进驻留窗，到点仍无人用即断开）。
    // relay 为 null（拆连接途中）时不再递归重估。
    if (!this.#closed && this.#relay !== null) await this.#evaluateRelay();
  }

  // --- 出站帧 ------------------------------------------------------------------

  #sendTo(endpoint: Endpoint, type: 'rpc' | 'kick', payload: unknown, rid?: string): void {
    if (this.#relay === null || this.#relay.state !== 'online') return;
    let frames: RelayEnvelope[];
    try {
      frames = endpoint.codec.seal(type, payload, {
        did: endpoint.deviceId,
        ...(rid !== undefined ? { rid } : {}),
      });
    } catch (error) {
      this.#deps.logger.warn(
        { did: endpoint.deviceId, error: String(error) },
        'remote seal failed',
      );
      return;
    }
    this.#relay.sendAll(frames);
  }

  #sendOutcome(frames: PairingOutcomeFrames): void {
    if (this.#relay === null || this.#relay.state !== 'online') {
      // 设备已登记但 accept/done 送不出去：遥控端会停在等待态。必须留痕——桌面
      // 提示「配对成功」与手机实际状态在这里分叉，日志是唯一线索。
      this.#deps.logger.warn(
        { did: frames.deviceId, relay: this.#relay?.state ?? 'none' },
        'remote: 配对回执帧未送达（中转不在线）',
      );
      return;
    }
    this.#relay.sendAll(frames.plaintext);
    if (frames.sealed.length > 0) {
      // done 帧按目标设备新密钥直接发（不经过端点表——端点在 hello 后才建立）。
      this.#relay.sendAll(frames.sealed);
    }
  }

  // --- 事件扇出与合流（§4.2）---------------------------------------------------

  #fanOut(name: RpcEventName, payload: unknown): void {
    if (REMOTE_BLOCKED_DRAFT_EVENTS.has(name)) return;
    if (this.#endpoints.size === 0 || this.#relay === null || this.#relay.state !== 'online') {
      return;
    }
    if (!COALESCED_EVENTS.has(name)) {
      this.#broadcast(name, payload);
      return;
    }
    const discriminator =
      typeof payload === 'object' && payload !== null && 'runId' in payload
        ? String((payload as { runId: unknown }).runId)
        : '';
    const key = `${name}:${discriminator}`;
    const previous = this.#coalesced.get(key);
    // run.progress 的状态句（narration）不能被紧随其后的 toolName 帧顶掉。
    const merged =
      name === 'run.progress' && previous !== undefined
        ? mergeCoalescedRunProgress(previous.payload, payload)
        : payload;
    this.#coalesced.set(key, { name, payload: merged });
    if (this.#coalesceTimer === null) {
      this.#coalesceTimer = setTimeout(() => {
        this.#coalesceTimer = null;
        this.#flushCoalesced();
      }, COALESCE_FLUSH_MS);
    }
  }

  #flushCoalesced(): void {
    const pending = [...this.#coalesced.values()];
    this.#coalesced.clear();
    for (const { name, payload } of pending) this.#broadcast(name, payload);
  }

  /** viewer_left 后的宽限清理：到点仍无该 did 的入站帧才真正清端点。 */
  #scheduleLeftCleanup(deviceId: string): void {
    if (this.#closed || !this.#endpoints.has(deviceId)) return;
    const existing = this.#pendingLeftCleanup.get(deviceId);
    if (existing !== undefined) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.#pendingLeftCleanup.delete(deviceId);
      void (async () => {
        if (this.#endpoints.has(deviceId)) await this.#dropEndpoint(deviceId);
      })().catch((error) => {
        this.#deps.logger.warn({ error, deviceId }, 'relay viewer-left cleanup failed');
      });
    }, VIEWER_LEFT_GRACE_MS);
    this.#pendingLeftCleanup.set(deviceId, timer);
  }

  #broadcast(name: RpcEventName, payload: unknown): void {
    if (this.#relay === null || this.#relay.state !== 'online') return;
    for (const endpoint of this.#endpoints.values()) {
      // E2E 按设备加密（WP6 修订）：每个端点独立封帧并带目标 did，DO 侧按 did
      // 定向——密文广播给「错的」设备只会解密失败，还会污染对端入站流。
      try {
        const frames = endpoint.codec.seal('event', { name, payload }, { did: endpoint.deviceId });
        this.#relay.sendAll(frames);
      } catch (error) {
        // 单端点封帧失败（如超 8MB 事件）只丢该端点的这一条（审查修复：原先未
        // 捕获，会被 EventBus 的 emit 吞掉，所有遥控端静默丢事件、零日志）。
        this.#deps.logger.warn(
          { did: endpoint.deviceId, event: name, error: String(error) },
          'remote event seal failed',
        );
      }
    }
  }

  // --- 状态发布 ----------------------------------------------------------------

  async #setAnchorState(state: RemoteAnchorState, reason?: string): Promise<void> {
    if (this.#suppressRelayState) return;
    // 按需策略下重估变频繁，同状态同原因不重复广播（error 同因重试同样算重复）。
    if (this.#anchorState === state && this.#anchorReason === reason) return;
    this.#anchorState = state;
    this.#anchorReason = reason;
    await this.#publishAnchorState();
  }

  async #publishAnchorState(): Promise<void> {
    const payload = {
      state: this.#anchorState,
      ...(this.#anchorReason !== undefined ? { reason: this.#anchorReason } : {}),
      onlineDevices: this.#endpoints.size,
      hasActiveOffer: this.pairing.hasActiveOffer(),
    };
    this.#deps.events.emit('remote.anchorState', payload);
    // 托盘（端口 B）：同一时刻的多带 enabled 的副本（platformEventSchemas）。
    this.#deps.events.emit('platform.remoteState', {
      ...payload,
      enabled: (await this.#deps.settings.get()).remoteEnabled,
    });
  }

  /**
   * 系统唤醒后调用（power.resume）：休眠可能让中转连接/Socket 失效或退避定时器
   * 尚未到点；按当前配置重估并立即尝试重连，手机重连回来时无需人工干预。
   */
  async resume(): Promise<void> {
    if (this.#closed) return;
    const settings = await this.#deps.settings.get();
    if (!settings.remoteEnabled) return;
    await this.#evaluateRelay();
    const relay = this.#relay;
    if (relay !== null && relay.state !== 'online') relay.reconnectNow?.();
  }

  /** 测试 / 诊断：当前端点表。 */
  endpointIds(): string[] {
    return [...this.#endpoints.keys()];
  }
}
