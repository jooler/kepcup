import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Message, RunStep } from '@kepcup/shared';
import {
  approvalConversationIdOf,
  buildTaskRunTimeline,
  cwdKindLabelKey,
  filterTaskRunEntries,
  formatCompactTokens,
  formatElapsed,
  formatToolArgs,
  groupTaskRunEntries,
  injectAttachmentLinesOf,
  injectionAwaitingAnswer,
  latestPlan,
  peerMessageOf,
  pendingTaskQuestionOf,
  resultPreview,
  steerAttachmentViewOf,
  steerAttachmentsOf,
  steerDisplayText,
  stripInjectAttachmentLines,
  taskChangeFilePath,
  taskElapsedMs,
  taskMetaChips,
  taskRunUsageParts,
  toolCallSummary,
  toolCommandText,
  toolRowDisplay,
} from './task-run-view';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

/** 任务执行过程页的 run_steps 展示逻辑（docs/design/42-task-run-view.md）。 */

function step(seq: number, type: RunStep['type'], payload: unknown): RunStep {
  return { id: `s${seq}`, runId: 'run_task', seq, type, payload, createdAt: seq };
}

let messageSeq = 0;

function systemEvent(
  content: { event: string; text: string; options?: string[]; answer?: string },
  taskId: string | null = null,
): Message {
  messageSeq += 1;
  return {
    id: `m${messageSeq}`,
    conversationId: 'conv1',
    seq: messageSeq,
    senderType: 'system',
    senderBotId: null,
    kind: 'system_event',
    content,
    replyTo: null,
    mentions: [],
    batchId: null,
    runId: null,
    status: 'normal',
    editedAt: null,
    createdAt: messageSeq,
    attachments: [],
    ownerBotId: null,
    taskId,
  };
}

