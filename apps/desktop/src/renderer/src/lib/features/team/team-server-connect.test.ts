import { describe, expect, it, vi } from 'vitest';
import {
  normalizeTeamServerAddress,
  probeFailureOf,
  runServerRefresh,
  serverRefreshState,
  type TeamServerProbeFailure,
} from './team-server-connect';
import type { TeamServerEntry } from './platform-team-servers';

/**
 * 设置卡「团队服务器」第一步的纯逻辑：地址规范化 + 健康检查结果判定。
 * 组件行为（先探测、失败不 add、通过才出现登录表单）由这两个函数的返回值驱动。
 */

describe('normalizeTeamServerAddress', () => {
  it('接受 http / https，去掉 query 与 hash', () => {
    expect(normalizeTeamServerAddress(' https://team.example.com ')).toBe('https://team.example.com');
    expect(normalizeTeamServerAddress('http://127.0.0.1:8643/?x=1#y')).toBe('http://127.0.0.1:8643');
  });

  it('保留 path（反代子路径部署）', () => {
    expect(normalizeTeamServerAddress('https://example.com/kepcup/')).toBe(
      'https://example.com/kepcup/',
    );
  });

  it('拒绝空地址 / 非 http(s) / 内嵌凭据 / 非法 URL', () => {
    expect(normalizeTeamServerAddress('')).toBeNull();
    expect(normalizeTeamServerAddress('   ')).toBeNull();
    expect(normalizeTeamServerAddress('ftp://team.example.com')).toBeNull();
    expect(normalizeTeamServerAddress('https://alice:secret@team.example.com')).toBeNull();
    expect(normalizeTeamServerAddress('not a url')).toBeNull();
  });
});

describe('probeFailureOf', () => {
  it('团队服务器（含未认证）通过 → null', () => {
    expect(probeFailureOf({ reachable: true, kind: 'team', authenticated: false })).toBeNull();
    expect(
      probeFailureOf({
        reachable: true,
        kind: 'team',
        authenticated: true,
        member: { id: 'm1', displayName: 'Alice' },
      }),
    ).toBeNull();
  });

  it('不可达 → unreachable，带主进程原因', () => {
    const failure = probeFailureOf({
      reachable: false,
      kind: 'unknown',
      detail: 'fetch failed（getaddrinfo ENOTFOUND）',
    });
    expect(failure).toEqual({
      kind: 'unreachable',
      detail: 'fetch failed（getaddrinfo ENOTFOUND）',
    } satisfies TeamServerProbeFailure);
  });

  it('个人版服务器 → personal；其它响应 → unknown', () => {
    expect(probeFailureOf({ reachable: true, kind: 'personal', detail: 'HTTP 404' })).toEqual({
      kind: 'personal',
      detail: 'HTTP 404',
    });
    expect(probeFailureOf({ reachable: true, kind: 'unknown', detail: 'HTTP 502' })).toEqual({
      kind: 'unknown',
      detail: 'HTTP 502',
    });
  });

  it('没有 detail 时按 null 归一', () => {
    expect(probeFailureOf({ reachable: true, kind: 'unknown' })).toEqual({
      kind: 'unknown',
      detail: null,
    });
  });
});

describe('serverRefreshState（条目「刷新」按钮状态）', () => {
  it('停用条目恒为 disabled（不提供重连入口，不会因点击而启用）', () => {
    expect(serverRefreshState({ enabled: false, status: 'idle' }, false)).toBe('disabled');
    expect(serverRefreshState({ enabled: false, status: 'connected' }, false)).toBe('disabled');
    expect(serverRefreshState({ enabled: false, status: 'unreachable' }, true)).toBe('disabled');
  });

  it('本地刷新请求在途或平台正在连接中 → loading（防重复触发）', () => {
    expect(serverRefreshState({ enabled: true, status: 'connected' }, true)).toBe('loading');
    expect(serverRefreshState({ enabled: true, status: 'unreachable' }, true)).toBe('loading');
    expect(serverRefreshState({ enabled: true, status: 'connecting' }, false)).toBe('loading');
    // error 只在前几次快速重试之间瞬时存在，与文案「连接中」同口径。
    expect(serverRefreshState({ enabled: true, status: 'error' }, false)).toBe('loading');
  });

  it('启用且空闲 / 已连接 / 不可用 / 未登录时可用', () => {
    for (const status of ['connected', 'unreachable', 'unauthenticated', 'idle'] as const) {
      expect(serverRefreshState({ enabled: true, status }, false), status).toBe('ready');
    }
  });
});

