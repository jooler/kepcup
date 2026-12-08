/**
 * `ssh_config` 只读解析（D152 Phase 5C，docs/design/65-ssh-ops.md §15 P1）。
 *
 * 输入是**用户显式选择的文件内容**，输出只用于预填「添加主机」表单：
 * `alias` / `host` / `port` / `username` 与 `IdentityFile` 的提示字符串。
 *
 * 安全边界（安全不变量在调用方与这里共同保证）：
 * - **不读取、不导入任何密钥**：`IdentityFile` 只保留原始字符串（`~` 不展开、文件
 *   不打开），用户仍需自己粘贴私钥并测试连接；
 * - **不导入会改变信任 / 路由语义的指令**：含 `ProxyCommand` / `ProxyJump` /
 *   `StrictHostKeyChecking` / `UserKnownHostsFile` / `Include` / `LocalCommand` /
 *   `PermitLocalCommand` / `RemoteCommand` 的 `Host` 块整块跳过并记录（不允许把
 *   「关闭 host key 校验」之类配置静默带进库存）；
 * - 通配 / 取反 / 多别名 `Host` 块与 `Match` 块无法确定唯一目标，整块跳过；
 * - 纯函数、无 I/O、无状态；输出上限 `SSH_CONFIG_MAX_CANDIDATES`。
 *
 * 语义细节对齐 OpenSSH（保守子集）：
 * - 关键字大小写不敏感；值大小写保留；
 * - `keyword argument` / `keyword=argument` 都接受；
 * - 同一块内同名关键字第一次生效（OpenSSH 的 first-obtained-value）；
 * - 空行与 `#` 开头的注释行忽略；行内 `#` **不**当注释（OpenSSH 也不支持行尾注释）；
 * - 没有 `HostName` 的块不回退成 alias（用户必须能看到真实目标地址）。
 */

import {
  containsUnsafeText,
  SSH_CONFIG_MAX_CANDIDATES,
  type SshConfigCandidate,
  type SshHostParseConfigOutput,
} from '@kepcup/shared';

/** 整块不导入的指令（出现任意一个即跳过该 Host 块）。 */
const UNSUPPORTED_DIRECTIVES = new Set([
  'proxycommand',
  'proxyjump',
  'stricthostkeychecking',
  'userknownhostsfile',
  'include',
  'localcommand',
  'permitlocalcommand',
  'remotecommand',
]);

const ALIAS_MAX_CHARS = 100;
const HOST_MAX_CHARS = 255;
const USERNAME_MAX_CHARS = 64;
const IDENTITY_HINT_MAX_CHARS = 1024;

export interface ParseSshConfigResult extends SshHostParseConfigOutput {
  /**
   * 被整块跳过的 `Host` 别名（含禁用指令，或没有可用的 host / username）。
   * 只用于测试 / 审计计数，不进 RPC 输出、不含任何配置值。
   */
  ignoredHosts: string[];
}

interface PendingBlock {
  alias: string;
  /** Set once a directive that must never be imported appears in the block. */
  ignored: boolean;
  host: string | null;
  port: string | null;
  username: string | null;
  identityFileHint: string | null;
}

/** Strips one matching pair of surrounding quotes (OpenSSH accepts quoted values). */
function unquote(value: string): string {
  if (value.length >= 2) {
    const first = value[0];
    if ((first === '"' || first === "'") && value[value.length - 1] === first) {
      return value.slice(1, -1);
    }
  }
  return value;
}

/**
 * No whitespace and no control / format characters (host / username / alias shape
 * guards). `containsUnsafeText` covers C0/C1 controls and `\p{Cf}` (bidi overrides /
 * zero-width / BOM …), so a config cannot smuggle invisible or direction-changing
 * characters into a label or a connection field.
 */
function isPlainToken(value: string): boolean {
  return value.length > 0 && !/\s/u.test(value) && !containsUnsafeText(value);
}

function parsePort(raw: string | null): number {
  if (raw === null) return 22;
  const value = unquote(raw.trim());
  // OpenSSH accepts decimal digits only; anything else falls back to 22 instead of
  // guessing (Number('0x16') / Number('1e3') would silently pick a wrong port).
  if (!/^\d+$/.test(value)) return 22;
  const port = Number(value);
  return port >= 1 && port <= 65_535 ? port : 22;
}

