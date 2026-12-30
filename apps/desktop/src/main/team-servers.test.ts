import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFile as fsReadFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppError, teamLocalBotsReportInputSchema } from '@kepcup/shared';
import { remoteProfileHash, resolveRemoteMode } from './remote-mode';
import {
  TeamServers,
  normalizeTeamServerUrl,
  teamRpcError,
  teamServerHash,
  writeTeamServersState,
  type SafeStorageLike,
} from './team-servers';
import {
  TeamSocketHttpError,
  type BridgeChannel,
  type BridgePortLike,
  type OpenTeamSocket,
  type TeamSocket,
} from './team-bridge';

/**
 * T7 步骤 1（team-servers.ts）：凭据与多账号管理的单测——真 fs（tmpdir）+ 注入
 * safeStorage / fetch / 桥（fake），不起 Electron、不连网。
 */

// --- fakes -------------------------------------------------------------------

class FakePort implements BridgePortLike {
  closed = false;
  readonly posted: unknown[] = [];
  readonly #listeners = new Set<(event: { data: unknown }) => void>();
  on(_event: 'message', listener: (event: { data: unknown }) => void): unknown {
    this.#listeners.add(listener);
    return this;
  }
  start(): void {}
  postMessage(message: unknown): void {
    this.posted.push(message);
  }
  close(): void {
    this.closed = true;
  }
  deliver(data: unknown): void {
    for (const listener of this.#listeners) listener({ data });
  }
}

interface FakeSocketHandle extends TeamSocket {
  sent: string[];
  closedWith: { code: number; reason: string } | null;
  /** 测试直接驱动的回调面（bridge 在 open 后立即挂上）。 */
  handlers: Parameters<TeamSocket['on']>[0] | null;
}

function fakeSocket(): FakeSocketHandle {
  // 闭包持有状态（勿用对象展开——那会快照 closedWith，测试读不到更新）。
  const state = {
    sent: [] as string[],
    closedWith: null as { code: number; reason: string } | null,
    handlers: null as Parameters<TeamSocket['on']>[0] | null,
  };
  const socket: FakeSocketHandle = {
    get sent() {
      return state.sent;
    },
    get closedWith() {
      return state.closedWith;
    },
    get handlers() {
      return state.handlers;
    },
    send: (text: string) => {
      state.sent.push(text);
    },
    close: (code = 1000, reason = '') => {
      if (state.closedWith !== null) return;
      state.closedWith = { code, reason };
      // bridge 的 disconnect 语义：stopped 在先，onClose 不触发重连——直接回调安全。
      state.handlers?.onClose(code, reason);
    },
    on: (handlers) => {
      state.handlers = handlers;
    },
  };
  return socket;
}

/** 注入用 openSocket：记录 url / 头；脚本按调用序消费（默认全部建连成功）。 */
function scriptedOpenSocket(
  log: Array<{ url: string; headers: Record<string, string>; socket: FakeSocketHandle }>,
  script: Array<'ok' | 'reject401' | 'fail'> = ['ok'],
  onSocket?: (socket: FakeSocketHandle) => void,
): OpenTeamSocket {
  let index = 0;
  return (url, headers) => {
    const socket = fakeSocket();
    onSocket?.(socket);
    log.push({ url, headers, socket });
    const step = script[Math.min(index, script.length - 1)] ?? 'ok';
    index += 1;
    if (step === 'reject401') return Promise.reject(new TeamSocketHttpError(401));
    if (step === 'fail') return Promise.reject(new Error('connect ECONNREFUSED'));
    return Promise.resolve(socket);
  };
}

function fakeSafeStorage(available: boolean): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buffer) => buffer.toString('utf8').replace(/^enc:/, ''),
  };
}

function jsonResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => headers[name.toLowerCase()] ?? null },
    json: () => Promise.resolve(body),
  } as unknown as Response;
}

const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** 团队目录测试：一个合法的团队 Bot（botsListOutputSchema）。 */
function teamBotFixture(
  id: string,
  name: string,
  options: { butler?: boolean; kind?: string } = {},
) {
  return {
    id,
    name,
    avatar: null,
    bio: `${name} 简介`,
    profile: {
      identity: { name },
      persona: {},
      role: { expertise: '专长', responsibilities: '职责' },
      runtime: {},
      behavior: {},
    },
    status: 'active',
    ...(options.butler === true ? { systemRole: 'butler' } : {}),
    ...(options.kind !== undefined ? { kind: options.kind } : {}),
    createdAt: 1,
    updatedAt: 1,
  };
}

