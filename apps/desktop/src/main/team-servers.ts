import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import {
  chmod as fsChmod,
  rename as fsRename,
  unlink as fsUnlink,
  writeFile as fsWriteFile,
} from 'node:fs/promises';
import type { ZodType } from 'zod';
import {
  DELEGATION_RESULT_MAX_CHARS,
  LOCAL_BOTS_FIELD_MAX_CHARS,
  LOCAL_BOTS_REPORT_MAX_BOTS,
  parseBotKind,
  botsListOutputSchema,
  okOutputSchema,
  platformTeamServersAddInputSchema,
  platformTeamServersLoginInputSchema,
  platformTeamServersProbeInputSchema,
  platformTeamServersRenameInputSchema,
  platformTeamServersServerHashInputSchema,
  platformTeamServersSetEnabledInputSchema,
  platformTeamServersSwitchAccountInputSchema,
  teamDelegationInboundCancelInputSchema,
  teamDelegationInboundInputSchema,
  teamDelegationInboundOutputSchema,
  teamDelegationLocalBotsOutputSchema,
  teamDelegationPendingOutputSchema,
  teamDelegationUpdateInputSchema,
  teamDirectoryMessageBotOutputSchema,
  teamDirectoryStatusOutputSchema,
  teamLocalBotsReportInputSchema,
  teamLocalDelegationReportInputSchema,
  teamLocalDelegationsPendingOutputSchema,
  teamMessageInboundInputSchema,
  teamRemoteDelegateOutputSchema,
  teamRemoteMessageOutputSchema,
  type PlatformTeamDelegationPayload,
  type PlatformTeamServersProbeOutput,
  type TeamDelegationInboundInput,
  type TeamDelegationPendingItem,
  type TeamDirectoryBotCard,
  type TeamDirectoryCancelInput,
  type TeamDirectoryDelegateInput,
  type TeamDirectoryDelegateOutput,
  type TeamDirectoryMessageBotInput,
  type TeamDirectoryMessageBotOutput,
  type TeamDirectoryStatusInput,
  type TeamDirectoryStatusOutput,
  type TeamLocalBotCard,
  type TeamLocalDelegationReportInput,
  type TeamServerEntry,
  type TeamServerStatus,
} from '@kepcup/shared';
import { remoteProfileHash } from './remote-mode';
import {
  TeamServerBridge,
  openTeamSocket,
  type BridgeChannel,
  type BridgePortLike,
  type BridgeTeamEventName,
  type OpenTeamSocket,
  type TeamConnectionStatus,
} from './team-bridge';

/**
 * T7 步骤 1（T7 §2「凭据与多账号」）：桌面融合视图的团队服务器注册表与凭据管理。
 *
 * 状态文件 `<userData>/team-servers.json`：每服务器（`serverHash` = sha256(url) 前
 * 16 hex，与 `remoteProfileHash` 同一实现——复用、不造第二种哈希）下多个曾登录的
 * 成员账号（登录选择器数据，62.10 §4），同一时刻每服务器一个 `activeMemberId`。
 * 每服务器另有本机 `enabled` 开关（默认 true）：停用 = 断桥 + 渲染层来源休眠，
 * 配置与 token 全部保留；启用立即按 active token 重连（无 token 则等登录）。
 * **懒初始化**：构造零副作用，状态文件只在首个 add / login 时创建，连接只在显式
 * connect 时建立——未配置团队服务器时主进程行为零变化（无文件、无连接、无事件）。
 *
 * token 经 `safeStorage.encryptString` 加密落同文件（base64 `tokenVault` 字段）；
 * `safeStorage.isEncryptionAvailable()` 为 false 时**拒绝保存 token**（DEV-143：
 * remember 强制 false，token 仅本次会话内存持有，不写明文、不做自制加密兜底）。
 * token 永不出主进程：list 输出没有任何 token 字段，也不提供把 token 交给渲染层的
 * 方法；登录（密码）由主进程直接 fetch，不进渲染层。
 *
 * 错误约定（渲染层据此解析）：ipc invoke 失败 reject 的 `Error.message` =
 * `JSON.stringify({code, message, details?})`（code 取 shared ERROR_CODES；登录
 * 401 透传团队服务器口径 `INVALID_CREDENTIALS`）；JSON.parse 失败按通用错误处理。
 *
 * 本模块不 import electron：safeStorage / MessageChannelMain / webContents 发送
 * 均经构造注入（测试用 fake）。
 */

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface TeamServersDeps {
  /** 状态文件完整路径（`<userData>/team-servers.json`）。 */
  statePath(): string;
  safeStorage: SafeStorageLike;
  fetch: typeof fetch;
  /** 读状态文件；文件不存在返回 null（不抛）。 */
  readFile(path: string): Promise<string | null>;
  writeFile(path: string, contents: string): Promise<void>;
  createChannel(): BridgeChannel;
  /** port2 → 渲染层（index.ts 接 webContents.postMessage('team-port', …)）。 */
  postPort(serverHash: string, port: BridgePortLike, activeMemberId: string | null): void;
  openSocket?: OpenTeamSocket;
  /** 状态 / 名单有任何变化时通知渲染层（ipc 事件 team-servers:changed）。 */
  onChanged(): void;
  /** 主进程只允许 console.warn / console.error（BR-P13-008：无文案进程）。 */
  log?(message: string, error?: unknown): void;
  /**
   * 端口 B 调用 core 平台方法（跨实例委派：`teamDelegation.*`，index.ts 注入
   * coreHost.callPlatform 的延迟包装）。缺省 = 未装配：名册上报 / 反向入站执行 /
   * 重连对账全部跳过（未接 core 的宿主行为不变）。
   */
  callPlatform?: (method: string, input?: unknown) => Promise<unknown>;
}

/** ipcMain.handle 的最小结构面（测试注入用）。 */
export type IpcRegistrar = (
  channel: string,
  handler: (event: unknown, input: unknown) => unknown,
) => void;

interface StoredAccount {
  memberId: string;
  username: string;
  displayName: string;
  /** true = token 已加密落盘（tokenVault 非空）；false = 仅内存 / 无 token。 */
  remembered: boolean;
  /** safeStorage 加密后的 token（base64）；null = 未落盘。 */
  tokenVault: string | null;
}

interface StoredServer {
  url: string;
  /** 用户在本机起的显示名（'' = 未设，UI 回退显示 url；不上传服务器）。 */
  name: string;
  /**
   * 该服务器是否启用（默认 true；旧状态文件没有该字段 = 启用）。关闭 = 停止
   * 桥接、不参与渲染层来源清单，但地址 / 账号 / token 等配置全部保留。
   */
  enabled: boolean;
  activeMemberId: string | null;
  accounts: StoredAccount[];
}

interface StateFile {
  version: 1;
  servers: Record<string, StoredServer>;
}

/** 错误约定（见文件头）：message 就是 JSON 载荷，渲染层直接 JSON.parse。 */
export function teamRpcError(code: string, message: string, details?: unknown): Error {
  const payload = details === undefined ? { code, message } : { code, message, details };
  const error = new Error(JSON.stringify(payload));
  error.name = 'TeamServersError';
  return error;
}

/**
 * 状态文件落盘（0600 + 原子替换）：先写同目录临时文件并 chmod，再 rename 覆盖
 * 目标——进程在写一半退出 / 并发写都不会留下半截 team-servers.json；fs.writeFile
 * 的 `mode` 只在**新建**文件时生效，临时文件写后补 chmod 保证目标恒为 owner-only
 * （内容是 safeStorage 密文，权限面仍然最小化；index.ts 把本函数注入 writeFile）。
 */
export async function writeTeamServersState(path: string, contents: string): Promise<void> {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await fsWriteFile(temp, contents, { encoding: 'utf8', mode: 0o600 });
    await fsChmod(temp, 0o600);
    await fsRename(temp, path);
  } catch (error) {
    await fsUnlink(temp).catch(() => undefined);
    throw error;
  }
}

function parseJsonInput<T>(schema: ZodType<T>, input: unknown): T {
  const check = schema.safeParse(input);
  if (!check.success) throw teamRpcError('INVALID_INPUT', '参数不合法');
  return check.data;
}

/**
 * URL 校验与规范化（规则与 `resolveRemoteMode` 一致：http/https、无内嵌凭据、
 * 剥离 query / hash），错误文案面向「添加团队服务器」的设置界面（不借道环境变量名）。
 */
export function normalizeTeamServerUrl(raw: string): string {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw teamRpcError('INVALID_INPUT', '服务器地址不能为空');
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw teamRpcError('INVALID_INPUT', `不是合法 URL：${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw teamRpcError('INVALID_INPUT', `只支持 http / https 地址：${raw}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw teamRpcError('INVALID_INPUT', '地址不能内嵌用户名 / 密码');
  }
  return new URL(parsed.origin + parsed.pathname).toString();
}

/** `${url}/path` 拼接（规范化 url 可能带也可能不带尾斜杠）。 */
function joinServerPath(url: string, path: string): string {
  return `${url.replace(/\/$/, '')}${path}`;
}

/**
 * 健康检查失败原因（设置界面弹框展示）：fetch 的顶层 message 常常只有
 * `fetch failed`，真正的 DNS / 连接错误在 `cause` 里——两层都带上。
 */
function probeErrorDetail(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as { cause?: unknown }).cause;
  if (cause instanceof Error && cause.message.length > 0 && cause.message !== error.message) {
    return `${error.message}（${cause.message}）`;
  }
  return error.message;
}

/** sha256(url) 前 16 hex——与 remoteProfileHash 同一实现（导出复用，勿造第二种）。 */
export function teamServerHash(url: string): string {
  return remoteProfileHash(url);
}

