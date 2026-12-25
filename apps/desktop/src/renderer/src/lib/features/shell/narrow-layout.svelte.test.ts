import { beforeEach, describe, expect, it } from 'vitest';
import { bindNarrowTeamMode, narrowLayout } from './narrow-layout.svelte';

/**
 * 窄屏 tab 状态在团队服务器模式下的约束：团队模式下「扩展」tab 不可达，
 * selectTab（含扩展中心深链 `shell.openExtensionCenter` 的调用路径）不能把
 * tab 设到不可见的 'extensions'，必须回落到合法 tab；个人版行为不变。
 */

describe('narrowLayout.selectTab（团队模式隐藏扩展 tab）', () => {
  beforeEach(() => {
    bindNarrowTeamMode(() => false);
    narrowLayout.tab = 'chats';
    narrowLayout.botDetailOpen = false;
  });

  it('个人版（非团队）：仍可选中「扩展」tab', () => {
    narrowLayout.selectTab('extensions');
    expect(narrowLayout.tab).toBe('extensions');
  });

  it('团队模式：试图选「扩展」（含深链）回落到「对话」', () => {
    bindNarrowTeamMode(() => true);
    narrowLayout.selectTab('me');
    expect(narrowLayout.tab).toBe('me');
    narrowLayout.selectTab('extensions');
    expect(narrowLayout.tab).toBe('chats');
  });

  it('团队模式：其余三个 tab 正常选中，且切 tab 收起 Bot 详情覆盖层', () => {
    bindNarrowTeamMode(() => true);
    narrowLayout.selectTab('contacts');
    expect(narrowLayout.tab).toBe('contacts');
    narrowLayout.openBotDetail();
    narrowLayout.selectTab('me');
    expect(narrowLayout.tab).toBe('me');
    expect(narrowLayout.botDetailOpen).toBe(false);
  });

  it('动态退出团队模式（reset 回休眠）后「扩展」tab 恢复可选', () => {
    let team = true;
    bindNarrowTeamMode(() => team);
    narrowLayout.selectTab('extensions');
    expect(narrowLayout.tab).toBe('chats');
    team = false;
    narrowLayout.selectTab('extensions');
    expect(narrowLayout.tab).toBe('extensions');
  });
});
