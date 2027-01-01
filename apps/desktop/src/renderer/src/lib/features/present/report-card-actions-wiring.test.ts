import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

/**
 * report 报告卡操作接线契约：
 * - MessageBubble 的 present 分支只在 report 卡行渲染 ReportCardActions，给该行挂
 *   group、role="group" + aria-label 与右键菜单（oncontextmenu），桌面 hover 工具栏与
 *   compact 入口都可用；
 * - ReportCardActions 复用与 ChatMessageRow 同一组操作标识与 hover 类，四个功能
 *   （引用 / 复制 / 全屏查看 / 固定）经 report-card-actions 落到
 *   startReply / clipboard / reportViewer / stickies，并在窄屏 / 原生壳保留「更多」按钮
 *   与右键菜单；
 * - 引用预览与发送数据在 chat-session / ChatMessageRow / Composer 口径一致。
 */
describe('report card actions wiring', () => {
  it('MessageBubble 只给 report 卡行挂 ReportCardActions、group 语义与右键菜单', () => {
    const bubble = read('../chats/MessageBubble.svelte');
    expect(bubble).toContain(
      "import ReportCardActions from '$lib/features/present/ReportCardActions.svelte'",
    );
    expect(bubble).toContain(
      "import { isReportCardMessage, reportCardOfMessage } from '$lib/features/present/report-card'",
    );
    expect(bubble).toContain('const isReportCard = $derived(isReportCardMessage(message))');
    const branchStart = bubble.indexOf('{:else if presentCard !== null}');
    const branchEnd = bubble.indexOf('{:else if watchCard !== null}', branchStart);
    const branch = bubble.slice(branchStart, branchEnd);
    expect(branch).toContain('<PresentCard');
    expect(branch).toContain('{#if isReportCard}');
    expect(branch).toContain(
      '<ReportCardActions {message} alignEnd={exchangeCardRight} bind:menuPos={reportMenuPos} />',
    );
    expect(branch).toContain('group w-full rounded-md');
    expect(branch).toContain("role={isReportCard ? 'group' : undefined}");
    expect(branch).toContain('aria-label={reportCardAriaLabel}');
    expect(branch).toContain('oncontextmenu={isReportCard ? openReportMenu : undefined}');
    // 行内右键菜单：按视口收敛位置（与消息行 openMenuAt 同口径）。
    expect(bubble).toContain('clampReportCardMenuPosition(');
    expect(bubble).toContain('reportMenuPos = clampReportCardMenuPosition(');
    // 两条报告卡并列时各自渲染独立的一行（group 与菜单状态在行内）。
    expect(branch.match(/data-testid="card-message"/g)).toHaveLength(1);
  });

  it('ReportCardActions 与消息行使用同一工具栏 / 右键菜单标识与 hover 触发类', () => {
    const actions = read('./ReportCardActions.svelte');
    const row = read('../chats/ChatMessageRow.svelte');
    for (const testId of [
      'message-actions',
      'message-copy',
      'message-more',
      'message-more-menu',
      'more-message-quote',
      'more-message-fullscreen',
      'more-message-pin',
      'message-context-backdrop',
      'message-context-menu',
    ]) {
      expect(actions).toContain(`data-testid="${testId}"`);
      expect(row).toContain(`data-testid="${testId}"`);
    }
    // 右键菜单项通过 menuRow snippet 传 testid（data-testid={testid}）。
    for (const testId of [
      'context-message-quote',
      'context-message-copy',
      'context-message-fullscreen',
      'context-message-pin',
    ]) {
      expect(actions).toContain(`'${testId}'`);
      expect(row).toContain(`'${testId}'`);
    }
    for (const cls of [
      'invisible',
      'group-focus-within:visible',
      'group-hover:visible',
      'group-has-[[data-state=open]]:visible',
    ]) {
      expect(actions).toContain(cls);
      expect(row).toContain(cls);
    }
    // 窄屏 / 原生壳：不渲染 hover 工具栏，但保留可点击的「更多」按钮与右键菜单。
    expect(actions).toContain('NATIVE_SHELL');
    expect(actions).toContain('actions.visible && hasAnyAction && !compact');
    expect(actions).toContain('actions.visible && hasAnyAction && compact');
    expect(actions).toContain('onclick={openMenuFromControl}');
    expect(actions).toContain('aria-haspopup="menu"');
    expect(actions).toContain('data-testid="message-context-menu"');
  });

  it('四个动作经 report-card-actions 落到真实调用', () => {
    const actions = read('./ReportCardActions.svelte');
    expect(actions).toContain("runAction('quote')");
    expect(actions).toContain("runAction('copy')");
    expect(actions).toContain("runAction('fullscreen')");
    expect(actions).toContain("runAction('pin')");
    expect(actions).toContain('runReportCardAction(action, actionContext())');
    expect(actions).toContain('startReply: (target) => session.startReply(target)');
    expect(actions).toContain('writeClipboard: (text) => navigator.clipboard.writeText(text)');
    expect(actions).toContain("toast.success(t('messages.copied'))");
    expect(actions).toContain("toast.error(t('messages.copyFailed'))");
    expect(actions).toContain(
      'showReport: (document: OpenReportDocument) => reportViewer.show(document)',
    );
    expect(actions).toContain(
      "pin: (text, conversationId) => stickies.pin(text, conversationId, 'conversation')",
    );
    expect(actions).toContain('buildReportCardModel');
    // 不提供不适用的动作（report 卡是 system 卡片）。
    expect(actions).not.toContain('setHidden');
    expect(actions).not.toContain('recallMessage');
    expect(actions).not.toContain('MessageReactionBar');
  });

  it('引用数据链路：startReply / 引用块 / Composer 预览同一口径', () => {
    const session = read('../../stores/chat-session.svelte.ts');
    const startReplyStart = session.indexOf('startReply(message: Message)');
    const startReply = session.slice(startReplyStart, session.indexOf('\n  /**', startReplyStart));
    expect(startReply).toContain('quoteSourceOfMessage(message');
    expect(startReply).toContain('senderBotId: quote.senderBotId');
    expect(startReply).toContain('text: quote.text');

    const row = read('../chats/ChatMessageRow.svelte');
    expect(row).toContain('import {\n    quotePreviewText,');
    expect(row).toContain('quoteSenderLabel,');
    expect(row).toContain('quoteSourceOfMessage,');
    expect(row).toContain('quotedSnapshotLine,');
    expect(row).toContain("} from './message-quote-text';");
    expect(row).toContain('quoteSourceOfMessage(quoted');
    expect(row).toContain('quotePreviewText(quotedSource.text)');
    expect(row).toContain('quoteSenderLabel({');
    expect(row).not.toContain('quotedSource?.text.slice(0, 60)');

    const composer = read('../chats/Composer.svelte');
    expect(composer).toContain(
      "import { isReportCardMessage } from '$lib/features/present/report-card'",
    );
    expect(composer).toContain('isReportCardMessage(target)');
    expect(composer).toContain('quoteSenderLabel({');
    expect(composer).toContain('quotePreviewText(replyTo.text)');
    expect(composer).toContain("t('present.report.subtitle')");
    // 不再按 senderType === 'system' 硬编码「报告」（非 report 展示卡不误报）。
    expect(composer).not.toContain("replyTo.senderType === 'system'");
  });
});
