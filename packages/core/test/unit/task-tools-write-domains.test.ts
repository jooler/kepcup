import { describe, expect, it } from 'vitest';
import {
  buildTaskTools,
  type StartTaskInput,
  type TaskToolFacade,
} from '../../src/tools/task-tools.js';
import type { RunIdentity, ToolDefinition, ToolResult } from '../../src/agent/types.js';

/** D123: `start_task.writes` — boolean | glob array, pass-through to the host (validation lives there). */

const identity: RunIdentity = {
  runId: 'run_t',
  botId: 'bot_1',
  conversationId: 'conv_1',
  loopType: 'turn',
};

function setup() {
  const starts: StartTaskInput[] = [];
  const tasks = {
    start: (_identity: RunIdentity, input: StartTaskInput) => {
      starts.push(input);
      return { taskId: 'run_task', state: 'running' as const, queueReason: null };
    },
  } as unknown as TaskToolFacade;
  const tool = buildTaskTools({ identity, tasks }).find((t) => t.name === 'start_task')!;
  return { starts, tool };
}

async function call(tool: ToolDefinition, extra: Record<string, unknown>): Promise<ToolResult> {
  return tool.execute(
    { title: 't', instruction: 'i', source_message_ids: [], ...extra },
    {
      identity,
      signal: new AbortController().signal,
      terminate: () => {},
      progress: () => {},
    },
  );
}

describe('start_task write domains (D123)', () => {
  it('schema accepts a boolean or a string array and documents the domain semantics', () => {
    const { tool } = setup();
    const schema = JSON.stringify(tool.parameters);
    expect(schema).toContain('"writes"');
    expect(schema).toContain('"anyOf"');
    expect(tool.description).toContain('写域');
    const props = (tool.parameters as { properties: Record<string, unknown> }).properties;
    expect(props['writes']).toBeDefined();
  });

  it('description and writes schema state that omission means read-only and write tasks must be explicit', () => {
    const { tool } = setup();
    // 试产中发现模型高频把写任务按只读派出（未传 writes）：描述与参数说明必须强调显式设置。
    expect(tool.description).toContain('writes 必须显式设置');
    expect(tool.description).toContain('普通任务省略等同 writes=false（只读）');
    expect(tool.description).toContain('接续任务（continues_task_id）省略继承来源任务声明');
    expect(tool.description).toContain('RUN_READ_ONLY');
    expect(tool.description).toContain('拿不准按写任务');
    expect(tool.description).toContain('只有纯只读调研才传 writes=false');
    const schema = JSON.stringify(tool.parameters);
    expect(schema).toContain('显式设置，不要依赖省略的默认值');
    expect(schema).toContain('省略等同 false');
    expect(schema).toContain('拿不准按 true');
  });

  it('passes booleans, glob arrays and omission through unchanged', async () => {
    const { tool, starts } = setup();
    await call(tool, { writes: true });
    await call(tool, { writes: ['apps/renderer/**'] });
    await call(tool, {});
    expect(starts[0]?.writes).toBe(true);
    expect(starts[1]?.writes).toEqual(['apps/renderer/**']);
    expect('writes' in (starts[2] ?? {})).toBe(false);
  });

  it('rejects non-boolean / non-string-array values before reaching the host', async () => {
    const { tool, starts } = setup();
    const result = await call(tool, { writes: 42 });
    expect(result.ok).toBe(false);
    expect(starts).toHaveLength(0);
  });
});
