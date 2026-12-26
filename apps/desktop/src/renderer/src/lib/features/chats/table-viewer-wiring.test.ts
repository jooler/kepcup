import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 表格全屏查看（对话消息里的 Markdown 表格）的接线守卫：
 * - 对话 pane 内的 Markdown（消息气泡 / 提问卡 / 委派结果 / 消息全屏 / 任务详情）
 *   传 tableFullscreen="pane"，表格改走自定义 MarkdownTable，全屏交给会话内
 *   TableViewer 浮层，不再用依赖包的整窗 fixed 全屏（会盖住左栏 / 右栏）；
 * - TableViewer 挂在 ChatsArea（对话 pane）/ CardChat（对话列）内，不是 fixed/Portal；
 * - 右栏 Wiki / 文件预览等不在对话 pane 内的 Markdown 保持默认（streamdown 整窗全屏）。
 */
function source(relative: string): string {
  return readFileSync(new URL(relative, import.meta.url), 'utf8');
}

describe('Markdown 表格块接线', () => {
  it('Markdown 在 tableFullscreen="pane" 时传入自定义 table 片段并绑定 streamdown 运行时', () => {
    const markdown = source('./Markdown.svelte');
    expect(markdown).toContain("import MarkdownTable from './MarkdownTable.svelte'");
    expect(markdown).toContain("import { getChatSession } from './chat-session-context'");
    expect(markdown).toContain("import { getMessageViewerHost } from './message-viewer-scope'");
    expect(markdown).toContain('{#snippet paneTable({ token, children }: TableSnippetProps)}');
    expect(markdown).toContain('<MarkdownTable');
    expect(markdown).toContain("table={tableFullscreen === 'pane' ? paneTable : undefined}");
    expect(markdown).toContain('bind:streamdown={runtime}');
    // 默认仍是 'app'（右栏 Wiki / 文件预览保持原整窗全屏）。
    expect(markdown).toContain("tableFullscreen = 'app'");
  });

  it('MarkdownTable 保留复制菜单 + 全屏按钮，全屏改开 tableViewer（token.raw），不渲染 fixed 浮层', () => {
    const table = source('./MarkdownTable.svelte');
    expect(table).toContain('data-streamdown="table-wrapper"');
    expect(table).toContain('data-streamdown="table-toolbar"');
    expect(table).toContain('data-testid="table-copy"');
    expect(table).toContain('data-testid="table-copy-menu"');
    expect(table).toContain('data-testid="table-fullscreen"');
    expect(table).toContain(
      'tableViewer.show({ conversationId, session, host, markdown, userMessage })',
    );
    expect(table).toContain('token.raw');
    expect(table).toContain('readTableData');
    expect(table).toContain('escapeCsvCell');
    expect(table).toContain('escapeTsvCell');
    // 不静态引用 streamdown-svelte 的值导出：那会把整套 markdown 管线拉进主包，
    // 打破 markdown-lazy 的按需加载（只有首次渲染消息才动态 import）。
    expect(table).not.toMatch(/^\s*import \{[^}]*\} from 'streamdown-svelte'/m);
    expect(table).toContain('{@render children?.()}');
    // 不再在消息 DOM 里渲染自己的整窗全屏浮层（整窗覆盖的根源）。
    expect(table).not.toContain('data-streamdown="table-fullscreen"');
    expect(table).not.toContain('fixed inset-0');
    expect(table).not.toContain('lockBodyScroll');
  });

  it('对话 pane 内的 Markdown 都声明 tableFullscreen="pane"，右栏 Wiki / 文件预览保持默认', () => {
    for (const path of [
      './MessageBody.svelte',
      './QuestionMarkdown.svelte',
      '../delegations/DelegationCard.svelte',
      './MessageViewer.svelte',
      '../tasks/TaskRunView.svelte',
    ]) {
      expect(source(path), path).toContain('tableFullscreen="pane"');
    }
    for (const path of ['../wiki/WikiBrowser.svelte', '../files/FileViewer.svelte']) {
      expect(source(path), path).not.toContain('tableFullscreen');
    }
  });
});

describe('TableViewer mounting', () => {
  it('ChatsArea 在对话 pane 内以 z-[35] 覆盖层挂载 TableViewer（App 根不挂）', () => {
    const app = source('../../../App.svelte');
    expect(app).not.toContain('TableViewer');

    const area = source('./ChatsArea.svelte');
    expect(area).toContain("import TableViewer from './TableViewer.svelte'");
    expect(area).toContain("import { tableViewer } from './table-viewer.svelte'");
    expect(area).toContain('tableViewerOpen');
    expect(area).toContain("tableViewer.current?.host === 'chats'");
    expect(area).toContain('<TableViewer />');
    expect(area).toContain('z-[35]');
    expect(area).toContain("if (tableViewer.current?.host === 'chats') tableViewer.close();");
    // 下层各覆盖层在表格浮层打开时一并 inert / aria-hidden。
    expect(area).toMatch(/inert=\{gitDiffTarget !== null \|\| tableViewerOpen\}/);
    expect(area).toContain('inert={tableViewerOpen}');
  });

  it('CardChat 在自己的对话列挂载 TableViewer', () => {
    const card = source('../board/CardChat.svelte');
    expect(card).toContain("import TableViewer from '$lib/features/chats/TableViewer.svelte'");
    expect(card).toContain("tableViewer.current?.host === 'card'");
    expect(card).toContain('<TableViewer />');
    expect(card).toContain('inert={tableViewerOpen}');
    expect(card).toContain("if (tableViewer.current?.host === 'card') tableViewer.close();");
  });

  it('TableViewer 是 pane 内覆盖层（非 fixed/Portal），带会话守卫、ESC 与焦点管理', () => {
    const viewer = source('./TableViewer.svelte');
    expect(viewer).not.toContain('getChatSession');
    expect(viewer).not.toContain('Portal');
    expect(viewer).not.toContain('fixed inset-0');
    expect(viewer).not.toContain('data-window-overlay');
    expect(viewer).not.toContain('{@html');
    expect(viewer).toContain('tableViewerRequestStale');
    expect(viewer).toContain('data-testid="table-viewer"');
    expect(viewer).toContain('data-testid="table-viewer-close"');
    expect(viewer).toContain('data-testid="table-viewer-content"');
    expect(viewer).toContain('registerEscapeLayer');
    expect(viewer).toContain('app-drag');
    expect(viewer).toContain('h-full min-h-0 min-w-0 flex-1 flex-col');
    // 浮层里的表格关掉全屏按钮，避免再套一层整窗全屏。
    expect(viewer).toContain('fullscreen: false');
    expect(viewer).toContain('lazyMarkdown.start()');
  });

  it('移动端返回层栈把表格全屏当作会话内二级页（最上层）', () => {
    const stack = source('../web-shell/layer-stack.ts');
    expect(stack).toContain("'tableViewer'");
    expect(stack).toContain('tableViewerOpen');
    expect(stack).toContain('tableViewer: \'[data-testid="table-viewer"]\'');

    const back = source('../web-shell/back-navigation.svelte.ts');
    expect(back).toContain('tableViewerOpen: tableViewer.open');
    expect(back).toContain("case 'tableViewer':");
  });
});
