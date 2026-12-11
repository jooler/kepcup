import { describe, expect, it } from 'vitest';
import { botProfileSchema, type Bot, type Conversation } from '@kepcup/shared';
import {
  buildAgentRunContext,
  buildAgentSessionPrompt,
  buildSystemPrompt,
} from '../../src/agent/context/system-prompt.js';
import { buildSubagentSystemPrompt } from '../../src/agent/subagent.js';
import { buildTaskBriefSegment, type TaskBrief } from '../../src/dispatch/tasks.js';
import { buildTaskTools } from '../../src/tools/task-tools.js';
import { buildResponseTools } from '../../src/tools/index.js';
import type { RunIdentity } from '../../src/agent/types.js';
import type { ToolGateway } from '../../src/gateway/index.js';
import type { RenderMessageOptions } from '../../src/agent/context/conversation.js';

/**
 * D154 Phase 3: the global prompts describe the three roots (Bot Home /
 * workdir / conversation workspace). The old wording ("workspace 以外",
 * "相对路径以 workdir 为基准", "否则 workspace") must be REPLACED, not
 * appended — these assertions lock the new semantics and the prompt cache
 * shape (stable home path, no folder entries).
 */

const HOME = '/data/bots/bot_self/home';

function makeBot(): Bot {
  return {
    id: 'bot_self',
    name: '小助手',
    avatar: null,
    bio: '测试',
    profile: botProfileSchema.parse({
      identity: { name: '小助手', bio: '测试' },
      persona: { personality: '严谨' },
      role: { expertise: '编程' },
      boundaries: [],
      runtime: { model: '', light_model: '' },
    }),
    status: 'active',
    createdAt: 0,
    updatedAt: 0,
  };
}

function makeConversation(): Conversation {
  return {
    id: 'conv_1',
    type: 'direct',
    title: null,
    directBotId: 'bot_self',
    parentProjectId: null,
    cardTodoId: null,
    fromBotId: null,
    toBotId: null,
    workdirId: null,
    readOnly: false,
    summary: null,
    summaryUptoSeq: 0,
    lastSeq: 0,
    lastReadSeq: 0,
    lastMessageAt: null,
    createdAt: 0,
  };
}

function prompt(
  loop: 'turn' | 'task',
  overrides: Record<string, unknown> = {},
): string {
  return buildSystemPrompt({
    loop,
    bot: makeBot(),
    conversation: makeConversation(),
    timeZone: 'Asia/Shanghai',
    now: new Date(0),
    workspace: { path: '/data/workspace', entries: ['notes.md'], toolchains: ['node'] },
    ...overrides,
  } as never);
}

function toolNames(): RunIdentity {
  return {
    runId: 'run_t',
    botId: 'bot_self',
    conversationId: 'conv_1',
    loopType: 'task',
  };
}

describe('<bot_home> section', () => {
  it('renders between <workdir> and <workspace> when provided', () => {
    const text = prompt('task', { workdir: 'workdir body', botHome: { path: HOME } });
    const homeStart = text.indexOf('<bot_home>\n');
    expect(homeStart).toBeGreaterThan(text.indexOf('</workdir>'));
    expect(homeStart).toBeLessThan(text.indexOf('<workspace>\n'));
    expect(text).toContain(`你的文件夹（Bot 自己的持久工作区，跨对话存在）：${HOME}`);
  });

  it('is omitted entirely when no botHome is provided', () => {
    const text = prompt('task');
    expect(text).not.toContain('<bot_home>\n');
    expect(text).not.toContain('</bot_home>');
  });

  it('states the boundaries without listing the folder entries', () => {
    const text = prompt('turn', { botHome: { path: HOME } });
    const start = text.indexOf('<bot_home>\n');
    const end = text.indexOf('</bot_home>', start);
    const body = text.slice(start, end);
    expect(body).not.toContain('顶层内容');
    expect(body).not.toContain('notes.md');
    expect(body).toContain('不是记忆库');
    expect(body).toContain('不要放密钥');
    expect(body).toContain('cwd: "home"');
    expect(body).toContain('没有绑定工作目录时，任务默认在这里执行');
    expect(body).toContain('ls / find / read');
  });

  it('keeps the same stable path in both loops (prompt cache)', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop, { botHome: { path: HOME } });
      expect(text.match(/<bot_home>\n/g)).toHaveLength(1);
      expect(text).toContain(HOME);
    }
  });

  it('adds the free-operation sentence only when the home is trusted', () => {
    const trusted = prompt('turn', { botHome: { path: HOME, trusted: true } });
    expect(trusted).toContain(
      '用户已允许你在自己的文件夹内自由操作：任何对话轮或任务都可以直接读写、整理这里的文件，不需要再申请授权。',
    );
    // The credential advice stays; the home section still lists no entries.
    expect(trusted).toContain('不要放密钥');
    const homeStart = trusted.indexOf('<bot_home>\n');
    const homeEnd = trusted.indexOf('</bot_home>', homeStart);
    expect(trusted.slice(homeStart, homeEnd)).not.toContain('顶层内容');
    for (const loop of ['turn', 'task'] as const) {
      const strict = prompt(loop, { botHome: { path: HOME, trusted: false } });
      expect(strict).not.toContain('用户已允许你在自己的文件夹内自由操作');
      expect(strict).toContain('没有绑定工作目录时，任务默认在这里执行');
    }
  });
});

