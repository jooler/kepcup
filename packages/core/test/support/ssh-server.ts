import net, { type AddressInfo, type Socket } from 'node:net';
import ssh2 from 'ssh2';
import type { Connection, ServerChannel } from 'ssh2';
import { describePresentedHostKey } from '../../src/ssh/known-hosts.js';

/**
 * 本地测试 SSH server（D152 Phase 2A）。用 ssh2 的 `Server` 起一个真实监听在
 * 127.0.0.1 临时端口的服务端，供 broker 集成测试建连 / 认证 / exec；不依赖系统
 * sshd，也不跑 WSL。
 *
 * 覆盖测试需要的命令（命令字符串原样来自 broker）：
 * - `echo <text>` / `echo`：stdout + exit 0；
 * - `stderr-exit-7`：stderr + exit 7；
 * - `emit-big`：300 KiB stdout（触发 `SSH_OUTPUT_MAX_BYTES`）；
 * - `sleep-<ms>`：延迟后 exit 0（超时 / 取消用例）；
 * - `serial-<ms>`：记录开始 / 结束时间（串行用例）；
 * - 其它：`ran:<command>` + exit 0。
 *
 * 认证计数用于断言「未 pin 时服务器没有收到任何认证尝试」：
 * `authMethods` 记录每个 USERAUTH_REQUEST（含 `none`），`credentialAttempts` 只计
 * 非 `none` 的凭据尝试。
 */

export interface TestSshServerOptions {
  /** 接受这个密码（password + keyboard-interactive）；null / 省略 = 关闭密码认证。 */
  password?: string | null;
  /** 接受任意 publickey（测试客户端 key 由调用方生成）。 */
  acceptPublicKey?: boolean;
  /** 只开 keyboard-interactive：password 认证被拒绝并提示 keyboard-interactive。 */
  keyboardInteractiveOnly?: boolean;
  /**
   * 延迟每个凭据认证决定的毫秒数（connect 中途被撤销的竞态测试用）：先让客户端发出
   * 凭据，服务端稍后才接受 / 拒绝，给调用方留出更新配置的窗口。
   */
  authDelayMs?: number;
  /** 指定监听端口（换 key 复用同一 host:port 的用例）；省略 = 临时端口。 */
  port?: number;
  /** 指定 host key PEM；省略 = 每次生成新的 RSA key。 */
  hostKeyPem?: string;
  /**
   * 接受 `direct-tcpip`（ProxyJump 测试）：把通道原样转发到 `destIP:destPort`
   * 的本地 TCP 端口。省略 / false = 不注册监听（ssh2 只在有监听时接受该请求）。
   */
  allowDirectTcpip?: boolean;
  /**
   * 启用内存 SFTP 子系统（D152 Phase 5B）。省略 = 不注册 `sftp` 监听（客户端
   * `client.sftp()` 会失败）。默认文件系统：`/pub/`、`/pub/sub/`、
   * `/pub/hello.txt`（`hello from sftp\n`）、`/pub/large.bin`（32 MiB + 1，内容按需
   * 补零，不实际分配）。`files` / `dirs` 在默认之上追加 / 覆盖。
   */
  sftp?: TestSshSftpOptions;
}

export interface TestSshSftpOptions {
  /** 初始文件（路径 → 内容）。 */
  files?: Record<string, string | Buffer>;
  /** 初始目录（自动补齐父目录；`/` 恒存在）。 */
  dirs?: string[];
  /** 声明大小但只按需补零的大文件（路径 → 字节数；不实际分配内存）。 */
  largeFiles?: Record<string, number>;
  /** 第一个 SFTP 子系统请求挂起（不接受 channel），用于打开超时用例。 */
  hangOpenOnce?: boolean;
  /** 第一个 SFTP 子系统请求被明确拒绝（SSH 连接保持可用），用于子系统拒绝用例。 */
  rejectSftpOnce?: boolean;
  /** 每个 SFTP channel 的第一次 STAT 挂起（不响应），用于元数据超时用例。 */
  hangStatOnce?: boolean;
  /** RENAME 一律失败，用于「覆盖上传失败保留原文件」用例。 */
  rejectRename?: boolean;
}