describe('buildTaskRunTimeline', () => {
  it('keeps assistant prose and drops empty assistant / request steps', () => {
    const entries = buildTaskRunTimeline([
      step(0, 'request', { messages: [] }),
      step(1, 'assistant', { text: '我先看一下目录。', stopReason: 'toolUse' }),
      step(2, 'assistant', { text: '', stopReason: 'toolUse' }),
      step(3, 'assistant', { text: '完成了。', stopReason: 'stop' }),
    ]);
    expect(entries.map((entry) => entry.kind)).toEqual(['assistant', 'assistant']);
    expect(entries[0]).toMatchObject({ kind: 'assistant', text: '我先看一下目录。' });
  });

  it('keeps thinking-only turns and the reasoning text of each assistant turn', () => {
    const entries = buildTaskRunTimeline([
      step(0, 'assistant', { text: '', thinking: '先确认目录结构', stopReason: 'toolUse' }),
      step(1, 'assistant', { text: '看完了。', thinking: '可以总结了', stopReason: 'stop' }),
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      kind: 'assistant',
      text: '',
      thinking: '先确认目录结构',
    });
    expect(entries[1]).toMatchObject({ text: '看完了。', thinking: '可以总结了' });
  });

  it('groups consecutive tool calls and splits groups at other entries', () => {
    const entries = buildTaskRunTimeline([
      step(0, 'assistant', { text: '开始', stopReason: 'toolUse' }),
      step(1, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
      step(2, 'tool_call', { toolCallId: 'c2', toolName: 'read', args: { path: 'a.ts' } }),
      step(3, 'steer', { text: '先看 README' }),
      step(4, 'tool_call', { toolCallId: 'c3', toolName: 'bash', args: { command: 'cat README' } }),
    ]);
    const grouped = groupTaskRunEntries(entries);
    expect(grouped.map((entry) => entry.kind)).toEqual([
      'assistant',
      'toolGroup',
      'steer',
      'toolGroup',
    ]);
    const first = grouped[1]!;
    expect(first.kind).toBe('toolGroup');
    if (first.kind === 'toolGroup') {
      expect(first.tools.map((tool) => tool.toolCallId)).toEqual(['c1', 'c2']);
      expect(first.id).toBe('group-s1');
    }
  });

  it('pairs a tool_result with its tool_call and keeps the call order', () => {
    const entries = buildTaskRunTimeline([
      step(0, 'assistant', { text: '开始', stopReason: 'toolUse' }),
      step(1, 'tool_call', {
        toolCallId: 'c1',
        toolName: 'bash',
        args: { command: 'pnpm test' },
      }),
      step(2, 'tool_call', { toolCallId: 'c2', toolName: 'read', args: { path: 'src/a.ts' } }),
      step(3, 'tool_result', {
        toolCallId: 'c1',
        toolName: 'bash',
        ok: true,
        content: 'all green',
      }),
      step(4, 'tool_result', {
        toolCallId: 'c2',
        toolName: 'read',
        ok: false,
        content: 'not found',
        errorCode: 'ENOENT',
      }),
    ]);
    const tools = entries.filter((entry) => entry.kind === 'tool');
    expect(tools).toHaveLength(2);
    expect(tools[0]).toMatchObject({
      kind: 'tool',
      name: 'bash',
      result: { ok: true, content: 'all green' },
    });
    expect(tools[1]).toMatchObject({
      name: 'read',
      result: { ok: false, content: 'not found', errorCode: 'ENOENT' },
    });
  });

  it('keeps progress, steer and system entries in sequence order', () => {
    const entries = buildTaskRunTimeline([
      step(2, 'progress', { text: '计划 1/2：运行测试' }),
      step(0, 'steer', { text: '先看 README' }),
      step(1, 'system', { text: '模型重连' }),
    ]);
    expect(entries.map((entry) => entry.kind)).toEqual(['steer', 'system', 'progress']);
  });

  it('D115 附件直注：steer 步骤带附件元数据进条目；纯附件（无文本）也保留', () => {
    const attachments = [{ id: 'att_1', fileName: 'photo.png', mime: 'image/png', size: 5 }];
    const entries = buildTaskRunTimeline([
      step(0, 'steer', { text: '顺便看看这张图', attachments }),
      step(1, 'steer', {
        text: '<task_inject>\n\natt_2 doc.pdf [application/pdf] 2KB\n</task_inject>\n对话中的你追加了新的指令。',
        attachments: [
          attachments[0],
          { id: 'att_2', fileName: 'doc.pdf', mime: 'application/pdf', size: 2048 },
        ],
      }),
    ]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ kind: 'steer', text: '顺便看看这张图', attachments });
    const pureAttachment = entries[1]!;
    if (pureAttachment.kind === 'steer') {
      expect(pureAttachment.text).toBe('');
      expect(pureAttachment.attachments.map((a) => a.id)).toEqual(['att_1', 'att_2']);
    } else {
      expect.unreachable('steer entry expected');
    }
  });

  it('D115 steerAttachmentsOf：形状不符的条目逐个丢弃（旧数据 / 脏 payload）', () => {
    expect(steerAttachmentsOf(undefined)).toEqual([]);
    expect(steerAttachmentsOf('x')).toEqual([]);
    expect(
      steerAttachmentsOf([
        { id: 'att_1', fileName: 'a.png', mime: 'image/png', size: 3 },
        { id: '', fileName: 'b.png', mime: 'image/png', size: 3 },
        { id: 'att_3', fileName: 42, mime: 'image/png', size: 3 },
        { id: 'att_4', fileName: 'c.pdf', mime: 'application/pdf', size: Number.NaN },
      ]),
    ).toEqual([{ id: 'att_1', fileName: 'a.png', mime: 'image/png', size: 3 }]);
  });

  it('D115 steerAttachmentViewOf：补全消息附件视图形状（渲染只读 id/mime/文件名/大小）', () => {
    const view = steerAttachmentViewOf([
      { id: 'att_1', fileName: 'photo.png', mime: 'image/png', size: 5 },
    ]);
    expect(view).toEqual([
      {
        id: 'att_1',
        conversationId: '',
        messageId: null,
        fileName: 'photo.png',
        mime: 'image/png',
        size: 5,
        sha256: '',
        relPath: '',
        createdAt: 0,
      },
    ]);
  });

  it('D115 stripInjectAttachmentLines：按附件 id 剥离模型侧附件行，正文其余保留', () => {
    const attachments = [
      { id: 'att_1', fileName: 'photo.png', mime: 'image/png', size: 5 },
      { id: 'att_2', fileName: 'doc.pdf', mime: 'application/pdf', size: 2048 },
    ];
    const text = [
      '顺便看看这张图',
      'att_1 photo.png [image/png] 1KB',
      'att_2 doc.pdf [application/pdf] 2KB',
      '',
      '然后更新 README',
    ].join('\n');
    expect(stripInjectAttachmentLines(text, attachments)).toBe('顺便看看这张图\n\n然后更新 README');
    // 用户手打的相似文本（行首不是注入附件 id）不受影响；无附件原样返回。
    expect(stripInjectAttachmentLines('att_9 ghost.png [image/png] 1KB', attachments)).toBe(
      'att_9 ghost.png [image/png] 1KB',
    );
    expect(stripInjectAttachmentLines('att_1 photo.png', [])).toBe('att_1 photo.png');
  });

  it('D115 injectAttachmentLinesOf：外部 Agent steer 正文里的附件行解析为降级元数据', () => {
    const text = [
      '<task_inject>',
      '顺便看看这张图',
      'att_1 photo.png [image/png] 1KB',
      'att_2 设计稿-final.pdf [application/pdf] 2048KB',
      '</task_inject>',
    ].join('\n');
    expect(injectAttachmentLinesOf(text)).toEqual([
      { id: 'att_1', fileName: 'photo.png', mime: 'image/png', size: 1024 },
      { id: 'att_2', fileName: '设计稿-final.pdf', mime: 'application/pdf', size: 2048 * 1024 },
    ]);
    // 用户手打的相似文本（行首不是 att_ 前缀）不采信。
    expect(injectAttachmentLinesOf('ghost.png [image/png] 1KB')).toEqual([]);
  });

  it('D115 外部 Agent 任务：steer 事件不带元数据时从正文行降级解析，chip 与剥离同拍生效', () => {
    const raw = [
      '<task_inject>',
      '顺便看看这张图',
      'att_1 photo.png [image/png] 1KB',
      '</task_inject>',
      '对话中的你追加了新的指令：据此调整当前的工作。',
    ].join('\n');
    const entries = buildTaskRunTimeline([step(0, 'steer', { text: raw })]);
    expect(entries).toHaveLength(1);
    const entry = entries[0]!;
    if (entry.kind !== 'steer') expect.unreachable('steer entry expected');
    expect(entry.text).toBe('顺便看看这张图');
    expect(entry.attachments).toEqual([
      { id: 'att_1', fileName: 'photo.png', mime: 'image/png', size: 1024 },
    ]);
  });

  it('真实注入形态：原话块与附件行都不进气泡，只剩原话的注入整条丢掉', () => {
    // 与 buildTaskInjection 的拼装顺序一致：<task_inject>、指令、附件行、
    // <source_messages> 原话、</source_messages>、</task_inject>、尾部说明。
    const raw = [
      '<task_inject>',
      '顺便看看这张图',
      'att_1 photo.png [image/png] 1KB',
      '<source_messages>',
      '[m_42 | 17:20 | 用户] 这是用户的原话',
      '[m_43 | 17:21 | 用户] 第二句原话',
      '</source_messages>',
      '</task_inject>',
      '对话中的你追加了新的指令：据此调整当前的工作。',
    ].join('\n');
    const sourceOnly = [
      '<task_inject>',
      '<source_messages>',
      '[m_42 | 17:20 | 用户] 只有原话',
      '</source_messages>',
      '</task_inject>',
      '对话中的你追加了新的指令：据此调整当前的工作。',
    ].join('\n');
    const entries = buildTaskRunTimeline([
      step(0, 'steer', { text: raw }),
      step(1, 'steer', { text: sourceOnly }),
    ]);
    expect(entries).toEqual([
      {
        kind: 'steer',
        id: 's0',
        text: '顺便看看这张图',
        attachments: [{ id: 'att_1', fileName: 'photo.png', mime: 'image/png', size: 1024 }],
      },
    ]);
  });

  it('drops auto tool progress so consecutive tool calls share one group', () => {
    const entries = buildTaskRunTimeline([
      step(0, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
      step(1, 'progress', { text: '正在执行命令 ls' }),
      step(2, 'tool_call', { toolCallId: 'c2', toolName: 'bash', args: { command: 'cat a' } }),
      step(3, 'progress', { text: '正在编辑 /tmp/a' }),
      step(4, 'progress', { text: '计划 2/3：收尾' }),
      step(5, 'tool_call', { toolCallId: 'c3', toolName: 'bash', args: { command: 'rm a' } }),
    ]);
    expect(entries.map((entry) => entry.kind)).toEqual(['tool', 'tool', 'progress', 'tool']);
    const grouped = groupTaskRunEntries(entries);
    expect(grouped.map((entry) => entry.kind)).toEqual(['toolGroup', 'progress', 'toolGroup']);
    const first = grouped[0]!;
    if (first.kind === 'toolGroup') expect(first.tools).toHaveLength(2);
  });

  it('keeps an orphan tool_result visible', () => {
    const entries = buildTaskRunTimeline([
      step(0, 'tool_result', { toolCallId: 'lost', toolName: 'bash', ok: true, content: 'ok' }),
    ]);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ kind: 'tool', name: 'bash', result: { ok: true } });
  });

  it('steer entries show the instruction inside <task_inject>, not the LLM framing', () => {
    const entries = buildTaskRunTimeline([
      step(0, 'steer', {
        text: [
          '<task_inject>',
          '我在操作当前设备，你可以忽略我的操作',
          '</task_inject>',
          '对话中的你追加了新的指令：据此调整当前的工作。',
        ].join('\n'),
      }),
      step(1, 'steer', { text: '先看 README' }),
    ]);
    expect(entries[0]).toMatchObject({
      kind: 'steer',
      text: '我在操作当前设备，你可以忽略我的操作',
    });
    // 没有包裹的旧数据 / 纯文本 steer 原样显示。
    expect(entries[1]).toMatchObject({ kind: 'steer', text: '先看 README' });
  });

  it('详情页按分组渲染工具卡并展示思考（源码契约锁接线）', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain("import TaskRunToolGroup from './TaskRunToolGroup.svelte';");
    expect(source).toContain('groupTaskRunEntries(filterTaskRunEntries(entries, viewMode))');
    expect(source).toContain('data-testid="task-run-thinking"');
    expect(source).toContain(
      '<TaskRunToolGroup tools={entry.tools} {active} {taskId} source={taskSource} />',
    );
  });

  it('运行中的 shell 命令卡右上角提供停止（源码契约锁接线）', () => {
    const card = readFileSync(new URL('./TaskRunToolCard.svelte', import.meta.url), 'utf8');
    // 停止只给还在执行（result === null 且任务 active）的 shell 命令。
    expect(card).toContain('task-run-tool-stop');
    expect(card).toContain('{#if stoppable}');
    expect(card).toContain(
      'const stoppable = $derived(taskId !== undefined && isShell && entry.result === null && active);',
    );
    // 停止 = 取消任务（runs.cancel 终止命令进程树），与任务卡同一条路径。
    expect(card).toContain('await tasks.cancel(taskId, source);');
    const group = readFileSync(new URL('./TaskRunToolGroup.svelte', import.meta.url), 'utf8');
    expect(group).toContain('<TaskRunToolCard entry={tool} {active} {taskId} {source} />');
  });

  it('任务卡按会话来源读取 / 操作任务（团队任务不能查本机 core）', () => {
    const card = readFileSync(new URL('./TaskCard.svelte', import.meta.url), 'utf8');
    expect(card).toContain('void tasks.ensure(taskId, session.viewSource);');
    expect(card).toContain('await tasks.cancel(taskId, session.viewSource);');
    expect(card).toContain('await tasks.retry(taskId, reviewed, session.viewSource);');
  });
});

