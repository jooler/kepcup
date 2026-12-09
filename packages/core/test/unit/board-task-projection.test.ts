import { describe, expect, it } from 'vitest';
import { taskProjection } from '../../src/board/board-service.js';

/**
 * D153：看板卡片的 attention 投影。后台事务（Bot 自己发起的 run / 任务）是
 * 静默的——不计 running / queued，也不带排队原因；但它向用户提问（ask_user）
 * 时仍然升级为待处理（awaitingInput）。
 */

type ProjectionInput = Parameters<typeof taskProjection>[0][number];

function view(overrides: Partial<ProjectionInput> = {}): ProjectionInput {
  return { status: 'running', queueReason: null, awaitingInput: false, ...overrides };
}

describe('board taskProjection (D153 background)', () => {
  it('foreground tasks keep counting exactly as before', () => {
    expect(taskProjection([])).toBeNull();
    expect(
      taskProjection([
        view({ status: 'running' }),
        view({ status: 'queued', queueReason: '等写入租约' }),
      ]),
    ).toEqual({
      running: 1,
      queued: 1,
      queueReason: '等写入租约',
      awaitingInput: false,
    });
    // 缺省 background（旧调用方）按前台处理。
    expect(taskProjection([view()])).toEqual({
      running: 1,
      queued: 0,
      queueReason: null,
      awaitingInput: false,
    });
  });

  it('a background-only card has no attention projection', () => {
    expect(taskProjection([view({ background: true })])).toBeNull();
    expect(
      taskProjection([
        view({ background: true }),
        view({ status: 'queued', queueReason: '后台排队', background: true }),
      ]),
    ).toBeNull();
  });

  it('background tasks do not contribute running / queued or the queue reason', () => {
    expect(
      taskProjection([
        view({ background: true, status: 'queued', queueReason: '后台排队' }),
        view({ background: true }),
        view({ status: 'running' }),
      ]),
    ).toEqual({
      running: 1,
      queued: 0,
      queueReason: null,
      awaitingInput: false,
    });
  });

  it('a background task waiting on the user still escalates via awaitingInput', () => {
    expect(taskProjection([view({ background: true, awaitingInput: true })])).toEqual({
      running: 0,
      queued: 0,
      queueReason: null,
      awaitingInput: true,
    });
    // 与前台任务混合时也只保留 awaitingInput 升级，不重复计数。
    expect(
      taskProjection([
        view({ background: true, awaitingInput: true }),
        view({ status: 'queued', queueReason: '前台排队' }),
      ]),
    ).toEqual({
      running: 0,
      queued: 1,
      queueReason: '前台排队',
      awaitingInput: true,
    });
  });
});
