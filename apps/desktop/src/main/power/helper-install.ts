import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import {
  POWER_HELPER_CODE_IDENTIFIER,
  POWER_HELPER_INSTALL_PATH,
  POWER_HELPER_LABEL,
  POWER_HELPER_PLIST_PATH,
  POWER_HELPER_SOCKET_PATH,
} from './protocol.js';

/**
 * 电源 helper 的安装 / 卸载与签名校验（docs/design/70-macos-power-helper.md）。
 *
 * 所有特权动作只发生在设置页用户点击「安装 / 卸载」时：经 osascript
 * `with administrator privileges` 弹一次系统管理员授权并在 root 下执行由本模块
 * 生成的固定脚本（路径常量 + 数字 uid，全部单引号转义，不拼接用户输入）。
 * 运行期（Bot 调 power 工具）只连 Unix socket，绝不经过这里，也不弹任何授权框。
 */

export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function assertUid(uid: number): number {
  if (!Number.isInteger(uid) || uid < 0 || uid > 0xffffffff) {
    throw new Error(`无效的 allowedUid：${String(uid)}`);
  }
  return uid;
}

function assertPath(pathValue: string): string {
  if (!pathValue.startsWith('/') || /[\0\r\n]/.test(pathValue)) {
    throw new Error(`无效的路径：${JSON.stringify(pathValue)}`);
  }
  return pathValue;
}

function assertSha256(value: string): string {
  if (!/^[0-9a-f]{64}$/.test(value)) {
    throw new Error('无效的 helper sha256（需要 64 位小写十六进制）');
  }
  return value;
}

