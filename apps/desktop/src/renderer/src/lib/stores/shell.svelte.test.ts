import { flushSync } from 'svelte';
import { beforeEach, describe, expect, it } from 'vitest';
import { narrowLayout } from '$lib/features/shell/narrow-layout.svelte';
import { setTeamHiddenSurfaces } from '$lib/features/team/surface-gate';
import { shell, type ExtensionCenterTarget } from './shell.svelte';

/**
 * 窄屏 / 宽屏的设置类浮层状态（审查 #2 #7 #11d）。用真实的 shell + narrowLayout store
 * （desktop-svelte 项目，真 $state）。
 */

function setNarrow(narrow: boolean): void {
  narrowLayout.windowWidth = narrow ? 375 : 1280;
  flushSync();
}

beforeEach(() => {
  setNarrow(false);
  shell.closeSettings();
  shell.searchOpen = false;
  narrowLayout.tab = 'chats';
  narrowLayout.botDetailOpen = false;
});

describe('closeSettings 统一收起宽屏设置页与窄屏设置页（审查 #2）', () => {
  it('窄屏设置页开着时 closeSettings 关掉它（设置里「去扩展中心」不再被 z-50 的设置页盖住）', () => {
    setNarrow(true);
    shell.openSettings('models');
    expect(shell.narrowSettingsOpen).toBe(true);
    // 扩展中心跳转：先 closeSettings 再 openExtensionCenter（窄屏直达「扩展」tab）。
    shell.closeSettings();
    shell.openExtensionCenter('connections');
    expect(shell.narrowSettingsOpen).toBe(false);
    expect(shell.narrowSettingsSection).toBeNull();
    expect(narrowLayout.tab).toBe('extensions');
    expect(shell.settingsOpen).toBe(false);
  });

  it('宽屏设置页同样关闭（mainView 不受影响，回到打开前的视图）', () => {
    shell.mainView = 'workbench';
    shell.openSettings('general');
    expect(shell.settingsOpen).toBe(true);
    expect(shell.mainView).toBe('workbench');
    shell.closeSettings();
    expect(shell.settingsOpen).toBe(false);
    shell.mainView = 'chats';
  });
});

describe('宽 / 窄切换统一复位（审查 #7）', () => {
  it('窄屏设置页开着 → 拉宽复位 → 再拉窄不会自己弹出', () => {
    setNarrow(true);
    shell.openSettings('models');
    narrowLayout.tab = 'me';
    setNarrow(false);
    shell.resetForLayoutChange();
    setNarrow(true);
    shell.resetForLayoutChange();
    expect(shell.narrowSettingsOpen).toBe(false);
    expect(shell.narrowSettingsSection).toBeNull();
    expect(narrowLayout.tab).toBe('chats');
  });

  it('宽屏设置页开着 → 拉窄复位：页面不留在窄屏里', () => {
    shell.openSettings('models');
    setNarrow(true);
    shell.resetForLayoutChange();
    expect(shell.settingsOpen).toBe(false);
    expect(shell.narrowSettingsOpen).toBe(false);
  });
});

describe('窄屏设置页返回（审查 #11d）', () => {
  it('深链直达详情页：返回一次直接关闭（回到来源页）', () => {
    setNarrow(true);
    shell.openSettings('models', 'default-models');
    expect(shell.narrowSettingsSection).toBe('models');
    shell.backNarrowSettings();
    expect(shell.narrowSettingsOpen).toBe(false);
  });

  it('从列表点进详情：返回回列表，再返回关闭', () => {
    setNarrow(true);
    shell.openSettings();
    expect(shell.narrowSettingsSection).toBeNull();
    shell.selectNarrowSettingsSection('general');
    shell.backNarrowSettings();
    expect(shell.narrowSettingsOpen).toBe(true);
    expect(shell.narrowSettingsSection).toBeNull();
    shell.backNarrowSettings();
    expect(shell.narrowSettingsOpen).toBe(false);
  });

  it('深链打开后用户又从列表进入别的分组，来源标记被清除', () => {
    setNarrow(true);
    shell.openSettings('models');
    shell.narrowSettingsSection = null; // 假设已回到列表
    shell.selectNarrowSettingsSection('general');
    expect(shell.narrowSettingsFromLink).toBe(false);
  });
});