function botsListFrame(
  socket: FakeSocketHandle | undefined,
): { i: string; m: string; a: unknown[] } | undefined {
  if (socket === undefined) return undefined;
  for (const text of socket.sent) {
    try {
      const parsed = JSON.parse(text) as { i?: unknown; m?: unknown; a?: unknown[] };
      if (parsed.m === 'bots.list' && typeof parsed.i === 'string') {
        return parsed as { i: string; m: string; a: unknown[] };
      }
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

// --- harness -----------------------------------------------------------------

interface Harness {
  host: TeamServers;
  statePath: string;
  writeFileCalls: string[];
  changedCount: () => number;
  channels: Array<{ port1: FakePort; port2: FakePort }>;
  postPortCalls: Array<{ serverHash: string; port: FakePort; activeMemberId: string | null }>;
  openLog: Array<{ url: string; headers: Record<string, string>; socket: FakeSocketHandle }>;
  fetchMock: ReturnType<typeof vi.fn>;
  dispose(): void;
}

function createHarness(options?: {
  safeStorageAvailable?: boolean;
  fetchImpl?: typeof fetch;
  openScript?: Array<'ok' | 'reject401' | 'fail'>;
  /** 复用既有状态文件（“主进程重启”场景）。 */
  statePath?: string;
  /** 覆盖写盘（失败回滚用例注入抛错）。 */
  writeFileImpl?: (path: string, contents: string) => Promise<void>;
  /** 端口 B 调用 core 平台方法（跨实例委派用例注入）。 */
  callPlatform?: (method: string, input?: unknown) => Promise<unknown>;
  /** 每次握手成功前包装 fake socket（装自动应答等）。 */
  onSocket?: (socket: FakeSocketHandle) => void;
  /** 覆盖 openSocket（不可达 / 永不就绪用例）。 */
  openSocket?: OpenTeamSocket;
  /** 收集主进程日志（换账号复核断言用）。 */
  log?: (message: string, error?: unknown) => void;
}): Harness {
  const dir =
    options?.statePath !== undefined
      ? ''
      : mkdtempSync(path.join(tmpdir(), 'kepcup-team-servers-'));
  const statePath = options?.statePath ?? path.join(dir, 'team-servers.json');
  const writeFileCalls: string[] = [];
  const channels: Array<{ port1: FakePort; port2: FakePort }> = [];
  const postPortCalls: Harness['postPortCalls'] = [];
  const openLog: Harness['openLog'] = [];
  let changed = 0;
  const defaultFetch = vi.fn(async () =>
    jsonResponse(200, { token: 'x', member: { id: 'm', displayName: 'M' } }),
  );
  const host = new TeamServers({
    statePath: () => statePath,
    safeStorage: fakeSafeStorage(options?.safeStorageAvailable ?? true),
    fetch: (options?.fetchImpl ?? defaultFetch) as unknown as typeof fetch,
    readFile: (p) =>
      fsReadFile(p, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }),
    writeFile: (p, contents) => {
      writeFileCalls.push(contents);
      if (options?.writeFileImpl !== undefined) return options.writeFileImpl(p, contents);
      // 与 index.ts 的生产注入同款（0600 权限，见 writeTeamServersState）。
      return writeTeamServersState(p, contents);
    },
    createChannel: () => {
      const port1 = new FakePort();
      const port2 = new FakePort();
      channels.push({ port1, port2 });
      return { port1, port2 } as BridgeChannel;
    },
    postPort: (serverHash, port, activeMemberId) => {
      postPortCalls.push({ serverHash, port: port as FakePort, activeMemberId });
    },
    openSocket:
      options?.openSocket ?? scriptedOpenSocket(openLog, options?.openScript, options?.onSocket),
    onChanged: () => {
      changed += 1;
    },
    ...(options?.callPlatform !== undefined ? { callPlatform: options.callPlatform } : {}),
    ...(options?.log !== undefined ? { log: options.log } : {}),
  });
  return {
    host,
    statePath,
    writeFileCalls,
    changedCount: () => changed,
    channels,
    postPortCalls,
    openLog,
    fetchMock: (options?.fetchImpl ?? defaultFetch) as ReturnType<typeof vi.fn>,
    dispose: () => {
      if (dir !== '') rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** 登录成功一次（覆盖 fetch 返回体），返回签发的 token。 */
async function loginOk(
  h: Harness,
  serverHash: string,
  member: { id: string; displayName: string },
  username: string,
  remember = true,
): Promise<string> {
  const token = `tok-${member.id}`;
  h.fetchMock.mockResolvedValue(jsonResponse(200, { token, member, mustChangePassword: false }));
  await h.host.login({ serverHash, username, password: 'pw-123456', remember });
  return token;
}

const URL_A = 'http://127.0.0.1:8643';
const URL_B = 'https://team.example.com';

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

afterEach(() => {
  harness.dispose();
});

// --- tests -------------------------------------------------------------------

describe('URL 校验与哈希稳定性', () => {
  it('拒绝非 http(s)、内嵌凭据与垃圾输入（错误为 JSON 约定），且不建文件', async () => {
    for (const bad of ['not a url', 'ftp://127.0.0.1:1', 'http://user:pw@host:1', '']) {
      await expect(harness.host.add({ url: bad })).rejects.toThrow();
      try {
        await harness.host.add({ url: bad });
      } catch (error) {
        expect(JSON.parse((error as Error).message)).toMatchObject({ code: 'INVALID_INPUT' });
      }
    }
    expect(existsSync(harness.statePath)).toBe(false);
  });

  it('规范化（剥 query/hash）后哈希稳定，与 remoteProfileHash 同一实现', async () => {
    const { serverHash } = await harness.host.add({ url: `${URL_A}/?token=x#y` });
    expect(serverHash).toMatch(/^[0-9a-f]{16}$/);
    expect(serverHash).toBe(remoteProfileHash('http://127.0.0.1:8643/'));
    expect(teamServerHash(normalizeTeamServerUrl(URL_A))).toBe(serverHash);
    const again = await harness.host.add({ url: `${URL_A}/` });
    expect(again.serverHash).toBe(serverHash);
    // 幂等：重复 add 不再写文件。
    const writesBefore = harness.writeFileCalls.length;
    await harness.host.add({ url: URL_A });
    expect(harness.writeFileCalls.length).toBe(writesBefore);
    // 不同端口 → 不同哈希。
    const other = await harness.host.add({ url: 'http://127.0.0.1:8644' });
    expect(other.serverHash).not.toBe(serverHash);
  });

  it('接受面与 resolveRemoteMode 规则一致（同 corpus）', () => {
    const corpus = [
      'http://127.0.0.1:8643',
      'https://team.example.com',
      'https://team.example.com/sub/',
      'ftp://127.0.0.1:1',
      'http://user:pw@host:1',
      'garbage',
      'http://127.0.0.1:8643/?a=b#c',
    ];
    for (const raw of corpus) {
      let resolverAccepts: boolean;
      try {
        resolverAccepts = resolveRemoteMode({ KEPCUP_REMOTE_URL: raw }) !== null;
      } catch {
        resolverAccepts = false;
      }
      let managerAccepts: boolean;
      try {
        normalizeTeamServerUrl(raw);
        managerAccepts = true;
      } catch {
        managerAccepts = false;
      }
      expect(managerAccepts, raw).toBe(resolverAccepts);
    }
  });
});

describe('未配置时零副作用', () => {
  it('list 返回空、不建文件、不连 socket、不发事件', async () => {
    expect(await harness.host.list()).toEqual([]);
    expect(existsSync(harness.statePath)).toBe(false);
    expect(harness.openLog).toHaveLength(0);
    expect(harness.changedCount()).toBe(0);
    expect(harness.channels).toHaveLength(0);
  });
});

describe('服务器名称：rename（仅本机，左栏显示名称优先）', () => {
  it('rename 落盘并在 list 回读；同值幂等不写文件、不发事件', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    const before = harness.changedCount();
    await harness.host.rename({ serverHash, name: '  生产团队  ' });
    let list = await harness.host.list();
    expect(list[0]!.name).toBe('生产团队'); // trim 后落盘
    expect(harness.changedCount()).toBe(before + 1);
    const writes = harness.writeFileCalls.length;

    // 同值幂等：不重写文件、不发事件。
    await harness.host.rename({ serverHash, name: '生产团队' });
    expect(await harness.host.list()).toEqual(list);
    expect(harness.writeFileCalls).toHaveLength(writes);
    expect(harness.changedCount()).toBe(before + 1);

    // 清除（trim 后为空）：回退语义，list 回 ''。
    await harness.host.rename({ serverHash, name: '   ' });
    list = await harness.host.list();
    expect(list[0]!.name).toBe('');
  });

  it('未登记的 serverHash → NOT_FOUND（JSON 约定）；其他服务器名称不受影响', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    const other = await harness.host.add({ url: URL_B });
    await harness.host.rename({ serverHash, name: '主团队' });
    await expect(harness.host.rename({ serverHash: 'deadbeef', name: 'x' })).rejects.toThrow();
    try {
      await harness.host.rename({ serverHash: 'deadbeef', name: 'x' });
    } catch (error) {
      expect(JSON.parse((error as Error).message)).toMatchObject({ code: 'NOT_FOUND' });
    }
    const list = await harness.host.list();
    expect(list.find((entry) => entry.serverHash === serverHash)?.name).toBe('主团队');
    expect(list.find((entry) => entry.serverHash === other.serverHash)?.name).toBe('');
  });

  it("旧版本状态文件（无 name 字段）可读：list 回 ''，rename 后正常落盘", async () => {
    // 手写一份旧版结构（version 1、无 name），模拟升级场景。
    const url = normalizeTeamServerUrl(URL_A);
    const legacy = {
      version: 1,
      servers: {
        [teamServerHash(url)]: {
          url,
          activeMemberId: null,
          accounts: [],
        },
      },
    };
    // harness 的 statePath 在已存在的 tmpdir 下，直接写即可。
    writeFileSync(harness.statePath, `${JSON.stringify(legacy, null, 2)}\n`);
    const list = await harness.host.list();
    expect(list[0]!.name).toBe('');
    expect(list[0]!.enabled).toBe(true); // 旧状态文件无 enabled → 默认启用
    await harness.host.rename({ serverHash: list[0]!.serverHash, name: '升级后命名' });
    const reread = JSON.parse(readFileSync(harness.statePath, 'utf8')) as {
      servers: Record<string, { name?: string }>;
    };
    expect(reread.servers[list[0]!.serverHash]?.name).toBe('升级后命名');
  });

  it("手改文件里的空白名加载时收敛为 ''（trim，回退地址语义不被绕过）", async () => {
    const url = normalizeTeamServerUrl(URL_A);
    const handEdited = {
      version: 1,
      servers: {
        [teamServerHash(url)]: { url, name: '   ', activeMemberId: null, accounts: [] },
      },
    };
    writeFileSync(harness.statePath, `${JSON.stringify(handEdited, null, 2)}\n`);
    expect((await harness.host.list())[0]!.name).toBe('');
  });

  it('ipc 面过 schema 门：name 超 100 拒 INVALID_INPUT；合法输入经 handler 生效', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
    harness.host.registerIpc((channel, handler) => handlers.set(channel, handler));
    const renameHandler = handlers.get('platform:teamServers:rename');
    expect(renameHandler).toBeTypeOf('function');
    // parseJsonInput 在 handler 内同步抛（ipcMain.handle 会转成 invoke reject）。
    expect(() => renameHandler!(null, { serverHash, name: 'x'.repeat(101) })).toThrow();
    try {
      renameHandler!(null, { serverHash, name: 'x'.repeat(101) });
    } catch (error) {
      expect(JSON.parse((error as Error).message)).toMatchObject({ code: 'INVALID_INPUT' });
    }
    expect((await harness.host.list())[0]!.name).toBe(''); // 拒绝路径不落盘
    await renameHandler!(null, { serverHash, name: '  经 IPC 改名  ' });
    expect((await harness.host.list())[0]!.name).toBe('经 IPC 改名');
  });
});

describe('多账号：add / login / switch / logout', () => {
  it('login 记录账号并设为 active；token 加密落盘、无明文、无密码', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    const token = await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    const list = await harness.host.list();
    expect(list).toHaveLength(1);
    expect(list[0]!).toEqual({
      serverHash,
      url: 'http://127.0.0.1:8643/',
      name: '',
      enabled: true,
      accounts: [{ memberId: 'm1', username: 'alice', displayName: 'Alice', remembered: true }],
      activeMemberId: 'm1',
      status: 'idle',
    });
    const raw = readFileSync(harness.statePath, 'utf8');
    // tokenVault = base64(safeStorage.encryptString(token))——fake 的加密即 enc: 前缀。
    expect(raw).toContain(Buffer.from(`enc:${token}`, 'utf8').toString('base64'));
    expect(raw).not.toContain(token); // 无明文 token
    expect(raw).not.toContain('pw-123456'); // 密码绝不落盘
    expect(harness.changedCount()).toBeGreaterThan(0);
  });

  it('第二个成员登录共存，switchAccount 换 active，logout 清 token 留账号', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await loginOk(harness, serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
    let list = await harness.host.list();
    expect(list[0]!.accounts.map((a) => a.memberId)).toEqual(['m1', 'm2']);
    expect(list[0]!.activeMemberId).toBe('m2');

    await harness.host.switchAccount({ serverHash, memberId: 'm1' });
    list = await harness.host.list();
    expect(list[0]!.activeMemberId).toBe('m1');

    await harness.host.logout({ serverHash });
    list = await harness.host.list();
    // 62.10 §4：账号条目保留（登录选择器列出本设备登录过的成员）。
    expect(list[0]!.activeMemberId).toBe(null);
    expect(list[0]!.accounts.map((a) => [a.memberId, a.remembered])).toEqual([
      ['m1', false], // logout 清的是当前 active（switch 后是 Alice）的 token
      ['m2', true], // 非 active 的账号 token 不受影响
    ]);
    const raw = JSON.parse(readFileSync(harness.statePath, 'utf8')) as {
      servers: Record<string, { accounts: Array<{ memberId: string; tokenVault: unknown }> }>;
    };
    expect(raw.servers[serverHash]!.accounts[0]!.tokenVault).toBe(null);
    expect(raw.servers[serverHash]!.accounts[1]!.tokenVault).toBeTypeOf('string');
  });

  it('桥接存在时 switch 到无 token 的账号 → unauthenticated 且不再握手', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await loginOk(harness, serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
    await harness.host.logout({ serverHash }); // active=m2 的 token 清空、active=null
    await harness.host.switchAccount({ serverHash, memberId: 'm1' }); // m1 仍有 token
    await harness.host.connect({ serverHash });
    await flush();
    expect(harness.postPortCalls.at(-1)).toEqual({
      serverHash,
      port: harness.channels[0]!.port2,
      activeMemberId: 'm1',
    });
    expect(harness.openLog).toHaveLength(1);
    expect((await harness.host.list())[0]!.status).toBe('connected');
    // 换到 m2（logout 已清其 token）：拆连接、置 unauthenticated、不自动重试。
    await harness.host.switchAccount({ serverHash, memberId: 'm2' });
    expect((await harness.host.list())[0]!.status).toBe('unauthenticated');
    expect(harness.openLog[0]!.socket.closedWith?.code).toBe(1000);
    expect(harness.openLog).toHaveLength(1);
  });

  it('switchAccount tears down the old bridge before persisting the new identity', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await loginOk(harness, serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
    await harness.host.connect({ serverHash });
    await flush();
    expect(harness.openLog).toHaveLength(1);
    const socket = harness.openLog[0]!.socket;
    let activeWhileClosing: string | null | undefined;
    const originalClose = socket.close;
    socket.close = (code, reason) => {
      // Observe the persisted identity at the instant the old bridge is torn down.
      const raw = JSON.parse(readFileSync(harness.statePath, 'utf8')) as {
        servers: Record<string, { activeMemberId: string | null }>;
      };
      activeWhileClosing = raw.servers[serverHash]!.activeMemberId;
      originalClose(code, reason);
    };

    await harness.host.switchAccount({ serverHash, memberId: 'm1' });

    expect(activeWhileClosing).toBe('m2');
    expect(socket.closedWith?.code).toBe(1000);
    expect((await harness.host.list())[0]!.activeMemberId).toBe('m1');
    expect(harness.postPortCalls.at(-1)?.activeMemberId).toBe('m1');
  });

  it('login 错误映射：401 / 429 / 网络错误（JSON 约定）', async () => {
    const fetchImpl = vi.fn();
    const h = createHarness({ fetchImpl: fetchImpl as unknown as typeof fetch });
    try {
      const { serverHash } = await h.host.add({ url: URL_B });
      fetchImpl.mockResolvedValue(jsonResponse(401, { error: 'INVALID_CREDENTIALS' }));
      await expect(
        h.host.login({ serverHash, username: 'a', password: 'b', remember: false }),
      ).rejects.toThrow(
        JSON.stringify({ code: 'INVALID_CREDENTIALS', message: '用户名或密码不正确' }),
      );
      fetchImpl.mockResolvedValue(
        jsonResponse(429, { error: 'RATE_LIMITED' }, { 'retry-after': '30' }),
      );
      await expect(
        h.host.login({ serverHash, username: 'a', password: 'b', remember: false }),
      ).rejects.toThrow(
        JSON.stringify({
          code: 'RATE_LIMITED',
          message: '登录尝试过于频繁，请稍后再试',
          details: { retryAfterSec: 30 },
        }),
      );
      fetchImpl.mockRejectedValue(new TypeError('fetch failed'));
      await expect(
        h.host.login({ serverHash, username: 'a', password: 'b', remember: false }),
      ).rejects.toThrow(/无法连接团队服务器/);
    } finally {
      h.dispose();
    }
  });
});

describe('safeStorage 不可用（DEV-143）', () => {
  it('remember 强制 false，token 不落盘（读文件断言），会话内仍可 connect', async () => {
    const h = createHarness({ safeStorageAvailable: false });
    try {
      const { serverHash } = await h.host.add({ url: URL_A });
      const token = await loginOk(h, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice', true);
      expect((await h.host.list())[0]!.accounts[0]!.remembered).toBe(false);
      const raw = readFileSync(h.statePath, 'utf8');
      expect(raw).not.toContain(token);
      expect(raw).not.toContain('enc:'); // 无任何加密字段（未落盘）
      // 内存 token 仍可发起连接：Bearer 头直达 socket 工厂，url 为 {url}/rpc。
      await h.host.connect({ serverHash });
      await flush();
      expect(h.openLog).toHaveLength(1);
      expect(h.openLog[0]!.headers.authorization).toBe(`Bearer ${token}`);
      expect(h.openLog[0]!.url).toBe('http://127.0.0.1:8643/rpc');
      expect((await h.host.list())[0]!.status).toBe('connected');
    } finally {
      h.dispose();
    }
  });

  it('内存 token：主进程重启（同文件新实例）后 connect → unauthenticated', async () => {
    const h = createHarness({ safeStorageAvailable: false });
    try {
      const { serverHash } = await h.host.add({ url: URL_A });
      await loginOk(h, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice', false);
      h.host.shutdown();
      const restarted = createHarness({ safeStorageAvailable: false, statePath: h.statePath });
      try {
        await restarted.host.connect({ serverHash });
        expect((await restarted.host.list())[0]!.status).toBe('unauthenticated');
        expect(restarted.openLog).toHaveLength(0);
      } finally {
        restarted.dispose();
      }
    } finally {
      h.dispose();
    }
  });
});

describe('启用开关（setEnabled）', () => {
  it('新服务器默认启用；停用断桥、状态回 idle、配置与 token 保留，connect 不再建连', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    expect((await harness.host.list())[0]!.enabled).toBe(true);
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await harness.host.connect({ serverHash });
    await flush();
    expect((await harness.host.list())[0]!.status).toBe('connected');
    expect(harness.openLog).toHaveLength(1);

    await harness.host.setEnabled({ serverHash, enabled: false });
    let list = await harness.host.list();
    expect(list[0]!.enabled).toBe(false);
    expect(list[0]!.status).toBe('idle');
    expect(list[0]!.activeMemberId).toBe('m1');
    expect(list[0]!.accounts.map((account) => account.memberId)).toEqual(['m1']);
    expect(harness.openLog[0]!.socket.closedWith?.code).toBe(1000);
    expect(harness.channels[0]!.port1.closed).toBe(true);
    const raw = JSON.parse(readFileSync(harness.statePath, 'utf8')) as {
      servers: Record<string, { enabled?: boolean }>;
    };
    expect(raw.servers[serverHash]?.enabled).toBe(false);

    // 停用期间渲染层即使残留一次 connect 调用也不建立任何连接。
    await harness.host.connect({ serverHash });
    await flush();
    expect(harness.openLog).toHaveLength(1);
    list = await harness.host.list();
    expect(list[0]!.status).toBe('idle');
  });

  it('启用在主进程立即建连（已存 token 握手；无 token → unauthenticated 不握手）', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await harness.host.setEnabled({ serverHash, enabled: false });
    expect(harness.openLog).toHaveLength(0);

    await harness.host.setEnabled({ serverHash, enabled: true });
    await flush();
    expect(harness.openLog).toHaveLength(1);
    expect(harness.openLog[0]!.headers.authorization).toBe('Bearer tok-m1');
    expect((await harness.host.list())[0]!.status).toBe('connected');

    const other = await harness.host.add({ url: URL_B });
    await harness.host.setEnabled({ serverHash: other.serverHash, enabled: false });
    await harness.host.setEnabled({ serverHash: other.serverHash, enabled: true });
    const otherEntry = (await harness.host.list()).find(
      (entry) => entry.serverHash === other.serverHash,
    );
    expect(otherEntry?.status).toBe('unauthenticated');
    expect(harness.openLog).toHaveLength(1); // 无 token 不握手
  });

  it('ipc 面：setEnabled 走 schema 门（enabled 必须是 boolean）', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    const handlers = new Map<string, (event: unknown, input: unknown) => unknown>();
    harness.host.registerIpc((channel, handler) => handlers.set(channel, handler));
    const handler = handlers.get('platform:teamServers:setEnabled');
    expect(handler).toBeTypeOf('function');
    expect(() => handler!(null, { serverHash, enabled: 'no' })).toThrow();
    await handler!(null, { serverHash, enabled: false });
    expect((await harness.host.list())[0]!.enabled).toBe(false);
  });

  it('写盘失败回滚 enabled，并恢复被停用拆掉的连接', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await harness.host.connect({ serverHash });
    await flush();
    expect(harness.openLog).toHaveLength(1);
    harness.host.shutdown();

    const failing = createHarness({
      statePath: harness.statePath,
      writeFileImpl: async () => {
        throw new Error('disk full');
      },
    });
    try {
      await expect(failing.host.setEnabled({ serverHash, enabled: false })).rejects.toThrow(
        /disk full/,
      );
      const entry = (await failing.host.list())[0]!;
      expect(entry.enabled).toBe(true); // 内存回滚
      await flush();
      expect((await failing.host.list())[0]!.status).toBe('connected'); // 连接恢复
      expect(failing.openLog).toHaveLength(1);
      const raw = JSON.parse(readFileSync(failing.statePath, 'utf8')) as {
        servers: Record<string, { enabled?: boolean }>;
      };
      expect(raw.servers[serverHash]?.enabled).toBe(true); // 磁盘仍是旧值
    } finally {
      failing.dispose();
    }
  });

  it('停用状态跨主进程重启保留；停用期间 login 被拒绝且不触网', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await harness.host.setEnabled({ serverHash, enabled: false });
    harness.host.shutdown();

    const restarted = createHarness({ statePath: harness.statePath });
    try {
      const entry = (await restarted.host.list())[0]!;
      expect(entry.enabled).toBe(false);
      expect(entry.status).toBe('idle');
      await expect(
        restarted.host.login({ serverHash, username: 'a', password: 'b', remember: false }),
      ).rejects.toThrow(/团队服务器未启用/);
      expect(restarted.fetchMock).not.toHaveBeenCalled();
      await restarted.host.connect({ serverHash });
      expect(restarted.openLog).toHaveLength(0);
    } finally {
      restarted.dispose();
    }
  });
});

