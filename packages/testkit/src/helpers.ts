import { rm } from 'node:fs/promises';
import {
  BUILTIN_AGENT_RUNTIME,
  type Bot,
  type Conversation,
  type Message,
  type Run,
} from '@kepcup/shared';
import type { CoreHarness } from '@kepcup/core';
import { startMockLlm, step, type MockLlmServer, type MockLlmStep } from './mock-llm.js';
import { createTestCore, createTestHome, type CreateTestCoreOptions } from './fixtures.js';
import type { Keystore } from '@kepcup/core';
import type { TimerScheduler } from '@kepcup/core';

export { startMockLlm };
export type { MockLlmServer };

export interface TestStack {
  core: CoreHarness;
  llm: MockLlmServer;
  cleanup(): Promise<void>;
}

/**
 * Mock model service + a core wired to it via KEPCUP_MOCK_LLM_URL
 * (seeded as the default main/light provider, see core start.ts
 * `seedMockLlm`). Script responses with `llm.script('mock-main', ...)`.
 */
export async function createTestStack(
  options: {
    home?: string;
    keystore?: Keystore;
    env?: NodeJS.ProcessEnv;
    /** P06 test hook: replaces the pinned catalog (never hits real servers). */
    envCatalog?: unknown;
    /** P06 test hooks: system-item action/detection overrides. */
    envManagerHooks?: unknown;
    /** P07 test hook: replaces the configured embedder (deterministic vectors). */
    memoryEmbedder?: unknown;
    /** P10: controllable clock + its paired virtual timer scheduler. */
    clock?: unknown;
    timers?: TimerScheduler;
    /** 任务失败自动重试档位（缺省 [] = 关闭，见 CreateTestCoreOptions）。 */
    taskAutoRetryDelaysMs?: CreateTestCoreOptions['taskAutoRetryDelaysMs'];
    /** P11 test hook: fake browser host (see createFakeBrowserHost). */
    browserRpc?: unknown;
    /** P12 test hook: replaces the enhanced-level backend (Lima/Podman stub). */
    enhancedSandbox?: unknown;
    /** P12 test hook: fake distro-internal toolchain installer (Windows flows). */
    distroInstaller?: unknown;
    /** P12 test hook: platform override for the environment manager. */
    platform?: string;
    /** D72 test hooks (see CreateTestCoreOptions). */
    agentCatalog?: CreateTestCoreOptions['agentCatalog'];
    agentLaunch?: CreateTestCoreOptions['agentLaunch'];
    agentSpawn?: CreateTestCoreOptions['agentSpawn'];
    /** D73 test hooks (see CreateTestCoreOptions). */
    shellRpc?: CreateTestCoreOptions['shellRpc'];
    widgetPreviewRpc?: CreateTestCoreOptions['widgetPreviewRpc'];
    /** D105 test hook: fake computer-use host (see ComputerHostRpc in core). */
    computerRpc?: CreateTestCoreOptions['computerRpc'];
    oauthLoopbackAllowlist?: CreateTestCoreOptions['oauthLoopbackAllowlist'];
    oauthCimdUrl?: CreateTestCoreOptions['oauthCimdUrl'];
    oauthCallbackPorts?: CreateTestCoreOptions['oauthCallbackPorts'];
    oauthPreregisteredClients?: CreateTestCoreOptions['oauthPreregisteredClients'];
    oauthFlowTimeoutMs?: CreateTestCoreOptions['oauthFlowTimeoutMs'];
    toolLockTrustFirstList?: CreateTestCoreOptions['toolLockTrustFirstList'];
    connectorCatalog?: CreateTestCoreOptions['connectorCatalog'];
    mcpbRuntimes?: CreateTestCoreOptions['mcpbRuntimes'];
    directorySync?: CreateTestCoreOptions['directorySync'];
    /** D104 P1-1 test hook (see CoreServicesOptions.pluginMarketplace). */
    pluginMarketplace?: CreateTestCoreOptions['pluginMarketplace'];
    /** D104 P1-2 test hook (see CoreServicesOptions.projectorWrap). */
    projectorWrap?: CreateTestCoreOptions['projectorWrap'];
    /** D138 principal seams (see CreateTestCoreOptions); omit all = single-user. */
    principals?: CreateTestCoreOptions['principals'];
    toolPolicy?: CreateTestCoreOptions['toolPolicy'];
    hostTools?: CreateTestCoreOptions['hostTools'];
    hostPromptSection?: CreateTestCoreOptions['hostPromptSection'];
    botVisibility?: CreateTestCoreOptions['botVisibility'];
    extraBots?: CreateTestCoreOptions['extraBots'];
    workdirRoots?: CreateTestCoreOptions['workdirRoots'];
    permissionCeiling?: CreateTestCoreOptions['permissionCeiling'];
    /** D152：SSH 运维装配开关（缺省不传 = fail closed）。 */
    sshOps?: CreateTestCoreOptions['sshOps'];
  } = {},
): Promise<TestStack> {
  const llm = await startMockLlm();
  const tempHome = options.home ? null : await createTestHome();
  const core = await createTestCore({
    home: options.home ?? tempHome?.home,
    env: { KEPCUP_MOCK_LLM_URL: llm.url, ...options.env },
    ...(options.keystore ? { keystore: options.keystore } : {}),
    ...(options.envCatalog !== undefined ? { envCatalog: options.envCatalog } : {}),
    ...(options.envManagerHooks !== undefined ? { envManagerHooks: options.envManagerHooks } : {}),
    ...(options.memoryEmbedder !== undefined ? { memoryEmbedder: options.memoryEmbedder } : {}),
    ...(options.clock !== undefined ? { clock: options.clock } : {}),
    ...(options.timers !== undefined ? { timers: options.timers } : {}),
    ...(options.taskAutoRetryDelaysMs !== undefined
      ? { taskAutoRetryDelaysMs: options.taskAutoRetryDelaysMs }
      : {}),
    ...(options.browserRpc !== undefined ? { browserRpc: options.browserRpc } : {}),
    ...(options.enhancedSandbox !== undefined ? { enhancedSandbox: options.enhancedSandbox } : {}),
    ...(options.distroInstaller !== undefined ? { distroInstaller: options.distroInstaller } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.agentCatalog !== undefined ? { agentCatalog: options.agentCatalog } : {}),
    ...(options.agentLaunch !== undefined ? { agentLaunch: options.agentLaunch } : {}),
    ...(options.agentSpawn !== undefined ? { agentSpawn: options.agentSpawn } : {}),
    ...(options.shellRpc !== undefined ? { shellRpc: options.shellRpc } : {}),
    ...(options.widgetPreviewRpc !== undefined
      ? { widgetPreviewRpc: options.widgetPreviewRpc }
      : {}),
    ...(options.computerRpc !== undefined ? { computerRpc: options.computerRpc } : {}),
    ...(options.oauthLoopbackAllowlist !== undefined
      ? { oauthLoopbackAllowlist: options.oauthLoopbackAllowlist }
      : {}),
    ...(options.oauthCimdUrl !== undefined ? { oauthCimdUrl: options.oauthCimdUrl } : {}),
    ...(options.oauthPreregisteredClients !== undefined
      ? { oauthPreregisteredClients: options.oauthPreregisteredClients }
      : {}),
    ...(options.oauthCallbackPorts !== undefined
      ? { oauthCallbackPorts: options.oauthCallbackPorts }
      : {}),
    ...(options.oauthFlowTimeoutMs !== undefined
      ? { oauthFlowTimeoutMs: options.oauthFlowTimeoutMs }
      : {}),
    ...(options.toolLockTrustFirstList !== undefined
      ? { toolLockTrustFirstList: options.toolLockTrustFirstList }
      : {}),
    ...(options.connectorCatalog !== undefined
      ? { connectorCatalog: options.connectorCatalog }
      : {}),
    ...(options.mcpbRuntimes !== undefined ? { mcpbRuntimes: options.mcpbRuntimes } : {}),
    ...(options.directorySync !== undefined ? { directorySync: options.directorySync } : {}),
    ...(options.pluginMarketplace !== undefined
      ? { pluginMarketplace: options.pluginMarketplace }
      : {}),
    ...(options.projectorWrap !== undefined ? { projectorWrap: options.projectorWrap } : {}),
    ...(options.principals !== undefined ? { principals: options.principals } : {}),
    ...(options.toolPolicy !== undefined ? { toolPolicy: options.toolPolicy } : {}),
    ...(options.hostTools !== undefined ? { hostTools: options.hostTools } : {}),
    ...(options.hostPromptSection !== undefined
      ? { hostPromptSection: options.hostPromptSection }
      : {}),
    ...(options.botVisibility !== undefined ? { botVisibility: options.botVisibility } : {}),
    ...(options.extraBots !== undefined ? { extraBots: options.extraBots } : {}),
    ...(options.workdirRoots !== undefined ? { workdirRoots: options.workdirRoots } : {}),
    ...(options.permissionCeiling !== undefined
      ? { permissionCeiling: options.permissionCeiling }
      : {}),
    ...(options.sshOps !== undefined ? { sshOps: options.sshOps } : {}),
  });
  return {
    core,
    llm,
    async cleanup() {
      await core.close();
      await llm.stop();
      if (tempHome) await rm(tempHome.home, { recursive: true, force: true });
    },
  };
}

