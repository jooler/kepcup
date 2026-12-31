import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { settingsSchema } from '@kepcup/shared';
import type { SecretsService } from '../../src/domain/secrets.js';
import type { CoreLogger } from '../../src/infra/logger.js';
import { DecisionLog, DECISION_LOG_FILE_NAME } from '../../src/decision/log.js';
import { PermissionDecisionService } from '../../src/decision/service.js';
import type {
  PermissionDecisionLogRecord,
  PermissionDecisionRequest,
} from '../../src/decision/types.js';

const root = mkdtempSync(path.join(tmpdir(), 'decision-log-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let counter = 0;
function freshLog(options: { maxBytes?: number; maxBackups?: number } = {}): {
  log: DecisionLog;
  filePath: string;
  dir: string;
} {
  const dir = path.join(root, `case-${(counter += 1)}`);
  const filePath = path.join(dir, DECISION_LOG_FILE_NAME);
  return { log: new DecisionLog({ filePath, ...options }), filePath, dir };
}

function readRecords(filePath: string): PermissionDecisionLogRecord[] {
  const text = readFileSync(filePath, 'utf8').trim();
  if (text.length === 0) return [];
  return text.split('\n').map((line) => JSON.parse(line) as PermissionDecisionLogRecord);
}

function sampleRecord(
  overrides: Partial<PermissionDecisionLogRecord> = {},
): PermissionDecisionLogRecord {
  return {
    ts: '2026-12-26T03:00:00.000Z',
    event: 'permission-decision',
    mode: 'manual',
    approvalKind: 'command',
    provider: 'custom:judge',
    model: 'judge-1',
    hash: '0123456789abcdef',
    cached: false,
    outcome: 'ok',
    verdict: 'safe',
    confidence: 0.9,
    reason: 'ok',
    latencyMs: 12,
    systemPrompt: 'sys',
    userPrompt: 'user',
    rawOutput: '{"verdict":"safe"}',
    ...overrides,
  };
}

describe('DecisionLog (JSONL + rotation)', () => {
  it('appends one JSON object per line and creates the directory on demand', () => {
    const { log, filePath } = freshLog();
    log.append(sampleRecord({ hash: 'a'.repeat(16) }));
    log.append(sampleRecord({ hash: 'b'.repeat(16), verdict: 'needs_approval' }));
    const records = readRecords(filePath);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ event: 'permission-decision', hash: 'a'.repeat(16) });
    expect(records[1]).toMatchObject({ verdict: 'needs_approval' });
  });

  it('rotates to numbered backups when the active file would exceed maxBytes', () => {
    const lineSize = Buffer.byteLength(`${JSON.stringify(sampleRecord())}\n`, 'utf8');
    // Room for two records; the third forces a rotation.
    const { log, filePath, dir } = freshLog({ maxBytes: lineSize * 2 + 1, maxBackups: 2 });
    for (let index = 0; index < 5; index += 1) {
      log.append(sampleRecord({ hash: String(index).repeat(16).slice(0, 16), latencyMs: index }));
    }
    expect(readdirSync(dir).sort()).toEqual([
      DECISION_LOG_FILE_NAME,
      `${DECISION_LOG_FILE_NAME}.1`,
      `${DECISION_LOG_FILE_NAME}.2`,
    ]);
    const active = readRecords(filePath);
    expect(active.map((record) => record.latencyMs)).toEqual([4]);
    const backup1 = readRecords(`${filePath}.1`);
    expect(backup1.map((record) => record.latencyMs)).toEqual([2, 3]);
    const backup2 = readRecords(`${filePath}.2`);
    expect(backup2.map((record) => record.latencyMs)).toEqual([0, 1]);
  });

  it('a single oversized record still lands in a fresh file (no infinite rotation)', () => {
    const { log, filePath } = freshLog({ maxBytes: 10, maxBackups: 1 });
    log.append(sampleRecord());
    expect(readRecords(filePath)).toHaveLength(1);
  });
});

const secrets = {
  redact: (text: string) => text.replaceAll('SECRET-VALUE', '[REDACTED]'),
  names: async () => ['provider:custom:judge'],
  hasValue: async (name: string) => name === 'provider:custom:judge',
  getValue: async () => 'sk-judge',
  registerRedactValue: () => {},
} as unknown as SecretsService;

const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as CoreLogger;

function settingsWithDecision() {
  return settingsSchema.parse({
    modelProviders: [
      {
        id: 'custom:judge',
        vendor: null,
        name: 'Judge',
        baseUrl: 'https://judge.example.com/v1',
        api: 'openai-completions',
        models: [{ id: 'judge-1', capabilities: ['decision'] }],
      },
    ],
    capabilityModels: { decision: { provider: 'custom:judge', model: 'judge-1' } },
  });
}

