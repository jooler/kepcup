import { describe, expect, it } from 'vitest';
import type { RunIdentity } from '../../src/agent/types.js';
import type { SubagentToolFacade } from '../../src/agent/subagent.js';
import { buildResponseTools, type ResponseToolDeps } from '../../src/tools/index.js';

/**
 * D66 / 设计 30 §1.2：宿主的 delegate_task / collect_delegate_results 只在任务面注册。
 * 对话轮走 tools/index.ts 里 loopType==='turn' 的早返回分支，那里不拼 delegateTools——
 * 锁定这一点，避免以后把子代理错误地挂到对话轮上（对话轮的 LLM 事务不该自行再派研究）。
 */

const BASE = { runId: 'run_1', botId: 'bot_1', conversationId: 'conv_1' } as const;
const turn: RunIdentity = { ...BASE, loopType: 'turn' };
const task: RunIdentity = { ...BASE, loopType: 'task' };

const DELEGATE_TOOLS = ['delegate_task', 'collect_delegate_results'];

function subagentFacade(): SubagentToolFacade {
  return {
    delegate: async () => ({ ok: true, content: '' }),
    collect: async () => ({ ok: true, content: '' }),
    abortSubRun: () => false,
    release: async () => {},
  } as unknown as SubagentToolFacade;
}

/** Subagent 门面就绪（宿主的真实任务装配就是这样），用于验证「装配就在位、只是对话轮不挂」。 */
function deps(): ResponseToolDeps {
  return {
    messages: {},
    attachments: {},
    runs: {},
    secrets: { redact: (text: string) => text },
    renderOptions: {},
    gateway: {
      writeDenial: () => null,
      readOnlyDownloadsDir: () => '/tmp/none-downloads',
      egressCheck: async () => null,
    } as unknown as ResponseToolDeps['gateway'],
    workspacePath: '/tmp/none',
    workdirPath: null,
    workdirs: {} as ResponseToolDeps['workdirs'],
    network: { mode: 'none', allowDomains: [] },
    fsState: {} as ResponseToolDeps['fsState'],
    onBotMessage: () => {},
    environment: {} as ResponseToolDeps['environment'],
    subagent: subagentFacade(),
  } as unknown as ResponseToolDeps;
}

async function toolNames(identity: RunIdentity): Promise<string[]> {
  return (await buildResponseTools({ identity, deps: deps() })).map((tool) => tool.name);
}

describe('delegate 工具按 run 类型挂载 (D66)', () => {
  it('对话轮：delegate_task / collect_delegate_results 都不在工具面', async () => {
    const names = await toolNames(turn);
    for (const name of DELEGATE_TOOLS) expect(names).not.toContain(name);
  });

  it('任务：delegate_task / collect_delegate_results 都在工具面', async () => {
    const names = await toolNames(task);
    for (const name of DELEGATE_TOOLS) expect(names).toContain(name);
  });
});
