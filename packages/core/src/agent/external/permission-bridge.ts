import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentCatalogEntry,
  AgentPermissionTier,
  AgentToolApprovalPayload,
  AgentToolKind,
  GrantDuration,
} from '@kepcup/shared';
import { AppError } from '@kepcup/shared';
import {
  botHomePath,
  canonicalPath,
  expandTilde,
  skillsLibraryDir,
  type AppPaths,
} from '../../infra/paths.js';
import type { CoreLogger } from '../../infra/logger.js';
import { isInsidePath } from '../../sandbox/sensitive-paths.js';
import type { ToolGateway } from '../../gateway/index.js';
import type { ApprovalOutcome, ApprovalsService } from '../../permissions/approvals.js';
import type { GrantsService } from '../../permissions/grants.js';
import type { AllowlistService } from '../../permissions/allowlist.js';
import type { EgressChannel } from '@kepcup/shared';
import { EGRESS_TARGET_MAX_CHARS } from '@kepcup/shared';
import type { TaintService } from '../../apps/taint.js';
import { staticCommandAnalysisVerdict } from '../../permissions/approvals.js';
import type { RunIdentity } from '../types.js';
import {
  hostBridgeToolOf,
  selectPermissionOption,
  type AcpPermissionToolCall,
  type AcpRequestPermissionRequest,
  type AcpToolCallLike,
  type PermissionVerdict,
  type SessionBridge,
} from './acp/client.js';
import type { AgentIsolation, AgentProvider } from './types.js';

/**
 * 权限桥（docs/design/28-external-agents-acp.md §6，D72 P3）：外部 Agent 的
 * 原生文件 / 命令工具在其自身进程与沙箱里运行，宿主唯一的控制点是 ACP
 * `session/request_permission`。本模块替换 P1 的默认拒绝，按下列顺序裁决：
 *
 * 1. 本会话宿主桥的工具（随机桥名 + 本 run 注入集合）→ 放行（桥内另走网关）；
 * 2. 按 `toolCall.kind` 分级：read / search → 读；edit / delete / move → 写；
 *    execute → 执行；fetch → 联网读取；think → 放行；switch_mode → 拒绝；
 *    其余 / 看不懂 → 弹卡；
 * 3. 路径优先级：工作目录（cwd 与本 run 的 workspace）、技能目录（只读）与
 *    本 Bot 的 Bot Home（D154：先过网关守卫，读恒放行，写只在 cwd = home 时
 *    按档位放行）→ 应用数据目录其余部分（拒绝）→ 网关 `checkPath`（已授权放行，
 *    其余弹卡）；工作目录内按档位：read_only 拒写、workspace 放行、ask 弹卡；
 * 4. 执行：内置只读白名单（D40）放行（自定义条目在 read_only 档与污点期间不算）；
 *    read_only 其余拒绝；workspace / ask 档且 Agent 有 OS 沙箱、Provider 确认该
 *    命令在沙箱内 → 放行（污点期间弹 egress 卡）；否则弹卡（只有「仅这一次」）；
 *    沙箱内命令的联网询问（`sandboxNetworkHost`）：污点期间 egress 卡，否则弹卡；
 * 5. 选项只按 Provider 的 optionId 白名单选 allow_once / reject_once
 *    （`selectPermissionOption`）；路径类「本对话内」记为 access 授权；
 * 6. 卡片经 `approvals.request`（无人值守并入数据目录底线、run 进
 *    waiting_approval、run 取消时返回 cancelled）。
 */

/** 永不进入的模式（任何 Provider；Provider 可另加，见各自的 FORBIDDEN 列表）。 */
export const FORBIDDEN_AGENT_MODES: ReadonlySet<string> = new Set([
  'bypassPermissions',
  'dontAsk',
  'auto',
  'agent-full-access',
  // codex-acp 的 auto_review：由 AI 审核员代替宿主审批。
  'agent',
  'yolo',
  'full-access',
  'danger-full-access',
]);

/**
 * 某模式是否禁止进入：全局表 + Provider 自己的 `forbiddenModes`，减去
 * Provider 经核对豁免的 `safeModes`（只豁免全局表里同名而含义不同的模式，
 * 如 Cursor 的 `agent`）。不给 Provider = 只看全局表。
 */
export function isForbiddenAgentMode(
  modeId: string,
  provider?: Pick<AgentProvider, 'forbiddenModes' | 'safeModes'>,
): boolean {
  if (provider?.forbiddenModes?.includes(modeId) === true) return true;
  if (provider?.safeModes?.includes(modeId) === true) return false;
  return FORBIDDEN_AGENT_MODES.has(modeId);
}

/**
 * Agent 自身 OS 沙箱在该平台是否可依赖：Windows 上一律视为无（design 28 §6
 * 「Windows」：未核实，强制每次确认）。
 */
export function hasOsSandbox(provider: Pick<AgentProvider, 'features'>, platform: string): boolean {
  return provider.features.osSandbox && platform !== 'win32';
}

/**
 * 生效档位：Windows 下的 `workspace` 一律降为 `ask`（没有可依赖的 Agent
 * 沙箱，等同逐条确认）。`preview` 档默认 `ask` 由 Bot 配置界面在选择 Agent
 * 时设定（用户仍可改），core 不覆盖用户的选择。
 */
export function effectiveAgentPermission(
  requested: AgentPermissionTier,
  provider: Pick<AgentProvider, 'features'>,
  platform: string,
): AgentPermissionTier {
  return requested === 'workspace' && !hasOsSandbox(provider, platform) && platform === 'win32'
    ? 'ask'
    : requested;
}

export type PermissionCategory =
  'read' | 'write' | 'execute' | 'fetch' | 'think' | 'switch_mode' | 'other';

export interface ClassifiedPermission {
  category: PermissionCategory;
  /** ACP 原始 `kind`（'' = 未给出）。 */
  toolKind: string;
  /** 请求涉及的路径（原样，可能相对）。 */
  paths: string[];
  command: string | null;
  /** 命令的工作目录（`rawInput.cwd`）。 */
  commandCwd: string | null;
}

const PATH_KEYS = ['file_path', 'path', 'notebook_path', 'filePath', 'target_file', 'target'];
/** Destinations of moves / renames (the written side; review H1). */
const MOVE_KEYS = [
  'move_path',
  'movePath',
  'new_path',
  'newPath',
  'destination',
  'dest',
  'to',
  'target_path',
];

/** Title / command / reason caps on agent_tool cards (agent text is untrusted, L1). */
export const AGENT_TOOL_TITLE_MAX_CHARS = 200;
export const AGENT_TOOL_COMMAND_MAX_CHARS = 2_000;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * 命令原文：`rawInput.command`（字符串，或 argv 数组——`[sh, -c, script]`
 * 取脚本）/ `rawInput.cmd`。
 */