function request(overrides: Partial<PermissionDecisionRequest> = {}): PermissionDecisionRequest {
  return {
    mode: 'manual',
    modeSource: 'conversation',
    kind: 'command',
    payload: {
      command: 'echo SECRET-VALUE > /tmp/out',
      cwd: '/tmp/work',
      reason: 'write SECRET-VALUE',
    },
    context: { toolName: 'bash', platform: 'darwin' },
    ...overrides,
  };
}

describe('PermissionDecisionService: JSONL call log', () => {
  it('logs the sanitized prompt, raw model output and parsed verdict for an actual call', async () => {
    const { log, filePath } = freshLog();
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      complete: async () =>
        JSON.stringify({
          verdict: 'needs_approval',
          confidence: 0.92,
          reason: '写操作 SECRET-VALUE',
        }),
    });
    const result = await svc.decide(request());
    expect(result).toMatchObject({ verdict: 'needs_approval', cached: false });
    const records = readRecords(filePath);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect(record).toMatchObject({
      event: 'permission-decision',
      mode: 'manual',
      modeSource: 'conversation',
      approvalKind: 'command',
      provider: 'custom:judge',
      model: 'judge-1',
      cached: false,
      outcome: 'ok',
      verdict: 'needs_approval',
      confidence: 0.92,
    });
    expect(typeof record.ts).toBe('string');
    expect(new Date(record.ts).toISOString()).toBe(record.ts);
    expect(record.hash).toMatch(/^[0-9a-f]{16}$/);
    expect(record.systemPrompt).toContain('KepCup 的工具调用权限决策模型');
    expect(record.userPrompt).toContain('"approval_kind": "command"');
    expect(record.userPrompt).toContain('[REDACTED]');
    expect(record.userPrompt).not.toContain('SECRET-VALUE');
    expect(record.rawOutput).toContain('"verdict":"needs_approval"');
    expect(record.rawOutput).not.toContain('SECRET-VALUE');
    expect(record.parsed).toEqual({
      verdict: 'needs_approval',
      confidence: 0.92,
      reason: '写操作 [REDACTED]',
    });
    expect(record.reason).toBe('写操作 [REDACTED]');
    // The whole file never contains the secret.
    expect(readFileSync(filePath, 'utf8')).not.toContain('SECRET-VALUE');
  });

  it('redacts secrets echoed by the model in raw output and reason', async () => {
    const { log, filePath } = freshLog();
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      complete: async () =>
        'garbage SECRET-VALUE {"verdict":"safe","confidence":0.9,"reason":"SECRET-VALUE"}',
    });
    await svc.decide(request());
    const text = readFileSync(filePath, 'utf8');
    expect(text).not.toContain('SECRET-VALUE');
    const record = readRecords(filePath)[0]!;
    expect(record.rawOutput).toContain('[REDACTED]');
  });

  it('records structured DecisionResult with protocol / answers / usage', async () => {
    const { log, filePath } = freshLog();
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      complete: async () => ({
        protocol: 'typesafe-system-one',
        answers: {
          verdict: {
            type: 'choice',
            choice: 'safe',
            confidence: 0.93,
            probabilities: { safe: 0.93, needs_approval: 0.07 },
          },
        },
        reason: 'System One 判定 safe（safe=0.93）',
        usage: { inputTokens: 12, totalTokens: 12 },
        latencyMs: 5,
      }),
    });
    const result = await svc.decide(request());
    expect(result).toMatchObject({ verdict: 'safe', protocol: 'typesafe-system-one' });
    const record = readRecords(filePath)[0]!;
    expect(record).toMatchObject({
      outcome: 'ok',
      protocol: 'typesafe-system-one',
      verdict: 'safe',
      confidence: 0.93,
      usage: { inputTokens: 12, totalTokens: 12 },
      parsed: { verdict: 'safe', confidence: 0.93, reason: 'System One 判定 safe（safe=0.93）' },
    });
    expect(record.answers).toEqual({
      verdict: {
        type: 'choice',
        choice: 'safe',
        confidence: 0.93,
        probabilities: { safe: 0.93, needs_approval: 0.07 },
      },
    });
    expect(record.rawOutput).toBeUndefined();
  });

  it('records cache hits as cached: true without repeating the prompts', async () => {
    const { log, filePath } = freshLog();
    let calls = 0;
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      complete: async () => {
        calls += 1;
        return JSON.stringify({ verdict: 'safe', confidence: 0.95, reason: 'ok' });
      },
    });
    await svc.decide(request());
    const second = await svc.decide(request());
    expect(second).toMatchObject({ verdict: 'safe', cached: true });
    expect(calls).toBe(1);
    const records = readRecords(filePath);
    expect(records).toHaveLength(2);
    expect(records[1]).toMatchObject({
      cached: true,
      outcome: 'cache_hit',
      verdict: 'safe',
      hash: records[0]!.hash,
    });
    expect(records[1]!.systemPrompt).toBeUndefined();
    expect(records[1]!.userPrompt).toBeUndefined();
    expect(records[1]!.rawOutput).toBeUndefined();
  });

  it('records unparseable output as parse_error with the raw text', async () => {
    const { log, filePath } = freshLog();
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      complete: async () => 'I think it is fine',
    });
    const result = await svc.decide(request());
    expect(result?.verdict).toBe('unknown');
    const record = readRecords(filePath)[0]!;
    expect(record).toMatchObject({
      outcome: 'parse_error',
      verdict: 'unknown',
      rawOutput: 'I think it is fine',
      parsed: null,
    });
    expect(record.systemPrompt).toContain('决策模型');
    expect(record.reason).toMatch(/无法解析/);
  });

  it('records provider errors as error with the redacted message', async () => {
    const { log, filePath } = freshLog();
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      complete: async () => {
        throw new Error('upstream failed for SECRET-VALUE');
      },
    });
    const result = await svc.decide(request());
    expect(result?.verdict).toBe('unknown');
    const record = readRecords(filePath)[0]!;
    expect(record.outcome).toBe('error');
    expect(record.error).toBe('upstream failed for [REDACTED]');
    expect(record.reason).toContain('决策模型调用失败');
    expect(readFileSync(filePath, 'utf8')).not.toContain('SECRET-VALUE');
  });

  it('records timeouts as timeout with the prompts and no raw output', async () => {
    const { log, filePath } = freshLog();
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      timeoutMs: 20,
      complete: (req) =>
        new Promise<string>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        }),
    });
    const result = await svc.decide(request());
    expect(result?.reason).toMatch(/超时/);
    const record = readRecords(filePath)[0]!;
    expect(record).toMatchObject({ outcome: 'timeout', verdict: 'unknown', cached: false });
    expect(record.systemPrompt).toBeDefined();
    expect(record.userPrompt).toContain('"approval_kind": "command"');
    expect(record.rawOutput).toBeUndefined();
  });

  it('a broken log destination never breaks the decision', async () => {
    const dir = path.join(root, `broken-${(counter += 1)}`);
    // The log path is a directory -> append fails; the decision still resolves.
    const filePath = path.join(dir, DECISION_LOG_FILE_NAME);
    const warnings: Array<Record<string, unknown>> = [];
    const logger = {
      info: () => {},
      warn: (payload: Record<string, unknown>) => warnings.push(payload),
      error: () => {},
      debug: () => {},
    } as unknown as CoreLogger;
    const log = new DecisionLog({ filePath });
    mkdirSync(filePath, { recursive: true });
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger,
      decisionLog: log,
      complete: async () => JSON.stringify({ verdict: 'safe', confidence: 0.9 }),
    });
    const result = await svc.decide(request());
    expect(result?.verdict).toBe('safe');
    expect(warnings.length).toBeGreaterThan(0);
  });

  it('writes nothing when no decisionLog is provided (unit tests keep the old behaviour)', async () => {
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      complete: async () => JSON.stringify({ verdict: 'safe', confidence: 0.9 }),
    });
    await expect(svc.decide(request())).resolves.toMatchObject({ verdict: 'safe' });
    expect(readdirSync(root).filter((entry) => entry.includes('decision-model'))).toEqual([]);
  });

  it('keeps an oversized raw output bounded in the log', async () => {
    const { log, filePath } = freshLog();
    const huge = 'x'.repeat(60_000);
    const svc = new PermissionDecisionService({
      settings: { get: async () => settingsWithDecision() },
      secrets,
      logger: silentLogger,
      decisionLog: log,
      complete: async () => huge,
    });
    await svc.decide(request());
    const record = readRecords(filePath)[0]!;
    expect(record.outcome).toBe('parse_error');
    expect(record.rawOutput!.length).toBeLessThan(huge.length);
    expect(record.rawOutput).toContain('已截断');
  });

  it('appends to an existing valid JSONL file', () => {
    const { log, filePath, dir } = freshLog();
    mkdirSync(dir, { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(sampleRecord())}\n`, 'utf8');
    log.append(sampleRecord({ latencyMs: 99 }));
    const records = readRecords(filePath);
    expect(records.map((record) => record.latencyMs)).toEqual([12, 99]);
  });
});