describe('旧深链改开扩展中心（设置页里的扩展中心分类）', () => {
  it('openSettings(mcp/developer) 改开扩展中心「已安装」的 MCP 筛选', () => {
    shell.openSettings('mcp');
    expect(shell.settingsOpen).toBe(true);
    expect(shell.settingsSection).toBe('extension-center');
    expect(shell.extensionCenterTab).toBe('installed');
    expect(shell.extensionCenterFilter).toBe('mcp');

    shell.openSettings('developer');
    expect(shell.settingsOpen).toBe(true);
    expect(shell.settingsSection).toBe('extension-center');
    expect(shell.extensionCenterTab).toBe('installed');
    expect(shell.extensionCenterFilter).toBe('mcp');
  });

  it('openSettings(plugins) 旧深链改开扩展中心「设置」页签，带分区内锚点', () => {
    shell.openSettings('plugins', 'plugins-updates');
    expect(shell.settingsOpen).toBe(true);
    expect(shell.settingsSection).toBe('extension-center');
    expect(shell.extensionCenterTab).toBe('settings');
    expect(shell.settingsAnchor).toBe('plugins-updates');
  });

  it('openExtensionCenter 宽屏打开设置页的扩展中心分类；带锚点落到 settings 页签', () => {
    shell.openExtensionCenter();
    expect(shell.settingsOpen).toBe(true);
    expect(shell.settingsSection).toBe('extension-center');
    expect(shell.extensionCenterTab).toBe('installed');

    shell.openExtensionCenter('settings');
    expect(shell.settingsOpen).toBe(true);
    expect(shell.extensionCenterTab).toBe('settings');

    // 「更新」是独立内容页签：深链过去后筛选复位为全部。
    shell.extensionCenterFilter = 'mcp';
    shell.openExtensionCenter('updates');
    expect(shell.settingsOpen).toBe(true);
    expect(shell.extensionCenterTab).toBe('updates');
    expect(shell.extensionCenterFilter).toBe('all');
  });

  it('openExtensionCenter 收到已移除的旧「我的」页签时回退到默认「已安装」', () => {
    shell.openExtensionCenter('mine' as ExtensionCenterTarget);
    expect(shell.settingsOpen).toBe(true);
    expect(shell.settingsSection).toBe('extension-center');
    expect(shell.extensionCenterTab).toBe('installed');
  });

  it('openExtensionCenter 在窄屏直达底部「扩展」tab，不打开宽屏设置页', () => {
    setNarrow(true);
    shell.openExtensionCenter('market');
    expect(narrowLayout.tab).toBe('extensions');
    expect(shell.settingsOpen).toBe(false);
    expect(shell.extensionCenterTab).toBe('market');
  });

  it('openSettings("contacts") 在窄屏切通讯录 tab，不打开设置页', () => {
    setNarrow(true);
    shell.openSettings('contacts');
    expect(narrowLayout.tab).toBe('contacts');
    expect(shell.narrowSettingsOpen).toBe(false);
  });

  it('openSettings("connect") 在窄屏直达 Connect 分区，不再落到「我」页', () => {
    setNarrow(true);
    shell.openSettings('connect');
    expect(narrowLayout.tab).toBe('chats');
    expect(shell.narrowSettingsOpen).toBe(true);
    expect(shell.narrowSettingsSection).toBe('connect');
  });

  it('openSettings("schedules") 旧深链回退「通用」（定时与监看分区已移除）', () => {
    shell.openSettings('schedules');
    expect(shell.settingsOpen).toBe(true);
    expect(shell.settingsSection).toBe('general');
  });

  it('openSettings("schedules") 窄屏同样回退「通用」分区', () => {
    setNarrow(true);
    shell.openSettings('schedules');
    expect(shell.narrowSettingsOpen).toBe(true);
    expect(shell.narrowSettingsSection).toBe('general');
  });
});

describe('窄屏断点滞回（宽度 → narrow，真实 store）', () => {
  it('640 进入、680 退出，断点附近抖动不翻转', () => {
    narrowLayout.windowWidth = 700;
    expect(narrowLayout.narrow).toBe(false);
    narrowLayout.windowWidth = 639;
    expect(narrowLayout.narrow).toBe(true);
    narrowLayout.windowWidth = 660;
    expect(narrowLayout.narrow).toBe(true);
    narrowLayout.windowWidth = 679;
    expect(narrowLayout.narrow).toBe(true);
    narrowLayout.windowWidth = 680;
    expect(narrowLayout.narrow).toBe(false);
    narrowLayout.windowWidth = 650;
    expect(narrowLayout.narrow).toBe(false);
  });
});