/** 健康检查超时（添加流程的 whoami 探测；不长期挂死设置界面）。 */
const PROBE_TIMEOUT_MS = 6_000;

/** 跨实例委派（步骤 5/6）：成员 RPC 超时与名册 / 回传参数。 */
const MEMBER_RPC_TIMEOUT_MS = 20_000;
const ROSTER_REPORT_TIMEOUT_MS = 15_000;
const LOCAL_DELEGATION_REPORT_TIMEOUT_MS = 15_000;
/** 串行链里 core 平台调用的超时上限（防单次挂住阻塞该服务器后续全部事件）。 */
const PLATFORM_CALL_TIMEOUT_MS = 30_000;
/** 正向对账单次 remoteDelegateStatus 的 id 上限（对齐 shared schema 的 max 50）。 */
const REMOTE_STATUS_BATCH_MAX = 50;
const ROSTER_DEBOUNCE_MS = 500;
const OUTBOX_RETRY_BACKOFF_MS = [1_000, 2_000, 5_000] as const;
/** outbox 单条回传的最大定时重试次数（超限后保留 entry，等下次重连重新冲刷）。 */
const OUTBOX_MAX_RETRIES = 10;
/** 团队端明确拒绝的永久错误码：重试也不会成功，直接丢弃该 entry。 */
const OUTBOX_PERMANENT_ERROR_CODES: ReadonlySet<string> = new Set([
  'FORBIDDEN',
  'INVALID_INPUT',
  'NOT_FOUND',
]);
const REPORT_ERROR_MAX_CHARS = 500;

/** 每服务器的跨实例委派运行态（名册 revision / 去重指纹 / 串行链 / 连接代次）。 */
interface ServerRemoteState {
  /** 连接代次（每次 connected 递增；在途对账任务据此判断是否已过期）。 */
  epoch: number;
  /** 名册上报版本，单调递增。 */
  rosterRevision: number;
  /**
   * 该服务器是否已拒绝过 `kind`（旧版团队端 strict 名册契约）：true 时后续名册
   * 上报直接去掉 `kind`，不再先试错一次；断开 / 重连 / 换账号时由
   * `#clearRemoteState` 重置，重连后再试一次（服务器可能已升级）。
   */
  rosterKindDowngrade: boolean;
  /** 上次成功上报的 `{deviceName, bots}` 指纹（debounce 重报去重用）。 */
  lastRosterFingerprint: string | null;
  /** platform.localBotsChanged 的 debounce 定时器。 */
  rosterTimer: ReturnType<typeof setTimeout> | null;
  /** 同一服务器的远程任务串行链（重连对账 → 事件按到达顺序）。 */
  chain: Promise<void>;
  /** 已进入终态的反向委派 requestId（单调性保护：忽略随后到达的非终态回传）。 */
  terminalReports: Set<string>;
  /**
   * 反向入站 requestId → 受理该请求的成员（平台事件的来源成员复核用）：
   * 换账号后保留旧成员记录，旧成员任务的平台事件（含终态回传后到达的迟到 /
   * 重复事件）据此在本地丢弃、不用新成员 token 回传；仅在 remove / shutdown
   * 随 remoteState（drop: true）整体释放。
   */
  inboundMembers: Map<string, string>;
}

/** 待回传的 `team.bots.localDelegations.report`（同一 requestId 只保留最新一份）。 */
interface OutboxEntry {
  serverHash: string;
  report: TeamLocalDelegationReportInput;
  attempts: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: boolean;
}

/** core 平台端口不可用（core 重启窗口）——不是业务失败，不回报 failed。 */
function isCoreUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /core (platform port not connected|process exited|platform port closed)|core not running/i.test(
    message,
  );
}

/** 终态集合（反向委派回传的单调性判定用）。 */
function isTerminalReportStatus(status: TeamLocalDelegationReportInput['status']): boolean {
  return status === 'completed' || status === 'failed' || status === 'cancelled';
}

/** 取出错误对象上的业务错误码（bridge 的 toRequestError 透传团队端 code）。 */
function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/** 去掉本机 Bot 名片上的可选 `kind`（兼容旧团队端 strict 名册契约）。 */
function stripBotKinds(bots: TeamLocalBotCard[]): TeamLocalBotCard[] {
  return bots.map((bot) =>
    bot.kind === undefined
      ? bot
      : {
          id: bot.id,
          name: bot.name,
          bio: bot.bio,
          expertise: bot.expertise,
          responsibilities: bot.responsibilities,
          butler: bot.butler,
        },
  );
}

/**
 * 给一次 async 调用加超时上限：串行链里任一调用挂住都只牺牲自己，不阻塞该服务器
 * 后续全部任务。超时 reject 一个普通 Error（调用方按失败记日志并继续）。
 */
