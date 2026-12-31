import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  isTaskRequest,
  listAllMessages,
  listMessages,
  makeBot,
  openDirect,
  sendBatch,
  startFileServer,
  step,
  waitFor,
  waitForEvent,
  waitForMessage,
  waitForRun,
  type MockChatRequest,
  type MockLlmStep,
  type TestStack,
} from '@kepcup/testkit';
import type { Approval, EnvInstall, Run } from '@kepcup/shared';
import type { Catalog } from '../../src/env/catalog.js';
import { resolvePaths, toolchainPathFor } from '../../src/infra/paths.js';

import { rawMain } from '../support/raw-db.js';

const stacks: TestStack[] = [];
const fileServers: Array<{ stop(): Promise<void> }> = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.cleanup();
  for (const server of fileServers.splice(0)) await server.stop();
});

const FAKE_VERSION = '1.0.0';
const FAKE_ITEM = 'fakeuv';

function platformKey(): string {
  return `${process.platform}-${process.arch}`;
}

/** Builds a tar.gz whose single root dir holds one executable shell script. */
function fakeToolchainArchive(dir: string): { buffer: Buffer; sha256: string } {
  const root = path.join(dir, `${FAKE_ITEM}-${FAKE_VERSION}-bin`);
  mkdirSync(root, { recursive: true });
  const script = path.join(root, FAKE_ITEM);
  writeFileSync(script, '#!/bin/sh\necho "fakeuv 1.0.0"\n');
  chmodSync(script, 0o755);
  const archive = path.join(dir, `${FAKE_ITEM}.tar.gz`);
  execFileSync('tar', ['-czf', archive, '-C', dir, `${FAKE_ITEM}-${FAKE_VERSION}-bin`]);
  const buffer = execFileSync('cat', [archive]);
  return { buffer, sha256: createHash('sha256').update(buffer).digest('hex') };
}

interface FakeEnv {
  catalog: Catalog;
  archiveUrl: string;
}

/** Fake catalog + local file server (tests never hit real release pages). */
async function startFakeEnv(
  overrides: { sha256?: string; sizeBytes?: number } = {},
): Promise<FakeEnv> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-env-fixture-'));
  const { buffer, sha256 } = fakeToolchainArchive(dir);
  const server = await startFileServer({
    [`${FAKE_ITEM}-${FAKE_VERSION}-${platformKey()}.tar.gz`]: buffer,
  });
  fileServers.push(server);
  const archiveUrl = `${server.url}/${FAKE_ITEM}-${FAKE_VERSION}-${platformKey()}.tar.gz`;
  const catalog: Catalog = [
    {
      item: FAKE_ITEM,
      version: FAKE_VERSION,
      displayName: 'FakeUV',
      source: 'http://127.0.0.1/fake-release',
      install: { via: 'archive' },
      platforms: {
        [platformKey()]: {
          url: archiveUrl,
          sha256: overrides.sha256 ?? sha256,
          sizeBytes: overrides.sizeBytes ?? buffer.byteLength,
          kind: 'archive',
        },
      },
      verify: { command: '"{bin}" --version', expect: 'fakeuv 1.0.0' },
    },
  ];
  return { catalog, archiveUrl };
}

async function envList(core: TestStack['core']): Promise<EnvInstall[]> {
  const result = (await core.rpc.call('environment.list')) as { installs: EnvInstall[] };
  return result.installs;
}

