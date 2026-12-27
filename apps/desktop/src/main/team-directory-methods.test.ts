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
};

describe('teamDirectory.listBots (port B method spec)', () => {
  it('is keyed by the shared registry and delegates to TeamServers.listVisibleBots', async () => {
    const listVisibleBots = vi.fn(async () => [CARD]);
    const specs = teamDirectoryMethodSpecs({ listVisibleBots });
    expect(Object.keys(specs)).toEqual(['teamDirectory.listBots']);
    const spec = specs['teamDirectory.listBots'];
    await expect(spec.handle(undefined)).resolves.toEqual({ bots: [CARD] });
    expect(listVisibleBots).toHaveBeenCalledTimes(1);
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