// --- fixtures (docs/dev/05-testing.md "工厂函数") -----------------------------

export function botProfile(
  overrides: { name: string } & Omit<Partial<Bot['profile']>, 'runtime'> & {
      runtime?: Partial<Bot['profile']['runtime']>;
    },
): Bot['profile'] {
  return {
    identity: {
      name: overrides.name,
      avatar: overrides.identity?.avatar,
      bio: overrides.identity?.bio ?? '测试 Bot',
    },
    persona: {
      personality: overrides.persona?.personality ?? '',
      tone: overrides.persona?.tone ?? '',
      style: overrides.persona?.style ?? '',
      values: overrides.persona?.values ?? '',
      sample_dialogues: overrides.persona?.sample_dialogues ?? '',
    },
    role: {
      expertise: overrides.role?.expertise ?? '',
      responsibilities: overrides.role?.responsibilities ?? '',
    },
    boundaries: overrides.boundaries ?? [],
    runtime: {
      model: overrides.runtime?.model ?? '',
      light_model: overrides.runtime?.light_model ?? '',
      network_policy: overrides.runtime?.network_policy ?? 'open',
      network_allowlist: overrides.runtime?.network_allowlist ?? [],
      mcp_server_ids: overrides.runtime?.mcp_server_ids ?? [],
      app_connection_ids: overrides.runtime?.app_connection_ids ?? [],
      browser_profile: overrides.runtime?.browser_profile ?? '',
      message_transport: overrides.runtime?.message_transport ?? '',
      inkcop_agent_keys: overrides.runtime?.inkcop_agent_keys ?? [],
      // D124 能力模型插件：字段带 schema 默认值，fixture 恒补空数组（见 botRuntimeSchema）。
      capability_entries: overrides.runtime?.capability_entries ?? [],
      background_model: overrides.runtime?.background_model ?? '',
      // D145 M2：codemode 开关（缺省开，见 botRuntimeSchema）。
      codemode_enabled: overrides.runtime?.codemode_enabled ?? true,
      agent: { ...BUILTIN_AGENT_RUNTIME, ...overrides.runtime?.agent },
    },
    // P10 guardrails: default profile keeps proactive on; tests override.
    behavior:
      overrides.behavior !== undefined
        ? {
            proactive: overrides.behavior.proactive ?? true,
            quiet_hours: overrides.behavior.quiet_hours ?? null,
            max_proactive_per_day: overrides.behavior.max_proactive_per_day ?? null,
          }
        : { proactive: true, quiet_hours: null, max_proactive_per_day: null },
  };
}