describe('workspace wording (D154)', () => {
  it('describes the conversation workspace as a temporary area', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop, { workdir: 'workdir body', botHome: { path: HOME } });
      expect(text).toContain('对话临时区');
      expect(text).toContain('随对话删除、跨对话不共享');
      expect(text).toContain('Bot 文件夹（见 <bot_home>）');
      // The old relative-path rules are replaced, not appended.
      expect(text).not.toContain('文件工具的相对路径以 workdir 为基准');
      expect(text).not.toContain('文件工具的相对路径以 workspace 为基准');
    }
  });

  it('turn names its own workdir/workspace base while tasks follow their own cwd', () => {
    const turn = prompt('turn', { workdir: 'workdir body', botHome: { path: HOME } });
    expect(turn).toContain(
      '对话轮以绑定的 workdir 为基准（未绑定则本对话 workspace）；任务以各自 cwd 为基准（workdir / home / workspace）',
    );
    const task = prompt('task', { workdir: 'workdir body', botHome: { path: HOME } });
    expect(task).toContain(
      '相对路径与命令工作目录跟随本次任务的 cwd（workdir / home / workspace）',
    );
  });
});

describe('self-management and notes (D154)', () => {
  it('adds the bot folder to self-management with its boundaries', () => {
    const text = prompt('task');
    expect(text).toContain('你的文件夹（见 <bot_home>）');
    expect(text).toContain('不是记忆库、知识库或凭据库');
    expect(text).toContain('不要把用户项目文件搬进来');
  });

  it('mentions the Bot folder in the temporary-file cleanup rule of both loops', () => {
    expect(prompt('turn')).toContain('Bot 文件夹');
    expect(prompt('task')).toContain('Bot 文件夹');
    expect(prompt('turn')).toContain('不要留在仓库、workspace 或 Bot 文件夹里');
    expect(prompt('task')).toContain('不要留在仓库、workspace 或 Bot 文件夹里');
  });
});

