import { describe, expect, it } from 'vitest';

import {
  changeServerPassword,
  loginServer,
  logoutServer,
  normalizeTeamServerUrl,
  probeAuth,
  probeWebClient,
  type ApiRequest,
  type ApiResponse,
} from '../src/lib/team-auth';

interface Call {
  request: ApiRequest;
}

function responder(
  response: ApiResponse | ((request: ApiRequest) => ApiResponse | Promise<ApiResponse>),
): { fetch: (request: ApiRequest) => Promise<ApiResponse>; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    fetch: async (request) => {
      calls.push({ request });
      return typeof response === 'function' ? response(request) : response;
    },
  };
}

const TEAM_URL = 'https://team.example.com/';

describe('normalizeTeamServerUrl', () => {
  it('补协议并去掉 query / hash,保留路径', () => {
    expect(normalizeTeamServerUrl('team.example.com')).toBe('https://team.example.com/');
    expect(normalizeTeamServerUrl('https://team.example.com/app/?a=1#b')).toBe(
      'https://team.example.com/app/',
    );
    expect(normalizeTeamServerUrl('192.168.1.5:8643')).toBe('http://192.168.1.5:8643/');
  });

  it('配对链接 / 乱输入拒绝', () => {
    expect(normalizeTeamServerUrl('https://team.example.com/#pair=a,b,c')).toBeNull();
    expect(normalizeTeamServerUrl('')).toBeNull();
    expect(normalizeTeamServerUrl('不是地址')).toBeNull();
  });
});

describe('probeAuth', () => {
  it('200 + member → 团队已登录(含 mustChangePassword)', async () => {
    const api = responder({
      status: 200,
      data: { member: { id: 'mbr_1', displayName: 'Alice' }, mustChangePassword: true },
    });
    expect(await probeAuth(TEAM_URL, api.fetch)).toEqual({
      kind: 'team',
      authenticated: true,
      member: { id: 'mbr_1', displayName: 'Alice' },
      mustChangePassword: true,
    });
    expect(api.calls[0]?.request.url).toBe('https://team.example.com/api/auth/whoami');
  });

  it('200 + mode/username → 个人版已登录', async () => {
    const api = responder({ status: 200, data: { mode: 'password', username: 'admin' } });
    expect(await probeAuth(TEAM_URL, api.fetch)).toEqual({
      kind: 'personal',
      authenticated: true,
      username: 'admin',
    });
  });

  it('401 无 mode → 团队端点未登录(与个人版 401 body 区分)', async () => {
    const team = responder({ status: 401, data: { error: 'unauthenticated' } });
    expect(await probeAuth(TEAM_URL, team.fetch)).toEqual({
      kind: 'unauthenticated',
      server: 'team',
    });
    const personal = responder({
      status: 401,
      data: { mode: 'password', error: 'unauthenticated' },
    });
    expect(await probeAuth(TEAM_URL, personal.fetch)).toEqual({
      kind: 'unauthenticated',
      server: 'personal',
    });
  });

  it('404 → 配对模式', async () => {
    const api = responder({ status: 404, data: { error: 'not_found' } });
    expect(await probeAuth(TEAM_URL, api.fetch)).toEqual({ kind: 'pairing' });
  });

  it('非 KepCup JSON / 网络错误 → unknown / unreachable(不抛)', async () => {
    const wrong = responder({ status: 200, data: '<html>other service</html>' });
    expect(await probeAuth(TEAM_URL, wrong.fetch)).toMatchObject({
      kind: 'unknown',
      status: 200,
    });
    const offline = responder(() => {
      throw new Error('network down');
    });
    expect(await probeAuth(TEAM_URL, offline.fetch)).toEqual({
      kind: 'unreachable',
      detail: 'network down',
    });
  });

  it('字符串化 JSON 响应也能解析(CapacitorHttp 两种返回形状)', async () => {
    const api = responder({
      status: 200,
      data: JSON.stringify({ member: { id: 'mbr_2', displayName: 'Bob' } }),
    });
    expect(await probeAuth(TEAM_URL, api.fetch)).toMatchObject({
      kind: 'team',
      member: { id: 'mbr_2', displayName: 'Bob' },
    });
  });
});