export function commandOfRawInput(rawInput: unknown): string | null {
  const input = asRecord(rawInput);
  if (input === null) return null;
  const value = input['command'] ?? input['cmd'];
  if (typeof value === 'string') return value.trim().length > 0 ? value : null;
  if (Array.isArray(value) && value.every((part) => typeof part === 'string')) {
    const argv = value as string[];
    if (argv.length === 0) return null;
    const shell = path.basename(argv[0] ?? '');
    if (
      argv.length >= 3 &&
      ['sh', 'bash', 'zsh', 'dash'].includes(shell) &&
      ['-c', '-lc', '-cl'].includes(argv[1] ?? '')
    ) {
      return argv[2] ?? null;
    }
    return argv.join(' ');
  }
  return null;
}

const CONFIG_HASH_MAX_ENTRIES = 5_000;
const CONFIG_HASH_MAX_BYTES = 32 * 1024 * 1024;

/**
 * workdir 内 Agent 侧配置（AGENTS.md、`.codex/` …）的内容哈希（安全审查
 * M2 / 复核第 2 轮）：文件内容与目录树计入；符号链接按 realpath 跟随、哈希
 * 被指向的内容。凡是无法完整确认的——超出上限（5000 项 / 32MB）、链接指向
 * workdir 之外、读不到——返回一次性的随机值：永不与已记住的哈希相等，即
 * 每次运行都重新确认（fail closed）。
 */
export function hashAgentConfigFiles(root: string, names: readonly string[]): string {
  const hash = createHash('sha256');
  const workdirRoot = canonicalPath(root);
  const seen = new Set<string>();
  let entries = 0;
  let bytes = 0;
  let unverifiable = false;
  const visit = (absolute: string, relative: string): void => {
    if (unverifiable) return;
    entries += 1;
    if (entries > CONFIG_HASH_MAX_ENTRIES) {
      unverifiable = true;
      return;
    }
    let stats;
    try {
      stats = lstatSync(absolute);
    } catch {
      hash.update(`missing:${relative}\n`);
      return;
    }
    if (stats.isSymbolicLink()) {
      let target: string;
      try {
        target = realpathSync(absolute);
      } catch {
        unverifiable = true;
        return;
      }
      // A link out of the workdir (or a cycle) cannot be vouched for.
      if (!isInsidePath(target, workdirRoot) || seen.has(target)) {
        unverifiable = true;
        return;
      }
      hash.update(`link:${relative}:${path.relative(workdirRoot, target)}\n`);
      seen.add(target);
      visit(target, relative);
      return;
    }
    if (stats.isDirectory()) {
      hash.update(`dir:${relative}\n`);
      for (const child of readdirSync(absolute).sort()) {
        visit(path.join(absolute, child), `${relative}/${child}`);
      }
    } else if (stats.isFile()) {
      bytes += stats.size;
      if (bytes > CONFIG_HASH_MAX_BYTES) {
        unverifiable = true;
        return;
      }
      hash.update(`file:${relative}:${stats.size}\n`);
      hash.update(readFileSync(absolute));
    } else {
      // Sockets, FIFOs, devices: not configuration we can vouch for.
      unverifiable = true;
    }
  };
  for (const name of [...names].sort()) {
    const clean = name.replace(/[\\/]+$/, '');
    visit(path.join(root, clean), clean);
  }
  return unverifiable ? `unverifiable:${randomUUID()}` : hash.digest('hex');
}

/** 请求的分级（纯函数）。永不看自由文本的 `title`。 */
export function classifyPermissionRequest(toolCall: AcpPermissionToolCall): ClassifiedPermission {
  const kind = toolCall.kind ?? '';
  const input = asRecord(toolCall.rawInput);
  const paths: string[] = [];
  for (const location of toolCall.locations ?? []) {
    if (typeof location.path === 'string' && location.path.length > 0) paths.push(location.path);
  }
  // Diff content names the written files (incl. a move's target path).
  for (const item of toolCall.content ?? []) {
    if (item.type === 'diff' && typeof item.path === 'string' && item.path.length > 0) {
      paths.push(item.path);
    }
  }
  const collect = (record: Record<string, unknown>) => {
    for (const key of [...PATH_KEYS, ...MOVE_KEYS]) {
      const value = record[key];
      if (typeof value === 'string' && value.length > 0) paths.push(value);
    }
  };
  if (input !== null) {
    collect(input);
    const many = input['paths'];
    if (Array.isArray(many)) {
      for (const value of many)
        if (typeof value === 'string' && value.length > 0) paths.push(value);
    }
    // Patch-style requests: `changes` as an array of {path, move_path…} or a
    // record keyed by path.
    const changes = input['changes'];
    if (Array.isArray(changes)) {
      for (const change of changes) {
        const record = asRecord(change);
        if (record !== null) collect(record);
      }
    } else {
      const record = asRecord(changes);
      if (record !== null) {
        for (const [key, value] of Object.entries(record)) {
          if (key.length > 0) paths.push(key);
          const inner = asRecord(value);
          if (inner !== null) collect(inner);
        }
      }
    }
  }
  const category: PermissionCategory =
    kind === 'read' || kind === 'search'
      ? 'read'
      : kind === 'edit' || kind === 'delete' || kind === 'move'
        ? 'write'
        : kind === 'execute'
          ? 'execute'
          : kind === 'fetch'
            ? 'fetch'
            : kind === 'think'
              ? 'think'
              : kind === 'switch_mode'
                ? 'switch_mode'
                : 'other';
  const cwd = input !== null && typeof input['cwd'] === 'string' ? input['cwd'] : null;
  return {
    category,
    toolKind: kind,
    paths: [...new Set(paths)],
    command: commandOfRawInput(toolCall.rawInput),
    commandCwd: cwd,
  };
}

export interface AgentPermissionBridgeDeps {
  paths: AppPaths;
  gateway: Pick<ToolGateway, 'checkPath' | 'audit' | 'workspacePath' | 'writeDomainDenial'>;
  approvals: Pick<ApprovalsService, 'request' | 'publishEvent'>;
  grants: Pick<GrantsService, 'create' | 'listActive' | 'hasEffectiveGrant'>;
  allowlist: Pick<AllowlistService, 'match'>;
  /**
   * 本 Bot 的技能目录（数据目录内，只读）。P2 注入模型：`conversationId` 用于项目
   * 会话的叠加授权（与 <skills> 段同源过滤）。
   */
  skillDirs(botId: string, conversationId?: string | null): Promise<string[]>;
  /** secrets.redact：卡片上的命令 / 标题先脱敏（L1）。 */
  redact?(text: string): string;
  /**
   * 对话绑定的可用 workdir 根——仅当该身份**不持有**它的写入租约时（D75 审查
   * M2：工作目录为 workspace 的写任务、只读 run 等）；持有或没有 workdir →
   * null。沙箱外命令一经批准就能写任何地方，可能触及这个 workdir 的命令
   * 一律拒绝（不弹卡），否则 workdir 会在没有租约与检查点的情况下被改写。
   */
  unleasedWorkdir?(identity: RunIdentity): Promise<string | null>;
  /**
   * D73 P2 污点外发控制（design 29 §8.3）：(Bot, 对话) 读取过连接应用数据后，网络类请求
   * （fetch 类工具、agent 沙箱内自动放行的命令）降为逐次确认（`egress` 卡）。缺省 = 不降级。
   */
  taint?: Pick<TaintService, 'guard'> | undefined;
  /**
   * 污点外发控制开关（`settings.apps.taintGuard`）此刻是否开着；缺省 = 有 `taint`
   * 即视为开着。决定沙箱内命令由谁放行（`hostGatesSandboxedExec`）。
   */
  taintGuardEnabled?: () => Promise<boolean>;
  /** 用户主目录（`~` 展开；缺省 os.homedir()）。 */
  homeDir?: string;
  /**
   * D154 补充 2「Bot Home 信任模式」（全局设置 `botHomeTrusted`，默认开启）：
   * 本 Bot 的 home 对任何 cwd 都允许写入，命令的 home 豁免不再要求 cwd=home。
   * 缺省 / 未装配 / 读取失败 = false（fail-closed，保持 D154 §5.3 语义）。
   */
  botHomeTrusted?: (() => Promise<boolean>) | undefined;
  logger: CoreLogger;
  platform?: string;
}

