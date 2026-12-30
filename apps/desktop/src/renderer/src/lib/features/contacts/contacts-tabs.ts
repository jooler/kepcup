/**
 * 通讯录 tab 分组模型（纯函数，便于 node 单测）：
 * 一个联系人类别一个 tab（员工 / 真人联系人 / 项目组），每个团队服务器端点一个 tab
 * （web 团队端点 `local` + 桌面融合切片各 serverHash）。tab 列表随数据动态生成，
 * 不在此过滤空类别（空类别显示空态占位）。
 */

export type ContactTabKind = 'bots' | 'people' | 'projects' | 'team';

export interface ContactTab {
  id: string;
  kind: ContactTabKind;
  label: string;
  /** 该 tab 的条目数（类别 tab 显示计数，含真人联系人 tab 里的自己）；未提供则不显示。 */
  count?: number;
  /** 仅 team tab：'local'（web 团队端点）或桌面融合切片的 serverHash。 */
  serverHash?: string;
}

export interface ContactTabsInput {
  botsLabel: string;
  peopleLabel: string;
  projectsLabel: string;
  /** web 团队端点（teamContext.active）的服务器名；未激活传 null。 */
  teamActiveLabel: string | null;
  /** 桌面融合团队服务器切片（调用方已排序）。 */
  teamSlices: ReadonlyArray<{ serverHash: string; label: string }>;
  /** 类别 tab 的条目计数（可缺省）。 */
  counts?: { bots?: number; people?: number; projects?: number };
}

export const CONTACT_TAB_BOTS = 'bots';
export const CONTACT_TAB_PEOPLE = 'people';
export const CONTACT_TAB_PROJECTS = 'projects';

/**
 * 类别 tab 的计数：数据已就绪才返回数字（可为 0），未就绪（加载中 / 未登录 /
 * 不可用 / 失败）返回 undefined → tab 不显示计数，避免把「还没拉到」显示成 0。
 */
export function contactTabCount(ready: boolean, count: number): number | undefined {
  return ready ? count : undefined;
}

export function buildContactTabs(input: ContactTabsInput): ContactTab[] {
  const counts = input.counts ?? {};
  const tabs: ContactTab[] = [
    {
      id: CONTACT_TAB_BOTS,
      kind: 'bots',
      label: input.botsLabel,
      ...(counts.bots === undefined ? {} : { count: counts.bots }),
    },
    {
      id: CONTACT_TAB_PEOPLE,
      kind: 'people',
      label: input.peopleLabel,
      ...(counts.people === undefined ? {} : { count: counts.people }),
    },
    {
      id: CONTACT_TAB_PROJECTS,
      kind: 'projects',
      label: input.projectsLabel,
      ...(counts.projects === undefined ? {} : { count: counts.projects }),
    },
  ];
  if (input.teamActiveLabel !== null) {
    tabs.push({
      id: 'team:local',
      kind: 'team',
      label: input.teamActiveLabel,
      serverHash: 'local',
    });
  }
  for (const slice of input.teamSlices) {
    tabs.push({
      id: `team:${slice.serverHash}`,
      kind: 'team',
      label: slice.label,
      serverHash: slice.serverHash,
    });
  }
  return tabs;
}

/** 当前选中的 tab：选中项仍在列表里就保留，否则回落到第一个 tab。 */
export function resolveActiveContactTab<T extends { id: string }>(
  tabs: readonly T[],
  preferredId: string | null,
): T | null {
  if (tabs.length === 0) return null;
  if (preferredId !== null) {
    const found = tabs.find((tab) => tab.id === preferredId);
    if (found !== undefined) return found;
  }
  return tabs[0] ?? null;
}