describe('remove / connect / disconnect', () => {
  it('remove 删配置、删 token 并断开桥接（关 socket 与 port，不重连）', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await harness.host.connect({ serverHash });
    await flush();
    expect(harness.openLog).toHaveLength(1);
    await harness.host.remove({ serverHash });
    expect(await harness.host.list()).toEqual([]);
    const raw = JSON.parse(readFileSync(harness.statePath, 'utf8')) as {
      servers: Record<string, unknown>;
    };
    expect(raw.servers[serverHash]).toBeUndefined();
    expect(harness.openLog[0]!.socket.closedWith?.code).toBe(1000);
    expect(harness.channels[0]!.port1.closed).toBe(true);
    expect(harness.openLog).toHaveLength(1); // 未再重连
    await expect(harness.host.remove({ serverHash })).rejects.toThrow(/NOT_FOUND/);
  });

  it('remembered token 跨实例可用（盘上解密）；disconnect → idle 关双侧', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    const token = await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    harness.host.shutdown();
    // “重启”：同一状态文件上的新实例（remembered token 从盘上解密可用）。
    const h2 = createHarness({ safeStorageAvailable: true, statePath: harness.statePath });
    try {
      await h2.host.connect({ serverHash });
      await flush();
      expect(h2.openLog).toHaveLength(1);
      expect(h2.openLog[0]!.headers.authorization).toBe(`Bearer ${token}`);
      await h2.host.disconnect({ serverHash });
      expect((await h2.host.list())[0]!.status).toBe('idle');
      expect(h2.openLog[0]!.socket.closedWith?.code).toBe(1000);
      expect(h2.channels[0]!.port1.closed).toBe(true);
    } finally {
      h2.dispose();
    }
  });

  it('connect 无 active / 无 token → unauthenticated，不握手', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await harness.host.connect({ serverHash });
    expect((await harness.host.list())[0]!.status).toBe('unauthenticated');
    expect(harness.openLog).toHaveLength(0);
  });

  it('握手被拒 401 → unauthenticated（token 失效语义，来自 bridge 状态回调）', async () => {
    const h = createHarness({ openScript: ['reject401'] });
    try {
      const { serverHash } = await h.host.add({ url: URL_A });
      await loginOk(h, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
      await h.host.connect({ serverHash });
      await flush();
      expect((await h.host.list())[0]!.status).toBe('unauthenticated');
      expect(h.openLog).toHaveLength(1); // 不重试
    } finally {
      h.dispose();
    }
  });

  it('未知 serverHash → NOT_FOUND（JSON 约定）', async () => {
    const actions = [
      () => harness.host.remove({ serverHash: 'deadbeefdeadbeef' }),
      () =>
        harness.host.login({
          serverHash: 'deadbeefdeadbeef',
          username: 'a',
          password: 'b',
          remember: false,
        }),
      () => harness.host.connect({ serverHash: 'deadbeefdeadbeef' }),
      () => harness.host.setEnabled({ serverHash: 'deadbeefdeadbeef', enabled: false }),
      () => harness.host.switchAccount({ serverHash: 'deadbeefdeadbeef', memberId: 'm' }),
    ];
    for (const action of actions) {
      await expect(action()).rejects.toThrow();
      try {
        await action();
      } catch (error) {
        expect(JSON.parse((error as Error).message)).toEqual({
          code: 'NOT_FOUND',
          message: '未登记的团队服务器',
        });
      }
    }
  });
});

describe('错误 JSON 约定', () => {
  it('teamRpcError 的 message 是可解析的 {code, message, details?}', () => {
    expect(
      JSON.parse(teamRpcError('RATE_LIMITED', '慢一点', { retryAfterSec: 5 }).message),
    ).toEqual({ code: 'RATE_LIMITED', message: '慢一点', details: { retryAfterSec: 5 } });
    expect(JSON.parse(teamRpcError('INVALID_INPUT', 'x').message)).toEqual({
      code: 'INVALID_INPUT',
      message: 'x',
    });
  });
});

