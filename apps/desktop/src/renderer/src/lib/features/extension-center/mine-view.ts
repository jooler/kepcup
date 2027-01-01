import type { MyPlugin } from '../connect-account/platform-connect-plugins';
import {
  isPluginPackagePath,
  type PluginsSubmissionPrecheckOutput,
  type ReadmeMediaFailureReason,
  type ReadmeMediaTransferResult,
} from '@kepcup/shared';

/** 投稿只接受已打包好的 `.kepcup` 插件包文件（不允许选择文件夹）；与 core 预审共用同一判定。 */
export { isPluginPackagePath };

/**
 * 扩展中心「我的」tab 的纯视图逻辑（设计 72 §7 第 2 条）：状态标签、可用动作、
 * 排序、托管到期时间格式化与投稿表单校验。组件只负责界面状态，判断都在这里，
 * 便于单测。
 */
export const MY_PLUGIN_STATUS_ORDER: Record<MyPlugin['status'], number> = {
  pending_review: 0,
  published: 1,
  unpublished: 2,
  rejected: 3,
  destroyed: 4,
};

export function myPluginStatusLabelKey(
  status: MyPlugin['status'],
): `plugins.mine.status.${MyPlugin['status']}` {
  return `plugins.mine.status.${status}`;
}

/** 仅待审核（pending_review）的投稿可撤回；其它状态服务端会返回 409。 */
export function canWithdrawMyPlugin(plugin: Pick<MyPlugin, 'status'>): boolean {
  return plugin.status === 'pending_review';
}

/** 仅已上架插件可自主下架（设计 72 §3.2 / §6.5）。 */
export function canUnpublishMyPlugin(plugin: Pick<MyPlugin, 'status'>): boolean {
  return plugin.status === 'published';
}

/** 已有插件可投稿新版本：上架中或已下架（不可为待审 / 被拒绝 / 已销毁），且已有版本。 */
export function canSubmitVersionFor(plugin: Pick<MyPlugin, 'status' | 'latestVersion'>): boolean {
  if (plugin.status !== 'published' && plugin.status !== 'unpublished') return false;
  return typeof plugin.latestVersion === 'string' && plugin.latestVersion.length > 0;
}

export function canEditMyPlugin(plugin: Pick<MyPlugin, 'status'>): boolean {
  return plugin.status !== 'destroyed';
}

/** 列表排序：待审核优先，其后上架 / 下架 / 被拒绝 / 销毁；同状态按更新时间倒序。 */
export function sortMyPlugins(items: readonly MyPlugin[]): MyPlugin[] {
  return [...items].sort((left, right) => {
    const rank = MY_PLUGIN_STATUS_ORDER[left.status] - MY_PLUGIN_STATUS_ORDER[right.status];
    if (rank !== 0) return rank;
    const leftTime = Date.parse(left.updatedAt);
    const rightTime = Date.parse(right.updatedAt);
    return (Number.isNaN(rightTime) ? 0 : rightTime) - (Number.isNaN(leftTime) ? 0 : leftTime);
  });
}

/** 托管到期时间展示文案；没有或无法解析返回 null。 */
export function hostingExpiresText(
  plugin: Pick<MyPlugin, 'hostingExpiresAt'>,
  locale: string,
  formatDate: (date: Date, locale: string) => string,
): string | null {
  const raw = plugin.hostingExpiresAt;
  if (raw === null || raw === undefined || raw === '') return null;
  const time = Date.parse(raw);
  if (Number.isNaN(time)) return null;
  return formatDate(new Date(time), locale);
}

/** 密码按 UTF-8 字节长度 8..128（与服务端 / 容器规范一致）。 */
export function passwordByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

export function validateMinePassword(
  encrypted: boolean,
  password: string,
  confirm: string,
): 'plugins.mine.passwordInvalid' | 'plugins.mine.passwordMismatch' | null {
  if (!encrypted) return null;
  const bytes = passwordByteLength(password);
  if (bytes < 8 || bytes > 128) return 'plugins.mine.passwordInvalid';
  if (password !== confirm) return 'plugins.mine.passwordMismatch';
  return null;
}

/** 预审失败时展示给用户的原因：core 返回的可读 message 优先（如「不支持选择文件夹」
 *  「包内缺 plugin.json」），缺失或为空时才回落到错误码映射文案（`errorText`）。 */
export function precheckFailureReason(
  code: string | undefined,
  message: string | null | undefined,
  errorCodeText: (code: string | undefined) => string,
): string {
  const text = typeof message === 'string' ? message.trim() : '';
  if (text.length > 0) return text;
  return errorCodeText(code);
}

export interface PrecheckState {
  precheck: PluginsSubmissionPrecheckOutput | null;
  precheckPath: string;
  precheckError: string | null;
}

export function emptyPrecheckState(): PrecheckState {
  return { precheck: null, precheckPath: '', precheckError: null };
}

/** 文件选择框调用面（`window.kepcup.platform.selectFile`，只传允许的扩展名）。 */
export type PluginPackagePicker =
  ((extensions: string[]) => Promise<string | null> | string | null) | undefined;

export interface PrecheckFlowDeps {
  /** 调 core 的 `plugins.submission.precheck`。 */
  callPrecheck: (input: { path: string }) => Promise<PluginsSubmissionPrecheckOutput>;
  /** 本地化文案：非 `.kepcup` 路径时的整句提示。 */
  invalidPackageText: string;
  /** 本地化文案：`预审未通过：{reason}`。 */
  failedText: (reason: string) => string;
  /** 错误码 → 通用文案（`errorText`）；只在 core 未给出具体 message 时兜底。 */
  errorCodeText: (code: string | undefined) => string;
  /** 从 RPC 异常里取错误码与可读 message。 */
  parseError: (caught: unknown) => {
    code: string | undefined;
    message: string | undefined;
  };
}

