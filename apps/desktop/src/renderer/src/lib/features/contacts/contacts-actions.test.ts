import { describe, expect, it, vi } from 'vitest';
import {
  openBotContactEditor,
  openProjectContactEditor,
  type ContactNavDeps,
} from './contacts-actions';

function makeDeps(): { deps: ContactNavDeps; calls: string[] } {
  const calls: string[] = [];
  const deps: ContactNavDeps = {
    closeSettings: vi.fn(() => calls.push('closeSettings')),
    openBotDirect: vi.fn(async (botId: string) => {
      calls.push(`openBotDirect:${botId}`);
    }),
    currentConversationId: vi.fn(() => 'conv-bot-1'),
    openBotPanel: vi.fn((tab: string, _anchor: string | undefined, target: string | null) => {
      calls.push(`openBotPanel:${tab}:${target ?? 'null'}`);
    }),
    selectConversation: vi.fn(async (id: string) => {
      calls.push(`select:${id}`);
    }),
    restoreConversation: vi.fn(async (id: string) => {
      calls.push(`restore:${id}`);
    }),
    openProjectSettings: vi.fn(() => calls.push('openProjectSettings')),
  };
  return { deps, calls };
}

describe('contacts-actions：点击条目进入对应编辑界面', () => {
  it('Bot 条目 → 打开直聊后展开右栏详情（配置页签），不复制 RightPanel 实现', async () => {
    const { deps, calls } = makeDeps();
    await openBotContactEditor(deps, 'bot-1');
    expect(calls).toEqual([
      'closeSettings',
      'openBotDirect:bot-1',
      'openBotPanel:detail:conv-bot-1',
    ]);
    expect(deps.openBotPanel).toHaveBeenCalledWith('detail', undefined, 'conv-bot-1');
  });

  it('项目组条目 → 选中会话后打开项目组设置页（未归档不恢复）', async () => {
    const { deps, calls } = makeDeps();
    await openProjectContactEditor(deps, { id: 'proj-1', archived: false });
    expect(calls).toEqual(['closeSettings', 'select:proj-1', 'openProjectSettings']);
    expect(deps.restoreConversation).not.toHaveBeenCalled();
  });

  it('已归档的项目组：先恢复再进入项目组设置页', async () => {
    const { deps, calls } = makeDeps();
    await openProjectContactEditor(deps, { id: 'proj-2', archived: true });
    expect(calls).toEqual([
      'closeSettings',
      'restore:proj-2',
      'select:proj-2',
      'openProjectSettings',
    ]);
  });
});