/** 一行内存文件：`data` 是已写入内容，`size` 是声明的文件大小（可大于 data）。 */
export interface TestSshSftpFile {
  data: Buffer;
  size: number;
}

export interface TestSshTcpipEntry {
  srcIP: string;
  srcPort: number;
  destIP: string;
  destPort: number;
}

export interface TestSshExecEntry {
  command: string;
  startedAt: number;
  endedAt: number | null;
}

export interface TestSshServer {
  readonly port: number;
  readonly hostKeyPem: string;
  readonly hostKeyFingerprint: string;
  /** TCP 连接数（每条 client 连接 +1）。 */
  readonly connections: number;
  /** 每个 USERAUTH_REQUEST 的方法名（包含 `none`）。 */
  readonly authMethods: string[];
  /** 非 `none` 的认证尝试数（真正的凭据 / publickey 尝试）。 */
  readonly credentialAttempts: number;
  /** 收到的 exec 命令（按到达顺序）。 */
  readonly execLog: TestSshExecEntry[];
  /** 接受的 `direct-tcpip` 请求（ProxyJump 链路断言）。 */
  readonly tcpipLog: TestSshTcpipEntry[];
  /** SFTP 内存文件系统（路径 → 内容 / 声明大小）；未启用时为空。 */
  readonly sftpFiles: Map<string, TestSshSftpFile>;
  /** SFTP 内存目录集合；未启用时为空。 */
  readonly sftpDirs: Set<string>;
  /** SFTP 操作日志（`OPEN /pub/x` / `READ /pub/x` …，断言撤销后没有传输）。 */
  readonly sftpOps: string[];
  close(): Promise<void>;
}

/** 生成一对 OpenSSH 格式的测试客户端 key（private_key 认证用例）。 */
export function generateTestClientKey(): { privateKey: string; publicKey: string } {
  // ssh2 1.17.0 会剥掉 ed25519 公钥开头的 0x00，约 1/256 产出无法解析的私钥。
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const pair = ssh2.utils.generateKeyPairSync('ed25519');
    const parsed = ssh2.utils.parseKey(pair.private);
    if (!(parsed instanceof Error) && !Array.isArray(parsed)) {
      return { privateKey: pair.private, publicKey: pair.public };
    }
  }
  throw new Error('ssh2 连续生成了无法解析的 ed25519 私钥');
}

/** 生成一把新的 RSA host key（OpenSSH PEM），并给出它的 SHA256 指纹。 */
function generateHostKey(): { pem: string; fingerprint: string } {
  const pair = ssh2.utils.generateKeyPairSync('rsa', { bits: 2048 });
  const parsed = ssh2.utils.parseKey(pair.private);
  if (parsed instanceof Error || Array.isArray(parsed)) {
    throw new Error('failed to generate a test host key');
  }
  return {
    pem: pair.private,
    fingerprint: describePresentedHostKey(parsed.getPublicSSH()).fingerprintSha256,
  };
}

