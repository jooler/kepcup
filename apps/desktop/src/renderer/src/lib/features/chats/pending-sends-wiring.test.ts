import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 乐观发送的渲染层接线守卫（组件无法在无 DOM 单测环境挂载，这里锁定关键接线点
 * 与 data-testid 不被误删；行为测试见 pending-sends.svelte.test.ts /
 * chat-session.svelte.test.ts）。
 */

const read = (file: string): string => readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');

describe('乐观发送渲染层接线', () => {
  it('Composer：发送即乐观入队（拿附件 / 清输入框 / 后台投递），撤回走覆盖确认弹框', () => {
    const source = read('Composer.svelte');
    expect(source).toContain('composerDrafts.takeUploadsForSend(conversationId)');
    expect(source).toContain('chatSession.enqueueOptimisticSend({');
    expect(source).toContain('draftSend');
    expect(source).toContain('chatSession.pendingWithdrawRequest');
    expect(source).toContain('performWithdrawPending');
    expect(source).toContain('composerDrafts.inspectAttachments(conversationId, attachmentIds');
    expect(source).toContain('sharedDraft.clearAfterDirectSend(conversationId, source)');
    expect(source).toContain('if (pendingWithdrawConfirm !== null) pendingWithdrawConfirm = null;');
    expect(source).toContain('const pending = pendingSends.get(confirm.localId);');
    expect(source).toContain('data-testid="pending-withdraw-confirm-dialog"');
    expect(source).toContain('data-testid="pending-withdraw-cancel"');
    expect(source).toContain('data-testid="pending-withdraw-confirm-submit"');
    // 失败不再把内容自动回填输入框（旧 performComposerSend 失败 restore 路径已移除）。
    expect(source).not.toContain('restoreComposerContent');
  });

  it('消息列表合并待发条目，ChatView 有消息判断纳入待发条目', () => {
    const list = read('MessageList.svelte');
    expect(list).toContain(
      'const messages = $derived([...persistedMessages, ...session.pendingMessages]);',
    );
    const view = read('ChatView.svelte');
    expect(view).toContain('session.pendingMessages.length');
  });

  it('ChatMessageRow：失败态左侧红色感叹号常驻、hover 显示重试 / 撤回，待发消息不挂普通操作', () => {
    const source = read('ChatMessageRow.svelte');
    expect(source).toContain('data-testid="pending-send-actions"');
    expect(source).toContain('data-testid="pending-send-failed-icon"');
    expect(source).toContain('data-testid="pending-send-retry"');
    expect(source).toContain('data-testid="pending-send-withdraw"');
    expect(source).toContain('pendingRetryable');
    expect(source).toContain('session.retryPending(pending.localId)');
    expect(source).toContain('session.requestPendingWithdraw(pending.localId)');
    expect(source).toContain(
      "const canAct = $derived(message.status !== 'recalled' && pending === null);",
    );
    expect(source).toContain('previewUrls={pending?.previewUrls ?? {}}');
  });

  it('composerDrafts.takeUploadsForSend：只对在途上传登记移交标记（已就绪上传的 key 不留存）', () => {
    const source = read('composer-drafts.svelte.ts');
    expect(source).toContain(
      "if (upload.state === 'uploading') this.#handedOffUploads.add(upload.key);",
    );
  });

  it('MessageAttachments：待发附件命中本地预览时不走 attachments.get', () => {
    const source = read('MessageAttachments.svelte');
    expect(source).toContain('previewUrls?: Record<string, string>');
    expect(source).toContain('function previewOf(attachment: Attachment): string | null');
    expect(source).toContain(
      'if (loaded[attachment.id] !== undefined || previewOf(attachment) !== null) return;',
    );
  });
});
