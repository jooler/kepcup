import { describe, expect, it } from 'vitest';
import { buildContactTabs, resolveActiveContactTab } from './contacts-tabs';

describe('contacts-tabs：类别 tab 分组', () => {
  const base = {
    botsLabel: '员工',
    peopleLabel: '真人联系人',
    projectsLabel: '项目组',
    teamActiveLabel: null,
    teamSlices: [],
  };

  it('一个类别一个 tab：员工 / 真人联系人 / 项目组', () => {
    const tabs = buildContactTabs(base);
    expect(tabs.map((tab) => [tab.id, tab.kind, tab.label])).toEqual([
      ['bots', 'bots', '员工'],
      ['people', 'people', '真人联系人'],
      ['projects', 'projects', '项目组'],
    ]);
  });

  it('team-server 一个端点一个 tab（web 团队端点 + 桌面融合切片）', () => {
    const tabs = buildContactTabs({
      ...base,
      teamActiveLabel: '团队 A',
      teamSlices: [
        { serverHash: 'hash-1', label: '团队服务器 1' },
        { serverHash: 'hash-2', label: '团队服务器 2' },
      ],
    });
    expect(tabs.map((tab) => tab.id)).toEqual([
      'bots',
      'people',
      'projects',
      'team:local',
      'team:hash-1',
      'team:hash-2',
    ]);
    expect(tabs.filter((tab) => tab.kind === 'team').map((tab) => tab.label)).toEqual([
      '团队 A',
      '团队服务器 1',
      '团队服务器 2',
    ]);
    expect(tabs[4]!.serverHash).toBe('hash-1');
  });

  it('类别 tab 计数：真人联系人计数含自己（由调用方传入通讯录长度）', () => {
    const tabs = buildContactTabs({
      ...base,
      counts: { bots: 2, people: 3, projects: 1 },
    });
    expect(tabs.find((tab) => tab.id === 'bots')?.count).toBe(2);
    expect(tabs.find((tab) => tab.id === 'people')?.count).toBe(3);
    expect(tabs.find((tab) => tab.id === 'projects')?.count).toBe(1);
  });

  it('当前 tab 失效时回落到第一个 tab', () => {
    const tabs = buildContactTabs(base);
    expect(resolveActiveContactTab(tabs, 'people')?.id).toBe('people');
    expect(resolveActiveContactTab(tabs, 'team:gone')?.id).toBe('bots');
    expect(resolveActiveContactTab(tabs, null)?.id).toBe('bots');
    expect(resolveActiveContactTab([], 'bots')).toBeNull();
  });
});
