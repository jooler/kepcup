/**
 * 「保持静默」被模型写成正文控制标记，而不是调用 skip_reply 工具。
 *
 * 现场（2026-12-10）：一次资讯 / 邮件处理轮的最终文本是整段
 * `<skip_reply>资讯订阅（Latent Space），已标已读，无需上报。</skip_reply>`，
 * 结算时被原样 `messages.append` 成了一条可见的 Bot 消息。最终回复路径
 * （orchestrator 的 `outcome.finalText`、任务的私有 result）此前不做任何
 * 控制标记识别，`skip_reply` 只认工具调用，于是「想静默」变成了「发一段标签」。
 *
 * 这里只处理**整段正文就是一个（或连续几个）标记**的情况：那是明确的静默
 * 意图，等价于调用 skip_reply。正文中间合法引用该标记（例如讨论这个工具的
 * 回复、示例、代码块）一律原样保留，绝不从正文里抠掉标记——误删用户可见
 * 的正文比多一条标签更糟；也绝不把「正文 + 标记」混写当成静默丢掉正文。
 *
 * 标记名大小写不敏感，兼容连字符写法、自闭合（`<skip_reply/>`）、带属性的
 * 写法，以及被截断只剩开标签（整段就是 `<skip_reply>`）的情形。
 */

export interface SilenceControlTag {
  /** 规范化后的标记名（如 `skip_reply`）；只用于日志，不进消息正文。 */
  tag: 'skip_reply';
  /** 整段文本（去首尾空白）的字符数；日志只记长度，不记全文。 */
  chars: number;
}

/** 一个位于文本开头的完整标记：`<skip_reply …>…</skip_reply>` 或 `<skip_reply … />`。 */
const LEADING_TAG = /^<\s*(skip[_-]?reply)(?:\s[^<>]*?)?\s*(?:\/>|>[\s\S]*?<\s*\/\s*\1\s*>)/i;

/** 只剩一个开标签（模型输出被截断）：没有任何正文可发，同样按静默。 */
const LONE_OPENING_TAG = /^<\s*skip[_-]?reply(?:\s[^<>]*?)?\s*>$/i;

function silenceTag(chars: number): SilenceControlTag {
  return { tag: 'skip_reply', chars };
}

export function detectSilenceControlTag(text: string): SilenceControlTag | null {
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;
  let rest = trimmed;
  let tags = 0;
  for (;;) {
    const match = LEADING_TAG.exec(rest);
    if (match === null) break;
    tags += 1;
    rest = rest.slice(match[0].length).trim();
  }
  if (tags === 0) {
    return LONE_OPENING_TAG.test(trimmed) ? silenceTag(trimmed.length) : null;
  }
  // 还有剩余：末尾被截断只剩开标签时仍是纯标记链；否则是「正文 + 标记」
  // 混写，保留正文（不动它）。
  if (rest.length > 0 && !LONE_OPENING_TAG.test(rest)) return null;
  return silenceTag(trimmed.length);
}
