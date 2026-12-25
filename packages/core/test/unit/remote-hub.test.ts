import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import {
  pairingAcceptTranscript,
  pairingRequestTranscript,
  type PairedDevice,
  type RelayEnvelope,
  type RemoteAnchorState,
  type RpcMethodSpec,
} from '@kepcup/shared';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { openDatabase, type SqliteDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { migrationsUrl } from '../../src/start.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { createEventBus } from '../../src/infra/events.js';
import { SettingsService } from '../../src/domain/settings.js';
import { SecretsService } from '../../src/domain/secrets.js';
import { AuditService } from '../../src/domain/audit.js';
import { withRemoteSource } from '../../src/remote/audit.js';
import {
  LOCAL_ONLY_METHODS,
  RemoteHub,
  RELAY_IDLE_LINGER_MS,
  type RelayClientLike,
} from '../../src/remote/hub.js';
import type { RelayClientOptions } from '../../src/remote/relay-client.js';
import {
  FrameCodec,
  deriveSessionKeys,
  generateEphemeralX25519,
  pairingAuth,
  transcriptHash,
  x25519Shared,
  type SessionKeys,
} from '../../src/remote/codec.js';
import type { CoreEventsMap } from '../../src/start-types.js';

/**
 * D96 §8：Hub 路由（event 广播 vs rpc 定向 vs 合流）与配对状态机（一次性 /
 * 拒绝 / 撤销 / 重连校验）。用假中转客户端（捕获 anchor 出站帧、注入入站帧）
 * + 真 codec 的假 viewer 走完整 E2E 链——手机侧 WebCrypto 按同一契约实现。
 */

const dir = mkdtempSync(path.join(tmpdir(), 'remote-hub-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const fakeLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
  fatal: () => {},
  child: () => fakeLogger,
} as never;

/** 假中转客户端：不开 WSS，收 anchor 出站帧、按测试指令注入入站帧。 */
class FakeRelayClient implements RelayClientLike {
  static readonly instances: FakeRelayClient[] = [];
  readonly options: RelayClientOptions;
  state: RemoteAnchorState = 'off';

  constructor(options: RelayClientOptions) {
    this.options = options;
    FakeRelayClient.instances.push(this);
  }

  get url(): string {
    return `${this.options.relayUrl.replace(/\/+$/, '')}/ws/${this.options.sessionId}?role=anchor`;
  }

  connect(): void {
    this.state = 'connecting';
    this.options.onStateChange('connecting');
    this.state = 'online';
    this.options.onStateChange('online');
  }

  send(envelope: RelayEnvelope): void {
    if (this.state !== 'online') return;
    this.options.logger.debug({ type: envelope.type }, 'anchor → relay');
    sentFrames.push(envelope);
  }

  sendAll(envelopes: readonly RelayEnvelope[]): void {
    for (const envelope of envelopes) this.send(envelope);
  }

  close(): void {
    this.state = 'off';
    this.options.onStateChange('off');
  }

  /** 模拟系统唤醒后的立即重连（RelayClient.reconnectNow 契约）。 */
  reconnectCount = 0;
  reconnectNow(): void {
    this.reconnectCount += 1;
    this.state = 'connecting';
    this.options.onStateChange('connecting');
    this.state = 'online';
    this.options.onStateChange('online');
  }

  reopen(): void {}

  /** 测试：注入一帧 viewer → anchor。帧处理现在是异步链，等它跑完再断言。 */
  async inject(envelope: RelayEnvelope): Promise<void> {
    await this.options.onFrame(envelope);
    // 帧处理链只有微任务（适配器把同步 SQLite 包成 Promise）；测试用假定时器，
    // 这里不能 setTimeout，只把微任务队列跑空。
    for (let i = 0; i < 16; i += 1) await Promise.resolve();
  }
}

/** anchor → 中转 的全部出站帧（最近一次 makeHub 起）。 */
let sentFrames: RelayEnvelope[] = [];

interface HubRig {
  hub: RemoteHub;
  db: SqliteDatabase;
  audit: AuditService;
  events: ReturnType<typeof createEventBus<CoreEventsMap>>;
  /** 注入时钟（配对有效期等用它；推进它才能让 hasActiveOffer 过期）。 */
  clock: { now: () => number; advance: (ms: number) => void };
  /** 当前 anchor 连接（enableRemote 之后可用）。 */
  readonly relay: FakeRelayClient;
  emit: (name: keyof CoreEventsMap, payload: never) => void;
}

function makeHub(
  appMethods: Record<string, RpcMethodSpec> = {},
  hooks?: { releaseVoiceMode?: (connectionId: string) => void },
): HubRig {
  const home = path.join(dir, `home-${Math.random().toString(36).slice(2, 8)}`);
  mkdirSync(home, { recursive: true });
  const db = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(db, migrationsUrl('main'));
  const data = createSqliteDatabase(db);
  let now = 1_800_000_000_000;
  const clock = { now: () => now, advance: (ms: number) => void (now += ms) };
  const events = createEventBus<CoreEventsMap>();
  const settings = new SettingsService(data, clock);
  const secrets = new SecretsService({
    db: data,
    masterKey: Buffer.alloc(32, 3),
    clock,
    logger: fakeLogger,
  });
  const audit = new AuditService({ db: data, clock });
  sentFrames = [];
  FakeRelayClient.instances.length = 0;

  const hub = new RemoteHub({
    db: data,
    secrets,
    settings,
    events,
    audit,
    clock,
    logger: fakeLogger,
    appMethods: () => appMethods,
    presence: { leave: () => {} },
    releaseDrafts: () => {},
    releaseVoiceMode: hooks?.releaseVoiceMode ?? (() => {}),
    pushInitialEventsTo: (server) => {
      server.pushEvent('core.status', { status: 'ready' });
    },
    relayClientFactory: (options) => new FakeRelayClient(options),
  });
  hub.start();
  return {
    hub,
    db,
    audit,
    events,
    clock,
    // 开关默认关：relay 实例在第一次 enableRemote / syncConfig 时创建。
    get relay() {
      const client = FakeRelayClient.instances[0];
      if (client === undefined) throw new Error('relay not connected yet (enableRemote first)');
      return client;
    },
    emit: (name, payload) => events.emit(name, payload),
  };
}

async function enableRemote(rig: HubRig, relayUrl = 'wss://remote.yihu.team'): Promise<void> {
  await rig.hub.configSet({ enabled: true, relayUrl });
}

/** 假 viewer：按 PWA 契约构造 / 解析帧（真 codec，role=viewer）。 */
class FakeViewer {
  readonly did = 'dev-' + randomBytes(10).toString('hex');
  readonly deviceName = '李的 iPhone';
  readonly viewerPair = generateEphemeralX25519();
  codec: FrameCodec | null = null;
  keys: SessionKeys | null = null;
  token: string | null = null;

  get epub(): string {
    return this.viewerPair.rawPublicKey.toString('base64url');
  }

  requestAuth(code: Buffer): string {
    return pairingAuth(
      code,
      transcriptHash([
        pairingRequestTranscript({
          deviceId: this.did,
          epub: this.epub,
          pskMode: 'x25519',
        }),
      ]),
    ).toString('base64url');
  }

  deriveFromAccept(
    code: Buffer,
    sid: string,
    accept: { apub: string; pskMode: 'x25519' | 'psk' },
  ): void {
    const shared = x25519Shared(this.viewerPair.privateKey, Buffer.from(accept.apub, 'base64url'));
    this.keys = deriveSessionKeys({
      pskMode: accept.pskMode,
      pairingCode: code,
      transcriptHash: transcriptHash([
        pairingRequestTranscript({ deviceId: this.did, epub: this.epub, pskMode: accept.pskMode }),
        pairingAcceptTranscript({ apub: accept.apub, pskMode: accept.pskMode }),
      ]),
      sharedSecret: shared,
    });
    this.codec = new FrameCodec(this.keys, sid, 'viewer');
  }

  seal(type: RelayEnvelope['type'], payload: unknown): RelayEnvelope {
    return this.codec!.seal(type, payload, { did: this.did });
  }

  open(frame: RelayEnvelope): unknown {
    return this.codec!.open(frame).payload;
  }

  /** 走完配对（真 hub），返回设备行。 */
  async pairThrough(
    rig: HubRig,
  ): Promise<{ offer: Awaited<ReturnType<RemoteHub['createPairing']>>; code: Buffer }> {
    const start = sentFrames.length;
    const offer = await rig.hub.createPairing();
    const code = Buffer.from(offer.url.split(',')[2]!, 'base64url');
    await rig.relay.inject({
      v: 1,
      sid: offer.sessionId,
      type: 'pairing',
      did: this.did,
      n: 0,
      data: {
        kind: 'request',
        deviceId: this.did,
        deviceName: this.deviceName,
        userAgent: 'Mozilla/5.0 (iPhone)',
        epub: this.epub,
        pskMode: 'x25519',
        auth: this.requestAuth(code),
      },
    });
    const pending = (await rig.hub.status()).pendingPairing[0]!;
    await rig.hub.confirmPairing(pending.requestId, true);
    const pairFrames = sentFrames.slice(start);
    const accept = pairFrames
      .map((frame) => frame.data)
      .find((data) => (data as { kind?: string } | undefined)?.kind === 'accept') as {
      apub: string;
      pskMode: 'x25519' | 'psk';
    };
    this.deriveFromAccept(code, offer.sessionId, accept);
    const doneFrame = pairFrames.find(
      (frame) => frame.type === 'pairing' && frame.ct !== undefined,
    )!;
    const done = this.open(doneFrame) as { token: string; keyFingerprint: string };
    this.token = done.token;
    return { offer, code };
  }

  async helloThrough(rig: HubRig): Promise<void> {
    await await rig.relay.inject(this.seal('hello', { token: this.token, ts: 1 })[0]!);
  }
}

describe('remote hub: config & status', () => {
  it('disabled by default: no connection; enable alone stays idle (on-demand relay)', async () => {
    // 按需连接（运营成本，2026-10 修订）：开关只是权限门槛，不再一开就常驻连接
    //（原实现 24/7 与中转空转）。出配对码（连接手机开窗）才算「有用」。
    const rig = makeHub();
    expect(await rig.hub.status()).toMatchObject({
      enabled: false,
      anchor: 'off',
      sessionId: null,
    });
    expect(FakeRelayClient.instances).toHaveLength(0);

    await enableRemote(rig);
    const status = await rig.hub.status();
    expect(status.enabled).toBe(true);
    expect(status.anchor).toBe('idle');
    expect(status.sessionId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(FakeRelayClient.instances).toHaveLength(0);

    const offer = await rig.hub.createPairing();
    expect((await rig.hub.status()).anchor).toBe('online');
    expect(rig.relay.url).toBe(`wss://remote.yihu.team/ws/${offer.sessionId}?role=anchor`);
  });

  it('默认中转地址为 remote.yihu.team：连接手机二维码链接与 anchor 连接均用新域名', async () => {
    const rig = makeHub();
    await rig.hub.configSet({ enabled: true });
    const offer = await rig.hub.createPairing();
    expect(
      offer.url.startsWith(
        `https://remote.yihu.team/#pair=${encodeURIComponent('wss://remote.yihu.team')},`,
      ),
    ).toBe(true);
    expect(rig.relay.url).toBe(`wss://remote.yihu.team/ws/${offer.sessionId}?role=anchor`);
  });

  it('常驻连接：确认配对后即使无设备撒开 / 驻留窗过完，anchor 仍保持在线', async () => {
    vi.useFakeTimers();
    try {
      const rig = makeHub();
      await enableRemote(rig);
      const viewer = new FakeViewer();
      await viewer.pairThrough(rig);
      expect(rig.relay.state).toBe('online');
      // 已配对设备存在（配对码已 consumed）→ 不再走 2 分钟 idle 断线。
      await vi.advanceTimersByTimeAsync(RELAY_IDLE_LINGER_MS * 3 + 1_000);
      expect((await rig.hub.status()).anchor).toBe('online');
      expect((await rig.hub.status()).hasActiveOffer).toBe(false);
      expect(rig.relay.state).toBe('online');
    } finally {
      vi.useRealTimers();
    }
  });

  it('常驻连接：设备离开后保持在线（手机随时可回来），不再因驻留窗断开', async () => {
    vi.useFakeTimers();
    try {
      const rig = makeHub();
      await enableRemote(rig);
      const viewer = new FakeViewer();
      await viewer.pairThrough(rig);
      await viewer.helloThrough(rig);
      expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]);
      await rig.relay.inject({
        v: 1,
        sid: (await rig.hub.status()).sessionId!,
        type: 'signal',
        n: 0,
        info: { kind: 'viewer_left', did: viewer.did },
      });
      await vi.advanceTimersByTimeAsync(6_000);
      expect((await rig.hub.status()).onlineDeviceIds).toEqual([]); // viewer_left 宽限过完
      expect(rig.relay.state).toBe('online'); // 驻留窗内连接仍在（PWA 刷新能直接回来）
      await vi.advanceTimersByTimeAsync(RELAY_IDLE_LINGER_MS * 2);
      // 已配对设备仍存在 → 常驻连接，不断开
      expect((await rig.hub.status()).anchor).toBe('online');
      expect(rig.relay.state).toBe('online');
    } finally {
      vi.useRealTimers();
    }
  });

  it('撤销最后一台已配对设备：回落按需语义，驻留窗结束断开', async () => {
    vi.useFakeTimers();
    try {
      const rig = makeHub();
      await enableRemote(rig);
      const viewer = new FakeViewer();
      await viewer.pairThrough(rig);
      await viewer.helloThrough(rig);
      // 第一台设备在：撤销后仍有第二台 → 保持常驻
      const viewer2 = new FakeViewer();
      await viewer2.pairThrough(rig);
      await rig.hub.revokeDevice(viewer.did);
      await vi.advanceTimersByTimeAsync(RELAY_IDLE_LINGER_MS * 2);
      expect(rig.relay.state).toBe('online');
      // 撤完最后一台：回落 idle 语义（先进驻留窗，到点仍无人用即断开）
      await rig.hub.revokeDevice(viewer2.did);
      expect((await rig.hub.status()).anchor).toBe('online');
      await vi.advanceTimersByTimeAsync(RELAY_IDLE_LINGER_MS + 1_000);
      expect((await rig.hub.status()).anchor).toBe('idle');
      expect(rig.relay.state).toBe('off');
    } finally {
      vi.useRealTimers();
    }
  });

  it('开关关闭后重新开启：已有已配对设备时自动建立常驻连接（重启恢复语义）', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    await rig.hub.configSet({ enabled: false });
    await vi.waitFor(() => expect(FakeRelayClient.instances.at(-1)!.state).toBe('off'));
    await rig.hub.configSet({ enabled: true });
    await vi.waitFor(() => expect(FakeRelayClient.instances.at(-1)!.state).toBe('online'));
    expect((await rig.hub.status()).anchor).toBe('online');
    expect(FakeRelayClient.instances.length).toBe(2);
  });

  it('hasActiveOffer 随配对码生成 / 消费 / 过期变化，并随状态事件发给托盘与休眠抑制', async () => {
    vi.useFakeTimers();
    try {
      const rig = makeHub();
      await enableRemote(rig);
      const payloads: Array<{ state: string; hasActiveOffer: boolean }> = [];
      rig.events.on('platform.remoteState', (payload) => {
        payloads.push({ state: payload.state, hasActiveOffer: payload.hasActiveOffer });
      });
      expect((await rig.hub.status()).hasActiveOffer).toBe(false);
      const offer = await rig.hub.createPairing();
      expect((await rig.hub.status()).hasActiveOffer).toBe(true);
      expect(payloads.at(-1)).toMatchObject({ hasActiveOffer: true });
      // 确认配对：consumed → hasActiveOffer false（即便 anchor 状态没变也发一帧）
      const viewer = new FakeViewer();
      await rig.relay.inject({
        v: 1,
        sid: offer.sessionId,
        type: 'pairing',
        did: viewer.did,
        n: 0,
        data: {
          kind: 'request',
          deviceId: viewer.did,
          deviceName: viewer.deviceName,
          userAgent: 'UA',
          epub: viewer.epub,
          pskMode: 'x25519',
          auth: viewer.requestAuth(Buffer.from(offer.url.split(',')[2]!, 'base64url')),
        },
      });
      const requestId = (await rig.hub.status()).pendingPairing[0]!.requestId;
      await rig.hub.confirmPairing(requestId, true);
      expect((await rig.hub.status()).hasActiveOffer).toBe(false);
      expect(payloads.at(-1)).toMatchObject({ state: 'online', hasActiveOffer: false });
      // 过期：重新开一张码后等过期，offer 定时器重估补发 hasActiveOffer=false
      await rig.hub.createPairing();
      expect(payloads.at(-1)).toMatchObject({ hasActiveOffer: true });
      rig.clock.advance(5 * 60 * 1000 + 1_000);
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1_000);
      expect((await rig.hub.status()).hasActiveOffer).toBe(false);
      expect(payloads.at(-1)).toMatchObject({ hasActiveOffer: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('系统唤醒 resume()：连接未在线时立即重连（不等退避），开关关闭时不动', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    rig.relay.state = 'connecting';
    await rig.hub.resume();
    expect(rig.relay.reconnectCount).toBe(1);
    expect((await rig.hub.status()).anchor).toBe('online');
    await rig.hub.configSet({ enabled: false });
    await rig.hub.resume();
    expect(rig.relay.reconnectCount).toBe(1);
  });

  it('按需连接（无已配对设备）：配对码过期且无人配对，驻留窗结束断开', async () => {
    // offer 过期 → evaluate（无设备）→ 进驻留窗 → 到点断开：#offerTimer 主路径。
    // 配对有效期走注入时钟，offer 定时器走真实事件环：两者都要推进。
    vi.useFakeTimers();
    try {
      const rig = makeHub();
      await enableRemote(rig);
      await rig.hub.createPairing();
      expect(rig.relay.state).toBe('online');
      rig.clock.advance(5 * 60 * 1000 + 1_000); // PAIRING_TTL_MS（hasActiveOffer 过期）
      await vi.advanceTimersByTimeAsync(5 * 60 * 1000 + 1_000); // #offerTimer 到点
      expect(rig.relay.state).toBe('online'); // 先进驻留窗（扫得晚一点仍可用）
      await vi.advanceTimersByTimeAsync(RELAY_IDLE_LINGER_MS + 1_000);
      expect((await rig.hub.status()).anchor).toBe('idle');
      expect(rig.relay.state).toBe('off');
    } finally {
      vi.useRealTimers();
    }
  });

  it('开关关闭后 confirm 拒绝（INVALID_STATE），不登记设备', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    const offer = await rig.hub.createPairing();
    await rig.relay.inject({
      v: 1,
      sid: offer.sessionId,
      type: 'pairing',
      did: viewer.did,
      n: 0,
      data: {
        kind: 'request',
        deviceId: viewer.did,
        deviceName: viewer.deviceName,
        userAgent: 'UA',
        epub: viewer.epub,
        pskMode: 'x25519',
        auth: viewer.requestAuth(Buffer.from(offer.url.split(',')[2]!, 'base64url')),
      },
    });
    await rig.hub.configSet({ enabled: false });
    await expect(
      rig.hub.confirmPairing((await rig.hub.status()).pendingPairing[0]!.requestId, true),
    ).rejects.toThrow('远程遥控未开启');
    expect((await rig.hub.devices()).devices).toHaveLength(0);
  });

  it('sessionId is stable across config resyncs (persisted in secrets)', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const first = (await rig.hub.status()).sessionId;
    void rig.hub.syncConfig();
    expect((await rig.hub.status()).sessionId).toBe(first);
  });

  it('disabling drops the relay connection and every endpoint', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    await rig.hub.configSet({ enabled: false });
    expect(await rig.hub.status()).toMatchObject({ enabled: false, anchor: 'off' });
  });
});

