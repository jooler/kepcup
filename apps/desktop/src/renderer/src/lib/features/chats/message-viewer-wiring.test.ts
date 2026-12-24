import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * Wiring guards for the full-screen message viewer: both message menu entries
 * open the viewer with the row's owning session, the overlay is mounted inside
 * the conversation pane (ChatsArea) / card chat column rather than at the app
 * root so the right panel stays visible, and it reuses the Markdown pipeline.
 */
describe('MessageViewer wiring', () => {
  it('ChatMessageRow exposes 全屏查看 in both the More menu and the context menu', () => {
    const source = readFileSync(new URL('./ChatMessageRow.svelte', import.meta.url), 'utf8');
    expect(source).toContain('canViewMessageFullscreen');
    expect(source).toContain('messageViewer.show(');
    expect(source).toContain('data-testid="more-message-fullscreen"');
    expect(source).toContain("'context-message-fullscreen'");
    expect(source).toContain("t('messages.viewFullscreen')");
    // 打开时带上消息行所属会话与宿主 scope，而不是 App 根读不到的 chat.main。
    expect(source).toContain('session,');
    expect(source).toContain('host: messageViewerHost,');
  });

  it('ChatsArea mounts MessageViewer as an in-pane secondary overlay like task detail', () => {
    const app = readFileSync(new URL('../../../App.svelte', import.meta.url), 'utf8');
    expect(app).not.toContain('MessageViewer');

    const area = readFileSync(new URL('./ChatsArea.svelte', import.meta.url), 'utf8');
    expect(area).toContain("import MessageViewer from './MessageViewer.svelte'");
    expect(area).toContain("setMessageViewerHost('chats')");
    expect(area).toContain('<MessageViewer />');
    expect(area).toContain('messageViewerOpen');
    expect(area).toContain('isolate');
    expect(area).toContain('inert={anyOverlayOpen}');

    const card = readFileSync(new URL('../board/CardChat.svelte', import.meta.url), 'utf8');
    expect(card).toContain("setMessageViewerHost('card')");
    expect(card).toContain('<MessageViewer />');
  });

  it('MessageViewer is an in-pane overlay (not fixed/Portal) and guards its owning session', () => {
    const viewer = readFileSync(new URL('./MessageViewer.svelte', import.meta.url), 'utf8');
    expect(viewer).not.toContain('getChatSession');
    expect(viewer).not.toContain('Portal');
    expect(viewer).not.toContain('fixed inset-y-0');
    expect(viewer).toContain('messageViewerRequestStale');
    expect(viewer).toContain('data-testid="message-viewer"');
    expect(viewer).toContain('data-testid="message-viewer-close"');
    expect(viewer).toContain('registerEscapeLayer');
    expect(viewer).toContain('<Markdown');
    expect(viewer).toContain('app-drag');
    expect(viewer).toContain('h-full min-h-0 min-w-0 flex-1 flex-col');
  });

  it('the mobile back layer stack treats the message viewer as an in-session secondary page', () => {
    const stack = readFileSync(new URL('../web-shell/layer-stack.ts', import.meta.url), 'utf8');
    expect(stack).toContain("'messageViewer'");
    expect(stack).toContain('messageViewerOpen');
    expect(stack).toContain('messageViewer: \'[data-testid="message-viewer"]\'');

    const back = readFileSync(
      new URL('../web-shell/back-navigation.svelte.ts', import.meta.url),
      'utf8',
    );
    expect(back).toContain('messageViewerOpen: messageViewer.open');
    expect(back).toContain("case 'messageViewer':");
  });
});