describe('loginServer', () => {
  it('团队成员登录:POST JSON,mustChangePassword 透传', async () => {
    const api = responder({
      status: 200,
      data: { token: 't', member: { id: 'mbr_1', displayName: 'Alice' }, mustChangePassword: true },
    });
    const outcome = await loginServer(TEAM_URL, 'alice', 'secret', api.fetch);
    expect(outcome).toEqual({
      ok: true,
      kind: 'team',
      member: { id: 'mbr_1', displayName: 'Alice' },
      mustChangePassword: true,
    });
    expect(api.calls[0]?.request).toMatchObject({
      url: 'https://team.example.com/api/auth/login',
      method: 'POST',
      data: { username: 'alice', password: 'secret' },
    });
  });

  it('个人版密码服务器登录成功(无 member)', async () => {
    const api = responder({ status: 200, data: { ok: true, username: 'admin', token: 't' } });
    expect(await loginServer(TEAM_URL, 'admin', 'pw', api.fetch)).toEqual({
      ok: true,
      kind: 'personal',
      username: 'admin',
    });
  });

  it('401 / 429 / 404 / 网络错误 → 明确分类', async () => {
    const invalid = responder({ status: 401, data: { error: 'INVALID_CREDENTIALS' } });
    expect(await loginServer(TEAM_URL, 'a', 'b', invalid.fetch)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    const limited = responder({
      status: 429,
      data: { error: 'RATE_LIMITED' },
      headers: { 'Retry-After': '30' },
    });
    expect(await loginServer(TEAM_URL, 'a', 'b', limited.fetch)).toEqual({
      ok: false,
      reason: 'rate-limited',
      retryAfterSec: 30,
    });
    const pairing = responder({ status: 404, data: {} });
    expect(await loginServer(TEAM_URL, 'a', 'b', pairing.fetch)).toEqual({
      ok: false,
      reason: 'pairing',
    });
    const offline = responder(() => {
      throw new Error('refused');
    });
    expect(await loginServer(TEAM_URL, 'a', 'b', offline.fetch)).toMatchObject({
      ok: false,
      reason: 'unreachable',
    });
  });

  it('200 但不是 KepCup 登录响应 → bad-response', async () => {
    const api = responder({ status: 200, data: { hello: 'world' } });
    expect(await loginServer(TEAM_URL, 'a', 'b', api.fetch)).toMatchObject({
      ok: false,
      reason: 'bad-response',
    });
  });
});

describe('changeServerPassword', () => {
  it('200 → ok;401/400/429 → invalid/weak/rate-limited', async () => {
    const ok = responder({ status: 200, data: { ok: true } });
    expect(await changeServerPassword(TEAM_URL, 'old', 'new-pass', ok.fetch)).toEqual({ ok: true });

    const invalid = responder({ status: 401, data: { error: 'INVALID_CREDENTIALS' } });
    expect(await changeServerPassword(TEAM_URL, 'old', 'new-pass', invalid.fetch)).toEqual({
      ok: false,
      reason: 'invalid',
    });

    const weak = responder({ status: 400, data: { error: 'WEAK_PASSWORD' } });
    expect(await changeServerPassword(TEAM_URL, 'old', 'new-pass', weak.fetch)).toEqual({
      ok: false,
      reason: 'weak',
    });

    const limited = responder({ status: 429, data: {}, headers: { 'retry-after': '5' } });
    expect(await changeServerPassword(TEAM_URL, 'old', 'new-pass', limited.fetch)).toEqual({
      ok: false,
      reason: 'rate-limited',
      retryAfterSec: 5,
    });
  });
});

describe('logoutServer', () => {
  it('2xx → ok;非 2xx / 网络错误 → 失败(调用方仍清本地 Cookie)', async () => {
    const ok = responder({ status: 200, data: { ok: true } });
    expect(await logoutServer(TEAM_URL, ok.fetch)).toEqual({ ok: true });
    const bad = responder({ status: 500, data: {} });
    expect(await logoutServer(TEAM_URL, bad.fetch)).toMatchObject({ ok: false });
    const offline = responder(() => {
      throw new Error('down');
    });
    expect(await logoutServer(TEAM_URL, offline.fetch)).toMatchObject({ ok: false });
  });
});

describe('probeWebClient', () => {
  it('text/html 根页面 → ok', async () => {
    const api = responder({
      status: 200,
      data: '<!doctype html><html></html>',
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
    expect(await probeWebClient(TEAM_URL, api.fetch)).toBe('ok');
  });

  it('纯文本 "Web UI not bundled" → missing(给出 --web-dir 指引)', async () => {
    const api = responder({
      status: 200,
      data: 'kepcup-team-server is running. Web UI not bundled in this install (pass --web-dir).\n',
      headers: { 'content-type': 'text/plain; charset=utf-8' },
    });
    expect(await probeWebClient(TEAM_URL, api.fetch)).toBe('missing');
  });

  it('404 → missing;网络错误 → unreachable', async () => {
    const notFound = responder({ status: 404, data: 'not found' });
    expect(await probeWebClient(TEAM_URL, notFound.fetch)).toBe('missing');
    const offline = responder(() => {
      throw new Error('down');
    });
    expect(await probeWebClient(TEAM_URL, offline.fetch)).toBe('unreachable');
  });

  it('没有 content-type 但响应是 HTML → ok(反代可能改写头)', async () => {
    const api = responder({ status: 200, data: '<html><body>app</body></html>' });
    expect(await probeWebClient(TEAM_URL, api.fetch)).toBe('ok');
  });
});