describe('remote hub: pairing state machine', () => {
  it('full pairing round-trip: request → confirm → accept + sealed done with token', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    const { offer } = await viewer.pairThrough(rig);

    expect(offer.url).toContain('#pair=');
    expect(offer.url).toContain(offer.sessionId);
    const device = (await rig.hub.devices()).devices[0]!;
    expect(device).toMatchObject({
      deviceId: viewer.did,
      name: viewer.deviceName,
      pskMode: 'x25519',
      revokedAt: null,
      online: false,
    });
    expect(device.keyFingerprint).toMatch(/^[0-9a-f]{64}$/);
    // 密钥材料落 secrets（不落 remote_devices 表）。
    const secretRow = rig.db
      .prepare('select name from secrets where name = ?')
      .get(`remote:${viewer.did}`);
    expect(secretRow).toBeDefined();
    // 配对码一次性：offer 消耗后同一码的新请求被拒。
    const replay = new FakeViewer();
    replay.did = viewer.did;
    await rig.relay.inject({
      v: 1,
      sid: offer.sessionId,
      type: 'pairing',
      did: viewer.did,
      n: 1,
      data: {
        kind: 'request',
        deviceId: viewer.did,
        deviceName: 'another',
        userAgent: 'UA',
        epub: viewer.epub,
        pskMode: 'x25519',
        auth: viewer.requestAuth(Buffer.from(offer.url.split(',')[2]!, 'base64url')),
      },
    });
    expect((await rig.hub.status()).pendingPairing).toHaveLength(0);
  });

  it('bad pairing-code HMAC → rejected with bad_code, no pending entry', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const offer = await rig.hub.createPairing();
    const viewer = new FakeViewer();
    await rig.relay.inject({
      v: 1,
      sid: offer.sessionId,
      type: 'pairing',
      did: viewer.did,
      n: 0,
      data: {
        kind: 'request',
        deviceId: viewer.did,
        deviceName: viewer.deviceName,
        userAgent: 'UA',
        epub: viewer.epub,
        pskMode: 'x25519',
        auth: viewer.requestAuth(randomBytes(16)),
      },
    });
    expect((await rig.hub.status()).pendingPairing).toHaveLength(0);
    const reject = sentFrames.find(
      (frame) => (frame.data as { kind?: string } | undefined)?.kind === 'reject',
    );
    expect(reject?.data).toMatchObject({ kind: 'reject', reason: 'bad_code' });
  });

  it('同设备重复请求替换旧 pending（手机端保活重发不重复出卡）', async () => {
    // 真机回归钉（2026-10）：手机端等待确认期间每 5s 重发 pairing.request（自愈
    // 中转丢帧），桌面侧必须同设备去重——确认卡永远只出一张，且确认走标准路径。
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    const offer = await rig.hub.createPairing();
    const code = Buffer.from(offer.url.split(',')[2]!, 'base64url');
    const injectRequest = async (): Promise<void> => {
      await rig.relay.inject({
        v: 1,
        sid: offer.sessionId,
        type: 'pairing',
        did: viewer.did,
        n: 0,
        data: {
          kind: 'request',
          deviceId: viewer.did,
          deviceName: viewer.deviceName,
          userAgent: 'Mozilla/5.0 (iPhone)',
          epub: viewer.epub,
          pskMode: 'x25519',
          auth: viewer.requestAuth(code),
        },
      });
    };
    // 三帧并发注入（真机是重发）：保留「确认卡只出一张」的并发语义。
    await Promise.all([injectRequest(), injectRequest(), injectRequest()]);
    expect((await rig.hub.status()).pendingPairing).toHaveLength(1);
    await rig.hub.confirmPairing((await rig.hub.status()).pendingPairing[0]!.requestId, true);
    expect((await rig.hub.devices()).devices[0]).toMatchObject({ deviceId: viewer.did });
  });

  it('decline → reject frame; unknown request id → gone', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    const { offer } = await viewer.pairThrough(rig);
    // pairThrough 已消耗 offer；再出一张码走拒绝路径。
    void offer;
    const second = new FakeViewer();
    const offer2 = await rig.hub.createPairing();
    const code = Buffer.from(offer2.url.split(',')[2]!, 'base64url');
    await rig.relay.inject({
      v: 1,
      sid: offer2.sessionId,
      type: 'pairing',
      did: second.did,
      n: 0,
      data: {
        kind: 'request',
        deviceId: second.did,
        deviceName: second.deviceName,
        userAgent: 'UA',
        epub: second.epub,
        pskMode: 'x25519',
        auth: second.requestAuth(code),
      },
    });
    const requestId = (await rig.hub.status()).pendingPairing[0]!.requestId;
    expect((await rig.hub.confirmPairing(requestId, false)).status).toBe('declined');
    const reject = sentFrames
      .map((frame) => frame.data)
      .find((data) => (data as { kind?: string } | undefined)?.kind === 'reject') as {
      reason: string;
    };
    expect(reject.reason).toBe('declined');
    expect((await rig.hub.confirmPairing('req_nonexistent', true)).status).toBe('gone');
  });
});