export async function startTestSshServer(
  options: TestSshServerOptions = {},
): Promise<TestSshServer> {
  const password = options.password ?? null;
  let hostKeyPem = options.hostKeyPem;
  let hostKeyFingerprint: string;
  if (hostKeyPem === undefined) {
    const generated = generateHostKey();
    hostKeyPem = generated.pem;
    hostKeyFingerprint = generated.fingerprint;
  } else {
    const parsed = ssh2.utils.parseKey(hostKeyPem);
    if (parsed instanceof Error || Array.isArray(parsed)) {
      throw new Error('invalid test host key PEM');
    }
    hostKeyFingerprint = describePresentedHostKey(parsed.getPublicSSH()).fingerprintSha256;
  }

  const state = {
    connections: 0,
    authMethods: [] as string[],
    credentialAttempts: 0,
    execLog: [] as TestSshExecEntry[],
    tcpipLog: [] as TestSshTcpipEntry[],
  };
  // In-memory SFTP filesystem (only when the test opts in; exec-only servers pay
  // no memory / behaviour cost).
  const sftpFiles = new Map<string, TestSshSftpFile>();
  const sftpDirs = new Set<string>();
  const sftpOps: string[] = [];
  // One-shot hang state is per server (a new channel must behave normally after
  // the timed-out channel was dropped).
  const sftpHangState = { openHandled: false, statHung: false, sftpRejected: false };
  if (options.sftp !== undefined) {
    sftpDirs.add('/');
    sftpDirs.add('/pub');
    sftpDirs.add('/pub/sub');
    const hello = Buffer.from('hello from sftp\n');
    sftpFiles.set('/pub/hello.txt', { data: hello, size: hello.length });
    // Declared size only: READ synthesizes zero bytes, so a >32 MiB file costs nothing.
    sftpFiles.set('/pub/large.bin', { data: Buffer.alloc(0), size: 32 * 1024 * 1024 + 1 });
    for (const dir of options.sftp.dirs ?? []) {
      const normalized = normalizeSftpPath(dir);
      for (const ancestor of ancestorsOf(normalized)) sftpDirs.add(ancestor);
    }
    for (const [filePath, contents] of Object.entries(options.sftp.files ?? {})) {
      const normalized = normalizeSftpPath(filePath);
      for (const ancestor of ancestorsOf(parentOf(normalized))) sftpDirs.add(ancestor);
      const data = Buffer.isBuffer(contents) ? Buffer.from(contents) : Buffer.from(contents);
      sftpFiles.set(normalized, { data, size: data.length });
    }
    for (const [filePath, size] of Object.entries(options.sftp.largeFiles ?? {})) {
      const normalized = normalizeSftpPath(filePath);
      for (const ancestor of ancestorsOf(parentOf(normalized))) sftpDirs.add(ancestor);
      sftpFiles.set(normalized, { data: Buffer.alloc(0), size });
    }
  }
  const sockets = new Set<Socket>();
  const clients = new Set<Connection>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const server = new ssh2.Server({ hostKeys: [hostKeyPem] }, (client: Connection) => {
    // A client that aborts after KEX (host key not pinned) makes the server emit
    // KEY_EXCHANGE_FAILED; tests assert that path, so it must not crash the suite.
    client.on('error', () => {});
    if (options.allowDirectTcpip === true) {
      // ProxyJump: the client asks the previous hop to open a TCP connection to
      // the next host. Forward the channel to that local address so a chain of
      // two test servers behaves like jump + destination.
      client.on('tcpip', (accept, _reject, info) => {
        state.tcpipLog.push({
          srcIP: info.srcIP,
          srcPort: info.srcPort,
          destIP: info.destIP,
          destPort: info.destPort,
        });
        const channel = accept();
        const socket = net.connect({ host: info.destIP, port: info.destPort });
        sockets.add(socket);
        socket.on('close', () => sockets.delete(socket));
        socket.on('error', () => {
          try {
            channel.close();
          } catch {
            // Already gone.
          }
        });
        socket.on('close', () => {
          try {
            channel.end();
          } catch {
            // Already gone.
          }
        });
        channel.on('error', () => socket.destroy());
        channel.on('close', () => socket.destroy());
        socket.pipe(channel);
        channel.pipe(socket);
      });
    }
    client.on('authentication', (ctx) => {
      state.authMethods.push(ctx.method);
      if (ctx.method === 'none') {
        ctx.reject();
        return;
      }
      state.credentialAttempts += 1;
      const decide = (): void => {
        try {
          if (ctx.method === 'publickey') {
            if (options.acceptPublicKey === true) ctx.accept();
            else ctx.reject();
            return;
          }
          if (ctx.method === 'password') {
            if (options.keyboardInteractiveOnly === true) {
              ctx.reject(['keyboard-interactive']);
              return;
            }
            if (password !== null && ctx.password === password) ctx.accept();
            else ctx.reject(['password', 'keyboard-interactive']);
            return;
          }
          if (ctx.method === 'keyboard-interactive') {
            if (password === null) {
              ctx.reject();
              return;
            }
            ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => {
              if (answers[0] === password) ctx.accept();
              else ctx.reject(['keyboard-interactive']);
            });
            return;
          }
          ctx.reject();
        } catch {
          // The client gave up while the delayed decision was pending.
        }
      };
      if (options.authDelayMs !== undefined && options.authDelayMs > 0) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          decide();
        }, options.authDelayMs);
        timers.add(timer);
      } else {
        decide();
      }
    });

    client.on('ready', () => {
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          const channel = acceptExec();
          const entry: TestSshExecEntry = {
            command: info.command,
            startedAt: Date.now(),
            endedAt: null,
          };
          state.execLog.push(entry);
          runCommand(info.command, channel, entry, timers);
        });
        if (options.sftp !== undefined) {
          session.on('sftp', (acceptSftp, rejectSftp) => {
            if (options.sftp?.hangOpenOnce === true && !sftpHangState.openHandled) {
              sftpHangState.openHandled = true;
              // Never accept the channel: the client's `sftp()` callback must
              // time out (D152 Phase 5B timeout test).
              return;
            }
            if (options.sftp?.rejectSftpOnce === true && !sftpHangState.sftpRejected) {
              sftpHangState.sftpRejected = true;
              // Explicitly refuse the subsystem; the SSH connection stays usable.
              rejectSftp();
              return;
            }
            const sftp = acceptSftp() as unknown as TestSftpServerChannel;
            serveSftp(sftp, {
              files: sftpFiles,
              dirs: sftpDirs,
              ops: sftpOps,
              hangStatOnce: options.sftp?.hangStatOnce === true ? sftpHangState : null,
              rejectRename: options.sftp?.rejectRename === true,
            });
          });
        }
      });
    });
  });

  // `Server#on('connection')` receives the ssh2 Connection (not a raw net.Socket):
  // count it, track it, and reach the underlying socket so `close()` can tear down
  // still-open sessions instead of waiting on `net.Server#close`.
  server.on('connection', (client: Connection) => {
    state.connections += 1;
    clients.add(client);
    const socket = (client as unknown as { _sock?: Socket })._sock;
    if (socket !== undefined) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    }
    client.on('close', () => clients.delete(client));
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    server.once('error', onError);
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.off('error', onError);
      resolve();
    });
  });

  const address = server.address() as AddressInfo;
  return {
    port: address.port,
    hostKeyPem,
    hostKeyFingerprint,
    get connections() {
      return state.connections;
    },
    get authMethods() {
      return state.authMethods;
    },
    get credentialAttempts() {
      return state.credentialAttempts;
    },
    get execLog() {
      return state.execLog;
    },
    get tcpipLog() {
      return state.tcpipLog;
    },
    get sftpFiles() {
      return sftpFiles;
    },
    get sftpDirs() {
      return sftpDirs;
    },
    get sftpOps() {
      return sftpOps;
    },
    async close() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const client of clients) {
        try {
          client.end();
        } catch {
          // Already closed.
        }
      }
      clients.clear();
      for (const socket of sockets) {
        try {
          socket.destroy();
        } catch {
          // Already gone.
        }
      }
      sockets.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function runCommand(
  command: string,
  channel: ServerChannel,
  entry: TestSshExecEntry,
  timers: Set<ReturnType<typeof setTimeout>>,
): void {
  const finish = (code: number, stdout = '', stderr = ''): void => {
    entry.endedAt = Date.now();
    if (channel.destroyed) return;
    try {
      if (stdout.length > 0) channel.stdout.write(stdout);
      if (stderr.length > 0) channel.stderr.write(stderr);
      channel.exit(code);
      channel.end();
    } catch {
      // Client destroyed the channel first (timeout / output limit / cancel).
    }
  };

  // Outer shell wrapping (`'<shell>' -lc '<inner>'`) and `cd '<cwd>' &&` prefixes:
  // strip them so the echo / sleep handlers see the inner command.
  const inner = unwrapCommand(command);

  if (inner === 'emit-big') {
    finish(0, 'x'.repeat(300 * 1024));
    return;
  }
  if (inner === 'stderr-exit-7') {
    finish(7, '', 'boom\n');
    return;
  }
  const sleep = /^sleep-(\d+)$/.exec(inner);
  if (sleep !== null) {
    const ms = Number(sleep[1]);
    const timer = setTimeout(() => {
      timers.delete(timer);
      finish(0, 'slept\n');
    }, ms);
    timers.add(timer);
    return;
  }
  const serial = /^serial-(\d+)$/.exec(inner);
  if (serial !== null) {
    const ms = Number(serial[1]);
    const timer = setTimeout(() => {
      timers.delete(timer);
      finish(0, 'serial-ok\n');
    }, ms);
    timers.add(timer);
    return;
  }
  if (inner === 'echo') {
    finish(0, '\n');
    return;
  }
  if (inner.startsWith('echo ')) {
    finish(0, `${inner.slice('echo '.length)}\n`);
    return;
  }
  finish(0, `ran:${inner}\n`);
}