describe('task platform rules (D154)', () => {
  it('names the three cwd kinds and the home write rule', () => {
    const text = prompt('task');
    expect(text).toContain('任务 cwd 是 workdir / home / workspace 之一');
    expect(text).toContain('写 Bot 文件夹（home）必须用 cwd: "home" 的任务');
    expect(text).toContain('home 不需要 acquire_workdir_write');
    expect(text).toContain('相对路径以本次任务的 cwd 为基准');
  });

  it('switches the home write rules to the trusted variant only when enabled', () => {
    const trusted = prompt('task', { botHome: { path: HOME, trusted: true } });
    expect(trusted).toContain('你的 Bot 文件夹（home）默认可写');
    expect(trusted).toContain('任何 run（对话轮、任务、子代理）都可以直接读写自己的 home');
    expect(trusted).not.toContain('写 Bot 文件夹（home）必须用 cwd: "home" 的任务');
    expect(trusted).not.toContain('写 home 用 cwd: "home" 的任务，任务启动即持 home 写租约');
    expect(trusted).not.toContain('对话轮与非 home 任务写 home 会被拒绝');

    const strict = prompt('task', { botHome: { path: HOME, trusted: false } });
    expect(strict).toContain('写 Bot 文件夹（home）必须用 cwd: "home" 的任务');
    expect(strict).toContain('对话轮与非 home 任务写 home 会被拒绝');
    expect(strict).not.toContain('你的 Bot 文件夹（home）默认可写');
  });

  it('no longer contains the old platform wording', () => {
    for (const loop of ['turn', 'task'] as const) {
      const text = prompt(loop);
      expect(text).not.toContain('读取 workspace 以外的普通文件可直接进行');
      expect(text).not.toContain('处理 workdir 中的文件时以该目录为默认工作目录');
      expect(text).not.toContain(
        '默认只在工作目录（对话绑定的 workdir；未绑定时是你的 workspace）',
      );
    }
  });

  it('turn rules carry the no-workdir / background defaults and the home write rule', () => {
    const text = prompt('turn');
    expect(text).toContain('没有 workdir 时默认');
    expect(text).toContain('后台写任务即使绑定 workdir 也默认 home');
    expect(text).toContain('写 home 必须用 cwd: "home" 的任务');
    expect(text).toContain('不要把用户项目文件搬进 home');
  });

  it('turn rules switch the home write rule with trust mode', () => {
    const trusted = prompt('turn', { botHome: { path: HOME, trusted: true } });
    expect(trusted).toContain('你的 Bot 文件夹（home）默认可写：你与任务都可以直接读写自己的 home');
    expect(trusted).not.toContain('写 home 必须用 cwd: "home" 的任务（任务启动即持 home 写租约）');
    expect(trusted).toContain('workspace 这一轮只读');
    expect(trusted).toContain('除了你自己的 Bot 文件夹（默认可写');
    const strict = prompt('turn', { botHome: { path: HOME, trusted: false } });
    expect(strict).toContain('写 home 必须用 cwd: "home" 的任务（任务启动即持 home 写租约）');
    expect(strict).not.toContain('你的 Bot 文件夹（home）默认可写：你与任务');
    expect(strict).toContain('这一轮只读；任务按各自 cwd 读写');
    expect(strict).not.toContain('除了你自己的 Bot 文件夹（默认可写');
  });

  it('switches the no-grant access line with trust mode', () => {
    const access = { sandboxAvailable: true, grants: [] };
    const trusted = prompt('turn', {
      botHome: { path: HOME, trusted: true },
      access,
    });
    expect(trusted).toContain(
      '当前有效授权：无（敏感位置与 cwd 和对话 workspace 之外的写入需要用户授权；你自己的 Bot 文件夹默认可写，不需要授权）',
    );
    const strict = prompt('turn', { botHome: { path: HOME, trusted: false }, access });
    expect(strict).toContain(
      '当前有效授权：无（敏感位置与 cwd 和对话 workspace 之外的写入需要用户授权）。',
    );
    expect(strict).not.toContain('你自己的 Bot 文件夹默认可写，不需要授权');
  });

  it('background context tells background write tasks to default to home, never the workdir', () => {
    const turn = prompt('turn', { background: true });
    expect(turn).toContain('你派出的后台写任务默认在 home（你的 Bot 文件夹）执行');
    expect(turn).toContain('后台只读任务按普通默认（有可用 workdir 用 workdir，否则 home）');
    const task = prompt('task', { background: true });
    expect(task).toContain(
      '后台写任务默认写你的文件夹（home），即使对话绑定了 workdir；也可以显式写 workspace；不得写用户的 workdir',
    );
  });
});

describe('project rules (D154)', () => {
  it('states that the project workdir is shared while each Bot home is private', () => {
    const lead = prompt('turn', {
      conversation: { ...makeConversation(), type: 'project' },
      projectRole: 'lead',
    });
    expect(lead).toContain('项目 workdir 是共享的');
    expect(lead).toContain('每个 Bot 的 Bot 文件夹（home）是自己的');
    const member = prompt('turn', {
      conversation: { ...makeConversation(), type: 'project' },
      projectRole: 'member',
    });
    expect(member).toContain('项目 workdir 是共享的');
    expect(member).toContain('每个 Bot 的 Bot 文件夹（home）是自己的');
  });
});