describe('状态文件权限（0600）', () => {
  it('writeTeamServersState 新建与覆写都收敛 0600（fs.writeFile 的 mode 只管新建）', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-team-servers-mode-'));
    try {
      const target = path.join(dir, 'team-servers.json');
      await writeTeamServersState(target, '{"version":1,"servers":{}}\n');
      // Windows 不保留 POSIX 文件模式；只在 Unix 上断言 0600。
      if (process.platform !== 'win32') {
        expect(statSync(target).mode & 0o777).toBe(0o600);
        // 既有文件被放宽过权限（如用户手工 chmod）：覆写后强制收回 0600。
        chmodSync(target, 0o644);
        expect(statSync(target).mode & 0o777).toBe(0o644);
        await writeTeamServersState(target, '{"version":1,"servers":{}}\n');
        expect(statSync(target).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('经 TeamServers 的持久化路径（生产注入同款）落盘即 0600，且无明文 token', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    const token = await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    if (process.platform !== 'win32') {
      const mode = statSync(harness.statePath).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    const raw = readFileSync(harness.statePath, 'utf8');
    expect(raw).not.toContain(token);
  });
});

describe('健康检查 probe（添加流程第一步）', () => {
  it('401 + JSON error = 团队服务器、未认证（密码模式）', async () => {
    harness.fetchMock.mockResolvedValue(jsonResponse(401, { error: 'unauthenticated' }));
    const result = await harness.host.probe({ url: URL_A });
    expect(result).toEqual({ reachable: true, kind: 'team', authenticated: false });
  });

  it('200 + member = 团队服务器、已认证（携 member 回传）', async () => {
    harness.fetchMock.mockResolvedValue(
      jsonResponse(200, { member: { id: 'm1', displayName: 'Alice' }, mustChangePassword: false }),
    );
    const result = await harness.host.probe({ url: URL_A });
    expect(result).toEqual({
      reachable: true,
      kind: 'team',
      authenticated: true,
      member: { id: 'm1', displayName: 'Alice' },
    });
  });

  it('404 = 配对模式个人服务器（不是团队服务器）', async () => {
    harness.fetchMock.mockResolvedValue(jsonResponse(404, { error: 'not found' }));
    const result = await harness.host.probe({ url: URL_A });
    expect(result).toEqual({ reachable: true, kind: 'personal', detail: 'HTTP 404' });
  });

  it('非 JSON 响应（别的 web 服务占着端口）= unknown，带 HTTP 状态', async () => {
    harness.fetchMock.mockResolvedValue({
      status: 200,
      ok: true,
      json: () => Promise.reject(new SyntaxError('Unexpected token < in JSON')),
    } as unknown as Response);
    const result = await harness.host.probe({ url: URL_A });
    expect(result).toEqual({
      reachable: true,
      kind: 'unknown',
      detail: 'HTTP 200：响应不是 JSON',
    });
  });

  it('网络错误（不可达）不抛错，按 reachable:false 返回并带原因', async () => {
    harness.fetchMock.mockRejectedValue(
      new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND team.example.com') }),
    );
    const result = await harness.host.probe({ url: URL_A });
    expect(result).toEqual({
      reachable: false,
      kind: 'unknown',
      detail: 'fetch failed（getaddrinfo ENOTFOUND team.example.com）',
    });
  });

  it('地址非法直接 INVALID_INPUT（不发起请求）', async () => {
    await expect(harness.host.probe({ url: 'ftp://x' })).rejects.toThrow();
    expect(harness.fetchMock).not.toHaveBeenCalled();
  });

  it('probe 不写状态文件（零副作用——登记仍由 add 负责）', async () => {
    harness.fetchMock.mockResolvedValue(jsonResponse(401, { error: 'unauthenticated' }));
    await harness.host.probe({ url: URL_A });
    const list = await harness.host.list();
    expect(list).toEqual([]);
    expect(harness.writeFileCalls).toEqual([]);
  });
});

// --- 跨实例 Bot 发现（listVisibleBots） --------------------------------------

async function waitForBotsListFrames(
  entries: Array<{ url: string; socket: FakeSocketHandle }>,
  urls: string[],
): Promise<Map<string, { i: string; m: string; a: unknown[] }>> {
  const found = new Map<string, { i: string; m: string; a: unknown[] }>();
  const deadline = Date.now() + 5000;
  for (;;) {
    for (const url of urls) {
      if (found.has(url)) continue;
      const frame = entries
        .filter((item) => item.url.startsWith(url))
        .map((entry) => botsListFrame(entry.socket))
        .find((candidate) => candidate !== undefined);
      if (frame !== undefined) found.set(url, frame);
    }
    if (found.size === urls.length) return found;
    if (Date.now() > deadline) throw new Error(`bots.list 请求未发送：${urls.join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('listVisibleBots（跨实例 Bot 发现）', () => {
  it('每次实时调各已启用已登录服务器的 bots.list；单服务器失败不阻塞其它来源；未启用 / 未登录跳过', async () => {
    const { serverHash: aHash } = await harness.host.add({ url: URL_A });
    const { serverHash: bHash } = await harness.host.add({ url: URL_B });
    const { serverHash: cHash } = await harness.host.add({ url: 'http://127.0.0.1:8644' });
    const { serverHash: dHash } = await harness.host.add({ url: 'http://127.0.0.1:8645' });
    await loginOk(harness, aHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await harness.host.rename({ serverHash: aHash, name: '团队A' });
    await loginOk(harness, bHash, { id: 'm2', displayName: 'Bob' }, 'bob');
    await harness.host.rename({ serverHash: bHash, name: '团队B' });
    // cHash：已登记但无 active 账号（未登录）→ 跳过；dHash：已登录但停用 → 跳过。
    await loginOk(harness, dHash, { id: 'm4', displayName: 'Dave' }, 'dave');
    await harness.host.setEnabled({ serverHash: dHash, enabled: false });
    void cHash;

    const promise = harness.host.listVisibleBots();
    const frames = await waitForBotsListFrames(harness.openLog, [URL_A, URL_B]);
    // 未登录 / 停用的服务器不应建立连接。
    expect(harness.openLog.some((e) => e.url.startsWith('http://127.0.0.1:8644'))).toBe(false);
    expect(harness.openLog.some((e) => e.url.startsWith('http://127.0.0.1:8645'))).toBe(false);
    expect(frames.get(URL_A)!.a).toEqual([]);
    expect(frames.get(URL_B)!.a).toEqual([]);

    const socketA = harness.openLog.find((e) => e.url.startsWith(URL_A))!.socket;
    const socketB = harness.openLog.find((e) => e.url.startsWith(URL_B))!.socket;
    socketA.handlers?.onText(
      JSON.stringify({
        t: 's',
        i: frames.get(URL_A)!.i,
        r: { bots: [teamBotFixture('bot_team_1', '团队甲', { kind: 'coding' })] },
      }),
    );
    // B 服务器返回错误（如某方法不可用）→ 降级为空，不影响 A。
    socketB.handlers?.onText(
      JSON.stringify({
        t: 's',
        i: frames.get(URL_B)!.i,
        e: { __kepcupError: true, code: 'INTERNAL', message: 'boom' },
      }),
    );
    const cards = await promise;
    expect(cards).toEqual([
      {
        id: 'bot_team_1',
        name: '团队甲',
        bio: '团队甲 简介',
        expertise: '专长',
        responsibilities: '职责',
        butler: false,
        source: '团队A',
        server: aHash,
      },
    ]);
  });

  it('未命名服务器回退显示地址；butler 角色保留；复用既有桥接连接（不重复握手）', async () => {
    const { serverHash } = await harness.host.add({ url: URL_A });
    await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
    await harness.host.connect({ serverHash });
    await flush();
    expect(harness.openLog).toHaveLength(1);

    const promise = harness.host.listVisibleBots();
    const frames = await waitForBotsListFrames(harness.openLog, [URL_A]);
    const socket = harness.openLog[0]!.socket;
    socket.handlers?.onText(
      JSON.stringify({
        t: 's',
        i: frames.get(URL_A)!.i,
        r: { bots: [teamBotFixture('bot_team_2', '管家Bot', { butler: true })] },
      }),
    );
    const cards = await promise;
    expect(cards).toEqual([
      {
        id: 'bot_team_2',
        name: '管家Bot',
        bio: '管家Bot 简介',
        expertise: '专长',
        responsibilities: '职责',
        butler: true,
        source: 'http://127.0.0.1:8643/',
        server: serverHash,
      },
    ]);
    expect(harness.openLog).toHaveLength(1);
  });

  it('上次 401 后重新登录：listVisibleBots 自动重建连接并返回可见 Bot', async () => {
    const h = createHarness({ openScript: ['reject401', 'ok'] });
    try {
      const { serverHash } = await h.host.add({ url: URL_A });
      await loginOk(h, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
      await h.host.connect({ serverHash });
      await flush();
      expect((await h.host.list())[0]!.status).toBe('unauthenticated');

      // 重新登录后（状态仍是 unauthenticated）：下一次 list_bots 自动重建连接。
      await loginOk(h, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
      const promise = h.host.listVisibleBots();
      const frames = await waitForBotsListFrames(h.openLog, [URL_A]);
      expect(h.openLog).toHaveLength(2);
      const socket = h.openLog[1]!.socket;
      socket.handlers?.onText(
        JSON.stringify({
          t: 's',
          i: frames.get(URL_A)!.i,
          r: { bots: [teamBotFixture('bot_team_3', '团队丙')] },
        }),
      );
      const cards = await promise;
      expect(cards.map((card) => card.id)).toEqual(['bot_team_3']);
    } finally {
      h.dispose();
    }
  });
});

// --- 跨实例委派（步骤 5/6：桌面主进程桥接） ---------------------------------------

const LOCAL_BOT_A = {
  id: 'bot_local_a',
  name: '本机甲',
  bio: '本机甲简介',
  expertise: '写作',
  responsibilities: '起草',
  butler: false,
};
const LOCAL_BOT_B = { ...LOCAL_BOT_A, id: 'bot_local_b', name: '本机乙' };

interface ServedFrame {
  method: string;
  input: unknown;
  i: string;
  socket: FakeSocketHandle;
}

type ServedReply = { r?: unknown; e?: unknown };

/** 在 fake socket 上装方法路由：主进程 request 帧按 method 自动回响应帧并记录。 */
function serveSocket(
  socket: FakeSocketHandle,
  routes: Record<string, (input: unknown, frame: ServedFrame) => ServedReply | undefined>,
  frames: ServedFrame[],
): void {
  const originalSend = socket.send;
  socket.send = (text: string) => {
    originalSend(text);
    let parsed: { t?: unknown; m?: unknown; a?: unknown; i?: unknown };
    try {
      parsed = JSON.parse(text) as typeof parsed;
    } catch {
      return;
    }
    if (parsed.t !== 'q' || typeof parsed.m !== 'string' || typeof parsed.i !== 'string') return;
    const frame: ServedFrame = {
      method: parsed.m,
      input: Array.isArray(parsed.a) ? parsed.a[0] : undefined,
      i: parsed.i,
      socket,
    };
    frames.push(frame);
    const route = routes[parsed.m];
    if (route === undefined) return;
    const reply = route(frame.input, frame);
    if (reply === undefined) return;
    queueMicrotask(() => socket.handlers?.onText(JSON.stringify({ t: 's', i: frame.i, ...reply })));
  };
}

function respondSocket(socket: FakeSocketHandle, i: string, reply: ServedReply): void {
  socket.handlers?.onText(JSON.stringify({ t: 's', i, ...reply }));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`waitFor 超时：${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** fake timers 版本的 waitFor：每次推进虚拟时钟 5ms 并刷微任务。 */
async function waitForFake(predicate: () => boolean, label: string, steps = 2000): Promise<void> {
  for (let i = 0; i < steps; i += 1) {
    if (predicate()) return;
    await vi.advanceTimersByTimeAsync(5);
  }
  throw new Error(`waitForFake 超时：${label}`);
}

interface RemoteFixture {
  harness: Harness;
  serverHash: string;
  platformCalls: Array<{ method: string; input: unknown }>;
  frames: ServedFrame[];
  logs: string[];
  socket(): FakeSocketHandle;
  reportFrames(): ServedFrame[];
  deliverEvent(socket: FakeSocketHandle, name: string, payload: unknown): void;
  close(): void;
}

async function setupRemote(
  options: {
    platform?: Record<string, (input: unknown) => unknown>;
    routes?: Record<string, (input: unknown, frame: ServedFrame) => ServedReply | undefined>;
  } = {},
): Promise<RemoteFixture> {
  const platformCalls: Array<{ method: string; input: unknown }> = [];
  const frames: ServedFrame[] = [];
  const logs: string[] = [];
  const routes: Record<string, (input: unknown, frame: ServedFrame) => ServedReply | undefined> = {
    'team.bots.localBots.report': () => ({ r: { ok: true } }),
    'team.bots.localDelegations.pending': () => ({ r: { active: [], cancelled: [] } }),
    'team.bots.localDelegations.report': () => ({ r: { ok: true } }),
    'team.bots.remoteDelegateStatus': () => ({ r: { delegations: [] } }),
    ...options.routes,
  };
  const harness = createHarness({
    log: (message) => {
      logs.push(message);
    },
    callPlatform: async (method, input) => {
      platformCalls.push({ method, input });
      const handler = options.platform?.[method];
      if (handler !== undefined) return handler(input);
      if (method === 'teamDelegation.localBots') return { bots: [LOCAL_BOT_A] };
      if (method === 'teamDelegation.inbound') {
        return { ok: true, delegationId: 'local_1', status: 'working' };
      }
      if (method === 'teamDelegation.update' || method === 'teamDelegation.inboundCancel') {
        return { ok: true };
      }
      if (method === 'teamMessage.inbound') return { ok: true };
      if (method === 'teamDelegation.pending') return { delegations: [] };
      throw new Error(`unexpected platform call: ${method}`);
    },
    onSocket: (socket) => {
      serveSocket(socket, routes, frames);
    },
  });
  const { serverHash } = await harness.host.add({ url: URL_A });
  await loginOk(harness, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
  return {
    harness,
    serverHash,
    platformCalls,
    frames,
    logs,
    socket: () => harness.openLog.at(-1)!.socket,
    reportFrames: () =>
      frames.filter((frame) => frame.method === 'team.bots.localDelegations.report'),
    deliverEvent: (socket, name, payload) => {
      socket.handlers?.onText(JSON.stringify({ m: name, a: [payload], t: 'q' }));
    },
    close: () => {
      harness.host.shutdown();
      harness.dispose();
    },
  };
}

/** 连接并等首次对账链（名册 → pending）走完。 */
async function connectAndReconcile(f: RemoteFixture): Promise<void> {
  await f.harness.host.connect({ serverHash: f.serverHash });
  await waitFor(
    () => f.frames.some((frame) => frame.method === 'team.bots.localDelegations.pending'),
    'pending 对账帧',
  );
  // 让对账链收尾（pending 应答后的收尾是微任务 + 少量 await）。
  await new Promise((resolve) => setTimeout(resolve, 20));
}

/** 连接并等首次对账链走完（fake timers 版本）。 */
async function connectAndReconcileFake(f: RemoteFixture): Promise<void> {
  const connecting = f.harness.host.connect({ serverHash: f.serverHash });
  await waitForFake(
    () => f.frames.some((frame) => frame.method === 'team.bots.localDelegations.pending'),
    'pending 对账帧（fake timers）',
  );
  await connecting;
  await vi.advanceTimersByTimeAsync(20);
}

describe('跨实例委派：本机名册上报（team.bots.localBots.report）', () => {
  it('connected 触发上报：revision=1、字段符合 schema、先名册后 pending 对账', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      expect(f.frames.slice(0, 2).map((frame) => frame.method)).toEqual([
        'team.bots.localBots.report',
        'team.bots.localDelegations.pending',
      ]);
      const roster = teamLocalBotsReportInputSchema.parse(f.frames[0]!.input);
      expect(roster.revision).toBe(1);
      expect(roster.bots).toEqual([LOCAL_BOT_A]);
      expect(typeof roster.deviceName).toBe('string');
      // 快照来自 core 平台方法 teamDelegation.localBots。
      // 入参 schema 是 z.void()：零参调用（input undefined）。
      expect(f.platformCalls[0]).toEqual({
        method: 'teamDelegation.localBots',
        input: undefined,
      });
    } finally {
      f.close();
    }
  });

  it('platform.localBotsChanged → debounce 500ms 重报；相同快照跳过；变更后 revision 递增', async () => {
    let snapshot = [LOCAL_BOT_A];
    const f = await setupRemote({
      platform: { 'teamDelegation.localBots': () => ({ bots: snapshot }) },
    });
    try {
      await connectAndReconcile(f);
      const reports = () =>
        f.frames.filter((frame) => frame.method === 'team.bots.localBots.report');
      expect(reports()).toHaveLength(1);

      // 快照未变：debounce 后跳过，不重发。
      f.harness.host.handleLocalBotsChanged();
      expect(reports()).toHaveLength(1); // debounce 期间不发
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(reports()).toHaveLength(1);

      // 快照变化：连续触发合并为一次，debounce 后重报且 revision 递增。
      snapshot = [LOCAL_BOT_A, LOCAL_BOT_B];
      f.harness.host.handleLocalBotsChanged();
      f.harness.host.handleLocalBotsChanged();
      await waitFor(() => reports().length === 2, '名册重报');
      const second = teamLocalBotsReportInputSchema.parse(reports()[1]!.input);
      expect(second.revision).toBe(2);
      expect(second.bots).toEqual([LOCAL_BOT_A, LOCAL_BOT_B]);
      await new Promise((resolve) => setTimeout(resolve, 650));
      expect(reports()).toHaveLength(2);
    } finally {
      f.close();
    }
  });

  it('名册上报失败不阻塞连接（状态仍 connected，后续对账照常）', async () => {
    const f = await setupRemote({
      routes: {
        'team.bots.localBots.report': () => ({
          e: { __kepcupError: true, code: 'INTERNAL', message: 'boom' },
        }),
      },
    });
    try {
      await connectAndReconcile(f);
      expect((await f.harness.host.list())[0]!.status).toBe('connected');
      expect(
        f.frames.filter((frame) => frame.method === 'team.bots.localBots.report'),
      ).toHaveLength(1);
      expect(f.frames.some((frame) => frame.method === 'team.bots.localDelegations.pending')).toBe(
        true,
      );
    } finally {
      f.close();
    }
  });

  it('旧团队端拒绝 group（INVALID_INPUT）：去 group 重试一次并记住降级；重连后重置再试', async () => {
    const withGroupA = { ...LOCAL_BOT_A, group: '研发' };
    const withGroupB = { ...LOCAL_BOT_B, group: '运营' };
    let snapshot = [withGroupA];
    let rejected = 0;
    const f = await setupRemote({
      platform: { 'teamDelegation.localBots': () => ({ bots: snapshot }) },
      routes: {
        'team.bots.localBots.report': (input) => {
          const bots = (input as { bots?: Array<{ group?: string }> } | undefined)?.bots ?? [];
          if (bots.some((bot) => bot.group !== undefined)) {
            rejected += 1;
            return { e: { __kepcupError: true, code: 'INVALID_INPUT', message: 'Invalid input' } };
          }
          return { r: { ok: true } };
        },
      },
    });
    try {
      await connectAndReconcile(f);
      const reports = () =>
        f.frames
          .filter((frame) => frame.method === 'team.bots.localBots.report')
          .map((frame) => teamLocalBotsReportInputSchema.parse(frame.input));
      // 首次带 group 被拒 → 同 revision 去掉 group 重试成功。
      expect(rejected).toBe(1);
      expect(reports()).toHaveLength(2);
      expect(reports()[0]!.bots[0]).toMatchObject({ id: LOCAL_BOT_A.id, group: '研发' });
      expect(reports()[1]!.bots[0]).not.toHaveProperty('group');
      expect(reports()[1]!.revision).toBe(reports()[0]!.revision);

      // 已记住降级：后续快照变化直接发无 group 名册，不再触发 INVALID_INPUT。
      snapshot = [withGroupA, withGroupB];
      f.harness.host.handleLocalBotsChanged();
      await waitFor(
        () =>
          f.frames.filter((frame) => frame.method === 'team.bots.localBots.report').length === 3,
        '降级后的名册重报',
      );
      expect(rejected).toBe(1);
      expect(reports()[2]!.bots.map((bot) => bot.id)).toEqual([LOCAL_BOT_A.id, LOCAL_BOT_B.id]);
      for (const bot of reports()[2]!.bots) expect(bot).not.toHaveProperty('group');

      // 断开重连后重置降级标记：先带 group 试一次，被拒后再降级重试。
      await f.harness.host.disconnect({ serverHash: f.serverHash });
      await connectAndReconcile(f);
      expect(rejected).toBe(2);
      expect(reports()).toHaveLength(5);
      expect(reports()[3]!.bots[0]).toMatchObject({ group: '研发' });
      expect(reports()[4]!.bots[0]).not.toHaveProperty('group');
    } finally {
      f.close();
    }
  });
});

describe('跨实例委派：团队事件分发', () => {
  it('team.localDelegation request → teamDelegation.inbound（字段对齐；末态 working 不回传）', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_1',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        fromConversationId: 'conv_team',
        task: '整理周报',
        intent: 'request',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.inbound'),
        'inbound 调用',
      );
      const inbound = f.platformCalls.filter((call) => call.method === 'teamDelegation.inbound');
      expect(inbound).toHaveLength(1);
      expect(inbound[0]!.input).toEqual({
        serverHash: f.serverHash,
        requestId: 'req_1',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        fromConversationId: 'conv_team',
        task: '整理周报',
        intent: 'request',
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.reportFrames()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('team.localMessage → teamMessage.inbound（字段对齐）；成员不匹配 / 非法载荷丢弃', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localMessage', {
        memberId: 'm1',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        message: '对齐一下',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamMessage.inbound'),
        'inbound message 调用',
      );
      const calls = f.platformCalls.filter((call) => call.method === 'teamMessage.inbound');
      expect(calls).toHaveLength(1);
      expect(calls[0]!.input).toEqual({
        serverHash: f.serverHash,
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        message: '对齐一下',
      });
      // 成员不匹配：丢弃。
      f.deliverEvent(f.socket(), 'team.localMessage', {
        memberId: 'm2',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        message: '越权',
      });
      // 载荷非法（空 message）：bridge schema 直接丢弃，不进 core。
      f.deliverEvent(f.socket(), 'team.localMessage', {
        memberId: 'm1',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        message: '',
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.platformCalls.filter((call) => call.method === 'teamMessage.inbound')).toHaveLength(
        1,
      );
    } finally {
      f.close();
    }
  });

  it('request 入站返回终态 → 回传 report（含 localDelegationId / 完整 resultExcerpt）', async () => {
    const longResult = `已完成 ${'长'.repeat(3000)}`;
    const f = await setupRemote({
      platform: {
        'teamDelegation.inbound': () => ({
          ok: true,
          delegationId: 'local_9',
          status: 'completed',
          resultExcerpt: longResult,
        }),
      },
    });
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_2',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      await waitFor(() => f.reportFrames().length === 1, '终态回传');
      expect(f.reportFrames()[0]!.input).toEqual({
        requestId: 'req_2',
        status: 'completed',
        localDelegationId: 'local_9',
        resultExcerpt: longResult,
      });
    } finally {
      f.close();
    }
  });

  it('request 入站失败（core 拒绝）→ 回传 failed + errorText', async () => {
    const f = await setupRemote({
      platform: {
        'teamDelegation.inbound': () => {
          throw new AppError('NOT_FOUND', '员工 bot_missing 不存在或已删除');
        },
      },
    });
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_3',
        targetBotId: 'bot_missing',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      await waitFor(() => f.reportFrames().length === 1, '失败回传');
      expect(f.reportFrames()[0]!.input).toEqual({
        requestId: 'req_3',
        status: 'failed',
        errorText: '员工 bot_missing 不存在或已删除',
      });
    } finally {
      f.close();
    }
  });

  it('request 入站遇 core 平台端口不可用 → 不回报 failed（留待重连对账）', async () => {
    const f = await setupRemote({
      platform: {
        'teamDelegation.inbound': () => {
          throw new Error('core platform port not connected');
        },
      },
    });
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_core_down',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.inbound'),
        'inbound 调用',
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(f.reportFrames()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('team.localDelegation cancel → inboundCancel + 回传 cancelled ack', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'cancel',
        requestId: 'req_4',
        reason: '用户取消',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.inboundCancel'),
        'inboundCancel 调用',
      );
      expect(
        f.platformCalls.filter((call) => call.method === 'teamDelegation.inboundCancel'),
      ).toEqual([
        {
          method: 'teamDelegation.inboundCancel',
          input: { serverHash: f.serverHash, requestId: 'req_4', reason: '用户取消' },
        },
      ]);
      await waitFor(() => f.reportFrames().length === 1, '取消 ack');
      expect(f.reportFrames()[0]!.input).toEqual({
        requestId: 'req_4',
        status: 'cancelled',
        errorText: '用户取消',
      });
    } finally {
      f.close();
    }
  });

  it('team.remoteDelegation → teamDelegation.update（字段对齐、完整透传不截断）', async () => {
    const longResult = `团队侧结果 ${'长'.repeat(3000)}`;
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.remoteDelegation', {
        memberId: 'm1',
        requestId: 'dlg_1',
        status: 'completed',
        resultExcerpt: longResult,
        remoteRecordId: 'rec_1',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.update'),
        'update 调用',
      );
      expect(f.platformCalls.filter((call) => call.method === 'teamDelegation.update')).toEqual([
        {
          method: 'teamDelegation.update',
          input: {
            serverHash: f.serverHash,
            requestId: 'dlg_1',
            status: 'completed',
            resultExcerpt: longResult,
            remoteRecordId: 'rec_1',
          },
        },
      ]);
      expect(f.reportFrames()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('memberId 与当前 active 成员不一致 → 丢弃（不调 core、不回传）', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm2',
        kind: 'request',
        requestId: 'req_other',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      f.deliverEvent(f.socket(), 'team.remoteDelegation', {
        memberId: 'm2',
        requestId: 'dlg_other',
        status: 'completed',
      });
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(f.platformCalls.some((call) => call.method === 'teamDelegation.inbound')).toBe(false);
      expect(f.platformCalls.some((call) => call.method === 'teamDelegation.update')).toBe(false);
      expect(f.reportFrames()).toEqual([]);
    } finally {
      f.close();
    }
  });
});

describe('跨实例委派：回传 outbox（platform.teamDelegation → localDelegations.report）', () => {
  it('platform.teamDelegation → 立即回传 report；成功后移除（不再重试）', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_out_1',
        status: 'completed',
        localDelegationId: 'local_1',
        resultExcerpt: '完成',
      });
      await waitFor(() => f.reportFrames().length === 1, 'report 帧');
      expect(f.reportFrames()[0]!.input).toEqual({
        requestId: 'req_out_1',
        status: 'completed',
        localDelegationId: 'local_1',
        resultExcerpt: '完成',
      });
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(f.reportFrames()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('同 requestId 合并最新：在途期间的新状态在首次成功后补发最新一份', async () => {
    let firstFrame: ServedFrame | undefined;
    const f = await setupRemote({
      routes: {
        'team.bots.localDelegations.report': (_input, frame) => {
          if (firstFrame === undefined) {
            firstFrame = frame;
            return undefined; // 首次不回（在途）
          }
          return { r: { ok: true } };
        },
      },
    });
    try {
      await connectAndReconcile(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_m',
        status: 'working',
      });
      await waitFor(() => firstFrame !== undefined, '首次 report 帧');
      // 在途期间同一 requestId 更新为终态：只更新 outbox，不并发再发。
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_m',
        status: 'completed',
        resultExcerpt: '好了',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.reportFrames()).toHaveLength(1);
      respondSocket(firstFrame!.socket, firstFrame!.i, { r: { ok: true } });
      await waitFor(() => f.reportFrames().length === 2, '补发最新');
      expect(f.reportFrames()[1]!.input).toEqual({
        requestId: 'req_m',
        status: 'completed',
        resultExcerpt: '好了',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(f.reportFrames()).toHaveLength(2);
    } finally {
      f.close();
    }
  });

  it('离线期间的回传留在 outbox，重连后冲刷', async () => {
    let failReport = true;
    const f = await setupRemote({
      routes: {
        'team.bots.localDelegations.report': () =>
          failReport
            ? { e: { __kepcupError: true, code: 'INTERNAL', message: 'offline' } }
            : { r: { ok: true } },
      },
    });
    try {
      await connectAndReconcile(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_off',
        status: 'working',
      });
      await waitFor(() => f.reportFrames().length === 1, '首次失败');
      // 模拟断线（重连退避 1s）；离线期间不丢 outbox。
      f.socket().handlers?.onClose(1006, '');
      failReport = false;
      await waitFor(
        () => f.harness.openLog.length === 2 && f.reportFrames().length >= 2,
        '重连后冲刷',
        6000,
      );
      expect(f.reportFrames().at(-1)!.input).toEqual({ requestId: 'req_off', status: 'working' });
      expect(f.reportFrames().at(-1)!.socket).toBe(f.socket());
      await new Promise((resolve) => setTimeout(resolve, 1200));
      expect(f.reportFrames()).toHaveLength(2);
    } finally {
      f.close();
    }
  });

  it('重连对账：pending active 逐条幂等接入（终态补 report）；cancelled 走 inboundCancel + cancelled ack', async () => {
    const f = await setupRemote({
      routes: {
        'team.bots.localDelegations.pending': () => ({
          r: {
            active: [
              {
                requestId: 'req_a',
                targetBotId: 'bot_local_a',
                fromBotId: 'bot_team',
                fromBotName: '团队甲',
                task: '任务A',
                intent: 'request',
                status: 'working',
                createdAt: 1,
                updatedAt: 2,
              },
              {
                requestId: 'req_b',
                targetBotId: 'bot_local_a',
                fromBotId: 'bot_team',
                fromBotName: '团队甲',
                fromConversationId: 'conv_team',
                task: '任务B',
                intent: 'question',
                status: 'working',
              },
            ],
            cancelled: [{ requestId: 'req_c', reason: '用户取消' }],
          },
        }),
      },
      platform: {
        'teamDelegation.inbound': (input) => {
          if ((input as { requestId: string }).requestId === 'req_a') {
            return { ok: true, delegationId: 'local_a', status: 'working' };
          }
          return {
            ok: true,
            delegationId: 'local_b',
            status: 'completed',
            resultExcerpt: 'B 的结果',
          };
        },
      },
    });
    try {
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(
        () =>
          f.frames.some(
            (frame) =>
              frame.method === 'team.bots.localDelegations.report' &&
              (frame.input as { requestId?: string }).requestId === 'req_c',
          ),
        'cancelled ack',
      );
      // 帧序：名册 → pending → 逐条回传。
      expect(f.frames.slice(0, 2).map((frame) => frame.method)).toEqual([
        'team.bots.localBots.report',
        'team.bots.localDelegations.pending',
      ]);
      const inbound = f.platformCalls.filter((call) => call.method === 'teamDelegation.inbound');
      expect(inbound.map((call) => (call.input as { requestId: string }).requestId)).toEqual([
        'req_a',
        'req_b',
      ]);
      // 入站字段剥离 pending 的 status / createdAt / updatedAt（strict schema）。
      expect(inbound[0]!.input).toEqual({
        serverHash: f.serverHash,
        requestId: 'req_a',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '任务A',
        intent: 'request',
      });
      expect(inbound[1]!.input).toEqual({
        serverHash: f.serverHash,
        requestId: 'req_b',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        fromConversationId: 'conv_team',
        task: '任务B',
        intent: 'question',
      });
      expect(
        f.platformCalls.filter((call) => call.method === 'teamDelegation.inboundCancel'),
      ).toEqual([
        {
          method: 'teamDelegation.inboundCancel',
          input: { serverHash: f.serverHash, requestId: 'req_c', reason: '用户取消' },
        },
      ]);
      await waitFor(
        () =>
          f
            .reportFrames()
            .some((frame) => (frame.input as { requestId: string }).requestId === 'req_b'),
        'req_b 终态补报',
      );
      const reportInputs = f.reportFrames().map((frame) => frame.input);
      expect(reportInputs).toContainEqual({
        requestId: 'req_b',
        status: 'completed',
        localDelegationId: 'local_b',
        resultExcerpt: 'B 的结果',
      });
      expect(reportInputs).toContainEqual({
        requestId: 'req_c',
        status: 'cancelled',
        errorText: '用户取消',
      });
      // working 的 req_a 不回传。
      expect(
        reportInputs.some((input) => (input as { requestId: string }).requestId === 'req_a'),
      ).toBe(false);
    } finally {
      f.close();
    }
  });
});

describe('跨实例委派：端口 B 转发成员 RPC', () => {
  const DELEGATE_INPUT = {
    botId: 'bot_team',
    task: '帮我整理',
    intent: 'request' as const,
    from: { botId: 'bot_a', name: '本机甲', conversationId: 'conv_a' },
    requestId: 'dlg_r1',
  };

  it('remoteDelegate → team.bots.remoteDelegate 并解析输出；未登记服务器 NOT_FOUND', async () => {
    const f = await setupRemote({
      routes: {
        'team.bots.remoteDelegate': (input) => ({
          r: {
            delegationId: (input as { requestId: string }).requestId,
            status: 'working',
            botName: '团队甲',
          },
        }),
      },
    });
    try {
      await connectAndReconcile(f);
      const out = await f.harness.host.remoteDelegate({
        server: f.serverHash,
        ...DELEGATE_INPUT,
      });
      expect(out).toEqual({
        delegationId: 'dlg_r1',
        status: 'working',
        botName: '团队甲',
      });
      const call = f.frames.find((frame) => frame.method === 'team.bots.remoteDelegate');
      expect(call?.input).toEqual(DELEGATE_INPUT);
      await expect(
        f.harness.host.remoteDelegate({ server: 'deadbeefdeadbeef', ...DELEGATE_INPUT }),
      ).rejects.toThrow(/NOT_FOUND/);
    } finally {
      f.close();
    }
  });

  it('remoteMessageBot → team.bots.remoteMessage 并解析输出；未登记服务器 NOT_FOUND', async () => {
    const f = await setupRemote({
      routes: {
        'team.bots.remoteMessage': () => ({ r: { ok: true, botName: '团队甲' } }),
      },
    });
    try {
      await connectAndReconcile(f);
      const input = {
        server: f.serverHash,
        botId: 'bot_team',
        message: '对齐一下',
        from: { botId: 'bot_a', name: '本机甲' },
      };
      await expect(f.harness.host.remoteMessageBot(input)).resolves.toEqual({ botName: '团队甲' });
      const call = f.frames.find((frame) => frame.method === 'team.bots.remoteMessage');
      expect(call?.input).toEqual({
        botId: 'bot_team',
        message: '对齐一下',
        from: { botId: 'bot_a', name: '本机甲' },
      });
      await expect(
        f.harness.host.remoteMessageBot({ ...input, server: 'deadbeefdeadbeef' }),
      ).rejects.toThrow(/NOT_FOUND/);
    } finally {
      f.close();
    }
  });

  it('cancelRemoteDelegation / remoteDelegateStatus 映射成员 RPC 与输出', async () => {
    const f = await setupRemote({
      routes: {
        'team.bots.remoteDelegateCancel': () => ({ r: { ok: true } }),
        'team.bots.remoteDelegateStatus': () => ({
          r: { delegations: [{ delegationId: 'd1', status: 'completed', resultExcerpt: 'ok' }] },
        }),
      },
    });
    try {
      await connectAndReconcile(f);
      await f.harness.host.cancelRemoteDelegation({ server: f.serverHash, delegationId: 'd1' });
      expect(
        f.frames.find((frame) => frame.method === 'team.bots.remoteDelegateCancel')?.input,
      ).toEqual({ delegationId: 'd1' });
      const status = await f.harness.host.remoteDelegateStatus({
        server: f.serverHash,
        delegationIds: ['d1'],
      });
      expect(status).toEqual({
        delegations: [{ delegationId: 'd1', status: 'completed', resultExcerpt: 'ok' }],
      });
      expect(
        f.frames.find((frame) => frame.method === 'team.bots.remoteDelegateStatus')?.input,
      ).toEqual({ delegationIds: ['d1'] });
    } finally {
      f.close();
    }
  });

  it('团队端错误码透传（JSON 错误约定保留 code / message）', async () => {
    const f = await setupRemote({
      routes: {
        'team.bots.remoteDelegate': () => ({
          e: { __kepcupError: true, code: 'FORBIDDEN', message: '该员工对你不可见' },
        }),
      },
    });
    try {
      await connectAndReconcile(f);
      let caught: unknown;
      try {
        await f.harness.host.remoteDelegate({ server: f.serverHash, ...DELEGATE_INPUT });
      } catch (error) {
        caught = error;
      }
      expect(JSON.parse((caught as Error).message)).toEqual({
        code: 'FORBIDDEN',
        message: '该员工对你不可见',
      });
    } finally {
      f.close();
    }
  });
});

describe('跨实例委派：正向委派重连对账（teamDelegation.pending → remoteDelegateStatus → update）', () => {
  it('connected 后查状态并回写终态；响应缺失的 id 按 failed 上报', async () => {
    let serverHash = '';
    const f = await setupRemote({
      platform: {
        'teamDelegation.pending': () => ({
          delegations: [
            { id: 'dlg_1', remoteDelegationId: 'dlg_1', serverHash, status: 'working' },
            { id: 'dlg_2', remoteDelegationId: 'dlg_2', serverHash, status: 'working' },
          ],
        }),
      },
      routes: {
        'team.bots.remoteDelegateStatus': (input) => {
          const ids = (input as { delegationIds: string[] }).delegationIds;
          return {
            r: {
              delegations: ids
                .filter((id) => id === 'dlg_1')
                .map(() => ({
                  delegationId: 'dlg_1',
                  status: 'completed',
                  resultExcerpt: '对账补达',
                })),
            },
          };
        },
      },
    });
    serverHash = f.serverHash;
    try {
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(
        () =>
          f.platformCalls.filter((call) => call.method === 'teamDelegation.update').length === 2,
        '两条 update 回写',
      );
      const statusFrame = f.frames.find(
        (frame) => frame.method === 'team.bots.remoteDelegateStatus',
      );
      expect(statusFrame?.input).toEqual({ delegationIds: ['dlg_1', 'dlg_2'] });
      const updates = f.platformCalls.filter((call) => call.method === 'teamDelegation.update');
      expect(updates.map((call) => call.input)).toEqual([
        {
          serverHash: f.serverHash,
          requestId: 'dlg_1',
          status: 'completed',
          resultExcerpt: '对账补达',
        },
        {
          serverHash: f.serverHash,
          requestId: 'dlg_2',
          status: 'failed',
          errorText: '团队服务器未返回该委派的状态',
        },
      ]);
    } finally {
      f.close();
    }
  });

  it('断线重连后补达丢失的终态（重连对账回写 completed）', async () => {
    vi.useFakeTimers();
    let pendingItems: Array<Record<string, unknown>> = [];
    const f = await setupRemote({
      platform: { 'teamDelegation.pending': () => ({ delegations: pendingItems }) },
      routes: {
        'team.bots.remoteDelegateStatus': () => ({
          r: {
            delegations: [
              { delegationId: 'dlg_lost', status: 'completed', resultExcerpt: '重连补达' },
            ],
          },
        }),
      },
    });
    try {
      await connectAndReconcileFake(f);
      expect(f.platformCalls.filter((call) => call.method === 'teamDelegation.update')).toEqual([]);
      pendingItems = [
        {
          id: 'dlg_lost',
          remoteDelegationId: 'dlg_lost',
          serverHash: f.serverHash,
          status: 'working',
        },
      ];
      f.socket().handlers?.onClose(1006, '');
      await vi.advanceTimersByTimeAsync(1_000);
      await waitForFake(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.update'),
        '重连补达 update',
      );
      expect(f.platformCalls.filter((call) => call.method === 'teamDelegation.update')).toEqual([
        {
          method: 'teamDelegation.update',
          input: {
            serverHash: f.serverHash,
            requestId: 'dlg_lost',
            status: 'completed',
            resultExcerpt: '重连补达',
          },
        },
      ]);
      expect(f.harness.openLog).toHaveLength(2);
    } finally {
      f.close();
      vi.useRealTimers();
    }
  });

  it('每批 ≤50 分组查询团队端状态', async () => {
    let serverHash = '';
    const items = Array.from({ length: 51 }, (_, index) => ({
      id: `dlg_${index + 1}`,
      remoteDelegationId: `dlg_${index + 1}`,
      status: 'working',
    }));
    const f = await setupRemote({
      platform: {
        'teamDelegation.pending': () => ({
          delegations: items.map((item) => ({ ...item, serverHash })),
        }),
      },
    });
    serverHash = f.serverHash;
    try {
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(
        () =>
          f.platformCalls.filter((call) => call.method === 'teamDelegation.update').length === 51,
        '51 条 update 回写',
      );
      const statusFrames = f.frames.filter(
        (frame) => frame.method === 'team.bots.remoteDelegateStatus',
      );
      expect(
        statusFrames.map(
          (frame) => (frame.input as { delegationIds: string[] }).delegationIds.length,
        ),
      ).toEqual([50, 1]);
      expect(
        statusFrames.map((frame) => (frame.input as { delegationIds: string[] }).delegationIds[0]),
      ).toEqual(['dlg_1', 'dlg_51']);
    } finally {
      f.close();
    }
  });

  it('正向对账在途遇 disconnect（epoch 失效）后不再查状态 / 不再回写 core', async () => {
    let resolvePending!: (value: unknown) => void;
    const pendingPromise = new Promise((resolve) => {
      resolvePending = resolve;
    });
    const f = await setupRemote({
      platform: { 'teamDelegation.pending': () => pendingPromise },
    });
    try {
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.pending'),
        '正向 pending 调用',
      );
      await f.harness.host.disconnect({ serverHash: f.serverHash });
      resolvePending({
        delegations: [
          { id: 'dlg_x', remoteDelegationId: 'dlg_x', serverHash: f.serverHash, status: 'working' },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.frames.some((frame) => frame.method === 'team.bots.remoteDelegateStatus')).toBe(
        false,
      );
      expect(f.platformCalls.some((call) => call.method === 'teamDelegation.update')).toBe(false);
    } finally {
      f.close();
    }
  });

  it('正向对账在途遇 remove（epoch 失效）后不再查状态 / 不再回写 core', async () => {
    let resolvePending!: (value: unknown) => void;
    const pendingPromise = new Promise((resolve) => {
      resolvePending = resolve;
    });
    const f = await setupRemote({
      platform: { 'teamDelegation.pending': () => pendingPromise },
    });
    try {
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.pending'),
        '正向 pending 调用',
      );
      await f.harness.host.remove({ serverHash: f.serverHash });
      resolvePending({
        delegations: [
          { id: 'dlg_x', remoteDelegationId: 'dlg_x', serverHash: f.serverHash, status: 'working' },
        ],
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.frames.some((frame) => frame.method === 'team.bots.remoteDelegateStatus')).toBe(
        false,
      );
      expect(f.platformCalls.some((call) => call.method === 'teamDelegation.update')).toBe(false);
    } finally {
      f.close();
    }
  });

  it('core 重启就绪（handleCoreReady）：已连接服务器重新执行名册 + 反向/正向对账', async () => {
    let serverHash = '';
    const f = await setupRemote({
      platform: {
        'teamDelegation.pending': () => ({
          delegations: [
            { id: 'dlg_core', remoteDelegationId: 'dlg_core', serverHash, status: 'working' },
          ],
        }),
      },
      routes: {
        'team.bots.remoteDelegateStatus': () => ({
          r: { delegations: [{ delegationId: 'dlg_core', status: 'working' }] },
        }),
      },
    });
    serverHash = f.serverHash;
    try {
      await connectAndReconcile(f);
      await waitFor(
        () =>
          f.platformCalls.filter((call) => call.method === 'teamDelegation.update').length === 1,
        '首次对账 update',
      );
      f.harness.host.handleCoreReady();
      await waitFor(
        () =>
          f.platformCalls.filter((call) => call.method === 'teamDelegation.update').length === 2,
        'handleCoreReady 后再对账',
      );
      expect(
        f.platformCalls.filter((call) => call.method === 'teamDelegation.localBots'),
      ).toHaveLength(2);
      expect(
        f.platformCalls.filter((call) => call.method === 'teamDelegation.pending'),
      ).toHaveLength(2);
      expect(
        f.frames.filter((frame) => frame.method === 'team.bots.localBots.report'),
      ).toHaveLength(2);
      expect(
        f.frames.filter((frame) => frame.method === 'team.bots.localDelegations.pending'),
      ).toHaveLength(2);
    } finally {
      f.close();
    }
  });
});

describe('跨实例委派：outbox 错误分级 / 重试上限 / 单调性', () => {
  it('永久错误（FORBIDDEN / INVALID_INPUT / NOT_FOUND）直接丢弃，不再定时重试', async () => {
    vi.useFakeTimers();
    for (const code of ['FORBIDDEN', 'INVALID_INPUT', 'NOT_FOUND']) {
      const f = await setupRemote({
        routes: {
          'team.bots.localDelegations.report': () => ({
            e: { __kepcupError: true, code, message: 'rejected' },
          }),
        },
      });
      try {
        await connectAndReconcileFake(f);
        f.harness.host.handlePlatformTeamDelegation({
          serverHash: f.serverHash,
          requestId: `req_${code}`,
          status: 'completed',
          resultExcerpt: '完成',
        });
        await waitForFake(() => f.reportFrames().length === 1, '首次回传（被永久拒绝）');
        await vi.advanceTimersByTimeAsync(120_000);
        expect(f.reportFrames()).toHaveLength(1);
      } finally {
        f.close();
      }
    }
    vi.useRealTimers();
  });

  it('瞬态错误按退避重试最多 10 次；耗尽后停止定时重试，重连后重新冲刷成功', async () => {
    vi.useFakeTimers();
    let fail = true;
    const f = await setupRemote({
      routes: {
        'team.bots.localDelegations.report': () =>
          fail
            ? { e: { __kepcupError: true, code: 'INTERNAL', message: 'boom' } }
            : { r: { ok: true } },
      },
    });
    try {
      await connectAndReconcileFake(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_retry',
        status: 'working',
      });
      // 首次 + 10 次定时重试 = 11 帧（退避 1s + 2s + 5s×8 = 43s）。
      await vi.advanceTimersByTimeAsync(50_000);
      expect(f.reportFrames()).toHaveLength(11);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(f.reportFrames()).toHaveLength(11);
      // 重连：重置重试预算并冲刷成功。
      fail = false;
      f.socket().handlers?.onClose(1006, '');
      await vi.advanceTimersByTimeAsync(1_000);
      await waitForFake(() => f.reportFrames().length >= 12, '重连后冲刷');
      expect(f.reportFrames().at(-1)!.input).toEqual({
        requestId: 'req_retry',
        status: 'working',
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(f.reportFrames()).toHaveLength(12);
    } finally {
      f.close();
      vi.useRealTimers();
    }
  });

  it('#enqueueReport 单调性：终态后忽略非终态覆盖；终态→终态按最新覆盖', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_mono',
        status: 'completed',
        resultExcerpt: '完成',
      });
      await waitFor(() => f.reportFrames().length === 1, '终态回传');
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_mono',
        status: 'working',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(f.reportFrames()).toHaveLength(1);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_mono',
        status: 'failed',
        errorText: '后续失败',
      });
      await waitFor(() => f.reportFrames().length === 2, '同终态覆盖');
      expect(f.reportFrames()[1]!.input).toEqual({
        requestId: 'req_mono',
        status: 'failed',
        errorText: '后续失败',
      });
    } finally {
      f.close();
    }
  });
});