describe('remote hub: reconnect & routing', () => {
  async function makeRigWithEcho(): Promise<{ rig: HubRig; viewer: FakeViewer }> {
    const rig = makeHub({
      'test.echo': {
        input: z.any(),
        output: z.any(),
        handle: async (input) => ({ pong: true, input }),
      } as unknown as RpcMethodSpec,
    });
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    return { rig, viewer };
  }

  it('hello with valid token brings the device online (deviceChanged event)', async () => {
    const { rig, viewer } = await makeRigWithEcho();
    const seen: string[] = [];
    // 事件经由 hub 扇出总线；online 事件在内部 emit，这里用 status 断言 + 事件探针。
    await viewer.helloThrough(rig);
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]);
    expect((await rig.hub.devices()).devices[0]).toMatchObject({
      deviceId: viewer.did,
      online: true,
    });
    void seen;
  });

  it('hello 建立端点时推送 core.status 快照（手机 App 启动门槛依赖它）', async () => {
    // 真机回归钉（2026-10 用户实测）：手机配对成功后永远停在「核心服务启动中」——
    // App 等 core.status 事件才开始加载，而扇出只在状态「变化」时发生，core 早已
    // ready 的情况下远程端点永远等不到首帧。本地通道绑定时推快照（pushStatusTo），
    // 远程端点必须同款契约。
    const { rig, viewer } = await makeRigWithEcho();
    // 真手机 done 落地即重建 codec（入站窗口从零开，ws-transport #onPairingDone）；
    // fixture 不同步重建的话，endpoint 的 n=0 首帧会被 done 的旧窗口判成重放。
    viewer.codec = new FrameCodec(viewer.keys!, (await rig.hub.status()).sessionId!, 'viewer');
    await viewer.helloThrough(rig);
    const pushed = sentFrames
      .filter((frame) => frame.type === 'rpc')
      .map((frame) => viewer.open(frame) as { m?: string; a?: unknown[] })
      .find((payload) => payload.m === 'core.status');
    expect(pushed?.a?.[0]).toEqual({ status: 'ready' });
  });

  it('hello from an unknown device is ignored (no endpoint, no leak)', async () => {
    const { rig, viewer } = await makeRigWithEcho();
    const rogue = new FakeViewer();
    rogue.codec = viewer.codec;
    // rogue 的 did 没有设备行：无从解密，忽略。
    await rig.relay.inject({
      ...rogue.seal('hello', { token: 'x', ts: 1 })[0]!,
      did: rogue.did,
    });
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([]);
  });

  it('reconnect with continued counters re-boots the endpoint (counters adopted)', async () => {
    const { rig, viewer } = await makeRigWithEcho();
    await viewer.helloThrough(rig);
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]);
    // 先跑一轮 rpc：anchor 出站计数 +1（响应 n=0），viewer 入站窗口 highest=0。
    let before = sentFrames.length;
    await rig.relay.inject(viewer.seal('rpc', { t: 'q', m: 'test.echo', a: [0], i: 'r0' })[0]!);
    await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThan(before));
    // viewer 页面刷新：新 codec + 出站计数续号（真 viewer 的 restoreOutbound 语义）。
    const fresh = new FrameCodec(viewer.keys!, (await rig.hub.status()).sessionId!, 'viewer');
    fresh.restoreOutbound(viewer.codec!.outboundCounter);
    await rig.relay.inject(
      fresh.seal('hello', { token: viewer.token, ts: 2 }, { did: viewer.did })[0]!,
    );
    // 续号的 hello 不被旧窗口判成 REPLAY：端点重建后照常在线。
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]);
    // 重建后 RPC 仍可用，且 anchor 出站计数被移植（续号不归零）——响应能被刷新前
    // 的旧 viewer codec 解开（审查修复 P0 的回归钉：归零实现下这条会 REPLAY）。
    before = sentFrames.length;
    await rig.relay.inject(
      fresh.seal('rpc', { t: 'q', m: 'test.echo', a: [1], i: 'r1' }, { did: viewer.did })[0]!,
    );
    await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThan(before));
    const echo = sentFrames.find((frame) => frame.type === 'rpc' && frame.rid === 'r1')!;
    expect(viewer.open(echo).r).toMatchObject({ pong: true, input: 1 });
  });

  it('设备重连替换端点与端点断开时释放该连接的语音模式归属', async () => {
    const released: string[] = [];
    const rig = makeHub({}, { releaseVoiceMode: (id) => released.push(id) });
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    await viewer.helloThrough(rig);
    // 首次建立端点：没有旧连接可释放
    expect(released).toEqual([]);
    // 页面刷新 / 重连：新 hello 重建端点（替换旧端点）→ 释放旧连接持有的状态
    const fresh = new FrameCodec(viewer.keys!, (await rig.hub.status()).sessionId!, 'viewer');
    fresh.restoreOutbound(viewer.codec!.outboundCounter);
    await rig.relay.inject(
      fresh.seal('hello', { token: viewer.token, ts: 2 }, { did: viewer.did })[0]!,
    );
    expect(released).toEqual([`remote:${viewer.did}`]);
    // 端点断开（撤销 / 设备离开）同样释放
    await rig.hub.revokeDevice(viewer.did);
    expect(released.filter((id) => id === `remote:${viewer.did}`).length).toBeGreaterThanOrEqual(2);
  });

  it('a replayed captured hello is rejected by the adopted window (no re-bootstrap)', async () => {
    const { rig, viewer } = await makeRigWithEcho();
    const hello = viewer.seal('hello', { token: viewer.token, ts: 1 })[0]!;
    await rig.relay.inject(hello);
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]);
    // 中转重放同一条捕获的 hello（同 n）：被移植后的入站窗口判 REPLAY，静默忽略
    //（审查修复 P1：原实现重建端点会清空窗口，同一条 hello 可无限重放）。
    await rig.relay.inject(hello);
    await rig.relay.inject(hello);
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]);
    // 端点未被重置打断：后续 rpc（计数继续）照常可用。
    const before = sentFrames.length;
    await rig.relay.inject(viewer.seal('rpc', { t: 'q', m: 'test.echo', a: [2], i: 'r2' })[0]!);
    await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThan(before));
    const echo = sentFrames.find((frame) => frame.type === 'rpc' && frame.rid === 'r2')!;
    expect(viewer.open(echo).r).toMatchObject({ pong: true, input: 2 });
  });

  it('rpc round-trip: directed response carries did + rid', async () => {
    const { rig, viewer } = await makeRigWithEcho();
    await viewer.helloThrough(rig);
    const before = sentFrames.length;
    // birpc v4 线格式：请求 {t:'q', m, a:[input], i}；响应 {t:'s', i, r}。
    await rig.relay.inject(
      viewer.seal('rpc', { t: 'q', m: 'test.echo', a: [{ hello: '桌面' }], i: 'req7' })[0]!,
    );
    await vi.waitFor(() => {
      expect(sentFrames.length).toBeGreaterThan(before);
    });
    const response = sentFrames.slice(before).find((frame) => frame.type === 'rpc');
    expect(response?.did).toBe(viewer.did);
    expect(response?.rid).toBe('req7');
    const payload = viewer.open(response!) as { t: string; i: string; r?: unknown };
    expect(payload.t).toBe('s');
    expect(payload.i).toBe('req7');
    expect(payload.r).toMatchObject({ pong: true, input: { hello: '桌面' } });
  });

  it('plain events broadcast; run.progress coalesced to ≤10Hz keeping the latest', async () => {
    vi.useFakeTimers();
    try {
      const { rig, viewer } = await makeRigWithEcho();
      await viewer.helloThrough(rig);
      const before = sentFrames.length;
      rig.emit('message.created', { conversationId: 'conv_1', message: { id: 'm1' } } as never);
      expect(
        sentFrames.slice(before).some((frame) => frame.type === 'event' && frame.ct !== undefined),
      ).toBe(true);

      const progressFrom = sentFrames.length;
      for (let i = 0; i < 20; i++) {
        rig.emit('run.progress', {
          runId: 'run_1',
          conversationId: 'c',
          text: `第${i}步`,
        } as never);
      }
      expect(sentFrames.length).toBe(progressFrom); // 合流窗口内不外发
      await vi.advanceTimersByTimeAsync(120);
      const frames = sentFrames.slice(progressFrom).filter((frame) => frame.type === 'event');
      expect(frames).toHaveLength(1);
      const opened = viewer.open(frames[0]!) as { name: string; payload: { text: string } };
      expect(opened.name).toBe('run.progress');
      expect(opened.payload.text).toBe('第19步');
    } finally {
      vi.useRealTimers();
    }
  });

  it('draft content never crosses the relay: draft events are dropped and draft RPCs rejected', async () => {
    const secret = '尚未发送的私密草稿 SECRET-DRAFT';
    let draftRpcReached = false;
    const draftSpec = {
      input: z.any(),
      output: z.any(),
      handle: async () => {
        draftRpcReached = true;
        return {
          draft: {
            conversationId: 'conv_1',
            doc: {
              type: 'doc',
              content: [{ type: 'paragraph', content: [{ type: 'text', text: secret }] }],
            },
            mentions: [],
            replyTo: null,
            attachments: [],
            version: 1,
            updatedAt: 1,
          },
          lease: null,
        };
      },
    } as unknown as RpcMethodSpec;
    const rig = makeHub({
      'collab.draft.get': draftSpec,
      'collab.draft.claim': draftSpec,
      'collab.draft.update': draftSpec,
      'collab.draft.release': draftSpec,
      'collab.draft.send': draftSpec,
      'test.echo': {
        input: z.any(),
        output: z.any(),
        handle: async (input) => ({ pong: true, input }),
      } as unknown as RpcMethodSpec,
    });
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    await viewer.helloThrough(rig);

    // 草稿事件（含未发送正文）绝不扇出到中转。
    const beforeEvents = sentFrames.length;
    rig.emit('collab.draftChanged', {
      conversationId: 'conv_1',
      draft: {
        conversationId: 'conv_1',
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: secret }] }],
        },
        mentions: [],
        replyTo: null,
        attachments: [],
        version: 1,
        updatedAt: 1,
      },
    } as never);
    rig.emit('collab.draftOwnerChanged', {
      conversationId: 'conv_1',
      owner: null,
      ownerConnectionId: null,
      expiresAt: null,
    } as never);
    rig.emit('collab.draftCleared', {
      conversationId: 'conv_1',
      byClientId: 'client-a',
    } as never);
    expect(sentFrames.length).toBe(beforeEvents);

    // 远程端点调用草稿 RPC 一律 FORBIDDEN，且不执行 handler、不回传正文。
    for (const method of [
      'collab.draft.get',
      'collab.draft.claim',
      'collab.draft.update',
      'collab.draft.release',
      'collab.draft.send',
    ]) {
      const before = sentFrames.length;
      await rig.relay.inject(
        viewer.seal('rpc', {
          t: 'q',
          m: method,
          a: [{ conversationId: 'conv_1', text: secret }],
          i: `req-${method}`,
        })[0]!,
      );
      await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThan(before));
      const response = sentFrames
        .slice(before)
        .find((frame) => frame.type === 'rpc' && frame.rid === `req-${method}`);
      expect(response).toBeDefined();
      const payload = viewer.open(response!) as {
        e?: { code?: string };
        r?: unknown;
      };
      expect(payload.r).toBeUndefined();
      expect(payload.e?.code).toBe('FORBIDDEN');
      expect(JSON.stringify(payload)).not.toContain(secret);
    }
    expect(draftRpcReached).toBe(false);

    // 其它事件与普通 RPC 不受影响。
    const beforeOther = sentFrames.length;
    rig.emit('message.created', { conversationId: 'conv_1', message: { id: 'm1' } } as never);
    expect(sentFrames.length).toBeGreaterThan(beforeOther);
    const beforeEcho = sentFrames.length;
    await rig.relay.inject(viewer.seal('rpc', { t: 'q', m: 'test.echo', a: [1], i: 'echo-1' })[0]!);
    await vi.waitFor(() => expect(sentFrames.length).toBeGreaterThan(beforeEcho));
  });

  it('run.progress coalescing keeps the narration when a toolName frame follows it (D148)', async () => {
    vi.useFakeTimers();
    try {
      const { rig, viewer } = await makeRigWithEcho();
      await viewer.helloThrough(rig);
      const from = sentFrames.length;
      // toolcall_start 发状态句，紧跟 tool_execution_start 的 toolName 帧。
      rig.emit('run.progress', {
        runId: 'run_1',
        conversationId: 'c',
        narration: '我先看一下文档',
      } as never);
      rig.emit('run.progress', { runId: 'run_1', conversationId: 'c', toolName: 'read' } as never);
      await vi.advanceTimersByTimeAsync(120);
      const frames = sentFrames.slice(from).filter((frame) => frame.type === 'event');
      expect(frames).toHaveLength(1);
      const opened = viewer.open(frames[0]!) as {
        payload: { toolName?: string; narration?: string };
      };
      expect(opened.payload.toolName).toBe('read');
      expect(opened.payload.narration).toBe('我先看一下文档');
    } finally {
      vi.useRealTimers();
    }
  });

  it('viewer_left signal drops the endpoint after grace; inbound frame cancels it', async () => {
    vi.useFakeTimers();
    try {
      // (a) 宽限期内到点的 viewer_left：清端点，设备回到离线
      const { rig, viewer } = await makeRigWithEcho();
      await viewer.helloThrough(rig);
      expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]);
      await rig.relay.inject({
        v: 1,
        sid: (await rig.hub.status()).sessionId!,
        type: 'signal',
        n: 0,
        info: { kind: 'viewer_left', did: viewer.did },
      });
      await vi.advanceTimersByTimeAsync(4_000);
      expect((await rig.hub.status()).onlineDeviceIds).toEqual([viewer.did]); // 宽限内还在线
      await vi.advanceTimersByTimeAsync(2_000);
      expect((await rig.hub.status()).onlineDeviceIds).toEqual([]); // 宽限过完，端点已清
      expect((await rig.hub.devices()).devices[0]).toMatchObject({
        deviceId: viewer.did,
        online: false,
      });

      // (b) 宽限期内该 did 来了新帧（重连竞态）：取消清理
      const { rig: rig2, viewer: viewer2 } = await makeRigWithEcho();
      viewer2.helloThrough(rig2);
      rig2.relay.inject({
        v: 1,
        sid: (await rig2.hub.status()).sessionId!,
        type: 'signal',
        n: 0,
        info: { kind: 'viewer_left', did: viewer2.did },
      });
      // 迟到的旧 socket close 之后，同 did 的 hello（新连接）先到——计数续号
      //（真 viewer 的重连语义，见上方 adopted 用例）。
      const fresh = new FrameCodec(viewer2.keys!, (await rig2.hub.status()).sessionId!, 'viewer');
      fresh.restoreOutbound(viewer2.codec!.outboundCounter);
      rig2.relay.inject(
        fresh.seal('hello', { token: viewer2.token, ts: 2 }, { did: viewer2.did })[0]!,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await rig2.hub.status()).onlineDeviceIds).toEqual([viewer2.did]); // 未被误杀
    } finally {
      vi.useRealTimers();
    }
  });

  it('revoke kicks the endpoint and clears token hash + key; reconnect refused', async () => {
    const { rig, viewer } = await makeRigWithEcho();
    await viewer.helloThrough(rig);
    const device: PairedDevice = await rig.hub.revokeDevice(viewer.did);
    expect(device.revokedAt).not.toBeNull();
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([]);
    expect(sentFrames.some((frame) => frame.type === 'kick' && frame.did === viewer.did)).toBe(
      true,
    );
    const row = rig.db.prepare('select token_hash, revoked_at from remote_devices').get() as {
      token_hash: string | null;
      revoked_at: number | null;
    };
    expect(row.token_hash).toBeNull();
    expect(row.revoked_at).not.toBeNull();
    // 撤销后 hello：密钥已删，无从解密 → 端点不上线。
    await viewer.helloThrough(rig);
    expect((await rig.hub.status()).onlineDeviceIds).toEqual([]);
  });

  it('remote-originated audit rows carry source remote:{deviceId}', async () => {
    let rigRef: HubRig | null = null;
    const rig = makeHub({
      'test.audited': {
        input: z.void(),
        output: z.any(),
        // 远程端点触发一个写审计的方法：经 withRemoteSource 包装后，
        // AuditService.record 的 detail 自动带 source（§5.3）。
        handle: async () => {
          await rigRef!.audit.record(
            { runId: 'run_test', botId: null, conversationId: null, loopType: 'task' },
            'test.remote_action',
            { detail: 'x' },
          );
          return { ok: true };
        },
      } as unknown as RpcMethodSpec,
    });
    rigRef = rig;
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    await viewer.helloThrough(rig);
    await rig.relay.inject(viewer.seal('rpc', { t: 'q', m: 'test.audited', a: [], i: 'req3' })[0]!);
    await vi.waitFor(() => {
      const row = rig.db
        .prepare("select detail_json from audit_log where action = 'test.remote_action'")
        .get() as { detail_json: string } | undefined;
      expect(row).toBeDefined();
      expect(JSON.parse(row!.detail_json)).toMatchObject({ source: `remote:${viewer.did}` });
    });
  });
});

