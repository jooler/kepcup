import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 报告封面卡与报告阅读浮层的接线守卫：
 * - 对话里的 report 卡只保留图标 / 标题 / 摘要（封面），不再内联「展开全文」；
 * - 点击整卡把报告交给会话内浮层（带所属会话、消息 id 与宿主 scope）；
 * - 浮层挂在 ChatsArea（对话 pane）/ CardChat（对话列）内，不是 fixed/Portal；
 * - 正文按纯文本解析渲染，不使用 {@html}。
 */
describe('report cover card wiring', () => {
  it('PresentCard 的 report 分支只渲染封面并打开 reportViewer', () => {
    const source = readFileSync(new URL('./PresentCard.svelte', import.meta.url), 'utf8');
    expect(source).toContain('data-testid="present-report-cover"');
    expect(source).toContain('reportViewer.show({');
    expect(source).toContain("reportViewer } from './report-viewer.svelte'");
    expect(source).toContain('session,');
    expect(source).toContain('host: viewerHost,');
    expect(source).toContain('messageId,');
    expect(source).toContain('messageSeq,');
    expect(source).toContain('conversationId: resolvedConversationId,');
    expect(source).toContain("t('present.report.viewFull')");
    expect(source).toContain("t('present.report.open'");
    expect(source).toContain('line-clamp-4');
    expect(source).toContain('data-testid="present-title"');
    // 封面卡不再显示「报告」眉标，标题与图标同行（图标右侧），仍为一级标题。
    expect(source).not.toContain('present.report.subtitle');
    expect(source).toMatch(/<span[^>]*>[\s\S]*?<ChartColumn[\s\S]*?<\/span>\s*<h1/);
    // 旧的展开全文入口与内联分节渲染全部移除。
    expect(source).not.toContain('present-report-toggle');
    expect(source).not.toContain('present-report-sections');
    expect(source).not.toContain("t('present.expand')");
    expect(source).not.toContain("t('present.collapse')");
    expect(source).not.toContain('reportExpanded');
    expect(source).not.toContain('{@html');
  });

  it('MessageBubble 把消息 id 与会话 id 传给 PresentCard', () => {
    const bubble = readFileSync(new URL('../chats/MessageBubble.svelte', import.meta.url), 'utf8');
    expect(bubble).toContain('<PresentCard');
    expect(bubble).toContain('messageId={message.id}');
    expect(bubble).toContain('messageSeq={message.seq}');
    expect(bubble).toContain('conversationId={message.conversationId}');
  });

  it('消息全屏查看与报告浮层互斥打开', () => {
    const row = readFileSync(new URL('../chats/ChatMessageRow.svelte', import.meta.url), 'utf8');
    expect(row).toContain(
      "import { reportViewer } from '$lib/features/present/report-viewer.svelte'",
    );
    const fn = row.slice(
      row.indexOf('function openFullscreen'),
      row.indexOf('function pinMessage'),
    );
    expect(fn).toContain('reportViewer.close();');
    expect(fn).toContain('messageViewer.show(');

    const store = readFileSync(new URL('./report-viewer.svelte.ts', import.meta.url), 'utf8');
    expect(store).toContain('messageViewer.close();');
  });
});

describe('ReportViewer mounting', () => {
  it('ChatsArea 在对话 pane 内以 z-[15] 覆盖层挂载 ReportViewer（App 根不挂）', () => {
    const app = readFileSync(new URL('../../../App.svelte', import.meta.url), 'utf8');
    expect(app).not.toContain('ReportViewer');

    const area = readFileSync(new URL('../chats/ChatsArea.svelte', import.meta.url), 'utf8');
    expect(area).toContain("import ReportViewer from '$lib/features/present/ReportViewer.svelte'");
    expect(area).toContain('reportViewerOpen');
    expect(area).toContain("reportViewer.current?.host === 'chats'");
    expect(area).toContain('<ReportViewer />');
    expect(area).toContain('z-[15]');
    expect(area).toContain('inert={anyOverlayOpen}');
    // 会话内浮层按会话缓存：离开主区时 park、回到主区时 restore，不再直接 close 丢掉。
    expect(area).toContain('parkChatPaneViewState');
    expect(area).toContain('restoreChatPaneViewState');
    expect(area).not.toContain("if (reportViewer.current?.host === 'chats') reportViewer.close();");
  });

  it('CardChat 在自己的对话列挂载 ReportViewer', () => {
    const card = readFileSync(new URL('../board/CardChat.svelte', import.meta.url), 'utf8');
    expect(card).toContain("import ReportViewer from '$lib/features/present/ReportViewer.svelte'");
    expect(card).toContain("reportViewer.current?.host === 'card'");
    expect(card).toContain('<ReportViewer />');
    expect(card).toContain('inert={overlayOpen}');
  });

  it('ReportViewer 是 pane 内覆盖层（非 fixed/Portal），带会话守卫、ESC 与焦点管理', () => {
    const viewer = readFileSync(new URL('./ReportViewer.svelte', import.meta.url), 'utf8');
    expect(viewer).not.toContain('getChatSession');
    expect(viewer).not.toContain('Portal');
    expect(viewer).not.toContain('fixed inset-y-0');
    expect(viewer).not.toContain('{@html');
    expect(viewer).toContain('reportViewerRequestStale');
    expect(viewer).toContain('data-testid="report-viewer"');
    expect(viewer).toContain('data-testid="report-viewer-close"');
    expect(viewer).toContain('data-testid="report-viewer-content"');
    expect(viewer).toContain('data-testid="report-document"');
    expect(viewer).toContain('registerEscapeLayer');
    expect(viewer).toContain('app-drag');
    expect(viewer).toContain('h-full min-h-0 min-w-0 flex-1 flex-col');
    expect(viewer).toContain('parseReportBody');
    expect(viewer).toContain('<h1');
    expect(viewer).toContain('max-w-3xl');
    // 内容页头部与封面卡同口径：不再显示「报告」眉标，标题与图标同行（图标右侧），仍为一级标题。
    const docStart = viewer.indexOf('data-testid="report-document"');
    const docHeader = viewer.slice(docStart, viewer.indexOf('</header>', docStart));
    expect(docHeader).not.toContain('present.report.subtitle');
    expect(docHeader).toMatch(/<span[^>]*>[\s\S]*?<ChartColumn[\s\S]*?<\/span>\s*<h1/);
  });

  it('移动端返回层栈把报告浮层当作会话内二级页', () => {
    const stack = readFileSync(new URL('../web-shell/layer-stack.ts', import.meta.url), 'utf8');
    expect(stack).toContain("'reportViewer'");
    expect(stack).toContain('reportViewerOpen');
    expect(stack).toContain('reportViewer: \'[data-testid="report-viewer"]\'');

    const back = readFileSync(
      new URL('../web-shell/back-navigation.svelte.ts', import.meta.url),
      'utf8',
    );
    expect(back).toContain('reportViewerOpen: reportViewer.open');
    expect(back).toContain("case 'reportViewer':");
  });
});
