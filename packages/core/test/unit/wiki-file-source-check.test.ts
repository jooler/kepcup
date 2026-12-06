import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { AppError } from '@kepcup/shared';

import type { RunIdentity } from '../../src/agent/types.js';
import type { ToolGateway } from '../../src/gateway/index.js';
import { checkEnqueueFileSource, readEnqueueFileSource } from '../../src/wiki/file-source-check.js';

/**
 * file 来源「能不能入库」的共用判定（2026-12）：工具登记、反思建议预检、
 * 入库 job 兜底三处同一口径。重点是目录 / 不存在的路径给人话，绝不把
 * EISDIR / ENOENT 这类系统错误漏到失败通知上。
 */

const IDENTITY: RunIdentity = {
  runId: 'run_wiki',
  botId: 'bot_x',
  conversationId: 'conv_x',
  loopType: 'wiki_maintenance',
};

/** 网关切片：resolvedPath 已知时直接放行，否则给一个 forbidden 判定。 */
function gateway(resolvedPath: string | null): Pick<ToolGateway, 'checkPath'> {
  const checkPath = (() =>
    resolvedPath === null
      ? { kind: 'forbidden' as const, resolvedPath: '/outside/file.md', reason: '在写域之外' }
      : { kind: 'allowed' as const, resolvedPath }) as unknown as Pick<
    ToolGateway,
    'checkPath'
  >['checkPath'];
  return { checkPath };
}

let root: string;

beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'kepcup-file-source-'));
  mkdirSync(path.join(root, 'a-dir'));
  writeFileSync(path.join(root, 'a-file.md'), '# 资料\n\nContent.\n', 'utf8');
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('checkEnqueueFileSource：登记前预检', () => {
  it('目录：拒绝并给出人话（含路径与 ls 提示），不含 EISDIR', async () => {
    const dir = path.join(root, 'a-dir');
    const verdict = await checkEnqueueFileSource({
      gateway: gateway(dir),
      identity: IDENTITY,
      ref: dir,
    });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error('unreachable');
    expect(verdict.message).toContain('不是单个文件（目录不能直接入库）');
    expect(verdict.message).toContain(dir);
    expect(verdict.message).toContain('先用 ls 列出其中的文件');
    expect(verdict.message).not.toContain('EISDIR');
  });

  it('不存在的路径：拒绝并给出「文件不存在」，不含 ENOENT', async () => {
    const missing = path.join(root, 'nope', 'missing.md');
    const verdict = await checkEnqueueFileSource({
      gateway: gateway(missing),
      identity: IDENTITY,
      ref: missing,
    });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error('unreachable');
    expect(verdict.message).toContain('文件不存在');
    expect(verdict.message).not.toContain('ENOENT');
  });

  it('越界路径：沿用网关原因，文案与工具侧一致', async () => {
    const verdict = await checkEnqueueFileSource({
      gateway: gateway(null),
      identity: IDENTITY,
      ref: '/outside/file.md',
    });
    expect(verdict.ok).toBe(false);
    if (verdict.ok) throw new Error('unreachable');
    expect(verdict.message).toBe('文件不在可访问范围内（在写域之外）：/outside/file.md');
  });

  it('单个文件：通过', async () => {
    const file = path.join(root, 'a-file.md');
    expect(
      (await checkEnqueueFileSource({ gateway: gateway(file), identity: IDENTITY, ref: file })).ok,
    ).toBe(true);
  });
});

describe('readEnqueueFileSource：入库 job 兜底', () => {
  it('单个文件：返回字节', async () => {
    const file = path.join(root, 'a-file.md');
    const read = await readEnqueueFileSource({
      gateway: gateway(file),
      identity: IDENTITY,
      ref: file,
    });
    expect(read.bytes.toString('utf8')).toContain('Content.');
  });

  it('目录：抛 INVALID_INPUT 人话，不再产生 EISDIR', async () => {
    const dir = path.join(root, 'a-dir');
    let caught: unknown;
    try {
      await readEnqueueFileSource({ gateway: gateway(dir), identity: IDENTITY, ref: dir });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    const appError = caught as AppError;
    expect(appError.code).toBe('INVALID_INPUT');
    expect(appError.message).toContain('不是单个文件（目录不能直接入库）');
    expect(appError.message).not.toContain('EISDIR');
  });

  it('不存在的路径：抛 NOT_FOUND 人话，不再产生 ENOENT', async () => {
    const missing = path.join(root, 'nope', 'missing.md');
    let caught: unknown;
    try {
      await readEnqueueFileSource({ gateway: gateway(missing), identity: IDENTITY, ref: missing });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(AppError);
    const appError = caught as AppError;
    expect(appError.code).toBe('NOT_FOUND');
    expect(appError.message).toContain('文件不存在');
    expect(appError.message).not.toContain('ENOENT');
  });
});
