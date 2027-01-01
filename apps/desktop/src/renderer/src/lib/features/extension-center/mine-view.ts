import type { PluginSubmissionDraft, PluginSubmissionDraftStatus } from '@kepcup/shared';
import type { MyPlugin } from '../connect-account/platform-connect-plugins';
import {
  isPluginPackagePath,
  type ReadmeMediaFailureReason,
  type ReadmeMediaTransferResult,
} from '@kepcup/shared';
import { isPendingReview, sortDrafts, type ReviewTransition } from './mine-tabs';

/** 投稿只接受已打包好的 `.kepcup` 插件包文件（不允许选择文件夹）；与 core 预审共用同一判定。 */
export { isPluginPackagePath };

/**
 * 「设置 → KepCup Connect → 我的插件」的纯视图逻辑（设计 72 §7 第 2 条；原扩展中心
 * 「我的」tab，2027-01-01 迁入 Connect 设置）：状态标签、可用动作、
 * 排序、托管到期时间格式化、投稿表单校验与本地待投稿条目的增删合并。组件只负责界面
 * 状态，判断都在这里，便于单测。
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

/**
 * 有可撤回的待审内容即可撤回（Connect `WithdrawSubmission` 按待审审核单判定）：
 * 新投稿 `pending_review`，以及已上架 / 已下架插件带着 `pendingVersion` 的在审新版本。
 */
export function canWithdrawMyPlugin(plugin: Pick<MyPlugin, 'status' | 'pendingVersion'>): boolean {
  return isPendingReview(plugin);
}

/** 仅已上架插件可自主下架（设计 72 §3.2 / §6.5）。 */
export function canUnpublishMyPlugin(plugin: Pick<MyPlugin, 'status'>): boolean {
  return plugin.status === 'published';
}

