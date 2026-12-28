import { describe, expect, it, vi } from 'vitest';
import { createTeamDirectoryHostRpc } from '../../src/team-directory/facade.js';

const CARD = {
  id: 'bot_team_1',
  name: '团队甲',
  bio: '简介',
  expertise: '写作',
  responsibilities: '起草',
  butler: false,
  source: '团队A',
  server: 'srv_a',
};

describe('teamDirectory port-B facade', () => {
  it('未绑定（测试宿主）返回空列表，不抛错', async () => {
    const rpc = createTeamDirectoryHostRpc();
    await expect(rpc.listBots()).resolves.toEqual([]);
  });

  it('绑定客户端后调用 teamDirectory.listBots 并映射名片（保留来源）', async () => {
    const rpc = createTeamDirectoryHostRpc();
    const call = vi.fn(async () => ({ bots: [CARD] }));
    rpc.bind({ call, rejectPending: vi.fn() });
    await expect(rpc.listBots()).resolves.toEqual([CARD]);
    expect(call).toHaveBeenCalledWith('teamDirectory.listBots', undefined);
  });

  it('映射拷贝可选 kind（有则带、缺省 / null 省略；映射层按 parseBotKind 归一）', async () => {
    const rpc = createTeamDirectoryHostRpc();
    rpc.bind({
      call: vi.fn(async () => ({
        bots: [
          { ...CARD, id: 'bot_a', kind: 'coding' },
          { ...CARD, id: 'bot_b' },
          { ...CARD, id: 'bot_c', kind: null },
          { ...CARD, id: 'bot_d', kind: 'Coding' },
        ],
      })),
      rejectPending: vi.fn(),
    });
    const cards = await rpc.listBots();
    expect(cards[0]).toMatchObject({ id: 'bot_a', kind: 'coding' });
    expect(cards[1]).not.toHaveProperty('kind');
    expect(cards[2]).not.toHaveProperty('kind');
    expect(cards[3]).toMatchObject({ id: 'bot_d', kind: 'coding' });
  });

  it('输出不符合契约时抛 TEAM_DIRECTORY_ERROR', async () => {
    const rpc = createTeamDirectoryHostRpc();
    rpc.bind({
      call: async () => ({ bots: [{ id: 'x' }] }),
      rejectPending: vi.fn(),
    });
    await expect(rpc.listBots()).rejects.toMatchObject({ code: 'TEAM_DIRECTORY_ERROR' });
  });

  it('宿主断开（rejectPending 原因）映射为 TEAM_DIRECTORY_UNAVAILABLE', async () => {
    const rpc = createTeamDirectoryHostRpc();
    rpc.bind({
      call: async () => {
        throw new Error('team directory host disconnected');
      },
      rejectPending: vi.fn(),
    });
    await expect(rpc.listBots()).rejects.toMatchObject({ code: 'TEAM_DIRECTORY_UNAVAILABLE' });
  });

  it('重新 bind 会拒绝旧客户端的在途调用；bindFacade 优先于端口 B 客户端', async () => {
    const rpc = createTeamDirectoryHostRpc();
    const first = { call: vi.fn(), rejectPending: vi.fn() };
    rpc.bind(first);
    rpc.bind({ call: vi.fn(), rejectPending: vi.fn() });
    expect(first.rejectPending).toHaveBeenCalledWith('team directory host disconnected');

    rpc.bindFacade({ listBots: async () => [] });
    await expect(rpc.listBots()).resolves.toEqual([]);
  });
});