function xmlEscape(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

export interface HelperInstallPaths {
  installPath: string;
  plistPath: string;
  socketPath: string;
  label: string;
}

export function defaultHelperPaths(
  overrides: Partial<HelperInstallPaths> = {},
): HelperInstallPaths {
  return {
    installPath: overrides.installPath ?? POWER_HELPER_INSTALL_PATH,
    plistPath: overrides.plistPath ?? POWER_HELPER_PLIST_PATH,
    socketPath: overrides.socketPath ?? POWER_HELPER_SOCKET_PATH,
    label: overrides.label ?? POWER_HELPER_LABEL,
  };
}

/** 生成 LaunchDaemon plist（root LaunchDaemon；RunAtLoad + KeepAlive）。 */
export function buildInstallerPlist(options: {
  allowedUid: number;
  paths?: Partial<HelperInstallPaths>;
}): string {
  const uid = assertUid(options.allowedUid);
  const paths = defaultHelperPaths(options.paths);
  const installPath = assertPath(paths.installPath);
  const socketPath = assertPath(paths.socketPath);
  if (!/^[A-Za-z0-9._-]+$/.test(paths.label) || paths.label.length > 128) {
    throw new Error(`无效的 LaunchDaemon label：${JSON.stringify(paths.label)}`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${xmlEscape(paths.label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(installPath)}</string>
    <string>--allowed-uid</string>
    <string>${uid}</string>
    <string>--socket</string>
    <string>${xmlEscape(socketPath)}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
</dict>
</plist>
`;
}

/** 生成以 root 执行的安装脚本（固定绝对路径命令 + 单引号转义参数）。 */
export function buildInstallScript(options: {
  sourcePath: string;
  allowedUid: number;
  /** 应用在签名校验后计算的 helper 文件 sha256；root 脚本复制后再核对，防授权等待期间被替换。 */
  expectedSha256: string;
  paths?: Partial<HelperInstallPaths>;
}): string {
  const uid = assertUid(options.allowedUid);
  const sourcePath = assertPath(options.sourcePath);
  const expectedSha256 = assertSha256(options.expectedSha256);
  const paths = defaultHelperPaths(options.paths);
  const installPath = assertPath(paths.installPath);
  const plistPath = assertPath(paths.plistPath);
  const socketPath = assertPath(paths.socketPath);
  const plist = buildInstallerPlist({ allowedUid: uid, paths });
  if (plist.includes('\nKEPCUP_POWER_HELPER_PLIST\n')) {
    throw new Error('plist 内容包含保留分隔符');
  }
  const label = shellQuote(paths.label);
  return `#!/bin/sh
set -eu
LABEL=${label}
/bin/launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
/bin/rm -f ${shellQuote(socketPath)}
/bin/mkdir -p '/Library/PrivilegedHelperTools'
/bin/cp -f ${shellQuote(sourcePath)} ${shellQuote(installPath)}
/usr/sbin/chown root:wheel ${shellQuote(installPath)}
/bin/chmod 0755 ${shellQuote(installPath)}
EXPECTED_SHA256=${shellQuote(expectedSha256)}
ACTUAL_SHA256=$(/usr/bin/shasum -a 256 ${shellQuote(installPath)} | /usr/bin/awk '{print $1}')
if [ "$ACTUAL_SHA256" != "$EXPECTED_SHA256" ]; then
  /bin/rm -f ${shellQuote(installPath)}
  echo 'kepcup-power-helper: sha256 mismatch' >&2
  exit 1
fi
/bin/rm -f ${shellQuote(plistPath)}
/bin/cat > ${shellQuote(plistPath)} <<'KEPCUP_POWER_HELPER_PLIST'
${plist}KEPCUP_POWER_HELPER_PLIST
/usr/sbin/chown root:wheel ${shellQuote(plistPath)}
/bin/chmod 0644 ${shellQuote(plistPath)}
/bin/launchctl bootstrap system ${shellQuote(plistPath)}
/bin/launchctl enable "system/$LABEL"
/bin/launchctl kickstart -k "system/$LABEL" >/dev/null 2>&1 || true
`;
}

/** 生成以 root 执行的卸载脚本。 */
export function buildUninstallScript(
  options: { paths?: Partial<HelperInstallPaths> } = {},
): string {
  const paths = defaultHelperPaths(options.paths);
  const installPath = assertPath(paths.installPath);
  const plistPath = assertPath(paths.plistPath);
  const socketPath = assertPath(paths.socketPath);
  const label = shellQuote(paths.label);
  return `#!/bin/sh
set -eu
LABEL=${label}
/bin/launchctl bootout "system/$LABEL" >/dev/null 2>&1 || true
/bin/rm -f ${shellQuote(plistPath)} ${shellQuote(installPath)} ${shellQuote(socketPath)}
`;
}

export interface SyncCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type SyncCommandRunner = (
  command: string,
  args: string[],
) => Pick<SpawnSyncReturns<string>, 'status' | 'stdout' | 'stderr' | 'error'>;

export type SignatureCheckResult = { ok: true; enforced: boolean } | { ok: false; reason: string };

function outputOf(result: SyncCommandResult): string {
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

function parseField(output: string, field: string): string | null {
  const match = new RegExp(`^${field}=(.+)$`, 'm').exec(output);
  const value = match?.[1]?.trim() ?? '';
  return value.length > 0 && value !== 'not set' ? value : null;
}

/**
 * 安装前校验 helper 的代码签名（同应用 Team ID / Developer ID）：
 * - 打包（正式签名）构建必须通过：应用有 TeamIdentifier；helper
 *   `codesign --verify --strict` 通过、Identifier 固定、TeamIdentifier 与应用一致。
 * - 未打包的开发构建（electron-vite dev）不做强制校验（本地产物未签名），
 *   但仍返回 enforced:false 以便文档 / 测试区分。
 */
export function checkHelperSignature(
  helperPath: string,
  options: {
    isPackaged: boolean;
    appExecutablePath: string;
    run?: SyncCommandRunner;
  },
): SignatureCheckResult {
  if (!options.isPackaged) return { ok: true, enforced: false };
  const run: SyncCommandRunner =
    options.run ??
    ((command, args) => spawnSync(command, args, { encoding: 'utf8', shell: false }));
  const appResult = run('/usr/bin/codesign', ['-dv', '--verbose=4', options.appExecutablePath]);
  const appOutput = outputOf(appResult);
  const appTeam = appResult.status === 0 ? parseField(appOutput, 'TeamIdentifier') : null;
  if (appTeam === null) {
    return {
      ok: false,
      reason: '应用签名缺少 TeamIdentifier，无法校验电源 helper 签名（请使用正式签名的构建）。',
    };
  }
  const verify = run('/usr/bin/codesign', ['--verify', '--strict', helperPath]);
  if (verify.status !== 0) {
    const detail = (verify.stderr || verify.stdout || verify.error?.message || '').trim();
    return {
      ok: false,
      reason: `电源 helper 代码签名校验失败${detail.length > 0 ? `：${detail.slice(0, 200)}` : ''}`,
    };
  }
  const helperResult = run('/usr/bin/codesign', ['-dv', '--verbose=4', helperPath]);
  if (helperResult.status !== 0) {
    return { ok: false, reason: '无法读取电源 helper 的签名信息。' };
  }
  const helperOutput = outputOf(helperResult);
  const helperItem = parseField(helperOutput, 'Identifier');
  const helperTeam = parseField(helperOutput, 'TeamIdentifier');
  if (helperItem !== POWER_HELPER_CODE_IDENTIFIER) {
    return {
      ok: false,
      reason: `电源 helper 的签名标识不符（${helperItem ?? '缺失'} ≠ ${POWER_HELPER_CODE_IDENTIFIER}）。`,
    };
  }
  if (helperTeam === null || helperTeam !== appTeam) {
    return {
      ok: false,
      reason: `电源 helper 的 TeamIdentifier 与应用不一致（${helperTeam ?? '缺失'} ≠ ${appTeam}）。`,
    };
  }
  return { ok: true, enforced: true };
}

export type PrivilegedScriptFailure = 'cancelled' | 'failed';

export class PrivilegedScriptError extends Error {
  constructor(
    readonly kind: PrivilegedScriptFailure,
    message: string,
  ) {
    super(message);
    this.name = 'PrivilegedScriptError';
  }
}

/**
 * osascript 调用：脚本文本经 argv 传入（不落用户可写的临时脚本文件，避免 root
 * 在执行前被同用户进程替换脚本的 TOCTOU 提权面），AppleScript 只执行 argv 里的
 * 字符串，不把任何路径直接拼进 AppleScript 源码。
 */
export function buildOsascriptArgs(script: string): string[] {
  return [
    '-e',
    'on run argv',
    '-e',
    'do shell script (item 1 of argv) with administrator privileges',
    '-e',
    'end run',
    script,
  ];
}

export function isUserCancellation(detail: string): boolean {
  return /user cancel|\(\s*-128\s*\)/i.test(detail);
}

export interface AsyncCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

export type AsyncCommandRunner = (command: string, args: string[]) => Promise<AsyncCommandResult>;

export const defaultAsyncCommandRunner: AsyncCommandRunner = (command, args) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawn(command, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      resolve({ status: null, stdout, stderr, error });
    });
    child.on('close', (code) => {
      resolve({ status: code, stdout, stderr });
    });
  });

/**
 * 以管理员身份执行生成的固定脚本（仅设置页安装 / 卸载按钮触发）。
 * 脚本经 argv 直接传给 osascript，不落盘、不残留临时文件；失败或用户取消都以
 * PrivilegedScriptError 返回。
 */
export async function runPrivilegedScript(
  script: string,
  run: AsyncCommandRunner = defaultAsyncCommandRunner,
): Promise<void> {
  const result = await run('/usr/bin/osascript', buildOsascriptArgs(script));
  if (result.status !== 0) {
    const detail = (result.stderr || result.error?.message || '').trim();
    if (isUserCancellation(detail)) {
      throw new PrivilegedScriptError('cancelled', '已取消管理员授权。');
    }
    throw new PrivilegedScriptError(
      'failed',
      detail.length > 0 ? detail.slice(0, 400) : `osascript 退出码 ${String(result.status)}`,
    );
  }
}
