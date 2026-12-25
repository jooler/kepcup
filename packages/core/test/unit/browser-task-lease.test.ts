import { describe, expect, it } from 'vitest';
import type { RunIdentity, ToolContext, ToolDefinition, ToolResult } from '@kepcup/core';
import { createFakeBrowserHost } from '@kepcup/testkit';
import { BrowserTaskLeases } from '../../src/browser/leases.js';
import { buildBrowserTools } from '../../src/tools/browser.js';

function identity(runId: string, botId = 'bot_A', conversationId = 'conv_1'): RunIdentity {
  return { runId, botId, conversationId, loopType: 'task' };
}

function toolFor(
  browser: ReturnType<typeof createFakeBrowserHost>,
  id: RunIdentity,
  leases: BrowserTaskLeases,
  name: string,
): ToolDefinition {
  const found = buildBrowserTools({
    identity: id,
    browser,
    workspacePath: '/tmp/ws',
    workdirPath: null,
    browserLease: leases,
  }).find((tool) => tool.name === name);
  if (found === undefined) throw new Error(`missing tool ${name}`);
  return found as ToolDefinition;
}

function context(signal: AbortSignal = new AbortController().signal): ToolContext {
  return {
    identity: { runId: 'run_ctx', botId: 'bot_A', conversationId: 'conv_1', loopType: 'task' },
    signal,
    terminate: () => {},
    progress: () => {},
  };
}

async function execute(
  tool: ToolDefinition,
  params: unknown,
  signal?: AbortSignal,
): Promise<ToolResult> {
  return tool.execute(params as never, context(signal));
}

describe('BrowserTaskLeases (Bot 级任务租约)', () => {
  it('grants one run at a time per Bot in FIFO order; same run is re-entrant', async () => {
    const leases = new BrowserTaskLeases();
    await leases.acquire('bot_A', 'run_1');
    await leases.acquire('bot_A', 'run_1'); // re-entrant
    expect(leases.ownerOf('bot_A')).toBe('run_1');

    const second = leases.acquire('bot_A', 'run_2');
    const third = leases.acquire('bot_A', 'run_3');
    expect(leases.waitersOf('bot_A')).toEqual(['run_2', 'run_3']);

    let secondDone = false;
    let thirdDone = false;
    void second.then(() => {
      secondDone = true;
    });
    void third.then(() => {
      thirdDone = true;
    });
    await Promise.resolve();
    expect(secondDone).toBe(false);

    leases.releaseRun('run_1');
    await second;
    expect(leases.ownerOf('bot_A')).toBe('run_2');
    expect(thirdDone).toBe(false);

    leases.releaseRun('run_2');
    await third;
    expect(leases.ownerOf('bot_A')).toBe('run_3');

    leases.releaseRun('run_3');
    expect(leases.ownerOf('bot_A')).toBeNull();
    expect(leases.waitersOf('bot_A')).toEqual([]);
  });

  it('different Bots never block each other', async () => {
    const leases = new BrowserTaskLeases();
    await leases.acquire('bot_A', 'run_1');
    await leases.acquire('bot_B', 'run_2');
    expect(leases.ownerOf('bot_A')).toBe('run_1');
    expect(leases.ownerOf('bot_B')).toBe('run_2');
    leases.releaseRun('run_1');
    expect(leases.ownerOf('bot_A')).toBeNull();
    expect(leases.ownerOf('bot_B')).toBe('run_2');
  });

  it('aborting a waiting run removes it and rejects without taking the lease', async () => {
    const leases = new BrowserTaskLeases();
    await leases.acquire('bot_A', 'run_1');
    const controller = new AbortController();
    const waiting = leases.acquire('bot_A', 'run_2', controller.signal);
    const third = leases.acquire('bot_A', 'run_3');
    controller.abort();
    await expect(waiting).rejects.toThrow('执行已取消，停止浏览器操作');
    expect(leases.waitersOf('bot_A')).toEqual(['run_3']);

    leases.releaseRun('run_1');
    await third;
    expect(leases.ownerOf('bot_A')).toBe('run_3');
  });

  it('releaseRun is idempotent and an already-aborted signal rejects immediately', async () => {
    const leases = new BrowserTaskLeases();
    await expect(leases.acquire('bot_A', 'run_x', AbortSignal.abort())).rejects.toThrow(
      '执行已取消',
    );
    leases.releaseRun('run_missing');
    expect(leases.ownerOf('bot_A')).toBeNull();
  });
});

