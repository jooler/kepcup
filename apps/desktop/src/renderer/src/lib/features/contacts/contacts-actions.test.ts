import { describe, expect, it, vi } from 'vitest';
import {
  BOT_DETAIL_ROW_ANCHORS,
  jumpToBotDetailRow,
  sendBotMessage,
  sendProjectMessage,
  type BotNavDeps,
  type ProjectMessageDeps,
} from './contacts-actions';

function makeBotDeps(openResult = true): { deps: BotNavDeps; calls: string[] } {
  const calls: string[] = [];
  const deps: BotNavDeps = {
    closeSettings: vi.fn(() => calls.push('closeSettings')),
    openBotChat: vi.fn(async (botId: string) => {
      calls.push(`openBotChat:${botId}`);
      return openResult;
    }),
    currentConversationId: vi.fn(() => 'conv-bot-1'),
    openBotPanel: vi.fn((tab: string, _anchor: string | undefined, target: string | null) => {
      calls.push(`openBotPanel:${tab}:${target ?? 'null'}`);
    }),
  };
  return { deps, calls };
}

function makeProjectDeps(): { deps: ProjectMessageDeps; calls: string[] } {
  const calls: string[] = [];
  const deps: ProjectMessageDeps = {
    closeSettings: vi.fn(() => calls.push('closeSettings')),
    restoreConversation: vi.fn(async (id: string) => {
      calls.push(`restore:${id}`);
    }),
    selectProject: vi.fn(async (id: string) => {
      calls.push(`select:${id}`);
    }),
  };
  return { deps, calls };
}

describe('contacts-actions：详情页「发送消息」与原点击条目的进会话行为', () => {
  it('数字员工「发送消息」：关闭设置并进入与该 Bot 的会话（本机 / 团队同一入口）', async () => {
    const { deps, calls } = makeBotDeps();
    const ok = await sendBotMessage(deps, 'bot-1');
    expect(ok).toBe(true);
    expect(calls).toEqual(['closeSettings', 'openBotChat:bot-1']);
    expect(deps.openBotPanel).not.toHaveBeenCalled();
  });

  it('进入会话失败（团队未连通等）原样返回 false，不伪造成功', async () => {
    const { deps } = makeBotDeps(false);
    expect(await sendBotMessage(deps, 'bot-1')).toBe(false);
  });

  it('项目组「发送消息」：未归档直接选中会话', async () => {
    const { deps, calls } = makeProjectDeps();
    await sendProjectMessage(deps, { id: 'proj-1', archived: false });
    expect(calls).toEqual(['closeSettings', 'select:proj-1']);
    expect(deps.restoreConversation).not.toHaveBeenCalled();
  });

  it('已归档的项目组：先恢复再进入会话', async () => {
    const { deps, calls } = makeProjectDeps();
    await sendProjectMessage(deps, { id: 'proj-2', archived: true });
    expect(calls).toEqual(['closeSettings', 'restore:proj-2', 'select:proj-2']);
  });
});

describe('contacts-actions：数字员工详情里的配置行 → 复用右栏下钻', () => {
  it('配置条目（人设 / 职责 / InkCop / 网络 / 浏览器资料）：进会话后按锚点打开右栏配置条目', async () => {
    for (const [section, anchor] of Object.entries(BOT_DETAIL_ROW_ANCHORS)) {
      const { deps, calls } = makeBotDeps();
      const ok = await jumpToBotDetailRow(deps, 'bot-1', {
        kind: 'section',
        section: section as keyof typeof BOT_DETAIL_ROW_ANCHORS,
      });
      expect(ok, section).toBe(true);
      expect(calls).toEqual([
        'closeSettings',
        'openBotChat:bot-1',
        'openBotPanel:detail:conv-bot-1',
      ]);
      expect(deps.openBotPanel).toHaveBeenCalledWith('detail', anchor, 'conv-bot-1');
    }
  });

  it('其它详情条目（记忆 / Skills / Wiki / 安全与授权 / 定时任务 / 触发器 / 网页监看）：进会话后请求右栏下钻到对应子页', async () => {
    const details = [
      'memory',
      'skills',
      'wiki',
      'access',
      'schedules',
      'triggers',
      'watches',
    ] as const;
    for (const detail of details) {
      const { deps, calls } = makeBotDeps();
      const ok = await jumpToBotDetailRow(deps, 'bot-1', { kind: 'detail', detail });
      expect(ok, detail).toBe(true);
      expect(calls).toEqual([
        'closeSettings',
        'openBotChat:bot-1',
        `openBotPanel:${detail}:conv-bot-1`,
      ]);
      expect(deps.openBotPanel).toHaveBeenCalledWith(detail, undefined, 'conv-bot-1');
    }
  });

  it('打开会话失败时不展开右栏', async () => {
    const { deps } = makeBotDeps(false);
    expect(await jumpToBotDetailRow(deps, 'bot-1', { kind: 'detail', detail: 'schedules' })).toBe(
      false,
    );
    expect(deps.openBotPanel).not.toHaveBeenCalled();
  });
});
