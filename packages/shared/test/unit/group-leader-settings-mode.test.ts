import { describe, expect, it } from 'vitest';
import {
  DIRECT_ITEM_IDS,
  SETTING_WRITE_MODE_ORDER,
  effectiveMode,
  getSettingItem,
  type SettingItem,
  type SettingModeContext,
  type SettingWriteMode,
} from '../../src/index.js';

/** 分组负责人（分组大管家）对别的 Bot 配置的档位裁定（docs/design/38 §3）。 */

const BASE: SettingModeContext = {
  triggerReason: 'direct',
  triggerFromUser: true,
  runTouchedUntrusted: false,
  tainted: false,
  isProject: false,
  targetsOtherBot: true,
  isButler: false,
  isGroupLeaderForTarget: false,
  loopType: 'task',
};

function item(id: string): SettingItem {
  const found = getSettingItem(id);
  if (found === null) throw new Error(`no item ${id}`);
  return found;
}

const rank = (mode: SettingWriteMode) => SETTING_WRITE_MODE_ORDER.indexOf(mode);

describe('effectiveMode: group leader managing a same-group member', () => {
  it('refuses other-bot config for non-butler non-leader runs', () => {
    const decision = effectiveMode(item('bot.model'), BASE);
    expect(decision.mode).toBe('refused');
    expect(decision.rules).toEqual(['other-bot-refused']);
  });

  it('allows a group leader targeting a same-group member, still at least confirm', () => {
    const decision = effectiveMode(item('bot.model'), {
      ...BASE,
      isGroupLeaderForTarget: true,
    });
    expect(decision.mode).toBe('confirm');
    expect(decision.acceptValues).toBe(true);
    expect(decision.rules).not.toContain('other-bot-refused');
    expect(decision.rules).toContain('other-bot');
    // 即使是 direct 白名单条目（bot.model），改了别的 Bot 也至少降到 confirm。
    expect(DIRECT_ITEM_IDS).toContain('bot.model');
    expect(rank(decision.mode)).toBeGreaterThanOrEqual(rank('confirm'));
  });

  it('keeps widening items user-only for a group leader (no permission widening)', () => {
    const network = item('bot.network');
    const widened = effectiveMode(network, {
      ...BASE,
      isGroupLeaderForTarget: true,
      valuesWiden: true,
    });
    expect(widened.mode).toBe('user-only');
    expect(widened.acceptValues).toBe(false);

    // 收紧方向也仍受条目 maxMode / confirm 下限约束（只收紧不放宽）。
    const confirmItem = effectiveMode(item('bot.mcp-servers'), {
      ...BASE,
      isGroupLeaderForTarget: true,
    });
    expect(confirmItem.mode).toBe('confirm');
  });

  it('project conversations keep the project floor for a group leader', () => {
    const decision = effectiveMode(item('bot.model'), {
      ...BASE,
      isGroupLeaderForTarget: true,
      triggerReason: 'direct',
      isProject: true,
    });
    expect(decision.mode).not.toBe('direct');
    expect(decision.rules).toContain('project');
  });
});