describe('跨实例委派：换账号 / 超时 / epoch 与清理', () => {
  it('反向入站 await 期间换账号：放弃回传（旧成员终态不用新成员 token 发送）', async () => {
    let resolveInbound!: (value: unknown) => void;
    const inboundPromise = new Promise((resolve) => {
      resolveInbound = resolve;
    });
    const f = await setupRemote({
      platform: { 'teamDelegation.inbound': () => inboundPromise },
    });
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_switch',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.inbound'),
        'inbound 调用',
      );
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm2' });
      resolveInbound({
        ok: true,
        delegationId: 'local_sw',
        status: 'completed',
        resultExcerpt: '好了',
      });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(f.reportFrames()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('串行链里 core 平台调用超时（30s）：不阻塞后续 pending 对账', async () => {
    vi.useFakeTimers();
    let rosterCalls = 0;
    const f = await setupRemote({
      platform: {
        'teamDelegation.localBots': () => {
          rosterCalls += 1;
          return new Promise(() => {});
        },
      },
    });
    try {
      await f.harness.host.connect({ serverHash: f.serverHash });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(rosterCalls).toBe(1);
      expect(f.frames.some((frame) => frame.method === 'team.bots.localDelegations.pending')).toBe(
        false,
      );
      await vi.advanceTimersByTimeAsync(20_000);
      await waitForFake(
        () => f.frames.some((frame) => frame.method === 'team.bots.localDelegations.pending'),
        '超时后继续 pending 对账',
      );
      expect(f.platformCalls.some((call) => call.method === 'teamDelegation.pending')).toBe(true);
      expect(f.frames.some((frame) => frame.method === 'team.bots.localBots.report')).toBe(false);
    } finally {
      f.close();
      vi.useRealTimers();
    }
  });

  it('在途名册上报遇 disconnect（epoch 失效）后不再发帧', async () => {
    let resolveSnapshot!: (value: unknown) => void;
    const snapshotPromise = new Promise((resolve) => {
      resolveSnapshot = resolve;
    });
    const f = await setupRemote({
      platform: { 'teamDelegation.localBots': () => snapshotPromise },
    });
    try {
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.localBots'),
        'localBots 调用',
      );
      await f.harness.host.disconnect({ serverHash: f.serverHash });
      resolveSnapshot({ bots: [LOCAL_BOT_A] });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.frames.some((frame) => frame.method === 'team.bots.localBots.report')).toBe(false);
    } finally {
      f.close();
    }
  });

  it('在途名册上报遇 switchAccount（epoch 失效）后旧成员快照不再发帧', async () => {
    const resolvers: Array<(value: unknown) => void> = [];
    const f = await setupRemote({
      platform: {
        'teamDelegation.localBots': () =>
          new Promise((resolve) => {
            resolvers.push(resolve);
          }),
      },
    });
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(() => resolvers.length === 1, 'm1 名册快照调用');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm2' });
      // 旧成员的在途快照返回：epoch 已推进，放弃该快照（不发帧）。
      resolvers[0]!({ bots: [LOCAL_BOT_A] });
      await waitFor(() => resolvers.length === 2, 'm2 名册快照调用');
      await new Promise((resolve) => setTimeout(resolve, 40));
      const reportsBefore = f.frames.filter(
        (frame) => frame.method === 'team.bots.localBots.report',
      );
      expect(reportsBefore).toHaveLength(0);
      resolvers[1]!({ bots: [LOCAL_BOT_B] });
      await waitFor(
        () => f.frames.some((frame) => frame.method === 'team.bots.localBots.report'),
        'm2 名册上报',
      );
      const roster = teamLocalBotsReportInputSchema.parse(
        f.frames.find((frame) => frame.method === 'team.bots.localBots.report')!.input,
      );
      expect(roster.bots).toEqual([LOCAL_BOT_B]);
    } finally {
      f.close();
    }
  });

  it('shutdown 清 outbox 定时器与远程状态：重试不再触发', async () => {
    vi.useFakeTimers();
    const f = await setupRemote({
      routes: {
        'team.bots.localDelegations.report': () => ({
          e: { __kepcupError: true, code: 'INTERNAL', message: 'boom' },
        }),
      },
    });
    try {
      await connectAndReconcileFake(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_shutdown',
        status: 'working',
      });
      await waitForFake(() => f.reportFrames().length === 1, '首次失败');
      f.harness.host.shutdown();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.reportFrames()).toHaveLength(1);
    } finally {
      f.close();
      vi.useRealTimers();
    }
  });

  it('disconnect 清该服务器的 outbox 与定时器：重连后不再冲刷旧回传', async () => {
    vi.useFakeTimers();
    const f = await setupRemote({
      routes: {
        'team.bots.localDelegations.report': () => ({
          e: { __kepcupError: true, code: 'INTERNAL', message: 'boom' },
        }),
      },
    });
    try {
      await connectAndReconcileFake(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_disc',
        status: 'working',
      });
      await waitForFake(() => f.reportFrames().length === 1, '首次失败');
      await f.harness.host.disconnect({ serverHash: f.serverHash });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(f.reportFrames()).toHaveLength(1);
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitForFake(
        () => f.frames.some((frame) => frame.method === 'team.bots.localBots.report'),
        '重连名册上报',
      );
      await vi.advanceTimersByTimeAsync(1_000);
      expect(f.reportFrames()).toHaveLength(1);
    } finally {
      f.close();
      vi.useRealTimers();
    }
  });
});