export async function makeBot(
  core: CoreHarness,
  name: string,
  /**
   * runtime 覆写（D145 M3）：任务面 MCP 工具的 exposure 缺省映射是 codemode
   * （Bot 开关开 + 内置引擎任务 run 时不声明给模型）。锁定 D73 / W5 **直接调用
   * 面**语义的集成测试（审批卡 / 污点 / 工具锁定 / Apps 卡）传
   * `{ runtime: { codemode_enabled: false } }` 保持 mock 脚本的直调路径；
   * exposure 映射本身由 core 的 pi-mcp-exposure / mcp-tools 单测覆盖。
   */
  overrides?: { runtime?: Partial<Bot['profile']['runtime']> },
): Promise<Bot> {
  const result = (await core.rpc.call('bots.create', {
    profile: botProfile({
      name,
      ...(overrides?.runtime !== undefined ? { runtime: overrides.runtime } : {}),
    }),
  })) as { bot: Bot };
  return result.bot;
}

export async function openDirect(core: CoreHarness, botId: string): Promise<Conversation> {
  const result = (await core.rpc.call('conversations.openDirect', { botId })) as {
    conversation: Conversation;
  };
  return result.conversation;
}

/**
 * Creates a project conversation (`projects.create`). `leadBotId` defaults to
 * the first member (the WP5 UI will pick the lead explicitly).
 */