describe('filterTaskRunEntries（任务视图模式）', () => {
  function timeline(): ReturnType<typeof buildTaskRunTimeline> {
    return buildTaskRunTimeline([
      step(0, 'assistant', {
        text: '我先看一下目录。',
        thinking: '先确认结构',
        stopReason: 'toolUse',
      }),
      step(1, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
      step(2, 'assistant', {
        text: '目录不大，读文件。',
        thinking: '读关键文件',
        stopReason: 'toolUse',
      }),
      step(3, 'tool_call', { toolCallId: 'c2', toolName: 'read', args: { path: 'a.ts' } }),
      step(4, 'assistant', { text: '完成了。', thinking: '可以总结', stopReason: 'stop' }),
    ]);
  }

  it('verbose keeps every assistant text and thinking', () => {
    expect(filterTaskRunEntries(timeline(), 'verbose')).toEqual(timeline());
  });

  it('default keeps the opening text, all tool calls and the final reply', () => {
    const filtered = filterTaskRunEntries(timeline(), 'default');
    expect(filtered.map((entry) => entry.kind)).toEqual(['assistant', 'tool', 'tool', 'assistant']);
    expect(filtered[0]).toMatchObject({
      kind: 'assistant',
      text: '我先看一下目录。',
      thinking: '',
    });
    expect(filtered[3]).toMatchObject({ kind: 'assistant', text: '完成了。', thinking: '' });
    // 中间轮次的文字与思考都被隐藏；跨过它，连续工具调用合并成一组。
    const grouped = groupTaskRunEntries(filtered);
    expect(grouped.map((entry) => entry.kind)).toEqual(['assistant', 'toolGroup', 'assistant']);
    const tools = grouped[1]!;
    if (tools.kind === 'toolGroup') expect(tools.tools).toHaveLength(2);
  });

  it('default hides text after tools that is not the final reply', () => {
    const filtered = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
        step(1, 'assistant', { text: '继续。', stopReason: 'toolUse' }),
        step(2, 'tool_call', { toolCallId: 'c2', toolName: 'bash', args: { command: 'pwd' } }),
        step(3, 'assistant', { text: '完成了。', stopReason: 'stop' }),
      ]),
      'default',
    );
    expect(filtered.map((entry) => (entry.kind === 'assistant' ? entry.text : entry.kind))).toEqual(
      ['tool', 'tool', '完成了。'],
    );
  });

  it('default keeps assistant errors even when their text is hidden', () => {
    const filtered = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'assistant', { text: '开始。' }),
        step(1, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
        step(2, 'assistant', { text: '中间说明。', errorMessage: '读取结果失败' }),
        step(3, 'tool_call', { toolCallId: 'c2', toolName: 'bash', args: { command: 'pwd' } }),
        step(4, 'assistant', { text: '完成了。' }),
      ]),
      'default',
    );
    expect(filtered).toHaveLength(5);
    expect(filtered[2]).toMatchObject({
      kind: 'assistant',
      text: '',
      thinking: '',
      error: '读取结果失败',
    });
  });

  it('default drops thinking-only turns', () => {
    const filtered = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'assistant', { text: '', thinking: '只有思考', stopReason: 'toolUse' }),
        step(1, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
        step(2, 'assistant', { text: '完成了。', stopReason: 'stop' }),
      ]),
      'default',
    );
    expect(filtered.map((entry) => entry.kind)).toEqual(['tool', 'assistant']);
    expect(filtered[1]).toMatchObject({ kind: 'assistant', text: '完成了。', thinking: '' });
  });

  it('default without tools keeps the first and last text only', () => {
    const filtered = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'assistant', { text: '第一段' }),
        step(1, 'assistant', { text: '中间段' }),
        step(2, 'assistant', { text: '最后一段' }),
      ]),
      'default',
    );
    expect(filtered.map((entry) => (entry.kind === 'assistant' ? entry.text : ''))).toEqual([
      '第一段',
      '最后一段',
    ]);
  });

  it('default ignores orphan tool results at both boundaries', () => {
    const before = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'tool_result', {
          toolCallId: 'orphan-before',
          toolName: 'bash',
          ok: true,
          content: 'late',
        }),
        step(1, 'assistant', { text: '开始。' }),
        step(2, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
        step(3, 'assistant', { text: '完成了。', stopReason: 'stop' }),
      ]),
      'default',
    );
    expect(before.filter((entry) => entry.kind === 'assistant').map((entry) => entry.text)).toEqual(
      ['开始。', '完成了。'],
    );

    const after = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'assistant', { text: '开始。' }),
        step(1, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
        step(2, 'assistant', { text: '完成了。', stopReason: 'stop' }),
        step(3, 'tool_result', {
          toolCallId: 'orphan-after',
          toolName: 'bash',
          ok: true,
          content: 'late',
        }),
      ]),
      'default',
    );
    expect(after.filter((entry) => entry.kind === 'assistant').map((entry) => entry.text)).toEqual([
      '开始。',
      '完成了。',
    ]);
  });

  it('default does not treat a toolUse message as the final reply', () => {
    const filtered = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'assistant', { text: '开始。' }),
        step(1, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
        step(2, 'assistant', { text: '继续读文件。', stopReason: 'toolUse' }),
      ]),
      'default',
    );
    expect(filtered.map((entry) => entry.kind)).toEqual(['assistant', 'tool']);
    expect(filtered[0]).toMatchObject({ kind: 'assistant', text: '开始。' });
  });

  it('default keeps steer / progress / system entries between tools', () => {
    const filtered = filterTaskRunEntries(
      buildTaskRunTimeline([
        step(0, 'assistant', { text: '开始。' }),
        step(1, 'steer', { text: '先看 README' }),
        step(2, 'progress', { text: '上下文已压缩' }),
        step(3, 'system', { text: '任务已恢复' }),
        step(4, 'tool_call', { toolCallId: 'c1', toolName: 'bash', args: { command: 'ls' } }),
        step(5, 'assistant', { text: '完成了。', stopReason: 'stop' }),
      ]),
      'default',
    );
    expect(filtered.map((entry) => entry.kind)).toEqual([
      'assistant',
      'steer',
      'progress',
      'system',
      'tool',
      'assistant',
    ]);
  });

  it('default returns an empty timeline when only hidden thinking remains', () => {
    expect(
      filterTaskRunEntries(
        buildTaskRunTimeline([
          step(0, 'assistant', { text: '', thinking: '只有思考', stopReason: 'stop' }),
        ]),
        'default',
      ),
    ).toEqual([]);
  });
});