describe('对话内设置卡深链：Bot 详情 / 工作目录设置（todo/conversational-app-setup.md §6.1）', () => {
  beforeEach(() => {
    shell.rightPanelCollapsed = true;
    shell.rightPanelTabRequest = null;
    shell.botPanelAnchor = null;
    shell.workdirSettingsRequest = null;
  });

  it('宽屏：展开右栏、请求页签与锚点', () => {
    shell.openBotPanel('profile', 'bot-model');
    expect(shell.rightPanelCollapsed).toBe(false);
    expect(narrowLayout.botDetailOpen).toBe(false);
    expect(shell.rightPanelTabRequest).toBe('profile');
    expect(shell.botPanelAnchor).toBe('bot-model');
  });

  it('窄屏：打开 Bot 详情覆盖层而不是展开右栏', () => {
    setNarrow(true);
    shell.openBotPanel('skills');
    expect(narrowLayout.botDetailOpen).toBe(true);
    expect(shell.rightPanelCollapsed).toBe(true);
    expect(shell.rightPanelTabRequest).toBe('skills');
    expect(shell.botPanelAnchor).toBeNull();
  });

  it('工作目录设置：先到 Bot 配置页签，再留一个带锚点的请求给 WorkdirSelector', () => {
    shell.openWorkdirSettings('workdir-ports');
    expect(shell.rightPanelTabRequest).toBe('profile');
    expect(shell.workdirSettingsRequest).toEqual({ anchor: 'workdir-ports' });
  });

  it("团队端点 'workdir-pick' 被拒 surfaces：深链回落为 no-op（T5）", () => {
    setTeamHiddenSurfaces(['workdir-pick']);
    try {
      shell.openWorkdirSettings('workdir-ports');
      expect(shell.workdirSettingsRequest).toBeNull();
      expect(shell.rightPanelTabRequest).not.toBe('profile');
    } finally {
      setTeamHiddenSurfaces([]);
    }
    // 门控清空后行为与现状一致。
    shell.openWorkdirSettings('workdir-ports');
    expect(shell.workdirSettingsRequest).toEqual({ anchor: 'workdir-ports' });
  });

  it('团队端点被拒分区：openSettings 深链（宽屏）回落到可见分区（T5）', () => {
    setTeamHiddenSurfaces(['remote']);
    try {
      shell.openSettings('remote');
      expect(shell.settingsOpen).toBe(true);
      expect(shell.settingsSection).not.toBe('remote');
    } finally {
      setTeamHiddenSurfaces([]);
      shell.closeSettings();
    }
    // 门控清空后行为与现状一致。
    shell.openSettings('remote');
    expect(shell.settingsSection).toBe('remote');
    shell.closeSettings();
  });
});

describe('右栏入口深链：定时任务 / 触发器（D146）', () => {
  beforeEach(() => {
    shell.rightPanelCollapsed = true;
    shell.rightPanelTabRequest = null;
  });

  it('openSchedules 展开右栏并请求「定时任务」', () => {
    shell.openSchedules();
    expect(shell.rightPanelCollapsed).toBe(false);
    expect(shell.rightPanelTabRequest).toBe('schedules');
  });

  it('openTriggers 展开右栏并请求「触发器」（独立入口，不复用定时任务）', () => {
    shell.openTriggers();
    expect(shell.rightPanelCollapsed).toBe(false);
    expect(shell.rightPanelTabRequest).toBe('triggers');
  });
});

describe('左栏任务徽标入口：展开右栏「任务」tab（跨对话请求）', () => {
  beforeEach(() => {
    shell.rightPanelCollapsed = true;
    shell.rightPanelTabRequest = null;
    shell.rightPanelTabRequestConversationId = null;
    shell.botPanelAnchor = null;
  });

  it('openBotTasks：宽屏展开右栏、请求任务 tab 并带上目标对话', () => {
    shell.openBotTasks('conv-a');
    expect(shell.rightPanelCollapsed).toBe(false);
    expect(shell.rightPanelTabRequest).toBe('tasks');
    expect(shell.rightPanelTabRequestConversationId).toBe('conv-a');
  });

  it('openBotTasks：窄屏一样请求任务 tab（右栏走覆盖层）', () => {
    setNarrow(true);
    shell.openBotTasks('conv-a');
    expect(narrowLayout.botDetailOpen).toBe(true);
    expect(shell.rightPanelCollapsed).toBe(true);
    expect(shell.rightPanelTabRequest).toBe('tasks');
    expect(shell.rightPanelTabRequestConversationId).toBe('conv-a');
  });

  it('其它右栏深链不带目标对话（不会残留上一次的任务请求目标）', () => {
    shell.openBotTasks('conv-a');
    shell.openSchedules();
    expect(shell.rightPanelTabRequestConversationId).toBeNull();
    shell.openBotTasks('conv-a');
    shell.openTriggers();
    expect(shell.rightPanelTabRequestConversationId).toBeNull();
    shell.openBotTasks('conv-a');
    shell.openBotPanel('profile', 'bot-model');
    expect(shell.rightPanelTabRequestConversationId).toBeNull();
  });
});

describe('主视图（D90）', () => {
  it('启动默认是对话；openWorkbench 切到工作台', () => {
    shell.mainView = 'chats';
    expect(shell.mainView).toBe('chats');
    shell.openWorkbench();
    expect(shell.mainView).toBe('workbench');
    shell.mainView = 'chats';
  });
});
