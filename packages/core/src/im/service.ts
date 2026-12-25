import {
  AppError,
  imAlertDedupeKey,
  imAlertsExceeded,
  imBotPrefix,
  imForwardDedupeKey,
  imForwardsExceeded,
  imRouteDedupeKey,
  imSnippet,
  IM_MAX_BOUND_BOTS,
  IM_ROUTING_DEFAULT_ROUNDS,
  newId,
  recentImAlerts,
  recentImForwards,
  IM_ALERT_EVENT,
  IM_CARD_TYPE,
  type AppNoticePayload,
  type Bot,
  type ImAccount,
  type ImHistoryEntry,
  type ImTransport,
  type Message,
  type PluginInstanceSummary,
} from '@kepcup/shared';
import { imRoundOldestSeq, recentImRounds, type ImHistoryRound } from '@kepcup/shared';
import type { Clock } from '../infra/clock.js';
import type { CoreLogger } from '../infra/logger.js';
import type { Database } from '../data/types.js';
import { untrustedBlock } from '../infra/data-boundary.js';
import type { SecretsService } from '../domain/secrets.js';
import type { BotsService } from '../domain/bots.js';
import type { PrincipalDirectory } from '../principal/types.js';
import type { ConversationsService } from '../domain/conversations.js';
import { sqlJsonText } from '../domain/dialect.js';
import type { MessagesService } from '../domain/messages.js';
import type { EnqueueJobInput, JobsService, JobRow } from '../domain/jobs.js';
import type { ChannelDeliverResult } from '../routing/adapter.js';
import {
  ILinkClient,
  ILinkSessionExpiredError,
  ilinkMessageId,
  ilinkMessageText,
  type ILinkMessage,
} from './ilink.js';
import { ImStore, type ImAccountRecord, type ImBindingRecord } from './store.js';
import { ImSessionHub } from './session.js';

/**
 * IM 通道服务（D107–D111，54 号文档）。
 *
 * 入站（§5）：每账号一条长轮询（ImSessionHub）→ ingest 去重 + 会话范围过滤 →
 * 按绑定扇出持久作业 im_alert → runAlertJob 贴卡 + 污点 + 唤醒私聊。
 * 出站（§6，D110）：转发器订阅 message.created（forwarder.ts）→ 对开启了同步的
 * 账号入队 im_forward → runForwardJob 发送 + D78 台账。Bot 全程无感、无工具面。
 * 绑定即入站，勾选才出站；开关关闭时收到入站自动补勾 + 一次性提示（D111）。
 * D156 多 Bot 绑定：同一个微信账号可指定给多个 Bot；出站统一加
 * `[[bot::{名称}]]:` 前缀；入站绑定 ≥2 个且插件声明 routing:'agent' 时入队后台
 * 路由作业 channel_route 由预置路由 Agent 决策，1 个绑定直接投递，旧清单
 * （direct）逐个扇出。双向历史写 im_history。
 *
 * bot_token 只进实例 secrets（`plugin:{pluginId}:instance:{id}:bot_token`），
 * 只在 core 发请求那一刻取用；扫码登录的确认载荷只存在于本服务的内存 pending
 * 表（十分钟 TTL），永不出 core。
 */

/** 扫码登录确认后的待落地载荷（core 内存，不落库）。 */
interface PendingLogin {
  sessionKey: string;
  pluginId: string;
  /** 绑定到既有实例 = 重扫（update）；null = 新建。 */
  instanceId: string | null;
  /** 非空 = 已确认（token 在 core 内存，等 create / reauthorize 消费）。 */
  token: string;
  apiBase: string;
  ilinkBotId: string;
  ilinkUserId: string;
  /** 确认前的轮询键（get_bot_qrcode 的 qrcode）。 */
  qrcode: string | null;
  createdAt: number;
}

const PENDING_LOGIN_TTL_MS = 10 * 60 * 1000;

/** 连接中断提示：连续失败达到这个次数才提示一次，恢复时撤掉（mail 同纪律）。 */
const CONNECTION_NOTICE_STREAK = 3;

/** 转发限流窗口 / 失败上限（54 §6）。 */
const FORWARD_RETRY_MAX = 3;
/** 转发失败提示的节流键周期（连续失败 3 轮才提示一次）。 */
const FORWARD_NOTICE_STREAK = 3;

function connectionNoticeKey(accountId: string): string {
  return `im-conn:${accountId}`;
}

function unboundNoticeKey(accountId: string): string {
  return `im-unbound:${accountId}`;
}

function forwardFailNoticeKey(accountId: string): string {
  return `im-forward:${accountId}`;
}

/**
 * config_json 的存储契约是 snake_case。旧实现在 #saveCursor / #saveContextToken /
 * #saveForwardState 把 imConfig() 的 camelCase 解析视图整体写回，第一次
 * getupdates 之后 ilink_user_id / ilink_bot_id / context_token 就被冲掉——线上
 * 2026-11-03 实测：转发 to_user_id 为空，被服务器 ret -2 "invalid arguments" 打回。
 * 读取时把 legacy camelCase 键归一成 snake_case（既有安装自愈），写入一律基于
 * 原始记录合并（#patchConfig）。
 */
function normalizeImConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const next = { ...raw };
  const alias = (snake: string, camel: string): void => {
    if (next[snake] === undefined && next[camel] !== undefined) next[snake] = next[camel];
    delete next[camel];
  };
  alias('ilink_bot_id', 'ilinkBotId');
  alias('ilink_user_id', 'ilinkUserId');
  alias('logged_in_at', 'loggedInAt');
  alias('forward_times', 'forwardTimes');
  alias('forward_failures', 'forwardFailures');
  return next;
}

export function imConfig(account: ImAccountRecord): {
  ilinkBotId: string;
  ilinkUserId: string;
  loggedInAt: number | null;
  cursor: string;
  forwardTimes: number[];
  forwardFailures: number;
  lastRoutedBot: string;
} {
  try {
    const raw = normalizeImConfig(JSON.parse(account.configJson) as Record<string, unknown>);
    return {
      ilinkBotId: typeof raw.ilink_bot_id === 'string' ? raw.ilink_bot_id : '',
      ilinkUserId: typeof raw.ilink_user_id === 'string' ? raw.ilink_user_id : '',
      loggedInAt: typeof raw.logged_in_at === 'number' ? raw.logged_in_at : null,
      cursor: typeof raw.cursor === 'string' ? raw.cursor : '',
      forwardTimes: Array.isArray(raw.forward_times)
        ? raw.forward_times.filter((item): item is number => typeof item === 'number')
        : [],
      forwardFailures: typeof raw.forward_failures === 'number' ? raw.forward_failures : 0,
      lastRoutedBot: typeof raw.last_routed_bot === 'string' ? raw.last_routed_bot : '',
    };
  } catch {
    return {
      ilinkBotId: '',
      ilinkUserId: '',
      loggedInAt: null,
      cursor: '',
      forwardTimes: [],
      forwardFailures: 0,
      lastRoutedBot: '',
    };
  }
}

