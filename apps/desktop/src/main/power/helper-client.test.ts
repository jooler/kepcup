import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  HelperClientError,
  createHelperRequest,
  createSocketHelperClient,
} from './helper-client.js';

/**
 * helper 客户端走真实 Unix domain socket 的往返测试（假服务端，不碰真 helper）。
 * 服务器只在本测试临时目录监听，覆盖正常响应、id 不匹配、坏响应、不可达与超时。
 */
// Unix domain socket 仅用于 macOS helper；Windows 不支持以文件路径 listen。
describe.skipIf(process.platform === 'win32')('power helper socket client', () => {
  const dirs: string[] = [];
  const servers: Server[] = [];
  const sockets: Socket[] = [];

  function tempSocketPath(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kepcup-pwr-'));
    dirs.push(dir);
    return join(dir, 'helper.sock');
  }

  async function startServer(
    socketPath: string,
    onData: (data: string, socket: Socket) => void,
  ): Promise<void> {
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.setEncoding('utf8');
      socket.on('data', (chunk: string) => onData(chunk, socket));
    });
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
  }

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    for (const server of servers.splice(0)) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it('sends a newline-delimited request and returns the matching parsed response', async () => {
    const socketPath = tempSocketPath();
    const received: Array<Record<string, unknown>> = [];
    await startServer(socketPath, (data, socket) => {
      const line = data.trim();
      if (line.length === 0) return;
      const request = JSON.parse(line) as Record<string, unknown>;
      received.push(request);
      socket.write(
        `${JSON.stringify({
          id: request['id'],
          ok: true,
          result: {
            helperVersion: '1.0.0',
            pid: 7,
            allowedUid: 501,
            socketPath,
            pending: null,
          },
        })}\n`,
      );
    });
    const client = createSocketHelperClient();
    const request = createHelperRequest('status');
    const response = await client.request(request, { socketPath, timeoutMs: 2000 });
    expect(received).toHaveLength(1);
    expect(received[0]?.['action']).toBe('status');
    expect(typeof received[0]?.['id']).toBe('string');
    expect(response.ok).toBe(true);
    if (response.ok) {
      expect(response.id).toBe(request.id);
      expect(response.result.helperVersion).toBe('1.0.0');
    }
  });

  it('rejects responses with a mismatched id or invalid JSON', async () => {
    const mismatchPath = tempSocketPath();
    await startServer(mismatchPath, (_data, socket) => {
      socket.write(`${JSON.stringify({ id: 'other', ok: true, result: {} })}\n`);
    });
    const client = createSocketHelperClient();
    await expect(
      client.request(createHelperRequest('status'), { socketPath: mismatchPath, timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'HELPER_INVALID_RESPONSE' });

    const badPath = tempSocketPath();
    await startServer(badPath, (_data, socket) => {
      socket.write('not-json\n');
    });
    await expect(
      client.request(createHelperRequest('status'), { socketPath: badPath, timeoutMs: 1000 }),
    ).rejects.toMatchObject({ code: 'HELPER_INVALID_RESPONSE' });
  });

  it('maps a missing socket to HELPER_UNAVAILABLE and a silent server to HELPER_TIMEOUT', async () => {
    const missingPath = tempSocketPath();
    const client = createSocketHelperClient();
    await expect(
      client.request(createHelperRequest('status'), { socketPath: missingPath, timeoutMs: 500 }),
    ).rejects.toMatchObject({ code: 'HELPER_UNAVAILABLE' });

    const silentPath = tempSocketPath();
    await startServer(silentPath, () => {
      // 永远不回复。
    });
    let caught: unknown;
    try {
      await client.request(createHelperRequest('status'), {
        socketPath: silentPath,
        timeoutMs: 80,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HelperClientError);
    expect((caught as HelperClientError).code).toBe('HELPER_TIMEOUT');
  });

  it('returns a structured error response as-is', async () => {
    const socketPath = tempSocketPath();
    await startServer(socketPath, (data, socket) => {
      const request = JSON.parse(data.trim()) as { id: string };
      socket.write(
        `${JSON.stringify({
          id: request.id,
          ok: false,
          error: { code: 'ALREADY_PENDING', message: '已有待执行计划' },
        })}\n`,
      );
    });
    const client = createSocketHelperClient();
    const response = await client.request(createHelperRequest('shutdown', 5), {
      socketPath,
      timeoutMs: 1000,
    });
    expect(response).toEqual({
      ok: false,
      id: expect.any(String),
      error: { code: 'ALREADY_PENDING', message: '已有待执行计划' },
    });
  });
});