/** Removes one `-lc` wrapper and one `cd '<path>' && ` prefix for the test handlers. */
function unwrapCommand(command: string): string {
  let value = command;
  const shellWrapped = /^'[^']+' -lc (.*)$/.exec(value);
  if (shellWrapped !== null) {
    const quoted = shellWrapped[1] ?? '';
    if (quoted.startsWith("'") && quoted.endsWith("'")) {
      value = quoted.slice(1, -1).split("'\\''").join("'");
    } else {
      value = quoted;
    }
  }
  const cdPrefixed = /^cd '[^']*' && (.*)$/.exec(value);
  if (cdPrefixed !== null) value = cdPrefixed[1] ?? value;
  return value;
}

// --- in-memory SFTP server (D152 Phase 5B) ---------------------------------------

/** RFC 4254 / draft-ietf-secsh-filexfer OPEN flags. */
const TEST_OPEN_MODE = {
  READ: 0x00000001,
  WRITE: 0x00000002,
  APPEND: 0x00000004,
  CREAT: 0x00000008,
  TRUNC: 0x00000010,
  EXCL: 0x00000020,
} as const;

/** SFTP STATUS codes. */
const TEST_STATUS = {
  OK: 0,
  EOF: 1,
  NO_SUCH_FILE: 2,
  PERMISSION_DENIED: 3,
  FAILURE: 4,
  OP_UNSUPPORTED: 8,
} as const;

