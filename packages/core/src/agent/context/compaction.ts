import type { ImageContent, Message, TextContent, ToolResultMessage } from '@earendil-works/pi-ai';
import { TASK_CONTEXT_COMPACT_RATIO, TASK_CONTEXT_KEEP_RECENT_RATIO } from '@kepcup/shared';
import { estimateTokens } from '../tokens.js';

/**
 * 内置 pi 任务的上下文压缩辅助（D93；D145 Phase D 起管线收口，todo
 * pi-ecosystem-alignment.md §7）：
 *
 * - 阈值与摘要由 pi 内建 compaction 承接（`session_before_compact` 处理器
 *   提供锚定摘要，见 extensions/run-context.ts）。本模块只剩三类纯函数：
 *   A. pi 阈值设置的每 run 换算（比例 → 绝对 token）；
 *   B. 阶段 A：请求视图里旧工具输出的确定性裁剪（零模型调用，context
 *      事件处理器使用；pi 没有对应能力，O3 拍板保留并存）——仅在上下文估计
 *      超过 pi compaction 同口径阈值（窗口 75%）时才触发；
 *   C. 确定性摘录：轻量摘要模型不可用时的退化文案（锚定摘要的 fallback）。
 *
 * 全部函数只改「本次请求看到的消息」，不碰 session 转录与 run_steps（设计 43
 * §3.4）。裁剪点只落在完整消息边界（不以 toolResult 开头），不会留下孤立的
 * tool_result。
 */

/** 锚定摘要的一次模型调用（wiring.completeForCompaction 的请求形态）。 */
export interface CompactionUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number | null;
}

export interface CompactionCompleteInput {
  systemPrompt: string;
  userText: string;
  signal: AbortSignal;
}

export interface CompactionCompleteResult {
  text: string;
  usage?: CompactionUsage | null;
}

/**
 * D145 Phase D：kepcup 比例 → pi compaction 绝对 token 设置（每个 run 按当前
 * 模型窗口换算；路由重启换模型后以新窗口重算并覆写 in-memory settings）。
 *
 * - `reserveTokens = contextWindow × (1 − TASK_CONTEXT_COMPACT_RATIO)`：
 *   pi 在 `contextTokens > contextWindow − reserveTokens` 时压缩，即上下文
 *   超过窗口 75%（kepcup 阈值比例）时开始。**ceil**：多预留一点，压缩略早
 *   触发，对 overflow 更保守。
 * - `keepRecentTokens = contextWindow × TASK_CONTEXT_KEEP_RECENT_RATIO`：
 *   最近 30% 窗口不摘要（阶段 A 用同一数值保留完整工具输出，两个机制一个
 *   口径）。**floor**：少保留一点，多摘要一点，同向保守。
 *
 * 窗口未知（<= 0）返回 null：调用方据此禁用压缩（绝不按未知窗口压缩）。
 */
export function compactionThresholdsForWindow(contextWindow: number): {
  reserveTokens: number;
  keepRecentTokens: number;
} | null {
  const window = Number.isFinite(contextWindow) ? Math.floor(contextWindow) : 0;
  if (window <= 0) return null;
  return {
    reserveTokens: Math.ceil(window * (1 - TASK_CONTEXT_COMPACT_RATIO)),
    keepRecentTokens: Math.max(1, Math.floor(window * TASK_CONTEXT_KEEP_RECENT_RATIO)),
  };
}

/**
 * 阶段 A 的触发门槛与保留预算（窗口未知返回 null = 不裁剪）。
 *
 * - `thresholdTokens = 窗口 − reserveTokens`：与 pi 内建 compaction 的触发
 *   条件（`contextTokens > contextWindow − reserveTokens`，即窗口 75%）同口径。
 *   阈值以下旧工具输出保持全文；不再以 30% 保留窗口本身当门槛，避免 1M 窗口
 *   在 380k 左右、远未接近压缩阈值时就反复裁剪与刷进度。
 * - `keepRecentTokens`：保留预算与 pi keepRecentTokens 同口径（窗口 30%），
 *   触发裁剪时保留最近窗口内的工具输出原文。
 */
export function phaseATrimBudgetForWindow(contextWindow: number): {
  thresholdTokens: number;
  keepRecentTokens: number;
} | null {
  const thresholds = compactionThresholdsForWindow(contextWindow);
  if (thresholds === null) return null;
  return {
    thresholdTokens: Math.floor(contextWindow) - thresholds.reserveTokens,
    keepRecentTokens: thresholds.keepRecentTokens,
  };
}