async function withTimeout<T>(run: () => Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(run),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export class TeamServers {
  readonly #deps: TeamServersDeps;
  /** 懒加载的内存态（一旦加载即为唯一事实来源；写穿到磁盘）。 */
  #state: StateFile | null = null;
  /** 串行化写盘：并发的 IPC 变更不能交错截断同一个状态文件。 */
  #persistQueue: Promise<void> = Promise.resolve();
  /** 会话内存 token（remember=false 或 safeStorage 不可用时；主进程重启即失效）。 */
  readonly #memoryTokens = new Map<string, string>();
  readonly #statuses = new Map<string, TeamServerStatus>();
  readonly #bridge: TeamServerBridge;
  /** 跨实例委派：每服务器运行态（名册 / 串行链）与待发回传 outbox。 */
  readonly #remoteStates = new Map<string, ServerRemoteState>();
  readonly #outbox = new Map<string, OutboxEntry>();
  /** 全局单调连接代次（跨重建也不重复）。 */
  #nextEpoch = 0;

  constructor(deps: TeamServersDeps) {
    this.#deps = deps;
    this.#bridge = new TeamServerBridge(
      {
        createChannel: deps.createChannel,
        postPort: (serverHash, port) => {
          const activeMemberId = this.#state?.servers[serverHash]?.activeMemberId ?? null;
          this.#deps.postPort(serverHash, port, activeMemberId);
        },
        openSocket: deps.openSocket ?? openTeamSocket,
        fetch: deps.fetch,
        log: deps.log,
        onTeamEvent: (serverHash, name, payload) => {
          this.#handleTeamEvent(serverHash, name, payload);
        },
      },
      (serverHash, status) => this.#setStatus(serverHash, status),
    );
  }

  /** 注册 ipcMain handlers（channel：`platform:teamServers:<verb>`）。 */
  registerIpc(register: IpcRegistrar): void {
    register('platform:teamServers:list', () => this.list());
    register('platform:teamServers:add', (_event, input) =>
      this.add(parseJsonInput(platformTeamServersAddInputSchema, input)),
    );
    register('platform:teamServers:remove', (_event, input) =>
      this.remove(parseJsonInput(platformTeamServersServerHashInputSchema, input)),
    );
    register('platform:teamServers:login', (_event, input) =>
      this.login(parseJsonInput(platformTeamServersLoginInputSchema, input)),
    );
    register('platform:teamServers:logout', (_event, input) =>
      this.logout(parseJsonInput(platformTeamServersServerHashInputSchema, input)),
    );
    register('platform:teamServers:switchAccount', (_event, input) =>
      this.switchAccount(parseJsonInput(platformTeamServersSwitchAccountInputSchema, input)),
    );
    register('platform:teamServers:rename', (_event, input) =>
      this.rename(parseJsonInput(platformTeamServersRenameInputSchema, input)),
    );
    register('platform:teamServers:setEnabled', (_event, input) =>
      this.setEnabled(parseJsonInput(platformTeamServersSetEnabledInputSchema, input)),
    );
    register('platform:teamServers:connect', (_event, input) =>
      this.connect(parseJsonInput(platformTeamServersServerHashInputSchema, input)),
    );
    register('platform:teamServers:disconnect', (_event, input) =>
      this.disconnect(parseJsonInput(platformTeamServersServerHashInputSchema, input)),
    );
    register('platform:teamServers:probe', (_event, input) =>
      this.probe(parseJsonInput(platformTeamServersProbeInputSchema, input)),
    );
  }

  /** 窗口（重）加载后补发团队端口（bridge 内部为每条活连接换新 MessagePort）。 */
  refreshPorts(): void {
    this.#bridge.refreshPorts();
  }

  /** 应用退出：断开全部团队连接（服务器侧落 last_seen），清全部远程定时器。 */
  shutdown(): void {
    for (const serverHash of [...this.#remoteStates.keys()]) {
      this.#clearRemoteState(serverHash, { drop: true });
    }
    for (const entry of this.#outbox.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
    }
    this.#outbox.clear();
    this.#bridge.disconnectAll();
  }

  async list(): Promise<TeamServerEntry[]> {
    const state = await this.#load();
    return Object.entries(state.servers).map(([serverHash, server]) => ({
      serverHash,
      url: server.url,
      name: server.name,
      enabled: server.enabled,
      accounts: server.accounts.map((account) => ({
        memberId: account.memberId,
        username: account.username,
        displayName: account.displayName,
        remembered: account.remembered,
      })),
      activeMemberId: server.activeMemberId,
      status: this.#statuses.get(serverHash) ?? 'idle',
    }));
  }

  /**
   * 跨实例 Bot 发现（`list_bots` 的额外来源）：遍历已启用且已登录的团队服务器，
   * 确保桥接连接后调服务端 `bots.list`（服务端按当前成员身份过滤可见性），汇总
   * 带来源服务器名的名片。单个服务器失败 / 超时 / 未连接一律降级为空列表，不阻塞
   * 其它来源；token 只在主进程内使用，不进日志。
   */
  async listVisibleBots(): Promise<TeamDirectoryBotCard[]> {
    const state = await this.#load();
    const results = await Promise.all(
      Object.entries(state.servers).map(async ([serverHash, server]) => {
        if (!server.enabled || server.activeMemberId === null) return [];
        try {
          const token = await this.#activeToken(state, serverHash);
          if (token === null) return [];
          // 未建桥或上次认证失败（unauthenticated）：按当前 token 重建 / 重试一次。
          // 重试仍是 401 时桥会快速拒绝等待者，不会挂到超时；用户重新登录后
          // 下一次 list_bots 即可自愈，无需等渲染层先发 connect。
          if (
            !this.#bridge.has(serverHash) ||
            this.#statuses.get(serverHash) === 'unauthenticated'
          ) {
            await this.connect({ serverHash });
          }
          if (!this.#bridge.has(serverHash)) return [];
          const raw = await this.#bridge.request(serverHash, 'bots.list', undefined);
          const parsed = botsListOutputSchema.safeParse(raw);
          if (!parsed.success) {
            this.#deps.log?.(`team directory bots.list returned invalid output (${serverHash})`);
            return [];
          }
          const source = server.name || server.url;
          return parsed.data.bots.map((bot): TeamDirectoryBotCard => {
            const kind = parseBotKind(bot.kind);
            return {
              id: bot.id,
              name: bot.name,
              bio: bot.bio,
              expertise: bot.profile.role.expertise,
              responsibilities: bot.profile.role.responsibilities,
              butler: bot.systemRole === 'butler',
              ...(kind !== null ? { kind } : {}),
              source,
              server: serverHash,
            };
          });
        } catch (error) {
          this.#deps.log?.(`team directory bots.list failed (${serverHash})`, error);
          return [];
        }
      }),
    );
    return results.flat();
  }

  // --- 跨实例委派：正向委派成员 RPC（端口 B teamDirectory.delegate 等） ----------

  /** 正向跨实例委派（本地 Bot → 团队 Bot）：调成员 RPC `team.bots.remoteDelegate`。 */
  async remoteDelegate(input: TeamDirectoryDelegateInput): Promise<TeamDirectoryDelegateOutput> {
    const raw = await this.#memberRpc(
      input.server,
      'team.bots.remoteDelegate',
      {
        botId: input.botId,
        task: input.task,
        intent: input.intent,
        from: input.from,
        requestId: input.requestId,
      },
      MEMBER_RPC_TIMEOUT_MS,
    );
    const parsed = teamRemoteDelegateOutputSchema.safeParse(raw);
    if (!parsed.success) {
      throw teamRpcError('INTERNAL', '团队服务器返回了无效的委派结果');
    }
    return parsed.data;
  }

  /** 取消正向跨实例委派：调成员 RPC `team.bots.remoteDelegateCancel`。 */
  async cancelRemoteDelegation(input: TeamDirectoryCancelInput): Promise<void> {
    const raw = await this.#memberRpc(
      input.server,
      'team.bots.remoteDelegateCancel',
      { delegationId: input.delegationId },
      MEMBER_RPC_TIMEOUT_MS,
    );
    if (!okOutputSchema.safeParse(raw).success) {
      throw teamRpcError('INTERNAL', '团队服务器返回了无效的取消结果');
    }
  }

  /** 跨实例自由对话（本地 Bot → 团队 Bot）：调成员 RPC `team.bots.remoteMessage`。 */
  async remoteMessageBot(
    input: TeamDirectoryMessageBotInput,
  ): Promise<TeamDirectoryMessageBotOutput> {
    const raw = await this.#memberRpc(
      input.server,
      'team.bots.remoteMessage',
      {
        botId: input.botId,
        message: input.message,
        from: input.from,
      },
      MEMBER_RPC_TIMEOUT_MS,
    );
    const parsed = teamRemoteMessageOutputSchema.safeParse(raw);
    if (!parsed.success) {
      throw teamRpcError('INTERNAL', '团队服务器返回了无效的消息结果');
    }
    const output = teamDirectoryMessageBotOutputSchema.safeParse({ botName: parsed.data.botName });
    if (!output.success) {
      throw teamRpcError('INTERNAL', '团队服务器返回了无效的消息结果');
    }
    return output.data;
  }

  /** 正向跨实例委派状态对账：调成员 RPC `team.bots.remoteDelegateStatus`。 */
  async remoteDelegateStatus(input: TeamDirectoryStatusInput): Promise<TeamDirectoryStatusOutput> {
    const raw = await this.#memberRpc(
      input.server,
      'team.bots.remoteDelegateStatus',
      { delegationIds: input.delegationIds },
      MEMBER_RPC_TIMEOUT_MS,
    );
    const parsed = teamDirectoryStatusOutputSchema.safeParse(raw);
    if (!parsed.success) {
      throw teamRpcError('INTERNAL', '团队服务器返回了无效的委派状态');
    }
    return parsed.data;
  }

  // --- 跨实例委派：平台事件入口（index.ts 订阅 coreHost 事件后转交） -------------

  /**
   * core `platform.teamDelegation`（反向委派在本机执行的状态 / 终态）→ 入 outbox
   * 并立即回传 `team.bots.localDelegations.report`；离线 / 失败留待重试与重连冲刷。
   */
  handlePlatformTeamDelegation(payload: PlatformTeamDelegationPayload): void {
    // 来源成员 = 受理该反向入站的成员（经本进程 inbound 流程记录）；未知时按当前
    // 成员处理（`#enqueueReport` 仍校验 active 成员非空）。
    const sourceMemberId = this.#remoteStates
      .get(payload.serverHash)
      ?.inboundMembers.get(payload.requestId);
    void this.#enqueueReport(
      payload.serverHash,
      {
        requestId: payload.requestId,
        status: payload.status,
        ...(payload.localDelegationId !== undefined
          ? { localDelegationId: payload.localDelegationId }
          : {}),
        ...(payload.resultExcerpt !== undefined
          ? { resultExcerpt: payload.resultExcerpt.slice(0, DELEGATION_RESULT_MAX_CHARS) }
          : {}),
        ...(payload.errorText !== undefined
          ? { errorText: payload.errorText.slice(0, REPORT_ERROR_MAX_CHARS) }
          : {}),
      },
      sourceMemberId,
    ).catch((error: unknown) => {
      this.#deps.log?.(`team delegation report enqueue failed (${payload.serverHash})`, error);
    });
  }

  /** core `platform.localBotsChanged`：debounce 500ms 后对所有已连接服务器重报名册。 */
  handleLocalBotsChanged(): void {
    if (this.#deps.callPlatform === undefined) return;
    for (const serverHash of [...this.#remoteStates.keys()]) {
      if (!this.#bridge.has(serverHash) || this.#statuses.get(serverHash) !== 'connected') continue;
      const state = this.#remoteState(serverHash);
      if (state.rosterTimer !== null) clearTimeout(state.rosterTimer);
      state.rosterTimer = setTimeout(() => {
        state.rosterTimer = null;
        const epoch = state.epoch;
        this.#enqueueRemoteTask(serverHash, async () => {
          if (this.#remoteState(serverHash).epoch !== epoch) return;
          await this.#syncRoster(serverHash, { force: false, epoch });
        });
      }, ROSTER_DEBOUNCE_MS);
      state.rosterTimer.unref?.();
    }
  }

  /** core 重启就绪：已连接服务器重新对账（强报名册 + pending + 冲刷 outbox）。 */
  handleCoreReady(): void {
    if (this.#deps.callPlatform === undefined) return;
    for (const serverHash of [...this.#remoteStates.keys()]) {
      if (!this.#bridge.has(serverHash) || this.#statuses.get(serverHash) !== 'connected') continue;
      this.#beginConnectedSync(serverHash);
    }
  }

  /**
   * 登记一台服务器。校验即规范化（同 resolveRemoteMode 规则）；重复 add（规范化后
   * 同址）幂等返回既有 serverHash，不重写文件。首个 add 即创建状态文件。
   */
  async add(input: { url: string }): Promise<{ serverHash: string }> {
    const url = normalizeTeamServerUrl(input.url);
    const serverHash = teamServerHash(url);
    const state = await this.#load();
    if (state.servers[serverHash] === undefined) {
      state.servers[serverHash] = {
        url,
        name: '',
        enabled: true,
        activeMemberId: null,
        accounts: [],
      };
      await this.#persist();
      this.#deps.onChanged();
    }
    return { serverHash };
  }

  /**
   * 本机重命名（设置 - 团队服务器）：name trim 后落盘（空 = 清除，UI 回退显示
   * url）。名字只存本机状态文件，与服务器无交互；未登记的 serverHash 报 NOT_FOUND。
   */
  async rename(input: { serverHash: string; name: string }): Promise<{ ok: true }> {
    const state = await this.#load();
    const server = this.#requireServer(state, input.serverHash);
    const name = input.name.trim();
    if (server.name === name) return { ok: true };
    server.name = name;
    await this.#persist();
    this.#deps.onChanged();
    return { ok: true };
  }

  /**
   * 启用 / 停用（设置 - 团队服务器）：停用先断桥再落盘——隐藏渲染层全部团队
   * 来源，并停止 WS / 端口 / 重试，配置（地址、账号、token）原样保留。启用
   * 立即按 connect 语义建连（有 active token 才握手；没有则置 unauthenticated
   * 等用户登录），不依赖渲染层再发一次 connect。
   */
  async setEnabled(input: { serverHash: string; enabled: boolean }): Promise<{ ok: true }> {
    const state = await this.#load();
    const server = this.#requireServer(state, input.serverHash);
    if (server.enabled === input.enabled) return { ok: true };
    const previous = server.enabled;
    server.enabled = input.enabled;
    if (!input.enabled) {
      this.#bridge.disconnect(input.serverHash);
      this.#clearRemoteState(input.serverHash, { drop: false });
      this.#setStatus(input.serverHash, 'idle');
    }
    try {
      await this.#persist();
    } catch (error) {
      // 写盘失败：内存回滚到磁盘上的旧值，并把因此拆掉的连接恢复回去。
      // 再补一次回滚落盘（尽力而为）——并发变更可能已把失败前的快照排进写队列。
      server.enabled = previous;
      await this.#persist().catch(() => undefined);
      this.#deps.onChanged();
      if (previous) {
        await this.connect({ serverHash: input.serverHash }).catch(() => undefined);
      }
      throw error;
    }
    this.#deps.onChanged();
    if (input.enabled) await this.connect({ serverHash: input.serverHash });
    return { ok: true };
  }

  /**
   * 健康检查（添加流程第一步，`GET /api/auth/whoami`，6s 超时）：可达性 + 服务
   * 身份分类，通过才轮到渲染层登记（add）并出现登录表单。分类口径与
   * authed-transport 的 probeServerAuth 一致——团队服务器 whoami 只回 200
   * {member} 或 401 {error}，从不 404：401/403 + JSON = 密码模式未登录；
   * 200 + member = 已认证；404 = 配对模式（个人服务器，不是团队服务器）；
   * 非 JSON / 其它状态 = unknown；网络错误按 reachable:false（不抛错——探测结果
   * 本身就是返回值）。
   */
  async probe(input: { url: string }): Promise<PlatformTeamServersProbeOutput> {
    const url = normalizeTeamServerUrl(input.url);
    let res: Response;
    try {
      res = await this.#deps.fetch(joinServerPath(url, '/api/auth/whoami'), {
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
    } catch (error) {
      return { reachable: false, kind: 'unknown', detail: probeErrorDetail(error) };
    }
    // 非 JSON 响应（别的 web 服务占着端口）视作不是 KepCup。
    let body: { member?: unknown; error?: unknown } | null;
    try {
      body = (await res.json()) as { member?: unknown; error?: unknown };
    } catch {
      body = null;
    }
    if (body === null) {
      return {
        reachable: true,
        kind: 'unknown',
        detail: `HTTP ${res.status}：响应不是 JSON`,
      };
    }
    const member = body.member as { id?: unknown; displayName?: unknown } | undefined;
    if (res.ok && typeof member?.id === 'string' && typeof member?.displayName === 'string') {
      return {
        reachable: true,
        kind: 'team',
        authenticated: true,
        member: { id: member.id, displayName: member.displayName },
      };
    }
    if ((res.status === 401 || res.status === 403) && typeof body.error === 'string') {
      return { reachable: true, kind: 'team', authenticated: false };
    }
    if (res.status === 404) {
      return { reachable: true, kind: 'personal', detail: 'HTTP 404' };
    }
    return { reachable: true, kind: 'unknown', detail: `HTTP ${res.status}` };
  }

  /** 删配置 + 删已存 token + 断开桥接。 */
  async remove(input: { serverHash: string }): Promise<{ ok: true }> {
    const state = await this.#load();
    const server = this.#requireServer(state, input.serverHash);
    this.#bridge.disconnect(input.serverHash);
    this.#clearRemoteState(input.serverHash, { drop: true });
    for (const account of server.accounts)
      this.#memoryTokens.delete(this.#tokenKey(input.serverHash, account.memberId));
    delete state.servers[input.serverHash];
    this.#statuses.delete(input.serverHash);
    await this.#persist();
    this.#deps.onChanged();
    return { ok: true };
  }

  /**
   * 主进程直接登录（密码不进渲染层）：POST /api/auth/login → token 与成员信息。
   * token 按 remember 决定是否加密落盘；`safeStorage` 不可用时强制不落盘
   * （remembered=false，本次会话内存持有——DEV-143）。成功后设为 active。
   */
  async login(input: {
    serverHash: string;
    username: string;
    password: string;
    remember: boolean;
  }): Promise<{ member: { id: string; displayName: string } }> {
    const state = await this.#load();
    const server = this.#requireServer(state, input.serverHash);
    if (!server.enabled) throw teamRpcError('FORBIDDEN', '团队服务器未启用');
    let res: Response;
    try {
      res = await this.#deps.fetch(joinServerPath(server.url, '/api/auth/login'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: input.username, password: input.password }),
      });
    } catch (error) {
      throw teamRpcError(
        'INTERNAL',
        `无法连接团队服务器：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (res.status === 401) {
      // 团队服务器对未知用户名 / 密码错误 / 已禁用统一 INVALID_CREDENTIALS（防枚举）。
      throw teamRpcError('INVALID_CREDENTIALS', '用户名或密码不正确');
    }
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after'));
      throw teamRpcError('RATE_LIMITED', '登录尝试过于频繁，请稍后再试', {
        retryAfterSec: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined,
      });
    }
    if (!res.ok) throw teamRpcError('INTERNAL', `登录失败（HTTP ${res.status}）`);
    let body: { token?: unknown; member?: { id?: unknown; displayName?: unknown } };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw teamRpcError('INTERNAL', '登录响应不是合法 JSON');
    }
    if (
      typeof body.token !== 'string' ||
      body.token.length === 0 ||
      typeof body.member?.id !== 'string' ||
      typeof body.member?.displayName !== 'string'
    ) {
      throw teamRpcError('INTERNAL', '登录响应缺少 token 或成员信息');
    }
    const memberId = body.member.id;
    const displayName = body.member.displayName;
    const canPersist = this.#deps.safeStorage.isEncryptionAvailable();
    const remembered = input.remember && canPersist;
    let tokenVault: string | null = null;
    if (remembered) {
      try {
        tokenVault = this.#deps.safeStorage.encryptString(body.token).toString('base64');
      } catch (error) {
        // 加密失败与不可用同款处理：不落盘，仅内存。
        this.#deps.log?.('safeStorage encrypt failed; token kept in memory only', error);
      }
    }
    const memberChanged = server.activeMemberId !== memberId;
    const existing = server.accounts.find((account) => account.memberId === memberId);
    if (existing === undefined) {
      server.accounts.push({
        memberId,
        username: input.username,
        displayName,
        remembered: tokenVault !== null,
        tokenVault,
      });
    } else {
      existing.username = input.username;
      existing.displayName = displayName;
      existing.remembered = tokenVault !== null;
      existing.tokenVault = tokenVault;
    }
    if (memberChanged) {
      // 换成员（含 token 失效进入 unauthenticated 后重新登录另一成员）：与
      // switchAccount 同款清理——拆掉旧成员桥接、清旧成员的远端态（终态单调性 /
      // 名册指纹 / outbox），避免旧成员回传被新成员 token 冲刷。
      if (this.#bridge.has(input.serverHash)) {
        this.#bridge.disconnect(input.serverHash);
        this.#clearRemoteState(input.serverHash, { drop: false });
        this.#setStatus(input.serverHash, 'idle');
      } else {
        this.#clearRemoteState(input.serverHash, { drop: false });
      }
    }
    server.activeMemberId = memberId;
    this.#memoryTokens.set(this.#tokenKey(input.serverHash, memberId), body.token);
    await this.#persist();
    this.#deps.onChanged();
    return { member: { id: memberId, displayName } };
  }

  /**
   * 登出：清 active 与该账号已存 token；账号条目保留（remembered=false）——62.10 §4
   * 登录选择器列出本设备登录过的成员。断开桥接（状态 idle）。服务器端 token 是无状态
   * 签名（30 天 TTL），本地丢弃即失效面；不做服务端 logout（那只清 cookie）。
   */
  async logout(input: { serverHash: string }): Promise<{ ok: true }> {
    const state = await this.#load();
    const server = this.#requireServer(state, input.serverHash);
    const memberId = server.activeMemberId;
    this.#bridge.disconnect(input.serverHash);
    this.#clearRemoteState(input.serverHash, { drop: false });
    if (memberId !== null) {
      const account = server.accounts.find((entry) => entry.memberId === memberId);
      if (account !== undefined) {
        account.remembered = false;
        account.tokenVault = null;
      }
      this.#memoryTokens.delete(this.#tokenKey(input.serverHash, memberId));
    }
    server.activeMemberId = null;
    this.#setStatus(input.serverHash, 'idle');
    await this.#persist();
    this.#deps.onChanged();
    return { ok: true };
  }

  /**
   * 换激活账号：先拆旧桥接再写新 active / 重连——否则仍在重试的旧端口可能在
   * 身份切换后被盖上新账号（postPort 读当前 active）。新账号有可用 token
   * （内存或已存）则重连，否则置 `unauthenticated`（等用户 login；不自动重试）。
   */
  async switchAccount(input: { serverHash: string; memberId: string }): Promise<{ ok: true }> {
    const state = await this.#load();
    const server = this.#requireServer(state, input.serverHash);
    if (!server.accounts.some((account) => account.memberId === input.memberId)) {
      throw teamRpcError('NOT_FOUND', '该成员账号不在本设备登录记录中');
    }
    const hadBridge = this.#bridge.has(input.serverHash);
    const memberChanged = server.activeMemberId !== input.memberId;
    if (hadBridge) {
      this.#bridge.disconnect(input.serverHash);
      this.#clearRemoteState(input.serverHash, { drop: false });
      this.#setStatus(input.serverHash, 'idle');
    } else if (memberChanged) {
      // 没有桥接也要清旧成员的远端态（终态单调性记录 / 名册指纹 / outbox）。
      this.#clearRemoteState(input.serverHash, { drop: false });
    }
    server.activeMemberId = input.memberId;
    await this.#persist();
    if (hadBridge && server.enabled) {
      const token = await this.#activeToken(state, input.serverHash);
      if (token !== null) {
        this.#bridge.connect(input.serverHash, { url: server.url, token });
      } else {
        this.#setStatus(input.serverHash, 'unauthenticated');
      }
    }
    this.#deps.onChanged();
    return { ok: true };
  }

  /**
   * 启动桥接。需要启用 + active 账号 + 可用 token；没有则置 `unauthenticated`
   * （渲染层引导重新登录），停用的服务器不建立任何连接——状态机由
   * list()/onChanged 驱动。
   */
  async connect(input: { serverHash: string }): Promise<{ ok: true }> {
    const state = await this.#load();
    const server = this.#requireServer(state, input.serverHash);
    if (!server.enabled) return { ok: true };
    const token = await this.#activeToken(state, input.serverHash);
    if (token === null) {
      this.#setStatus(input.serverHash, 'unauthenticated');
      return { ok: true };
    }
    this.#bridge.connect(input.serverHash, { url: server.url, token });
    return { ok: true };
  }

  /** 停止桥接：关 WS / 双侧 port，状态 idle。 */
  async disconnect(input: { serverHash: string }): Promise<{ ok: true }> {
    const state = await this.#load();
    this.#requireServer(state, input.serverHash);
    this.#bridge.disconnect(input.serverHash);
    this.#clearRemoteState(input.serverHash, { drop: false });
    this.#setStatus(input.serverHash, 'idle');
    return { ok: true };
  }

  // --- internals -------------------------------------------------------------

  #tokenKey(serverHash: string, memberId: string): string {
    return `${serverHash}\n${memberId}`;
  }

  #requireServer(state: StateFile, serverHash: string): StoredServer {
    const server = state.servers[serverHash];
    if (server === undefined) throw teamRpcError('NOT_FOUND', '未登记的团队服务器');
    return server;
  }

  /** 懒加载状态文件（缺失 → 空态，不建文件）。 */
  async #load(): Promise<StateFile> {
    if (this.#state !== null) return this.#state;
    let raw: string | null;
    try {
      raw = await this.#deps.readFile(this.#deps.statePath());
    } catch (error) {
      throw teamRpcError(
        'INTERNAL',
        `读取 team-servers.json 失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (raw === null) {
      this.#state = { version: 1, servers: {} };
      return this.#state;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw teamRpcError('INTERNAL', 'team-servers.json 不是合法 JSON');
    }
    this.#state = this.#coerceState(parsed);
    return this.#state;
  }

  /** 最小形状校验（不做 schema 级深校验——文件由本模块独占写）。 */
  #coerceState(parsed: unknown): StateFile {
    if (
      parsed === null ||
      typeof parsed !== 'object' ||
      (parsed as { version?: unknown }).version !== 1 ||
      typeof (parsed as { servers?: unknown }).servers !== 'object' ||
      (parsed as { servers: unknown }).servers === null
    ) {
      throw teamRpcError('INTERNAL', 'team-servers.json 结构不识别');
    }
    const servers: Record<string, StoredServer> = {};
    for (const [hash, raw] of Object.entries(
      (parsed as { servers: Record<string, unknown> }).servers,
    )) {
      if (raw === null || typeof raw !== 'object') {
        throw teamRpcError('INTERNAL', 'team-servers.json 结构不识别');
      }
      const server = raw as Record<string, unknown>;
      if (
        typeof server.url !== 'string' ||
        (server.activeMemberId !== null && typeof server.activeMemberId !== 'string') ||
        !Array.isArray(server.accounts)
      ) {
        throw teamRpcError('INTERNAL', 'team-servers.json 结构不识别');
      }
      servers[hash] = {
        url: server.url,
        // 旧版本状态文件没有 name 字段 → ''（未命名，UI 回退显示 url）；
        // trim 防手改文件的空白名绕过「空 = 回退地址」语义（正常写入恒已 trim）。
        name: typeof server.name === 'string' ? server.name.trim() : '',
        // 旧版本状态文件没有 enabled 字段 → 默认启用（升级不改变既有连接行为）。
        enabled: server.enabled !== false,
        activeMemberId: (server.activeMemberId as string | null) ?? null,
        accounts: (server.accounts as unknown[]).map((entry) => {
          const account = entry as Record<string, unknown>;
          return {
            memberId: String(account.memberId),
            username: String(account.username ?? ''),
            displayName: String(account.displayName ?? ''),
            remembered: account.remembered === true,
            tokenVault: typeof account.tokenVault === 'string' ? account.tokenVault : null,
          };
        }),
      };
    }
    return { version: 1, servers };
  }

  #persist(): Promise<void> {
    const state = this.#state;
    if (state === null) return Promise.resolve();
    const contents = `${JSON.stringify(state, null, 2)}\n`;
    const write = this.#persistQueue.then(async () => {
      try {
        await this.#deps.writeFile(this.#deps.statePath(), contents);
      } catch (error) {
        throw teamRpcError(
          'INTERNAL',
          `写入 team-servers.json 失败：${error instanceof Error ? error.message : String(error)}`,
        );
      }
    });
    // 队列自身吞掉失败：一次写失败不能让后续变更永远卡在 rejection 上。
    this.#persistQueue = write.catch(() => undefined);
    return write;
  }

  /** active 账号的可用 token：内存优先，其次解密 tokenVault（并回填内存）。 */
  async #activeToken(state: StateFile, serverHash: string): Promise<string | null> {
    const server = state.servers[serverHash];
    if (server === undefined || server.activeMemberId === null) return null;
    const memberId = server.activeMemberId;
    const key = this.#tokenKey(serverHash, memberId);
    const memory = this.#memoryTokens.get(key);
    if (memory !== undefined) return memory;
    const account = server.accounts.find((entry) => entry.memberId === memberId);
    if (account?.tokenVault == null || !this.#deps.safeStorage.isEncryptionAvailable()) return null;
    try {
      const token = this.#deps.safeStorage.decryptString(Buffer.from(account.tokenVault, 'base64'));
      if (token.length === 0) return null;
      this.#memoryTokens.set(key, token);
      return token;
    } catch (error) {
      // 解密失败（系统钥匙串换了 / 文件被挪动）：按无 token 处理，等重新登录。
      this.#deps.log?.('safeStorage decrypt failed; treating account as unauthenticated', error);
      return null;
    }
  }

  // --- 跨实例委派 internals ---------------------------------------------------

  /**
   * 主进程代持 token 调团队服务器成员 RPC（端口 B 的 teamDirectory.* 转发）：
   * 服务器未登记 / 停用 / 未登录或桥接不可用按 JSON 错误约定抛出；团队端错误码
   * 尽量透传（如 NOT_FOUND / FORBIDDEN）。
   */
  async #memberRpc(
    serverHash: string,
    method: string,
    input: unknown,
    timeoutMs: number,
  ): Promise<unknown> {
    const state = await this.#load();
    const server = this.#requireServer(state, serverHash);
    if (!server.enabled) throw teamRpcError('FORBIDDEN', '团队服务器未启用');
    if (server.activeMemberId === null) throw teamRpcError('FORBIDDEN', '团队服务器尚未登录');
    if (!this.#bridge.has(serverHash) || this.#statuses.get(serverHash) === 'unauthenticated') {
      await this.connect({ serverHash });
    }
    if (!this.#bridge.has(serverHash)) {
      throw teamRpcError('FORBIDDEN', '团队服务器未连接或登录已失效，请重新登录');
    }
    try {
      return await this.#bridge.request(serverHash, method, input, { timeoutMs });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rawCode = (error as { code?: unknown } | null)?.code;
      let code = typeof rawCode === 'string' ? rawCode : 'INTERNAL';
      if (code === 'INTERNAL' && message.includes('unauthenticated')) code = 'FORBIDDEN';
      else if (
        code === 'INTERNAL' &&
        (message.startsWith('team rpc timed out') || message === 'team connection not ready')
      ) {
        code = 'TIMEOUT';
      }
      throw teamRpcError(code, message);
    }
  }

  /** 串行链里的 core 平台调用：带超时上限（超时按失败返回，不阻塞后续任务）。 */
  #callPlatform(method: string, input?: unknown): Promise<unknown> {
    const callPlatform = this.#deps.callPlatform;
    if (callPlatform === undefined) {
      return Promise.reject(new Error('core platform call unavailable'));
    }
    return withTimeout(
      () => (input === undefined ? callPlatform(method) : callPlatform(method, input)),
      PLATFORM_CALL_TIMEOUT_MS,
      `core platform call ${method}`,
    );
  }

  /** 当前 active 成员是否仍是 memberId（await 之后复核用；换账号 / 登出 / 停用 / 移除即失效）。 */
  #isActiveMember(serverHash: string, memberId: string): boolean {
    const server = this.#state?.servers[serverHash];
    return server !== undefined && server.enabled && server.activeMemberId === memberId;
  }

  #remoteState(serverHash: string): ServerRemoteState {
    let state = this.#remoteStates.get(serverHash);
    if (state === undefined) {
      state = {
        epoch: 0,
        rosterRevision: 0,
        rosterKindDowngrade: false,
        lastRosterFingerprint: null,
        rosterTimer: null,
        chain: Promise.resolve(),
        terminalReports: new Set(),
        inboundMembers: new Map(),
      };
      this.#remoteStates.set(serverHash, state);
    }
    return state;
  }

  /** 串行化同一服务器的远程任务（重连对账 → 后续事件按到达顺序执行）。 */
  #enqueueRemoteTask(serverHash: string, task: () => Promise<void>): void {
    const state = this.#remoteState(serverHash);
    state.chain = state.chain.then(task).catch((error: unknown) => {
      this.#deps.log?.(`team remote delegation task failed (${serverHash})`, error);
    });
  }

  /**
   * 桥接进入 connected（含重连 / core 重启就绪）：冲刷 outbox → 强报本机名册 →
   * 反向 pending 对账 → 正向 outbound 对账（断线窗口内丢失的终态经状态查询补达）。
   */
  #beginConnectedSync(serverHash: string): void {
    const state = this.#remoteState(serverHash);
    this.#nextEpoch += 1;
    state.epoch = this.#nextEpoch;
    const epoch = state.epoch;
    this.#flushOutboxFor(serverHash);
    if (this.#deps.callPlatform === undefined) return;
    this.#enqueueRemoteTask(serverHash, async () => {
      if (this.#remoteState(serverHash).epoch !== epoch) return;
      await this.#syncRoster(serverHash, { force: true, epoch });
      if (this.#remoteState(serverHash).epoch !== epoch) return;
      await this.#reconcilePending(serverHash, epoch);
      if (this.#remoteState(serverHash).epoch !== epoch) return;
      await this.#reconcileRemoteOutbound(serverHash, epoch);
    });
  }

  /**
   * 本机 Bot 名册上报（`team.bots.localBots.report`）：快照来自 core 平台方法
   * `teamDelegation.localBots`；revision 单调递增；force=false（debounce 触发）时
   * 快照与上次成功上报相同则跳过；失败只记日志，不阻塞连接。
   */
  async #syncRoster(
    serverHash: string,
    options: { force: boolean; epoch?: number },
  ): Promise<void> {
    const callPlatform = this.#deps.callPlatform;
    if (callPlatform === undefined) return;
    const state = await this.#load();
    const server = state.servers[serverHash];
    if (server === undefined || !server.enabled || server.activeMemberId === null) return;
    if (!this.#bridge.has(serverHash)) return;
    if (options.epoch !== undefined && this.#remoteState(serverHash).epoch !== options.epoch)
      return;
    let raw: unknown;
    try {
      // 入参 schema 是 z.void()：必须真的零参调用（birpc 传 {} 会被判非法）。
      raw = await this.#callPlatform('teamDelegation.localBots');
    } catch (error) {
      this.#deps.log?.(`team roster snapshot failed (${serverHash})`, error);
      return;
    }
    // await 之后再核对：服务器可能已被移除 / 停用 / 换账号或连接已断。
    const latest = this.#state?.servers[serverHash];
    if (latest === undefined || !latest.enabled || latest.activeMemberId === null) return;
    if (options.epoch !== undefined && this.#remoteState(serverHash).epoch !== options.epoch)
      return;
    if (!this.#bridge.has(serverHash)) return;
    const snapshot = teamDelegationLocalBotsOutputSchema.safeParse(raw);
    if (!snapshot.success) {
      this.#deps.log?.(`team roster snapshot invalid (${serverHash})`);
      return;
    }
    const activeMemberId = latest.activeMemberId;
    const deviceName = hostname().slice(0, LOCAL_BOTS_FIELD_MAX_CHARS);
    const bots = snapshot.data.bots.slice(0, LOCAL_BOTS_REPORT_MAX_BOTS);
    const remote = this.#remoteState(serverHash);
    const hasKind = bots.some((bot) => bot.kind !== undefined);
    const sendBots = remote.rosterKindDowngrade ? stripBotKinds(bots) : bots;
    const fingerprint = JSON.stringify({ deviceName, bots: sendBots });
    if (!options.force && fingerprint === remote.lastRosterFingerprint) return;
    const revision = remote.rosterRevision + 1;
    const buildPayload = (cards: TeamLocalBotCard[]) =>
      teamLocalBotsReportInputSchema.safeParse({
        revision,
        ...(deviceName.length > 0 ? { deviceName } : {}),
        bots: cards,
      });
    const payloadCheck = buildPayload(sendBots);
    if (!payloadCheck.success) {
      this.#deps.log?.(`team roster report payload invalid (${serverHash})`);
      return;
    }
    remote.rosterRevision = payloadCheck.data.revision;
    try {
      await this.#bridge.request(serverHash, 'team.bots.localBots.report', payloadCheck.data, {
        timeoutMs: ROSTER_REPORT_TIMEOUT_MS,
      });
      remote.lastRosterFingerprint = fingerprint;
      return;
    } catch (error) {
      // 兼容旧团队端（< 名片 kind）：旧端 `teamLocalBotCardSchema` 是 strictObject，
      // 携带 `kind` 会整包 INVALID_INPUT。此时去掉 kind 重试一次并记住该服务器
      // 降级（后续直接发无 kind 的名册，直到断开 / 重连重置）。
      if (!remote.rosterKindDowngrade && hasKind && errorCodeOf(error) === 'INVALID_INPUT') {
        const downgraded = stripBotKinds(bots);
        const retryCheck = buildPayload(downgraded);
        const current = this.#remoteStates.get(serverHash);
        const currentServer = this.#state?.servers[serverHash];
        if (
          retryCheck.success &&
          current === remote &&
          (options.epoch === undefined || current.epoch === options.epoch) &&
          currentServer !== undefined &&
          currentServer.enabled &&
          currentServer.activeMemberId === activeMemberId &&
          this.#bridge.has(serverHash)
        ) {
          try {
            await this.#bridge.request(serverHash, 'team.bots.localBots.report', retryCheck.data, {
              timeoutMs: ROSTER_REPORT_TIMEOUT_MS,
            });
            current.rosterKindDowngrade = true;
            current.lastRosterFingerprint = JSON.stringify({ deviceName, bots: downgraded });
            this.#deps.log?.(
              `team roster report downgraded without bot kind (${serverHash}): server rejected kind`,
            );
            return;
          } catch (retryError) {
            this.#deps.log?.(`team roster report failed (${serverHash})`, retryError);
            return;
          }
        }
      }
      this.#deps.log?.(`team roster report failed (${serverHash})`, error);
    }
  }

  /** 重连对账：拉 `team.bots.localDelegations.pending`，逐条幂等接入 / 取消 ack。 */
  async #reconcilePending(serverHash: string, epoch: number): Promise<void> {
    const activeMemberId = this.#state?.servers[serverHash]?.activeMemberId ?? null;
    if (activeMemberId === null) return;
    let raw: unknown;
    try {
      raw = await this.#bridge.request(
        serverHash,
        'team.bots.localDelegations.pending',
        {},
        { timeoutMs: LOCAL_DELEGATION_REPORT_TIMEOUT_MS },
      );
    } catch (error) {
      this.#deps.log?.(`team local delegations pending failed (${serverHash})`, error);
      return;
    }
    if (this.#remoteState(serverHash).epoch !== epoch) return;
    const parsed = teamLocalDelegationsPendingOutputSchema.safeParse(raw);
    if (!parsed.success) {
      this.#deps.log?.(`team local delegations pending invalid (${serverHash})`);
      return;
    }
    for (const entry of parsed.data.active) {
      if (this.#remoteState(serverHash).epoch !== epoch) return;
      await this.#handleInboundRequest(serverHash, entry, activeMemberId);
    }
    for (const cancelled of parsed.data.cancelled) {
      if (this.#remoteState(serverHash).epoch !== epoch) return;
      await this.#ackInboundCancel(
        serverHash,
        cancelled.requestId,
        cancelled.reason,
        activeMemberId,
      );
    }
  }

  /**
   * 正向委派重连对账（断线窗口内 `team.remoteDelegation` 终态可能丢失）：
   * core `teamDelegation.pending` 列出仍在途的 outbound 行 → 按 remoteDelegationId
   * 每批 ≤50 查团队端 `team.bots.remoteDelegateStatus` → 逐条回写
   * `teamDelegation.update`（成功响应里缺失的 id 按 failed 上报）。
   */
  async #reconcileRemoteOutbound(serverHash: string, epoch: number): Promise<void> {
    if (this.#deps.callPlatform === undefined) return;
    let raw: unknown;
    try {
      raw = await this.#callPlatform('teamDelegation.pending', { serverHash });
    } catch (error) {
      this.#deps.log?.(`team remote delegations pending failed (${serverHash})`, error);
      return;
    }
    if (this.#remoteState(serverHash).epoch !== epoch) return;
    const parsed = teamDelegationPendingOutputSchema.safeParse(raw);
    if (!parsed.success) {
      this.#deps.log?.(`team remote delegations pending invalid (${serverHash})`);
      return;
    }
    const pending = parsed.data.delegations.filter((item) => item.serverHash === serverHash);
    if (pending.length === 0) return;
    const byRemoteId = new Map<string, TeamDelegationPendingItem[]>();
    for (const item of pending) {
      const list = byRemoteId.get(item.remoteDelegationId);
      if (list === undefined) byRemoteId.set(item.remoteDelegationId, [item]);
      else list.push(item);
    }
    const remoteIds = [...byRemoteId.keys()];
    for (let offset = 0; offset < remoteIds.length; offset += REMOTE_STATUS_BATCH_MAX) {
      if (this.#remoteState(serverHash).epoch !== epoch) return;
      const batch = remoteIds.slice(offset, offset + REMOTE_STATUS_BATCH_MAX);
      let statusRaw: unknown;
      try {
        statusRaw = await withTimeout(
          () =>
            this.#bridge.request(
              serverHash,
              'team.bots.remoteDelegateStatus',
              { delegationIds: batch },
              { timeoutMs: MEMBER_RPC_TIMEOUT_MS },
            ),
          MEMBER_RPC_TIMEOUT_MS + 5_000,
          'team remote delegate status',
        );
      } catch (error) {
        // 瞬态失败（断线 / 超时）不回落 failed——等下次重连再对账。
        this.#deps.log?.(`team remote delegation status reconcile failed (${serverHash})`, error);
        continue;
      }
      if (this.#remoteState(serverHash).epoch !== epoch) return;
      const statusParsed = teamDirectoryStatusOutputSchema.safeParse(statusRaw);
      if (!statusParsed.success) {
        this.#deps.log?.(`team remote delegation status reconcile invalid (${serverHash})`);
        continue;
      }
      const returned = new Map(
        statusParsed.data.delegations.map((item) => [item.delegationId, item]),
      );
      for (const remoteId of batch) {
        if (this.#remoteState(serverHash).epoch !== epoch) return;
        const hit = returned.get(remoteId);
        for (const item of byRemoteId.get(remoteId) ?? []) {
          if (this.#remoteState(serverHash).epoch !== epoch) return;
          if (hit === undefined) {
            await this.#applyRemoteUpdate(serverHash, {
              requestId: item.id,
              status: 'failed',
              errorText: '团队服务器未返回该委派的状态',
            });
          } else {
            await this.#applyRemoteUpdate(serverHash, {
              requestId: item.id,
              status: hit.status,
              ...(hit.resultExcerpt !== undefined
                ? { resultExcerpt: hit.resultExcerpt.slice(0, DELEGATION_RESULT_MAX_CHARS) }
                : {}),
              ...(hit.errorText !== undefined
                ? { errorText: hit.errorText.slice(0, REPORT_ERROR_MAX_CHARS) }
                : {}),
            });
          }
        }
      }
    }
  }

  /** 回写一条正向委派状态到 core（teamDelegation.update；失败只记日志）。 */
  async #applyRemoteUpdate(
    serverHash: string,
    update: {
      requestId: string;
      status: TeamLocalDelegationReportInput['status'];
      resultExcerpt?: string;
      errorText?: string;
    },
  ): Promise<void> {
    const input = teamDelegationUpdateInputSchema.safeParse({ serverHash, ...update });
    if (!input.success) {
      this.#deps.log?.(`team remote delegations update invalid (${serverHash})`);
      return;
    }
    try {
      await this.#callPlatform('teamDelegation.update', input.data);
    } catch (error) {
      this.#deps.log?.(`team delegation update failed (${serverHash})`, error);
    }
  }

  /** 桥接拦截到的跨实例委派团队事件（已过 shared schema 校验）。 */
  #handleTeamEvent(serverHash: string, name: BridgeTeamEventName, payload: unknown): void {
    this.#enqueueRemoteTask(serverHash, async () => {
      const activeMemberId = this.#state?.servers[serverHash]?.activeMemberId ?? null;
      if (activeMemberId === null) {
        this.#deps.log?.(`team event dropped: server unavailable (${serverHash}:${name})`);
        return;
      }
      const record = payload as { memberId?: unknown };
      if (record.memberId !== activeMemberId) {
        this.#deps.log?.(`team event dropped: member mismatch (${serverHash}:${name})`);
        return;
      }
      if (name === 'team.remoteDelegation') {
        await this.#handleRemoteDelegationEvent(serverHash, payload, activeMemberId);
      } else if (name === 'team.localMessage') {
        await this.#handleLocalMessageEvent(serverHash, payload, activeMemberId);
      } else {
        await this.#handleLocalDelegationEvent(serverHash, payload, activeMemberId);
      }
    });
  }

  /** `team.remoteDelegation`（正向委派状态 / 终态回程）→ core `teamDelegation.update`。 */
  async #handleRemoteDelegationEvent(
    serverHash: string,
    payload: unknown,
    activeMemberId: string,
  ): Promise<void> {
    const callPlatform = this.#deps.callPlatform;
    if (callPlatform === undefined) return;
    const event = payload as {
      requestId: string;
      status: TeamLocalDelegationReportInput['status'];
      remoteRecordId?: string;
      resultExcerpt?: string;
      errorText?: string;
    };
    const input = teamDelegationUpdateInputSchema.safeParse({
      serverHash,
      requestId: event.requestId,
      status: event.status,
      ...(event.remoteRecordId !== undefined ? { remoteRecordId: event.remoteRecordId } : {}),
      ...(event.resultExcerpt !== undefined
        ? { resultExcerpt: event.resultExcerpt.slice(0, DELEGATION_RESULT_MAX_CHARS) }
        : {}),
      ...(event.errorText !== undefined
        ? { errorText: event.errorText.slice(0, REPORT_ERROR_MAX_CHARS) }
        : {}),
    });
    if (!input.success) {
      this.#deps.log?.(`team remote delegations event invalid (${serverHash})`);
      return;
    }
    const memberStillActive = (): boolean => this.#isActiveMember(serverHash, activeMemberId);
    // 防御性复核：调用链上的 `#handleTeamEvent` 刚校验过 memberId 且中间无 await，
    // 当前实际不可达；保留以免未来在此前插入 await 后漏防。
    if (!memberStillActive()) {
      this.#deps.log?.(`team remote delegation event dropped: member changed (${serverHash})`);
      return;
    }
    try {
      await this.#callPlatform('teamDelegation.update', input.data);
    } catch (error) {
      this.#deps.log?.(`team delegation update failed (${serverHash})`, error);
      return;
    }
    if (!memberStillActive()) {
      this.#deps.log?.(
        `team remote delegation update settled after member changed (${serverHash})`,
      );
    }
  }

  /** `team.localMessage`（团队 Bot → 本机 Bot 的自由对话）→ core `teamMessage.inbound`。 */
  async #handleLocalMessageEvent(
    serverHash: string,
    payload: unknown,
    activeMemberId: string,
  ): Promise<void> {
    if (this.#deps.callPlatform === undefined) return;
    const event = payload as {
      targetBotId?: string;
      fromBotId?: string;
      fromBotName?: string;
      message?: string;
    };
    const input = teamMessageInboundInputSchema.safeParse({
      serverHash,
      targetBotId: event.targetBotId ?? '',
      fromBotId: event.fromBotId ?? '',
      fromBotName: event.fromBotName ?? '',
      message: event.message ?? '',
    });
    if (!input.success) {
      this.#deps.log?.(`team local message event invalid (${serverHash})`);
      return;
    }
    if (!this.#isActiveMember(serverHash, activeMemberId)) {
      this.#deps.log?.(`team local message dropped: member changed (${serverHash})`);
      return;
    }
    try {
      await this.#callPlatform('teamMessage.inbound', input.data);
    } catch (error) {
      this.#deps.log?.(`team inbound message failed (${serverHash})`, error);
    }
  }

  /** `team.localDelegation`（反向委派 request / cancel）→ core inbound / inboundCancel。 */
  async #handleLocalDelegationEvent(
    serverHash: string,
    payload: unknown,
    activeMemberId: string,
  ): Promise<void> {
    if (this.#deps.callPlatform === undefined) return;
    const event = payload as {
      kind: 'request' | 'cancel';
      requestId: string;
      reason?: string;
      targetBotId?: string;
      fromBotId?: string;
      fromBotName?: string;
      fromConversationId?: string;
      task?: string;
      intent?: TeamDelegationInboundInput['intent'];
    };
    if (event.kind === 'cancel') {
      await this.#ackInboundCancel(serverHash, event.requestId, event.reason, activeMemberId);
      return;
    }
    await this.#handleInboundRequest(
      serverHash,
      {
        requestId: event.requestId,
        targetBotId: event.targetBotId ?? '',
        fromBotId: event.fromBotId ?? '',
        fromBotName: event.fromBotName ?? '',
        ...(event.fromConversationId !== undefined
          ? { fromConversationId: event.fromConversationId }
          : {}),
        task: event.task ?? '',
        intent: event.intent ?? 'request',
      },
      activeMemberId,
    );
  }

  /**
   * 反向委派入站：交 core `teamDelegation.inbound` 在本机执行目标 Bot（幂等）。
   * 失败（非 core 不可用）→ 回传 failed；返回终态 → 回传终态（幂等）。
   */
  async #handleInboundRequest(
    serverHash: string,
    request: {
      requestId: string;
      targetBotId: string;
      fromBotId: string;
      fromBotName: string;
      fromConversationId?: string;
      task: string;
      intent: TeamDelegationInboundInput['intent'];
    },
    activeMemberId: string,
  ): Promise<void> {
    const callPlatform = this.#deps.callPlatform;
    if (callPlatform === undefined) return;
    const memberStillActive = (): boolean => this.#isActiveMember(serverHash, activeMemberId);
    const input = teamDelegationInboundInputSchema.safeParse({
      serverHash,
      requestId: request.requestId,
      targetBotId: request.targetBotId,
      fromBotId: request.fromBotId,
      fromBotName: request.fromBotName,
      ...(request.fromConversationId !== undefined && request.fromConversationId.length > 0
        ? { fromConversationId: request.fromConversationId }
        : {}),
      task: request.task,
      intent: request.intent,
    });
    if (!input.success) {
      if (!memberStillActive()) return;
      await this.#enqueueReport(
        serverHash,
        {
          requestId: request.requestId,
          status: 'failed',
          errorText: '入站委派参数不合法',
        },
        activeMemberId,
      );
      return;
    }
    // 记录来源成员：后续平台事件的终态回传据此复核仍是同一成员受理。
    this.#remoteState(serverHash).inboundMembers.set(request.requestId, activeMemberId);
    let raw: unknown;
    try {
      raw = await this.#callPlatform('teamDelegation.inbound', input.data);
    } catch (error) {
      if (isCoreUnavailableError(error)) {
        this.#deps.log?.(
          `team inbound delegation deferred: core unavailable (${serverHash})`,
          error,
        );
        return;
      }
      if (!memberStillActive()) {
        this.#deps.log?.(`team inbound delegation report skipped: member changed (${serverHash})`);
        return;
      }
      const message = error instanceof Error ? error.message : String(error);
      await this.#enqueueReport(
        serverHash,
        {
          requestId: request.requestId,
          status: 'failed',
          errorText: message.slice(0, REPORT_ERROR_MAX_CHARS),
        },
        activeMemberId,
      );
      return;
    }
    // await 期间可能已换账号 / 登出：旧成员的终态不能用新成员的 token 回传，
    // 留待该成员下次连接由 pending 对账补报。
    if (!memberStillActive()) {
      this.#deps.log?.(`team inbound delegation report skipped: member changed (${serverHash})`);
      return;
    }
    const output = teamDelegationInboundOutputSchema.safeParse(raw);
    if (!output.success) {
      this.#deps.log?.(`team inbound delegation output invalid (${serverHash})`);
      return;
    }
    const { delegationId, status, resultExcerpt, errorText } = output.data;
    if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return;
    await this.#enqueueReport(
      serverHash,
      {
        requestId: request.requestId,
        status,
        localDelegationId: delegationId,
        ...(status === 'completed' && resultExcerpt !== undefined
          ? { resultExcerpt: resultExcerpt.slice(0, DELEGATION_RESULT_MAX_CHARS) }
          : {}),
        ...(errorText !== undefined
          ? { errorText: errorText.slice(0, REPORT_ERROR_MAX_CHARS) }
          : {}),
      },
      activeMemberId,
    );
  }

  /** 反向委派取消：core `teamDelegation.inboundCancel`，随后回报 cancelled 作 ack。 */
  async #ackInboundCancel(
    serverHash: string,
    requestId: string,
    reason: string | undefined,
    activeMemberId: string,
  ): Promise<void> {
    if (this.#deps.callPlatform === undefined) return;
    const trimmedReason =
      reason !== undefined && reason.length > 0
        ? reason.slice(0, REPORT_ERROR_MAX_CHARS)
        : undefined;
    const input = teamDelegationInboundCancelInputSchema.safeParse({
      serverHash,
      requestId,
      ...(trimmedReason !== undefined ? { reason: trimmedReason } : {}),
    });
    if (!input.success) return;
    try {
      await this.#callPlatform('teamDelegation.inboundCancel', input.data);
    } catch (error) {
      this.#deps.log?.(`team inbound cancel failed (${serverHash})`, error);
      return;
    }
    if (!this.#isActiveMember(serverHash, activeMemberId)) {
      this.#deps.log?.(`team inbound cancel ack skipped: member changed (${serverHash})`);
      return;
    }
    // 取消 ack：离线 / 从未建行也回报 cancelled（团队端幂等收口）。
    await this.#enqueueReport(
      serverHash,
      {
        requestId,
        status: 'cancelled',
        ...(trimmedReason !== undefined ? { errorText: trimmedReason } : {}),
      },
      activeMemberId,
    );
  }

  /**
   * 回传 outbox：同 requestId 保留最新；连接已就绪则立即发送，否则留待重连冲刷。
   * `sourceMemberId` 为受理该反向委派的成员：`#load()` 之后复核仍是当前 active
   * 成员才入队（换账号 / 登出后旧成员的回传不用新成员 token 发送）；未知来源
   * （未经本进程受理的平台事件）按当前成员处理。
   */
  async #enqueueReport(
    serverHash: string,
    report: TeamLocalDelegationReportInput,
    sourceMemberId?: string,
  ): Promise<void> {
    const parsed = teamLocalDelegationReportInputSchema.safeParse(report);
    if (!parsed.success) {
      this.#deps.log?.(`team delegation report invalid (${serverHash})`);
      return;
    }
    let state: StateFile;
    try {
      state = await this.#load();
    } catch (error) {
      this.#deps.log?.(`team delegation report dropped: state unavailable (${serverHash})`, error);
      return;
    }
    const server = state.servers[serverHash];
    if (server === undefined || !server.enabled || server.activeMemberId === null) return;
    if (sourceMemberId !== undefined && server.activeMemberId !== sourceMemberId) {
      this.#deps.log?.(
        `team delegation report dropped: member changed (${serverHash}:${parsed.data.requestId})`,
      );
      return;
    }
    // 状态单调性：已进入终态后忽略随后到达的非终态回传（同终态重复按最新一次覆盖）。
    const remote = this.#remoteState(serverHash);
    if (isTerminalReportStatus(parsed.data.status)) {
      remote.terminalReports.add(parsed.data.requestId);
    } else if (remote.terminalReports.has(parsed.data.requestId)) {
      this.#deps.log?.(
        `team delegation report ignored: already terminal (${serverHash}:${parsed.data.requestId})`,
      );
      return;
    }
    const key = `${serverHash}\u0000${parsed.data.requestId}`;
    const existing = this.#outbox.get(key);
    if (existing !== undefined) {
      existing.report = parsed.data;
      existing.attempts = 0;
      if (existing.timer !== null) {
        clearTimeout(existing.timer);
        existing.timer = null;
      }
      if (!existing.inFlight) this.#startFlush(key);
      return;
    }
    this.#outbox.set(key, {
      serverHash,
      report: parsed.data,
      attempts: 0,
      timer: null,
      inFlight: false,
    });
    this.#startFlush(key);
  }

  /** 启动一次 outbox 冲刷（不阻塞调用方 / 事件串行链；失败由内部退避重试）。 */
  #startFlush(key: string): void {
    void this.#flushOutboxEntry(key).catch((error: unknown) => {
      const entry = this.#outbox.get(key);
      this.#deps.log?.(`team delegation report flush failed (${entry?.serverHash ?? '?'})`, error);
    });
  }

  async #flushOutboxEntry(key: string): Promise<void> {
    const entry = this.#outbox.get(key);
    if (entry === undefined || entry.inFlight) return;
    if (
      !this.#bridge.has(entry.serverHash) ||
      this.#statuses.get(entry.serverHash) !== 'connected'
    ) {
      return; // 离线 / 未连接：留在 outbox，重连 connected 时冲刷。
    }
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const sent = entry.report;
    entry.inFlight = true;
    try {
      await this.#bridge.request(entry.serverHash, 'team.bots.localDelegations.report', sent, {
        timeoutMs: LOCAL_DELEGATION_REPORT_TIMEOUT_MS,
      });
      entry.inFlight = false;
      if (this.#outbox.get(key) !== entry) return;
      if (entry.report === sent) {
        this.#outbox.delete(key);
      } else {
        // 发送期间有更新的状态：继续回传最新一份。
        await this.#flushOutboxEntry(key);
      }
    } catch (error) {
      entry.inFlight = false;
      if (this.#outbox.get(key) !== entry) return;
      const code = errorCodeOf(error);
      if (code !== undefined && OUTBOX_PERMANENT_ERROR_CODES.has(code)) {
        if (entry.timer !== null) {
          clearTimeout(entry.timer);
          entry.timer = null;
        }
        this.#outbox.delete(key);
        this.#deps.log?.(
          `team delegation report dropped: permanent error ${code} (${entry.serverHash})`,
          error,
        );
        return;
      }
      this.#deps.log?.(`team delegation report failed (${entry.serverHash})`, error);
      this.#scheduleOutboxRetry(key, entry);
    }
  }

  #scheduleOutboxRetry(key: string, entry: OutboxEntry): void {
    if (this.#statuses.get(entry.serverHash) !== 'connected') return; // 等重连冲刷
    if (entry.attempts >= OUTBOX_MAX_RETRIES) {
      // 重试预算耗尽：停止定时重试并保留 entry，等下次重连由 #beginConnectedSync 重新冲刷。
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
      this.#deps.log?.(
        `team delegation report retries exhausted (${entry.serverHash}); waiting for reconnect`,
      );
      return;
    }
    const delay =
      OUTBOX_RETRY_BACKOFF_MS[Math.min(entry.attempts, OUTBOX_RETRY_BACKOFF_MS.length - 1)]!;
    entry.attempts += 1;
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.#startFlush(key);
    }, delay);
    entry.timer.unref?.();
  }

  #flushOutboxFor(serverHash: string): void {
    for (const [key, entry] of [...this.#outbox]) {
      if (entry.serverHash !== serverHash) continue;
      // 重连开启新一轮冲刷：重置重试预算（此前可能已耗尽并等待重连）。
      entry.attempts = 0;
      this.#startFlush(key);
    }
  }

  /** 断开 / 停用 / 登出 / 换账号 / 移除：清该服务器的名册定时器与待发报告。 */
  #clearRemoteState(serverHash: string, options: { drop: boolean }): void {
    const state = this.#remoteStates.get(serverHash);
    if (state !== undefined) {
      // 作废在途对账任务：代次推进后旧任务自查即退出。
      this.#nextEpoch += 1;
      state.epoch = this.#nextEpoch;
      if (state.rosterTimer !== null) clearTimeout(state.rosterTimer);
      state.rosterTimer = null;
      state.rosterKindDowngrade = false;
      state.lastRosterFingerprint = null;
      // 终态单调性记录只对当前连接有效：换账号 / 登出 / 断线后清空（outbox 同时已清，
      // 单调性不依赖旧成员记录）；inboundMembers 保留，用于识别换账号后到达的旧成员
      // 平台事件并在本地丢弃。
      state.terminalReports.clear();
      if (options.drop) this.#remoteStates.delete(serverHash);
    }
    for (const [key, entry] of [...this.#outbox]) {
      if (entry.serverHash !== serverHash) continue;
      if (entry.timer !== null) clearTimeout(entry.timer);
      this.#outbox.delete(key);
    }
  }

  #setStatus(serverHash: string, status: TeamConnectionStatus): void {
    const next: TeamServerStatus = status;
    if (this.#statuses.get(serverHash) === next) return;
    this.#statuses.set(serverHash, next);
    if (next === 'connected') this.#beginConnectedSync(serverHash);
    this.#deps.onChanged();
  }
}
