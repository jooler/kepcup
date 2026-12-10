import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createTestStack, makeBot, openDirect, waitFor } from '@kepcup/testkit';

import { resolvePaths, botHomePath, workspacePathFor } from '../../src/infra/paths.js';

import { rawMain } from '../support/raw-db.js';

/**
 * file 来源的登记前预检（2026-12，修「Wiki 入库失败：… (EISDIR)」反复出现）。
 *
 * 真实故障链：反思 loop 每次对同一个目录提 `workspace_file` 建议 →
 * `wiki_suggestion` 无条件登记 `wiki_ingest` → 入库读目录抛 EISDIR → 三次重试 →
 * 一条 app.notice。现在建议入口按工具同口径预检（目录 / 不存在 / 越界直接丢弃、
 * 不登记），入库 job 自己也兜底成人话，任何入口漏检都不再产生 EISDIR。
 *
 * 本文件不走对话轮（工具侧的同步拒绝已有 wiki.test.ts 覆盖），直接向 jobs 队列
 * 投递 `wiki_suggestion` / `wiki_ingest`，专测 runner 与 job 两条路径。
 */

interface JobRowLite {
  id: string;
  status: string;
  last_error: string | null;
  payload_json: string;
}

describe('P09 Wiki：file 来源的登记前预检与入库兜底', () => {
  let stack: Awaited<ReturnType<typeof createTestStack>>;
  let botId: string;
  let conversationId: string;
  let workspace: string;

  beforeAll(async () => {
    stack = await createTestStack();
    const bot = await makeBot(stack.core, '阿检');
    botId = bot.id;
    conversationId = (await openDirect(stack.core, bot.id)).id;
    workspace = workspacePathFor(
      resolvePaths(stack.core.services.paths.home),
      botId,
      conversationId,
    );
  });

  afterAll(async () => {
    await stack.cleanup();
  });

  const ingestJobs = (): JobRowLite[] =>
    rawMain(stack.core.services)
      .prepare("select id, status, last_error, payload_json from jobs where type = 'wiki_ingest'")
      .all() as JobRowLite[];

  const enqueueSuggestion = async (
    payload: Record<string, unknown>,
    conversation: string | null = conversationId,
  ): Promise<string> =>
    await stack.core.services.domain!.jobs.enqueue({
      type: 'wiki_suggestion',
      botId,
      conversationId: conversation,
      payload,
      priority: 2,
    });

  const waitSuggestionDone = async (jobId: string): Promise<void> => {
    await waitFor(
      () => {
        const row = rawMain(stack.core.services)
          .prepare('select status from jobs where id = ?')
          .get(jobId) as { status: string } | undefined;
        return row?.status === 'done' ? true : null;
      },
      { label: `wiki_suggestion ${jobId} done`, timeoutMs: 30_000 },
    );
  };

  it('workspace_file 指向目录：建议被丢弃，不登记 wiki_ingest、不发失败通知', async () => {
    const dir = path.join(workspace, 'suggest-dir');
    mkdirSync(dir, { recursive: true });
    const before = ingestJobs().length;
    const notices: string[] = [];
    const off = stack.core.onEvent('app.notice', (payload) => {
      notices.push(JSON.stringify(payload));
    });
    try {
      await waitSuggestionDone(
        await enqueueSuggestion({
          sourceType: 'workspace_file',
          ref: dir,
          note: '目录不能直接入库',
        }),
      );
      // 留一个调度窗口，确认丢弃之后 runner 没有继续登记。
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(ingestJobs().length).toBe(before);
      expect(notices).toEqual([]);
    } finally {
      off();
    }
  }, 60_000);

  it('workspace_file 指向真实文件：仍照常登记 wiki_ingest（行为不回归）', async () => {
    const file = path.join(workspace, 'suggest-real.md');
    writeFileSync(file, '# 资料\n\n真实文件内容。\n', 'utf8');
    const before = ingestJobs().length;
    await waitSuggestionDone(
      await enqueueSuggestion({ sourceType: 'workspace_file', ref: file, note: '真实文件' }),
    );
    const fresh = await waitFor(
      () => {
        const rows = ingestJobs();
        return rows.length > before ? rows : null;
      },
      { label: 'wiki_ingest registered from the suggestion', timeoutMs: 30_000 },
    );
    const registered = fresh.find((row) => {
      const payload = JSON.parse(row.payload_json) as { ref?: string; sourceType?: string };
      return payload.ref === file && payload.sourceType === 'file';
    });
    expect(registered).toBeDefined();
  }, 60_000);

  it('相对 file ref：按发起反思的任务 cwd 解析成绝对路径（home 任务）', async () => {
    const home = botHomePath(resolvePaths(stack.core.services.paths.home), botId);
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = path.join(home, 'suggest-home.md');
    writeFileSync(file, '# 资料\n\nhome 里的文件。\n', 'utf8');
    // The reflection suggestion comes from a home task: the runner must resolve
    // the relative ref against that task's cwd, not the conversation workspace.
    const task = await stack.core.services.domain!.runs.create({
      botId,
      conversationId,
      loopType: 'task',
      triggerReason: null,
      triggerMessageIds: [],
      taskTitle: 'home 任务',
      taskWrites: true,
      taskCwd: home,
    });
    const before = ingestJobs().length;
    await waitSuggestionDone(
      await enqueueSuggestion({
        sourceType: 'workspace_file',
        ref: 'suggest-home.md',
        note: 'home 相对路径',
        responseRunId: task.id,
      }),
    );
    const fresh = await waitFor(
      () => {
        const rows = ingestJobs();
        return rows.length > before ? rows : null;
      },
      { label: 'home-relative wiki_ingest registered', timeoutMs: 30_000 },
    );
    const registered = fresh.find((row) => {
      const payload = JSON.parse(row.payload_json) as { ref?: string; sourceType?: string };
      return payload.ref === file && payload.sourceType === 'file';
    });
    expect(registered).toBeDefined();
  }, 60_000);

  it('file 来源没有对话上下文：直接丢弃，不登记', async () => {
    const file = path.join(workspace, 'suggest-real.md');
    const before = ingestJobs().length;
    await waitSuggestionDone(
      await enqueueSuggestion({ sourceType: 'workspace_file', ref: file, note: '没有对话' }, null),
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ingestJobs().length).toBe(before);
  }, 60_000);

  it('直接登记的入库任务遇到目录（绕过工具预检）：失败原因是人话，不含 EISDIR', async () => {
    const dir = path.join(workspace, 'ingest-dir');
    mkdirSync(dir, { recursive: true });
    stack.core.services.wiki!.enqueueIngest({
      owner: { kind: 'bot', id: botId },
      botId,
      conversationId,
      source: { sourceType: 'file', ref: dir, note: '直接登记目录' },
      createdBy: { kind: 'bot', id: botId },
    });
    const failed = await waitFor(
      () => {
        const target = ingestJobs()
          .map((row) => ({
            row,
            payload: JSON.parse(row.payload_json) as { ref?: string },
          }))
          .find((entry) => entry.payload.ref === dir);
        return target !== undefined && target.row.status === 'failed' ? target.row : null;
      },
      { label: 'ingest job failed with a human message', timeoutMs: 60_000 },
    );
    expect(failed.last_error).toContain('不是单个文件（目录不能直接入库）');
    expect(failed.last_error).toContain(dir);
    expect(failed.last_error).not.toContain('EISDIR');
  }, 90_000);
});
