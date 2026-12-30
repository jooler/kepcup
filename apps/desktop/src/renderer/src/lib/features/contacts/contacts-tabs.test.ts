import { describe, expect, it } from 'vitest';
import { buildContactTabs, contactTabCount, resolveActiveContactTab } from './contacts-tabs';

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

  it('类别 tab 计数：数据未就绪时不显示数字（不把加载中 / 失败显示成 0）', () => {
    // ready=true 时 0 也是真实计数，应当显示。
    expect(contactTabCount(true, 0)).toBe(0);
    expect(contactTabCount(true, 5)).toBe(5);
    expect(contactTabCount(false, 0)).toBeUndefined();
    expect(contactTabCount(false, 5)).toBeUndefined();
    const tabs = buildContactTabs({
      ...base,
      counts: {
        bots: contactTabCount(false, 0),
        people: contactTabCount(false, 0),
        projects: contactTabCount(true, 0),
      },
    });
    expect(tabs.find((tab) => tab.id === 'bots')?.count).toBeUndefined();
    expect(tabs.find((tab) => tab.id === 'people')?.count).toBeUndefined();
    expect(tabs.find((tab) => tab.id === 'projects')?.count).toBe(0);
    // 计数未就绪时 tab 对象不带 count 键（模板据此不渲染数字）。
    expect('count' in tabs[0]!).toBe(false);
    expect('count' in tabs[1]!).toBe(false);
  });

  it('当前 tab 失效时回落到第一个 tab', () => {
    const tabs = buildContactTabs(base);
    expect(resolveActiveContactTab(tabs, 'people')?.id).toBe('people');
    expect(resolveActiveContactTab(tabs, 'team:gone')?.id).toBe('bots');
    expect(resolveActiveContactTab(tabs, null)?.id).toBe('bots');
    expect(resolveActiveContactTab([], 'bots')).toBeNull();
  });
});