/** Builds a tar.gz from a relPath → content map (its root becomes targetDir). */
function fakeArchive(
  dir: string,
  item: string,
  version: string,
  files: Record<string, string>,
): { buffer: Buffer; sha256: string } {
  const root = path.join(dir, `${item}-${version}-pkg`);
  mkdirSync(root, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  const archive = path.join(dir, `${item}.tar.gz`);
  execFileSync('tar', ['-czf', archive, '-C', dir, `${item}-${version}-pkg`]);
  const buffer = execFileSync('cat', [archive]);
  return { buffer, sha256: createHash('sha256').update(buffer).digest('hex') };
}

/**
 * embedding.download（设置页手动下载）的假目录：fake onnxruntime + fake
 * embedding-model。布局按 resolveBinDir / verify 的条目要求构造（真实条目
 * 经 files 安装，但链式前置逻辑只看条目名，archive 假条目即可驱动同一条
 * 代码路径），文件存在也让 LocalEmbedder.ready() 成立。
 */
async function startFakeEmbeddingEnv(): Promise<{ catalog: Catalog }> {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-env-fixture-'));
  const served: Record<string, Buffer> = {};
  const catalog: Catalog = [
    {
      item: 'onnxruntime',
      version: '1.0.0',
      displayName: 'ONNX Runtime',
      source: 'http://127.0.0.1/fake-release',
      install: { via: 'archive' },
      platforms: {},
      verify: { files: ['dist/index.js'] },
    },
    {
      item: 'embedding-model',
      version: '2.0.0',
      displayName: '本地向量模型',
      source: 'http://127.0.0.1/fake-release',
      install: { via: 'archive' },
      platforms: {},
      verify: { files: ['model.onnx', 'vocab.json', 'merges.txt', 'config.json'] },
    },
  ];
  for (const entry of catalog) {
    const payload =
      entry.item === 'onnxruntime'
        ? { 'dist/index.js': 'module.exports = {};\n' }
        : { 'model.onnx': 'fake', 'vocab.json': '{}', 'merges.txt': '', 'config.json': '{}' };
    const { buffer, sha256 } = fakeArchive(dir, entry.item, entry.version, payload);
    served[`${entry.item}-${entry.version}-${platformKey()}.tar.gz`] = buffer;
    entry.platforms[platformKey()] = {
      kind: 'archive',
      sha256,
      sizeBytes: buffer.byteLength,
      url: `${entry.item}.placeholder`,
    };
  }
  const server = await startFileServer(served);
  fileServers.push(server);
  for (const entry of catalog) {
    entry.platforms[platformKey()]!.url =
      `${server.url}/${entry.item}-${entry.version}-${platformKey()}.tar.gz`;
  }
  return { catalog };
}

async function installOf(core: TestStack['core'], item: string): Promise<EnvInstall> {
  return waitFor(
    async () => {
      const installs = await envList(core);
      return (
        installs.find((install) => install.item === item && install.status !== 'installing') ?? null
      );
    },
    { label: `install row for ${item}` },
  );
}

async function pendingEnvironmentApproval(
  core: TestStack['core'],
  conversationId: string,
): Promise<Approval> {
  return waitFor(
    async () => {
      const result = (await core.rpc.call('approvals.list', { conversationId })) as {
        approvals: Approval[];
      };
      return (
        result.approvals.find((a) => a.kind === 'environment' && a.status === 'pending') ?? null
      );
    },
    { label: 'pending environment approval' },
  );
}

/**
 * D75 W2: request_environment is a task's tool (installs change the host; a
 * turn is read-only). The turn whose user text contains `marker` starts a task
 * running `taskSteps`; the task's result wakes a turn that acknowledges it.
 * The install outcome still arrives as an `event` turn.
 */
function envTask(marker: string, taskSteps: MockLlmStep[]): MockLlmStep[] {
  const isMarkerTurn = (req: MockChatRequest) =>
    req.lastUserText().includes(marker) && !req.lastUserText().includes('<trigger reason="task"');
  return [
    step().inTurn().expect(isMarkerTurn).replyToolCall('start_task', {
      title: '装环境',
      instruction: marker,
      source_message_ids: [],
      writes: true,
    }),
    step().inTurn().expect(isMarkerTurn).replyText('好的，我去申请'),
    ...taskSteps.map((taskStep) => taskStep.inTask()),
    step()
      .inTurn()
      .expect((req) => req.lastUserText().includes('<trigger reason="task"'))
      .replyText('申请结果收到了'),
  ];
}

const isEventTurn = (event: string) => (req: MockChatRequest) =>
  !isTaskRequest(req) && req.lastUserText().includes(event);

function waitForTask(core: TestStack['core'], conversationId: string) {
  return waitForRun(core, conversationId, 'completed', { loopType: 'task', timeoutMs: 60_000 });
}

async function lastToolResult(
  core: TestStack['core'],
  conversationId: string,
): Promise<Record<string, unknown>> {
  const runs = (await core.rpc.call('runs.list', { conversationId, limit: 30 })) as { runs: Run[] };
  // created_at 同毫秒并列时 order by 不稳定；run id 是 ULID，字典序即时间序。
  // D75 W2: the request_environment call runs in a task.
  const run = runs.runs
    .filter((r) => r.loopType === 'task')
    .sort((a, b) => (a.id < b.id ? 1 : -1))[0]!;
  const steps = (await core.rpc.call('runs.steps', { runId: run.id })) as {
    steps: Array<{ type: string; payload: Record<string, unknown> }>;
  };
  return steps.steps.filter((s) => s.type === 'tool_result').at(-1)?.payload ?? {};
}

describe('environment manager (P06)', () => {
  it.skipIf(process.platform === 'win32')(
    'approval → download → verify → install → event delivery to the requesting bot',
    async () => {
      const { catalog } = await startFakeEnv();
      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core, llm } = stack;
      const bot = await makeBot(core, '小环');
      const conv = await openDirect(core, bot.id);

      llm.script('mock-main', [
        ...envTask('装一下 fakeuv', [
          step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '构建需要' }),
          step().replyText('已申请，等通知'),
        ]),
        // D153：安装通报触发的轮是后台事务——要告知用户时用 send_message。
        step()
          .inTurn()
          .expect(isEventTurn('environment_installed'))
          .replyToolCall('send_message', { text: '装好了，继续干活' }),
        step()
          .inTurn()
          .expect(isEventTurn('environment_installed'))
          .replyToolCall('skip_reply', { reason: '已告知' }),
      ]);
      await sendBatch(core, conv.id, ['装一下 fakeuv']);

      // 工具立即返回，不阻塞 run（任务书：提交后立即返回）。
      await waitForTask(core, conv.id);
      const submitted = await lastToolResult(core, conv.id);
      expect(submitted['ok']).toBe(true);
      expect(String(submitted['content'])).toContain('已提交');

      const approval = await pendingEnvironmentApproval(core, conv.id);
      expect(approval.payload['item']).toBe(FAKE_ITEM);
      expect(approval.payload['sizeBytes']).toBeGreaterThan(0);
      expect(String(approval.payload['source'])).toContain('127.0.0.1');
      // 卡片消息进了对话。
      const messages = await listMessages(core, conv.id);
      expect(
        messages.some((m) => m.kind === 'card' && m.content['approvalId'] === approval.id),
      ).toBe(true);

      const changedPromise = waitForEvent<{ installs: EnvInstall[] }>(
        core,
        'environment.changed',
        (payload) => payload.installs.some((i) => i.item === FAKE_ITEM && i.status === 'installed'),
        { timeoutMs: 60_000 },
      );
      await core.rpc.call('approvals.decide', { id: approval.id, approve: true });
      const changed = await changedPromise;
      const install = changed.installs.find((i) => i.item === FAKE_ITEM)!;
      expect(install.version).toBe(FAKE_VERSION);
      expect(install.relPath).toBe(`${FAKE_ITEM}/${FAKE_VERSION}`);
      expect(install.sizeBytes).toBeGreaterThan(0);
      expect(install.binDirs.length).toBeGreaterThan(0);
      expect(install.requestedBy).toBe(bot.id);

      const paths = resolvePaths(core.services.paths.home);
      expect(existsSync(toolchainPathFor(paths, FAKE_ITEM, FAKE_VERSION))).toBe(true);
      // 目录留在 toolchains/ 下，下载缓存清空（无残留）。
      expect(readdirSync(paths.toolchainsDir)).toContain(FAKE_ITEM);
      expect(readdirSync(paths.cacheDownloadsDir)).toEqual([]);

      // 安装完成 → event 触发的 run，Bot 继续工作。
      const eventRun = await waitFor(
        async () => {
          const runs = (await core.rpc.call('runs.list', {
            conversationId: conv.id,
            limit: 20,
          })) as {
            runs: Run[];
          };
          return runs.runs.find((r) => r.triggerReason === 'event') ?? null;
        },
        { label: 'event-triggered run', timeoutMs: 30_000 },
      );
      await waitForRun(core, conv.id, 'completed', { timeoutMs: 60_000 });
      expect(eventRun.triggerReason).toBe('event');
      // D153：通知轮是后台事务；触发段带 background，internal 语义不变（事件本身
      // 仍不在可见消息流里）。
      expect(eventRun.background).toBe(true);
      // 上面的 completed 可能还是初始 task run：轮询到通知轮的模型请求真正发出，
      // 再断言它的触发段（否则 inspect 时请求尚未记录）。
      const eventWake = await waitFor(
        async () =>
          llm
            .requestsFor('mock-main')
            .find((req) => req.lastUserText().includes('environment_installed')) ?? null,
        { label: 'environment_installed wake request', timeoutMs: 30_000 },
      );
      expect(eventWake.lastUserText()).toContain('background="true"');
      await waitFor(
        async () =>
          (await listAllMessages(core, conv.id)).some(
            (m) =>
              (m.content as { event?: string; internal?: boolean }).event ===
                'environment_installed' && (m.content as { internal?: boolean }).internal === true,
          )
            ? true
            : null,
        { label: 'internal environment_installed event', timeoutMs: 30_000 },
      );
      expect(
        (await listMessages(core, conv.id)).some(
          (m) => (m.content as { event?: string }).event === 'environment_installed',
        ),
      ).toBe(false);
      const continueMessage = await waitForMessage(
        core,
        conv.id,
        (m) =>
          m.kind === 'text' && m.senderBotId === bot.id && m.content['text'] === '装好了，继续干活',
      );
      expect(continueMessage.runId).toBe(eventRun.id);
    },
    120_000,
  );

  it('checksum mismatch fails the install, leaves no residue and notifies the bot', async () => {
    const { catalog } = await startFakeEnv({ sha256: '0'.repeat(64) });
    const stack = await createTestStack({ envCatalog: catalog });
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '小校');
    const conv = await openDirect(core, bot.id);

    llm.script('mock-main', [
      ...envTask('装 fakeuv', [
        step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '需要' }),
        step().replyText('已申请'),
      ]),
      step().inTurn().expect(isEventTurn('reason="event"')).replyText('好的，失败了我知道了'),
    ]);
    await sendBatch(core, conv.id, ['装 fakeuv']);
    await waitForTask(core, conv.id);
    const approval = await pendingEnvironmentApproval(core, conv.id);
    await core.rpc.call('approvals.decide', { id: approval.id, approve: true });

    const install = await installOf(core, FAKE_ITEM);
    expect(install.status).toBe('failed');

    const paths = resolvePaths(core.services.paths.home);
    // 不留残留：目标目录与下载缓存都干净。
    expect(existsSync(toolchainPathFor(paths, FAKE_ITEM, FAKE_VERSION))).toBe(false);
    expect(existsSync(path.join(paths.toolchainsDir, FAKE_ITEM))).toBe(false);
    expect(readdirSync(paths.cacheDownloadsDir)).toEqual([]);

    // 失败也投递事件给申请的 Bot（任务 4：成功或失败后投递）。
    // 等的是 event 触发的 run 本身：对话里原先那个 turn run 早已 completed，
    // 只等「有 completed 的 run」会在 event run 创建前就返回（CI 上的竞态）。
    await waitFor(
      async () => {
        const runs = (await core.rpc.call('runs.list', { conversationId: conv.id, limit: 20 })) as {
          runs: Run[];
        };
        return runs.runs.find((r) => r.triggerReason === 'event' && r.status === 'completed')
          ? runs.runs
          : null;
      },
      { label: 'completed event-triggered run', timeoutMs: 60_000 },
    ).then((runs) => {
      expect(runs.filter((r) => r.triggerReason === 'event').length).toBe(1);
    });
  }, 120_000);

  it.skipIf(process.platform === 'win32')(
    're-requesting an installed item returns the path immediately without a new approval',
    async () => {
      const { catalog } = await startFakeEnv();
      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core, llm } = stack;
      const bot = await makeBot(core, '小重');
      const conv = await openDirect(core, bot.id);

      llm.script('mock-main', [
        ...envTask('装一下 fakeuv', [
          step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '第一次' }),
          step().replyText('第一次申请'),
        ]),
        // event 触发的续跑（安装完成通知）。
        step().inTurn().expect(isEventTurn('environment_installed')).replyText('装好了，继续干活'),
        ...envTask('再要一次 fakeuv', [
          step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '第二次' }),
          step().replyText('第二次直接拿到'),
        ]),
      ]);
      await sendBatch(core, conv.id, ['装一下 fakeuv']);
      await waitForTask(core, conv.id);
      const approval = await pendingEnvironmentApproval(core, conv.id);
      await core.rpc.call('approvals.decide', { id: approval.id, approve: true });
      await installOf(core, FAKE_ITEM);

      // 等事件 run 结束且 mailbox 真正释放（runningBotIds 会漏掉注册/收尾窗口，
      // 那两个窗口里投递会变成 steer 而不是新 run）。谓词必须映射成 true/null：
      // waitFor 把任何非 null/undefined 值（包括 false）当作已满足。
      await waitFor(
        async () =>
          (core.services.orchestrator?.isMailboxIdle(bot.id, conv.id) ?? false) ? true : null,
        { label: 'mailbox idle', timeoutMs: 30_000 },
      );
      await sendBatch(core, conv.id, ['再要一次 fakeuv']);
      // 等第二个响应 run 走到终态（waitForRun 会被 run1 的 completed 提前满足）。
      await waitFor(
        async () => {
          const runs = (await core.rpc.call('runs.list', {
            conversationId: conv.id,
            limit: 20,
          })) as {
            runs: Run[];
          };
          const mine = runs.runs
            .filter((r) => r.loopType === 'task')
            .sort((a, b) => (a.id < b.id ? 1 : -1));
          return mine.length >= 2 && ['completed', 'failed'].includes(mine[0]!.status)
            ? mine[0]
            : null;
        },
        { label: 'second task terminal', timeoutMs: 60_000 },
      );
      const second = await lastToolResult(core, conv.id);
      expect(second['ok']).toBe(true);
      expect(String(second['content'])).toContain('已可用');
      // 没有新的审批卡片。
      const approvals = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
        approvals: Approval[];
      };
      expect(approvals.approvals.filter((a) => a.kind === 'environment').length).toBe(1);
    },
    120_000,
  );

  it(
    'unknown items return ENV_ITEM_UNKNOWN with the offered list',
    { timeout: 60_000 },
    async () => {
      const { catalog } = await startFakeEnv();
      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core, llm } = stack;
      const bot = await makeBot(core, '小知');
      const conv = await openDirect(core, bot.id);

      llm.script(
        'mock-main',
        envTask('装个不存在的', [
          step().replyToolCall('request_environment', {
            item: 'definitely-not-a-tool',
            reason: '试试',
          }),
          step().replyText('好吧'),
        ]),
      );
      await sendBatch(core, conv.id, ['装个不存在的']);
      await waitForTask(core, conv.id);
      const result = await lastToolResult(core, conv.id);
      expect(result['ok']).toBe(false);
      expect(result['errorCode']).toBe('ENV_ITEM_UNKNOWN');
      expect(String(result['content'])).toContain(FAKE_ITEM);
      // 没有产生审批。
      const approvals = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
        approvals: Approval[];
      };
      expect(approvals.approvals.filter((a) => a.kind === 'environment').length).toBe(0);
    },
    60_000,
  );

  it.skipIf(process.platform === 'win32')(
    'bypass mode auto-approves environment requests',
    async () => {
      const { catalog } = await startFakeEnv();
      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core, llm } = stack;
      const bot = await makeBot(core, '小无');
      const conv = await openDirect(core, bot.id);
      await core.rpc.call('permissions.mode.set', {
        conversationId: conv.id,
        mode: 'bypass',
        acknowledgeRisk: true,
      });

      llm.script('mock-main', [
        ...envTask('装 fakeuv', [
          step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '无人值守' }),
          step().replyText('已自动提交'),
        ]),
        step().inTurn().expect(isEventTurn('reason="event"')).replyText('无人值守装好了'),
      ]);
      await sendBatch(core, conv.id, ['装 fakeuv']);
      await waitForTask(core, conv.id);

      // 不做任何人工决定，安装照样完成。
      const install = await installOf(core, FAKE_ITEM);
      expect(install.status).toBe('installed');
      const approvals = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
        approvals: Approval[];
      };
      const envApproval = approvals.approvals.find((a) => a.kind === 'environment')!;
      expect(envApproval.autoApproved).toBe(true);
      expect(envApproval.status).toBe('approved');
    },
    120_000,
  );

  it.skipIf(process.platform === 'win32')(
    'the environment approval survives the requesting run settling',
    async () => {
      const { catalog } = await startFakeEnv();
      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core, llm } = stack;
      const bot = await makeBot(core, '小存');
      const conv = await openDirect(core, bot.id);

      llm.script('mock-main', [
        ...envTask('装 fakeuv', [
          step().replyToolCall('request_environment', {
            item: FAKE_ITEM,
            reason: '申请后立刻结束',
          }),
          step().replyText('先走了'),
        ]),
        step().inTurn().expect(isEventTurn('reason="event"')).replyText('回来了'),
      ]);
      await sendBatch(core, conv.id, ['装 fakeuv']);
      await waitForTask(core, conv.id);

      // run 已结束，审批仍然 pending（非阻塞路径；run 终态不取消 environment 审批）。
      const approval = await pendingEnvironmentApproval(core, conv.id);
      await core.rpc.call('approvals.decide', { id: approval.id, approve: true });
      const install = await installOf(core, FAKE_ITEM);
      expect(install.status).toBe('installed');
    },
    120_000,
  );

  it.skipIf(process.platform === 'win32')(
    'python via uv: ensures uv first, then installs into UV_PYTHON_INSTALL_DIR',
    async () => {
      // 假 uv：处理 python install/find，落位 cpython-*/bin/python3（真 uv 的布局）。
      const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-env-fixture-'));
      const triple =
        process.platform === 'darwin'
          ? `macos-${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-none`
          : `${process.platform}-${process.arch}-gnu`;
      const pythonRelBin = `cpython-3.12.11-${triple}/bin`;
      const uvRoot = path.join(dir, 'uv-1.0.0-bin');
      mkdirSync(uvRoot, { recursive: true });
      const uvScript = path.join(uvRoot, 'uv');
      writeFileSync(
        uvScript,
        [
          '#!/bin/sh',
          'if [ "$1" = "python" ] && [ "$2" = "install" ]; then',
          '  mkdir -p "$UV_PYTHON_INSTALL_DIR/' + pythonRelBin + '"',
          '  printf "#!/bin/sh\necho \'Python 3.12.11\'\n" > "$UV_PYTHON_INSTALL_DIR/' +
            pythonRelBin +
            '/python3"',
          '  chmod +x "$UV_PYTHON_INSTALL_DIR/' + pythonRelBin + '/python3"',
          '  exit 0',
          'fi',
          'if [ "$1" = "python" ] && [ "$2" = "find" ]; then',
          '  echo "$UV_PYTHON_INSTALL_DIR/' + pythonRelBin + '/python3"',
          '  exit 0',
          'fi',
          'echo "uv 1.0.0"',
          'exit 0',
        ].join('\n'),
      );
      chmodSync(uvScript, 0o755);
      const pyRoot = path.join(dir, 'fakepy-3.12.11-bin');
      mkdirSync(pyRoot, { recursive: true });
      // fakepy 包内容不重要（uv python install 才产出 python），占位即可。
      writeFileSync(path.join(pyRoot, 'placeholder'), 'x');
      const uvArchive = path.join(dir, 'uv.tar.gz');
      execFileSync('tar', ['-czf', uvArchive, '-C', dir, 'uv-1.0.0-bin']);
      const uvBytes = execFileSync('cat', [uvArchive]);
      const server = await startFileServer({ 'uv.tar.gz': uvBytes });
      fileServers.push(server);
      const key = platformKey();
      const catalog: Catalog = [
        {
          item: 'uv',
          version: '1.0.0',
          displayName: 'uv',
          source: 'http://127.0.0.1/fake-release',
          install: { via: 'archive' },
          platforms: {
            [key]: {
              url: `${server.url}/uv.tar.gz`,
              sha256: createHash('sha256').update(uvBytes).digest('hex'),
              sizeBytes: uvBytes.byteLength,
              kind: 'archive',
            },
          },
          verify: { command: '"{bin}" --version', expect: 'uv 1.0.0' },
        },
        {
          item: 'fakepy',
          version: '3.12.11',
          displayName: 'FakePython',
          source: 'http://127.0.0.1/fake-release',
          install: { via: 'uv-python', pythonVersion: '3.12.11' },
          platforms: {
            [key]: { url: '', sha256: '', sizeBytes: 12_345, kind: 'uv-python' },
          },
          verify: { command: '"{bin}" --version', expect: 'Python 3.12.11' },
        },
      ];

      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core } = stack;
      const bot = await makeBot(core, '小链');
      const conv = await openDirect(core, bot.id);
      await core.rpc.call('permissions.mode.set', {
        conversationId: conv.id,
        mode: 'bypass',
        acknowledgeRisk: true,
      });
      await core.services.environment!.request(
        { runId: 'run_uvpy', botId: bot.id, conversationId: conv.id, loopType: 'turn' },
        { item: 'fakepy', reason: '链式安装' },
      );

      const install = await waitFor(
        async () => {
          const installs = await envList(core);
          return installs.find((i) => i.item === 'fakepy' && i.status !== 'installing') ?? null;
        },
        { label: 'fakepy install row', timeoutMs: 60_000 },
      );
      expect(install.status).toBe('installed');
      // uv 作为前置依赖先装好。
      const uvRow = (await envList(core)).find((i) => i.item === 'uv');
      expect(uvRow?.status).toBe('installed');
      // python 的 bin 目录来自 uv python find（cpython-*/bin）。
      expect(install.binDirs[0]).toContain(`cpython-3.12.11-${triple}/bin`);
      const paths = resolvePaths(core.services.paths.home);
      expect(existsSync(toolchainPathFor(paths, 'fakepy', '3.12.11'))).toBe(true);
    },
    120_000,
  );

  it('system item (BR-P06-001): approval runs the OS action, never the archive installer; recheck resolves the waiter', async () => {
    // fixture 目录初始没有可执行文件 → 检测「未安装」。
    const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-env-system-'));
    const actions: string[] = [];
    const key = platformKey();
    const catalog: Catalog = [
      {
        item: 'fakegit',
        version: '2.0.0',
        displayName: 'FakeGit',
        source: 'http://127.0.0.1/fake-release',
        install: { via: 'system', macAction: 'xcode-select', linuxGuide: true },
        platforms: {
          [key]: { url: '', sha256: '', sizeBytes: 0, kind: 'system' },
        },
        verify: { command: '"{bin}" --version', expect: 'fakegit version' },
      },
    ];
    const stack = await createTestStack({
      envCatalog: catalog,
      envManagerHooks: {
        runSystemAction: async (entry) => {
          actions.push(entry.item);
        },
        systemDetectionPath: fixtureDir,
      },
    });
    stacks.push(stack);
    const { core } = stack;
    const bot = await makeBot(core, '小系');
    const conv = await openDirect(core, bot.id);
    await core.rpc.call('permissions.mode.set', {
      conversationId: conv.id,
      mode: 'bypass',
      acknowledgeRisk: true,
    });
    await core.services.environment!.request(
      { runId: 'run_sys', botId: bot.id, conversationId: conv.id, loopType: 'turn' },
      { item: 'fakegit', reason: '系统引导' },
    );
    await waitFor(
      async () =>
        (await listAllMessages(core, conv.id)).some(
          (m) =>
            (m.content as { event?: string; internal?: boolean }).event ===
              'environment_pending_system' &&
            (m.content as { internal?: boolean }).internal === true,
        ),
      { label: 'internal environment_pending_system event', timeoutMs: 30_000 },
    );

    // 不建 toolchains 行、不进 archive 安装器（无假失败行）。
    const installs = await envList(core);
    expect(installs.filter((i) => i.item === 'fakegit').length).toBe(0);
    // macOS 上打开了系统安装器（可注入记录）；Linux 无动作（卡片已给命令）。
    if (process.platform === 'darwin') {
      expect(actions).toEqual(['fakegit']);
    } else {
      expect(actions).toEqual([]);
    }

    // 用户完成安装（fixture 出现可执行文件）→ 设置页「重新检测」→ waiter 收到通知。
    const binDir = path.join(fixtureDir, 'bin');
    mkdirSync(binDir, { recursive: true });
    const exe = path.join(binDir, 'fakegit');
    writeFileSync(exe, '#!/bin/sh\necho "fakegit version 2.0.0"\n');
    chmodSync(exe, 0o755);
    await core.rpc.call('environment.recheck');
    await waitFor(
      async () =>
        (await listAllMessages(core, conv.id)).some(
          (m) => (m.content as { event?: string }).event === 'environment_installed',
        ),
      { label: 'internal environment_installed event after recheck', timeoutMs: 30_000 },
    );
  }, 60_000);

  it('orchestration failure (BR-P06-002): a thrown prerequisite still notifies the requesting bot', async () => {
    // uv-python 项但 catalog 没有 uv 条目 → #ensureUv 抛 ENV_ITEM_UNKNOWN → catch。
    const key = platformKey();
    const catalog: Catalog = [
      {
        item: 'orphanpy',
        version: '3.11.0',
        displayName: 'OrphanPython',
        source: 'http://127.0.0.1/fake-release',
        install: { via: 'uv-python', pythonVersion: '3.11.0' },
        platforms: {
          [key]: { url: '', sha256: '', sizeBytes: 10_000, kind: 'uv-python' },
        },
        verify: { command: '"{bin}" --version', expect: 'Python 3.11.0' },
      },
    ];
    const stack = await createTestStack({ envCatalog: catalog });
    stacks.push(stack);
    const { core } = stack;
    const bot = await makeBot(core, '小孤');
    const conv = await openDirect(core, bot.id);
    await core.rpc.call('permissions.mode.set', {
      conversationId: conv.id,
      mode: 'bypass',
      acknowledgeRisk: true,
    });
    await core.services.environment!.request(
      { runId: 'run_orphan', botId: bot.id, conversationId: conv.id, loopType: 'turn' },
      { item: 'orphanpy', reason: '前置失败' },
    );
    const install = await waitFor(
      async () => {
        const installs = await envList(core);
        return installs.find((i) => i.item === 'orphanpy' && i.status !== 'installing') ?? null;
      },
      { label: 'orphanpy install row', timeoutMs: 30_000 },
    );
    expect(install.status).toBe('failed');
    // catch 路径也必须投递失败事件（internal：只进 Bot 的上下文）。
    await waitFor(
      async () =>
        (await listAllMessages(core, conv.id)).some(
          (m) =>
            (m.content as { event?: string }).event === 'environment_install_failed' &&
            ((m.content as { text?: string }).text ?? '').includes('OrphanPython'),
        ),
      { label: 'internal environment_install_failed event', timeoutMs: 30_000 },
    );
  }, 60_000);

  it('denial (BR-P06-003): refusing the approval notifies the bot', async () => {
    const { catalog } = await startFakeEnv();
    const stack = await createTestStack({ envCatalog: catalog });
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '小拒');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      ...envTask('装一下 fakeuv', [
        step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '会被拒' }),
        step().replyText('已申请'),
      ]),
      step().inTurn().expect(isEventTurn('environment_install_denied')).replyText('知道了，不装了'),
    ]);
    await sendBatch(core, conv.id, ['装一下 fakeuv']);
    await waitForTask(core, conv.id);
    const approval = await pendingEnvironmentApproval(core, conv.id);
    await core.rpc.call('approvals.decide', { id: approval.id, approve: false });

    // 拒绝也投递事件（internal，用户在卡片上做的决定无需再播报）；不产生安装行。
    await waitFor(
      async () =>
        (await listAllMessages(core, conv.id)).some(
          (m) => (m.content as { event?: string }).event === 'environment_install_denied',
        ),
      { label: 'internal environment_install_denied event', timeoutMs: 30_000 },
    );
    await waitForRun(core, conv.id, 'completed', { timeoutMs: 60_000 });
    expect((await envList(core)).filter((i) => i.item === FAKE_ITEM).length).toBe(0);
  }, 120_000);

  it('duplicate request (BR-P06-004): a second request reuses the pending approval', async () => {
    const { catalog } = await startFakeEnv();
    const stack = await createTestStack({ envCatalog: catalog });
    stacks.push(stack);
    const { core, llm } = stack;
    const bot = await makeBot(core, '小复');
    const conv = await openDirect(core, bot.id);
    llm.script('mock-main', [
      ...envTask('第一次申请环境', [
        step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '第一次' }),
        step().replyText('第一次申请'),
      ]),
      ...envTask('第二次申请环境', [
        step().replyToolCall('request_environment', { item: FAKE_ITEM, reason: '第二次' }),
        step().replyText('第二次复用'),
      ]),
    ]);
    await sendBatch(core, conv.id, ['第一次申请环境']);
    await waitForTask(core, conv.id);
    const first = await pendingEnvironmentApproval(core, conv.id);

    // 首张卡未决定时再次申请：复用同一审批，不开新卡。
    await sendBatch(core, conv.id, ['第二次申请环境']);
    // 等第二个响应 run 走到终态（waitForRun 会被 run1 提前满足）。
    await waitFor(
      async () => {
        const runs = (await core.rpc.call('runs.list', { conversationId: conv.id, limit: 20 })) as {
          runs: Run[];
        };
        const mine = runs.runs
          .filter((r) => r.loopType === 'task')
          .sort((a, b) => (a.id < b.id ? 1 : -1));
        return mine.length >= 2 && ['completed', 'failed'].includes(mine[0]!.status)
          ? mine[0]
          : null;
      },
      { label: 'second run terminal', timeoutMs: 60_000 },
    );
    const second = await lastToolResult(core, conv.id);
    expect(String(second['content'])).toContain(first.id);
    const approvals = (await core.rpc.call('approvals.list', { conversationId: conv.id })) as {
      approvals: Approval[];
    };
    expect(approvals.approvals.filter((a) => a.kind === 'environment').length).toBe(1);
  }, 120_000);

  it(
    'startup recovery marks interrupted installs failed',
    { timeout: 60_000 },
    async () => {
      const { catalog } = await startFakeEnv();
      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core } = stack;

      // 伪造一次崩溃残留：一行 installing + 半个目录。
      const mainDb = rawMain(core.services);
      mainDb
        .prepare(
          "insert into env_installs (id, item, version, rel_path, status, requested_by) values ('env_TEST00000000000000000000', 'fakeuv', '1.0.0', 'fakeuv/1.0.0', 'installing', 'bot_X')",
        )
        .run();
      const paths = resolvePaths(core.services.paths.home);
      mkdirSync(toolchainPathFor(paths, 'fakeuv', '1.0.0'), { recursive: true });

      const recovered = await core.services.environment!.recoverInterrupted();
      expect(recovered).toBe(1);
      const installs = await envList(core);
      expect(installs.find((i) => i.id === 'env_TEST00000000000000000000')?.status).toBe('failed');
      // 残留目录被清理。
      expect(existsSync(toolchainPathFor(paths, 'fakeuv', '1.0.0'))).toBe(false);
    },
    60_000,
  );

  it.skipIf(process.platform === 'win32')(
    'settings operations: remove deletes the directory, reinstall works, doctor flags a broken install',
    async () => {
      const { catalog } = await startFakeEnv();
      const stack = await createTestStack({ envCatalog: catalog });
      stacks.push(stack);
      const { core } = stack;
      const bot = await makeBot(core, '小设');
      const conv = await openDirect(core, bot.id);

      // 无人值守下经工具路径申请（自动批准 → 安装完成）。
      await core.rpc.call('permissions.mode.set', {
        conversationId: conv.id,
        mode: 'bypass',
        acknowledgeRisk: true,
      });
      await core.services.environment!.request(
        { runId: 'run_seed', botId: bot.id, conversationId: conv.id, loopType: 'turn' },
        { item: FAKE_ITEM, reason: 'seed' },
      );
      const install = await installOf(core, FAKE_ITEM);
      expect(install.status).toBe('installed');
      const paths = resolvePaths(core.services.paths.home);
      expect(existsSync(toolchainPathFor(paths, FAKE_ITEM, FAKE_VERSION))).toBe(true);

      // 删除：状态 removed + 目录删除（删除级联：Bot/对话删除不删共享工具链，
      // environment.remove 是唯一删除入口）。
      await core.rpc.call('environment.remove', { id: install.id });
      expect((await envList(core)).find((i) => i.id === install.id)?.status).toBe('removed');
      expect(existsSync(toolchainPathFor(paths, FAKE_ITEM, FAKE_VERSION))).toBe(false);

      // reinstall（用户即确认）：重装成功。
      await core.rpc.call('environment.reinstall', { id: install.id });
      await waitFor(
        async () => {
          const rows = await envList(core);
          return rows.find((i) => i.id === install.id && i.status === 'installed') ?? null;
        },
        { label: 'reinstalled', timeoutMs: 60_000 },
      );

      // 体检：删掉可执行文件后 recheck 判为异常（failed），设置页可再次重装。
      rmSync(path.join(toolchainPathFor(paths, FAKE_ITEM, FAKE_VERSION), FAKE_ITEM));
      await core.rpc.call('environment.recheck');
      const unhealthy = await waitFor(
        async () => {
          const rows = await envList(core);
          return rows.find((i) => i.id === install.id && i.status === 'failed') ?? null;
        },
        { label: 'doctor marks broken install failed' },
      );
      expect(unhealthy.status).toBe('failed');
    },
    120_000,
  );

  it('embedding.download（设置页手动下载）：无审批卡直装、已装幂等、待决定卡代批准', async () => {
    const { catalog } = await startFakeEmbeddingEnv();
    const stack = await createTestStack({ envCatalog: catalog });
    stacks.push(stack);
    const { core } = stack;

    // 用户点击即同意：不产生审批卡，直接建行安装（embedding-model 链式带
    // onnxruntime），RPC 同步返回 installing 行。
    const first = (await core.rpc.call('embedding.download')) as { install: EnvInstall | null };
    expect(first.install?.item).toBe('embedding-model');
    expect(first.install?.status).toBe('installing');
    const installed = await installOf(core, 'embedding-model');
    expect(installed.status).toBe('installed');
    expect(installed.approvalId).toBeNull();
    expect((await envList(core)).find((i) => i.item === 'onnxruntime')?.status).toBe('installed');

    // 幂等：已装时返回现状，不新建行、不重装。
    const again = (await core.rpc.call('embedding.download')) as { install: EnvInstall | null };
    expect(again.install?.id).toBe(installed.id);
    expect(again.install?.status).toBe('installed');
    expect((await envList(core)).filter((i) => i.item === 'embedding-model')).toHaveLength(1);

    // 对话里的系统环境申请卡还在待决定时，设置页点击代为批准：
    // 沿原回调链路安装，卡片落为 approved（不留悬挂、不二次下载）。
    const stack2 = await createTestStack({ envCatalog: catalog });
    stacks.push(stack2);
    const bot = await makeBot(stack2.core, '小下');
    const conv = await openDirect(stack2.core, bot.id);
    stack2.core.services.memory!.ensureEmbeddingConfigured(conv.id);
    await pendingEnvironmentApproval(stack2.core, conv.id);
    const result = (await stack2.core.rpc.call('embedding.download')) as {
      install: EnvInstall | null;
    };
    expect(result.install?.item).toBe('embedding-model');
    expect((await installOf(stack2.core, 'embedding-model')).status).toBe('installed');
    const approvals = (await stack2.core.rpc.call('approvals.list', {
      conversationId: conv.id,
    })) as { approvals: Array<{ kind: string; status: string }> };
    expect(approvals.approvals.find((a) => a.kind === 'environment')?.status).toBe('approved');
  }, 120_000);
});
