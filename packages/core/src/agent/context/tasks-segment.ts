import {
  TASK_CHAIN_MAX_SHOWN,
  TASK_CHAIN_TEXT_MAX_CHARS,
  TASK_CHAIN_TITLE_MAX_CHARS,
  type RunStatus,
} from '@kepcup/shared';
import type { TaskState, TaskSummary } from '../../tools/task-tools.js';

function ago(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  return `${hours} 小时${minutes % 60 > 0 ? ` ${minutes % 60} 分钟` : ''}前`;
}

/**
 * Model-chosen title text is data, not instructions (审查 L4): wrapped in
 * <untrusted> like other bots' words, a stray closing tag neutralized.
 * Latest progress stays on the task card / UI only — not in this segment
 * (progress must not pollute the turn's context).
 */
function untrusted(text: string): string {
  return `<untrusted>${text.replace(/<\/?untrusted>/gi, (tag) => tag.replace('<', '‹').replace('>', '›'))}</untrusted>`;
}

function taskLine(task: TaskSummary, now: number): string {
  const parts = [`[${task.taskId}] ${untrusted(task.title)}`, task.state, writeLabel(task)];
  const claims = claimLabel(task);
  if (claims !== null) parts.push(claims);
  parts.push(`派出 ${ago(now - task.createdAt)}`);
  if (task.state === 'submitted') parts.push(`排队中（${task.queueReason ?? '等待启动'}）`);
  if (task.awaitingInput) parts.push('等待用户输入（问题卡已发给用户）');
  if (task.error) parts.push(`错误：${untrusted(task.error)}`);
  if (task.capabilities !== undefined && task.capabilities.length > 0) {
    parts.push(`能力：${task.capabilities.join('、')}`);
  }
  parts.push(`可注入：${task.injectable ? '是' : '否'}`);
  return parts.join('  ');
}

/**
 * The turn's `<tasks>` segment (D75 design 30 §4.2): the bot's in-flight
 * (submitted / running) tasks in this conversation — their state is mutable;
 * settled tasks already sit in the timeline as private entries and are not
 * repeated. When the bot is also busy in other conversations, one summary
 * line gives only the count (no titles / conversation names — a group or
 * project context must not carry another conversation's details) and points
 * to `list_tasks` for the bot-wide view. Deterministic, no model call. Empty
 * when nothing is in flight in this conversation and nowhere else either.
 */
export function buildTasksSegment(
  tasks: TaskSummary[],
  now: number,
  otherInFlightCount = 0,
): string {
  const inFlight = tasks.filter((task) => task.state === 'submitted' || task.state === 'running');
  const otherInFlight = Math.max(0, Math.floor(otherInFlightCount));
  if (inFlight.length === 0 && otherInFlight === 0) return '';
  return [
    '<tasks>',
    '（你在本对话中进行中与排队中的任务；已结束任务的交代与结果在对话记录里）',
    ...inFlight.map((task) => taskLine(task, now)),
    ...(otherInFlight > 0
      ? [
          `（你在其它对话里另有 ${otherInFlight} 条进行中 / 排队中的任务；需要时用 list_tasks 查看）`,
        ]
      : []),
    '</tasks>',
  ].join('\n');
}

/** Declared patterns are model-chosen: keep them from breaking the segment. */
function segmentSafe(text: string): string {
  return text.replace(/[<>\r\n]+/g, ' ');
}

/** D123: `写域 …` / `写（全域）` / `只读` for peer rows. */
function writeLabel(task: TaskSummary): string {
  if (!task.writes) return '只读';
  const domains = task.writeDomains;
  if (domains === null || domains === undefined || (domains.length === 1 && domains[0] === '**')) {
    return '写（全域）';
  }
  return `写域 ${segmentSafe(domains.join(', '))}`;
}

/**
 * D140-1: the head of this task's claimed paths（自动认领 + 主动 claim 合并的
 * 集合，截断展示——写它人已认领的路径会被拒）。
 */
function claimLabel(task: TaskSummary): string | null {
  const paths = task.claimedPaths;
  if (paths === undefined || paths.length === 0) return null;
  const head = segmentSafe(paths.join(', '));
  return task.claimedPathsMore === true ? `已认领 ${head} 等` : `已认领 ${head}`;
}

