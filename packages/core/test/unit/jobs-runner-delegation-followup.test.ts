import { describe, expect, it } from 'vitest';
import { JobsRunner } from '../../src/dispatch/jobs-runner.js';
import { systemClock } from '../../src/infra/clock.js';

describe('JobsRunner delegation_followup 分发', () => {
  it('claims a pending delegation_followup job and dispatches to orchestrator.deliverDelegationFollowup', async () => {
    const job = {
      id: 'job_followup_1',
      type: 'delegation_followup',
      bot_id: null,
      conversation_id: null,
      payload_json: JSON.stringify({ followupId: 'dlgf_1' }),
      priority: 1,
      status: 'running',
      attempts: 1,
      run_after: 0,
      created_at: 1,
      updated_at: 1,
    } as never;
    let claimed = false;
    let completed = false;
    const dispatched: unknown[] = [];
    let scheduledRun: (() => Promise<void>) | null = null;
    const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const runner = new JobsRunner({
      jobs: {
        claimNext: async () => {
          if (claimed) return null;
          claimed = true;
          return job;
        },
        complete: async () => {
          completed = true;
        },
        fail: async () => {},
        purgeTerminalOlderThan: async () => 0,
      },
      scheduler: {
        submit: (entry: { run: (signal: AbortSignal) => Promise<void> }) => {
          scheduledRun = () => entry.run(new AbortController().signal);
        },
      },
      orchestrator: {
        deliverDelegationFollowup: async (dispatchedJob: unknown) => {
          dispatched.push(dispatchedJob);
        },
      },
      settings: {
        get: async () => ({ defaultMainModel: 'mock/model', defaultLightModel: 'mock/model' }),
      },
      clock: systemClock,
      engine: {},
      bots: {},
      conversations: {},
      messages: {},
      usage: {},
      runs: {},
      secrets: {},
      logger,
      memory: {},
    } as never);

    await runner.start();
    runner.stop();
    expect(claimed).toBe(true);
    expect(scheduledRun).not.toBeNull();
    await scheduledRun!();
    expect(dispatched).toEqual([job]);
    expect(completed).toBe(true);
  });
});

describe('JobsRunner workflow_run 分发（D74 P1）', () => {
  it('claims a pending workflow_run job and dispatches to orchestrator.runWorkflowJob', async () => {
    const job = {
      id: 'job_wf_1',
      type: 'workflow_run',
      bot_id: 'bot_1',
      conversation_id: 'conv_1',
      payload_json: JSON.stringify({ workflowId: 'weekly-report', inputs: {} }),
      priority: 2,
      status: 'running',
      attempts: 1,
      run_after: 0,
      created_at: 1,
      updated_at: 1,
    } as never;
    let claimed = false;
    let completed = false;
    const dispatched: unknown[] = [];
    let scheduledRun: (() => Promise<void>) | null = null;
    const runner = new JobsRunner({
      jobs: {
        claimNext: async () => {
          if (claimed) return null;
          claimed = true;
          return job;
        },
        complete: async () => {
          completed = true;
        },
        fail: async () => {},
        purgeTerminalOlderThan: async () => 0,
      },
      scheduler: {
        submit: (entry: { run: (signal: AbortSignal) => Promise<void> }) => {
          scheduledRun = () => entry.run(new AbortController().signal);
        },
      },
      orchestrator: {
        runWorkflowJob: async (dispatchedJob: unknown) => {
          dispatched.push(dispatchedJob);
        },
      },
      settings: {
        get: async () => ({ defaultMainModel: 'mock/model', defaultLightModel: 'mock/model' }),
      },
      clock: systemClock,
      engine: {},
      bots: {},
      conversations: {},
      messages: {},
      usage: {},
      runs: {},
      secrets: {},
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      memory: {},
    } as never);

    await runner.start();
    runner.stop();
    expect(claimed).toBe(true);
    expect(scheduledRun).not.toBeNull();
    await scheduledRun!();
    expect(dispatched).toEqual([job]);
    expect(completed).toBe(true);
  });
});
