import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enUS } from '../../i18n/locales/en-US';
import { zhCN } from '../../i18n/locales/zh-CN';

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const sidebar = read('./AppSidebar.svelte');
const connectView = read('../connect-im/ConnectImView.svelte');
const accountPanel = read('../settings/ConnectAccountPanel.svelte');
const connectState = read('../connect-im/connect-im.svelte.ts');

describe('左栏 Connect 混排与标记（静态守卫）', () => {
  it('左栏有 Connect 入口、Connect 会话行、类型标记与右键移动到分组', () => {
    expect(sidebar).toContain('data-testid="connect-im-nav"');
    expect(sidebar).toContain('connectRow');
    expect(sidebar).toContain('data-testid={`connect-row-${view.conversationId}`}');
    expect(sidebar).toContain('data-testid="connect-kind-badge"');
    expect(sidebar).toContain('data-connect-kind={view.itemKind}');
    expect(sidebar).toContain('openConnectContextMenu');
    expect(sidebar).toContain('data-testid="connect-context-move-to"');
    expect(sidebar).toContain('sidebarSections.assignConnect');
    expect(sidebar).toContain('sidebarSections.createAndAssignConnect');
    expect(sidebar).toContain('layoutMixedSidebarSections');
    expect(sidebar).toContain('sidebarSections.syncConnect');
    expect(sidebar).toContain('shell.openConnectIm(conversationId)');
    // 不再使用旧的本地会话分组函数（Connect 会话也走混排）
    expect(sidebar).not.toContain('conversationsInGroup');
  });

  it('Connect 状态跨页面常驻：聊天页不再销毁，点击左栏条目一次性选中会话；登录/退出后重建', () => {
    expect(connectView).not.toContain('connectIm.dispose()');
    expect(connectView).toContain('takeConnectImConversation');
    expect(accountPanel).toContain('connectIm.restart()');
    expect(connectState).toContain('async restart(): Promise<void>');
  });

  it('类型标记文案中英文齐全', () => {
    for (const key of [
      'sidebar.connectKindHuman',
      'sidebar.connectKindBot',
      'sidebar.connectKindOfficial',
    ] as const) {
      expect(zhCN, key).toHaveProperty(key);
      expect(enUS, key).toHaveProperty(key);
    }
  });
});