interface TestSftpAttrs {
  mode: number;
  uid: number;
  gid: number;
  size: number;
  atime: number;
  mtime: number;
}

interface TestSftpNameEntry {
  filename: string;
  longname: string;
  attrs: TestSftpAttrs;
}

/** Server-side SFTP channel surface used by the handlers (ssh2 emits these events). */
interface TestSftpServerChannel {
  status(reqid: number, code: number): void;
  handle(reqid: number, handle: Buffer): void;
  data(reqid: number, data: Buffer): void;
  name(reqid: number, entries: TestSftpNameEntry[]): void;
  attrs(reqid: number, attrs: TestSftpAttrs): void;
  on(
    event: 'OPEN',
    listener: (reqid: number, filename: string, flags: number, attrs: unknown) => void,
  ): void;
  on(event: 'READ', listener: (reqid: number, handle: Buffer, offset: number, length: number) => void): void;
  on(
    event: 'WRITE',
    listener: (reqid: number, handle: Buffer, offset: number, data: Buffer) => void,
  ): void;
  on(event: 'CLOSE', listener: (reqid: number, handle: Buffer) => void): void;
  on(event: 'OPENDIR', listener: (reqid: number, path: string) => void): void;
  on(event: 'READDIR', listener: (reqid: number, handle: Buffer) => void): void;
  on(event: 'STAT' | 'LSTAT', listener: (reqid: number, path: string) => void): void;
  on(event: 'FSTAT', listener: (reqid: number, handle: Buffer) => void): void;
  on(
    event: 'SETSTAT' | 'FSETSTAT',
    listener: (reqid: number, pathOrHandle: unknown, attrs: unknown) => void,
  ): void;
  on(event: 'REMOVE', listener: (reqid: number, path: string) => void): void;
  on(event: 'RENAME', listener: (reqid: number, from: string, to: string) => void): void;
  on(event: 'REALPATH', listener: (reqid: number, path: string) => void): void;
  on(event: 'MKDIR', listener: (reqid: number, path: string, attrs: unknown) => void): void;
  on(event: 'RMDIR', listener: (reqid: number, path: string) => void): void;
}