/**
 * 本地预审一个 `.kepcup` 文件：非 `.kepcup` 路径不开请 core 直接给本地提示；
 * 失败时把 core 的具体原因（不支持文件夹 / 缺 plugin.json / 超 5000 行等）透到界面。
 */
export async function runPluginPackagePrecheck(
  inputPath: string,
  deps: PrecheckFlowDeps,
): Promise<PrecheckState> {
  const filePath = inputPath.trim();
  if (filePath.length === 0) return emptyPrecheckState();
  if (!isPluginPackagePath(filePath)) {
    return { precheck: null, precheckPath: '', precheckError: deps.invalidPackageText };
  }
  try {
    const result = await deps.callPrecheck({ path: filePath });
    return { precheck: result, precheckPath: filePath, precheckError: null };
  } catch (caught) {
    const parsed = deps.parseError(caught);
    const reason = precheckFailureReason(parsed.code, parsed.message, deps.errorCodeText);
    return {
      precheck: null,
      precheckPath: '',
      precheckError: deps.failedText(reason),
    };
  }
}

/**
 * 打开文件选择器选一个 `.kepcup` 插件包（只开放 `.kepcup` 后缀，不允许选文件夹）；
 * 用户取消或环境没有选择器时返回 null。
 */
export async function pickPluginPackageFile(
  selectFile: PluginPackagePicker,
): Promise<string | null> {
  if (selectFile === undefined) return null;
  const picked = await selectFile(['kepcup']);
  return picked === null || picked === undefined ? null : picked;
}

/** README 图片转存调用面（主进程 `connectPlugins.transferReadmeMedia`）。 */
export type ReadmeMediaTransfer = (input: {
  markdown: string;
}) => Promise<ReadmeMediaTransferResult>;

/**
 * 投稿 / 编辑前的 README 图片转存包装：有内容时先转存再执行提交；转存整体失败
 * （IPC 异常等）不阻断投稿，按原文提交。单张失败 / 超上限保留原外链由主进程在
 * 返回结果里体现（warnings / skippedOverLimit）。
 */
export async function withTransferredReadme<T>(
  markdown: string,
  transfer: ReadmeMediaTransfer | null | undefined,
  run: (readmeMarkdown: string) => Promise<T>,
): Promise<{ value: T; transferResult: ReadmeMediaTransferResult | null }> {
  if (transfer === null || transfer === undefined || markdown.trim().length === 0) {
    return { value: await run(markdown), transferResult: null };
  }
  let transferResult: ReadmeMediaTransferResult | null = null;
  let nextMarkdown = markdown;
  try {
    const result = await transfer({ markdown });
    transferResult = result;
    if (typeof result.markdown === 'string') nextMarkdown = result.markdown;
  } catch {
    // 转存整体失败（IPC 异常等）：保留原文继续提交，不阻断投稿。
  }
  return { value: await run(nextMarkdown), transferResult };
}

export type ReadmeMediaReasonKey =
  | 'plugins.mine.mediaReason.blocked'
  | 'plugins.mine.mediaReason.timeout'
  | 'plugins.mine.mediaReason.tooLarge'
  | 'plugins.mine.mediaReason.notImage'
  | 'plugins.mine.mediaReason.uploadFailed'
  | 'plugins.mine.mediaReason.downloadFailed';

export function readmeMediaReasonKey(reason: ReadmeMediaFailureReason): ReadmeMediaReasonKey {
  switch (reason) {
    case 'blocked-address':
      return 'plugins.mine.mediaReason.blocked';
    case 'timeout':
      return 'plugins.mine.mediaReason.timeout';
    case 'too-large':
      return 'plugins.mine.mediaReason.tooLarge';
    case 'not-image':
      return 'plugins.mine.mediaReason.notImage';
    case 'upload-failed':
      return 'plugins.mine.mediaReason.uploadFailed';
    default:
      return 'plugins.mine.mediaReason.downloadFailed';
  }
}

/**
 * 「我的」投稿 / 编辑弹框的打开状态与表单内容分离：
 * 关闭时只把 open 置 false，form 保留到 bits-ui 退场动画结束（`onOpenChangeComplete(false)`）
 * 再清空。否则退场动画期间内容早已卸载，只剩 DialogContent 的 p-4 空壳淡出（看到一帧单行元素）。
 */
export type MineDialogForm =
  { kind: 'submit' } | { kind: 'version'; plugin: MyPlugin } | { kind: 'edit'; plugin: MyPlugin };

export interface MineDialogState {
  open: boolean;
  form: MineDialogForm | null;
}

export function mineDialogInitialState(): MineDialogState {
  return { open: false, form: null };
}

export function mineDialogOpen(form: MineDialogForm): MineDialogState {
  return { open: true, form };
}

/** 请求关闭：只收起弹框，保留 form 供退场动画期间继续渲染。 */
export function mineDialogRequestClose(state: MineDialogState): MineDialogState {
  if (!state.open) return state;
  return { ...state, open: false };
}

/**
 * 退场动画结束（bits-ui `onOpenChangeComplete(false)`）后才清空 form；
 * 若期间已被重新打开（快速关闭再打开），保留新的 form，避免延迟清理覆盖新内容。
 */
export function mineDialogCloseComplete(state: MineDialogState, open: boolean): MineDialogState {
  if (open || state.open || state.form === null) return state;
  return { open: false, form: null };
}

/** 提示里的 URL 截断（过长外链避免 toast 堆满）。 */
export function shortReadmeMediaUrl(url: string, maxLength = 60): string {
  if (url.length <= maxLength) return url;
  return `${url.slice(0, maxLength - 1)}…`;
}
