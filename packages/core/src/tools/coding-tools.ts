import { spawnSync } from 'node:child_process';
import {
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
  mkdirSync,
  globSync,
} from 'node:fs';
import path from 'node:path';
import { Buffer } from 'node:buffer';

import {
  createReadToolDefinition,
  createWriteToolDefinition,
  createEditToolDefinition,
  createLsToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createBashToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { AppError, BASH_TIMEOUT_DEFAULT_MS, TOOL_OUTPUT_MAX_CHARS } from '@kepcup/shared';
import { truncateToBudget } from '../agent/tokens.js';
import type { ToolOutputSpill } from '../agent/tool-output-spill.js';
import { isReadOnlyCommand } from '../permissions/read-only-command.js';
import type { ToolDefinition, ToolContext, ToolResult } from '../agent/types.js';
import type { ToolGateway } from '../gateway/index.js';
import type { SecretsService } from '../domain/secrets.js';
import type { SandboxNetworkPolicy } from '../sandbox/types.js';
import type { FileReadState } from './fs-state.js';

export interface CodingToolDeps {
  gateway: ToolGateway;
  workspacePath: string;
  /** Bound workdir directory; the base for relative paths and bash (P04). */
  workdirPath: string | null;
  /**
   * D154: this run's resolved task cwd (a task's `task_cwd`: workdir / home /
   * workspace). It is the relative-path and bash base when present; absent
   * (turns) falls back to the workdir, then the workspace.
   */
  taskCwdPath?: string | null;
  network: SandboxNetworkPolicy;
  /** Redacts stored secret values from every tool output (BR-P02-003). */
  secrets: SecretsService;
  /** Per-run read hashes for staleness detection (docs/design/08 "过期检测"). */
  fsState: FileReadState;
  /** D93 P3: large outputs are spilled to the workspace instead of the context. */
  toolOutputSpill?: ToolOutputSpill | undefined;
}

/**
 * Coding tools from pi-coding-agent factories with their file/command
 * operations replaced by gateway implementations (docs/dev/04-agent-runtime.md
 * "工具目录"). Every file access below goes through the gateway — out-of-scope
 * paths raise an access approval via `ensurePathAccess` and block until the
 * user decides (P03 soft isolation).
 */

/** Awaiting the access approval; throws APPROVAL_DENIED when refused. */
async function checked(
  identity: ToolContext['identity'],
  gateway: ToolGateway,
  p: string,
  mode: 'read' | 'write',
  toolName: string,
  options: { signal?: AbortSignal; preauthorize?: boolean } = {},
): Promise<string> {
  // `~/.ssh` for an ssh-ops bot comes back as SSH_FENCE from the gateway's batch
  // path check (hard denial, never a card — D152); no local mapping needed here.
  return gateway.ensurePathAccess(identity, p, mode, `执行 ${toolName} 需要访问该路径`, options);
}

/**
 * D152: a recursive search / traversal root must not contain `~/.ssh`. The
 * exact-path check passes for `~` / `/`, but ripgrep / glob then walk into the
 * keys — this tree check closes that ancestor bypass. Optional call: the unit
 * harnesses' partial gateway doubles predate the method.
 */
async function assertNoSshFenceTree(
  identity: ToolContext['identity'],
  gateway: ToolGateway,
  p: string,
): Promise<void> {
  const verdict = await gateway.sshFenceTreeVerdict?.(identity, p);
  if (verdict !== undefined && verdict.blocked) {
    throw new AppError('SSH_FENCE', verdict.reason);
  }
}

/** A `find` glob that explicitly names the `.ssh` directory. */
const SSH_SEGMENT_IN_GLOB = /(^|[\\/])\.ssh([\\/]|$|\*)/;

function findPatternNamesSshDir(pattern: string): boolean {
  return SSH_SEGMENT_IN_GLOB.test(pattern);
}

/**
 * Tool-level front gate for grep / find. pi's grep swallows operation errors
 * (`Path not found`), so the tree fence is also enforced here from the tool
 * parameters, before the engine runs rg / the glob walker.
 */
async function assertNoSshFenceSearchParams(
  identity: ToolContext['identity'],
  gateway: ToolGateway,
  tool: 'grep' | 'find',
  params: unknown,
): Promise<void> {
  const pathParam = (params as { path?: unknown }).path;
  const root =
    typeof pathParam === 'string' && pathParam.trim().length > 0 ? pathParam.trim() : '.';
  // Exact-path check too: pi's grep swallows the isDirectory rejection, and a
  // root that *is* a file inside ~/.ssh must still surface SSH_FENCE.
  const decision = await gateway.checkPath?.(identity, root, 'read');
  if (decision?.kind === 'forbidden' && decision.sshFence === true) {
    throw new AppError('SSH_FENCE', decision.reason);
  }
  await assertNoSshFenceTree(identity, gateway, root);
  if (tool !== 'find') return;
  const pattern = (params as { pattern?: unknown }).pattern;
  if (typeof pattern === 'string' && findPatternNamesSshDir(pattern)) {
    // Only for an ssh-ops bot: the glob itself is harmless otherwise.
    const fenced = (await gateway.sshFenceActiveFor?.(identity)) === true;
    if (fenced) {
      throw new AppError('SSH_FENCE', 'SSH 运维围栏：不能显式查找 ~/.ssh（SSH 密钥目录）');
    }
  }
}

/**
 * ls / find existence probe. A grantable path requests access (in a turn the
 * gateway still fails fast with the start_task explanation, 审查 M4); only a
 * hard `forbidden` path reads as missing — except the SSH fence, which is an
 * explicit SSH_FENCE error.
 */
async function existsChecked(
  identity: ToolContext['identity'],
  gateway: ToolGateway,
  p: string,
  toolName: string,
): Promise<boolean> {
  const decision = await gateway.checkPath(identity, p, 'read');
  if (decision.kind === 'forbidden' && decision.sshFence === true) {
    throw new AppError('SSH_FENCE', decision.reason);
  }
  if (decision.kind === 'needs_grant') {
    const resolved = await checked(identity, gateway, p, 'read', toolName);
    return existsSync(resolved);
  }
  return decision.kind === 'allowed' && existsSync(decision.resolvedPath);
}

/**
 * D75 read-only runs: refuse write / edit up front so the result carries
 * RUN_READ_ONLY (pi's edit tool re-wraps errors from its file operations as
 * plain Errors). The gateway still refuses the write itself either way.
 * D123: a target outside the task's declared write domain is refused with
 * WRITE_OUT_OF_DOMAIN at the same front gate.
 */
async function assertMayWrite(
  identity: ToolContext['identity'],
  gateway: ToolGateway,
  target?: string,
): Promise<void> {
  if (target !== undefined) {
    const decision = await gateway.checkPath(identity, target, 'write');
    // D152: the SSH fence refuses `~/.ssh` writes outright (never a card).
    if (decision.kind === 'forbidden' && decision.sshFence === true) {
      throw new AppError('SSH_FENCE', decision.reason);
    }
    // D154: the Bot Home verdicts win over the generic step-0 flags.
    if (decision.kind === 'forbidden' && decision.botHomeInvalid === true) {
      throw new AppError('BOT_HOME_INVALID', decision.reason);
    }
    if (decision.kind === 'forbidden' && decision.botHomeReadOnly === true) {
      throw new AppError('BOT_HOME_READ_ONLY', decision.reason);
    }
    if (decision.kind === 'forbidden' && decision.claimed === true) {
      throw new AppError('WRITE_CLAIMED', decision.reason);
    }
    if (decision.kind === 'forbidden' && decision.outOfDomain === true) {
      throw new AppError('WRITE_OUT_OF_DOMAIN', decision.reason);
    }
    if (decision.kind === 'forbidden' && decision.readOnlyRun === true) {
      throw new AppError('RUN_READ_ONLY', decision.reason);
    }
    return;
  }
  const denial = await gateway.writeDenial(identity);
  if (denial !== null) throw new AppError('RUN_READ_ONLY', denial);
}

function assertReadable(resolved: string): void {
  statSync(resolved);
}

/**
 * Staleness gate (docs/design/08 "过期检测"): when this run read the file
 * earlier and the disk content changed since (user's editor), the write is
 * refused with STALE_FILE — the model must read again first.
 */
function assertFresh(runId: string, fsState: FileReadState, resolved: string): void {
  if (fsState.isStale(runId, resolved)) {
    throw new AppError(
      'STALE_FILE',
      `文件在你读取之后被外部修改过，请重新读取后再写入：${resolved}`,
    );
  }
}

function imageMimeOf(resolved: string): string | null {
  let header: Buffer;
  try {
    const fd = readFileSync(resolved);
    header = fd.subarray(0, 24);
  } catch {
    return null;
  }
  if (header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png';
  if (header[0] === 0xff && header[1] === 0xd8) return 'image/jpeg';
  if (header.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif';
  if (
    header.subarray(0, 4).toString('latin1') === 'RIFF' &&
    header.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp';
  return null;
}

/** Locates rg without ever triggering pi's network download fallback. */
export function resolveRgPath(bundledBinDir: string | null): string | null {
  if (bundledBinDir !== null) {
    const bundled = path.join(bundledBinDir, 'rg');
    if (existsSync(bundled)) return bundled;
  }
  const probe = spawnSync('rg', ['--version'], { stdio: 'ignore' });
  return probe.error === undefined ? 'rg' : null;
}

type PiContentBlock = {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
};

type PiToolResult = {
  content: PiContentBlock[];
  details?: unknown;
  /**
   * pi 1.x 语义（0.87.1 → 1.0.2 行为差异）：工具失败不再 throw，而是返回
   * `isError: true` 的结果（agent-core types.d.ts "errors come back as
   * `isError: true`"）。不识别该标志会把失败命令误报为成功。
   */
  isError?: boolean;
};

/** The slice of pi's ToolDefinition the gateway glue relies on. */
interface PiToolLike {
  name: string;
  description: string;
  parameters: unknown;
  execute(
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: undefined,
    ctx: { cwd: string },
  ): Promise<PiToolResult>;
}

interface WrapOptions {
  /** Runs before the underlying tool (status-line progress, D75 write guard); an AppError it throws becomes the tool error. */
  before?(params: unknown, ctx: ToolContext): void | Promise<void>;
  /** D93 P3: spill oversized output to the workspace (task runs only). */
  spill?: ToolOutputSpill | undefined;
}

/** Converts a pi tool definition into our ToolDefinition with untrusted wrapping. */
export function wrapPiTool(
  def: PiToolLike,
  workspacePath: string,
  secrets: SecretsService,
  options?: WrapOptions,
): ToolDefinition {
  return {
    name: def.name,
    description: def.description,
    parameters: def.parameters,
    execute: async (params, ctx): Promise<ToolResult> => {
      try {
        // The write guard is async (gateway.checkPath): its rejection must
        // become this tool's error, not an unhandled rejection.
        await options?.before?.(params, ctx);
        const result = (await def.execute('call', params, ctx.signal, undefined, {
          cwd: workspacePath,
        })) as PiToolResult;
        const textParts: string[] = [];
        const images: Array<{ mimeType: string; base64: string }> = [];
        for (const block of result.content ?? []) {
          if (block.type === 'text' && typeof block.text === 'string') {
            textParts.push(block.text);
          } else if (block.type === 'image') {
            // pi-coding-agent 1.4 的 read 对图片返回 image block；base64 只进
            // ToolResult.images（由引擎按模型能力决定是否发送），绝不进文本。
            // data / mimeType 缺失、非字符串或 data 为空串的无效图片不静默丢弃，
            // 占位说明与 mcp/tools.ts 的「（xx 内容已省略）」一致。
            if (
              typeof block.data === 'string' &&
              block.data !== '' &&
              typeof block.mimeType === 'string'
            ) {
              images.push({ base64: block.data, mimeType: block.mimeType });
            } else {
              textParts.push('（image 内容已省略）');
            }
          }
        }
        const text = textParts.join('\n').trim();
        // Redact before truncation so a secret at the head cannot push its
        // own redaction past the budget (same order as runs persistence).
        const redacted = secrets.redact(text);
        // D145 M2（2026-11 补遗）：codemode 嵌套调用（ctx.nested）的结果进脚本
        // 不进模型上下文——不 spill、不截断、不加 <untrusted>（secrets 脱敏照旧），
        // 脚本要完整原文做过滤聚合；顶层调用照常整形。与 wiki_*/mail_*/browser
        // 等工具的放行点同一语义。
        const nested = ctx?.nested === true;
        // D93 P3: a huge output goes to the workspace; the model only gets a
        // head/tail summary + the file path. Write failure falls back to the
        // existing truncation below.
        const spilled = nested ? null : ((await options?.spill?.spill(redacted)) ?? null);
        const truncated = nested
          ? { text: redacted, truncated: false }
          : truncateToBudget(redacted, TOOL_OUTPUT_MAX_CHARS);
        const body =
          spilled !== null
            ? spilled.text
            : truncated.truncated
              ? `${truncated.text}\n[输出已截断，共 ${redacted.length} 字符]`
              : truncated.text;
        const content =
          body.length === 0 && images.length > 0 ? '（已返回图片，见附加图片）' : body;
        const wrapped = nested ? content : `<untrusted>\n${content}\n</untrusted>`;
        // pi 1.x：非零退出（含被沙箱拦截）返回 isError:true 的结果，不再 throw。
        if (result.isError === true) {
          return {
            ok: false,
            content: wrapped,
            ...(images.length > 0 ? { images } : {}),
            errorCode: 'COMMAND_FAILED',
          };
        }
        return {
          ok: true,
          content: wrapped,
          ...(images.length > 0 ? { images } : {}),
        };
      } catch (error) {
        if (error instanceof AppError) {
          return {
            ok: false,
            content: `${error.code}: ${secrets.redact(error.message)}`,
            errorCode: error.code,
          };
        }
        const message = error instanceof Error ? error.message : String(error);
        const code = message.startsWith('PATH_OUT_OF_SCOPE') ? 'PATH_OUT_OF_SCOPE' : 'TOOL_FAILED';
        return { ok: false, content: secrets.redact(message), errorCode: code };
      }
    },
  };
}

function shortCommand(command: string): string {
  const firstLine = command.split('\n', 1)[0] ?? command;
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}…` : firstLine;
}

function spillOption(spill: ToolOutputSpill | undefined): WrapOptions | undefined {
  return spill !== undefined ? { spill } : undefined;
}

/** srt violation lines: `cat(x) deny(1) file-read-data /path`. */
const VIOLATION_PATH_PATTERN = /\bfile-(read|write)(?:-data|-metadata|-create)?\s+(.+)$/;

/**
 * D140-3: srt network violation lines — `deny network-outbound host:port …` /
 * `deny http-request …`. A hit means the taint cut (mode none / a host-scoped
 * allowlist) blocked the command's outbound traffic, not a file rule.
 */
const NETWORK_VIOLATION_PATTERN = /\bdeny (?:network-outbound|http-request)\b/;

export interface SandboxViolationAccess {
  path: string;
  mode: 'read' | 'write';
}

/**
 * Unique blocked paths with the access the sandbox denied; a write violation
 * for the same path wins over a read one. At most 5 (one card each).
 */
export function extractViolationAccesses(
  violations: Array<{ line: string }>,
): SandboxViolationAccess[] {
  const found = new Map<string, 'read' | 'write'>();
  for (const violation of violations) {
    const match = VIOLATION_PATH_PATTERN.exec(violation.line);
    const target = match?.[2]?.trim();
    if (target === undefined || target.length === 0) continue;
    const mode = match?.[1] === 'write' ? 'write' : 'read';
    if (found.get(target) === 'write') continue;
    found.set(target, mode);
    if (found.size >= 5) break;
  }
  return [...found].map(([path, mode]) => ({ path, mode }));
}

/** Unique paths the sandbox blocked, for the request_access hint. */
export function extractViolationPaths(violations: Array<{ line: string }>): string[] {
  return extractViolationAccesses(violations).map((violation) => violation.path);
}

/**
 * D123 ④: which hint a sandbox-blocked write path deserves. Only `grantable`
 * (a plain access denial) can be lifted by request_access; the step-0 refusals
 * of `gateway.checkPath` need ask_user / waiting instead.
 */
type BlockedWriteClass =
  'domain' | 'claim' | 'readOnly' | 'sshFence' | 'botHomeInvalid' | 'botHomeReadOnly' | 'grantable';

function classifyBlockedWrite(
  verdict: Awaited<ReturnType<ToolGateway['checkPath']>> | null,
): BlockedWriteClass {
  if (verdict === null || verdict.kind !== 'forbidden') return 'grantable';
  if (verdict.sshFence === true) return 'sshFence';
  // D154: home verdicts must not be reported as grantable / generic read-only.
  if (verdict.botHomeInvalid === true) return 'botHomeInvalid';
  if (verdict.botHomeReadOnly === true) return 'botHomeReadOnly';
  if (verdict.outOfDomain === true) return 'domain';
  if (verdict.claimed === true) return 'claim';
  if (verdict.readOnlyRun === true) return 'readOnly';
  return 'grantable';
}

/** read / write / edit / ls / find / grep / bash wired through the gateway. */
export function buildCodingTools(
  identity: ToolContext['identity'],
  deps: CodingToolDeps,
  options?: {
    /**
     * Subagent 减配（D66）：只读研究集——不含 write / edit，避免子 run 与主
     * run 的 workdir 写租约竞争；写需求走主 loop 自己完成。
     */
    excludeWriteTools?: boolean;
    /**
     * 任务派发摩擦③：对话轮的 bash 只放行只读命令（内置只读白名单，见
     * isReadOnlyCommand）。非只读命令直接拒绝并提示拉任务，不再一刀切
     * 让所有命令都排队。默认 false（任务/响应轮保持完整 bash）。
     */
    readOnlyBash?: boolean;
  },
): ToolDefinition[] {
  const { gateway, workspacePath, network, secrets, fsState } = deps;
  const readOnlyBash = options?.readOnlyBash === true;
  // D154: relative paths (and the bash tool's cwd) follow the task's cwd when
  // it has one; turns fall back to the bound workdir, then the workspace.
  const baseDir = deps.taskCwdPath ?? deps.workdirPath ?? workspacePath;
  const runId = identity.runId;

  const readOps = {
    access: async (p: string) => {
      assertReadable(await checked(identity, gateway, p, 'read', 'read'));
    },
    readFile: async (p: string) => {
      const resolved = await checked(identity, gateway, p, 'read', 'read');
      const content = readFileSync(resolved);
      fsState.record(runId, resolved, content);
      return content;
    },
    detectImageMimeType: async (p: string) => {
      const resolved = await checked(identity, gateway, p, 'read', 'read');
      return imageMimeOf(resolved);
    },
  };

  const writeOps = {
    writeFile: async (p: string, content: string) => {
      const resolved = await checked(identity, gateway, p, 'write', 'write');
      assertFresh(identity.runId, fsState, resolved);
      const existed = existsSync(resolved);
      writeFileSync(resolved, content, 'utf-8');
      fsState.recordWrite(runId, resolved, content);
      let size: number | undefined;
      try {
        size = statSync(resolved).size;
      } catch {
        size = undefined;
      }
      fsState.recordChange(runId, {
        path: resolved,
        change: existed ? 'modified' : 'created',
        ...(size !== undefined ? { size } : {}),
      });
      await gateway.audit(identity, 'fs_write', { path: resolved, tool: 'write' });
      // D140-1: first writer wins — the successful write auto-claims the path.
      await gateway.noteFileWritten(identity, resolved);
    },
    mkdir: async (dir: string) => {
      const resolved = await checked(identity, gateway, dir, 'write', 'write');
      mkdirSync(resolved, { recursive: true });
      await gateway.audit(identity, 'fs_write', { path: resolved, tool: 'write', op: 'mkdir' });
      // D140-1: claiming the created directory keeps peers out of its subtree.
      await gateway.noteFileWritten(identity, resolved);
    },
  };

  const editOps = {
    readFile: readOps.readFile,
    writeFile: writeOps.writeFile,
    access: async (p: string) => {
      const resolved = await checked(identity, gateway, p, 'write', 'edit');
      assertReadable(resolved);
      assertFresh(runId, fsState, resolved);
    },
  };

  const read = createReadToolDefinition(baseDir, { operations: readOps });
  const write = createWriteToolDefinition(baseDir, { operations: writeOps });
  const edit = createEditToolDefinition(baseDir, { operations: editOps });

  const ls = createLsToolDefinition(baseDir, {
    operations: {
      exists: async (p: string) => existsChecked(identity, gateway, p, 'ls'),
      stat: async (p: string) => {
        const resolved = await checked(identity, gateway, p, 'read', 'ls');
        const stats = statSync(resolved);
        return { isDirectory: () => stats.isDirectory() };
      },
      readdir: async (p: string) => {
        const resolved = await checked(identity, gateway, p, 'read', 'ls');
        return readdirSync(resolved);
      },
    },
  });

  const find = createFindToolDefinition(baseDir, {
    operations: {
      exists: async (p: string) => {
        await assertNoSshFenceTree(identity, gateway, p);
        return existsChecked(identity, gateway, p, 'find');
      },
      glob: async (pattern: string, cwd: string, options: { ignore: string[]; limit: number }) => {
        // D152: a root above ~/.ssh (`~`, `/`) would walk the keys even though
        // checkPath(cwd) allowed the root. An explicit `.ssh` glob is rejected
        // by the tool's `before` gate (fence-active bots only).
        await assertNoSshFenceTree(identity, gateway, cwd);
        const resolved = await checked(identity, gateway, cwd, 'read', 'find');
        const entries = globSync(pattern, {
          cwd: resolved,
          exclude: (entry: string) =>
            options.ignore.some((ignored) =>
              entry.includes(ignored.replaceAll('**/', '').replaceAll('/**', '')),
            ),
        });
        return entries.slice(0, options.limit).map((entry) => path.join(resolved, entry));
      },
    },
  });

  const grep = createGrepToolDefinition(baseDir, {
    operations: {
      // pi 1.5 起上下文行由 ripgrep 直读，readFile 回调已废弃不再触发；
      // 搜索根的网关读检查保留在 isDirectory，匹配文件都在已检查的根内。
      isDirectory: async (p: string) => {
        // D152: ripgrep walks the whole root — reject an ancestor of ~/.ssh
        // before it runs (grep `~` / `grep /`).
        await assertNoSshFenceTree(identity, gateway, p);
        const resolved = await checked(identity, gateway, p, 'read', 'grep');
        return statSync(resolved).isDirectory();
      },
    },
  });

  const bash = createBashToolDefinition(baseDir, {
    exposeSessionEnvironment: false,
    operations: {
      exec: async (
        command: string,
        cwd: string,
        options: { onData: (data: Buffer) => void; signal?: AbortSignal; timeout?: number },
      ) => {
        void cwd; // commands always run in the workspace
        // 任务派发摩擦③：对话轮的 bash 只放行只读命令。写入 / 状态变更 /
        // 联网 / 执行语义的命令直接拒绝，并引导拉任务（不在这里排队）。
        if (readOnlyBash && !(await isReadOnlyCommand(command))) {
          options.onData(
            Buffer.from(
              `[对话轮只执行只读命令] \`${shortCommand(command)}\` 不是只读命令（会修改文件/状态或需要联网/执行代码）。` +
                '需要执行它请用 delegate_task 拉起任务；只读查询（git status/log/diff/branch 列出、ls/cat/grep/rg 等）可直接在对话轮执行。',
              'utf8',
            ),
          );
          return { exitCode: 1 };
        }
        const timeoutMs = Math.min(
          options.timeout !== undefined && options.timeout > 0
            ? options.timeout * 1000
            : BASH_TIMEOUT_DEFAULT_MS,
          BASH_TIMEOUT_DEFAULT_MS,
        );
        const result = await gateway.exec(identity, {
          command,
          timeoutMs,
          signal: options.signal,
          network,
          onOutput: (chunk) => options.onData(Buffer.from(chunk, 'utf8')),
        });
        if (result.timedOut) {
          options.onData(
            Buffer.from(
              `\n[命令超时（${Math.round(timeoutMs / 1000)} 秒），已终止进程树]\n`,
              'utf8',
            ),
          );
        }
        if (result.violations.length > 0) {
          const samples = result.violations.slice(0, 5).map((v) => v.line);
          const notes = [
            `\n[被沙箱拦截 ${result.violations.length} 次，示例]\n${samples.join('\n')}`,
          ];
          const blocked = extractViolationAccesses(result.violations);
          if (result.violations.some((v) => NETWORK_VIOLATION_PATTERN.test(v.line))) {
            notes.push(
              '[提示] 外部网络被污点保护切断。需要联网请调用 request_network（仅这一次 / 本任务内 / 本对话内），批准后重试。',
            );
          }
          if (blocked.length > 0) {
            // D123 ④: the step-0 write refusals of `gateway.checkPath` (write
            // domain, another task's claim, a read-only run) are fail-closed and
            // request_access cannot lift any of them, so each gets the hint that
            // actually works; only grantable paths keep the approval hint.
            const buckets: Record<BlockedWriteClass, string[]> = {
              domain: [],
              claim: [],
              readOnly: [],
              sshFence: [],
              botHomeInvalid: [],
              botHomeReadOnly: [],
              grantable: [],
            };
            for (const item of blocked) {
              // D152: check the actual mode too — a sandbox-blocked `~/.ssh`
              // read classifies as the fence (its hint must say ssh_exec, not
              // request_access); other refusals keep their historical buckets.
              const verdict = await gateway.checkPath(identity, item.path, item.mode);
              buckets[classifyBlockedWrite(verdict)].push(item.path);
            }
            const {
              domain,
              claim,
              readOnly,
              sshFence,
              botHomeInvalid,
              botHomeReadOnly,
              grantable,
            } = buckets;
            if (grantable.length > 0) {
              notes.push(
                `[提示] 以下路径在可访问范围之外：${grantable.join('、')}。` +
                  '可调用 request_access 工具申请对这些路径的访问授权，批准后重新执行命令。',
              );
            }
            if (domain.length > 0) {
              notes.push(
                `[提示] 以下路径在本任务写域之外：${domain.join('、')}。` +
                  'request_access 不能解除写域限制：请用 ask_user 说明缘由，由对话轮改派任务或换写域后重派。',
              );
            }
            if (claim.length > 0) {
              notes.push(
                `[提示] 以下路径已被其他任务认领：${claim.join('、')}。` +
                  'request_access 不能解除认领：等持有任务结束，或改用其他路径' +
                  '（需要改域请用 ask_user 说明缘由，由对话轮改派）。',
              );
            }
            if (readOnly.length > 0) {
              notes.push(
                `[提示] 本次是只读任务，以下路径不能写入：${readOnly.join('、')}。` +
                  'request_access 不能让只读任务写入：需要写入请用 ask_user 说明缘由，由对话轮派一个写任务。',
              );
            }
            if (sshFence.length > 0) {
              notes.push(
                `[提示] 以下路径属于 SSH 密钥目录（~/.ssh），SSH 运维生效时不能访问：${sshFence.join('、')}。` +
                  'request_access 不能解除 SSH 围栏；连接主机请使用 ssh_exec 工具。',
              );
            }
            if (botHomeInvalid.length > 0) {
              notes.push(
                `[提示] 以下路径属于 Bot 文件夹，但路径校验失败（可能被替换为符号链接）：${botHomeInvalid.join('、')}。` +
                  '不要重试；请把路径问题告知用户。',
              );
            }
            if (botHomeReadOnly.length > 0) {
              notes.push(
                `[提示] 以下路径在 Bot 文件夹内，只有 cwd:'home' 的写任务可以修改：${botHomeReadOnly.join('、')}。` +
                  "request_access 不能解除：要写请另派一个 cwd:'home' 的任务。",
              );
            }
            // A task/subagent may ask the user right here: a sandbox denial is
            // otherwise just a hint the model can silently ignore. A turn only
            // gets the hint (a turn never holds its mailbox for a card).
            //
            // Only a failed command is worth a card: runtimes probe their own
            // config on startup (macOS python3 reads ~/.CFUserTextEncoding), and
            // blocking a task on a denial the command did not need would hold
            // the mailbox for nothing. A successful command keeps the hint.
            //
            // D140 §3.5: every grantable path of this one command shares a
            // single access card (`ensurePathAccessBatch`) — one decision
            // grants them all with the same duration.
            if (identity.loopType !== 'turn' && result.exitCode !== 0) {
              // checkPath 是异步的：先逐个判定 needs_grant，再组装这一批卡。
              const grantableItems: Array<{
                path: string;
                mode: 'read' | 'write';
                reason: string;
              }> = [];
              for (const violation of blocked) {
                const verdict = await gateway.checkPath(identity, violation.path, violation.mode);
                if (verdict.kind !== 'needs_grant') continue;
                grantableItems.push({
                  path: violation.path,
                  mode: violation.mode,
                  reason: '执行 bash 需要访问该路径',
                });
              }
              const granted: string[] = [];
              const refused: string[] = [];
              let approvedDuration: 'once' | 'task' | 'conversation' | undefined;
              if (grantableItems.length > 0) {
                const outcome = await gateway.ensurePathAccessBatch(identity, grantableItems, {
                  ...(options.signal !== undefined ? { signal: options.signal } : {}),
                  // The command already ended: leave the grant for the retry.
                  preauthorize: true,
                });
                granted.push(...outcome.resolved);
                // Denied entries keep the request order (one decision covers
                // every requested path), so each maps back to its mode.
                outcome.denied.forEach((denial, index) => {
                  const what = grantableItems[index]?.mode === 'write' ? '读写' : '读取';
                  refused.push(
                    `${denial.path}（${denial.expired ? '授权超时' : `用户拒绝${what}`}）`,
                  );
                });
                approvedDuration = outcome.duration;
              }
              if (granted.length > 0) {
                const hold =
                  approvedDuration === 'task'
                    ? '本任务内有效'
                    : approvedDuration === 'conversation'
                      ? '本对话内一直有效'
                      : '授权仅对下一次工具调用有效';
                notes.push(`[授权] 用户已允许${granted.join('、')}；${hold}，请重新执行命令。`);
              }
              if (refused.length > 0) {
                notes.push(
                  `[未授权] ${refused.join('；')}。不要重复尝试，改用其他做法或询问用户。`,
                );
              }
            }
          }
          options.onData(Buffer.from(`${notes.join('\n')}\n`, 'utf8'));
        }
        if (options.signal?.aborted) throw new Error('aborted');
        return { exitCode: result.exitCode ?? 1 };
      },
    },
  });

  const codingTools = [
    wrapPiTool(read, baseDir, secrets, spillOption(deps.toolOutputSpill)),
    wrapPiTool(write, baseDir, secrets, {
      before: async (params, ctx) => {
        const target = (params as { path?: string }).path;
        await assertMayWrite(identity, gateway, target);
        if (target !== undefined) ctx.progress(`正在写入 ${shortCommand(target)}`);
      },
      ...(deps.toolOutputSpill !== undefined ? { spill: deps.toolOutputSpill } : {}),
    }),
    wrapPiTool(edit, baseDir, secrets, {
      before: async (params, ctx) => {
        const target = (params as { path?: string }).path;
        await assertMayWrite(identity, gateway, target);
        if (target !== undefined) ctx.progress(`正在编辑 ${shortCommand(target)}`);
      },
      ...(deps.toolOutputSpill !== undefined ? { spill: deps.toolOutputSpill } : {}),
    }),
    wrapPiTool(ls, baseDir, secrets, spillOption(deps.toolOutputSpill)),
    wrapPiTool(find, baseDir, secrets, {
      before: async (params) => {
        await assertNoSshFenceSearchParams(identity, gateway, 'find', params);
      },
      ...(deps.toolOutputSpill !== undefined ? { spill: deps.toolOutputSpill } : {}),
    }),
    wrapPiTool(grep, baseDir, secrets, {
      before: async (params) => {
        await assertNoSshFenceSearchParams(identity, gateway, 'grep', params);
      },
      ...(deps.toolOutputSpill !== undefined ? { spill: deps.toolOutputSpill } : {}),
    }),
    wrapPiTool(bash, baseDir, secrets, {
      before: (params, ctx) => {
        const command = (params as { command?: string }).command;
        if (command !== undefined) ctx.progress(`正在执行命令 ${shortCommand(command)}`);
      },
      ...(deps.toolOutputSpill !== undefined ? { spill: deps.toolOutputSpill } : {}),
    }),
  ];
  if (options?.excludeWriteTools === true) {
    return codingTools.filter((tool) => tool.name !== 'write' && tool.name !== 'edit');
  }
  return codingTools;
}
