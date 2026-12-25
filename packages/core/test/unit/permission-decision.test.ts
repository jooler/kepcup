import { describe, expect, it, vi } from 'vitest';
import { settingsSchema } from '@kepcup/shared';
import type { CoreLogger } from '../../src/infra/logger.js';
import type { SecretsService } from '../../src/domain/secrets.js';
import {
  PermissionDecisionService,
  parseDecisionOutput,
  type PermissionDecisionServiceDeps,
} from '../../src/decision/service.js';
import type { DecisionModelCompletionInput } from '../../src/decision/model.js';
import { PERMISSION_DECISION_SYSTEM_PROMPT } from '../../src/decision/prompt.js';
import type { PermissionDecisionRequest } from '../../src/decision/types.js';

function settingsWithDecision(configured = true) {
  return settingsSchema.parse({
    modelProviders: configured
      ? [
          {
            id: 'custom:judge',
            vendor: null,
            name: 'Judge',
            baseUrl: 'https://judge.example.com/v1',
            api: 'openai-completions',
            models: [{ id: 'judge-1', capabilities: ['decision'] }],
          },
        ]
      : [],
    capabilityModels: configured
      ? { decision: { provider: 'custom:judge', model: 'judge-1' } }
      : { decision: null },
  });
}

function loggerSpy(): { logger: CoreLogger; entries: Array<Record<string, unknown>> } {
  const entries: Array<Record<string, unknown>> = [];
  const record = (payload: Record<string, unknown>) => entries.push(payload);
  return {
    entries,
    logger: {
      info: record,
      warn: record,
      error: record,
      debug: record,
    } as unknown as CoreLogger,
  };
}

const secrets = {
  redact: (text: string) => text.replaceAll('SECRET-VALUE', '[REDACTED]'),
  names: async () => ['provider:custom:judge'],
  hasValue: async (name: string) => name === 'provider:custom:judge',
  getValue: async () => 'sk-judge',
  registerRedactValue: () => {},
} as unknown as SecretsService;

function service(overrides: Partial<PermissionDecisionServiceDeps> = {}): {
  svc: PermissionDecisionService;
  entries: Array<Record<string, unknown>>;
} {
  const { logger, entries } = loggerSpy();
  const svc = new PermissionDecisionService({
    settings: { get: async () => settingsWithDecision() },
    secrets,
    logger,
    ...overrides,
  });
  return { svc, entries };
}

function input(overrides: Partial<PermissionDecisionRequest> = {}): PermissionDecisionRequest {
  return {
    mode: 'manual',
    modeSource: 'conversation',
    kind: 'command',
    payload: {
      command: 'echo hello > /tmp/out',
      cwd: '/tmp/work',
      reason: 'write a file',
      confirmModeReason: 'no sandbox',
    },
    context: {
      toolName: 'bash',
      botHome: '/data/bots/bot_1/home',
      workspace: '/data/bots/bot_1/workspaces/conv_1',
      workdir: '/tmp/work',
      taskCwd: '/tmp/work',
      platform: 'darwin',
      sensitivePaths: ['/home/u/.ssh'],
    },
    ...overrides,
  };
}

