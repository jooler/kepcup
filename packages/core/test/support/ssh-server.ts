import type { AddressInfo, Socket } from 'node:net';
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
  close(): Promise<void>;
}

/** 生成一对 OpenSSH 格式的测试客户端 key（private_key 认证用例）。 */
export function generateTestClientKey(): { privateKey: string; publicKey: string } {
  const pair = ssh2.utils.generateKeyPairSync('ed25519');
  return { privateKey: pair.private, publicKey: pair.public };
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
  };
  const sockets = new Set<Socket>();
  const clients = new Set<Connection>();
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const server = new ssh2.Server({ hostKeys: [hostKeyPem] }, (client: Connection) => {
    // A client that aborts after KEX (host key not pinned) makes the server emit
    // KEY_EXCHANGE_FAILED; tests assert that path, so it must not crash the suite.
    client.on('error', () => {});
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
