import { WORKFLOWS_PER_BOT_MAX, type Bot, type HandoverAction } from '@kepcup/shared';
import type {
  WorkflowHandoverCandidate,
  WorkflowHandoverCompare,
  WorkflowService,
} from '../../workflows/service.js';
import type { HandoverAdapter, HandoverContext, HandoverEntry } from '../types.js';
import { keyId } from './common.js';

/**
 * Bot 工作流（D74 P2，设计 74 §3.6；照 widget / skill 适配器先例）：只能移交（move）。
 *
 * - 阶段 3：把工作流目录（workflow.md + scripts）复制到接手方；幂等（接手方内容相同 =
 *   已复制 → 跳过复制）。阶段 4 的定时任务 / 触发器移交因此能看到接手方已有该工作流
 *   （P1 的 `transferTo` 校验自洽）。
 * - 阶段 5（`release`）：从来源删除已移交的工作流目录（清理来源；目录已不在视为完成）。
 * - 目标已有同名但内容不同的工作流 → 置灰（不覆盖）；来源定义不合法 → 置灰（先修复）。
 * - 前缀 `workflow:`，key 为 `workflow:{workflowId}`。
 */

export interface HandoverWorkflowPort {
  candidates(botId: string): Promise<WorkflowHandoverCandidate[]>;
  candidate(botId: string, workflowId: string): Promise<WorkflowHandoverCandidate | null>;
  count(botId: string): Promise<number>;
  compare(fromBotId: string, toBotId: string, workflowId: string): Promise<WorkflowHandoverCompare>;
  copy(input: { fromBotId: string; toBotId: string; workflowId: string }): Promise<void>;
  remove(botId: string, workflowId: string): Promise<void>;
}

export interface WorkflowAdapterDeps {
  workflows: HandoverWorkflowPort;
}

/** 从 WorkflowService 构造移交端口的默认实现。 */
export function workflowHandoverPort(service: WorkflowService): HandoverWorkflowPort {
  return {
    candidates: (botId) => service.handoverCandidates(botId),
    candidate: (botId, workflowId) => service.handoverCandidate(botId, workflowId),
    count: (botId) => service.handoverCount(botId),
    compare: (fromBotId, toBotId, workflowId) =>
      service.handoverCompare(fromBotId, toBotId, workflowId),
    copy: (input) => service.copyForHandover(input),
    remove: (botId, workflowId) => service.deleteForHandover(botId, workflowId),
  };
}

export class WorkflowAdapter implements HandoverAdapter {
  readonly type = 'workflow' as const;
  readonly stage = 3;
  readonly #deps: WorkflowAdapterDeps;

  constructor(deps: WorkflowAdapterDeps) {
    this.#deps = deps;
  }

  owns(key: string): boolean {
    return keyId(key, 'workflow') !== null;
  }

  #entry(candidate: WorkflowHandoverCandidate): HandoverEntry {
    const parts = [
      `${candidate.steps} 个步骤`,
      candidate.scripts > 0 ? `${candidate.scripts} 个脚本文件` : '',
      candidate.inputs > 0 ? `${candidate.inputs} 个参数` : '',
      candidate.valid ? '' : `定义不合法：${candidate.error ?? '无法解析'}`,
      candidate.description,
    ];
    const entry: HandoverEntry = {
      key: `workflow:${candidate.workflowId}`,
      type: 'workflow',
      label: candidate.name || candidate.workflowId,
      detail: parts.filter((part) => part.length > 0).join('；'),
      actions: ['move'],
      defaultAction: 'move',
      // 名称 / 说明来自工作流文件（Bot 或用户写）。
      external: true,
    };
    if (!candidate.valid) {
      entry.blocked = `工作流定义不合法（${candidate.error ?? '无法解析'}），先修复后再移交`;
    }
    return entry;
  }

  async inventory(botId: string): Promise<HandoverEntry[]> {
    return (await this.#deps.workflows.candidates(botId)).map((candidate) =>
      this.#entry(candidate),
    );
  }

  async validate(
    ctx: HandoverContext,
    key: string,
    action: HandoverAction,
  ): Promise<string | null> {
    if (action !== 'move') return '工作流只能移交';
    const workflowId = keyId(key, 'workflow') ?? '';
    const candidate = await this.#deps.workflows.candidate(ctx.fromBot.id, workflowId);
    if (candidate === null) return `${ctx.fromBot.name} 已没有工作流 ${workflowId}`;
    if (!candidate.valid) {
      return `工作流 ${workflowId} 的定义不合法（${candidate.error ?? '无法解析'}），先在 ${ctx.fromBot.name} 修复后再移交`;
    }
    if (ctx.toBot === null) return null;
    const state = await this.#deps.workflows.compare(ctx.fromBot.id, ctx.toBot.id, workflowId);
    if (state.source === 'missing') return `${ctx.fromBot.name} 已没有工作流 ${workflowId}`;
    if (state.source === 'invalid') {
      return `${ctx.fromBot.name} 的工作流 ${workflowId} 无法安全读取（可能是符号链接或超出大小上限），先修复后再移交`;
    }
    // 内容相同 = 上次移交已复制但还没清理来源（崩溃续跑），允许继续。
    if (state.target === 'same') return null;
    if (state.target === 'different') return `${ctx.toName} 已有同名工作流 ${workflowId}`;
    if ((await this.#deps.workflows.count(ctx.toBot.id)) >= WORKFLOWS_PER_BOT_MAX) {
      return `${ctx.toName} 的工作流已达上限（每个员工最多 ${WORKFLOWS_PER_BOT_MAX} 个）`;
    }
    return null;
  }

  async apply(
    ctx: HandoverContext & { toBot: Bot },
    key: string,
  ): Promise<{ result: Record<string, unknown> }> {
    const workflowId = keyId(key, 'workflow') ?? '';
    await this.#deps.workflows.copy({
      fromBotId: ctx.fromBot.id,
      toBotId: ctx.toBot.id,
      workflowId,
    });
    return { result: { workflowId } };
  }

  /** 阶段 5：移交成功后清理来源目录（幂等）。 */
  async release(
    ctx: HandoverContext & { toBot: Bot },
    key: string,
  ): Promise<{ result: Record<string, unknown> }> {
    const workflowId = keyId(key, 'workflow') ?? '';
    await this.#deps.workflows.remove(ctx.fromBot.id, workflowId);
    return { result: { workflowId } };
  }

  async isApplied(ctx: HandoverContext & { toBot: Bot }, key: string): Promise<boolean> {
    const workflowId = keyId(key, 'workflow') ?? '';
    const state = await this.#deps.workflows.compare(ctx.fromBot.id, ctx.toBot.id, workflowId);
    // 来源已无该工作流且接手方已有（来源消失后无法再比内容，只要目标存在即视为完成）；
    // 来源存在但不可安全读取（invalid）不算完成。
    return state.source === 'missing' && state.target !== 'missing';
  }

  describe(entry: HandoverEntry, _action: HandoverAction, toName: string): string {
    const detail = entry.detail.length > 0 ? `（${entry.detail}）` : '';
    return `把工作流「${entry.label}」${detail}移交给 ${toName}：定义与脚本复制到 ${toName}，移交成功后从来源清理`;
  }
}
