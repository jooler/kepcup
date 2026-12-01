/**
 * 一个 run 的中间说明（D54）投什么：
 *
 * - 工具调用前的说明在 `assistant_preamble` 先投，消息结束（`toolUse`）时
 *   对话轮只补其后新增的文字。同一条消息的开场白和补发合计占 1 条护栏额度。
 * - 已投出的开场白和结束时的全文对不上时：全文里还找得到那段就只补它后面的
 *   文字，否则把全文补发出去（避免静默丢掉关键节点的说明）。
 * - 任务的状态行在消息结束时用全文覆盖，不受对话轮额度限制。
 * - 开场白已投出、那条消息却没有正常结束（出错 / 中止 / 超长，或收不到结束
 *   事件）时，下一次开场白不再投送。
 * - 一条消息先投了开场白、又以 `stop` 结束且全文与开场白逐字相同：
 *   `repeatedFinal()` 返回这句，调用方不要把它再当最终回复发一遍。
 *   另一次回复碰巧用了同样的文字不受影响。
 */
export interface InterimEnd {
  /** 对话轮要追加的气泡；null = 不追加。 */
  turn: string | null;
  /** 任务状态行要用的全文；null = 不更新。 */
  task: string | null;
}

export interface InterimTexts {
  /** `assistant_preamble`：要立即投送的文字，null = 不投送。 */
  preamble(text: string): string | null;
  /** `assistant`（消息结束）。 */
  messageEnd(text: string, stopReason: string | undefined): InterimEnd;
  /**
   * 本条最终回复（`stop`）的文字已经作为它自己的开场白投出过。
   * 只在「先投开场白、再以 stop 结束、两边逐字相同」时非空。
   */
  repeatedFinal(): string | null;
  /** 本 run 因达到护栏上限而丢弃的中间说明条数（按消息族计，供 speech 遥测）。 */
  droppedCount(): number;
}

export function createInterimTexts(max: number): InterimTexts {
  /** 当前消息的开场白原文（等它的结束事件）；没投出也记着，用来切掉重复的开头。 */
  let early: string | null = null;
  /** 这条开场白已经投给用户。 */
  let deliveredEarly = false;
  /** 上一条交出过开场白的消息没有正常结束：下一条消息的开场白不再投送。 */
  let suppressNext = false;
  /** 当前消息的额度：sent = 已占 1 条，blocked = 超限，本条后续也不再投。 */
  let family: 'idle' | 'sent' | 'blocked' = 'idle';
  let used = 0;
  let dropped = 0;
  let repeated: string | null = null;

  const charge = (): boolean => {
    if (family === 'blocked') return false;
    if (family === 'sent') return true;
    if (used >= max) {
      family = 'blocked';
      dropped += 1;
      return false;
    }
    used += 1;
    family = 'sent';
    return true;
  };

  const closeMessage = (): void => {
    early = null;
    deliveredEarly = false;
    family = 'idle';
  };

  return {
    preamble(text) {
      const trimmed = text.trim();
      if (early !== null) suppressNext = true;
      family = 'idle';
      deliveredEarly = false;
      if (trimmed.length === 0) {
        early = null;
        return null;
      }
      early = trimmed;
      if (suppressNext || !charge()) return null;
      deliveredEarly = true;
      return trimmed;
    },
    messageEnd(text, stopReason) {
      const sent = early;
      const sentNow = deliveredEarly;
      const full = text.trim();
      if (stopReason !== 'toolUse' && stopReason !== 'stop') {
        if (sent !== null) suppressNext = true;
        repeated = null;
        closeMessage();
        return { turn: null, task: null };
      }
      suppressNext = false;
      if (stopReason === 'stop') {
        repeated = sentNow && full === sent ? full : null;
        closeMessage();
        return { turn: null, task: null };
      }
      repeated = null;
      const task = full.length > 0 ? full : null;
      const piece = turnPiece(sent, full);
      const turn = piece !== null && charge() ? piece : null;
      closeMessage();
      return { turn, task };
    },
    repeatedFinal() {
      return repeated;
    },
    droppedCount() {
      return dropped;
    },
  };
}

/** 结束时的全文里，开场白之后新增的部分；对不上时退回全文。 */
function turnPiece(sent: string | null, full: string): string | null {
  if (full.length === 0) return null;
  if (sent === null) return full;
  const after = (from: number): string | null => {
    const rest = full
      .slice(from)
      .replace(/^[\s，,。．.；;：:、]+/, '')
      .trim();
    return rest.length > 0 ? rest : null;
  };
  if (full.startsWith(sent)) return after(sent.length);
  const at = full.indexOf(sent);
  if (at >= 0) return after(at + sent.length);
  return full;
}
