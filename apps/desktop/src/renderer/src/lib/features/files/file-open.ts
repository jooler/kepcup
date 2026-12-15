/**
 * 文件卡「打开」动作的渲染层入口（D95 扩展）：
 * - `openFileDefault` 交给系统默认程序（主进程 `shell.openPath`；Windows 上
 *   没有默认关联时主进程直接弹系统的「打开方式」选择器）；
 * - `openFileWith` 交给用户在「打开方式」下拉里选定的本机应用；
 * - `openFileWithPicker` 打开系统自带的应用选择器（Windows）；
 * - `revealFile` 在文件管理器中显示；
 * - `fileOpenApps` 枚举本机可打开该文件的应用（macOS 走 LaunchServices，
 *   Linux 走 GIO 的 MIME 关联；Windows 不枚举，改用系统选择器）。
 *
 * 不做跨文件缓存：主进程的「打开方式」白名单按**目标文件**登记（`shell:
 * listFileApps` 枚举谁、谁才可启动），按扩展名复用列表会让同类型的第二个
 * 文件点击即报 `invalid app`。组件自己按实例缓存一次枚举结果。
 *
 * 错误不在这里吞：调用方决定 toast 文案。web 端点的垫片返回空列表 / no-op。
 */

export interface FileOpenApp {
  path: string;
  name: string;
  /** 应用图标 data URL；主进程拿不到时 null（UI 用通用图标）。 */
  icon: string | null;
}

const APP_ICON_DATA_URL_PREFIX = 'data:image/png;base64,';
const APP_ICON_BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const APP_ICON_BASE64_MAX = 256 * 1024;
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IEND_CHUNK = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];

function hasPngFraming(payload: string): boolean {
  if (payload.length === 0 || payload.length > APP_ICON_BASE64_MAX) return false;
  if (payload.length % 4 !== 0 || !APP_ICON_BASE64_PATTERN.test(payload)) return false;
  let bytes: Uint8Array;
  try {
    const binary = atob(payload);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  } catch {
    return false;
  }
  if (bytes.length < PNG_SIGNATURE.length + PNG_IEND_CHUNK.length) return false;
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  const iendOffset = bytes.length - PNG_IEND_CHUNK.length;
  for (let i = 0; i < PNG_IEND_CHUNK.length; i += 1) {
    if (bytes[iendOffset + i] !== PNG_IEND_CHUNK[i]) return false;
  }
  return true;
}

/**
 * 只接受完整的 PNG data URL（主进程保证是 32px PNG）：空串、其他 scheme、
 * 非法 base64 或缺少 PNG 签名/IEND 的截断数据一律按「没有图标」处理，交给
 * UI 的通用应用图标兜底。
 */
export function normalizeFileOpenIcon(icon: unknown): string | null {
  if (typeof icon !== 'string' || !icon.startsWith(APP_ICON_DATA_URL_PREFIX)) return null;
  const payload = icon.slice(APP_ICON_DATA_URL_PREFIX.length);
  return hasPngFraming(payload) ? icon : null;
}

/** 本机可以打开该文件的应用（失败 = 空列表，只保留默认打开）。 */
export async function fileOpenApps(filePath: string): Promise<FileOpenApp[]> {
  try {
    const apps = await window.kepcup.listFileApps(filePath);
    return apps.map((app) => ({
      path: app.path,
      name: app.name,
      icon: normalizeFileOpenIcon(app.icon),
    }));
  } catch {
    return [];
  }
}

/** 用系统默认程序打开（主进程失败时 reject，调用方提示）。 */
export async function openFileDefault(filePath: string): Promise<void> {
  await window.kepcup.openPath(filePath);
}

/** 用下拉里选定的应用打开。 */
export async function openFileWith(filePath: string, appPath: string): Promise<void> {
  await window.kepcup.openWithApp(filePath, appPath);
}

/**
 * 是否有系统「打开方式」选择器：只有 Windows（`shell32.dll,OpenAs_RunDLL`）。
 * macOS / Linux 的应用列表来自枚举（LaunchServices / GIO 关联）。
 */
export function fileOpenHasPicker(): boolean {
  // 组件测试可能没有完整的 preload 桥：缺桥按「没有选择器」处理，不抛错。
  return window.kepcup?.osPlatform === 'win32' && window.kepcup.isWeb !== true;
}

/** 用系统「打开方式」选择器打开（应用由用户在该对话框里选）。 */
export async function openFileWithPicker(filePath: string): Promise<void> {
  await window.kepcup.openWithPicker(filePath);
}

/** 在系统文件管理器中定位文件。 */
export async function revealFile(filePath: string): Promise<void> {
  await window.kepcup.showItemInFolder(filePath);
}
