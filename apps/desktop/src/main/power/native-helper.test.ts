import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSocketHelperClient } from './helper-client.js';

const scriptPath = join(process.cwd(), 'apps', 'desktop', 'scripts', 'build-power-helper.mjs');
const swiftcAvailable =
  process.platform === 'darwin' &&
  spawnSync('/usr/bin/swiftc', ['--version'], { stdio: 'ignore' }).status === 0;

function waitForFile(pathValue: string, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      if (existsSync(pathValue)) {
        resolve();
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`timed out waiting for ${pathValue}`));
        return;
      }
      setTimeout(tick, 25);
    };
    tick();
  });
}

async function rawRequest(
  socketPath: string,
  line: string,
): Promise<{ id?: string; ok: boolean; error?: { code: string; message: string } }> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect({ path: socketPath });
    let buffer = '';
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('raw request timed out'));
    }, 2000);
    socket.setEncoding('utf8');
    socket.on('connect', () => socket.write(`${line}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      clearTimeout(timer);
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as never);
      } catch (error) {
        reject(error);
      }
    });
    socket.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe.skipIf(!swiftcAvailable)('native macOS power helper (dry-run integration)', () => {
  it('compiles, passes self-test, serves status/schedule/cancel and enforces whitelist + socket permissions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kepcup-power-native-'));
    let child: ReturnType<typeof spawn> | null = null;
    try {
      const build = spawnSync(
        process.execPath,
        [
          scriptPath,
          '--arch',
          process.arch === 'x64' ? 'x64' : 'arm64',
          '--out',
          dir,
          '--force',
          '--no-sign',
        ],
        { encoding: 'utf8' },
      );
      expect(build.status, build.stderr).toBe(0);
      const binary = join(dir, 'kepcup-power-helper');
      expect(existsSync(binary)).toBe(true);

      const selfTest = spawnSync(binary, ['--self-test'], { encoding: 'utf8' });
      expect(selfTest.status, selfTest.stderr).toBe(0);
      expect(selfTest.stderr).toContain('self-test passed');

      const socketPath = join(dir, 'power.sock');
      const uid = process.getuid?.() ?? 0;
      child = spawn(binary, ['--allowed-uid', String(uid), '--socket', socketPath, '--dry-run'], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString('utf8');
      });
      await waitForFile(socketPath, 5000);
      const socketStat = statSync(socketPath);
      expect(socketStat.mode & 0o777).toBe(0o600);
      expect(socketStat.uid).toBe(uid);

      const client = createSocketHelperClient();
      const status = await client.request(
        { id: 'status-1', action: 'status' },
        { socketPath, timeoutMs: 2000 },
      );
      expect(status.ok).toBe(true);
      if (status.ok) {
        expect(status.result.helperVersion).toBe('1.0.0');
        expect(status.result.allowedUid).toBe(uid);
        expect(status.result.socketPath).toBe(socketPath);
        expect(status.result.pending).toBeNull();
      }

      const scheduled = await client.request(
        { id: 'sched-1', action: 'shutdown', delaySeconds: 600 },
        { socketPath, timeoutMs: 2000 },
      );
      expect(scheduled.ok).toBe(true);
      if (scheduled.ok) {
        expect(scheduled.result.scheduled).toBe('shutdown');
        expect(scheduled.result.delaySeconds).toBe(600);
        expect(scheduled.result.executeAt).toEqual(expect.any(Number));
        expect(scheduled.result.pending).toMatchObject({ action: 'shutdown', delaySeconds: 600 });
      }

      const conflict = await client.request(
        { id: 'sched-2', action: 'restart', delaySeconds: 10 },
        { socketPath, timeoutMs: 2000 },
      );
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) expect(conflict.error.code).toBe('ALREADY_PENDING');

      const invalid = await rawRequest(
        socketPath,
        JSON.stringify({ id: 'bad-1', action: 'rm -rf /' }),
      );
      expect(invalid.ok).toBe(false);
      expect(invalid.error?.code).toBe('UNSUPPORTED_ACTION');

      const extraField = await rawRequest(
        socketPath,
        JSON.stringify({ id: 'bad-2', action: 'status', command: 'id' }),
      );
      expect(extraField.ok).toBe(false);
      expect(extraField.error?.code).toBe('INVALID_REQUEST');

      const cancel = await client.request(
        { id: 'cancel-1', action: 'cancel' },
        { socketPath, timeoutMs: 2000 },
      );
      expect(cancel.ok).toBe(true);
      if (cancel.ok) expect(cancel.result.cancelled).toBe(true);

      const afterCancel = await client.request(
        { id: 'status-2', action: 'status' },
        { socketPath, timeoutMs: 2000 },
      );
      expect(afterCancel.ok).toBe(true);
      if (afterCancel.ok) expect(afterCancel.result.pending).toBeNull();
      expect(stderr).toContain('dryRun=true');
    } finally {
      if (child !== null) {
        child.kill('SIGTERM');
        let forced = false;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            forced = true;
            child?.kill('SIGKILL');
            resolve();
          }, 2000);
          child?.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
        });
        expect(forced).toBe(false);
        expect(existsSync(join(dir, 'power.sock'))).toBe(false);
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
