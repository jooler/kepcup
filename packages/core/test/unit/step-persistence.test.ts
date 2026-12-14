import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, RunHandle } from '../../src/agent/types.js';
import {
  persistEngineSteps,
  redactToolArgs,
  scrubSensitiveValues,
} from '../../src/agent/step-persistence.js';

/** In-memory runs double: appendStep + replaceStepPayload over a step list. */
function harness(options: { redact?: (text: string) => string } = {}) {
  const steps: Array<{ id: string; type: string; payload: unknown }> = [];
  const progress: Array<{ toolName?: string; text?: string }> = [];
  let listener: ((event: EngineEvent) => void) | null = null;
  const handle = {
    onEvent: (fn: (event: EngineEvent) => void) => {
      listener = fn;
      return () => undefined;
    },
  } as unknown as RunHandle;
  persistEngineSteps({
    runs: {
      appendStep: (step: { type: string; payload: unknown }) => {
        const row = { id: `stp_${steps.length}`, type: step.type, payload: step.payload };
        steps.push(row);
        return row;
      },
      replaceStepPayload: (id: string, payload: unknown) => {
        const row = steps.find((s) => s.id === id);
        if (row) row.payload = payload;
      },
      stepsForTypes: (_runId: string, types: readonly string[]) =>
        steps.filter((step) => types.includes(step.type)),
    } as never,
    secrets: { redact: options.redact ?? ((text: string) => text) } as never,
    runId: 'run_r',
    handle,
    onProgress: (update) => progress.push(update),
  });
  return { steps, progress, emit: (event: EngineEvent) => listener!(event) };
}

describe('step persistence: tool progress stays on the status line', () => {
  it('transient tool progress is forwarded but not written as a run step', async () => {
    const { steps, progress, emit } = harness();
    emit({ type: 'progress', payload: { text: '正在执行命令 pnpm test', transient: true } });
    // The listener is async now: wait until the event was handled before
    // asserting that it produced no step.
    await vi.waitFor(() => expect(progress).toEqual([{ text: '正在执行命令 pnpm test' }]));
    expect(steps).toHaveLength(0);
  });

  it('meaningful progress (plan / compaction / subagent) is still a step', async () => {
    const { steps, emit } = harness();
    emit({ type: 'progress', payload: { text: '计划 1/2：运行测试' } });
    await vi.waitFor(() =>
      expect(steps[0]).toMatchObject({
        type: 'progress',
        payload: { text: '计划 1/2：运行测试' },
      }),
    );
  });
});