/**
 * Parses the text of an `ssh_config` excerpt. Pure: the caller owns file reading and
 * the 256 KiB input limit (`SSH_CONFIG_MAX_BYTES`).
 */
export function parseSshConfig(text: string): ParseSshConfigResult {
  const candidates: SshConfigCandidate[] = [];
  const ignoredHosts: string[] = [];
  const blocks: PendingBlock[] = [];
  const byAlias = new Map<string, PendingBlock>();
  let current: PendingBlock | null = null;

  const finalize = (block: PendingBlock): void => {
    if (block.ignored) {
      ignoredHosts.push(block.alias);
      return;
    }
    if (candidates.length >= SSH_CONFIG_MAX_CANDIDATES) return;
    const host = block.host === null ? '' : unquote(block.host.trim());
    if (
      host.length === 0 ||
      host.length > HOST_MAX_CHARS ||
      !isPlainToken(host) ||
      block.username === null
    ) {
      ignoredHosts.push(block.alias);
      return;
    }
    const username = unquote(block.username.trim());
    if (
      username.length === 0 ||
      username.length > USERNAME_MAX_CHARS ||
      !isPlainToken(username) ||
      username.includes('@')
    ) {
      ignoredHosts.push(block.alias);
      return;
    }
    const rawHint =
      block.identityFileHint === null ? null : unquote(block.identityFileHint.trim());
    // Hint only: never expanded, never read. Drop control / bidi formatting
    // characters outright instead of displaying a spoofed path.
    const hint =
      rawHint === null || rawHint.length === 0 || containsUnsafeText(rawHint)
        ? null
        : rawHint.slice(0, IDENTITY_HINT_MAX_CHARS);
    candidates.push({
      alias: block.alias,
      label: block.alias,
      host,
      port: parsePort(block.port),
      username,
      ...(hint !== null && hint.length > 0 ? { identityFileHint: hint } : {}),
    });
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    // `keyword value` / `keyword=value` / bare `keyword`; the value keeps everything
    // after the separator (line-end `#` stays part of the value, as in OpenSSH).
    const match = /^([^\s=]+)(?:\s*=\s*|\s+|$)(.*)$/.exec(line);
    if (match === null) continue;
    const keyword = match[1]!.toLowerCase();
    const rest = (match[2] ?? '').trim();

    if (keyword === 'host') {
      current = null;
      const args = rest.length === 0 ? [] : rest.split(/\s+/);
      // Wildcards / negation / multiple aliases: the block has no single concrete
      // target, so nothing in it can be imported safely.
      if (
        args.length !== 1 ||
        args[0] === undefined ||
        /[*?!]/.test(args[0]) ||
        args[0].startsWith('-')
      ) {
        continue;
      }
      const alias = unquote(args[0]);
      if (alias.length === 0 || alias.length > ALIAS_MAX_CHARS || !isPlainToken(alias)) {
        continue;
      }
      // Repeating a concrete alias merges into the same block (OpenSSH keeps the
      // first value of each keyword), so a dangerous directive in *any* block for
      // that alias keeps the whole alias out of the import.
      const known = byAlias.get(alias);
      if (known !== undefined) {
        current = known;
      } else {
        current = {
          alias,
          ignored: false,
          host: null,
          port: null,
          username: null,
          identityFileHint: null,
        };
        byAlias.set(alias, current);
        blocks.push(current);
      }
      continue;
    }

    // `Match` starts a conditional block: ignored until the next Host.
    if (keyword === 'match') {
      current = null;
      continue;
    }

    // Before the first Host (or after a skipped block): global-only content.
    if (current === null) continue;

    if (UNSUPPORTED_DIRECTIVES.has(keyword)) {
      current.ignored = true;
      continue;
    }
    if (keyword === 'hostname') {
      if (current.host === null) current.host = rest;
      continue;
    }
    if (keyword === 'port') {
      if (current.port === null) current.port = rest;
      continue;
    }
    if (keyword === 'user') {
      if (current.username === null) current.username = rest;
      continue;
    }
    if (keyword === 'identityfile') {
      // Hint only: never expanded, never read.
      if (current.identityFileHint === null) current.identityFileHint = rest;
      continue;
    }
    // Every other directive (HostKeyAlgorithms, ServerAliveInterval, …) is irrelevant
    // to the inventory row and simply not imported.
  }
  for (const block of blocks) finalize(block);

  return { candidates, ignoredHosts };
}
