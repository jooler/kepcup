/**
 * 「右栏 Bot 详情当前 tab」持久化（纯函数，便于 node 环境单测）：按对话 id
 * 记住每个对话上次打开的 tab，localStorage 落盘，应用重启 / 面板重新挂载 /
 * 切回对话时恢复该对话上次停留的 tab。
 *
 * 渲染层本机偏好（与上次会话、侧栏宽度同层）：不进 core 用户数据，localStorage
 * 不可用 / 配额满时尽力而为，恢复不到就退回第一个可用 tab（「任务」）。
 */

/**
 * 右栏 tab 的固定顺序（与 RightPanel 的 PANEL_TABS 一致）：任务 / 产物 /
 * Git（仅工作目录是 git 仓库时由 RightPanel 动态加入）/
 * 配置（原「详情」，tab id 保持 detail 以兼容已持久化的记录）。
 * D74（docs/design/74-bot-workflows.md §3.5.1）：原「组件」tab（widgets）
 * 改名「产物」（artifacts）；存储里的旧值 `widgets` 读取时归一为 `artifacts`。
 */
export const PANEL_TAB_ORDER = ['tasks', 'artifacts', 'git', 'detail'] as const;
const PANEL_TAB_IDS = PANEL_TAB_ORDER;
export type PanelTab = (typeof PANEL_TAB_ORDER)[number];

/** 旧 tab id → 现 tab id（持久化记录兼容迁移）。 */
const LEGACY_PANEL_TABS: Readonly<Record<string, PanelTab>> = {
  widgets: 'artifacts',
};

/** 该对话类型下可见的 tab，按 {@link PANEL_TAB_ORDER} 固定顺序。 */
export function visiblePanelTabs(_type: string | null): PanelTab[] {
  return [...PANEL_TAB_ORDER];
}

/** 没有记录 / 记录失效时的默认落点：第一个可用 tab（所有对话类型都是「任务」）。 */
export function defaultPanelTab(_type: string | null): PanelTab {
  return visiblePanelTabs(null)[0] ?? 'tasks';
}

export const PANEL_TAB_STORAGE_KEY = 'kepcup.rightPanel.tabByConversation.v1';
/**
 * 单键里最多记多少个对话：写入即刷新访问顺序，超出按最久未访问淘汰，
 * 长期使用（对话越积越多）也不会让这个键无限增长。
 */
export const PANEL_TAB_MAX_CONVERSATIONS = 100;

export type PanelTabStorage = Pick<Storage, 'getItem' | 'setItem'>;

function isPanelTab(value: unknown): value is PanelTab {
  return typeof value === 'string' && (PANEL_TAB_IDS as readonly string[]).includes(value);
}

/** 把存储里的 tab 值归一成现行 PanelTab（旧 `widgets` → `artifacts`；非法值 null）。 */
export function normalizePanelTab(value: unknown): PanelTab | null {
  if (isPanelTab(value)) return value;
  if (typeof value === 'string' && value in LEGACY_PANEL_TABS) {
    return LEGACY_PANEL_TABS[value] ?? null;
  }
  return null;
}

/** 读整张表；损坏 / 非对象 / 非法值一律丢弃（不阻塞恢复）。 */
function readTabs(storage: PanelTabStorage): Map<string, PanelTab> {
  const tabs = new Map<string, PanelTab>();
  try {
    const raw = storage.getItem(PANEL_TAB_STORAGE_KEY);
    if (raw === null) return tabs;
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return tabs;
    for (const [conversationId, value] of Object.entries(parsed)) {
      const normalized = normalizePanelTab(value);
      if (normalized !== null) tabs.set(conversationId, normalized);
    }
  } catch {
    // 尽力而为：解析失败按没有记录处理。
  }
  return tabs;
}

/** 该对话上次打开的 tab；没有记录 / 存储不可用时返回 null，由调用方回退默认 tab。 */
export function loadPanelTab(
  storage: PanelTabStorage | null,
  conversationId: string,
): PanelTab | null {
  if (storage === null) return null;
  return readTabs(storage).get(conversationId) ?? null;
}

/**
 * 恢复某个对话上次停留的 tab；没有记录或记录值已失效（例如已移除的旧 tab）
 * 时回退第一个可用 tab（「任务」）。已持久化的旧选择
 * （包括原首位的 detail）仍然正常恢复。
 */
export function restorePanelTab(
  storage: PanelTabStorage | null,
  conversationId: string | null,
  _type: string | null,
): PanelTab {
  const fallback = defaultPanelTab(null);
  if (conversationId === null) return fallback;
  const stored = loadPanelTab(storage, conversationId);
  if (stored === null) return fallback;
  return stored;
}

export function savePanelTab(
  storage: PanelTabStorage | null,
  conversationId: string,
  tab: PanelTab,
): void {
  if (storage === null) return;
  try {
    const tabs = readTabs(storage);
    // 重写键位置 = 最近访问；淘汰从最久未访问的对话删起。
    tabs.delete(conversationId);
    tabs.set(conversationId, tab);
    for (const stale of [...tabs.keys()].slice(
      0,
      Math.max(0, tabs.size - PANEL_TAB_MAX_CONVERSATIONS),
    )) {
      tabs.delete(stale);
    }
    storage.setItem(PANEL_TAB_STORAGE_KEY, JSON.stringify(Object.fromEntries(tabs)));
  } catch {
    // 同上：写不进去就只影响下次恢复。
  }
}