describe('tool descriptions (D154)', () => {
  it('start_task documents home, the background default and no home write domains', () => {
    const tool = buildTaskTools({
      identity: toolNames(),
      tasks: {} as never,
    }).find((candidate) => candidate.name === 'start_task')!;
    expect(tool.description).toContain('home');
    expect(tool.description).toContain('后台写任务默认 home');
    expect(tool.description).toContain('不支持写域');
    const schema = JSON.stringify(tool.parameters);
    expect(schema).toContain('后台写任务同样不支持 glob 写域');
    expect(schema).toContain('禁止 workdir、worktree 与 glob 写域');
  });

  it('acquire_workdir_write tells the model home needs no lease', async () => {
    const tools = await buildResponseTools({
      identity: toolNames(),
      deps: {
        gateway: {} as unknown as ToolGateway,
      } as never,
    });
    const tool = tools.find((candidate) => candidate.name === 'acquire_workdir_write')!;
    expect(tool.description).toContain('home');
    expect(tool.description).toContain('不需要这个工具');
    expect(tool.description).toContain('cwd: "home"');
  });

  it('send_message accepts readable home attachments', async () => {
    const tools = await buildResponseTools({
      identity: toolNames(),
      deps: {
        gateway: {} as unknown as ToolGateway,
      } as never,
    });
    const tool = tools.find((candidate) => candidate.name === 'send_message')!;
    expect(tool.description).toContain('workspace / workdir / home');
    expect(tool.description).toContain('home 附件只读');
  });

  it('request_access bases relative paths on the task cwd and explains home is read-only', async () => {
    const tools = await buildResponseTools({
      identity: toolNames(),
      deps: {
        gateway: {} as unknown as ToolGateway,
      } as never,
    });
    const tool = tools.find((candidate) => candidate.name === 'request_access')!;
    expect(tool.description).toContain('本次任务 cwd 与对话 workspace 以外的文件 / 目录');
    expect(tool.description).toContain('相对路径以本次任务的 cwd');
    expect(tool.description).toContain('request_access 不能改变这一点');
    expect(JSON.stringify(tool.parameters)).toContain('相对本次任务 cwd 的路径');
  });

  it('switches request_access / acquire_workdir_write home wording with trust mode', async () => {
    const build = (botHomeTrusted: boolean) =>
      buildResponseTools({
        identity: toolNames(),
        deps: { gateway: {} as unknown as ToolGateway } as never,
        botHomeTrusted,
      });
    const strict = await build(false);
    const strictAccess = strict.find((candidate) => candidate.name === 'request_access')!;
    const strictLease = strict.find((candidate) => candidate.name === 'acquire_workdir_write')!;
    expect(strictAccess.description).toContain('Bot 文件夹（home）只有 cwd: "home" 的写任务可写');
    expect(strictLease.description).toContain('写 home 用 cwd: "home" 的任务');

    const trusted = await build(true);
    const trustedAccess = trusted.find((candidate) => candidate.name === 'request_access')!;
    const trustedLease = trusted.find((candidate) => candidate.name === 'acquire_workdir_write')!;
    expect(trustedAccess.description).toContain('你的 Bot 文件夹（home）默认可写');
    expect(trustedAccess.description).toContain(
      '写入本次任务 cwd、对话 workspace 与自己的 Bot 文件夹（home）以外的文件 / 目录',
    );
    expect(trustedAccess.description).not.toContain(
      'Bot 文件夹（home）只有 cwd: "home" 的写任务可写',
    );
    expect(trustedLease.description).toContain('信任开启时任何 run 都可以直接读写自己的 home');
    expect(trustedLease.description).not.toContain('写 home 用 cwd: "home" 的任务');
  });

  it('request_unsandboxed documents the task cwd including home', async () => {
    const tools = await buildResponseTools({
      identity: toolNames(),
      deps: {
        gateway: {} as unknown as ToolGateway,
      } as never,
    });
    const tool = tools.find((candidate) => candidate.name === 'request_unsandboxed')!;
    const schema = JSON.stringify(tool.parameters);
    expect(schema).toContain('本次任务 cwd');
    expect(schema).toContain('cwd 可以是 home');
    expect(schema).toContain('缺省为任务 cwd');
  });

  it('no tool description keeps the old workspace / workdir wording', async () => {
    const tools = await buildResponseTools({
      identity: toolNames(),
      deps: {
        gateway: {} as unknown as ToolGateway,
      } as never,
    });
    const startTask = buildTaskTools({
      identity: toolNames(),
      tasks: {} as never,
    }).find((candidate) => candidate.name === 'start_task')!;
    const text = [...tools, startTask]
      .map((tool) => `${tool.description}\n${JSON.stringify(tool.parameters)}`)
      .join('\n');
    expect(text).not.toContain('读取 workspace 以外的普通文件可直接进行');
    expect(text).not.toContain('处理 workdir 中的文件时以该目录为默认工作目录');
    expect(text).not.toContain('文件工具的相对路径以 workdir 为基准');
    expect(text).not.toContain('你的 workspace（KepCup 为你分配的专属目录）');
  });
});