describe('浏览器工具经任务租约跨任务串行（同一 Bot 不被并发任务打断）', () => {
  it('a second run waits until the first run ends; host calls never interleave', async () => {
    const host = createFakeBrowserHost();
    host.setSnapshot({
      title: 'T',
      url: 'https://x.example/',
      elements: [{ ref: 'e1', role: 'button', name: '提交' }],
      elementsTruncated: false,
      text: 'body',
      textTruncated: false,
    });
    host.hold('browser.navigate');
    const leases = new BrowserTaskLeases();
    const runA = identity('run_A', 'bot_A', 'conv_1');
    const runB = identity('run_B', 'bot_A', 'conv_2');

    const aOpen = execute(toolFor(host, runA, leases, 'browser_open'), {
      url: 'https://a.example/',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.calls.map((c) => c.method)).toContain('browser.ensurePage');
    expect(leases.ownerOf('bot_A')).toBe('run_A');

    const bOpen = execute(toolFor(host, runB, leases, 'browser_open'), {
      url: 'https://b.example/',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    // B is queued: no ensurePage / navigate for its run while A is active.
    expect(host.calls.filter((c) => c.method === 'browser.navigate')).toHaveLength(1);
    expect(
      host.calls.filter(
        (c) =>
          c.method === 'browser.ensurePage' &&
          (c.input as { conversationId: string }).conversationId === 'conv_2',
      ),
    ).toHaveLength(0);

    host.release('browser.navigate');
    const resultA = await aOpen;
    expect(resultA.ok).toBe(true);
    expect(leases.ownerOf('bot_A')).toBe('run_A'); // held until run end
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.calls.filter((c) => c.method === 'browser.navigate')).toHaveLength(1);

    leases.releaseRun('run_A');
    const resultB = await bOpen;
    expect(resultB.ok).toBe(true);
    expect(leases.ownerOf('bot_A')).toBe('run_B');
    const navigates = host.calls
      .filter((c) => c.method === 'browser.navigate')
      .map((c) => (c.input as { url: string }).url);
    expect(navigates).toEqual(['https://a.example/', 'https://b.example/']);

    leases.releaseRun('run_B');
    expect(leases.ownerOf('bot_A')).toBeNull();
  });

  it('a run of another Bot proceeds while the first Bot is leased', async () => {
    const host = createFakeBrowserHost();
    host.setSnapshot({
      title: 'T',
      url: 'https://x.example/',
      elements: [],
      elementsTruncated: false,
      text: 'body',
      textTruncated: false,
    });
    const leases = new BrowserTaskLeases();
    const b = identity('run_B', 'bot_B', 'conv_2');
    // Bot A is mid-task holding its lease; Bot B has its own page lease and is
    // not queued behind A.
    await leases.acquire('bot_A', 'run_A');
    const resB = await execute(toolFor(host, b, leases, 'browser_open'), {
      url: 'https://b.example/',
    });
    expect(resB.ok).toBe(true);
    expect(leases.ownerOf('bot_B')).toBe('run_B');
    expect(
      host.calls.some(
        (c) =>
          c.method === 'browser.ensurePage' &&
          (c.input as { botId: string; conversationId: string }).botId === 'bot_B' &&
          (c.input as { conversationId: string }).conversationId === 'conv_2',
      ),
    ).toBe(true);
    leases.releaseRun('run_A');
    leases.releaseRun('run_B');
    // A had no host calls (only its lease was held).
    expect(host.calls.some((c) => (c.input as { botId?: string }).botId === 'bot_A')).toBe(false);
  });

  it('aborting a queued run fails its tool without touching the browser host', async () => {
    const host = createFakeBrowserHost();
    host.setSnapshot({
      title: 'T',
      url: 'https://x.example/',
      elements: [],
      elementsTruncated: false,
      text: 'body',
      textTruncated: false,
    });
    host.hold('browser.navigate');
    const leases = new BrowserTaskLeases();
    const runA = identity('run_A', 'bot_A', 'conv_1');
    const runB = identity('run_B', 'bot_A', 'conv_2');
    const aOpen = execute(toolFor(host, runA, leases, 'browser_open'), {
      url: 'https://a.example/',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const controller = new AbortController();
    const bOpen = toolFor(host, runB, leases, 'browser_open', controller.signal).execute(
      { url: 'https://b.example/' } as never,
      { ...context(controller.signal), identity: runB },
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const resultB = await bOpen;
    expect(resultB.ok).toBe(false);
    expect(resultB.content).toContain('执行已取消');
    expect(
      host.calls.some(
        (c) =>
          c.method === 'browser.ensurePage' &&
          (c.input as { botId: string; conversationId: string }).conversationId === 'conv_2',
      ),
    ).toBe(false);

    host.release('browser.navigate');
    expect((await aOpen).ok).toBe(true);
    leases.releaseRun('run_A');
  });

  it('browser_clear_data also respects the lease (waits until the page owner finishes)', async () => {
    const host = createFakeBrowserHost();
    host.setSnapshot({
      title: 'T',
      url: 'https://x.example/',
      elements: [],
      elementsTruncated: false,
      text: 'body',
      textTruncated: false,
    });
    host.hold('browser.navigate');
    const leases = new BrowserTaskLeases();
    const runA = identity('run_A', 'bot_A', 'conv_1');
    const runB = identity('run_B', 'bot_A', 'conv_1');
    const aOpen = execute(toolFor(host, runA, leases, 'browser_open'), {
      url: 'https://a.example/',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const clearTool = buildBrowserTools({
      identity: runB,
      browser: host,
      workspacePath: '/tmp/ws',
      workdirPath: null,
      browserLease: leases,
    }).find((tool) => tool.name === 'browser_clear_data')!;
    const clearPromise = clearTool.execute({} as never, { ...context(), identity: runB });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.calls.some((c) => c.method === 'browser.clearBotBrowserData')).toBe(false);

    host.release('browser.navigate');
    expect((await aOpen).ok).toBe(true);
    leases.releaseRun('run_A');
    expect((await clearPromise).ok).toBe(true);
    expect(host.calls.filter((c) => c.method === 'browser.clearBotBrowserData')).toHaveLength(1);
  });

  it('browser_close also respects the lease (a turn cannot close a page mid-task)', async () => {
    const host = createFakeBrowserHost();
    host.setSnapshot({
      title: 'T',
      url: 'https://x.example/',
      elements: [],
      elementsTruncated: false,
      text: 'body',
      textTruncated: false,
    });
    host.hold('browser.navigate');
    const leases = new BrowserTaskLeases();
    const runA = identity('run_A', 'bot_A', 'conv_1');
    const runB = identity('run_B', 'bot_A', 'conv_1');
    const aOpen = execute(toolFor(host, runA, leases, 'browser_open'), {
      url: 'https://a.example/',
    });
    await new Promise((resolve) => setTimeout(resolve, 10));

    const closeTool = buildBrowserTools({
      identity: runB,
      browser: host,
      workspacePath: '/tmp/ws',
      workdirPath: null,
      browserLease: leases,
    }).find((tool) => tool.name === 'browser_close')!;
    const closePromise = closeTool.execute({} as never, { ...context(), identity: runB });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(host.calls.some((c) => c.method === 'browser.close')).toBe(false);

    host.release('browser.navigate');
    expect((await aOpen).ok).toBe(true);
    leases.releaseRun('run_A');
    expect((await closePromise).ok).toBe(true);
    expect(host.calls.filter((c) => c.method === 'browser.close')).toHaveLength(1);
  });
});
