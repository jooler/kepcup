import { describe, expect, it } from 'vitest';
import {
  HELPER_RESPONSE_MAX_CHARS,
  HelperProtocolError,
  helperPendingToPowerPending,
  parseHelperResponseLine,
} from './protocol.js';

describe('power helper protocol response parsing', () => {
  it('parses status, schedule, cancel and error responses strictly', () => {
    const status = parseHelperResponseLine(
      JSON.stringify({
        id: 'req-1',
        ok: true,
        result: {
          helperVersion: '1.0.0',
          pid: 42,
          allowedUid: 501,
          socketPath: '/var/run/app.kepcup.power-helper.sock',
          pending: null,
        },
      }),
    );
    expect(status.ok).toBe(true);
    if (status.ok) {
      expect(status.id).toBe('req-1');
      expect(status.result.helperVersion).toBe('1.0.0');
      expect(status.result.allowedUid).toBe(501);
      expect(status.result.pending).toBeNull();
    }

    const scheduled = parseHelperResponseLine(
      JSON.stringify({
        id: 'req-2',
        ok: true,
        result: {
          scheduled: 'shutdown',
          delaySeconds: 60,
          executeAt: 1_700_000_000_000,
          pending: { action: 'shutdown', executeAt: 1_700_000_000_000, delaySeconds: 60 },
        },
      }),
    );
    expect(scheduled.ok).toBe(true);
    if (scheduled.ok) {
      expect(scheduled.result.scheduled).toBe('shutdown');
      expect(scheduled.result.pending).toEqual({
        action: 'shutdown',
        executeAt: 1_700_000_000_000,
        delaySeconds: 60,
      });
    }

    const cancelled = parseHelperResponseLine(
      JSON.stringify({
        id: 'req-3',
        ok: true,
        result: { cancelled: true, previous: null, pending: null },
      }),
    );
    expect(cancelled.ok && cancelled.result.cancelled).toBe(true);

    const error = parseHelperResponseLine(
      JSON.stringify({
        id: 'req-4',
        ok: false,
        error: { code: 'ALREADY_PENDING', message: '已有待执行计划' },
      }),
    );
    expect(error.ok).toBe(false);
    if (!error.ok) {
      expect(error.id).toBe('req-4');
      expect(error.error).toEqual({ code: 'ALREADY_PENDING', message: '已有待执行计划' });
    }
  });

  it('rejects malformed structure instead of guessing', () => {
    const cases: Array<[string, string]> = [
      ['', '响应不是有效 JSON'],
      ['[]', '响应不是 JSON 对象'],
      [JSON.stringify({ id: 'a', ok: 'yes', result: {} }), '响应缺少 ok'],
      [JSON.stringify({ ok: true, result: {} }), '响应缺少 id'],
      [JSON.stringify({ id: 5, ok: true, result: {} }), '响应 id 无效'],
      [JSON.stringify({ id: 'a', ok: true, result: [] }), 'result 字段格式无效'],
      [JSON.stringify({ id: 'a', ok: true, result: { helperVersion: 1 } }), 'helperVersion 无效'],
      [
        JSON.stringify({
          id: 'a',
          ok: true,
          result: { pending: { action: 'sleep', executeAt: 1 } },
        }),
        'pending.action 无效',
      ],
      [
        JSON.stringify({
          id: 'a',
          ok: true,
          result: { pending: { action: 'shutdown', executeAt: -1 } },
        }),
        'pending.executeAt 无效',
      ],
      [
        JSON.stringify({
          id: 'a',
          ok: true,
          result: { pending: { action: 'shutdown', executeAt: true } },
        }),
        'pending.executeAt 无效',
      ],
      [JSON.stringify({ id: 'a', ok: true, result: { executeAt: 1.5 } }), 'executeAt 无效'],
      [JSON.stringify({ id: 'a', ok: true, result: { delaySeconds: -1 } }), 'delaySeconds 无效'],
      [JSON.stringify({ id: 'a', ok: true, result: { cancelled: 'true' } }), 'cancelled 无效'],
      [JSON.stringify({ id: 'a', ok: false }), '错误响应缺少 error'],
      [
        JSON.stringify({ id: 'a', ok: false, error: { code: '', message: 'x' } }),
        '错误响应 code 无效',
      ],
      [
        JSON.stringify({ id: 'a', ok: false, error: { code: 'X', message: 5 } }),
        '错误响应 message 无效',
      ],
      ['x'.repeat(HELPER_RESPONSE_MAX_CHARS + 1), '响应超过大小上限'],
    ];
    for (const [line, message] of cases) {
      try {
        parseHelperResponseLine(line);
        throw new Error(`expected rejection for ${line.slice(0, 60)}`);
      } catch (error) {
        expect(error, line.slice(0, 60)).toBeInstanceOf(HelperProtocolError);
        expect((error as Error).message).toContain(message);
      }
    }
  });

  it('maps helper pending objects to the app contract', () => {
    expect(helperPendingToPowerPending(null)).toBeNull();
    expect(helperPendingToPowerPending(undefined)).toBeNull();
    expect(
      helperPendingToPowerPending({ action: 'restart', executeAt: 123, delaySeconds: 10 }),
    ).toEqual({ action: 'restart', executeAt: 123 });
  });
});
