import { describe, expect, test } from 'vitest';
import { AppError, type PowerInvokeInput, type PowerInvokeOutput } from '@kepcup/shared';
import type { RunIdentity, ToolContext, ToolDefinition, ToolResult } from '@kepcup/core';
import { buildPowerTools } from '../../src/tools/power-tools.js';
import type { PowerHostRpc } from '../../src/power/facade.js';

const identity: RunIdentity = {
  runId: 'run_01POWER',
  botId: 'bot_01POWER',
  conversationId: 'conv_01POWER',
  loopType: 'task',
};

function makeContext(): ToolContext & { progressTexts: string[] } {
  const progressTexts: string[] = [];
  return {
    identity,
    signal: new AbortController().signal,
    terminate: () => {},
    progress: (text) => progressTexts.push(text),
    progressTexts,
  };
}

type Recorded = { input: PowerInvokeInput };

function fakePower(result: PowerInvokeOutput | Error): PowerHostRpc & Recorded {
  const calls: PowerInvokeInput[] = [];
  return {
    calls,
    invoke: async (input) => {
      calls.push(input);
      if (result instanceof Error) throw result;
      return result;
    },
  };
}

function powerTool(power: PowerHostRpc): ToolDefinition {
  const tool = buildPowerTools({ identity, power }).find((entry) => entry.name === 'power');
  if (tool === undefined) throw new Error('power tool not registered');
  return tool;
}

async function run(
  power: PowerHostRpc,
  params: Record<string, unknown>,
): Promise<{ result: ToolResult; progressTexts: string[] }> {
  const ctx = makeContext();
  const result = await powerTool(power).execute(params as never, ctx);
  return { result, progressTexts: ctx.progressTexts };
}

describe('power tool (docs/design/70-macos-power-helper.md)', () => {
  test('shutdown without delay delegates once and reports the default helper delay', async () => {
    const power = fakePower({
      action: 'shutdown',
      scheduled: true,
      delaySeconds: 60,
      executeAt: 1_700_000_060_000,
      pending: { action: 'shutdown', executeAt: 1_700_000_060_000 },
    });
    const { result, progressTexts } = await run(power, { action: 'shutdown' });
    expect(power.calls).toEqual([{ action: 'shutdown' }]);
    expect(result.ok).toBe(true);
    expect(result.outcome).toBe('completed');
    expect(result.content).toContain('60 秒后关机');
    expect(result.content).toContain('power action=cancel');
    expect(progressTexts).toEqual(['正在安排关机']);
  });

  test('restart carries delay_seconds through and sleep/cancel reject delays before calling host', async () => {
    const restartPower = fakePower({
      action: 'restart',
      scheduled: true,
      delaySeconds: 120,
      executeAt: 1_700_000_120_000,
      pending: { action: 'restart', executeAt: 1_700_000_120_000 },
    });
    const restart = await run(restartPower, { action: 'restart', delay_seconds: 120 });
    expect(restartPower.calls).toEqual([{ action: 'restart', delaySeconds: 120 }]);
    expect(restart.result.ok).toBe(true);
    expect(restart.result.content).toContain('120 秒后重启');

    for (const action of ['sleep', 'cancel']) {
      const power = fakePower({ action: 'cancel', cancelled: true });
      const { result } = await run(power, { action, delay_seconds: 5 });
      expect(power.calls).toHaveLength(0);
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('POWER_INVALID_REQUEST');
      expect(result.outcome).toBe('not_started');
    }
  });

  test('sleep and cancel return clear success messages', async () => {
    const sleepPower = fakePower({
      action: 'sleep',
      scheduled: true,
      delaySeconds: 0,
      executeAt: 1_700_000_000_000,
      pending: null,
    });
    const sleep = await run(sleepPower, { action: 'sleep' });
    expect(sleepPower.calls).toEqual([{ action: 'sleep' }]);
    expect(sleep.result.ok).toBe(true);
    expect(sleep.result.content).toContain('休眠');

    const cancelPower = fakePower({ action: 'cancel', cancelled: true, pending: null });
    const cancelled = await run(cancelPower, { action: 'cancel' });
    expect(cancelPower.calls).toEqual([{ action: 'cancel' }]);
    expect(cancelled.result.ok).toBe(true);
    expect(cancelled.result.content).toContain('已取消');

    const nothingPower = fakePower({ action: 'cancel', cancelled: false, pending: null });
    const nothing = await run(nothingPower, { action: 'cancel' });
    expect(nothing.result.content).toContain('没有待执行');
  });

  test('rejects malformed params without touching the host', async () => {
    const power = fakePower({ action: 'sleep', scheduled: true, delaySeconds: 0, executeAt: 1 });
    for (const params of [
      { action: 'reboot' },
      { action: 'shutdown', delay_seconds: -1 },
      { action: 'shutdown', delay_seconds: 3601 },
      { action: 'shutdown', delay_seconds: 1.5 },
      { action: 'shutdown', delay_seconds: '60' },
    ]) {
      const { result } = await run(power, params);
      expect(result.ok).toBe(false);
      expect(result.errorCode).toBe('POWER_INVALID_REQUEST');
      expect(result.outcome).toBe('not_started');
    }
    expect(power.calls).toHaveLength(0);
  });

  test('maps host errors to structured guidance and never suggests sudo fallbacks', async () => {
    const cases: Array<{ error: AppError; code: string; contains: string }> = [
      {
        error: new AppError('POWER_UNSUPPORTED', 'unsupported'),
        code: 'POWER_UNSUPPORTED',
        contains: '目前支持 macOS、Windows、Linux',
      },
      {
        error: new AppError(
          'POWER_HELPER_UNAVAILABLE',
          '请让用户在 设置 › 电源控制 中点击「安装电源 helper」',
        ),
        code: 'POWER_HELPER_UNAVAILABLE',
        contains: '不会弹窗',
      },
      {
        error: new AppError('POWER_UNAVAILABLE', 'not connected'),
        code: 'POWER_UNAVAILABLE',
        contains: '桌面端',
      },
      {
        error: new AppError('POWER_ALREADY_PENDING', '已有待执行计划'),
        code: 'POWER_ALREADY_PENDING',
        contains: 'action=cancel',
      },
      {
        error: new AppError('POWER_INVALID_REQUEST', 'bad request'),
        code: 'POWER_INVALID_REQUEST',
        contains: 'bad request',
      },
      {
        error: new AppError('POWER_NOT_CANCELLABLE', '已到执行时间'),
        code: 'POWER_NOT_CANCELLABLE',
        contains: '已到执行时间',
      },
      {
        error: new AppError('POWER_HELPER_ERROR', 'helper exploded'),
        code: 'POWER_HELPER_ERROR',
        contains: 'helper exploded',
      },
    ];
    for (const entry of cases) {
      const { result } = await run(fakePower(entry.error), { action: 'shutdown' });
      expect(result.ok).toBe(false);
      expect(result.outcome).toBe('not_started');
      expect(result.errorCode).toBe(entry.code);
      expect(result.content).toContain(entry.contains);
      expect(result.content).not.toMatch(/请使用 sudo|改用系统|点击系统授权/);
    }
  });

  test('describes the standing authorization and no runtime dialogs', () => {
    const tool = powerTool(fakePower({ action: 'cancel', cancelled: false }));
    expect(tool.name).toBe('power');
    expect(tool.description).toContain('不会弹出任何系统授权框或应用内确认框');
    expect(tool.description).toContain('设置 › 电源控制');
    expect(tool.description).toContain('sudo');
    expect(tool.description).toContain('Windows');
    expect(tool.description).toContain('Linux');
  });
});