export async function makeProject(
  core: CoreHarness,
  title: string,
  memberBotIds: string[],
  options: { leadBotId?: string } = {},
): Promise<Conversation> {
  const result = (await core.rpc.call('projects.create', {
    title,
    leadBotId: options.leadBotId ?? memberBotIds[0]!,
    memberBotIds,
  })) as { conversation: Conversation };
  return result.conversation;
}

export interface ProjectDraft {
  text: string;
  mentions?: string[];
  replyTo?: string | null;
}

/**
 * Sends user messages (with optional structured mentions / replyTo) via
 * `messages.send`. 每条消息独立发送（直发，无待发送队列）——一个数组不再
 * 构成单一批次。
 */
export async function sendDrafts(
  core: CoreHarness,
  conversationId: string,
  drafts: ProjectDraft[],
): Promise<Message[]> {
  const sent: Message[] = [];
  for (const draft of drafts) {
    const result = (await core.rpc.call('messages.send', {
      conversationId,
      text: draft.text,
      ...(draft.mentions !== undefined ? { mentions: draft.mentions } : {}),
      ...(draft.replyTo !== undefined ? { replyTo: draft.replyTo } : {}),
    })) as { message: Message };
    sent.push(result.message);
  }
  return sent;
}

export async function listMembers(core: CoreHarness, conversationId: string) {
  const result = (await core.rpc.call('conversations.members', { conversationId })) as {
    members: Array<{ bot: Bot; joinedAt: number }>;
  };
  return result.members;
}

/** Sends each text as its own user message (直发；遗留批量形参逐条转发). */
export async function sendBatch(
  core: CoreHarness,
  conversationId: string,
  texts: string[],
): Promise<Message[]> {
  const sent: Message[] = [];
  for (const text of texts) {
    const result = (await core.rpc.call('messages.send', {
      conversationId,
      text,
    })) as { message: Message };
    sent.push(result.message);
  }
  return sent;
}

export async function listMessages(core: CoreHarness, conversationId: string): Promise<Message[]> {
  const result = (await core.rpc.call('messages.list', {
    conversationId,
    limit: 200,
  })) as { messages: Message[] };
  return result.messages;
}

/**
 * Domain-level listing: includes the bot-internal system events
 * (INTERNAL_SYSTEM_EVENTS / `internal` 标记) that messages.list filters out
 * — 用户可见性断言走 listMessages，内部事务断言走这里。
 */
export async function listAllMessages(
  core: CoreHarness,
  conversationId: string,
): Promise<Message[]> {
  const domain = core.services.domain;
  if (domain === null) throw new Error('core domain services unavailable');
  return domain.messages.list(conversationId, { limit: 200 });
}

// --- waiting helpers ----------------------------------------------------------

export class TestTimeoutError extends Error {}

export async function waitFor<T>(
  probe: () => T | null | undefined | Promise<T | null | undefined>,
  options: { timeoutMs?: number; intervalMs?: number; label?: string } = {},
): Promise<T> {
  const timeout = options.timeoutMs ?? 15_000;
  const interval = options.intervalMs ?? 25;
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value !== null && value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new TestTimeoutError(`Timed out waiting for ${options.label ?? 'condition'}`);
    }
    await new Promise((r) => setTimeout(r, interval));
  }
}