interface TestSftpHandle {
  path: string;
  dir: boolean;
  writable: boolean;
  listed: boolean;
}

/** Collapses `//`, `.` and `..`; always absolute (test paths come from the client). */
function normalizeSftpPath(target: string): string {
  if (!target.startsWith('/')) return target;
  const parts: string[] = [];
  for (const part of target.split('/')) {
    if (part.length === 0 || part === '.') continue;
    if (part === '..') {
      parts.pop();
      continue;
    }
    parts.push(part);
  }
  return `/${parts.join('/')}`;
}

function parentOf(target: string): string {
  if (target === '/') return '/';
  const index = target.lastIndexOf('/');
  return index <= 0 ? '/' : target.slice(0, index);
}

/** `/a/b/c` → `/`, `/a`, `/a/b` (parents of `target`, root included). */
function ancestorsOf(target: string): string[] {
  const result: string[] = ['/'];
  if (target === '/') return result;
  const parts = target.split('/').filter((part) => part.length > 0);
  let current = '';
  for (const part of parts) {
    current += `/${part}`;
    result.push(current);
  }
  return result;
}

function sftpAttrsOf(kind: 'file' | 'dir', size: number): TestSftpAttrs {
  const now = Math.floor(Date.now() / 1000);
  return {
    mode: kind === 'dir' ? 0o040755 : 0o100644,
    uid: 1000,
    gid: 1000,
    size: kind === 'dir' ? 4096 : size,
    atime: now,
    mtime: now,
  };
}

function longnameOf(name: string, attrs: TestSftpAttrs): string {
  const kind = (attrs.mode & 0o170000) === 0o040000 ? 'd' : '-';
  return `${kind}rw-r--r-- 1 test test ${attrs.size} Jan 1 00:00 ${name}`;
}

/**
 * Minimal in-memory SFTP subsystem: OPEN / READ / WRITE / CLOSE / OPENDIR /
 * READDIR / STAT / LSTAT / FSTAT / SETSTAT / FSETSTAT / REMOVE / REALPATH /
 * MKDIR / RMDIR. Large files declare a size but synthesize zero bytes on READ,
 * so a >32 MiB test file does not allocate memory.
 */