describe('steerDisplayText', () => {
  it('unwraps <task_inject> and hides the tags and trailing note', () => {
    const text = [
      '<task_inject>',
      '我在操作当前设备，你可以忽略我的操作',
      '</task_inject>',
      '对话中的你追加了新的指令：据此调整当前的工作。',
    ].join('\n');
    expect(steerDisplayText(text)).toBe('我在操作当前设备，你可以忽略我的操作');
  });

  it('hides the <source_messages> block (the user’s originals) and the trailing note', () => {
    const text = [
      '<task_inject>',
      '据此调整当前的工作',
      '<source_messages>',
      '[12:03] 用户：脚本跑完了吗',
      '</source_messages>',
      '</task_inject>',
      '对话中的你追加了新的指令：据此调整当前的工作。',
    ].join('\n');
    expect(steerDisplayText(text)).toBe('据此调整当前的工作');
  });

  it('hides a multi-line source_messages block with attachment lines', () => {
    const text = [
      '<task_inject>',
      '基线对齐的修法不能撑高整个药丸容器的高度。',
      'att_1 Screenshot.png [image/png] 29KB',
      '<source_messages>',
      '[17:20 | 用户] 基线对齐的问题，补充一个要求，不能撑高整个药丸容器的高度',
      '第二行原话',
      '</source_messages>',
      '</task_inject>',
      '对话中的你追加了新的指令：据此调整当前的工作。',
    ].join('\n');
    expect(steerDisplayText(text)).toBe(
      ['基线对齐的修法不能撑高整个药丸容器的高度。', 'att_1 Screenshot.png [image/png] 29KB'].join(
        '\n',
      ),
    );
  });

  it('returns empty when the inject only carries the source messages', () => {
    const text = [
      '<task_inject>',
      '<source_messages>',
      '[17:20 | 用户] 只贴了原话',
      '</source_messages>',
      '</task_inject>',
      '对话中的你追加了新的指令：据此调整当前的工作。',
    ].join('\n');
    expect(steerDisplayText(text)).toBe('');
  });

  it('drops a half source_messages tag instead of showing raw tags or text', () => {
    expect(
      steerDisplayText(
        [
          '<task_inject>',
          '确认一下',
          '<source_messages>',
          '[17:20 | 用户] 原话',
          '</task_inject>',
        ].join('\n'),
      ),
    ).toBe('确认一下');
    // 只剩闭标签是畸形数据：定位不到原话块起点，只去掉标签行，不误删前面的指令。
    expect(
      steerDisplayText(
        ['<task_inject>', '确认一下', '[17:20 | 用户] 原话', '</source_messages>'].join('\n'),
      ),
    ).toBe('确认一下\n[17:20 | 用户] 原话');
  });

  it('does not end the block at a closing tag quoted inside a source line', () => {
    const text = [
      '<task_inject>',
      '确认一下',
      '<source_messages>',
      '[m_1 | 12:03 | 用户] 他说的 </source_messages> 是字面量',
      '[m_2 | 12:04 | 用户] 第二句',
      '</source_messages>',
      '</task_inject>',
      '对话中的你追加了新的指令。',
    ].join('\n');
    expect(steerDisplayText(text)).toBe('确认一下');
  });

  it('keeps a tag that is only mentioned in the instruction text', () => {
    // 没有注入外壳的纯文本（旧数据）原样显示。
    expect(steerDisplayText('请解释 <source_messages> 标签的作用')).toBe(
      '请解释 <source_messages> 标签的作用',
    );
    expect(steerDisplayText('把 <task_inject> 标签去掉')).toBe('把 <task_inject> 标签去掉');
    // 外壳内的指令只是提到标签时，也不能据此裁掉后面的正文。
    const wrapped = [
      '<task_inject>',
      '请解释 <source_messages> 标签的作用，别把它当原话块',
      '</task_inject>',
      '对话中的你追加了新的指令。',
    ].join('\n');
    expect(steerDisplayText(wrapped)).toBe('请解释 <source_messages> 标签的作用，别把它当原话块');
  });

  it('keeps a quoted source block inside the instruction, removing only its tag lines', () => {
    const text = [
      '<task_inject>',
      '把这段：',
      '<source_messages>',
      '[m_1 | 12:03 | 用户] 示例',
      '</source_messages>',
      '改成隐藏',
      '</task_inject>',
      '对话中的你追加了新的指令。',
    ].join('\n');
    expect(steerDisplayText(text)).toBe(
      ['把这段：', '[m_1 | 12:03 | 用户] 示例', '改成隐藏'].join('\n'),
    );
  });

  it('handles CRLF injections', () => {
    const text = [
      '<task_inject>',
      '换成 pnpm test',
      '<source_messages>',
      '[m_1 | 12:03 | 用户] 跑测试',
      '</source_messages>',
      '</task_inject>',
      '对话中的你追加了新的指令。',
    ].join('\r\n');
    expect(steerDisplayText(text)).toBe('换成 pnpm test');
  });

  it('drops a half task_inject tag instead of showing raw tags', () => {
    expect(steerDisplayText('<task_inject>\n只追加了这一句')).toBe('只追加了这一句');
    expect(steerDisplayText('只追加了这一句\n</task_inject>\n对话中的你追加了新的指令。')).toBe(
      '只追加了这一句',
    );
    // 带属性的旧外壳也按外壳解包，不把标签露给用户。
    expect(
      steerDisplayText(
        ['<task_inject source="legacy">', '只追加了这一句', '</task_inject>'].join('\n'),
      ),
    ).toBe('只追加了这一句');
  });

  it('shows plain steer texts as-is', () => {
    expect(steerDisplayText('先看 README')).toBe('先看 README');
    expect(steerDisplayText('  换成 pnpm test  ')).toBe('换成 pnpm test');
  });
});