describe('PermissionDecisionService', () => {
  it('returns null when no decision model is configured and never calls a model', async () => {
    const complete = vi.fn();
    const { logger } = loggerSpy();
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision(false) },
      secrets,
      logger,
      complete,
    });
    await expect(svc.decide(input())).resolves.toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });

  it('stays disabled when the decision configuration is incomplete', async () => {
    const complete = vi.fn();
    const { logger } = loggerSpy();
    const partialSettings = [
      // Model declared without the exclusive decision capability.
      settingsSchema.parse({
        modelProviders: [
          {
            id: 'custom:judge',
            vendor: null,
            name: 'Judge',
            baseUrl: 'https://judge.example.com/v1',
            api: 'openai-completions',
            models: [{ id: 'judge-1', capabilities: ['chat'] }],
          },
        ],
        capabilityModels: { decision: { provider: 'custom:judge', model: 'judge-1' } },
      }),
      // Provider instance disabled.
      settingsSchema.parse({
        modelProviders: [
          {
            id: 'custom:judge',
            vendor: null,
            name: 'Judge',
            baseUrl: 'https://judge.example.com/v1',
            api: 'openai-completions',
            enabled: false,
            models: [{ id: 'judge-1', capabilities: ['decision'] }],
          },
        ],
        capabilityModels: { decision: { provider: 'custom:judge', model: 'judge-1' } },
      }),
      // Configured provider/model but no enabled API key.
      settingsWithDecision(),
    ];
    const noKey = {
      ...secrets,
      names: async () => [],
      hasValue: async () => false,
      getValue: async () => null,
    } as unknown as SecretsService;
    for (let index = 0; index < partialSettings.length; index += 1) {
      const svc = new PermissionDecisionService({
        settings: { get: async () => partialSettings[index]! },
        secrets: index === partialSettings.length - 1 ? noKey : secrets,
        logger,
        complete,
      });
      await expect(svc.decide(input())).resolves.toBeNull();
      await expect(svc.isConfigured()).resolves.toBe(false);
    }
    expect(complete).not.toHaveBeenCalled();
  });

  it('sends the policy, permission level, paths and redacted tool call to the model', async () => {
    let captured: DecisionModelCompletionInput | null = null;
    const { svc } = service({
      complete: async (req) => {
        captured = req;
        return JSON.stringify({ verdict: 'needs_approval', confidence: 0.95, reason: '写入' });
      },
    });
    await svc.decide(
      input({
        payload: {
          command: 'echo SECRET-VALUE > /tmp/out',
          cwd: '/tmp/work',
          reason: 'write SECRET-VALUE',
        },
      }),
    );
    expect(captured).not.toBeNull();
    const req = captured!;
    expect(req.provider).toBe('custom:judge');
    expect(req.model).toBe('judge-1');
    expect(req.systemPrompt).toContain('手动确认（manual）');
    expect(req.systemPrompt).toContain('自动授权（auto）');
    expect(req.systemPrompt).toContain('完全控制（bypass）');
    expect(req.systemPrompt).toContain('SSH 远程命令');
    expect(req.systemPrompt).toBe(PERMISSION_DECISION_SYSTEM_PROMPT);
    expect(req.prompt).toContain('"permission_level": "manual"');
    expect(req.prompt).toContain('"approval_kind": "command"');
    expect(req.prompt).toContain('"tool_name": "bash"');
    expect(req.prompt).toContain('"bot_home": "/data/bots/bot_1/home"');
    expect(req.prompt).toContain('"task_cwd": "/tmp/work"');
    expect(req.prompt).toContain('"sensitive_paths"');
    expect(req.prompt).toContain('[REDACTED]');
    expect(req.prompt).not.toContain('SECRET-VALUE');
  });

  it('parses raw / fenced JSON and rejects malformed output as unknown', async () => {
    expect(parseDecisionOutput('{"verdict":"safe","confidence":0.9}')).toMatchObject({
      verdict: 'safe',
      confidence: 0.9,
    });
    expect(
      parseDecisionOutput('```json\n{"verdict":"needs-approval","reason":"x"}\n```'),
    ).toMatchObject({ verdict: 'needs_approval' });
    expect(parseDecisionOutput('not json')).toBeNull();
    expect(parseDecisionOutput('{"verdict":"make-it-safe"}')).toBeNull();

    const malformed = service({ complete: async () => 'not json' });
    const result = await malformed.svc.decide(input());
    expect(result).toMatchObject({ verdict: 'unknown' });
  });

  it('degrades a low-confidence safe verdict to unknown (keeps the card)', async () => {
    const { svc } = service({
      complete: async () => JSON.stringify({ verdict: 'safe', confidence: 0.5 }),
    });
    const result = await svc.decide(input());
    expect(result?.verdict).toBe('unknown');
    expect(result?.reason).toMatch(/置信度/);

    const confident = service({
      complete: async () => JSON.stringify({ verdict: 'safe', confidence: 0.95 }),
    });
    await expect(confident.svc.decide(input())).resolves.toMatchObject({ verdict: 'safe' });
  });

  it('keeps catastrophic and needs_approval verdicts intact', async () => {
    const catastrophic = service({
      complete: async () => JSON.stringify({ verdict: 'catastrophic', confidence: 0.99 }),
    });
    await expect(catastrophic.svc.decide(input())).resolves.toMatchObject({
      verdict: 'catastrophic',
    });
    const needs = service({
      complete: async () => JSON.stringify({ verdict: 'needs_approval', confidence: 0.8 }),
    });
    await expect(needs.svc.decide(input())).resolves.toMatchObject({ verdict: 'needs_approval' });
  });

  it('caches verdicts per request (10 minutes) and expires them', async () => {
    let now = 1_000_000;
    const complete = vi.fn(async () => JSON.stringify({ verdict: 'safe', confidence: 0.9 }));
    const { svc } = service({ complete, now: () => now, cacheTtlMs: 1_000 });
    const first = await svc.decide(input());
    expect(first).toMatchObject({ verdict: 'safe', cached: false });
    const second = await svc.decide(input());
    expect(second).toMatchObject({ verdict: 'safe', cached: true });
    expect(complete).toHaveBeenCalledTimes(1);
    // A different payload is a different cache key.
    await svc.decide(input({ payload: { command: 'ls', cwd: '/tmp/work' } }));
    expect(complete).toHaveBeenCalledTimes(2);
    now += 2_000;
    const afterExpiry = await svc.decide(input());
    expect(afterExpiry).toMatchObject({ verdict: 'safe', cached: false });
    expect(complete).toHaveBeenCalledTimes(3);
  });

  it('does not cache unknown results', async () => {
    const complete = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(JSON.stringify({ verdict: 'safe', confidence: 0.9 }));
    const { svc } = service({ complete });
    await expect(svc.decide(input())).resolves.toMatchObject({ verdict: 'unknown' });
    await expect(svc.decide(input())).resolves.toMatchObject({ verdict: 'safe', cached: false });
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('times out after the configured budget and returns unknown', async () => {
    const { svc, entries } = service({
      timeoutMs: 25,
      complete: (req) =>
        new Promise<string>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });
    const result = await svc.decide(input());
    expect(result?.verdict).toBe('unknown');
    expect(result?.reason).toMatch(/超时/);
    expect(entries.some((entry) => entry['verdict'] === 'unknown')).toBe(true);

    // Even a completion implementation that ignores its abort signal times out.
    const stubborn = service({
      timeoutMs: 25,
      complete: () => new Promise<string>(() => {}),
    });
    const stuck = await stubborn.svc.decide(input());
    expect(stuck?.verdict).toBe('unknown');
    expect(stuck?.reason).toMatch(/超时/);
  });

  it('logs only metadata (hash / verdict / provider / model / latency), never the payload', async () => {
    const { svc, entries } = service({
      complete: async () =>
        JSON.stringify({ verdict: 'needs_approval', confidence: 0.9, reason: 'write' }),
    });
    await svc.decide(
      input({
        payload: { command: 'echo SECRET-VALUE > /tmp/out', cwd: '/tmp/work' },
      }),
    );
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain('SECRET-VALUE');
    expect(serialized).not.toContain('/tmp/work');
    expect(entries.some((entry) => typeof entry['hash'] === 'string')).toBe(true);
    expect(entries.some((entry) => entry['provider'] === 'custom:judge')).toBe(true);
    expect(entries.some((entry) => entry['model'] === 'judge-1')).toBe(true);
    expect(entries.some((entry) => typeof entry['latencyMs'] === 'number')).toBe(true);
  });

  it('caps concurrent model calls at 3 and still answers every caller', async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const { svc } = service({
      maxConcurrency: 3,
      complete: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => releases.push(resolve));
        active -= 1;
        return JSON.stringify({ verdict: 'safe', confidence: 0.9 });
      },
    });
    const calls = Array.from({ length: 5 }, (_, index) =>
      svc.decide(input({ payload: { command: `echo ${index}`, cwd: '/tmp/work' } })),
    );
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    for (let i = 0; i < 3; i += 1) releases.shift()!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    for (let i = 0; i < 2; i += 1) releases.shift()!();
    const results = await Promise.all(calls);
    expect(results.every((result) => result?.verdict === 'safe')).toBe(true);
    expect(peak).toBeLessThanOrEqual(3);
  });
});