/** 一次权限请求所在的 run。 */
export interface PermissionRequestContext {
  identity: RunIdentity;
  entry: AgentCatalogEntry;
  provider: AgentProvider;
  tier: AgentPermissionTier;
  /** 会话 cwd（本次任务 cwd：workdir / home / workspace）。 */
  cwd: string;
  /** run 的取消信号：挂起的审批随之 cancelled。 */
  signal: AbortSignal;
  bridge: SessionBridge | null;
}

/** 引擎依赖的权限桥切片（测试可替换）。 */
export interface AgentPermissionHandler {
  decide(
    request: AcpRequestPermissionRequest,
    ctx: PermissionRequestContext,
  ): Promise<PermissionVerdict>;
  isolationFor(identity: RunIdentity, cwd: string): Promise<AgentIsolation>;
  /**
   * 建会话时：沙箱内命令是否必须经宿主裁决（`SessionContext.hostGatesSandboxedExec`）。
   * 缺省（测试替身）= 交给 Agent 自己放行。
   */
  hostGatesSandboxedExec?(identity: RunIdentity): Promise<boolean>;
  audit(identity: RunIdentity, action: string, detail: Record<string, unknown>): void;
}

type PathVerdict =
  | { kind: 'allow' }
  | { kind: 'reject'; reason: string }
  | { kind: 'ask'; reason: string; sensitive: boolean };

interface Roots {
  dataHome: string;
  cwdRoots: string[];
  skillDirs: string[];
  /**
   * Directories inside the data dir whose *paths* stay allowed for the read
   * floor (the unattended `agent_tool` exception): cwd roots, skill dirs and
   * this bot's Bot Home (D154 — home is readable from every cwd). Writes are
   * judged by `cwdRoots` / `cwdIsHome`, never by this list.
   */
  exempt: string[];
  /** This bot's Bot Home (`null` without a bot identity). Always readable. */
  botHome: string | null;
  /** The run's cwd IS the Bot Home: home writes follow the tier. */
  cwdIsHome: boolean;
  /**
   * D154 补充 2: the home is an existing real directory and its canonical
   * path equals the lexical `botHomePath` (no home / parent-chain symlink).
   * Every home exemption (allowRead, denyWrite relief, trust, command
   * exemption) requires this; an unsafe shape stays behind the data-home
   * deny and is rejected by the gateway.
   */
  homeShapeSafe: boolean;
  /**
   * D154 补充 2: the user trusts this bot inside its own home (global
   * `botHomeTrusted`, default on). Home writes are allowed from every cwd and
   * home joins the command exemption regardless of cwd.
   */
  trusted: boolean;
}

export class AgentPermissionBridge implements AgentPermissionHandler {
  readonly #deps: AgentPermissionBridgeDeps;
  readonly #platform: string;

  constructor(deps: AgentPermissionBridgeDeps) {
    this.#deps = deps;
    this.#platform = deps.platform ?? process.platform;
  }

  /**
   * 数据目录在 Agent 自身沙箱里的隔离（Claude `sandbox.filesystem`）：整个
   * 数据目录不可读，除本 run 的 workspace（cwd 在其中时含 cwd）、技能目录与
   * 本 Bot 的 Bot Home（D154：home 对任何 cwd 都可读）；不可写：cwd 在数据目录
   * 外时是整个数据目录，否则是其中的数据库、日志、备份、toolchains/、技能目录
   * 与（cwd 不是 home 时的）Bot Home——沙箱缺省只允许写 cwd。`cwd = home` 的
   * run 不 denyWrite home，写权限因此只由 cwd 与档位决定；`AgentIsolation` 没有
   * `allowWrite`（D154 §5.3）。D154 补充 2：信任开启时，cwd 在数据目录内
   * （home / workspace）的 run 也不 denyWrite home；cwd 在数据目录外仍整个
   * 数据目录不可写（不能把 wiki / 其他 Bot 目录变成可写），home 是否可写由
   * 智能体自身沙箱决定。
   */
  async isolationFor(identity: RunIdentity, cwd: string): Promise<AgentIsolation> {
    const roots = await this.#roots(identity, cwd);
    const paths = this.#deps.paths;
    const normalizedCwd = canonicalPath(cwd);
    const cwdInside = isInsidePath(normalizedCwd, roots.dataHome);
    const dataSubset = [
      paths.mainDbPath,
      paths.runsDbPath,
      paths.logsDir,
      paths.backupsDir,
      paths.toolchainsDir,
      skillsLibraryDir(paths),
      ...roots.skillDirs,
    ];
    return {
      dataHome: roots.dataHome,
      denyRead: [roots.dataHome],
      allowRead: roots.exempt,
      // cwd = home keeps the workspace (and the home itself) writable; from any
      // other data-dir cwd the Bot Home must stay read-only. D154 补充 2: a
      // trusted home is not deny-written from a data-dir cwd either. A cwd
      // OUTSIDE the data dir keeps the whole data home denied (wiki / other
      // bots must not become writable); the agent's own sandbox may still
      // refuse home writes there — an honest limitation.
      denyWrite: !cwdInside
        ? [roots.dataHome]
        : roots.botHome === null || (roots.homeShapeSafe && (roots.cwdIsHome || roots.trusted))
          ? dataSubset
          : [...dataSubset, roots.botHome],
    };
  }

