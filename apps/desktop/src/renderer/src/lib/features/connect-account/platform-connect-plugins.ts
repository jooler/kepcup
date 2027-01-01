import type { ConnectSchema, ReadmeMediaTransferResult } from '@kepcup/shared';

/**
 * `window.kepcup.platform.connectPlugins` 的渲染层访问口（主进程
 * `src/main/connect-plugin-market.ts` 实现）：「设置 → KepCup Connect → 我的插件」的
 * 投稿 / 管理端点（原扩展中心「我的」tab，2027-01-01 迁入 Connect 设置）。
 * token 永不出主进程；错误约定同 connectAccount（reject 的 Error.message 是 JSON 载荷，
 * 用 `parseConnectAccountError` 解析）。
 */

export type MyPlugin = ConnectSchema<'MyPlugin'>;
export type MyPluginStatus = MyPlugin['status'];

export interface ConnectPluginsApi {
  listMyPlugins(): Promise<{ items: MyPlugin[] }>;
  updateMyPlugin(input: {
    pluginId: string;
    name?: string;
    description?: string;
    readmeMarkdown?: string;
  }): Promise<MyPlugin>;
  withdrawPlugin(input: { pluginId: string }): Promise<MyPlugin>;
  unpublishPlugin(input: { pluginId: string }): Promise<MyPlugin>;
  submitPlugin(input: {
    filePath: string;
    /** 上传票据里展示的文件名（预审返回的可读名，如 `io.a__demo-1.0.0.kepcup`）。 */
    fileName?: string;
    pluginId: string;
    version: string;
    sha256: string;
    sizeBytes: number;
    encrypted: boolean;
    password?: string;
    readmeMarkdown?: string;
  }): Promise<MyPlugin>;
  submitPluginVersion(input: {
    pluginId: string;
    version: string;
    filePath: string;
    fileName?: string;
    sha256: string;
    sizeBytes: number;
    encrypted: boolean;
    password?: string;
    releaseNotes?: string;
  }): Promise<MyPlugin>;
  /** README 图片转存：主进程扫描 → 下载校验 → 上传 → 替换为 `kepcup-media://{mediaKey}`。 */
  transferReadmeMedia(input: { markdown: string }): Promise<ReadmeMediaTransferResult>;
}

export function getConnectPluginsApi(): ConnectPluginsApi | null {
  if (typeof window === 'undefined') return null;
  const platform = (window as unknown as { kepcup?: { platform?: { connectPlugins?: unknown } } })
    .kepcup?.platform;
  const api = platform?.connectPlugins;
  if (api === null || api === undefined || typeof api !== 'object') return null;
  const candidate = api as Record<string, unknown>;
  const required = [
    'listMyPlugins',
    'updateMyPlugin',
    'withdrawPlugin',
    'unpublishPlugin',
    'submitPlugin',
    'submitPluginVersion',
    'transferReadmeMedia',
  ];
  return required.every((name) => typeof candidate[name] === 'function')
    ? (candidate as unknown as ConnectPluginsApi)
    : null;
}