export interface ImInstanceOwnerPort {
  /** 实例所属插件；实例不存在 / 已删 = null。 */
  ownerOf(instanceId: string): Promise<{ pluginId: string } | null>;
  /** 插件展示名（账号列表的归属显示）。 */
  pluginName(pluginId: string): Promise<string | null>;
  /** 实例账号的 token secret 名。 */
  botTokenSecretName(pluginId: string, instanceId: string): string;
}

export interface ImServiceDeps {
  db: Database;
  clock: Clock;
  logger: CoreLogger;
  secrets: SecretsService;
  bots: BotsService;
  conversations: ConversationsService;
  messages: MessagesService;
  jobs: JobsService;
  taint: { mark(botId: string, conversationId: string): Promise<void> };
  deliverAlert: (input: {
    botId: string;
    conversationId: string;
    text: string;
  }) => void | Promise<void>;
  publishAccount: (accountId: string) => void;
  publishMessage: (message: Message) => void;
  /** 应用状态提示（连接中断、同步开启、转发失败）：弹一条轻量提示，不落库。 */
  notice: (notice: AppNoticePayload) => void;
  /** D78 外发台账（start.ts 注入 audit.recordSystem）；缺省不记。 */
  recordEgress?: ((detail: Record<string, unknown>) => void) | undefined;
  /** 实例归属解析（start.ts 注入，同 mail 的 instanceOwner）。 */
  instanceOwner: ImInstanceOwnerPort;
  /** 实例生命周期（createFromQrcode / reauthorize 走插件实例流程）。 */
  instances: {
    create(
      pluginId: string,
      values: Record<string, never>,
      kind: 'im',
    ): Promise<PluginInstanceSummary>;
    update(id: string, values: Record<string, never>): Promise<PluginInstanceSummary>;
  };
  /** 有效启用集（54 §5：属主插件未启用的绑定对唤醒与转发不可见）。 */
  pluginEnabledForBot: (botId: string, pluginId: string) => Promise<boolean>;
  /**
   * D156：属主插件清单的入站路由形态（`contributions.im[0].routing`）；
   * 缺省 'direct'（旧清单行为 = 逐个扇出）。
   */
  imRoutingOf?: ((pluginId: string) => Promise<'direct' | 'agent'>) | undefined;
  /**
   * 62.11 C2 主体目录（可选）：入站提醒开直聊时的通知对象
   * （`ownerForChannel('im', accountId)`，62.07 §3）。缺省 / 无 owner =
   * 无主直聊（单用户现状）。
   */
  principals?: PrincipalDirectory | undefined;
  /** 测试注入：客户端与会话节奏。 */
  openClient?: ((account: ImAccountRecord) => ILinkClient) | undefined;
  backoffMs?: (streak: number) => number;
  sessionPauseMs?: number | undefined;
}

interface AlertPayload {
  accountId: string;
  botId: string;
  msgId: string;
  key: string;
  channel: string;
  summary: string;
}

interface ForwardPayload {
  accountId: string;
  botId: string;
  conversationId: string;
  messageId: string;
  text: string;
}

function parseAlert(json: string): AlertPayload | null {
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (
      typeof raw.accountId !== 'string' ||
      typeof raw.botId !== 'string' ||
      typeof raw.msgId !== 'string' ||
      typeof raw.key !== 'string'
    ) {
      return null;
    }
    return {
      accountId: raw.accountId,
      botId: raw.botId,
      msgId: raw.msgId,
      key: raw.key,
      channel: typeof raw.channel === 'string' ? raw.channel : 'IM',
      summary: typeof raw.summary === 'string' ? raw.summary : '',
    };
  } catch {
    return null;
  }
}

function parseForward(json: string): ForwardPayload | null {
  try {
    const raw = JSON.parse(json) as Record<string, unknown>;
    if (
      typeof raw.accountId !== 'string' ||
      typeof raw.botId !== 'string' ||
      typeof raw.conversationId !== 'string' ||
      typeof raw.messageId !== 'string' ||
      typeof raw.text !== 'string'
    ) {
      return null;
    }
    return {
      accountId: raw.accountId,
      botId: raw.botId,
      conversationId: raw.conversationId,
      messageId: raw.messageId,
      text: raw.text,
    };
  } catch {
    return null;
  }
}

function historyEntryOf(row: {
  seq: number;
  direction: 'in' | 'out';
  botId: string | null;
  text: string;
}): ImHistoryEntry {
  return { seq: row.seq, direction: row.direction, botId: row.botId, text: row.text };
}

export class ImService {
  readonly store: ImStore;
  readonly #deps: ImServiceDeps;
  readonly #hub: ImSessionHub;
  readonly #pendingLogins = new Map<string, PendingLogin>();
  /** 已经提示过「连接中断」、还没恢复的账号：恢复时撤掉那条提示。 */
  readonly #connectionNoticeShown = new Set<string>();