/** 已有插件可投稿新版本：有已发布版本且当前没有待审内容（不可为被拒绝 / 已销毁 / 审核中）。 */
export function canSubmitVersionFor(
  plugin: Pick<MyPlugin, 'status' | 'latestVersion' | 'pendingVersion'>,
): boolean {
  if (plugin.status !== 'published' && plugin.status !== 'unpublished') return false;
  if (isPendingReview(plugin)) return false;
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

// --- 本地待投稿条目（「待投稿」页签 / 详情页） ---------------------------------------

export function draftStatusLabelKey(
  status: PluginSubmissionDraftStatus,
): `plugins.mine.draftStatus.${PluginSubmissionDraftStatus}` {
  return `plugins.mine.draftStatus.${status}`;
}

/** 卡片 / 详情标题：预审拿到 manifest 后用插件名，否则用所选文件名。 */
export function draftTitle(draft: Pick<PluginSubmissionDraft, 'fileName' | 'precheck'>): string {
  return draft.precheck?.name ?? draft.fileName;
}

/** 预审通过且信息齐全（新插件；或版本投稿有目标插件）才可提交审核。 */
export function canSubmitDraft(draft: PluginSubmissionDraft): boolean {
  if (draft.status !== 'passed' || draft.precheck === null) return false;
  if (draft.kind === 'version') return draft.targetPluginId !== null;
  return true;
}

/**
 * 「投稿新插件」的插件 ID 是否已在服务端存在：`SubmitPlugin` 对已存在的插件 ID
 * （含已上架 / 审核中 / 失败 / 已撤回的 rejected 行）一律拒绝，必须走新版本投稿 / 失败重投。
 * 在本地预审通过后即可提示，不必等到上传后报服务端错误。
 */
export function newPluginIdTaken(
  draft: Pick<PluginSubmissionDraft, 'kind' | 'precheck'>,
  remote: readonly Pick<MyPlugin, 'id'>[],
): boolean {
  if (draft.kind !== 'new' || draft.precheck === null) return false;
  const pluginId = draft.precheck.pluginId;
  return remote.some((plugin) => plugin.id === pluginId);
}

/** 本地待投稿详情页的按钮可见性（纯函数，便于单测）：提交 / 重选文件 / 重试预审 / 删除。 */
export interface DraftDetailActions {
  submit: boolean;
  reselect: boolean;
  retryPrecheck: boolean;
  remove: boolean;
}

export function draftDetailActions(
  draft: Pick<PluginSubmissionDraft, 'status'>,
): DraftDetailActions {
  switch (draft.status) {
    case 'passed':
      return { submit: true, reselect: true, retryPrecheck: false, remove: true };
    case 'failed':
      return { submit: false, reselect: true, retryPrecheck: true, remove: true };
    default:
      return { submit: false, reselect: false, retryPrecheck: false, remove: true };
  }
}

/**
 * 把 `plugins.submission.draft` 事件合并进本地列表：draft=null 表示条目被删除；
 * 否则按 id 替换 / 新增并按 createdAt 倒序重排（新的在前）。
 */
export function applyDraftEvent(
  drafts: readonly PluginSubmissionDraft[],
  payload: { id: string; draft: PluginSubmissionDraft | null },
): PluginSubmissionDraft[] {
  if (payload.draft === null) return drafts.filter((draft) => draft.id !== payload.id);
  const incoming = payload.draft;
  return sortDrafts([incoming, ...drafts.filter((draft) => draft.id !== incoming.id)]);
}

export function upsertDraft(
  drafts: readonly PluginSubmissionDraft[],
  draft: PluginSubmissionDraft,
): PluginSubmissionDraft[] {
  return applyDraftEvent(drafts, { id: draft.id, draft });
}

export function removeDraftFromList(
  drafts: readonly PluginSubmissionDraft[],
  id: string,
): PluginSubmissionDraft[] {
  return drafts.filter((draft) => draft.id !== id);
}

export type ReviewTransitionToastKey =
  | 'plugins.mine.reviewApproved'
  | 'plugins.mine.reviewRejected'
  | 'plugins.mine.reviewVersionApproved'
  | 'plugins.mine.reviewVersionRejected';

/** 审核结果迁移对应的提示文案 key（通过用 success toast，未通过用 error toast）。 */
export function reviewTransitionToastKey(transition: ReviewTransition): ReviewTransitionToastKey {
  switch (transition) {
    case 'approved-new':
      return 'plugins.mine.reviewApproved';
    case 'rejected-new':
      return 'plugins.mine.reviewRejected';
    case 'approved-version':
      return 'plugins.mine.reviewVersionApproved';
    default:
      return 'plugins.mine.reviewVersionRejected';
  }
}

export function reviewTransitionApproved(transition: ReviewTransition): boolean {
  return transition === 'approved-new' || transition === 'approved-version';
}

/** `plugins.submission.drafts.start` 的入参（新投稿 / 新版本 / 重新选择文件）。 */
export interface DraftStartInput {
  id?: string;
  kind: 'new' | 'version';
  path: string;
  targetPluginId?: string;
  minVersionExclusive?: string;
}

/** 「投稿新插件」选中文件后的入参：本地新建 `new` 条目。 */
export function newSubmissionStartInput(path: string): DraftStartInput {
  return { kind: 'new', path };
}

/**
 * 「投稿新版本」/ 失败条目「重新选择文件」的入参：绑定目标插件与已有最新版本，
 * 预审通过后本地先校验包内 pluginId 与版本号（必须大于 latestVersion）。
 */
export function versionSubmissionStartInput(
  path: string,
  plugin: Pick<MyPlugin, 'id' | 'latestVersion'>,
): DraftStartInput {
  return {
    kind: 'version',
    path,
    targetPluginId: plugin.id,
    ...(plugin.latestVersion !== null ? { minVersionExclusive: plugin.latestVersion } : {}),
  };
}

/** 在已有待投稿条目上重新选择文件（保留条目 id / 类型 / 目标插件，替换路径并重跑预审）。 */
export function reselectDraftStartInput(
  draft: Pick<PluginSubmissionDraft, 'id' | 'kind' | 'targetPluginId' | 'minVersionExclusive'>,
  path: string,
): DraftStartInput {
  if (draft.kind === 'version') {
    return {
      id: draft.id,
      kind: 'version',
      path,
      ...(draft.targetPluginId !== null ? { targetPluginId: draft.targetPluginId } : {}),
      ...(draft.minVersionExclusive !== null
        ? { minVersionExclusive: draft.minVersionExclusive }
        : {}),
    };
  }
  return { id: draft.id, kind: 'new', path };
}

/** 远端详情页（已上架 / 审核中 / 失败）里的动作是否要等认证就绪（本地待投稿除外）。 */
export function canSubmitDraftNow(
  draft: PluginSubmissionDraft,
  auth: 'loading' | 'signed-out' | 'ready' | 'unavailable',
): boolean {
  return auth === 'ready' && canSubmitDraft(draft);
}

/**
 * 打开文件选择器选一个 `.kepcup` 插件包（只开放 `.kepcup` 后缀，不允许选文件夹）；
 * 用户取消或环境没有选择器时返回 null。
 */
export async function pickPluginPackageFile(
  selectFile: ((extensions: string[]) => Promise<string | null> | string | null) | undefined,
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
 * 「我的」详情弹框（本地待投稿条目详情 / 服务端插件详情 / 编辑插件信息）的打开状态与
 * 内容分离：关闭时只把 open 置 false，view 保留到 bits-ui 退场动画结束
 * （`onOpenChangeComplete(false)`）再清空。否则退场动画期间内容早已卸载，只剩
 * DialogContent 的 p-4 空壳淡出（看到一帧单行元素）。
 */
export type MineDialogForm =
  | { kind: 'draft'; draftId: string }
  | { kind: 'remote'; pluginId: string }
  | { kind: 'edit'; plugin: MyPlugin };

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
