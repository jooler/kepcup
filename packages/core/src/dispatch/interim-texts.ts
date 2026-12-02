/**
 * 一个 run 的状态文字（D148）：带工具调用的说明不落库，只刷新本 run 唯一一条状态。
 * 对话轮与任务轮共用。
 *
 * - 工具调用前的说明在 `assistant_preamble` 先作为状态交出。
 * - 消息以 `toolUse` 结束时用全文覆盖（调用方负责空白折叠、脱敏、截断与相同文字去重）。
 * - 全文为空时不覆盖，保留上一条状态。
 * - 出错 / 中止 / 最终回复（`stop`）不刷新状态。
 */
export interface InterimTexts {
  /** `assistant_preamble`：要立即显示的文字，null = 不更新。 */
  preamble(text: string): string | null;
  /** `assistant`（消息结束）：要覆盖的全文，null = 不更新。 */
  messageEnd(text: string, stopReason: string | undefined): string | null;
}

export function createInterimTexts(): InterimTexts {
  return {
    preamble(text) {
      const trimmed = text.trim();
      return trimmed.length > 0 ? trimmed : null;
    },
    messageEnd(text, stopReason) {
      if (stopReason !== 'toolUse') return null;
      const full = text.trim();
      return full.length > 0 ? full : null;
    },
  };
}

/**
 * 状态行是单行纯文字：去掉模型偶尔写进来的 Markdown 记号，否则界面上会直接露出
 * `**` / 反引号 / `[文字](链接)`。只处理确定安全的语法；不碰 `_` 和单个 `*`，免得
 * 误伤 `snake_case`、`__init__`、`2*3` 这类正文。要在折叠空白之前跑（行首记号靠换行定位）。
 */
function stripMarkdown(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/^[ \t]{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, '');
}

/**
 * 状态行正文：先脱敏（保留秘钥原文形态）、再去 Markdown / 折叠空白、再脱敏一次
 * （归一化后可能露出的变体）、截到 `maxChars`（超出加「…」）。
 * 空结果表示「不要更新」（保留上一条）。
 */
export function formatNarrationText(
  raw: string,
  redact: (text: string) => string,
  maxChars: number,
): string {
  // 先按原文脱敏：含换行 / 连续空白的秘钥（PEM、service-account JSON）在折叠后
  // 会对不上。归一化后再脱敏一次，覆盖被 Markdown 记号包住的变体。
  const preRedacted = redact(raw);
  const normalized = stripMarkdown(preRedacted).trim().replace(/\s+/g, ' ');
  if (normalized.length === 0) return '';
  const redacted = redact(normalized);
  if (redacted.length === 0) return '';
  return redacted.length > maxChars ? `${redacted.slice(0, maxChars)}…` : redacted;
}