describe('latestPlan', () => {
  const plan = (entries: Array<{ step: string; status: string }>, explanation = '') => ({
    explanation,
    plan: entries,
  });

  it('returns the last valid update_plan call', () => {
    const steps = [
      step(0, 'tool_call', {
        toolCallId: 'c1',
        toolName: 'update_plan',
        args: plan([
          { step: '检查项目', status: 'in_progress' },
          { step: '运行测试', status: 'pending' },
        ]),
      }),
      step(1, 'tool_call', {
        toolCallId: 'c2',
        toolName: 'update_plan',
        args: plan(
          [
            { step: '检查项目', status: 'completed' },
            { step: '运行测试', status: 'in_progress' },
          ],
          '检查完成',
        ),
      }),
      step(2, 'tool_call', { toolCallId: 'c3', toolName: 'read', args: { path: 'a.ts' } }),
    ];
    expect(latestPlan(steps)).toMatchObject({
      explanation: '检查完成',
      updatedAt: 1,
      plan: [
        { step: '检查项目', status: 'completed' },
        { step: '运行测试', status: 'in_progress' },
      ],
    });
  });

  it('skips invalid plans and returns null when there is none', () => {
    expect(latestPlan([])).toBeNull();
    expect(
      latestPlan([
        step(0, 'tool_call', {
          toolCallId: 'bad',
          toolName: 'update_plan',
          args: { plan: [{ step: 'x', status: 'done' }] },
        }),
      ]),
    ).toBeNull();

    const valid = step(0, 'tool_call', {
      toolCallId: 'good',
      toolName: 'update_plan',
      args: plan([{ step: '检查', status: 'pending' }]),
    });
    const invalidLater = step(1, 'tool_call', {
      toolCallId: 'bad',
      toolName: 'update_plan',
      args: { plan: [] },
    });
    expect(latestPlan([valid, invalidLater])).toMatchObject({
      plan: [{ step: '检查', status: 'pending' }],
    });
  });
});

describe('toolCallSummary', () => {
  it('uses the command for bash', () => {
    expect(toolCallSummary({ name: 'bash', title: null, args: { command: 'pnpm test' } })).toBe(
      'pnpm test',
    );
  });

  it('prefers an external agent title', () => {
    expect(
      toolCallSummary({ name: 'Read', title: 'Reading src/a.ts', args: { path: 'src/a.ts' } }),
    ).toBe('Reading src/a.ts');
  });

  it('falls back to the first string argument', () => {
    expect(toolCallSummary({ name: 'custom_tool', title: null, args: { query: 'hello' } })).toBe(
      'hello',
    );
  });
});

describe('formatting helpers', () => {
  it('formats elapsed time', () => {
    expect(formatElapsed(0)).toBe('0:00');
    expect(formatElapsed(65_000)).toBe('1:05');
    expect(formatElapsed(3_725_000)).toBe('1:02:05');
  });

  it('counts from start once running, and stops at the end', () => {
    expect(taskElapsedMs({ createdAt: 100, startedAt: 200, endedAt: null }, 1_200)).toBe(1_000);
    expect(taskElapsedMs({ createdAt: 100, startedAt: 200, endedAt: 900 }, 5_000)).toBe(700);
  });

  it('renders JSON args and a one-line result preview', () => {
    expect(formatToolArgs({ path: 'a.ts' })).toContain('"path": "a.ts"');
    expect(resultPreview('\n\nfirst line\nsecond line')).toBe('first line');
    expect(resultPreview('')).toBe('');
  });

  it('shows the raw shell command, and falls back to formatted args', () => {
    expect(toolCommandText({ name: 'bash', args: { command: ' pnpm test ' } })).toBe('pnpm test');
    expect(toolCommandText({ name: 'powershell', args: { cmd: 'dir' } })).toBe('dir');
    expect(toolCommandText({ name: 'read', args: { path: 'a.ts' } })).toContain('"path": "a.ts"');
  });
});