  /**
   * D73 × f2b9627（review P0）：污点控制开着时，沙箱内命令一律经宿主裁决——污点
   * 可能在会话中途出现，而 Agent 侧的自动放行只能在建会话时设定。未污点时
   * `#decideExec` 照样自动放行（档位语义不变），污点期间弹外发卡。
   */
  async hostGatesSandboxedExec(_identity: RunIdentity): Promise<boolean> {
    void _identity;
    if (this.#deps.taint === undefined) return false;
    return (await this.#deps.taintGuardEnabled?.()) ?? true;
  }

  async audit(
    identity: RunIdentity,
    action: string,
    detail: Record<string, unknown>,
  ): Promise<void> {
    try {
      await this.#deps.gateway.audit(identity, action, detail);
    } catch (error) {
      // Runs can settle during shutdown (audit db closed): never fail a run over it.
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'agent permission audit failed',
      );
    }
  }

  async decide(
    request: AcpRequestPermissionRequest,
    ctx: PermissionRequestContext,
  ): Promise<PermissionVerdict> {
    const toolCall = request.toolCall;
    const classified = classifyPermissionRequest(toolCall);
    const record = async (verdict: PermissionVerdict, via: string, reason: string, extra = {}) => {
      await this.audit(ctx.identity, 'agent_permission', {
        agentId: ctx.entry.id,
        toolCallId: toolCall.toolCallId,
        title: toolCall.title ?? '',
        toolKind: classified.toolKind,
        category: classified.category,
        tier: ctx.tier,
        decision: verdict.decision,
        via,
        reason,
        ...extra,
      });
      return verdict;
    };
    const allow = async (via: string, reason: string, extra = {}) =>
      record(selectPermissionOption(request.options, ctx.provider, 'allow'), via, reason, extra);
    const reject = async (via: string, reason: string, extra = {}) =>
      record(selectPermissionOption(request.options, ctx.provider, 'reject'), via, reason, extra);

    if (ctx.signal.aborted) {
      return record(
        { response: { outcome: { outcome: 'cancelled' } }, decision: 'cancelled' },
        'auto',
        'run cancelled',
      );
    }
    // 1. This session's host bridge tool (gated again inside the bridge).
    if (
      ctx.bridge !== null &&
      hostBridgeToolOf(toolCall as AcpToolCallLike, ctx.provider, ctx.bridge) !== null
    ) {
      return allow('auto', 'host bridge tool');
    }

    const roots = await this.#roots(ctx.identity, ctx.cwd);
    // A sandboxed command asking to reach a host (Claude Code's sandbox proxy):
    // the network side of sandboxed exec, judged before the generic categories.
    const networkHost = ctx.provider.sandboxNetworkHost?.(toolCall as AcpToolCallLike) ?? null;
    if (networkHost !== null) {
      return this.#decideSandboxNetwork(
        request,
        ctx,
        classified,
        roots,
        networkHost,
        allow,
        reject,
      );
    }
    // D73 P2: network reads while tainted are a per-request confirmation, whatever the tier.
    if (classified.category === 'fetch') {
      const tainted = await this.#deps.taint?.guard(
        ctx.identity.botId,
        ctx.identity.conversationId,
      );
      if (tainted !== null && tainted !== undefined) {
        return this.#askEgress(
          ctx,
          {
            channel: 'web_fetch',
            target: this.#redactCapped(
              toolCall.rawInput !== undefined
                ? JSON.stringify(toolCall.rawInput)
                : (toolCall.title ?? toolCall.name ?? ''),
            ),
            summary: `智能体网络请求：${toolCall.title ?? toolCall.name ?? ''}`,
            since: tainted.firstAt,
          },
          allow,
          reject,
        );
      }
    }
    switch (classified.category) {
      case 'think':
        return allow('auto', 'no side effects');
      case 'switch_mode':
        // Mode switches are host-controlled (tier); never let the agent flip it.
        return reject('auto', 'mode switch refused');
      case 'fetch':
        // Network reads (WebFetch / WebSearch): the bot network policy does
        // not reach agents (design 13); only the per-call tier confirms them.
        if (ctx.tier !== 'ask') return allow('auto', 'network read');
        return this.#ask(request, ctx, classified, roots, {
          kind: 'other',
          locations: [],
          durations: ['once'],
          reason: '「每次确认」档：联网读取需确认',
        });
      case 'read':
      case 'write':
        return this.#decidePaths(request, ctx, classified, roots, allow, reject);
      case 'execute':
        return this.#decideExec(request, ctx, classified, roots, allow, reject);
      case 'other':
        // Fail closed where no card can be justified (review M1).
        if (ctx.tier === 'read_only') return reject('auto', '只读档：无法识别的工具请求一律拒绝');
        return this.#ask(request, ctx, classified, roots, {
          kind: 'other',
          locations: this.#resolveAll(classified.paths, ctx.cwd),
          durations: ['once'],
          reason: '无法识别的工具权限请求',
        });
    }
  }

  async #decidePaths(
    request: AcpRequestPermissionRequest,
    ctx: PermissionRequestContext,
    classified: ClassifiedPermission,
    roots: Roots,
    allow: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
    reject: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
  ): Promise<PermissionVerdict> {
    const mode = classified.category === 'write' ? 'write' : 'read';
    if (classified.paths.length === 0) {
      // A search without an explicit path runs in the working directory.
      if (mode === 'read' && classified.toolKind === 'search')
        return allow('auto', 'search in cwd');
      if (ctx.tier === 'read_only') return reject('auto', '只读档：未给出路径的请求一律拒绝');
      return this.#ask(request, ctx, classified, roots, {
        kind: 'other',
        locations: [],
        durations: ['once'],
        reason: '请求未给出路径',
      });
    }
    // Deduplicated after resolution (`a.txt` and `/proj/a.txt` are one path).
    const resolved = this.#resolveAll(classified.paths, ctx.cwd);
    // Review H1: a write the agent asks about although it lies in the cwd
    // (Codex only asks for writes its sandbox refuses) hides the real target.
    const escapes =
      mode === 'write' &&
      ctx.provider.writeSandboxed?.(request.toolCall as AcpToolCallLike) === false;
    const verdicts: Array<{ target: string; verdict: PathVerdict }> = [];
    for (const target of resolved) {
      verdicts.push({
        target,
        verdict: await this.#pathVerdict(ctx, roots, target, mode, escapes),
      });
    }
    const rejected = verdicts.find((entry) => entry.verdict.kind === 'reject');
    if (rejected !== undefined && rejected.verdict.kind === 'reject') {
      return reject('auto', rejected.verdict.reason, { locations: resolved });
    }
    const asked = verdicts.filter((entry) => entry.verdict.kind === 'ask');
    if (asked.length === 0) return allow('auto', 'within scope', { locations: resolved });
    const first = asked[0]!.verdict as Extract<PathVerdict, { kind: 'ask' }>;
    // D123 §2.7: external agents enforce write domains at scheduling / lease
    // level only. An out-of-domain target in an 'ask' card gets a hint; the
    // user still decides (no automatic rejection).
    const domainHints: string[] = [];
    for (const entry of asked) {
      const hint =
        (await this.#deps.gateway.writeDomainDenial?.(ctx.identity, entry.target)) ?? null;
      if (hint !== null) domainHints.push(hint);
    }
    const domainNote = domainHints.length > 0 ? `；注意：${domainHints[0]}` : '';
    return this.#ask(request, ctx, classified, roots, {
      kind: mode,
      access: mode,
      locations: asked.map((entry) => entry.target),
      // An uncertain target cannot be granted beyond this one request (review #9);
      // otherwise the card offers the D140 §1.2 task duration as well.
      durations: escapes ? ['once'] : ['once', 'task', 'conversation'],
      reason: `${
        escapes
          ? `${first.reason}；真实写入目标可能与显示的路径不同（该智能体只为越出其沙箱的写入发请求）`
          : first.reason
      }${domainNote}`,
      sensitive: asked.some((entry) => entry.verdict.kind === 'ask' && entry.verdict.sensitive),
      // Review round 2: unattended mode refuses these (the target is unknown).
      targetUncertain: escapes,
    });
  }

  async #pathVerdict(
    ctx: PermissionRequestContext,
    roots: Roots,
    target: string,
    mode: 'read' | 'write',
    escapes = false,
  ): Promise<PathVerdict> {
    const norm = (p: string) => this.#norm(p);
    const candidate = norm(target);
    // 0. This bot's Bot Home (D154): always ask the gateway, never allow
    //    locally. Its pre-realpath home guard refuses a home replaced by a
    //    symlink (`BOT_HOME_INVALID`), the protect rules refuse sensitive
    //    names (read and write), and `homeWriteDenial` lets only a cwd:'home'
    //    write task write. Another bot's home never matches (built from this
    //    identity only) and falls through to the data-directory rejection.
    if (roots.botHome !== null && isInsidePath(candidate, norm(roots.botHome))) {
      const decision = await this.#deps.gateway.checkPath(
        ctx.identity,
        this.#homeLexicalTarget(ctx.identity, roots, target),
        mode,
      );
      if (decision.kind === 'forbidden') return { kind: 'reject', reason: decision.reason };
      if (decision.kind === 'needs_grant') {
        return { kind: 'ask', reason: decision.reason, sensitive: decision.sensitive };
      }
      if (decision.kind === 'needs_lease') {
        // A home never takes a workdir lease; fail closed with a card.
        return { kind: 'ask', reason: decision.reason, sensitive: false };
      }
      // Allowed: reads are open from every cwd; a write is allowed at all only
      // for the owning cwd:'home' task and still follows the cwd / tier rules.
      // D154 补充 2: with the home trusted every run may write it (the gateway
      // already skipped the run-level / protect checks). A trusted FIRST write
      // may have just created the home via `ensure`: `roots.trusted` was false
      // at session setup (absent home), so re-read the setting + shape before
      // falling into the data-directory rejection.
      if (mode === 'read') return { kind: 'allow' };
      if (roots.trusted || (await this.#trustedHomeNow(ctx.identity))) {
        return { kind: 'allow' };
      }
    }
    // 1. Working directories (cwd + this run's workspace).
    const cwdRoot = roots.cwdRoots.find((dir) => isInsidePath(candidate, norm(dir)));
    if (cwdRoot !== undefined) {
      if (mode === 'read') return { kind: 'allow' };
      if (ctx.tier === 'read_only') return { kind: 'reject', reason: '只读档：不允许写入' };
      // Never silently: the repository's own .git (hooks run outside any
      // sandbox) and the agent's own config files (hooks, MCP commands …).
      const relative = path.relative(norm(cwdRoot), candidate).split(path.sep);
      if (relative.includes('.git')) {
        return { kind: 'ask', reason: '写入仓库的 .git 目录（含 hooks）需确认', sensitive: true };
      }
      if (this.#isAgentConfig(ctx, candidate)) {
        return { kind: 'ask', reason: '写入智能体自身的配置文件需确认', sensitive: true };
      }
      if (escapes) {
        return { kind: 'ask', reason: '该写入超出了智能体自身沙箱的允许范围', sensitive: false };
      }
      if (ctx.tier === 'workspace') return { kind: 'allow' };
      if (await this.#granted(ctx.identity, target, mode)) return { kind: 'allow' };
      return { kind: 'ask', reason: '「每次确认」档：写入需确认', sensitive: false };
    }
    // 2. This bot's skill directories: read-only.
    if (roots.skillDirs.some((dir) => isInsidePath(candidate, norm(dir)))) {
      return mode === 'read'
        ? { kind: 'allow' }
        : { kind: 'reject', reason: '技能目录只读，不能写入' };
    }
    // 3. The rest of the data directory: never (not even with a card).
    if (isInsidePath(candidate, norm(roots.dataHome))) {
      return { kind: 'reject', reason: '应用数据目录不可访问' };
    }
    if (mode === 'write' && ctx.tier === 'read_only') {
      return { kind: 'reject', reason: '只读档：不允许写入' };
    }
    // 4. The regular access range (grants, sensitive locations, system roots).
    const decision = await this.#deps.gateway.checkPath(ctx.identity, target, mode);
    switch (decision.kind) {
      case 'allowed':
        return { kind: 'allow' };
      case 'forbidden':
        // D123: external agents have no per-path enforcement; an out-of-domain
        // write becomes an 'ask' card with a hint instead of a hard rejection.
        if (decision.outOfDomain === true) {
          return { kind: 'ask', reason: decision.reason, sensitive: false };
        }
        return { kind: 'reject', reason: decision.reason };
      case 'needs_grant':
        return { kind: 'ask', reason: decision.reason, sensitive: decision.sensitive };
      case 'needs_lease':
        // The run's lease is pinned to its cwd (review M6): another lease
        // target cannot be written during an external run.
        return {
          kind: 'reject',
          reason: '外部智能体 run 只能写入其工作目录（其他 workdir 需要另取写入租约）',
        };
    }
  }

  /** `candidate` is (inside) one of the provider's agent-side config files of the cwd. */
  #isAgentConfig(ctx: PermissionRequestContext, candidate: string): boolean {
    const sessionCwd = this.#norm(canonicalPath(ctx.cwd));
    return ctx.provider.agentSideConfigFiles.some((name) =>
      isInsidePath(candidate, this.#norm(path.join(sessionCwd, name.replace(/[\\/]+$/, '')))),
    );
  }

  /**
   * D154: the Bot Home joins a command's exemption only for a cwd:'home' run
   * (the command's cwd and the home are the same root). Workdir / workspace
   * runs keep the data-directory floor for home paths. D154 补充 2: with the
   * home trusted the home is exempt for every cwd.
   */
  #homeCommandExempt(roots: Roots): string[] {
    return roots.botHome !== null && roots.homeShapeSafe && (roots.cwdIsHome || roots.trusted)
      ? [roots.botHome]
      : [];
  }

  /**
   * The gateway's Bot Home guard runs on the lexical path before realpath (so a
   * home replaced by a symlink is `BOT_HOME_INVALID` instead of being followed).
   * `target` is canonicalized here: for a replaced home it names the link
   * target and would skip that guard. Rebase it onto `botHomePath` so the
   * gateway sees the home spelling; for an intact home this is a no-op.
   */
  #homeLexicalTarget(identity: RunIdentity, roots: Roots, target: string): string {
    if (identity.botId === null || roots.botHome === null) return target;
    const relative = path.relative(roots.botHome, target);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return target;
    }
    const lexicalHome = botHomePath(this.#deps.paths, identity.botId);
    return relative.length === 0 ? lexicalHome : path.join(lexicalHome, relative);
  }

  async #decideExec(
    request: AcpRequestPermissionRequest,
    ctx: PermissionRequestContext,
    classified: ClassifiedPermission,
    roots: Roots,
    allow: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
    reject: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
  ): Promise<PermissionVerdict> {
    const command = classified.command;
    if (command === null) {
      if (ctx.tier === 'read_only') return reject('auto', '只读档：未给出命令的执行请求一律拒绝');
      return this.#ask(request, ctx, classified, roots, {
        kind: 'other',
        locations: [],
        durations: ['once'],
        reason: '执行请求未给出命令',
      });
    }
    const commandCwd = this.#resolve(classified.commandCwd ?? ctx.cwd, ctx.cwd);
    const norm = (p: string) => this.#norm(p);
    // Review H3: a command working directory inside the data directory (other
    // than this run's workspace / skill dirs) is the same hard floor as paths.
    // D154: the Bot Home is such a root only for a cwd:'home' run — a workdir /
    // workspace task keeps the pre-D154 rejection for a command started in
    // home. D154 补充 2: a trusted home is exempt for every cwd.
    const commandCwdExempt =
      roots.botHome !== null && !roots.cwdIsHome && !roots.trusted
        ? roots.exempt.filter((dir) => dir !== roots.botHome)
        : roots.exempt;
    if (
      isInsidePath(norm(commandCwd), norm(roots.dataHome)) &&
      !commandCwdExempt.some((dir) => isInsidePath(norm(commandCwd), norm(dir)))
    ) {
      return reject('auto', '命令工作目录位于应用数据目录内', { command, cwd: commandCwd });
    }
    // Note: `cwdInScope` only gates the sandboxed allowlist branch below. An
    // unsafe home cwd never reaches it — the data-directory floor above has
    // already rejected it (the unsafe home is not in `cwdRoots` / `exempt`).
    const cwdInScope = roots.cwdRoots.some((dir) => isInsidePath(norm(commandCwd), norm(dir)));
    // Only a command the provider confirms inside its own OS sandbox is ever
    // exempt (review H2): the read-only allowlist would otherwise run it
    // outside any sandbox — Codex's command requests always are.
    const sandboxed =
      hasOsSandbox(ctx.provider, this.#platform) &&
      ctx.provider.execSandboxed?.(request.toolCall as AcpToolCallLike) === true;
    const taintNow = async () =>
      (await this.#deps.taint?.guard(ctx.identity.botId, ctx.identity.conversationId)) ?? null;
    if (sandboxed && cwdInScope) {
      const verdict = await this.#deps.allowlist.match(command, {
        isPathAllowed: async (candidate) =>
          (
            await this.#pathVerdict(
              { ...ctx, tier: 'read_only' },
              roots,
              this.#resolve(candidate, commandCwd),
              'read',
            )
          ).kind === 'allow',
      });
      // A user-added entry is not proven read-only (review P1): it never exempts in
      // the read-only tier nor while tainted; built-in entries do.
      const custom = (verdict as { custom?: boolean }).custom === true;
      if (
        verdict.exempt &&
        !(custom && (ctx.tier === 'read_only' || (await taintNow()) !== null))
      ) {
        return allow('auto', 'allowlisted read-only command (sandboxed)', {
          command,
          ...(custom ? { customEntry: true } : {}),
        });
      }
    }
    if (ctx.tier === 'read_only') return reject('auto', '只读档：不允许执行命令', { command });
    // workspace + ask: once the provider confirms the OS sandbox, coding commands
    // (tests / lint / builds) stay inside it — same floor as Claude Code auto for
    // sandboxed bash. Writes still follow the tier (ask confirms edits).
    if (sandboxed && (ctx.tier === 'workspace' || ctx.tier === 'ask')) {
      // D73 P2: while tainted every sandboxed command is an egress card — only a
      // built-in allowlisted read-only command (above) stays unconfirmed. Reached for
      // Claude only when the host gates sandboxed exec (`hostGatesSandboxedExec`);
      // its network requests are judged separately (`#decideSandboxNetwork`).
      const tainted = await taintNow();
      if (tainted !== null) {
        return this.#askEgress(
          ctx,
          {
            channel: 'bash',
            target: this.#redactCapped(command),
            summary: '智能体沙箱内命令（沙箱不限制网络）',
            since: tainted.firstAt,
          },
          allow,
          reject,
        );
      }
      return allow(
        'auto',
        ctx.tier === 'ask'
          ? 'runs inside the agent sandbox (ask tier: sandboxed exec auto)'
          : 'runs inside the agent sandbox',
        { command },
      );
    }
    // Past here the command runs outside any sandbox once approved. Without
    // the bound workdir's lease (审查 M2) it must provably stay out of the
    // workdir — the same fail-closed analysis, with the workdir as the
    // forbidden root (cwd inside it, an argument into / above it, or anything
    // it cannot vouch for: refused, no card).
    const unleased = await this.#unleasedWorkdir(ctx.identity);
    if (unleased === 'unknown') {
      return reject('auto', '无法确认本次执行是否持有 workdir 写入租约：沙箱外命令不予执行', {
        command,
        cwd: commandCwd,
      });
    }
    if (unleased !== null) {
      const touches = staticCommandAnalysisVerdict(command, {
        dataHome: unleased,
        homeDir: this.#deps.homeDir ?? os.homedir(),
        cwd: commandCwd,
        exemptDirs: this.#homeCommandExempt(roots),
        platform: this.#platform,
      });
      if (!touches.safe) {
        return reject(
          'auto',
          '本次执行没有持有对话 workdir 的写入租约：可能触及该 workdir（或无法静态分析）的沙箱外命令不予执行',
          { command, cwd: commandCwd },
        );
      }
    }
    const base =
      ctx.tier === 'ask'
        ? '「每次确认」档：命令需逐条确认'
        : !hasOsSandbox(ctx.provider, this.#platform)
          ? '该智能体没有可用的 OS 沙箱，命令需逐条确认'
          : '该命令将在智能体沙箱之外执行';
    // Review round 2: the same fail-closed analysis unattended mode applies;
    // the user sees when it cannot vouch for the command.
    const workspace = this.#deps.gateway.workspacePath(ctx.identity);
    const analysis = staticCommandAnalysisVerdict(command, {
      dataHome: roots.dataHome,
      homeDir: this.#deps.homeDir ?? os.homedir(),
      cwd: commandCwd,
      exemptDirs: [...(workspace !== null ? [workspace] : []), ...this.#homeCommandExempt(roots)],
      platform: this.#platform,
    });
    return this.#ask(request, ctx, classified, roots, {
      kind: 'execute',
      locations: [],
      command,
      cwd: commandCwd,
      durations: ['once'],
      reason: analysis.safe
        ? base
        : `${base}；⚠ 可能触及应用数据目录 / 无法静态分析（${analysis.reason ?? ''}）`,
    });
  }

  /**
   * A sandboxed command wants to reach `host` (Claude Code's proxy asks once per
   * host; an approval lets the whole agent session reach it from then on — the
   * card says so). Read-only tier: refused (Bash is disabled there anyway).
   * Tainted: an `egress` card (D73) — this also covers a command that started
   * before the taint appeared. Otherwise an `agent_tool` card in every tier, as
   * before (the Bot network policy does not reach agents; the per-host question
   * is the only network control the agent sandbox offers).
   */
  async #decideSandboxNetwork(
    request: AcpRequestPermissionRequest,
    ctx: PermissionRequestContext,
    classified: ClassifiedPermission,
    roots: Roots,
    host: string,
    allow: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
    reject: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
  ): Promise<PermissionVerdict> {
    if (ctx.tier === 'read_only') return reject('auto', '只读档：沙箱内命令不能联网', { host });
    const tainted = await this.#deps.taint?.guard(ctx.identity.botId, ctx.identity.conversationId);
    if (tainted !== null && tainted !== undefined) {
      return this.#askEgress(
        ctx,
        {
          channel: 'bash',
          target: this.#redactCapped(host),
          summary: `智能体沙箱内的命令要连接 ${host}（批准后该智能体本次会话内可继续连接此主机）`,
          since: tainted.firstAt,
        },
        allow,
        reject,
      );
    }
    return this.#ask(request, ctx, classified, roots, {
      kind: 'other',
      locations: [],
      durations: ['once'],
      reason: `智能体沙箱内的命令要连接 ${host}（批准后该智能体本次会话内可继续连接此主机）`,
    });
  }

  /** Redacted + capped outbound text for an egress card. */
  #redactCapped(text: string): string {
    const redacted = this.#deps.redact?.(text) ?? text;
    return redacted.length > EGRESS_TARGET_MAX_CHARS
      ? `${redacted.slice(0, EGRESS_TARGET_MAX_CHARS)}…（已截断）`
      : redacted;
  }

  /** D73 P2: raises an `egress` card for a network-class request; approval → allow_once. */
  async #askEgress(
    ctx: PermissionRequestContext,
    card: { channel: EgressChannel; target: string; summary: string; since: number },
    allow: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
    reject: (via: string, reason: string, extra?: object) => Promise<PermissionVerdict>,
  ): Promise<PermissionVerdict> {
    let outcome: ApprovalOutcome;
    try {
      outcome = await this.#deps.approvals.request(
        ctx.identity,
        'egress',
        {
          channel: card.channel,
          target: card.target,
          summary: card.summary,
          taintedSince: card.since,
        },
        { signal: ctx.signal },
      );
    } catch (error) {
      // 完全控制（bypass）档黑名单直接拒绝（抛错）：作为可读原因的拒绝回答给智能体。
      // 审计的 via 与 ApprovalsService 的 approval_auto（via: 'bypass'）一致。
      if (error instanceof AppError) return reject('bypass', error.message);
      throw error;
    }
    if (outcome.decision === 'cancelled') {
      return { response: { outcome: { outcome: 'cancelled' } }, decision: 'cancelled' };
    }
    const via =
      outcome.approval.decision?.via ??
      (outcome.approval.autoApproved
        ? // 'unattended' 仅作旧行兼容回退（2026-12-31 全局无人值守模式已移除）。
          'unattended'
        : 'approval');
    const extra = { approvalId: outcome.approval.id, egress: card.channel };
    return outcome.decision === 'approved'
      ? allow(via, '污点期间的网络类请求已确认', extra)
      : reject(via, '污点期间的网络类请求被拒绝', extra);
  }

  /** The unleased bound workdir (see deps); 'unknown' = the lookup failed (fail closed). */
  async #unleasedWorkdir(identity: RunIdentity): Promise<string | null | 'unknown'> {
    try {
      return (await this.#deps.unleasedWorkdir?.(identity)) ?? null;
    } catch (error) {
      this.#deps.logger.warn(
        { error: error instanceof Error ? error.message : String(error) },
        'agent permission workdir lookup failed',
      );
      return 'unknown';
    }
  }

  /** Raises an `agent_tool` card; approval → allow_once (+ grants for paths). */
  async #ask(
    request: AcpRequestPermissionRequest,
    ctx: PermissionRequestContext,
    classified: ClassifiedPermission,
    roots: Roots,
    card: {
      kind: AgentToolKind;
      access?: 'read' | 'write';
      locations: string[];
      command?: string;
      cwd?: string;
      durations: GrantDuration[];
      reason: string;
      sensitive?: boolean;
      targetUncertain?: boolean;
    },
  ): Promise<PermissionVerdict> {
    const toolCall = request.toolCall;
    // Agent-supplied text lands on the card, in notifications and in other
    // bots' context: redact secrets and cap it (review L1, as mcp_tool does).
    const clean = (text: string, max: number) => {
      const redacted = this.#deps.redact?.(text) ?? text;
      return redacted.length > max ? `${redacted.slice(0, max)}…（已截断）` : redacted;
    };
    const payload: AgentToolApprovalPayload = {
      agentId: ctx.entry.id,
      agentName: ctx.entry.name,
      title: clean(toolCall.title ?? toolCall.name ?? '', AGENT_TOOL_TITLE_MAX_CHARS),
      kind: card.kind,
      toolKind: classified.toolKind,
      ...(card.access !== undefined ? { access: card.access } : {}),
      locations: card.locations,
      ...(card.command !== undefined
        ? { command: clean(card.command, AGENT_TOOL_COMMAND_MAX_CHARS) }
        : {}),
      cwd: card.cwd ?? ctx.cwd,
      options: request.options.map((option) => ({
        optionId: option.optionId,
        name: option.name,
        kind: option.kind,
      })),
      durations: card.durations,
      reason: card.reason,
      sensitive: card.sensitive === true,
      exemptDirs: roots.exempt,
      ...(card.targetUncertain === true ? { targetUncertain: true } : {}),
    };
    let outcome: ApprovalOutcome;
    try {
      outcome = await this.#deps.approvals.request(ctx.identity, 'agent_tool', payload, {
        signal: ctx.signal,
      });
    } catch (error) {
      // 完全控制（bypass）档黑名单直接拒绝（抛错）：把拒绝原因作为 reject 回答给智能体，
      // 而不是让异常冒到 ACP 层变成 cancelled。
      if (!(error instanceof AppError)) throw error;
      const verdict = selectPermissionOption(request.options, ctx.provider, 'reject');
      const delegatedByBotId =
        typeof error.details === 'object' &&
        error.details !== null &&
        typeof (error.details as Record<string, unknown>)['delegatedByBotId'] === 'string'
          ? ((error.details as Record<string, unknown>)['delegatedByBotId'] as string)
          : undefined;
      await this.audit(ctx.identity, 'agent_permission', {
        agentId: ctx.entry.id,
        toolCallId: toolCall.toolCallId,
        title: payload.title,
        toolKind: classified.toolKind,
        category: classified.category,
        tier: ctx.tier,
        decision: verdict.decision,
        via: 'bypass',
        ...(delegatedByBotId !== undefined ? { delegatedByBotId } : {}),
        approvalId: null,
        reason: error.message,
        locations: card.locations,
        ...(card.command !== undefined ? { command: card.command } : {}),
      });
      return verdict;
    }
    const audit = async (verdict: PermissionVerdict) => {
      await this.audit(ctx.identity, 'agent_permission', {
        agentId: ctx.entry.id,
        toolCallId: toolCall.toolCallId,
        title: payload.title,
        toolKind: classified.toolKind,
        category: classified.category,
        tier: ctx.tier,
        decision: verdict.decision,
        via:
          outcome.approval.decision?.via ??
          // 'unattended' 仅作旧行兼容回退（2026-12-31 全局无人值守模式已移除）。
          (outcome.approval.autoApproved ? 'unattended' : 'approval'),
        ...(outcome.delegatedByBotId !== undefined
          ? { delegatedByBotId: outcome.delegatedByBotId }
          : {}),
        approvalId: outcome.approval.id,
        reason: card.reason,
        locations: card.locations,
        ...(card.command !== undefined ? { command: card.command } : {}),
      });
      return verdict;
    };
    if (outcome.decision === 'cancelled') {
      return audit({ response: { outcome: { outcome: 'cancelled' } }, decision: 'cancelled' });
    }
    if (outcome.decision !== 'approved') {
      return audit(selectPermissionOption(request.options, ctx.provider, 'reject'));
    }
    if (card.access !== undefined && card.locations.length > 0) {
      await this.#grant(ctx.identity, card.locations, card.access, outcome.approval);
    }
    return audit(selectPermissionOption(request.options, ctx.provider, 'allow'));
  }

  /**
   * 路径类批准记为 access 授权——「本对话内」到对话结束，「本任务内」(D140
   * §1.2) 到该 run 结束，同一路径的后续请求经网关授权直接放行。D75（D37 收
   * 紧）：「仅这一次」= 单次工具调用，批准本身即回答了这一条权限请求，不落授
   * 权（否则后续请求会被它放行）。`bot` / `command` 只存在于 mcp_tool / egress
   * 卡（decide()），这里不是合法的路径授权时长。
   */
  async #grant(
    identity: RunIdentity,
    locations: string[],
    access: 'read' | 'write',
    approval: { id: string; decision: { duration?: GrantDuration | 'bot' | 'command' } | null },
  ): Promise<void> {
    if (identity.botId === null || identity.conversationId === null) return;
    // A path grant is once (nothing recorded) | task | conversation.
    const picked = approval.decision?.duration;
    if (picked !== 'task' && picked !== 'conversation') return;
    const duration: GrantDuration = picked;
    for (const location of locations) {
      await this.#deps.grants.create({
        botId: identity.botId,
        conversationId: identity.conversationId,
        path: location,
        access,
        duration,
        runId: identity.runId,
        approvalId: approval.id,
      });
    }
    this.#deps.approvals.publishEvent('grant.changed', {
      conversationId: identity.conversationId,
      grants: await this.#deps.grants.listActive(identity.conversationId),
    });
  }

  async #granted(identity: RunIdentity, target: string, mode: 'read' | 'write'): Promise<boolean> {
    return (
      (await this.#deps.grants.hasEffectiveGrant(identity, target, mode, (grantPath, candidate) =>
        isInsidePath(this.#norm(candidate), this.#norm(grantPath)),
      )) !== null
    );
  }

  async #roots(identity: RunIdentity, cwd: string): Promise<Roots> {
    const dataHome = canonicalPath(this.#deps.paths.home);
    const workspace = this.#deps.gateway.workspacePath(identity);
    const canonicalCwd = canonicalPath(cwd);
    // D154: this bot's Bot Home only — another bot's home never matches and
    // falls through to the data-directory rejection. Every home exemption
    // requires a SAFE shape: the canonical path equals the lexical one (no
    // home / parent-chain symlink) and the home is an existing real directory
    // (an absent home must not be opened for ACP — the native agent sandbox
    // does not guarantee the 0700 create the gateway performs).
    const lexicalHome =
      identity.botId !== null ? botHomePath(this.#deps.paths, identity.botId) : null;
    const botHome = lexicalHome !== null ? canonicalPath(lexicalHome) : null;
    const homeShapeSafe = botHome !== null && this.#homeShapeSafeFor(identity);
    // P2: an unsafe home cwd (symlink / missing) must not leak its canonical
    // target into `cwdRoots` (and therefore allowRead / exemptions): drop it.
    const cwdIsHome = botHome !== null && canonicalCwd === botHome;
    const cwdRoots = [
      ...(cwdIsHome && !homeShapeSafe ? [] : [canonicalCwd]),
      ...(workspace !== null ? [canonicalPath(workspace)] : []),
    ];
    const skillDirs =
      identity.botId !== null
        ? (await this.#deps.skillDirs(identity.botId, identity.conversationId)).map(canonicalPath)
        : [];
    // The Bot Home joins the read exemptions (D154) only with a safe shape.
    const exempt = [
      ...new Set([
        ...cwdRoots,
        ...skillDirs,
        ...(botHome !== null && homeShapeSafe ? [botHome] : []),
      ]),
    ].filter((dir) => isInsidePath(this.#norm(dir), this.#norm(dataHome)));
    // D154 补充 2: fail-closed on an unsafe home shape / missing / failing getter.
    let trusted = false;
    if (botHome !== null && homeShapeSafe && this.#deps.botHomeTrusted !== undefined) {
      try {
        trusted = (await this.#deps.botHomeTrusted()) === true;
      } catch {
        trusted = false;
      }
    }
    return {
      dataHome,
      cwdRoots: [...new Set(cwdRoots)],
      skillDirs,
      exempt,
      botHome,
      cwdIsHome,
      homeShapeSafe,
      trusted,
    };
  }

  /**
   * D154 补充 2: the home is a safe existing real directory and its canonical
   * path equals the lexical `botHomePath`. Re-evaluated when needed because a
   * trusted gateway write creates an absent home.
   */
  #homeShapeSafeFor(identity: RunIdentity): boolean {
    if (identity.botId === null) return false;
    const lexical = botHomePath(this.#deps.paths, identity.botId);
    const canonical = canonicalPath(lexical);
    if (canonical !== lexical) return false;
    try {
      const stats = lstatSync(canonical);
      return stats.isDirectory() && !stats.isSymbolicLink();
    } catch {
      return false;
    }
  }

  /**
   * P2: after the gateway returned `allowed` for a home write, the home may
   * have just been created by `ensure` (a trusted first write). Re-read the
   * setting and the (now existing) home shape; `false` keeps the strict
   * cwd / tier logic. Fail-closed on a missing / failing getter.
   */
  async #trustedHomeNow(identity: RunIdentity): Promise<boolean> {
    if (this.#deps.botHomeTrusted === undefined) return false;
    try {
      if ((await this.#deps.botHomeTrusted()) !== true) return false;
    } catch {
      return false;
    }
    return this.#homeShapeSafeFor(identity);
  }

  /** Resolved + deduplicated (review M5: one card row per real path). */
  #resolveAll(paths: readonly string[], base: string): string[] {
    return [...new Set(paths.map((p) => this.#resolve(p, base)))];
  }

  /** Absolute canonical form (relative to the session cwd; `~` expanded). */
  #resolve(target: string, base: string): string {
    const expanded = expandTilde(target);
    return canonicalPath(path.isAbsolute(expanded) ? expanded : path.resolve(base, expanded));
  }

  #norm(p: string): string {
    return this.#platform === 'darwin' || this.#platform === 'win32' ? p.toLowerCase() : p;
  }
}