function peerLine(task: TaskSummary): string {
  const parts = [`[${task.taskId}] ${untrusted(task.title)}`, task.state, writeLabel(task)];
  const claims = claimLabel(task);
  if (claims !== null) parts.push(claims);
  if (task.state === 'submitted') parts.push(`排队中（${task.queueReason ?? '等待启动'}）`);
  if (task.awaitingInput) parts.push('等待用户输入');
  return parts.join('  ');
}

/** D123 ③: `启动前排队 247s（等写入租约）`; '' when unknown. */
function startupQueueLabel(task: TaskSummary): string {
  const ms = task.startupQueueMs;
  if (ms === undefined) return '';
  // Round to tenths first, then pick the format: rounding a 9.96s queue up to
  // whole seconds must not print `10.0s` when the ≥10s branch prints `10s`.
  const tenths = Math.round(Math.max(0, ms) / 100);
  const text = tenths < 100 ? `${(tenths / 10).toFixed(1)}s` : `${Math.round(tenths / 10)}s`;
  const reason = task.startupQueueReason;
  // An unknown reason is omitted, never guessed.
  return `启动前排队 ${text}${reason !== null && reason !== undefined ? `（${segmentSafe(reason)}）` : ''}`;
}

/** D123 ③: the task's own row — same shape as a peer row, prefixed 本任务. */
function selfLine(task: TaskSummary): string {
  const parts = [`本任务 [${task.taskId}] ${untrusted(task.title)}`, task.state, writeLabel(task)];
  const claims = claimLabel(task);
  if (claims !== null) parts.push(claims);
  const queue = startupQueueLabel(task);
  if (queue.length > 0) parts.push(queue);
  if (task.state === 'submitted') parts.push(`排队中（${task.queueReason ?? '等待启动'}）`);
  if (task.awaitingInput) parts.push('等待用户输入');
  return parts.join('  ');
}

/** 一条未收尾任务链的展示数据（宿主从 DB 实时拼装；只含当前 Bot 本对话的内容）。 */
export interface TaskChainSummary {
  rootTaskId: string;
  rootTitle: string;
  /** 链根用户原话（单行裁剪）；没有用户原话时为链根任务交代。 */
  rootText: string;
  rootTextKind: 'user' | 'brief' | 'none';
  /** 链上的任务（根 → 当前）。 */
  steps: Array<{
    taskId: string;
    title: string;
    state: TaskState;
    status: RunStatus;
    queueReason?: string | null;
    terminal?: boolean;
  }>;
  /** 当前任务的上一任务（如果它是接续任务）及一行结果。 */
  previousResult?: { taskId: string; title: string; line: string } | null;
  /** 当前任务已是终态、结果待消费时的一行结果。 */
  pendingResult?: string | null;
}

function chainClip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * 中和结构标签（`<task_chain>` / `<untrusted>` 边界不能被条目正文伪造 / 闭合），
 * 再包 `<untrusted>`。审查 S-4：与 task-origin 的 angleSafe 同口径——全量
 * 尖括号替换，`</task_chain >`、`<task_chain\n>` 这类变体同样被中和。
 */
function chainUntrusted(text: string, max: number): string {
  const safe = chainClip(text, max).replace(/</g, '‹').replace(/>/g, '›');
  return untrusted(safe);
}

/** 链路行最多展示最近这么多步（更长时只显示尾部并注明省略步数，审查 S-5）。 */
const TASK_CHAIN_LINK_MAX_STEPS = 5;
/** <task_chain> 段正文（含开头提示行）的字符硬顶：多条链 / 长文本时不无限膨胀。 */
const TASK_CHAIN_SEGMENT_MAX_CHARS = 4000;

