/**
 * 对话轮状态行文案（D148）：租约由组件单独分支（不流光）。
 * 这里的优先级是排队 > narration > 工具自报 > 工具动词 > 工具名 > 请稍等。
 */
export interface RunStatusLabelInput {
  queued: boolean;
  narration: string;
  progress: string;
  toolName: string;
  pleaseWait: string;
  queuedText: string;
  verbLabel: (verb: string) => string;
  toolLabel: (tool: string) => string;
  verbOf: (toolName: string) => string | null;
}

export function runStatusLabel(input: RunStatusLabelInput): string {
  if (input.queued) return input.queuedText;
  if (input.narration.length > 0) return input.narration;
  if (input.progress.length > 0) return input.progress;
  const verb = input.verbOf(input.toolName);
  if (verb !== null) return input.verbLabel(verb);
  if (input.toolName.length > 0) return input.toolLabel(input.toolName);
  return input.pleaseWait;
}

/** 租约等待是说明文字，不加流光；其余状态文案都流光。 */
export function runStatusShimmers(lease: boolean): boolean {
  return !lease;
}
