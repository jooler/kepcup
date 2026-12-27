import { describe, expect, it, vi } from 'vitest';
import { teamDirectoryMethodSpecs } from './team-directory-methods';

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

describe('teamDirectory.listBots (port B method spec)', () => {
  it('is keyed by the shared registry and delegates to TeamServers.listVisibleBots', async () => {
    const listVisibleBots = vi.fn(async () => [CARD]);
    const specs = teamDirectoryMethodSpecs({ listVisibleBots });
    expect(Object.keys(specs)).toEqual([
      'teamDirectory.listBots',
      'teamDirectory.delegate',
      'teamDirectory.cancelDelegation',
      'teamDirectory.delegationStatus',
    ]);
    const spec = specs['teamDirectory.listBots'];
    await expect(spec.handle(undefined)).resolves.toEqual({ bots: [CARD] });
    expect(listVisibleBots).toHaveBeenCalledTimes(1);
  });

  it('new delegation methods reject NOT_IMPLEMENTED until the bridge lands', async () => {
    const specs = teamDirectoryMethodSpecs({ listVisibleBots: async () => [] });
    await expect(
      specs['teamDirectory.delegate'].handle({
        server: 'srv_a',
        botId: 'b1',
        task: 't',
        intent: 'request',
        from: { botId: 'a1', name: 'A', conversationId: 'c1' },
        requestId: 'dlg_1',
      }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
    await expect(
      specs['teamDirectory.cancelDelegation'].handle({ server: 'srv_a', delegationId: 'd1' }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
    await expect(
      specs['teamDirectory.delegationStatus'].handle({ server: 'srv_a', delegationIds: ['d1'] }),
    ).rejects.toMatchObject({ code: 'NOT_IMPLEMENTED' });
  });

  it('validates the output shape (invalid card fails the output schema)', async () => {
    const specs = teamDirectoryMethodSpecs({
      listVisibleBots: async () => [{ id: 'x' }] as never,
    });
    const spec = specs['teamDirectory.listBots'];
    const result = await spec.handle(undefined);
    expect(spec.output.safeParse(result).success).toBe(false);
  });
});