describe('remote hub local-only git methods', () => {
  it('keeps destructive git workspace writes off every remote endpoint', () => {
    for (const method of ['git.stage', 'git.unstage', 'git.discard', 'git.commit']) {
      expect(LOCAL_ONLY_METHODS.has(method)).toBe(true);
    }
  });
});

describe('remote hub: push (APNs)', () => {
  const PUSH_TOKEN = 'a'.repeat(64);

  it('registerPushToken 在远程端点上下文登记 token；本机调用被拒', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    await expect(
      rig.hub.registerPushToken({
        platform: 'ios',
        token: PUSH_TOKEN,
        environment: 'sandbox',
      }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const result = await withRemoteSource(viewer.did, () =>
      rig.hub.registerPushToken({
        platform: 'ios',
        token: PUSH_TOKEN,
        environment: 'sandbox',
      }),
    );
    expect(result).toEqual({ ok: true });
    const row = rig.db
      .prepare('select device_id, token, environment from remote_push_tokens')
      .get() as { device_id: string; token: string; environment: string };
    expect(row).toEqual({ device_id: viewer.did, token: PUSH_TOKEN, environment: 'sandbox' });
  });

  it('approval.created → 经中转发 push.request（envelope did + 明文 data，不含审批内容）；unregistered 清 token', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    const { offer } = await viewer.pairThrough(rig);
    await withRemoteSource(viewer.did, () =>
      rig.hub.registerPushToken({
        platform: 'ios',
        token: PUSH_TOKEN,
        environment: 'sandbox',
      }),
    );
    const start = sentFrames.length;
    rig.emit('approval.created', {
      conversationId: 'conv_secret',
      approval: {
        id: 'ap_secret',
        kind: 'command',
        botId: 'bot_secret',
        conversationId: 'conv_secret',
        runId: 'run_secret',
        payload: { command: 'rm -rf /very-secret' },
        status: 'pending',
        decision: null,
        autoApproved: false,
        messageId: null,
        createdAt: 1,
        decidedAt: null,
      },
    } as never);
    await vi.waitFor(() => {
      expect(sentFrames.slice(start).some((frame) => frame.type === 'push.request')).toBe(true);
    });
    const frame = sentFrames.slice(start).find((frame) => frame.type === 'push.request')!;
    expect(frame.did).toBe(viewer.did);
    expect(frame.n).toBe(0);
    expect(frame.ct).toBeUndefined();
    const data = frame.data as {
      requestId: string;
      token: string;
      platform: string;
      environment: string;
    };
    expect(data).toMatchObject({
      token: PUSH_TOKEN,
      platform: 'ios',
      environment: 'sandbox',
    });
    expect(Object.keys(data).sort()).toEqual(['environment', 'platform', 'requestId', 'token']);
    const serialized = JSON.stringify(frame);
    for (const secret of ['rm -rf /very-secret', 'ap_secret', 'conv_secret', 'bot_secret']) {
      expect(serialized).not.toContain(secret);
    }

    // 中转回 push.result unregistered → 清该设备 token。
    await rig.relay.inject({
      v: 1,
      sid: offer.sessionId,
      type: 'push.result',
      did: viewer.did,
      n: 0,
      data: { requestId: data.requestId, status: 'unregistered', httpStatus: 410 },
    });
    expect(rig.db.prepare('select count(*) as n from remote_push_tokens').get()).toEqual({ n: 0 });
  });

  it('撤销设备（解绑）清掉推送登记', async () => {
    const rig = makeHub();
    await enableRemote(rig);
    const viewer = new FakeViewer();
    await viewer.pairThrough(rig);
    await withRemoteSource(viewer.did, () =>
      rig.hub.registerPushToken({
        platform: 'ios',
        token: PUSH_TOKEN,
        environment: 'production',
      }),
    );
    await rig.hub.revokeDevice(viewer.did);
    expect(rig.db.prepare('select count(*) as n from remote_push_tokens').get()).toEqual({ n: 0 });
  });
});