describe('ACP run context (D154)', () => {
  it('carries <bot_home> and the task execution root', () => {
    const text = buildAgentRunContext({
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      permission: 'workspace',
      workdir: 'workdir body',
      botHome: { path: HOME },
      taskCwd: HOME,
      cwdKind: 'home',
      workspace: { path: '/data/workspace', entries: [] },
    });
    expect(text).toContain('<bot_home>');
    expect(text).toContain(HOME);
    expect(text.indexOf('</workdir>')).toBeLessThan(text.indexOf('<bot_home>\n'));
    expect(text.indexOf('<bot_home>\n')).toBeLessThan(text.indexOf('<workspace>\n'));
    expect(text).toContain('本次任务执行根：');
    expect(text).toContain('（home）');
    expect(text).toContain('相对路径与命令工作目录以执行根为准');
    expect(text).not.toContain('你的 workspace（KepCup 为你分配的专属目录）');
    expect(text).not.toContain('你的工作目录就是这个 workspace');
  });

  it('carries the trust sentence in the ACP run context too', () => {
    const text = buildAgentRunContext({
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      permission: 'workspace',
      botHome: { path: HOME, trusted: true },
      taskCwd: HOME,
      cwdKind: 'home',
      workspace: { path: '/data/workspace', entries: [] },
    });
    expect(text).toContain('用户已允许你在自己的文件夹内自由操作');
    const strict = buildAgentRunContext({
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
      permission: 'workspace',
      botHome: { path: HOME },
      taskCwd: HOME,
      cwdKind: 'home',
      workspace: { path: '/data/workspace', entries: [] },
    });
    expect(strict).not.toContain('用户已允许你在自己的文件夹内自由操作');
  });

  it('switches the ACP <access> tier text with trust mode', () => {
    const run = (trusted: boolean, permission: 'read_only' | 'workspace' | 'ask') =>
      buildAgentRunContext({
        timeZone: 'Asia/Shanghai',
        now: new Date(0),
        permission,
        botHome: { path: HOME, trusted },
        workspace: { path: '/data/workspace', entries: [] },
      });
    const strictReadOnly = run(false, 'read_only');
    expect(strictReadOnly).toContain('只读：不要修改任何文件，不要执行有副作用的命令');
    expect(strictReadOnly).not.toContain('你的 Bot 文件夹除外');
    const trustedReadOnly = run(true, 'read_only');
    expect(trustedReadOnly).toContain('你的 Bot 文件夹除外');
    expect(run(false, 'workspace')).toContain('执行根与对话 workspace 之外的写入需要用户授权');
    expect(run(true, 'workspace')).toContain(
      '执行根、对话 workspace 与 Bot 文件夹之外的写入需要用户授权',
    );
    expect(run(false, 'ask')).toContain('修改文件与执行命令都需要用户逐次确认。');
    expect(run(true, 'ask')).toContain('你的 Bot 文件夹默认可写，不受此限制');
  });
});