function serveSftp(
  sftp: TestSftpServerChannel,
  fs: {
    files: Map<string, TestSshSftpFile>;
    dirs: Set<string>;
    ops: string[];
    hangStatOnce: { statHung: boolean } | null;
    rejectRename: boolean;
  },
): void {
  const handles = new Map<number, TestSftpHandle>();
  let nextHandle = 1;

  const allocate = (state: TestSftpHandle): Buffer => {
    const id = nextHandle++;
    handles.set(id, state);
    const handle = Buffer.alloc(4);
    handle.writeUInt32BE(id, 0);
    return handle;
  };
  const handleOf = (handle: Buffer): TestSftpHandle | null =>
    handle.length === 4 ? (handles.get(handle.readUInt32BE(0)) ?? null) : null;

  sftp.on('OPEN', (reqid, filename, flags) => {
    const target = normalizeSftpPath(filename);
    fs.ops.push(`OPEN ${target}`);
    const exists = fs.files.has(target) || fs.dirs.has(target);
    const writable = (flags & (TEST_OPEN_MODE.WRITE | TEST_OPEN_MODE.APPEND)) !== 0;
    if (fs.dirs.has(target)) {
      sftp.status(reqid, TEST_STATUS.FAILURE);
      return;
    }
    if (!fs.dirs.has(parentOf(target))) {
      sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
      return;
    }
    if (writable) {
      if (exists && (flags & TEST_OPEN_MODE.EXCL) !== 0) {
        sftp.status(reqid, TEST_STATUS.FAILURE);
        return;
      }
      if (!exists && (flags & TEST_OPEN_MODE.CREAT) === 0) {
        sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
        return;
      }
      const current = fs.files.get(target);
      const truncate = (flags & TEST_OPEN_MODE.TRUNC) !== 0;
      fs.files.set(target, {
        data: truncate || current === undefined ? Buffer.alloc(0) : current.data,
        size: truncate || current === undefined ? 0 : current.size,
      });
    } else if (!fs.files.has(target)) {
      sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
      return;
    }
    sftp.handle(reqid, allocate({ path: target, dir: false, writable, listed: false }));
  });

  sftp.on('READ', (reqid, handle, offset, length) => {
    const state = handleOf(handle);
    const file = state !== null ? fs.files.get(state.path) : undefined;
    if (state === null || state.dir || file === undefined) {
      sftp.status(reqid, TEST_STATUS.FAILURE);
      return;
    }
    if (offset >= file.size) {
      sftp.status(reqid, TEST_STATUS.EOF);
      return;
    }
    const take = Math.max(0, Math.min(length, 64 * 1024, file.size - offset));
    const chunk = Buffer.alloc(take);
    if (offset < file.data.length) {
      file.data.copy(chunk, 0, offset, Math.min(file.data.length, offset + take));
    }
    sftp.data(reqid, chunk);
  });

  sftp.on('WRITE', (reqid, handle, offset, data) => {
    const state = handleOf(handle);
    if (state === null || !state.writable || state.dir) {
      sftp.status(reqid, TEST_STATUS.FAILURE);
      return;
    }
    const file = fs.files.get(state.path) ?? { data: Buffer.alloc(0), size: 0 };
    const needed = offset + data.length;
    if (needed > file.data.length) {
      const grown = Buffer.alloc(needed);
      file.data.copy(grown);
      file.data = grown;
    }
    data.copy(file.data, offset);
    file.size = Math.max(file.size, needed);
    fs.files.set(state.path, file);
    fs.ops.push(`WRITE ${state.path}`);
    sftp.status(reqid, TEST_STATUS.OK);
  });

  sftp.on('CLOSE', (reqid, handle) => {
    const state = handleOf(handle);
    if (state !== null) handles.delete(handle.readUInt32BE(0));
    sftp.status(reqid, TEST_STATUS.OK);
  });

  sftp.on('FSTAT', (reqid, handle) => {
    const state = handleOf(handle);
    if (state === null) {
      sftp.status(reqid, TEST_STATUS.FAILURE);
      return;
    }
    const file = state.dir ? undefined : fs.files.get(state.path);
    if (state.dir) sftp.attrs(reqid, sftpAttrsOf('dir', 0));
    else if (file !== undefined) sftp.attrs(reqid, sftpAttrsOf('file', file.size));
    else sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
  });

  sftp.on('OPENDIR', (reqid, path) => {
    const target = normalizeSftpPath(path);
    fs.ops.push(`OPENDIR ${target}`);
    if (!fs.dirs.has(target)) {
      sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
      return;
    }
    sftp.handle(reqid, allocate({ path: target, dir: true, writable: false, listed: false }));
  });

  sftp.on('READDIR', (reqid, handle) => {
    const state = handleOf(handle);
    if (state === null || !state.dir) {
      sftp.status(reqid, TEST_STATUS.FAILURE);
      return;
    }
    if (state.listed) {
      sftp.status(reqid, TEST_STATUS.EOF);
      return;
    }
    state.listed = true;
    const entries: TestSftpNameEntry[] = [
      {
        filename: '.',
        longname: longnameOf('.', sftpAttrsOf('dir', 0)),
        attrs: sftpAttrsOf('dir', 0),
      },
      {
        filename: '..',
        longname: longnameOf('..', sftpAttrsOf('dir', 0)),
        attrs: sftpAttrsOf('dir', 0),
      },
    ];
    for (const dir of fs.dirs) {
      if (dir !== state.path && parentOf(dir) === state.path) {
        const name = dir.slice(dir.lastIndexOf('/') + 1);
        const attrs = sftpAttrsOf('dir', 0);
        entries.push({ filename: name, longname: longnameOf(name, attrs), attrs });
      }
    }
    for (const [filePath, file] of fs.files) {
      if (parentOf(filePath) === state.path) {
        const name = filePath.slice(filePath.lastIndexOf('/') + 1);
        const attrs = sftpAttrsOf('file', file.size);
        entries.push({ filename: name, longname: longnameOf(name, attrs), attrs });
      }
    }
    sftp.name(reqid, entries);
  });

  const statHandler = (reqid: number, path: string): void => {
    if (fs.hangStatOnce !== null && !fs.hangStatOnce.statHung) {
      // First STAT on any channel hangs; the client must time out and drop the
      // channel. Later requests (new channel) answer normally.
      fs.hangStatOnce.statHung = true;
      return;
    }
    const target = normalizeSftpPath(path);
    if (fs.dirs.has(target)) {
      sftp.attrs(reqid, sftpAttrsOf('dir', 0));
      return;
    }
    const file = fs.files.get(target);
    if (file !== undefined) {
      sftp.attrs(reqid, sftpAttrsOf('file', file.size));
      return;
    }
    sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
  };
  sftp.on('STAT', statHandler);
  sftp.on('LSTAT', statHandler);

  sftp.on('SETSTAT', (reqid, pathOrHandle) => {
    const target =
      typeof pathOrHandle === 'string' ? normalizeSftpPath(pathOrHandle) : null;
    if (target !== null && !fs.files.has(target) && !fs.dirs.has(target)) {
      sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
      return;
    }
    sftp.status(reqid, TEST_STATUS.OK);
  });
  sftp.on('FSETSTAT', (reqid, pathOrHandle) => {
    if (Buffer.isBuffer(pathOrHandle)) {
      sftp.status(reqid, handleOf(pathOrHandle) === null ? TEST_STATUS.FAILURE : TEST_STATUS.OK);
      return;
    }
    sftp.status(reqid, TEST_STATUS.OK);
  });

  sftp.on('REMOVE', (reqid, path) => {
    const target = normalizeSftpPath(path);
    fs.ops.push(`REMOVE ${target}`);
    if (fs.files.delete(target)) sftp.status(reqid, TEST_STATUS.OK);
    else sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
  });

  sftp.on('RENAME', (reqid, from, to) => {
    const source = normalizeSftpPath(from);
    const target = normalizeSftpPath(to);
    fs.ops.push(`RENAME ${source} -> ${target}`);
    if (fs.rejectRename) {
      sftp.status(reqid, TEST_STATUS.FAILURE);
      return;
    }
    const file = fs.files.get(source);
    if (file === undefined || fs.dirs.has(target)) {
      sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
      return;
    }
    fs.files.set(target, file);
    fs.files.delete(source);
    sftp.status(reqid, TEST_STATUS.OK);
  });

  sftp.on('REALPATH', (reqid, path) => {
    const target = normalizeSftpPath(path);
    const attrs = fs.dirs.has(target)
      ? sftpAttrsOf('dir', 0)
      : sftpAttrsOf('file', fs.files.get(target)?.size ?? 0);
    sftp.name(reqid, [{ filename: target, longname: longnameOf(target, attrs), attrs }]);
  });

  sftp.on('MKDIR', (reqid, path) => {
    const target = normalizeSftpPath(path);
    if (fs.files.has(target) || fs.dirs.has(target)) {
      sftp.status(reqid, TEST_STATUS.FAILURE);
      return;
    }
    for (const ancestor of ancestorsOf(target)) fs.dirs.add(ancestor);
    fs.ops.push(`MKDIR ${target}`);
    sftp.status(reqid, TEST_STATUS.OK);
  });

  sftp.on('RMDIR', (reqid, path) => {
    const target = normalizeSftpPath(path);
    if (target === '/' || !fs.dirs.has(target)) {
      sftp.status(reqid, TEST_STATUS.NO_SUCH_FILE);
      return;
    }
    for (const filePath of fs.files.keys()) {
      if (parentOf(filePath) === target) {
        sftp.status(reqid, TEST_STATUS.FAILURE);
        return;
      }
    }
    for (const dir of fs.dirs) {
      if (dir !== target && parentOf(dir) === target) {
        sftp.status(reqid, TEST_STATUS.FAILURE);
        return;
      }
    }
    fs.dirs.delete(target);
    sftp.status(reqid, TEST_STATUS.OK);
  });
}
