import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { CoreServices } from '../../src/start.js';
import { resolvePaths, type AppPaths } from '../../src/infra/paths.js';
import { bindWorkflowsMethods } from '../../src/rpc/workflows-bindings.js';
import {
  WorkflowService,
  workflowDirFor,
  type WorkflowServiceDeps,
} from '../../src/workflows/service.js';

/** `workflows.save` RPC（P1 桌面端编辑 / 另存）：与 Bot 工具同一实现，成功写盘、失败不写入。 */

const base = mkdtempSync(path.join(tmpdir(), 'kepcup-workflow-bindings-'));
afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const BOT = 'bot_wf_bind';
let counter = 0;

function makeService(): { service: WorkflowService; paths: AppPaths } {
  counter += 1;
  const paths = resolvePaths(path.join(base, `data-${counter}`));
  mkdirSync(paths.home, { recursive: true });
  const runs: WorkflowServiceDeps['runs'] = {
    create: async (input) => ({ id: 'run_1', ...input }) as never,
    update: async (id, patch) => ({ id, ...patch }) as never,
    appendStep: async () => ({ id: 'stp_1' }) as never,
    get: async () => null,
    listActiveByParent: async () => [],
    setParent: async () => {},
  };
  const service = new WorkflowService({
    paths,
    runs,
    clock: { now: () => 1_700_000_000_000 },
  });
  return { service, paths };
}

function bind(service: WorkflowService) {
  return bindWorkflowsMethods({ workflows: service } as unknown as CoreServices).app;
}

const VALID_FLOW = `---
id: greet
name: 问候
description: 打招呼
inputs:
  - name: who
    required: true
steps:
  - id: hello
    type: script
    run: node scripts/hi.mjs
    args: ["{{inputs.who}}"]
---
`;

const INVALID_FLOW = `---
id: greet
name: 问候
steps:
  - id: hello
    type: nope
---
`;

describe('workflows.save RPC 绑定', () => {
  it('成功：写入 workflow.md、走同一校验，可被 workflows.get / list 读回', async () => {
    const { service, paths } = makeService();
    const app = bind(service);
    const spec = app['workflows.save']!;
    const input = spec.input.parse({
      botId: BOT,
      workflowId: 'greet',
      content: VALID_FLOW,
    });
    const output = await spec.handle(input);
    expect(output).toEqual({ ok: true, workflowId: 'greet', valid: true });
    expect(spec.output.safeParse(output).success).toBe(true);
    expect(existsSync(path.join(workflowDirFor(paths, BOT, 'greet'), 'workflow.md'))).toBe(true);

    const detail = await app['workflows.get']!.handle(
      app['workflows.get']!.input.parse({ botId: BOT, workflowId: 'greet' }),
    );
    expect(detail).toMatchObject({ workflowId: 'greet', name: '问候', valid: true });
    expect((detail as { content: string }).content).toBe(VALID_FLOW);

    const listed = await app['workflows.list']!.handle(
      app['workflows.list']!.input.parse({ botId: BOT }),
    );
    expect(
      (listed as { workflows: Array<{ workflowId: string }> }).workflows.map((w) => w.workflowId),
    ).toEqual(['greet']);
  });

  it('非法定义：返回 ok:false + valid:false + 可读原因，不写入（旧文件保留）', async () => {
    const { service, paths } = makeService();
    const app = bind(service);
    const spec = app['workflows.save']!;
    const save = (workflowId: string, content: string) =>
      spec.handle(spec.input.parse({ botId: BOT, workflowId, content }));

    const fresh = (await save('bad', INVALID_FLOW)) as {
      ok: boolean;
      workflowId: string;
      valid: boolean;
      error?: string;
    };
    expect(fresh.ok).toBe(false);
    expect(fresh.valid).toBe(false);
    expect(fresh.workflowId).toBe('bad');
    expect(typeof fresh.error).toBe('string');
    expect(fresh.error!.length).toBeGreaterThan(0);
    expect(existsSync(path.join(workflowDirFor(paths, BOT, 'bad'), 'workflow.md'))).toBe(false);

    // 先成功保存，再用非法内容覆盖：旧文件保留不动。
    expect((await save('greet', VALID_FLOW)).ok).toBe(true);
    const failed = (await save('greet', INVALID_FLOW)) as { ok: boolean; error?: string };
    expect(failed.ok).toBe(false);
    const detail = (await app['workflows.get']!.handle(
      app['workflows.get']!.input.parse({ botId: BOT, workflowId: 'greet' }),
    )) as { content: string };
    expect(detail.content).toBe(VALID_FLOW);

    // 非法 id 同样走 ok:false（不抛错）。
    const badId = (await save('Bad_Id', VALID_FLOW)) as {
      ok: boolean;
      valid: boolean;
      error?: string;
    };
    expect(badId.ok).toBe(false);
    expect(badId.valid).toBe(false);
    expect(badId.error).toContain('工作流 id');
  });

  it('输入按契约校验：空 botId / 空 workflowId 被拒绝', () => {
    const { service } = makeService();
    const spec = bind(service)['workflows.save']!;
    expect(() => spec.input.parse({ botId: '', workflowId: 'w', content: 'x' })).toThrow();
    expect(() => spec.input.parse({ botId: 'b', workflowId: '', content: 'x' })).toThrow();
    expect(() => spec.input.parse({ botId: 'b', workflowId: 'w' })).toThrow();
  });
});