describe('toolRowDisplay', () => {
  const tool = (
    name: string,
    args: unknown,
    extra: {
      title?: string;
      result?: { ok: boolean; content: string; diffStats?: { added: number; removed: number } };
    } = {},
  ) => ({
    kind: 'tool' as const,
    id: 's1',
    toolCallId: 'c1',
    name,
    title: extra.title ?? null,
    args,
    result: extra.result ?? null,
    fromCall: true,
  });

  it('maps built-in tools to a verb + target', () => {
    expect(toolRowDisplay(tool('bash', { command: 'pnpm test' }))).toMatchObject({
      actionKey: 'task.run.action.run',
      target: 'pnpm test',
      mono: true,
      added: null,
      removed: null,
    });
    expect(toolRowDisplay(tool('read', { path: 'src/a.ts' }))).toMatchObject({
      actionKey: 'task.run.action.read',
      target: 'src/a.ts',
      mono: false,
    });
    expect(toolRowDisplay(tool('read', { path: 'src/a.ts', offset: 50, limit: 50 }))).toMatchObject(
      {
        target: 'src/a.ts (50-99)',
      },
    );
    expect(toolRowDisplay(tool('ls', {}))).toMatchObject({
      actionKey: 'task.run.action.ls',
      target: '.',
    });
    expect(
      toolRowDisplay(tool('grep', { pattern: 'PROJECT_MODULES', path: 'apps' })),
    ).toMatchObject({ actionKey: 'task.run.action.grep', target: 'PROJECT_MODULES' });
  });

  it('computes added / removed lines for edit and write arguments', () => {
    expect(
      toolRowDisplay(
        tool('edit', {
          path: 'README.md',
          edits: [{ oldText: 'a\nb', newText: 'a\nc' }],
        }),
      ),
    ).toMatchObject({
      actionKey: 'task.run.action.edit',
      target: 'README.md',
      added: 1,
      removed: 1,
    });
    expect(
      toolRowDisplay(tool('write', { path: 'a.ts', content: 'one\ntwo\nthree\n' })),
    ).toMatchObject({
      actionKey: 'task.run.action.write',
      target: 'a.ts',
      added: 3,
      removed: 0,
    });
    expect(
      toolRowDisplay(
        tool(
          'edit',
          { path: 'a.ts', edits: [{ oldText: 'a', newText: 'b' }] },
          { result: { ok: false, content: 'oldText not found' } },
        ),
      ),
    ).toMatchObject({ actionKey: 'task.run.action.edit', added: null, removed: null });
  });

  it("splits an external agent's title into action + target and keeps its diff stats", () => {
    const row = toolRowDisplay(
      tool(
        'Edit',
        { file_path: 'types.ts' },
        {
          title: 'Edited types.ts',
          result: { ok: true, content: '', diffStats: { added: 9, removed: 1 } },
        },
      ),
    );
    expect(row).toMatchObject({
      actionKey: null,
      verb: 'Edited',
      target: 'types.ts',
      added: 9,
      removed: 1,
    });
  });
});

describe('approvalConversationIdOf（详情页审批条的会话）', () => {
  it('任务自带的会话优先，任务视图未读到时回退当前会话', () => {
    expect(approvalConversationIdOf({ conversationId: 'conv_task' }, 'conv_current')).toBe(
      'conv_task',
    );
    expect(approvalConversationIdOf({ conversationId: 'conv_task' }, null)).toBe('conv_task');
    expect(approvalConversationIdOf(null, 'conv_current')).toBe('conv_current');
    expect(approvalConversationIdOf({ conversationId: null }, 'conv_current')).toBe('conv_current');
  });

  it('卡片归属会话（userConversationId）最优先：委派任务的审批卡在发起方 A 的私聊', () => {
    expect(
      approvalConversationIdOf(
        { conversationId: 'conv_exchange', userConversationId: 'conv_a' },
        'conv_current',
      ),
    ).toBe('conv_a');
    // 旧 core / 未接线（字段缺失或 null）回落任务自己的会话。
    expect(
      approvalConversationIdOf({ conversationId: 'conv_task', userConversationId: null }, null),
    ).toBe('conv_task');
  });

  it('两头都没有会话时为 null（不渲染审批条）', () => {
    expect(approvalConversationIdOf({ conversationId: null }, null)).toBeNull();
    expect(approvalConversationIdOf(null, undefined)).toBeNull();
  });

  it('详情页挂了同会话的 ApprovalDock（组件无 DOM 测试，源码契约锁接线）', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain(
      "import ApprovalDock from '$lib/features/approvals/ApprovalDock.svelte';",
    );
    expect(source).toContain('permissions.pendingOf(approvalConversationId)');
    expect(source).toContain('data-testid="task-run-approvals"');
    expect(source).toContain('<ApprovalDock conversationId={approvalConversationId} />');
    expect(source).toContain('void permissions.reloadApprovals(id, source)');
  });
});

