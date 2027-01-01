import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { AppError } from '@kepcup/shared';
import { createSafeFetch } from '../../src/apps/auth/safe-fetch.js';

/**
 * 插件市场包下载（Connect 端点 302 到 OSS 预签名地址，设计 72 §2.2 第 5 条）需要
 * `createSafeFetch({ allowCrossOriginRedirects: true })`：跨源重定向对 GET / HEAD 跟随，
 * 但每一跳仍过协议 / 私网校验，带请求体的请求不跨源转发；默认（OAuth 通道）行为不变。
 */

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map((server) => new Promise<void>((r) => server.close(() => r()))),
  );
});

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ url: string; port: number }> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port };
}

async function code(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
    return undefined;
  } catch (error) {
    return error instanceof AppError ? error.code : `non-AppError: ${String(error)}`;
  }
}

describe('createSafeFetch：allowCrossOriginRedirects', () => {
  it('默认拒绝跨源重定向；打开后 GET / HEAD 跟随，逐跳仍校验地址，带请求体的请求不跨源转发', async () => {
    const target = await listen((req, res) => {
      res.writeHead(200);
      res.end(`target=${req.url}`);
    });
    const source = await listen((_req, res) => {
      res.writeHead(302, { location: `${target.url}/final` });
      res.end();
    });
    const strict = createSafeFetch({ loopbackHosts: ['127.0.0.1'] });
    expect(await code(strict(`${source.url}/go`))).toBe('OAUTH_INSECURE_ENDPOINT');

    const following = createSafeFetch({
      loopbackHosts: ['127.0.0.1'],
      allowCrossOriginRedirects: true,
    });
    expect(await (await following(`${source.url}/go`)).text()).toBe('target=/final');
    expect(await (await following(`${source.url}/go`, { method: 'HEAD' })).status).toBe(200);
    // POST 不跨源转发（避免请求体 / 密码被导向第三方）。
    expect(await code(following(`${source.url}/go`, { method: 'POST', body: 'secret' }))).toBe(
      'OAUTH_INSECURE_ENDPOINT',
    );

    // 跨源目标仍过地址校验：重定向到私网 IP 字面量直接拒绝。
    const toPrivate = await listen((_req, res) => {
      res.writeHead(302, { location: 'https://10.0.0.5/secret' });
      res.end();
    });
    const rejected = await following(`${toPrivate.url}/go`).catch((error: unknown) => error);
    expect(rejected).toBeInstanceOf(AppError);
    expect((rejected as AppError).code).toBe('OAUTH_INSECURE_ENDPOINT');
    expect((rejected as AppError).details).toEqual({ endpoint: 'https://10.0.0.5/secret' });
  });

  it('跨源那一跳剥离 authorization / cookie / proxy-authorization，同源跳转保留请求头', async () => {
    const crossed: IncomingMessage['headers'][] = [];
    const sourceRequests: Array<{ url: string; headers: IncomingMessage['headers'] }> = [];
    const target = await listen((req, res) => {
      crossed.push(req.headers);
      res.writeHead(200);
      res.end('crossed');
    });
    const source = await listen((req, res) => {
      sourceRequests.push({ url: req.url ?? '', headers: req.headers });
      if (req.url === '/same') {
        res.writeHead(302, { location: '/same-final' });
        res.end();
        return;
      }
      if (req.url === '/same-final') {
        res.writeHead(200);
        res.end('same');
        return;
      }
      res.writeHead(302, { location: `${target.url}/final` });
      res.end();
    });
    const following = createSafeFetch({
      loopbackHosts: ['127.0.0.1'],
      allowCrossOriginRedirects: true,
    });
    const headers = {
      Authorization: 'Bearer SECRET',
      Cookie: 'sid=SECRET',
      'Proxy-Authorization': 'Basic SECRET',
      'X-Trace': 'keep-me',
    };

    // 跨源：凭证头剥离（大小写不敏感），其余头保留。
    expect(await (await following(`${source.url}/cross`, { headers })).text()).toBe('crossed');
    expect(crossed).toHaveLength(1);
    expect(crossed[0]!.authorization).toBeUndefined();
    expect(crossed[0]!.cookie).toBeUndefined();
    expect(crossed[0]!['proxy-authorization']).toBeUndefined();
    expect(crossed[0]!['x-trace']).toBe('keep-me');

    // Headers 实例同样被剥离。
    const headerBag = new Headers({
      authorization: 'Bearer SECRET',
      cookie: 'sid=SECRET',
      'x-trace': 'bag',
    });
    expect(await (await following(`${source.url}/cross`, { headers: headerBag })).text()).toBe(
      'crossed',
    );
    expect(crossed[1]!.authorization).toBeUndefined();
    expect(crossed[1]!.cookie).toBeUndefined();
    expect(crossed[1]!['x-trace']).toBe('bag');

    // 同源：请求头原样保留（OAuth 通道的同源跳转依赖此行为）。
    expect(await (await following(`${source.url}/same`, { headers })).text()).toBe('same');
    const sameFinal = sourceRequests.filter((req) => req.url === '/same-final');
    expect(sameFinal).toHaveLength(1);
    expect(sameFinal[0]!.headers.authorization).toBe('Bearer SECRET');
    expect(sameFinal[0]!.headers.cookie).toBe('sid=SECRET');
    expect(sameFinal[0]!.headers['proxy-authorization']).toBe('Basic SECRET');
  });

  it('跨源重定向同样受跳数上限约束', async () => {
    const target = await listen((req, res) => {
      if (req.url === '/loop') {
        res.writeHead(302, { location: '/loop' });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end('ok');
    });
    const following = createSafeFetch({
      loopbackHosts: ['127.0.0.1'],
      allowCrossOriginRedirects: true,
    });
    expect(await code(following(`${target.url}/loop`))).toBe('OAUTH_INSECURE_ENDPOINT');
  });
});