export async function listRuns(core: CoreHarness, conversationId: string): Promise<Run[]> {
  const result = (await core.rpc.call('runs.list', {
    conversationId,
    limit: 50,
  })) as { runs: Run[] };
  return result.runs;
}

/**
 * Waits for a run in `status`. Defaults to supervisor TURNS (D75; formerly
 * response runs): since P07 every completed turn also spawns a fast `reflection` run, and since P01 the
 * summary/triage loops create rows too — an unfiltered status match would be
 * satisfied by those instead of the run under test.
 */
export function waitForRun(
  core: CoreHarness,
  conversationId: string,
  status: Run['status'],
  options: { timeoutMs?: number; loopType?: Run['loopType'] } = {},
): Promise<Run> {
  const loopType = options.loopType ?? 'turn';
  return waitFor(
    async () =>
      (await listRuns(core, conversationId)).find(
        (r) => r.status === status && r.loopType === loopType,
      ) ?? null,
    { ...options, label: `run in status ${status}` },
  );
}

export function waitForMessage(
  core: CoreHarness,
  conversationId: string,
  predicate: (message: Message) => boolean,
  options: { timeoutMs?: number } = {},
): Promise<Message> {
  return waitFor(async () => (await listMessages(core, conversationId)).find(predicate) ?? null, {
    ...options,
    label: 'matching message',
  });
}

/** Resolves when a matching event arrives on the core event bus. */
export function waitForEvent<P>(
  core: CoreHarness,
  event: Parameters<CoreHarness['onEvent']>[0],
  predicate: (payload: P) => boolean,
  options: { timeoutMs?: number } = {},
): Promise<P> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new TestTimeoutError(`Timed out waiting for event ${String(event)}`));
    }, options.timeoutMs ?? 15_000);
    timer.unref?.();
    const unsubscribe = core.onEvent(event, (payload) => {
      if (predicate(payload as P)) {
        clearTimeout(timer);
        unsubscribe();
        resolve(payload as P);
      }
    });
  });
}

/**
 * D75 scripting helper: the work a reply run used to do now happens in a
 * task. Returns the steps of "the turn starts a task and acknowledges → the
 * task runs `taskSteps` (lane `inTask`) → its result wakes a turn that
 * relays it". Turn steps are lane `inTurn`, so the two lanes may interleave
 * freely on one model script. Omit `relay` when the task ends with an empty
 * result (skip_reply / failure the test does not follow), or when the test
 * scripts the waking turn itself.
 */
export function viaTask(input: {
  taskSteps: MockLlmStep[];
  title?: string;
  instruction?: string;
  writes?: boolean;
  sourceMessageIds?: string[];
  /** D91: capability ids the task mounts (`start_task.capabilities`, e.g. `mcp:srv1`). */
  capabilities?: string[];
  /** The turn's reply after start_task (default '好的，我去处理。'). Ignored with `endTurn`. */
  ack?: string;
  /**
   * D148：脚本真实默认行为——派出成功即结束本轮（`continue_turn: false`），对话轮
   * 没有第二次请求、也就没有 ack 步骤。缺省 false：沿用「派出后对话轮还会回复一条 ack」
   * 的旧脚本形状（mock LLM 对 start_task 缺省补 `continue_turn: true`）。
   */
  endTurn?: boolean;
  /** The waking turn's reply relaying the result. */
  relay?: string;
}): MockLlmStep[] {
  return [
    step()
      .inTurn()
      .replyToolCall('start_task', {
        title: input.title ?? '处理请求',
        instruction: input.instruction ?? '按用户的消息完成这件事',
        source_message_ids: input.sourceMessageIds ?? [],
        writes: input.writes ?? true,
        ...(input.capabilities !== undefined ? { capabilities: input.capabilities } : {}),
        ...(input.endTurn === true ? { continue_turn: false } : {}),
      }),
    ...(input.endTurn === true
      ? []
      : [
          step()
            .inTurn()
            .replyText(input.ack ?? '好的，我去处理。'),
        ]),
    ...input.taskSteps.map((taskStep) => taskStep.inTask()),
    ...(input.relay !== undefined ? [step().inTurn().replyText(input.relay)] : []),
  ];
}
