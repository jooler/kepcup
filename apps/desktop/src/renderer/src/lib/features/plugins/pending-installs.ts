import type { PluginInspectOutput } from '@kepcup/shared';

/**
 * 「扩展中心 → 待安装」（2026-12）：市场包已下载完成（`plugins.inspect` 成功，
 * 包已落 core 的内容寻址缓存）但用户还没确认安装的插件。
 *
 * 安装弹框关闭后下载继续在 core 里跑，完成时由 `plugins` store 记一条待安装；
 * 记录落 localStorage（渲染层本机偏好，同侧栏宽度 / 上次主视图），重启后仍在，
 * 直到用户在待安装页确认安装或手动移除。包本身由 core 缓存，双击安装时会命中
 * 缓存（只重新校验 sha256，不重新下载）。
 *
 * 这里是纯函数（解析 / 校验 / 版本比较 / 与已安装清单对账），便于 node 环境单测。
 */

export const PENDING_INSTALLS_STORAGE_KEY = 'kepcup.plugins.pendingInstalls.v1';
/** 待安装记录上限：超出的旧记录丢弃（包缓存也会在 7 天后清理）。 */
export const PENDING_INSTALLS_MAX = 50;

/** 一条待安装记录（只存展示与操作需要的字段；权限 / 配置在重新检视时以 core 为准）。 */
export interface PendingPluginInstall {
  id: string;
  version: string;
  name: string;
  sizeBytes: number;
  /** 检视时该插件已安装（这次下载的是更新包）。 */
  updating: boolean;
  /** 下载完成（检视成功）的时间（毫秒）。 */
  preparedAt: number;
}

/** 已安装清单里对账需要的最小字段（`PluginSummary` 的子集）。 */
export interface InstalledPluginVersion {
  id: string;
  version: string;
}

export type PendingInstallsStorage = Pick<Storage, 'getItem' | 'setItem'>;

export function pendingInstallKey(id: string, version: string): string {
  return `${id}@${version}`;
}

/** 检视成功后的一条待安装记录；`existing` 非空即这次是更新。 */
export function pendingInstallFromInspect(
  info: Pick<PluginInspectOutput, 'id' | 'version' | 'name' | 'sizeBytes' | 'existing'>,
  preparedAt: number,
): PendingPluginInstall {
  return {
    id: info.id,
    version: info.version,
    name: info.name,
    sizeBytes: info.sizeBytes,
    updating: info.existing !== null,
    preparedAt,
  };
}

/** 新记录置顶；同一插件只保留最近一次下载的记录（避免同 id 多版本重复卡片）。 */
export function addPendingInstall(
  list: readonly PendingPluginInstall[],
  item: PendingPluginInstall,
): PendingPluginInstall[] {
  return [item, ...list.filter((existing) => existing.id !== item.id)].slice(
    0,
    PENDING_INSTALLS_MAX,
  );
}

/**
 * 与已安装清单对账：安装版本 >= 待安装版本时记录已过期（已装 / 已更新 / 另一路径
 * 装了同版本），移出列表；插件已卸载或已装版本更低时保留（仍可安装 / 升级）。
 */
export function reconcilePendingInstalls(
  pending: readonly PendingPluginInstall[],
  installed: readonly InstalledPluginVersion[],
): PendingPluginInstall[] {
  if (pending.length === 0) return [];
  const installedVersions = new Map(installed.map((plugin) => [plugin.id, plugin.version]));
  return pending.filter((item) => {
    const installedVersion = installedVersions.get(item.id);
    if (installedVersion === undefined) return true;
    return comparePluginVersions(installedVersion, item.version) < 0;
  });
}

/**
 * 插件版本比较（schema 固定 `x.y.z[-pre][+build]`）：返回负数 / 0 / 正数。
 * 语义与 core 的 `compareConnectorVersions` 一致（数字段按数值、预发布段按
 * 点号分隔逐段比较、数字标识符小于字母标识符、正式版大于同号预发布版）。
 * 解析失败时按「两边相等」的保守口径返回 0（校验过的记录不会走到这里）。
 */
export function comparePluginVersions(a: string, b: string): number {
  if (a === b) return 0;
  const left = parsePluginVersion(a);
  const right = parsePluginVersion(b);
  if (left === null || right === null) return 0;
  for (let index = 0; index < 3; index += 1) {
    const delta = (left.core[index] as number) - (right.core[index] as number);
    if (delta !== 0) return delta < 0 ? -1 : 1;
  }
  if (left.pre === right.pre) return 0;
  if (left.pre === null) return 1;
  if (right.pre === null) return -1;
  const leftParts = left.pre.split('.');
  const rightParts = right.pre.split('.');
  for (let index = 0; index < Math.max(leftParts.length, rightParts.length); index += 1) {
    const x = leftParts[index];
    const y = rightParts[index];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) {
      const delta = Number(x) - Number(y);
      if (delta !== 0) return delta < 0 ? -1 : 1;
    } else if (xNumeric !== yNumeric) {
      return xNumeric ? -1 : 1;
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

interface ParsedPluginVersion {
  core: [number, number, number];
  pre: string | null;
}

function parsePluginVersion(value: string): ParsedPluginVersion | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(value);
  if (match === null) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ?? null,
  };
}

/** 读待安装记录；存储不可用 / 内容损坏 / 字段不合法时按空列表（尽力而为）。 */
export function loadPendingInstalls(
  storage: PendingInstallsStorage | null,
): PendingPluginInstall[] {
  if (storage === null) return [];
  let raw: unknown;
  try {
    const text = storage.getItem(PENDING_INSTALLS_STORAGE_KEY);
    if (text === null || text.length === 0) return [];
    raw = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, PendingPluginInstall>();
  for (const value of raw) {
    const item = parsePendingInstall(value);
    if (item === null) continue;
    const existing = byId.get(item.id);
    // 同一插件出现多次（手改 / 旧版本写入）：保留下载完成时间更晚的那条。
    if (existing === undefined || item.preparedAt >= existing.preparedAt) byId.set(item.id, item);
  }
  return [...byId.values()]
    .sort((a, b) => b.preparedAt - a.preparedAt)
    .slice(0, PENDING_INSTALLS_MAX);
}

/** 写待安装记录；localStorage 不可用 / 配额满时静默（本次会话内仍然生效）。 */
export function savePendingInstalls(
  storage: PendingInstallsStorage | null,
  items: readonly PendingPluginInstall[],
): void {
  if (storage === null) return;
  try {
    storage.setItem(
      PENDING_INSTALLS_STORAGE_KEY,
      JSON.stringify(items.slice(0, PENDING_INSTALLS_MAX)),
    );
  } catch {
    // 尽力而为：下次启动读不到记录，重装时仍可从市场重新下载。
  }
}

function parsePendingInstall(value: unknown): PendingPluginInstall | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === 'string' ? record.id.trim() : '';
  const version = typeof record.version === 'string' ? record.version.trim() : '';
  if (id.length === 0 || id.length > 100) return null;
  if (version.length === 0 || parsePluginVersion(version) === null) return null;
  const rawName = typeof record.name === 'string' ? record.name.trim() : '';
  const sizeBytes = numericField(record.sizeBytes, 0);
  return {
    id,
    version,
    name: rawName.length > 0 ? rawName.slice(0, 200) : id,
    sizeBytes: Math.floor(sizeBytes),
    updating: record.updating === true,
    preparedAt: numericField(record.preparedAt, 0),
  };
}

function numericField(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}