/** 一条消息的估算 token。图片按固定成本计（阶段 A 会把它们丢弃）。 */
export function estimateMessageTokens(message: Message): number {
  if (message.role === 'system') return estimateTokens(messageText(message));
  if (message.role === 'user') return estimateTokens(messageText(message));
  if (message.role === 'assistant') {
    let total = 0;
    for (const block of message.content) {
      if (block.type === 'text') total += estimateTokens(block.text);
      else if (block.type === 'thinking') total += estimateTokens(block.thinking);
      else if (block.type === 'toolCall') {
        total += estimateTokens(block.name) + estimateTokens(safeJson(block.arguments));
      }
    }
    return total;
  }
  let total = 0;
  for (const block of message.content) {
    total += block.type === 'image' ? 1_000 : estimateTokens(block.text);
  }
  return total;
}

export function estimateMessagesTokens(messages: readonly Message[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

/** 安全裁剪点：任何不是 toolResult 的消息都可以作为新窗口的开头。 */
function isSafeStart(message: Message | undefined): boolean {
  return message !== undefined && message.role !== 'toolResult';
}

/**
 * 从尾部往前保留约 `budget` token，返回新窗口的起始下标。
 * 起点会向后推进到安全边界（不会以 toolResult 开头）。
 */
export function findKeepStart(messages: readonly Message[], budget: number): number {
  let used = 0;
  let start = messages.length;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const cost = estimateMessageTokens(messages[index]!);
    if (start < messages.length && used + cost > budget) break;
    used += cost;
    start = index;
  }
  // A toolResult at the boundary belongs with the assistant call just before
  // it: move the window start backwards, never forwards (forwards would drop
  // the whole recent window just to avoid an orphan).
  while (start > 0 && !isSafeStart(messages[start])) start -= 1;
  return start;
}

function messageText(message: Message): string {
  if (message.role === 'system') return blocksText(message.content);
  if (message.role === 'user') return blocksText(message.content);
  if (message.role === 'assistant') return blocksText(message.content);
  return blocksText(message.content);
}

function blocksText(
  content: string | readonly (TextContent | ImageContent | { type?: string; text?: string })[],
): string {
  if (typeof content === 'string') return content;
  let text = '';
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') text += block.text;
    else if (block.type === 'image') text += '[图片]';
  }
  return text;
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return String(value);
  }
}

/** 阶段 A：把旧 tool_result 的内容替换为一行占位；图片直接丢弃。 */
export function trimOldToolResults(messages: readonly Message[], keepStart: number): Message[] {
  if (keepStart <= 0) return [...messages];
  return messages.map((message, index) => {
    if (index >= keepStart || message.role !== 'toolResult') return message;
    return withToolResultContent(message, placeholderFor(message));
  });
}

function placeholderFor(message: ToolResultMessage): string {
  const text = blocksText(message.content).trim();
  const chars = text.length;
  const outcome = message.isError ? '失败' : 'ok';
  const images = message.content.filter((block) => block.type === 'image').length;
  const imageNote = images > 0 ? `，另有 ${images} 张图片已丢弃` : '';
  return `[旧工具输出已省略：${chars} 字符，结果 ${outcome}，工具 ${message.toolName}${imageNote}]`;
}

function withToolResultContent(message: ToolResultMessage, text: string): ToolResultMessage {
  return {
    ...message,
    content: text.length > 0 ? [{ type: 'text', text }] : [],
  };
}

/** 尾部截断到 maxChars 字符（锚定摘要提示里对任务简报的上限，现行同款）。 */
export function clip(text: string, maxChars: number): string {
  const trimmed = text.trim();
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

/**
 * 确定性摘录（D93 的无模型退化，Phase D 起作为锚定摘要的 fallback 文案）：
 * 保留做过什么、改了哪些文件、成败。输入是 pi-ai Message（调用方先用
 * pi-coding-agent 的 convertToLlm 把 pi AgentMessage 转成本形态）。
 */
export function deterministicHistory(messages: readonly Message[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === 'assistant') {
      const text = blocksText(message.content).trim();
      if (text.length > 0) lines.push(`- 员工：${clip(text, 400)}`);
      for (const block of message.content) {
        if (block.type === 'toolCall') {
          lines.push(`- 调用 ${block.name}：${clip(safeJson(block.arguments), 300)}`);
        }
      }
    } else if (message.role === 'toolResult') {
      lines.push(
        `- ${message.toolName} 结果${message.isError ? '（失败）' : ''}：${clip(
          blocksText(message.content),
          300,
        )}`,
      );
    } else if (message.role === 'user') {
      const text = blocksText(message.content).trim();
      if (text.length > 0) lines.push(`- 用户：${clip(text, 300)}`);
    }
  }
  return lines.length > 0 ? lines.join('\n') : '（没有可摘录的过程）';
}