describe('跨实例委派：remoteDelegate 连接与超时分支', () => {
  const DELEGATE_INPUT = {
    botId: 'bot_team',
    task: '帮我整理',
    intent: 'request' as const,
    from: { botId: 'bot_a', name: '本机甲', conversationId: 'conv_a' },
    requestId: 'dlg_branch',
  };

  it('桥未连接时自动 connect 后发送成员 RPC', async () => {
    const f = await setupRemote({
      routes: {
        'team.bots.remoteDelegate': (input) => ({
          r: {
            delegationId: (input as { requestId: string }).requestId,
            status: 'working',
            botName: '团队甲',
          },
        }),
      },
    });
    try {
      const out = await f.harness.host.remoteDelegate({
        server: f.serverHash,
        ...DELEGATE_INPUT,
      });
      expect(out).toEqual({ delegationId: 'dlg_branch', status: 'working', botName: '团队甲' });
      expect(f.frames.some((frame) => frame.method === 'team.bots.remoteDelegate')).toBe(true);
      expect(f.harness.openLog).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('服务器停用 / 未登录 → FORBIDDEN；握手始终未就绪（team connection not ready）→ TIMEOUT 码', async () => {
    vi.useFakeTimers();
    const h = createHarness({ openSocket: () => new Promise(() => {}) });
    try {
      const { serverHash } = await h.host.add({ url: URL_A });
      await expect(
        h.host.remoteDelegate({ server: serverHash, ...DELEGATE_INPUT }),
      ).rejects.toThrow(/FORBIDDEN/);
      await loginOk(h, serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
      await h.host.setEnabled({ serverHash, enabled: false });
      await expect(
        h.host.remoteDelegate({ server: serverHash, ...DELEGATE_INPUT }),
      ).rejects.toThrow(/FORBIDDEN/);
      await h.host.setEnabled({ serverHash, enabled: true });
      const settled = h.host.remoteDelegate({ server: serverHash, ...DELEGATE_INPUT }).then(
        () => null,
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(25_000);
      const error = await settled;
      expect(error).toBeInstanceOf(Error);
      expect(JSON.parse((error as Error).message)).toMatchObject({ code: 'TIMEOUT' });
    } finally {
      h.dispose();
      vi.useRealTimers();
    }
  });

  it('成员 RPC 超时（team rpc timed out）映射为 TIMEOUT 码', async () => {
    vi.useFakeTimers();
    const f = await setupRemote({
      routes: { 'team.bots.remoteDelegate': () => undefined },
    });
    try {
      await connectAndReconcileFake(f);
      const settled = f.harness.host
        .remoteDelegate({ server: f.serverHash, ...DELEGATE_INPUT })
        .then(
          () => null,
          (error: unknown) => error,
        );
      await vi.advanceTimersByTimeAsync(20_000);
      const error = await settled;
      expect(error).toBeInstanceOf(Error);
      expect(JSON.parse((error as Error).message)).toMatchObject({ code: 'TIMEOUT' });
    } finally {
      f.close();
      vi.useRealTimers();
    }
  });
});

describe('跨实例委派：终态记录清理与来源成员复核（P3）', () => {
  it('断线重连后清空终态单调性记录（新连接的非终态不再被旧终态压制）', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_clear_disc',
        status: 'completed',
        resultExcerpt: '完成',
      });
      await waitFor(() => f.reportFrames().length === 1, '终态回传');
      // 同一连接内：终态后到达的非终态被忽略。
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_clear_disc',
        status: 'working',
      });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.reportFrames()).toHaveLength(1);
      // 断线（clearRemoteState 清空 terminalReports）后重连：旧记录不再压制。
      await f.harness.host.disconnect({ serverHash: f.serverHash });
      await connectAndReconcile(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_clear_disc',
        status: 'working',
      });
      await waitFor(() => f.reportFrames().length === 2, '清空后非终态回传');
      expect(f.reportFrames()[1]!.input).toEqual({
        requestId: 'req_clear_disc',
        status: 'working',
      });
    } finally {
      f.close();
    }
  });

  it('换账号后清空旧成员的终态单调性记录', async () => {
    const f = await setupRemote();
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      await connectAndReconcile(f);
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_clear_sw',
        status: 'completed',
        resultExcerpt: 'm1 完成',
      });
      await waitFor(() => f.reportFrames().length === 1, 'm1 终态回传');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm2' });
      await waitFor(
        () =>
          f.frames.filter((frame) => frame.method === 'team.bots.localDelegations.pending')
            .length === 2,
        'm2 重连对账',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_clear_sw',
        status: 'working',
      });
      await waitFor(() => f.reportFrames().length === 2, '换账号后非终态回传');
      expect(f.reportFrames()[1]!.input).toEqual({
        requestId: 'req_clear_sw',
        status: 'working',
      });
    } finally {
      f.close();
    }
  });

  it('正向事件在 await core 期间换账号：完成后复核 active 成员并记日志', async () => {
    let resolveUpdate!: (value: unknown) => void;
    const updatePromise = new Promise((resolve) => {
      resolveUpdate = resolve;
    });
    const f = await setupRemote({
      platform: { 'teamDelegation.update': () => updatePromise },
    });
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.remoteDelegation', {
        memberId: 'm1',
        requestId: 'dlg_await',
        status: 'completed',
        resultExcerpt: '完成',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.update'),
        'update 调用',
      );
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm2' });
      resolveUpdate({ ok: true });
      await waitFor(
        () => f.logs.some((line) => line.includes('settled after member changed')),
        'await 后复核成员日志',
      );
      expect(f.logs.some((line) => line.includes('dropped: member changed'))).toBe(false);
      expect(
        f.platformCalls.filter((call) => call.method === 'teamDelegation.update'),
      ).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('平台回传来源成员与当前 active 不一致 → 本地丢弃（不用新成员 token 发帧）', async () => {
    const f = await setupRemote();
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      await connectAndReconcile(f);
      // m1 受理反向入站（末态 working）：记录来源成员。
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_src',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.inbound'),
        'inbound 调用',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm2' });
      // 换到 m2 后旧成员任务的平台事件到达：来源成员 m1 ≠ active m2 → 本地丢弃。
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_src',
        status: 'completed',
        resultExcerpt: '完成',
      });
      await waitFor(
        () => f.logs.some((line) => line.includes('report dropped: member changed')),
        '换账号丢弃日志',
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.reportFrames()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('login 换成员：拆旧桥接并清旧成员 outbox（旧回传不用新成员 token 冲刷）', async () => {
    const f = await setupRemote({
      // 回传永不答复：request 保持 in-flight，outbox entry 留在本地。
      routes: { 'team.bots.localDelegations.report': () => undefined },
    });
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      await connectAndReconcile(f);
      const oldSocket = f.socket();
      // m1 终态回传在途（未送达）：entry 留在 outbox。
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_login_old',
        status: 'completed',
        resultExcerpt: '旧成员完成',
      });
      await waitFor(() => f.reportFrames().length === 1, 'm1 回传尝试');
      // 另一成员登录（成员变化）：拆旧桥接 + 清远端态（outbox / 终态记录 / 名册指纹）。
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      expect(oldSocket.closedWith?.code).toBe(1000);
      const entry = (await f.harness.host.list())[0]!;
      expect(entry.activeMemberId).toBe('m2');
      expect(entry.status).toBe('idle');
      // 重新连接 m2：旧成员 outbox 已清，不会用 m2 token 补发。
      await f.harness.host.connect({ serverHash: f.serverHash });
      await waitFor(
        () => f.frames.some((frame) => frame.method === 'team.bots.localDelegations.pending'),
        'm2 重连对账',
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      const oldFrames = f
        .reportFrames()
        .filter((frame) => (frame.input as { requestId?: string }).requestId === 'req_login_old');
      // 仅 m1 当时那次在途尝试，换成员后没有用 m2 token 补发。
      expect(oldFrames).toHaveLength(1);
      expect(oldFrames[0]!.socket).toBe(oldSocket);
    } finally {
      f.close();
    }
  });

  it('同一成员重新登录不清空 outbox（仅成员变化时清理远端态）', async () => {
    let reportAttempts = 0;
    const f = await setupRemote({
      routes: {
        'team.bots.localDelegations.report': () => {
          reportAttempts += 1;
          return reportAttempts === 1
            ? { e: { __kepcupError: true, code: 'INTERNAL', message: 'boom' } }
            : { r: { ok: true } };
        },
      },
    });
    try {
      await connectAndReconcile(f);
      const socket = f.socket();
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_same_login',
        status: 'completed',
        resultExcerpt: '好',
      });
      await waitFor(
        () => f.logs.some((line) => line.includes('team delegation report failed')),
        '首次回传失败',
      );
      // 同成员重新登录（如 401 后重登）：不拆桥、不清 outbox，退避重试仍送达。
      await loginOk(f.harness, f.serverHash, { id: 'm1', displayName: 'Alice' }, 'alice');
      expect(socket.closedWith).toBe(null);
      await waitFor(() => f.reportFrames().length === 2, '同成员重登后回传送达');
      expect(f.reportFrames()[1]!.input).toMatchObject({
        requestId: 'req_same_login',
        status: 'completed',
      });
    } finally {
      f.close();
    }
  });

  it('无桥接时 switchAccount 也清空旧成员 outbox 与终态单调性记录', async () => {
    const f = await setupRemote();
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      // 无桥接：写入 m1 的 outbox 与终态单调性记录（无桥不冲刷）。
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_nobridge',
        status: 'completed',
        resultExcerpt: 'm1 完成',
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(f.reportFrames()).toEqual([]);
      // 换到 m2 后重连：旧成员 outbox 不会发出。
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm2' });
      await connectAndReconcile(f);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.reportFrames()).toEqual([]);
      // 终态记录已清：同一 requestId 的非终态不再被旧记录压制。
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_nobridge',
        status: 'working',
      });
      await waitFor(() => f.reportFrames().length === 1, '换账号后非终态回传');
      expect(f.reportFrames()[0]!.input).toEqual({
        requestId: 'req_nobridge',
        status: 'working',
      });
    } finally {
      f.close();
    }
  });

  it('终态回传送达并换账号后：旧成员重复终态平台事件仍按原成员丢弃', async () => {
    const f = await setupRemote();
    try {
      await loginOk(f.harness, f.serverHash, { id: 'm2', displayName: 'Bob' }, 'bob');
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm1' });
      await connectAndReconcile(f);
      // m1 受理反向入站：记录来源成员。
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_dup_term',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.inbound'),
        'inbound 调用',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      // m1 终态回传已成功送达。
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_dup_term',
        status: 'completed',
        resultExcerpt: '好',
      });
      await waitFor(() => f.reportFrames().length === 1, '终态回传送达');
      // 换到 m2 后，旧成员同 requestId 的重复终态事件到达：仍按原成员拦截丢弃。
      await f.harness.host.switchAccount({ serverHash: f.serverHash, memberId: 'm2' });
      await waitFor(
        () =>
          f.frames.filter((frame) => frame.method === 'team.bots.localDelegations.pending')
            .length === 2,
        'm2 重连对账',
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_dup_term',
        status: 'completed',
        resultExcerpt: '重复',
      });
      await waitFor(
        () => f.logs.some((line) => line.includes('report dropped: member changed')),
        '旧成员重复终态丢弃日志',
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(f.reportFrames()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('平台回传来源成员与 active 一致 → 正常回传', async () => {
    const f = await setupRemote();
    try {
      await connectAndReconcile(f);
      f.deliverEvent(f.socket(), 'team.localDelegation', {
        memberId: 'm1',
        kind: 'request',
        requestId: 'req_same',
        targetBotId: 'bot_local_a',
        fromBotId: 'bot_team',
        fromBotName: '团队甲',
        task: '做点事',
        intent: 'request',
      });
      await waitFor(
        () => f.platformCalls.some((call) => call.method === 'teamDelegation.inbound'),
        'inbound 调用',
      );
      f.harness.host.handlePlatformTeamDelegation({
        serverHash: f.serverHash,
        requestId: 'req_same',
        status: 'completed',
        resultExcerpt: '好',
      });
      await waitFor(() => f.reportFrames().length === 1, '同成员来源回传');
      expect(f.reportFrames()[0]!.input).toMatchObject({
        requestId: 'req_same',
        status: 'completed',
        resultExcerpt: '好',
      });
    } finally {
      f.close();
    }
  });
});