describe('runServerRefresh（按 hash 的在途集合与失败清理）', () => {
  const server = (hash: string, status: TeamServerEntry['status'] = 'connected') => ({
    serverHash: hash,
    enabled: true,
    status,
  });

  it('同一服务器刷新在途时再次触发直接跳过，完成后清理 pending', async () => {
    const pending = new Set<string>();
    let resolve!: () => void;
    const reconcile = vi.fn(
      () =>
        new Promise<void>((done) => {
          resolve = done;
        }),
    );
    const first = runServerRefresh(server('h1'), pending, false, reconcile);
    expect(pending.has('h1')).toBe(true);
    const second = await runServerRefresh(server('h1'), pending, false, reconcile);
    expect(second).toEqual({ outcome: 'skipped' });
    expect(reconcile).toHaveBeenCalledTimes(1);
    resolve();
    await expect(first).resolves.toEqual({ outcome: 'done' });
    expect(pending.has('h1')).toBe(false);
  });

  it('不同服务器互不覆盖：A 在途时 B 可正常刷新，B 结束不清理 A', async () => {
    const pending = new Set<string>();
    let resolveA!: () => void;
    const reconcile = vi.fn((hash: string) =>
      hash === 'h1'
        ? new Promise<void>((done) => {
            resolveA = done;
          })
        : Promise.resolve(),
    );
    const a = runServerRefresh(server('h1'), pending, false, reconcile);
    const b = await runServerRefresh(server('h2'), pending, false, reconcile);
    expect(b).toEqual({ outcome: 'done' });
    expect(pending.has('h1')).toBe(true);
    expect(pending.has('h2')).toBe(false);
    resolveA();
    await expect(a).resolves.toEqual({ outcome: 'done' });
    expect(pending.has('h1')).toBe(false);
  });

  it('失败返回 failed 并带上原始错误，finally 清理 pending 以便重试', async () => {
    const pending = new Set<string>();
    const boom = new Error('bridge failed');
    const reconcile = vi.fn().mockRejectedValueOnce(boom).mockResolvedValueOnce(undefined);
    const failed = await runServerRefresh(server('h1'), pending, false, reconcile);
    expect(failed).toEqual({ outcome: 'failed', error: boom });
    expect(pending.has('h1')).toBe(false);
    await expect(runServerRefresh(server('h1'), pending, false, reconcile)).resolves.toEqual({
      outcome: 'done',
    });
    expect(pending.has('h1')).toBe(false);
  });

  it('停用 / 连接中 / 其他操作 busy 时跳过且不污染 pending', async () => {
    const pending = new Set<string>();
    const reconcile = vi.fn(async () => undefined);
    expect(
      await runServerRefresh(
        { serverHash: 'h1', enabled: false, status: 'connected' },
        pending,
        false,
        reconcile,
      ),
    ).toEqual({ outcome: 'skipped' });
    expect(
      await runServerRefresh(
        { serverHash: 'h1', enabled: true, status: 'connecting' },
        pending,
        false,
        reconcile,
      ),
    ).toEqual({ outcome: 'skipped' });
    expect(await runServerRefresh(server('h1'), pending, true, reconcile)).toEqual({
      outcome: 'skipped',
    });
    expect(reconcile).not.toHaveBeenCalled();
    expect(pending.size).toBe(0);
  });
});
