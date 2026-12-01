import { localSkillsAdapter } from '../adapters.js';
import type { SettingAdapterContribution } from './types.js';

/**
 * 技能组：本机技能（`~/.agents/skills` 等）的启用与可见 Bot。Bot 私有 / 公共技能的启停
 * 在 Bot 组（`bot.skills`），不在这里重复。
 */
export const skillsContribution: SettingAdapterContribution = {
  name: 'skills',
  adapters: {
    'skills.local': (deps) => localSkillsAdapter(deps),
  },
};