describe('step persistence: per-tool param redaction (W1 sensitive input)', () => {
  it('browser_type with sensitive=true: tool_call args show «redacted:N chars», params object untouched', async () => {
    const { steps, emit } = harness();
    const args = { ref: 'e3', text: 'hunter2-pass', sensitive: true };
    emit({ type: 'tool_call', payload: { toolCallId: 'c1', toolName: 'browser_type', args } });
    expect(args.text).toBe('hunter2-pass');
    await vi.waitFor(() =>
      expect(steps[0]?.payload).toMatchObject({
        args: { ref: 'e3', text: '«redacted:12 chars»', sensitive: true },
      }),
    );
    // Later steps (next request carries the model's own tool call args as
    // JSON text; results; assistant text) never keep the value either.
    emit({
      type: 'tool_result',
      payload: {
        toolCallId: 'c1',
        toolName: 'browser_type',
        ok: true,
        content: '回显 hunter2-pass',
        outcome: 'completed',
      },
    });
    emit({
      type: 'request',
      payload: {
        messages: [
          { role: 'assistant', tool_calls: [{ function: { arguments: JSON.stringify(args) } }] },
        ],
      },
    });
    emit({ type: 'assistant', payload: { text: '已输入 hunter2-pass' } });
    await vi.waitFor(() => expect(steps).toHaveLength(4));
    expect(JSON.stringify(steps)).not.toContain('hunter2-pass');
    expect(steps[1]?.payload).toMatchObject({ outcome: 'completed' });
  });

  it('non-sensitive browser_type keeps its text', async () => {
    const { steps, emit } = harness();
    emit({
      type: 'tool_call',
      payload: {
        toolCallId: 'c1',
        toolName: 'browser_type',
        args: { ref: 'e1', text: '北京天气' },
      },
    });
    await vi.waitFor(() => expect(steps[0]?.payload).toMatchObject({ args: { text: '北京天气' } }));
  });

  it('ssh_exec redacts the command and reason in persisted tool_call args', async () => {
    const { steps, emit } = harness();
    const args = { host_id: 'ssh_h1', command: 'cat /etc/passwd', reason: '检查账号' };
    emit({ type: 'tool_call', payload: { toolCallId: 'c3', toolName: 'ssh_exec', args } });
    // The tool execution itself still sees the original values.
    expect(args.command).toBe('cat /etc/passwd');
    expect(args.reason).toBe('检查账号');
    await vi.waitFor(() =>
      expect(steps[0]?.payload).toMatchObject({
        args: {
          host_id: 'ssh_h1',
          command: '«redacted:15 chars»',
          reason: '«redacted:4 chars»',
        },
      }),
    );
    expect(JSON.stringify(steps)).not.toContain('/etc/passwd');
    expect(JSON.stringify(steps)).not.toContain('检查账号');
    // The table is surfaced through redactToolArgs too (no sensitive flag needed).
    expect(
      redactToolArgs('ssh_exec', { host_id: 'ssh_h1', command: 'uptime', reason: 'r' }).args,
    ).toEqual({
      host_id: 'ssh_h1',
      command: '«redacted:6 chars»',
      reason: '«redacted:1 chars»',
    });
  });

  it('a password field reported at execution time rewrites the already-persisted tool_call step', async () => {
    const { steps, emit } = harness();
    emit({
      type: 'tool_call',
      payload: {
        toolCallId: 'c2',
        toolName: 'browser_type',
        args: { ref: 'e5', text: 'p@ss"word' },
      },
    });
    await vi.waitFor(() =>
      expect(steps[0]?.payload).toMatchObject({ args: { text: 'p@ss"word' } }),
    );
    emit({
      type: 'tool_result',
      payload: {
        toolCallId: 'c2',
        toolName: 'browser_type',
        ok: true,
        content: '已在 e5 输入敏感内容（9 字符，不回显）',
        outcome: 'completed',
        sensitiveParams: ['text'],
      },
    });
    await vi.waitFor(() =>
      expect(steps[0]?.payload).toMatchObject({ args: { ref: 'e5', text: '«redacted:9 chars»' } }),
    );
    emit({
      type: 'request',
      payload: {
        input: [
          { type: 'function_call', arguments: JSON.stringify({ ref: 'e5', text: 'p@ss"word' }) },
        ],
      },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(3));
    expect(JSON.stringify(steps)).not.toContain('p@ss');
    expect(steps[1]?.payload).toMatchObject({ sensitiveParams: ['text'], outcome: 'completed' });
  });

  it('helpers: other tools untouched; short values are not substring-scrubbed', () => {
    expect(redactToolArgs('browser_click', { ref: 'e1', sensitive: true })).toEqual({
      args: { ref: 'e1', sensitive: true },
      values: [],
      entries: [],
    });
    expect(scrubSensitiveValues({ a: 'pin 123 here' }, [{ param: 'text', value: '123' }])).toEqual({
      a: 'pin 123 here',
    });
    expect(redactToolArgs('browser_type', { text: '123', sensitive: true }).args).toEqual({
      text: '«redacted:3 chars»',
      sensitive: true,
    });
  });

  it.each(['true', 'TRUE', '1', 'yes', 1])(
    'a coerced sensitive flag (%j) still redacts the tool_call args',
    async (flag) => {
      const { steps, emit } = harness();
      emit({
        type: 'tool_call',
        payload: {
          toolCallId: 'c1',
          toolName: 'browser_type',
          args: { ref: 'e1', text: 'pw-9876', sensitive: flag },
        },
      });
      // Wait for the step to be written before checking its content (an
      // empty step list would trivially satisfy the negative assertion).
      await vi.waitFor(() => expect(steps).toHaveLength(1));
      expect(JSON.stringify(steps)).not.toContain('pw-9876');
    },
  );

  it('short values (CVV / PIN) are removed structurally from later request steps', async () => {
    const { steps, emit } = harness();
    const args = { ref: 'e7', text: '123', sensitive: true };
    emit({ type: 'tool_call', payload: { toolCallId: 'call_1', toolName: 'browser_type', args } });
    await vi.waitFor(() => expect(steps).toHaveLength(1));
    emit({
      type: 'request',
      payload: {
        messages: [
          // OpenAI chat: arguments as JSON text.
          {
            role: 'assistant',
            tool_calls: [{ id: 'call_1', function: { arguments: JSON.stringify(args) } }],
          },
          // Anthropic: input object.
          { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', input: args }] },
          // pi's validation failure echoes the raw arguments.
          {
            role: 'tool',
            tool_call_id: 'call_1',
            content: `Validation failed\n\nReceived arguments:\n${JSON.stringify(args, null, 2)}`,
          },
          // Unrelated text with the same digits stays intact.
          { role: 'user', content: '订单号 e123 共 123 件' },
        ],
      },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(2));
    const request = JSON.stringify(steps[1]?.payload);
    expect(request).not.toMatch(/\\?"text\\?":\s*\\?"123\\?"/);
    expect(request).toContain('订单号 e123 共 123 件');
    expect(request).toContain('call_1');
  });

  it('identifiers are never scrubbed (call/result pairing survives an OTP-like id)', async () => {
    const { steps, emit } = harness();
    emit({
      type: 'tool_call',
      payload: {
        toolCallId: 'c-482913',
        toolName: 'browser_type',
        args: { ref: 'e1', text: '482913', sensitive: true },
      },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(1));
    emit({
      type: 'tool_result',
      payload: {
        toolCallId: 'c-482913',
        toolName: 'browser_type',
        ok: true,
        content: '已输入 482913',
      },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(2));
    expect(steps[0]?.payload).toMatchObject({ toolCallId: 'c-482913' });
    expect(steps[1]?.payload).toMatchObject({
      toolCallId: 'c-482913',
      content: '已输入 «redacted»',
    });
  });

  it('registering a value rewrites the assistant step and earlier tool_call steps of the run', async () => {
    const { steps, emit } = harness();
    // An earlier attempt (not flagged) and the model's own text, both written
    // before the value is known to be sensitive.
    emit({
      type: 'tool_call',
      payload: {
        toolCallId: 'a1',
        toolName: 'browser_type',
        args: { ref: 'e1', text: 'Secr3t!pw' },
      },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(1));
    emit({
      type: 'tool_result',
      payload: {
        toolCallId: 'a1',
        toolName: 'browser_type',
        ok: false,
        content: '元素已变化',
        errorCode: 'BROWSER_REF_STALE',
      },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(2));
    emit({ type: 'assistant', payload: { text: '我再输入一次 Secr3t!pw' } });
    await vi.waitFor(() => expect(steps).toHaveLength(3));
    emit({
      type: 'tool_call',
      payload: {
        toolCallId: 'a2',
        toolName: 'browser_type',
        args: { ref: 'e2', text: 'Secr3t!pw', sensitive: true },
      },
    });
    // The fourth step is appended only after the earlier steps were rewritten
    // with the newly registered value.
    await vi.waitFor(() => expect(steps).toHaveLength(4));
    expect(JSON.stringify(steps)).not.toContain('Secr3t!pw');
    expect(steps[0]?.payload).toMatchObject({ toolCallId: 'a1' });
  });

  it('a newly registered value rewrites historical assistant / steer steps too', async () => {
    const { steps, emit } = harness();
    emit({ type: 'assistant', payload: { text: '早期思考里有 Secr3t!pw' } });
    await vi.waitFor(() => expect(steps).toHaveLength(1));
    emit({ type: 'steer', payload: { text: '用户注入里有 Secr3t!pw' } });
    await vi.waitFor(() => expect(steps).toHaveLength(2));
    emit({ type: 'assistant', payload: { text: '现在要输入了' } });
    await vi.waitFor(() => expect(steps).toHaveLength(3));
    emit({
      type: 'tool_call',
      payload: {
        toolCallId: 'late',
        toolName: 'browser_type',
        args: { ref: 'e9', text: 'Secr3t!pw', sensitive: true },
      },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(4));
    // The tool_call itself is masked, and the earlier assistant / steer steps
    // are rewritten by the full-history scrub.
    expect(JSON.stringify(steps)).not.toContain('Secr3t!pw');
  });

  it('SecretsService redaction covers assistant text / thinking and steer text', async () => {
    const { steps, emit } = harness({
      redact: (text) => text.split('sk-SECRET').join('[REDACTED]'),
    });
    emit({
      type: 'assistant',
      payload: { text: 'key sk-SECRET', thinking: 'thinking sk-SECRET', stopReason: 'toolUse' },
    });
    await vi.waitFor(() => expect(steps).toHaveLength(1));
    emit({ type: 'steer', payload: { text: '注入 sk-SECRET' } });
    await vi.waitFor(() => expect(steps).toHaveLength(2));
    expect(JSON.stringify(steps)).not.toContain('sk-SECRET');
    expect(JSON.stringify(steps)).toContain('[REDACTED]');
  });
});