  constructor(deps: ImServiceDeps) {
    this.#deps = deps;
    this.store = new ImStore(deps.db);
    this.#hub = new ImSessionHub({
      load: async (accountId) => this.store.get(accountId),
      token: async (accountId) => this.tokenOf(accountId),
      saveCursor: async (accountId, cursor) => this.#saveCursor(accountId, cursor),
      onReady: async (accountId) => this.#onSessionReady(accountId),
      onMessages: async (accountId, messages) => this.ingest(accountId, messages),
      onFailure: async (accountId, error, streak) =>
        this.#onSessionFailure(accountId, error, streak),
      onSessionExpired: async (accountId) => this.#onSessionExpired(accountId),
      onAuthFailed: async (accountId) => this.#onAuthFailed(accountId),
      onLoopError: (accountId, error) => {
        deps.logger.warn(
          { accountId, error: error instanceof Error ? error.message : String(error) },
          'im session loop failed',
        );
      },
      openClient:
        deps.openClient ??
        ((account) => new ILinkClient({ apiBase: account.apiBase, logger: deps.logger })),
      backoffMs: deps.backoffMs,
      sessionPauseMs: deps.sessionPauseMs,
    });
  }

  // --- 生命周期 -------------------------------------------------------------------

  async start(): Promise<void> {
    this.#hub.startAll(await this.store.listActive());
  }

  stop(): void {
    this.#hub.stopAll();
  }

  wake(): void {
    this.#hub.wake();
  }

  /** 每次发请求那一刻才取 token；错误一律脱敏为「不可用」。 */
  async tokenOf(accountId: string): Promise<string | null> {
    const account = await this.store.get(accountId);
    if (account === null) return null;
    const owner = await this.#deps.instanceOwner.ownerOf(account.instanceId);
    if (owner === null) return null;
    try {
      return await this.#deps.secrets.getValue(
        this.#deps.instanceOwner.botTokenSecretName(owner.pluginId, account.instanceId),
      );
    } catch {
      return null;
    }
  }

  async pluginIdOf(account: ImAccountRecord): Promise<string | null> {
    return (await this.#deps.instanceOwner.ownerOf(account.instanceId))?.pluginId ?? null;
  }

  // --- 扫码登录（core 内存 pending，token 不出 core） -------------------------------

  async beginQrcodeLogin(
    pluginId: string,
    instanceId: string | null = null,
  ): Promise<{ sessionKey: string; qrcodeContent: string }> {
    if (instanceId !== null && (await this.store.idByInstance(instanceId)) === null) {
      throw new AppError('NOT_FOUND', '该实例的 IM 账号已不存在');
    }
    // apiBase 来自插件贡献（锁定端点）；首发 ilink 固定端点（54 §4）。
    const apiBase = await this.#apiBaseForPlugin(pluginId);
    const client = new ILinkClient({ apiBase, logger: this.#deps.logger });
    const qrcode = await client.getQrcode();
    const sessionKey = newId('imq');
    this.#pendingLogins.set(sessionKey, {
      sessionKey,
      pluginId,
      instanceId,
      token: '',
      apiBase,
      ilinkBotId: '',
      ilinkUserId: '',
      qrcode: qrcode.qrcode,
      createdAt: Date.now(),
    });
    // 惰性过期清理。
    for (const [key, pending] of this.#pendingLogins) {
      if (Date.now() - pending.createdAt > PENDING_LOGIN_TTL_MS) this.#pendingLogins.delete(key);
    }
    return { sessionKey, qrcodeContent: qrcode.qrcode_img_content };
  }

  async pollQrcodeLogin(sessionKey: string): Promise<{
    status: 'wait' | 'scaned' | 'confirmed' | 'expired' | 'failed';
    label: string | null;
  }> {
    const pending = this.#pendingLogins.get(sessionKey);
    if (pending === undefined)
      throw new AppError('NOT_FOUND', '扫码会话不存在或已过期，请重新获取二维码');
    if (pending.token !== '') return { status: 'confirmed', label: null };
    if (pending.qrcode === null) throw new AppError('INTERNAL', '扫码会话状态损坏');
    const client = new ILinkClient({ apiBase: pending.apiBase, logger: this.#deps.logger });
    const status = await client.pollQrcodeStatus(pending.qrcode);
    if (status.status === 'confirmed') {
      if (typeof status.bot_token !== 'string' || status.bot_token === '') {
        this.#pendingLogins.delete(sessionKey);
        throw new AppError('INTERNAL', '扫码确认响应缺少凭据');
      }
      pending.token = status.bot_token;
      pending.ilinkBotId = status.ilink_bot_id ?? '';
      pending.ilinkUserId = status.ilink_user_id ?? '';
      if (typeof status.baseurl === 'string' && status.baseurl !== '')
        pending.apiBase = status.baseurl;
      pending.qrcode = null;
      return { status: 'confirmed', label: null };
    }
    if (status.status === 'expired' || status.status === 'verify_code_blocked') {
      this.#pendingLogins.delete(sessionKey);
      return { status: 'expired', label: null };
    }
    if (
      status.status === 'need_verifycode' ||
      status.status === 'scaned_but_redirect' ||
      status.status === 'binded_redirect'
    ) {
      return { status: 'failed', label: null };
    }
    return { status: status.status === 'scaned' ? 'scaned' : 'wait', label: null };
  }

  /** materializer.create 消费口：取出（并移除）该插件新建流程的确认载荷。 */
  takePendingLoginForCreate(pluginId: string): {
    token: string;
    apiBase: string;
    ilinkBotId: string;
    ilinkUserId: string;
  } {
    for (const [key, pending] of this.#pendingLogins) {
      if (pending.pluginId !== pluginId || pending.instanceId !== null) continue;
      if (pending.token === '') continue;
      this.#pendingLogins.delete(key);
      return {
        token: pending.token,
        apiBase: pending.apiBase,
        ilinkBotId: pending.ilinkBotId,
        ilinkUserId: pending.ilinkUserId,
      };
    }
    throw new AppError('INVALID_INPUT', '尚未完成扫码确认，请先扫码');
  }

  /** materializer.update 消费口：该实例的确认载荷存在 = 用户重扫了。 */
  takePendingLoginForUpdate(
    pluginId: string,
    instanceId: string,
  ): { token: string; apiBase: string; ilinkBotId: string; ilinkUserId: string } | null {
    for (const [key, pending] of this.#pendingLogins) {
      if (pending.pluginId !== pluginId || pending.instanceId !== instanceId) continue;
      if (pending.token === '') continue;
      this.#pendingLogins.delete(key);
      return {
        token: pending.token,
        apiBase: pending.apiBase,
        ilinkBotId: pending.ilinkBotId,
        ilinkUserId: pending.ilinkUserId,
      };
    }
    return null;
  }

  /** 渲染层「添加账号」第二步：扫码确认后落地实例（走插件实例完整生命周期）。 */
  async createFromQrcode(pluginId: string, sessionKey: string): Promise<ImAccount> {
    const pending = this.#pendingLogins.get(sessionKey);
    if (
      pending === undefined ||
      pending.pluginId !== pluginId ||
      pending.instanceId !== null ||
      pending.token === ''
    ) {
      throw new AppError('INVALID_INPUT', '扫码会话不可用：请重新扫码');
    }
    const instance = await this.#deps.instances.create(pluginId, {}, 'im');
    const accountId = await this.store.idByInstance(instance.id);
    const account = accountId === null ? null : await this.store.get(accountId);
    if (account === undefined || account === null) throw new AppError('INTERNAL', '账号落地失败');
    return this.publicAccount(account);
  }

  /** 渲染层「重新扫码」：token 失效后的更新流程（54 §2.3 update）。 */
  async reauthorize(accountId: string, sessionKey: string): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) throw new AppError('NOT_FOUND', '账号不存在');
    const pending = this.#pendingLogins.get(sessionKey);
    if (
      pending === undefined ||
      pending.instanceId !== account.instanceId ||
      pending.token === ''
    ) {
      throw new AppError('INVALID_INPUT', '扫码会话不可用：请重新扫码');
    }
    await this.#deps.instances.update(account.instanceId, {});
  }

  // --- 实例落地（materializer 专用） ------------------------------------------------

  /** 连接测试 + 落行 + token 入 secrets + 启动会话。返回账号 label（实例 title）。 */
  async createForInstance(input: {
    pluginId: string;
    instanceId: string;
    transport: ImTransport;
    apiBase: string;
    label: string;
    token: string;
    ilinkBotId: string;
    ilinkUserId: string;
  }): Promise<string> {
    const now = this.#deps.clock.now();
    const client = new ILinkClient({ apiBase: input.apiBase, logger: this.#deps.logger });
    await client.notify(input.token, 'start');
    const id = newId('ima');
    await this.#deps.secrets.setValue(
      this.#deps.instanceOwner.botTokenSecretName(input.pluginId, input.instanceId),
      input.token,
    );
    await this.store.insert({
      id,
      instanceId: input.instanceId,
      transport: input.transport,
      apiBase: input.apiBase,
      label: input.label,
      status: 'connecting',
      lastError: null,
      lastInboundAt: null,
      lastOutboundAt: null,
      configJson: JSON.stringify({
        ilink_bot_id: input.ilinkBotId,
        ilink_user_id: input.ilinkUserId,
        logged_in_at: now,
        cursor: '',
        forward_times: [],
        forward_failures: 0,
      }),
      createdAt: now,
      updatedAt: now,
    });
    this.#hub.start(id);
    this.#deps.publishAccount(id);
    return input.label;
  }

  /** 重扫落地：替换 secret、更新会话元数据、重启会话。 */
  async reauthorizeForInstance(input: {
    pluginId: string;
    instanceId: string;
    token: string;
    apiBase: string;
    ilinkBotId: string;
    ilinkUserId: string;
  }): Promise<void> {
    const accountId = await this.store.idByInstance(input.instanceId);
    if (accountId === null) throw new AppError('NOT_FOUND', '该实例的 IM 账号已不存在');
    const account = (await this.store.get(accountId))!;
    const now = this.#deps.clock.now();
    await this.#deps.secrets.setValue(
      this.#deps.instanceOwner.botTokenSecretName(input.pluginId, input.instanceId),
      input.token,
    );
    const config = imConfig(account);
    await this.store.patch(accountId, {
      status: 'connecting',
      lastError: null,
      configJson: JSON.stringify({
        ...config,
        ilink_bot_id: input.ilinkBotId || config.ilinkBotId,
        ilink_user_id: input.ilinkUserId || config.ilinkUserId,
        logged_in_at: now,
        cursor: '',
      }),
      updatedAt: now,
    });
    // apiBase 变化（baseurl 重定向）：表上没有该列的 patch 入参，直接一行 SQL。
    if (input.apiBase !== account.apiBase) {
      await this.#deps.db
        .prepare('update im_accounts set api_base = ? where id = ?')
        .run(input.apiBase, accountId);
    }
    this.#hub.start(accountId);
    this.#deps.publishAccount(accountId);
  }

  /** 幂等拆除（materializer remove / 卸载级联）：停会话、删行（绑定 FK 级联）。 */
  async deleteByInstance(instanceId: string): Promise<void> {
    const accountId = await this.store.idByInstance(instanceId);
    if (accountId === null) return;
    this.#hub.stop(accountId);
    await this.store.delete(accountId);
    this.#deps.publishAccount(accountId);
  }

  /** 删除 Bot 时清它的绑定（账号保留），同 mail。 */
  async prepareBotDeletion(botId: string): Promise<number> {
    return await this.store.deleteBindingsForBot(botId);
  }

  // --- 入站（54 §5） ---------------------------------------------------------------

  /** 新消息批。去重靠作业 dedupeKey（持久、崩溃可恢复）；这里做范围过滤与扇出。 */
  async ingest(accountId: string, messages: readonly ILinkMessage[]): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) return;
    let authorizedUserId = imConfig(account).ilinkUserId;
    const notices: AppNoticePayload[] = [];
    for (const message of messages) {
      // 只处理与授权用户本人的会话：非用户消息、群聊、陌生来源一律丢弃计数（54 §1/§5）。
      if (message.message_type !== 1) continue;
      if (message.group_id !== undefined && message.group_id !== '') continue;
      const authorized = authorizedUserId === '' || message.from_user_id === authorizedUserId;
      if (!authorized) {
        this.#deps.logger.info(
          { accountId, from: 'redacted' },
          'im inbound from unauthorized source dropped',
        );
        continue;
      }
      // 历史版本建号时可能丢失 ilink_user_id（54 §4 #1 实机事故）：授权用户未知时
      // 用第一条入站锁定，后续来源即按此过滤（比「未知则全放行」更严）。
      if (
        authorizedUserId === '' &&
        typeof message.from_user_id === 'string' &&
        message.from_user_id !== ''
      ) {
        authorizedUserId = message.from_user_id;
        await this.#patchConfig(accountId, { ilink_user_id: authorizedUserId });
      }
      if (message.context_token !== undefined && message.context_token !== '') {
        await this.#saveContextToken(accountId, message.context_token);
      }
      const receivedAt = this.#deps.clock.now();
      await this.store.patch(accountId, {
        lastInboundAt: receivedAt,
        updatedAt: receivedAt,
      });
      const text = ilinkMessageText(message);
      if (text.trim() === '') continue;
      const msgId = ilinkMessageId(message);
      // D156：全文入站历史（授权校验之后、路由之前；按 (account, in, ref) 幂等）。
      await this.store.appendHistory({
        accountId,
        direction: 'in',
        refId: msgId,
        text,
        now: receivedAt,
      });
      const bindings = await this.store.bindings(accountId);
      if (bindings.length === 0) {
        notices.push({
          key: unboundNoticeKey(accountId),
          level: 'warning',
          text: `「${account.label}」收到了微信消息，但该账号尚未绑定任何员工——在员工详情 → 插件里勾选绑定后即可用微信对话`,
        });
        continue;
      }
      const pluginId = await this.pluginIdOf(account);
      const eligible = await this.#eligibleBindings(pluginId, bindings);
      if (eligible.length === 0) continue;
      const routing = await this.#routingOf(pluginId);
      if (eligible.length >= 2 && routing === 'agent') {
        await this.#deps.jobs.enqueue({
          type: 'channel_route',
          botId: null,
          conversationId: null,
          payload: { channel: 'im', accountId, msgId },
          priority: 2,
          dedupeKey: imRouteDedupeKey(accountId, msgId),
        });
        continue;
      }
      for (const binding of eligible) {
        const outcome = await this.#fanOutBinding(account, binding, msgId, text);
        notices.push(...outcome.notices);
      }
    }
    for (const notice of notices) this.#deps.notice(notice);
    if (notices.length > 0) this.#deps.publishAccount(accountId);
  }

  /** 有效启用集过滤后的绑定（属主插件未启用的绑定对入站不可见）。 */
  async #eligibleBindings(
    pluginId: string | null,
    bindings: readonly ImBindingRecord[],
  ): Promise<ImBindingRecord[]> {
    if (pluginId === null) return [];
    const eligible: ImBindingRecord[] = [];
    for (const binding of bindings) {
      if (await this.#deps.pluginEnabledForBot(binding.botId, pluginId)) eligible.push(binding);
    }
    return eligible;
  }

  async #routingOf(pluginId: string | null): Promise<'direct' | 'agent'> {
    if (pluginId === null || this.#deps.imRoutingOf === undefined) return 'direct';
    try {
      return await this.#deps.imRoutingOf(pluginId);
    } catch {
      return 'direct';
    }
  }

  /**
   * 62.07 §3 / 62.11 C13：该 IM 账号入站提醒的通知对象（管理员指定的主体）。
   * 无目录 / 未指定 = null（提醒落无主直聊 = 单用户现状）。
   */
  #channelOwner(accountId: string): string | null {
    return this.#deps.principals?.ownerForChannel?.('im', accountId) ?? null;
  }

  /**
   * 入站扇出的准备阶段（启用集过滤 → Bot 存在且 active → 风暴限流 → 打开直聊）。
   * 不写 routed_bot_id、不入队作业；限流时把绑定置暂停并带回提示。
   */
  async #prepareFanOut(
    account: ImAccountRecord,
    binding: ImBindingRecord,
  ): Promise<
    | { ok: true; bot: Bot; conversationId: string; now: number; recent: number[] }
    | { ok: false; notices: AppNoticePayload[]; reason?: 'rate_limited' | 'unavailable' }
  > {
    const notices: AppNoticePayload[] = [];
    const pluginId = await this.pluginIdOf(account);
    if (pluginId === null || !(await this.#deps.pluginEnabledForBot(binding.botId, pluginId))) {
      return { ok: false, notices, reason: 'unavailable' };
    }
    const bot = await this.#deps.bots.get(binding.botId);
    // 建议 ④：候选侧已过滤 active，但候选选出后 Bot 可能被停用——投递前再校验。
    if (bot === null || bot.status !== 'active') {
      return { ok: false, notices, reason: 'unavailable' };
    }
    const now = this.#deps.clock.now();
    const recent = recentImAlerts(binding.alertTimes, now);
    if (imAlertsExceeded(recent.length)) {
      await this.store.setAlertState(binding.accountId, binding.botId, true, recent);
      notices.push({
        key: `im-paused:${binding.accountId}:${binding.botId}`,
        level: 'warning',
        text: `「${account.label}」一小时内唤醒 ${bot.name} 的消息超过上限，该绑定已暂停提醒；可在员工详情里恢复`,
      });
      return { ok: false, notices, reason: 'rate_limited' };
    }
    const channelOwner = this.#channelOwner(binding.accountId);
    const conversation = (
      await this.#deps.conversations.openDirect(
        binding.botId,
        channelOwner !== null ? { ownerPrincipalId: channelOwner } : undefined,
      )
    ).conversation;
    return { ok: true, bot, conversationId: conversation.id, now, recent };
  }

  #alertJob(
    account: ImAccountRecord,
    binding: ImBindingRecord,
    msgId: string,
    text: string,
    conversationId: string,
  ): EnqueueJobInput {
    const key = imAlertDedupeKey(binding.accountId, msgId, binding.botId);
    return {
      type: 'im_alert',
      botId: binding.botId,
      conversationId,
      payload: {
        accountId: binding.accountId,
        botId: binding.botId,
        msgId,
        key,
        channel: account.label,
        summary: imSnippet(text),
      },
      priority: 2,
      dedupeKey: key,
    };
  }

  /**
   * 入队之后的后置副作用（不进事务、失败不回滚已入队作业与 routed_bot_id）：
   * 提醒时间窗 + D111 自动补勾（开关关闭时收到入站 → 置 1 + 一次性提示，永不自动取消）。
   * 只有真正写入成功（归属仍在当前 Bot 且开关确由关闭变开启）才发提示：
   * 并发改绑 / 并发补勾时避免给已转走的旧 Bot 发错误通知或重复系统事件。
   */
  async #completeFanOut(
    binding: ImBindingRecord,
    conversationId: string,
    now: number,
    recent: readonly number[],
    notices: AppNoticePayload[],
  ): Promise<void> {
    await this.store.setAlertState(binding.accountId, binding.botId, false, [...recent, now]);
    if (!binding.forwardEnabled) {
      const enabled = await this.store.setForward(binding.accountId, binding.botId, true, now);
      if (enabled) {
        notices.push({
          key: `im-sync:${binding.accountId}:${binding.botId}`,
          level: 'info',
          text: '检测到你从微信发来消息，已开启同步',
        });
        const systemEvent = await this.#deps.messages.append({
          conversationId,
          senderType: 'system',
          kind: 'system_event',
          event: 'im_sync_enabled',
          text: '检测到你从微信发来消息，已开启同步：员工的回复将自动转发到微信',
        });
        this.#deps.publishMessage(systemEvent);
      }
    }
  }

  /**
   * 按绑定扇出一条入站：启用集过滤 → 风暴限流 → im_alert 作业 → D111 自动补勾。
   * 账号独占绑定，入站只唤醒归属 Bot（幂等键仍含 botId 以兼容历史作业）。
   */
  async #fanOutBinding(
    account: ImAccountRecord,
    binding: ImBindingRecord,
    msgId: string,
    text: string,
  ): Promise<{
    notices: AppNoticePayload[];
    delivered: boolean;
    reason?: 'rate_limited' | 'unavailable';
  }> {
    const prepared = await this.#prepareFanOut(account, binding);
    if (!prepared.ok) {
      return {
        notices: prepared.notices,
        delivered: false,
        ...(prepared.reason !== undefined ? { reason: prepared.reason } : {}),
      };
    }
    const notices: AppNoticePayload[] = [];
    await this.#deps.jobs.enqueue(
      this.#alertJob(account, binding, msgId, text, prepared.conversationId),
    );
    await this.#completeFanOut(
      binding,
      prepared.conversationId,
      prepared.now,
      prepared.recent,
      notices,
    );
    return { notices, delivered: true };
  }

  /** im_alert 作业消费（jobs-runner 调用）：贴卡 + 污点 + 唤醒（幂等）。 */
  async runAlertJob(job: JobRow): Promise<void> {
    const payload = parseAlert(job.payload_json);
    if (payload === null) {
      this.#deps.logger.warn({ jobId: job.id }, 'im_alert job with malformed payload');
      return;
    }
    const account = await this.store.get(payload.accountId);
    if (account === null) return;
    if (!(await this.store.bindings(account.id)).some((binding) => binding.botId === payload.botId))
      return;
    // 入队到投递之间 Bot 可能移除了该插件：投递前复检启用集。
    const alertPluginId = await this.pluginIdOf(account);
    if (
      alertPluginId === null ||
      !(await this.#deps.pluginEnabledForBot(payload.botId, alertPluginId))
    )
      return;
    const owner = this.#channelOwner(account.id);
    const conversationId =
      job.conversation_id ??
      (
        await this.#deps.conversations.openDirect(
          payload.botId,
          owner !== null ? { ownerPrincipalId: owner } : undefined,
        )
      ).conversation.id;
    if (!(await this.#cardExists(conversationId, payload.key))) {
      const card = await this.#deps.messages.append({
        conversationId,
        senderType: 'system',
        kind: 'card',
        cardType: IM_CARD_TYPE,
        cardIm: {
          imEvent: 'arrived',
          imAccountId: account.id,
          imKey: payload.key,
          imChannel: payload.channel,
          imSummary: payload.summary,
        },
      });
      this.#deps.publishMessage(card);
    }
    await this.#deps.taint.mark(payload.botId, conversationId);
    if (await this.#wakeExists(conversationId, payload.accountId, payload.msgId)) return;
    const text = [
      `im_alert ${payload.accountId} ${payload.msgId}`,
      untrustedBlock(`渠道：${payload.channel}\n内容：${payload.summary}`),
    ].join('\n');
    await this.#deps.deliverAlert({ botId: payload.botId, conversationId, text });
  }

  async #cardExists(conversationId: string, key: string): Promise<boolean> {
    const dialect = this.#deps.db.dialect;
    const row = await this.#deps.db
      .prepare(
        `select 1 from messages where conversation_id = ? and kind = 'card' and ${sqlJsonText(dialect, 'content_json', '$.imKey')} = ? limit 1`,
      )
      .get(conversationId, key);
    return row !== undefined;
  }

  async #wakeExists(conversationId: string, accountId: string, msgId: string): Promise<boolean> {
    const prefix = `im_alert ${accountId} ${msgId}`;
    const dialect = this.#deps.db.dialect;
    return (
      (await this.#deps.db
        .prepare(
          `select 1 from messages where conversation_id = ? and kind = 'system_event'
           and ${sqlJsonText(dialect, 'content_json', '$.event')} = ?
           and substr(${sqlJsonText(dialect, 'content_json', '$.text')}, 1, ?) = ? limit 1`,
        )
        .get(conversationId, IM_ALERT_EVENT, prefix.length, prefix)) !== undefined
    );
  }

  // --- 出站：自动转发（54 §6，D110） -------------------------------------------------

  /**
   * forwarder 信号入口（forwarder.ts 订阅 message.created 后调用）：只取 Bot 在
   * 私聊里的最终文本回复；对开启同步且属主插件已启用的账号入队 im_forward。
   */
  async enqueueForwards(input: {
    conversationId: string;
    messageId: string;
    botId: string;
    text: string;
  }): Promise<void> {
    const bindings = (await this.store.bindingsForBot(input.botId)).filter(
      (binding) => binding.forwardEnabled,
    );
    for (const binding of bindings) {
      const account = await this.store.get(binding.accountId);
      if (account === null) continue;
      const owner = await this.pluginIdOf(account);
      if (owner === null) continue;
      // 属主插件未 ∈ Bot 有效启用集：绑定对转发不可见（54 §5 同一纪律）。
      if (!(await this.#deps.pluginEnabledForBot(input.botId, owner))) continue;
      // D156：前缀总是加，加在正文截断（2000 字）之后，不占正文额度。
      const prefix = await this.#prefixFor(account.id, input.botId);
      await this.#deps.jobs.enqueue({
        type: 'im_forward',
        botId: input.botId,
        conversationId: input.conversationId,
        payload: {
          accountId: account.id,
          botId: input.botId,
          conversationId: input.conversationId,
          messageId: input.messageId,
          text: prefix + input.text,
        },
        priority: 2,
        dedupeKey: imForwardDedupeKey(input.messageId, account.id),
      });
    }
  }

  /**
   * D156 出站前缀：同一微信账号的绑定集合内同名 Bot 追加 4 位 id 消歧；
   * Bot 不存在时退回 botId 作显示名。
   */
  async #prefixFor(accountId: string, botId: string): Promise<string> {
    const boundIds = new Set((await this.store.bindings(accountId)).map((row) => row.botId));
    boundIds.add(botId);
    const boundBots: Array<{ id: string; name: string }> = [];
    for (const id of boundIds) {
      const bot = await this.#deps.bots.get(id);
      boundBots.push({ id, name: bot?.name ?? id });
    }
    const target = boundBots.find((candidate) => candidate.id === botId) ?? {
      id: botId,
      name: botId,
    };
    return imBotPrefix(target, boundBots);
  }

  /** im_forward 作业消费：发送 + 台账 + 限流 + 退避放弃（54 §6）。 */
  async runForwardJob(job: JobRow): Promise<void> {
    const payload = parseForward(job.payload_json);
    if (payload === null) {
      this.#deps.logger.warn({ jobId: job.id }, 'im_forward job with malformed payload');
      return;
    }
    const account = await this.store.get(payload.accountId);
    if (account === null) return;
    const binding = (await this.store.bindings(account.id)).find(
      (row) => row.botId === payload.botId && row.forwardEnabled,
    );
    if (binding === undefined) return;
    if (account.status === 'auth_failed') {
      this.#forwardNoticeOnce(
        account,
        '「{label}」微信登录已失效，转发停止；请重新扫码'.replace('{label}', account.label),
      );
      return;
    }
    if (account.status === 'paused') {
      this.#forwardNoticeOnce(account, `「${account.label}」微信会话暂停中，本条暂不转发`);
      return;
    }
    const pluginId = await this.pluginIdOf(account);
    if (pluginId === null || !(await this.#deps.pluginEnabledForBot(payload.botId, pluginId)))
      return;
    const token = await this.tokenOf(account.id);
    if (token === null) {
      this.#forwardNoticeOnce(account, `「${account.label}」凭据不可用，请重新扫码`);
      return;
    }
    const now = this.#deps.clock.now();
    const config = imConfig(account);
    if (imForwardsExceeded(recentImForwards(config.forwardTimes, now).length)) {
      this.#forwardNoticeOnce(account, `「${account.label}」一小时内转发已达上限，本条已跳过`);
      return;
    }
    const client =
      this.#deps.openClient?.(account) ??
      new ILinkClient({ apiBase: account.apiBase, logger: this.#deps.logger });
    let result;
    try {
      result = await client.sendText({
        token,
        toUserId: config.ilinkUserId,
        text: payload.text,
      });
    } catch (error) {
      if (error instanceof ILinkSessionExpiredError) {
        await this.store.patch(account.id, {
          status: 'paused',
          lastError: 'iLink 会话暂停（-14）',
          updatedAt: now,
        });
        this.#forwardNoticeOnce(
          account,
          `「${account.label}」微信会话被服务器暂停，转发暂停一小时`,
        );
        this.#deps.publishAccount(account.id);
        return;
      }
      throw error;
    }
    // 主动发送被服务器拒绝时的自动降级：用最近一次入站的 context_token 重试
    // （54 §11-1 的保守模式兜底；PoC 定案后保留为兼容路径）。
    if (!result.ok) {
      const contextToken = await this.#recentContextToken(account.id);
      if (contextToken !== null) {
        const retry = await client.sendText({
          token,
          toUserId: config.ilinkUserId,
          text: payload.text,
          contextToken,
        });
        if (retry.ok) result = retry;
      }
    }
    if (!result.ok) {
      const failures = config.forwardFailures + 1;
      await this.#saveForwardState(account.id, config, { failure: true });
      if (failures >= FORWARD_RETRY_MAX) {
        this.#forwardNoticeOnce(
          account,
          `「${account.label}」转发连续失败（${result.code}）：${result.errmsg || '未知错误'}`,
        );
      }
      throw new AppError('INTERNAL', `im_forward failed (${result.code}): ${result.errmsg}`);
    }
    await this.#saveForwardState(account.id, config, { failure: false });
    await this.store.patch(account.id, {
      lastOutboundAt: now,
      status: 'ready',
      lastError: null,
      updatedAt: now,
    });
    // D156：出站历史记实际发送串（含前缀）；按 (account, out, messageId) 幂等。
    await this.store.appendHistory({
      accountId: account.id,
      direction: 'out',
      botId: payload.botId,
      refId: payload.messageId,
      text: payload.text,
      now,
    });
    this.#deps.recordEgress?.({
      action: 'im_forward',
      channel: `im-${account.transport}`,
      target: account.label,
      accountId: account.id,
      botId: payload.botId,
      conversationId: payload.conversationId,
      messageId: payload.messageId,
      chars: payload.text.length,
    });
  }

  async #saveForwardState(
    accountId: string,
    config: ReturnType<typeof imConfig>,
    opts: { failure: boolean },
  ): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) return;
    const now = this.#deps.clock.now();
    const times = opts.failure
      ? config.forwardTimes
      : [...recentImForwards(config.forwardTimes, now), now];
    const failures = opts.failure ? config.forwardFailures + 1 : 0;
    await this.#patchConfig(accountId, { forward_times: times, forward_failures: failures });
  }

  #forwardNoticeOnce(account: ImAccountRecord, text: string): void {
    this.#deps.notice({ key: forwardFailNoticeKey(account.id), level: 'warning', text });
  }

  // --- 会话回调 ---------------------------------------------------------------------

  async #onSessionReady(accountId: string): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) return;
    if (account.status !== 'ready') {
      await this.store.patch(accountId, {
        status: 'ready',
        lastError: null,
        updatedAt: this.#deps.clock.now(),
      });
      this.#deps.publishAccount(accountId);
    }
    if (this.#connectionNoticeShown.has(accountId)) {
      this.#connectionNoticeShown.delete(accountId);
      this.#deps.notice({
        key: connectionNoticeKey(accountId),
        level: 'info',
        text: '',
        dismiss: true,
      });
    }
  }

  async #onSessionFailure(accountId: string, error: string, streak: number): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) return;
    await this.store.patch(accountId, {
      status: 'error',
      lastError: error.slice(0, 300),
      updatedAt: this.#deps.clock.now(),
    });
    if (streak >= CONNECTION_NOTICE_STREAK && !this.#connectionNoticeShown.has(accountId)) {
      this.#connectionNoticeShown.add(accountId);
      this.#deps.notice({
        key: connectionNoticeKey(accountId),
        level: 'warning',
        text: `「${account.label}」微信连接中断，正在自动重连（${error.slice(0, 120)}）`,
      });
    }
    this.#deps.publishAccount(accountId);
  }

  async #onSessionExpired(accountId: string): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) return;
    await this.store.patch(accountId, {
      status: 'paused',
      lastError: 'iLink 会话暂停（-14），一小时后自动重试',
      updatedAt: this.#deps.clock.now(),
    });
    this.#deps.notice({
      key: connectionNoticeKey(accountId),
      level: 'warning',
      text: `「${account.label}」微信会话被服务器暂停一小时，之后自动恢复`,
    });
    this.#deps.publishAccount(accountId);
  }

  async #onAuthFailed(accountId: string): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) return;
    await this.store.patch(accountId, {
      status: 'auth_failed',
      lastError: '登录已失效，请重新扫码',
      updatedAt: this.#deps.clock.now(),
    });
    this.#deps.notice({
      key: connectionNoticeKey(accountId),
      level: 'error',
      text: `「${account.label}」微信登录已失效：打开扩展中心该插件的管理页重新扫码`,
    });
    this.#deps.publishAccount(accountId);
  }

  async #saveCursor(accountId: string, cursor: string): Promise<void> {
    await this.#patchConfig(accountId, { cursor });
  }

  async #saveContextToken(accountId: string, token: string): Promise<void> {
    await this.#patchConfig(accountId, {
      context_token: token,
      context_token_at: this.#deps.clock.now(),
    });
    this.#contextTokens.set(accountId, token);
  }

  /**
   * config_json 的唯一写入口：以原始记录（snake_case）为底合并补丁。绝不能
   * 用 imConfig() 的解析视图回写——那样会丢掉未建模的键（含 ilink_user_id），
   * 转发因此拿到空 to_user_id（线上 2026-11-03）。
   */
  async #patchConfig(accountId: string, patch: Record<string, unknown>): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) return;
    let raw: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(account.configJson);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        raw = parsed as Record<string, unknown>;
      }
    } catch {
      // 损坏的配置从空开始，后续写入重建。
    }
    await this.store.patch(accountId, {
      configJson: JSON.stringify({ ...normalizeImConfig(raw), ...patch }),
      updatedAt: this.#deps.clock.now(),
    });
  }

  async #recentContextToken(accountId: string): Promise<string | null> {
    const cached = this.#contextTokens.get(accountId);
    if (cached !== undefined) return cached;
    const account = await this.store.get(accountId);
    if (account === null) return null;
    try {
      const raw = JSON.parse(account.configJson) as Record<string, unknown>;
      if (typeof raw.context_token !== 'string' || raw.context_token === '') return null;
      return raw.context_token;
    } catch {
      return null;
    }
  }

  readonly #contextTokens = new Map<string, string>();

  // --- RPC 面 -----------------------------------------------------------------------

  async listAccounts(): Promise<ImAccount[]> {
    const accounts: ImAccount[] = [];
    for (const account of await this.store.listActive()) {
      accounts.push(await this.publicAccount(account));
    }
    return accounts;
  }

  async publicAccount(account: ImAccountRecord): Promise<ImAccount> {
    const bindings = await this.store.bindings(account.id);
    const pluginId = await this.pluginIdOf(account);
    return {
      id: account.id,
      transport: account.transport,
      apiBase: account.apiBase,
      label: account.label,
      status: account.status,
      lastError: account.lastError,
      lastInboundAt: account.lastInboundAt,
      lastOutboundAt: account.lastOutboundAt,
      config: (() => {
        try {
          const raw = normalizeImConfig(JSON.parse(account.configJson) as Record<string, unknown>);
          const {
            cursor: _cursor,
            forward_times: _f,
            forward_failures: _ff,
            context_token: _ct,
            context_token_at: _cta,
            last_routed_bot: _lastRouted,
            ...safe
          } = raw;
          return safe;
        } catch {
          return {};
        }
      })(),
      botIds: bindings.map((binding) => binding.botId),
      forwardBotIds: bindings
        .filter((binding) => binding.forwardEnabled)
        .map((binding) => binding.botId),
      alertPausedBotIds: bindings
        .filter((binding) => binding.alertsPaused)
        .map((binding) => binding.botId),
      instanceId: account.instanceId,
      pluginId: pluginId ?? '',
      pluginName: pluginId === null ? null : await this.#deps.instanceOwner.pluginName(pluginId),
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    };
  }

  async setBots(accountId: string, botIds: readonly string[]): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) throw new AppError('NOT_FOUND', '账号不存在');
    const unique = [...new Set(botIds)];
    if (unique.length > IM_MAX_BOUND_BOTS) {
      throw new AppError('INVALID_INPUT', `一个微信账号最多绑定 ${IM_MAX_BOUND_BOTS} 个员工`);
    }
    const changed = await this.store.replaceBots(accountId, unique, this.#deps.clock.now());
    if (changed) this.#deps.publishAccount(accountId);
  }

  async setForward(accountId: string, botId: string, enabled: boolean): Promise<void> {
    const account = await this.store.get(accountId);
    if (account === null) throw new AppError('NOT_FOUND', '账号不存在');
    const changed = await this.store.setForward(accountId, botId, enabled, this.#deps.clock.now());
    if (changed) this.#deps.publishAccount(accountId);
  }

  // --- D156 后台路由适配口（im/routing-adapter.ts 使用） ----------------------------

  /** 候选 Bot（按绑定 created_at 升序；只含状态 active 且启用集通过者）。 */
  async routingCandidates(accountId: string): Promise<
    Array<{
      id: string;
      name: string;
      bio: string;
      expertise: string;
      responsibilities: string;
    }>
  > {
    const account = await this.store.get(accountId);
    if (account === null) return [];
    const pluginId = await this.pluginIdOf(account);
    if (pluginId === null) return [];
    const bindings = await this.store.bindings(accountId);
    const candidates: Array<{
      id: string;
      name: string;
      bio: string;
      expertise: string;
      responsibilities: string;
    }> = [];
    for (const binding of bindings) {
      if (!(await this.#deps.pluginEnabledForBot(binding.botId, pluginId))) continue;
      const bot = await this.#deps.bots.get(binding.botId);
      if (bot === null || bot.status !== 'active') continue;
      candidates.push({
        id: bot.id,
        name: bot.name,
        bio: (bot.bio || bot.profile.identity.bio || '').slice(0, 500),
        expertise: (bot.profile.role.expertise || '').slice(0, 500),
        responsibilities: (bot.profile.role.responsibilities || '').slice(0, 500),
      });
    }
    return candidates;
  }

  /** 最近 `maxRounds` 轮（默认 IM_ROUTING_DEFAULT_ROUNDS）历史；
   * `excludeInRefId` 非空时排除该入站消息（当前新消息单独放 <new_message>，不重复）。 */
  async routingRecentRounds(
    accountId: string,
    maxRounds: number = IM_ROUTING_DEFAULT_ROUNDS,
    excludeInRefId?: string,
  ): Promise<ImHistoryRound[]> {
    const rows = await this.store.recentHistory(accountId);
    const entries = rows
      .filter(
        (row) =>
          !(excludeInRefId !== undefined && row.direction === 'in' && row.refId === excludeInRefId),
      )
      .map(historyEntryOf);
    return recentImRounds(entries, maxRounds);
  }

  /** 往前翻页：`beforeSeq` 之前最近 `maxRounds` 轮。 */
  async routingEarlierRounds(
    accountId: string,
    beforeSeq: number,
    maxRounds: number,
  ): Promise<{ rounds: ImHistoryRound[]; nextBeforeSeq: number | null; hasMore: boolean }> {
    const rows = await this.store.historyBefore(accountId, beforeSeq, 500);
    const rounds = recentImRounds(rows.map(historyEntryOf), maxRounds);
    let nextBeforeSeq: number | null = null;
    for (const round of rounds) {
      const oldest = imRoundOldestSeq(round);
      if (oldest !== null && (nextBeforeSeq === null || oldest < nextBeforeSeq)) {
        nextBeforeSeq = oldest;
      }
    }
    const hasMore =
      nextBeforeSeq !== null ? await this.store.hasHistoryBefore(accountId, nextBeforeSeq) : false;
    return { rounds, nextBeforeSeq, hasMore };
  }

  async routingInbound(
    accountId: string,
    msgId: string,
  ): Promise<{
    seq: number;
    text: string;
    createdAt: number;
    routedBotId: string | null;
  } | null> {
    const row = await this.store.historyByRef(accountId, 'in', msgId);
    return row === null
      ? null
      : { seq: row.seq, text: row.text, createdAt: row.createdAt, routedBotId: row.routedBotId };
  }

  async routingLastBot(accountId: string): Promise<string | null> {
    const account = await this.store.get(accountId);
    if (account === null) return null;
    const last = imConfig(account).lastRoutedBot;
    return last === '' ? null : last;
  }

  /**
   * 把入站消息投递给路由结果 Bot。成功后记 im_history.routed_bot_id 与
   * config_json.last_routed_bot。
   *
   * 幂等与并发（审查 M3 / I1 / I2）：
   * - 占位（routed_bot_id 条件写）与 im_alert 作业入队在同一 DB 事务：要么同时在
   *   要么同时不在，不会留下「已路由但无作业」或「有作业但占位被释放」；
   * - 已路由到同一 Bot 返回 `{delivered:true, routedBotId}`；已被其他 Bot 占用返回
   *   `{delivered:false, reason:'already_routed', routedBotId}`（不报假成功）；
   * - 入队之后的后置副作用（last_routed_bot / 提醒时间窗 / 自动补勾）失败不回滚、
   *   不释放占位，重试走幂等短路。
   */
  async deliverRouted(
    accountId: string,
    botId: string,
    msgId: string,
  ): Promise<ChannelDeliverResult> {
    const account = await this.store.get(accountId);
    if (account === null) return { delivered: false, reason: 'unavailable' };
    const inbound = await this.store.historyByRef(accountId, 'in', msgId);
    if (inbound === null) return { delivered: false, reason: 'unavailable' };
    if (inbound.routedBotId !== null) {
      return inbound.routedBotId === botId
        ? { delivered: true, routedBotId: inbound.routedBotId }
        : { delivered: false, reason: 'already_routed', routedBotId: inbound.routedBotId };
    }
    const binding = (await this.store.bindings(accountId)).find((row) => row.botId === botId);
    if (binding === undefined) return { delivered: false, reason: 'unavailable' };
    const prepared = await this.#prepareFanOut(account, binding);
    if (!prepared.ok) {
      for (const notice of prepared.notices) this.#deps.notice(notice);
      if (prepared.notices.length > 0) this.#deps.publishAccount(accountId);
      return prepared.reason === undefined
        ? { delivered: false }
        : { delivered: false, reason: prepared.reason };
    }
    const job = this.#alertJob(account, binding, msgId, inbound.text, prepared.conversationId);
    // 审查 I2：占位与作业入队同一事务（tx 上只做 DB 写，不 await 其它会走 root handle 的调用）。
    const claimed = await this.#deps.db.transaction(
      async (tx) => {
        const won = await this.store.claimHistoryRouted(accountId, 'in', msgId, botId, tx);
        if (!won) {
          const row = await this.store.historyByRef(accountId, 'in', msgId, tx);
          return { won: false as const, routedBotId: row?.routedBotId ?? null };
        }
        await this.#deps.jobs.enqueue(job, tx);
        return { won: true as const };
      },
      { mode: 'immediate' },
    );
    if (!claimed.won) {
      if (claimed.routedBotId === botId) return { delivered: true, routedBotId: botId };
      return claimed.routedBotId === null
        ? { delivered: false, reason: 'unavailable' }
        : { delivered: false, reason: 'already_routed', routedBotId: claimed.routedBotId };
    }
    // 占位与作业已提交：此后任何后置副作用失败都不得释放占位 / 回滚作业（审查 I2）。
    try {
      await this.#patchConfig(accountId, { last_routed_bot: botId });
    } catch (error) {
      this.#deps.logger.warn(
        { accountId, msgId, botId, error: error instanceof Error ? error.message : String(error) },
        'deliverRouted: patch last_routed_bot failed (claim kept)',
      );
    }
    const notices: AppNoticePayload[] = [];
    try {
      await this.#completeFanOut(
        binding,
        prepared.conversationId,
        prepared.now,
        prepared.recent,
        notices,
      );
    } catch (error) {
      this.#deps.logger.warn(
        { accountId, msgId, botId, error: error instanceof Error ? error.message : String(error) },
        'deliverRouted: post-enqueue side effects failed (claim kept)',
      );
    }
    for (const notice of notices) this.#deps.notice(notice);
    if (notices.length > 0) this.#deps.publishAccount(accountId);
    return { delivered: true, routedBotId: botId };
  }

  async #apiBaseForPlugin(pluginId: string): Promise<string> {
    void pluginId;
    return 'https://ilinkai.weixin.qq.com';
  }
}

export const IM_FORWARD_RETRY_MAX = FORWARD_RETRY_MAX;
export const IM_FORWARD_NOTICE_STREAK = FORWARD_NOTICE_STREAK;