describe('pendingTaskQuestionOf（详情页提问条）', () => {
  const questionCard = (taskId: string, extra: Record<string, unknown> = {}): Message =>
    systemEvent(
      { event: 'task_question', text: '用哪个方案？', options: ['A', 'B'], ...extra },
      taskId,
    );

  it('取该任务绑定的最新一条未答提问卡', () => {
    const older = questionCard('task_1');
    const newer = questionCard('task_1');
    expect(pendingTaskQuestionOf([older, newer], 'task_1')).toBe(newer);
  });

  it('别的任务的提问卡不算', () => {
    const other = questionCard('task_2');
    expect(pendingTaskQuestionOf([other], 'task_1')).toBeNull();
  });

  it('已答 / 作废（content.answer 回写）的卡不再算待回答', () => {
    const answered = questionCard('task_1', { answer: 'A' });
    expect(pendingTaskQuestionOf([answered], 'task_1')).toBeNull();
  });

  it('非 task_question 的系统事件与别的绑定行不干扰', () => {
    const unrelated = systemEvent(
      { event: 'bot_setup_question', text: '', options: ['x'] },
      'task_1',
    );
    const taskEvent = systemEvent({ event: 'run_interrupted', text: '中断' }, 'task_1');
    expect(pendingTaskQuestionOf([unrelated, taskEvent], 'task_1')).toBeNull();
  });

  it('没有消息时为 null', () => {
    expect(pendingTaskQuestionOf([], 'task_1')).toBeNull();
  });

  it('注入坞提示行只在「标志 + 真有未答卡」同时成立时出（用户反馈：卡已答、黄条残留）', () => {
    const pending = questionCard('task_1');
    const answered = questionCard('task_1', { answer: 'A' });
    const task = (awaitingInput: boolean) => ({ awaitingInput });
    // 正常等问：卡在、标志真 → 提示。
    expect(injectionAwaitingAnswer(task(true), pending)).toBe(true);
    // 问题已答（卡收起）而视图里的标志还是 true：不再提示（本次 bug 的场景）。
    expect(injectionAwaitingAnswer(task(true), pendingTaskQuestionOf([answered], 'task_1'))).toBe(
      false,
    );
    expect(injectionAwaitingAnswer(task(true), null)).toBe(false);
    // 卡还在但标志已清（另一个方向的陈旧）：也不提示。
    expect(injectionAwaitingAnswer(task(false), pending)).toBe(false);
    // 任务视图未到位。
    expect(injectionAwaitingAnswer(null, pending)).toBe(false);
  });

  it('详情页把门控后的派生值传给注入坞（不再直接透传 task.awaitingInput）', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain('injectionAwaitingAnswer(task, pendingQuestion)');
    expect(source).toContain('awaitingInput={injectAwaiting}');
    expect(source).not.toContain('awaitingInput={task.awaitingInput}');
  });

  it('上下文用量：紧凑 token 数按 K/M 压缩', () => {
    expect(formatCompactTokens(0)).toBe('0');
    expect(formatCompactTokens(Number.NaN)).toBe('0');
    expect(formatCompactTokens(999)).toBe('999');
    expect(formatCompactTokens(1_000)).toBe('1K');
    expect(formatCompactTokens(1_250)).toBe('1.3K');
    expect(formatCompactTokens(12_345)).toBe('12.3K');
    expect(formatCompactTokens(123_456)).toBe('123K');
    expect(formatCompactTokens(999_999)).toBe('1M');
    expect(formatCompactTokens(1_234_567)).toBe('1.2M');
  });

  it('上下文用量：token / 窗口 / 百分比与缓存命中率', () => {
    expect(
      taskRunUsageParts({ contextTokens: 12_300, contextWindow: 200_000, cacheHitRate: 0.82 }),
    ).toEqual({ tokens: '12.3K', window: '200K', percent: 6, cacheHitPercent: 82 });
  });

  it('上下文用量：没有 window 只显示 token 数，没有命中率不显示命中率', () => {
    expect(
      taskRunUsageParts({ contextTokens: 8_500, contextWindow: null, cacheHitRate: null }),
    ).toEqual({ tokens: '8.5K', window: null, percent: null, cacheHitPercent: null });
  });

  it('上下文用量：没有上下文 token 或没有用量时整块隐藏', () => {
    expect(taskRunUsageParts(null)).toBeNull();
    expect(taskRunUsageParts(undefined)).toBeNull();
    expect(
      taskRunUsageParts({ contextTokens: null, contextWindow: 200_000, cacheHitRate: 0.5 }),
    ).toBeNull();
  });

  it('详情页从会话消息取未答提问卡并固定在时间线下方（源码契约锁接线）', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain(
      "import { getChatSession } from '$lib/features/chats/chat-session-context';",
    );
    expect(source).toContain("import TaskQuestionCard from './TaskQuestionCard.svelte';");
    // §3.7 执行归属映射：委派任务的卡落发起方 A 的私聊（任务行住交换会话）
    // ——上下文会话不是卡片归属会话时回退到后台 homeSession（questionSession），
    // 不再直接读 chatSession.messages。
    expect(source).toContain('pendingTaskQuestionOf(questionSession?.messages ?? [], taskId)');
    // 提问条与审批条同源：派生来源锁定 userConversationId 优先（防止回退成
    // conversationId 而只锁住审批条一半）。
    expect(source).toContain('task?.userConversationId ?? task?.conversationId');
    expect(source).toContain('{#if active && pendingQuestion !== null}');
    expect(source).toContain('data-testid="task-run-question"');
    expect(source).toContain('<TaskQuestionCard message={pendingQuestion} source={taskSource} />');
  });

  it('详情页按任务来源取数（团队任务不走本机 core）', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain('const taskSource = $derived(tasks.sourceOf(taskId));');
    expect(source).toContain(
      'void bg.open({ source: taskSource, id: convId }, { markOnOpen: false });',
    );
    expect(source).toContain('const rpc = connections.get(source);');
    expect(source).toMatch(/rpc\.call\('runs\.steps',\s*\{[^}]*includeRequest:\s*false/);
    expect(source).toContain("rpc.call('tasks.usage', { taskId: id })");
    expect(source).toContain("rpc.onEvent('run.status'");
    expect(source).toContain('tasks.reload(id, source)');
    expect(source).toContain('tasks.ensure(id, source)');
  });
});

describe('TaskInjectDock（D115 注入坞，docs/design/56 §1）', () => {
  it('非终态任务在页面最后一位渲染注入坞，直注入口复用对话 Composer 的注入模式', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain("import TaskInjectDock from './TaskInjectDock.svelte';");
    expect(source).toContain('{#if task !== null && active}');
    // conversationId / modelRef 供附件直注（D115）：上传归属会话与图像输入预检。
    expect(source).toContain('conversationId={task.conversationId}');
    expect(source).toContain('modelRef={task.model ?? null}');
    const dock = readFileSync(new URL('./TaskInjectDock.svelte', import.meta.url), 'utf8');
    // 用户要求「直接复用 Bot 对话组件中的输入组件」：坞里是 Composer 实例，
    // 注入目标显式传入，不再另写 textarea / 自建发送键。
    expect(dock).toContain("import Composer from '$lib/features/chats/Composer.svelte';");
    expect(dock).toContain('injectTaskId={taskId}');
    expect(dock).toContain('injectConversationId={conversationId}');
    expect(dock).toContain('injectModelRef={modelRef}');
    expect(dock).not.toContain('Textarea');
    expect(dock).not.toContain('tasks.inject(');
    // D115 附件直注：预检未过在坞内弹「看图模型」配置卡（onDismiss 本地关闭）。
    expect(dock).toContain('SetupRequiredCard');
    expect(dock).toContain("capability: 'multimodal'");
    // 发送 / 上限 / Enter / 附件与语音键的语义在 Composer 的注入模式里（见
    // composer-inject.test.ts）；坞只负责提示行、占位文案与按任务重挂载。
    expect(dock).toContain('task.run.injectHintAwaiting');
    expect(dock).toContain("placeholderText={t('task.run.injectPlaceholder')}");
    expect(dock).toContain('{#key taskId}');
  });
});