function chainRows(chain: TaskChainSummary): string[] {
  const rows: string[] = [];
  rows.push(
    `- 链根 [${chain.rootTaskId}] ${chainUntrusted(chain.rootTitle, TASK_CHAIN_TITLE_MAX_CHARS)}`,
  );
  if (chain.rootText.length > 0) {
    const label = chain.rootTextKind === 'user' ? '链根用户原话' : '链根任务交代';
    rows.push(`  ${label}：${chainUntrusted(chain.rootText, TASK_CHAIN_TEXT_MAX_CHARS)}`);
  }
  const current = chain.steps[chain.steps.length - 1];
  if (current !== undefined) {
    const state: string[] = [current.state];
    if (current.status === 'queued' && current.queueReason) {
      state.push(`排队中（${segmentSafe(current.queueReason)}）`);
    }
    if (current.terminal === true) state.push('结果待处理');
    rows.push(
      `  当前 [${current.taskId}] ${chainUntrusted(current.title, TASK_CHAIN_TITLE_MAX_CHARS)}  ${state.join('  ')}`,
    );
  }
  if (chain.previousResult !== undefined && chain.previousResult !== null) {
    const previous = chain.previousResult;
    rows.push(
      `  上一任务 [${previous.taskId}] ${chainUntrusted(previous.title, TASK_CHAIN_TITLE_MAX_CHARS)} 结果：${chainUntrusted(previous.line, TASK_CHAIN_TEXT_MAX_CHARS)}`,
    );
  }
  if (chain.pendingResult !== undefined && chain.pendingResult !== null) {
    rows.push(`  当前任务结果：${chainUntrusted(chain.pendingResult, TASK_CHAIN_TEXT_MAX_CHARS)}`);
  }
  if (chain.steps.length > 1) {
    const trailing = chain.steps.slice(-TASK_CHAIN_LINK_MAX_STEPS);
    const omitted = chain.steps.length - trailing.length;
    rows.push(
      `  链路：${omitted > 0 ? `…（前 ${omitted} 步略）→ ` : ''}${trailing
        .map((step) => `[${step.taskId}] ${chainUntrusted(step.title, 40)}`)
        .join(' → ')}`,
    );
  }
  return rows;
}

/**
 * P0-A 常驻「未收尾任务链」段（`<task_chain>`）：由 DB 实时拼装，不进摘要、不被窗口
 * 裁剪、不参与压缩边界；链收尾（或任务终态被消费）后自然不再出现。每次新的一轮
 * 都重新注入，所以即使中间穿插了大量其它消息 / 压缩，模型也能看到根用户原话、
 * 当前任务状态与上一任务结果。空列表 → ''。
 */
export function buildTaskChainSegment(chains: readonly TaskChainSummary[]): string {
  if (chains.length === 0) return '';
  const lines: string[] = [
    '<task_chain>',
    '（本对话里仍挂着未收尾的任务链：宿主按任务记录拼装，是背景资料；若还没做完，下一步用 start_task 接续当前任务，已完成或决定放弃时在最终回复里点明任务 id 或标题）',
  ];
  let used = lines[0]!.length + lines[1]!.length;
  let shown = 0;
  const limit = Math.min(chains.length, TASK_CHAIN_MAX_SHOWN);
  for (let i = 0; i < limit; i += 1) {
    const block = chainRows(chains[i]!).join('\n');
    // 第一条链总是展示（单块已被各字段上限约束）；之后超出段字符预算即停。
    if (shown > 0 && used + block.length > TASK_CHAIN_SEGMENT_MAX_CHARS) break;
    lines.push(block);
    used += block.length;
    shown += 1;
  }
  if (chains.length > shown) {
    lines.push(`（另有 ${chains.length - shown} 条未收尾任务链未列出，可用 list_tasks 查看）`);
  }
  lines.push('</task_chain>');
  return lines.join('\n');
}

/**
 * D123: the task loop's `<peer_tasks>` segment (design 59 §4.1; D140-1: write
 * tasks of one directory run in parallel — the segment carries each task's
 * claimed paths so writers stay out of each other's files) — sibling tasks of
 * the same (bot, conversation) plus one `本任务` row for itself: state, write
 * domain, claimed paths, and how long it queued before starting plus why (③ —
 * the task cannot call a model while queued, so this snapshot is its only
 * trace). No result or progress text; titles stay `<untrusted>`. Deterministic,
 * no model call under it.
 */
export function buildPeerTasksSegment(tasks: TaskSummary[], selfTaskId: string): string {
  const self = tasks.find((task) => task.taskId === selfTaskId) ?? null;
  const peers = tasks.filter((task) => task.taskId !== selfTaskId);
  if (self === null && peers.length === 0) return '';
  return [
    '<peer_tasks>',
    '（同一对话中与你并行的任务；`本任务` 一行是你自己（含启动前排队时长与原因），其余是 peers；写任务默认并行——写「已认领」之外的路径前先协商，你自己首次写入的路径会被自动认领。都是状态，不含结果与进度）',
    ...(self !== null ? [selfLine(self)] : []),
    ...peers.map(peerLine),
    '</peer_tasks>',
  ].join('\n');
}
