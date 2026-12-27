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
): OpenTeamSocket {
  let index = 0;
  return (url, headers) => {
    const socket = fakeSocket();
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
function teamBotFixture(id: string, name: string, options: { butler?: boolean } = {}) {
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
    openSocket: scriptedOpenSocket(openLog, options?.openScript),
    onChanged: () => {
      changed += 1;
    },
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
        r: { bots: [teamBotFixture('bot_team_1', '团队甲')] },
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
