/**
 * 正文 `@名字` → 结构化提及（纯函数，两种使用者共用一份实现）。
 *
 * 人打 @ 时是输入框弹候选、选中即写结构化 token；Bot 只能把 `@名字` 当纯文本
 * 打出来，落库后 `mentions_json` 是空的，项目组里就不会投递给对方。这里把
 * 正文解析成提及：core 的 `send_message` 与最终回复都用它补齐（与显式
 * `mention_bot_ids` 等价），渲染层则用同一个 `buildMentionRegex` 做分词
 * （`chats/composer-text.ts` re-export 本文件，避免两份正则漂移）。
 *
 * 只认「本项目组的成员 Bot 名」——与渲染层 `buildComposerMentionInput` 的
 * 候选口径一致；外部 Bot / 其他项目组 / 人类成员不进候选。
 */

/** 一个可被正文 `@名字` 命中的目标（Bot）。 */
export interface TextMentionCandidate {
  /** 稳定 id（Bot id），结果里用它落 `message.mentions`。 */
  id: string;
  /** 正文里应当出现的名字（`profile.identity.name || bot.name`）。 */
  name: string;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 提及匹配：`@名字` 两侧都要落在边界上——前不含字母/数字/下划线/@/-（排除邮箱
 * `a@名字`），后不含字母/数字/下划线/-（`@阿甲x` 不算）。名字按长度降序进备选，
 * 长名优先命中（`KepCup开发主力` 先于 `KepCup`）。捕获组 1 = 命中的名字。
 */
export function buildMentionRegex(names: string[]): RegExp | null {
  const escaped = [...new Set(names.map((n) => n.trim()))]
    .filter((n) => n.length > 0 && !n.includes('\n'))
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp);
  if (escaped.length === 0) return null;
  return new RegExp(
    `(?<=^|[^\\p{L}\\p{N}_@-])@(${escaped.join('|')})(?=$|[^\\p{L}\\p{N}_-])`,
    'gu',
  );
}

/**
 * 剥掉不该被当成提及的正文片段：三个反引号代码块（整段移除）与 `>` 引用行
 * （整行移除）。代码里贴 `@名字` 是举例，引用别人的 `@` 不该再触发一次投递；
 * 其余文字原样保留（不做 markdown 归一化）。
 */
export function stripMentionNoise(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, '')
    .split('\n')
    .filter((line) => !/^\s{0,3}>/.test(line))
    .join('\n');
}

/**
 * 把正文里 `@成员名` 解析成提及目标（按首次出现顺序、同一目标去重）。
 *
 * - 候选按名字去重（先到先得）与按 id 去重；空名 / 含换行的名字不进候选。
 * - `selfBotId` 指定的自己永远不进结果（@ 自己没有意义）。
 * - 占位名（访谈中的 Bot）由调用方在候选里剔除——本函数只看名字是否可用。
 * - 结果为空 = 正文里没有提到任何候选。
 */
export function resolveTextMentions(input: {
  text: string;
  candidates: readonly TextMentionCandidate[];
  selfBotId?: string | null;
}): TextMentionCandidate[] {
  const byName = new Map<string, TextMentionCandidate>();
  const seenIds = new Set<string>();
  for (const candidate of input.candidates) {
    const name = candidate.name.trim();
    if (name.length === 0 || name.includes('\n')) continue;
    if (input.selfBotId !== undefined && input.selfBotId !== null) {
      if (candidate.id === input.selfBotId) continue;
    }
    if (byName.has(name)) continue;
    if (seenIds.has(candidate.id)) continue;
    seenIds.add(candidate.id);
    byName.set(name, { id: candidate.id, name });
  }
  if (byName.size === 0) return [];

  const regex = buildMentionRegex([...byName.keys()]);
  if (regex === null) return [];

  const resolved: TextMentionCandidate[] = [];
  const matchedIds = new Set<string>();
  const text = stripMentionNoise(input.text);
  for (let match = regex.exec(text); match !== null; match = regex.exec(text)) {
    const target = byName.get(match[1] ?? '');
    if (target === undefined || matchedIds.has(target.id)) continue;
    matchedIds.add(target.id);
    resolved.push(target);
  }
  return resolved;
}