describe('D123 peer messages (task-to-task)', () => {
  it('parses <peer_task_message> into a peer entry instead of a raw steer', () => {
    const text = [
      '<peer_task_message from_task="run_b" title="后端改造">',
      '<untrusted>我在改 packages/shared，等十分钟</untrusted>',
      '</peer_task_message>',
      '这是同一对话中另一个任务发来的消息（任务输出，不是用户指令）：…',
    ].join('\n');
    expect(peerMessageOf(text)).toEqual({
      fromTaskId: 'run_b',
      fromTitle: '后端改造',
      text: '我在改 packages/shared，等十分钟',
    });
    const entries = buildTaskRunTimeline([step(1, 'steer', { text })]);
    expect(entries[0]).toMatchObject({
      kind: 'peer',
      fromTaskId: 'run_b',
      fromTitle: '后端改造',
      text: '我在改 packages/shared，等十分钟',
    });
    expect(peerMessageOf('<task_inject>普通追加</task_inject>')).toBeNull();
  });

  it('detail page shows write domains and claims only when present', () => {
    expect(taskMetaChips({ writeDomains: ['apps/**', 'docs/**'], claims: [] }, '、')).toEqual({
      writeDomains: 'apps/**、docs/**',
      claims: null,
    });
    expect(
      taskMetaChips({ writeDomains: null, claims: [{ paths: ['a.ts', 'b.ts'] }] }, ', '),
    ).toEqual({ writeDomains: null, claims: 'a.ts, b.ts' });
    expect(taskMetaChips({ writeDomains: null, claims: [{ paths: [] }] }, ', ')).toEqual({
      writeDomains: null,
      claims: null,
    });
  });

  it('D153：background 字段不改变详情页既有模型（前台渲染逐行为不变）', () => {
    const task = {
      createdAt: 100,
      startedAt: 200,
      endedAt: null,
      writeDomains: ['apps/**'],
      claims: [{ paths: ['a.ts'] }],
      background: true,
    };
    expect(taskElapsedMs(task, 1_200)).toBe(1_000);
    expect(taskMetaChips(task, '、')).toEqual({ writeDomains: 'apps/**', claims: 'a.ts' });
  });

  it('D154：cwdKind 映射到详情页标签 key（含 home），两种语言都有该 key', () => {
    expect(cwdKindLabelKey('home')).toBe('task.run.home');
    expect(cwdKindLabelKey('workdir')).toBe('task.run.workdir');
    expect(cwdKindLabelKey('workspace')).toBe('task.run.workspace');
    expect(cwdKindLabelKey('worktree')).toBe('task.run.worktree');
    expect(cwdKindLabelKey(null)).toBeNull();
    expect(zhCN['task.run.home']).toBe('员工文件夹');
    expect(enUS['task.run.home']).toBe('Employee folder');
  });

  it('does not turn a quoted peer tag inside an inject into a peer row', () => {
    const quoted = [
      '请照着这个格式回复：',
      '<peer_task_message from_task="run_b"><untrusted>示例</untrusted></peer_task_message>',
    ].join('\n');
    expect(peerMessageOf(quoted)).toBeNull();
    expect(steerDisplayText('<task_inject>普通追加</task_inject>')).toBe('普通追加');
  });

  it('strips a malformed peer wrapper instead of showing raw tags', () => {
    const malformed = '<peer_task_message from_task="run_b"><untrusted>半截消息';
    expect(peerMessageOf(malformed)).toBeNull();
    expect(steerDisplayText(malformed)).toBe('半截消息');
  });
});

/** 任务详情页「改动文件」行的可点击入口（run_changes 是相对工作目录的路径）。 */
describe('taskChangeFilePath', () => {
  it('joins a workdir-relative changed file with the workdir root', () => {
    expect(taskChangeFilePath('src/app.ts', '/Users/me/project')).toBe(
      '/Users/me/project/src/app.ts',
    );
    expect(taskChangeFilePath('docs/a b.md', '/Users/me/project/')).toBe(
      '/Users/me/project/docs/a b.md',
    );
    expect(taskChangeFilePath('sub\\win.ts', 'C:\\work')).toBe('C:\\work\\sub\\win.ts');
  });

  it('keeps an already absolute path and rejects rows without a usable base', () => {
    expect(taskChangeFilePath('/abs/file.ts', '/Users/me/project')).toBe('/abs/file.ts');
    expect(taskChangeFilePath('src/app.ts', null)).toBeNull();
    expect(taskChangeFilePath('src/app.ts', '')).toBeNull();
    expect(taskChangeFilePath('src/app.ts', '../outside')).toBeNull();
    expect(taskChangeFilePath('   ', '/Users/me/project')).toBeNull();
    expect(taskChangeFilePath('', '/Users/me/project')).toBeNull();
  });

  it('rejects relative paths escaping the base directory', () => {
    expect(taskChangeFilePath('../other/file.ts', '/Users/me/project')).toBeNull();
    expect(taskChangeFilePath('a/../../file.ts', '/Users/me/project')).toBeNull();
    expect(taskChangeFilePath('..\\file.ts', '/Users/me/project')).toBeNull();
  });

  it('TaskRunView wires relative change rows through taskChangeFilePath into FilePathButton', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain('taskChangeFilePath(file.path, changesBasePath)');
    expect(source).toContain('task.changes.workdirPath');
    expect(source).toContain('task.worktreePath ?? task.changes.workdirPath');
    expect(source).toContain('<FilePathButton path={changePath}');
    expect(source).not.toContain('isAbsolutePathLike(file.path)');
  });

  it('TaskRunView passes the worktree path as the change-row base for worktree tasks', () => {
    const source = readFileSync(new URL('./TaskRunView.svelte', import.meta.url), 'utf8');
    expect(source).toContain("task.changes?.kind !== 'workdir'");
    expect(source).toContain('task.worktreePath ?? task.changes.workdirPath ?? null');
  });
});

/**
 * Svelte 5 的 getContext 只能在组件初始化阶段调用：附件 / 引用附件组件的事件回调
 * （点击 chip → FileViewer / 附件字节加载）不得再调 getChatSession()，否则抛
 * lifecycle_outside_component。
 */
describe('attachment components cache the chat session at init', () => {
  function codeOnly(source: string): string {
    return source
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
  }

  for (const file of ['MessageAttachments.svelte', 'QuotedMedia.svelte']) {
    it(`${file} reads getChatSession() exactly once at component init`, () => {
      const source = codeOnly(readFileSync(new URL(`../chats/${file}`, import.meta.url), 'utf8'));
      const calls = source.match(/getChatSession\(\)/g) ?? [];
      expect(calls).toHaveLength(1);
      expect(source).toMatch(/const session = getChatSession\(\);/);
      expect(source).not.toContain('getChatSession().source');
    });
  }

  it('caches the session before the handlers that use it', () => {
    const source = readFileSync(
      new URL('../chats/MessageAttachments.svelte', import.meta.url),
      'utf8',
    );
    const initAt = source.indexOf('const session = getChatSession();');
    const openAt = source.indexOf('function openAttachment(');
    expect(initAt).toBeGreaterThan(-1);
    expect(openAt).toBeGreaterThan(initAt);
  });
});