describe('ACP session prompt (D154)', () => {
  const tools = {
    toolNames: [],
    nativeCapabilities: {},
    toolName: (_server: string, tool: string) => tool,
  };
  it('states the task cwd and no longer defaults file tools to workdir/workspace', () => {
    const text = buildAgentSessionPrompt({
      bot: makeBot(),
      conversation: makeConversation(),
      tools,
    });
    expect(text).toContain('本次任务 cwd（workdir / home / workspace）');
    expect(text).not.toContain('默认只在工作目录（对话绑定的 workdir；未绑定时是你的 workspace）');
  });

  it('switches the home operating rule with trust mode', () => {
    const strict = buildAgentSessionPrompt({
      bot: makeBot(),
      conversation: makeConversation(),
      tools,
    });
    expect(strict).toContain('默认只在本次任务 cwd（workdir / home / workspace）内操作');
    expect(strict).not.toContain('你的 Bot 文件夹（home）默认可写');
    const trusted = buildAgentSessionPrompt({
      bot: makeBot(),
      conversation: makeConversation(),
      tools,
      botHomeTrusted: true,
    });
    expect(trusted).toContain('默认可写——任何 run 都可以直接读写自己的 home');
    expect(trusted).not.toContain('默认只在本次任务 cwd（workdir / home / workspace）内操作');
  });
});

describe('subagent prompt (D154)', () => {
  it('names the parent task cwd and marks home research read-only', () => {
    const text = buildSubagentSystemPrompt({
      botName: '小助手',
      workspacePath: '/data/workspace',
      taskCwd: HOME,
      cwdKind: 'home',
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
    });
    expect(text).toContain('本次任务执行根（只读研究，命令以它为工作目录）');
    expect(text).toContain(HOME);
    expect(text).toContain('Bot 文件夹（研究任务）');
    expect(text).not.toContain('Bot 文件夹，只读');
    expect(text).not.toContain('当前 workdir（只读研究');
  });

  it('merges the execution root into one line when it is the workspace', () => {
    const text = buildSubagentSystemPrompt({
      botName: '小助手',
      workspacePath: '/data/workspace',
      taskCwd: '/data/workspace',
      cwdKind: 'workspace',
      timeZone: 'Asia/Shanghai',
      now: new Date(0),
    });
    expect(text.match(/\/data\/workspace/g)).toHaveLength(1);
    expect(text).toContain(
      '本次任务执行根（只读研究，命令以它为工作目录）：/data/workspace（对话临时区）',
    );
    expect(text).not.toContain('workspace（可读写）');
  });
});

describe('task brief cwd kind (D154)', () => {
  const options = {} as RenderMessageOptions;
  const brief = (): TaskBrief => ({
    task: { id: 'run_t' } as never,
    title: '测试',
    instruction: 'TASK',
    writes: true,
    writeDomains: null,
    sourceMessages: [],
    injects: [],
    continuesTaskId: null,
  });

  it('adds the attribute and the execution-root line for each kind', () => {
    const home = buildTaskBriefSegment(brief(), options, HOME, 'home');
    expect(home.split('\n')[0]).toContain('cwd_kind="home"');
    expect(home).toContain(`你的 Bot 文件夹（见 <bot_home>）：${HOME}`);
    expect(home).toContain('相对路径与命令工作目录以它为准');

    const workdir = buildTaskBriefSegment(brief(), options, '/proj', 'workdir');
    expect(workdir.split('\n')[0]).toContain('cwd_kind="workdir"');
    expect(workdir).toContain('用户工作目录（workdir）');

    const workspace = buildTaskBriefSegment(brief(), options, '/ws', 'workspace');
    expect(workspace.split('\n')[0]).toContain('cwd_kind="workspace"');
    expect(workspace).toContain('对话临时区（workspace）');

    // D140-4: a worktree root keeps the three-value `workdir` contract but the
    // body names the isolated tree.
    const worktree = buildTaskBriefSegment(brief(), options, '/proj/.worktree/x', 'workdir', true);
    expect(worktree.split('\n')[0]).toContain('cwd_kind="workdir"');
    expect(worktree).not.toContain('cwd_kind="worktree"');
    expect(worktree).toContain('隔离工作树（worktree）');
  });

  it('is byte-identical to the old output when cwdKind is omitted', () => {
    const omitted = buildTaskBriefSegment(brief(), options, '/proj');
    expect(omitted).not.toContain('cwd_kind');
    expect(omitted).not.toContain('本次任务执行根');
    expect(buildTaskBriefSegment(brief(), options, '/proj', undefined)).toBe(omitted);
  });
});
