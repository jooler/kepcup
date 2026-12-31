/**
 * 公用消息输入组件（Composer）的场景配置。
 *
 * Composer 是数字员工对话 / 项目组 / team-server 真人 DM / Connect 真人对话 /
 * 任务直注 / 看板卡片共用的输入组件；不同场景的差异通过场景预设 + 运行时
 * 状态 + 调用方 overrides 三层合成，不各写一套输入框：
 *
 *   1. 场景预设（`SCENE_BUTTON_VISIBILITY`）：某场景默认有没有这个入口；
 *   2. 运行时状态（`runtime`）：权限 / 只读 / 能力 / 在途 / 内容为空等硬约束；
 *   3. 调用方覆盖（`overrides`）：某个场景临时隐藏 / 禁用 / 换提示文案。
 *
 * 合成规则：`visible` 先受场景预设与运行时硬可见性约束，overrides 可最终决定；
 * `disabled` 是「运行时硬禁用 OR 调用方禁用」（调用方不能把只读 / 在途这类硬禁
 * 用重新打开）；`hint` 调用方优先，其次运行时原因。
 */

export type ComposerScene = 'bot' | 'project' | 'team-dm' | 'connect' | 'task-inject';

export type ComposerButtonId = 'attach' | 'emoji' | 'voiceInput' | 'voiceChat' | 'send';

export interface ComposerButtonOverride {
  visible?: boolean;
  disabled?: boolean;
  hint?: string;
}

export type ComposerButtonsOverride = Partial<Record<ComposerButtonId, ComposerButtonOverride>>;

export interface ComposerButtonRuntime {
  /** 运行时硬可见性（缺省 true）。 */
  visible?: boolean;
  /** 运行时硬禁用（只读 / 能力不可用 / 在途等）；overrides 不能解除。 */
  disabled?: boolean;
  hint?: string | null;
}

export type ComposerRuntimeStates = Partial<Record<ComposerButtonId, ComposerButtonRuntime>>;

export interface ResolvedComposerButton {
  visible: boolean;
  disabled: boolean;
  hint: string | null;
}

export type ResolvedComposerButtons = Record<ComposerButtonId, ResolvedComposerButton>;

/**
 * 各场景默认按钮可见性：
 * - `bot`（数字员工私聊 / 群聊）：全开；
 * - `project`（项目组会话）：无语音对话模式（语音模式只属于私聊，与既有行为一致）；
 * - `team-dm`（team-server 真人 DM）：与私聊一致，含语音对话；
 * - `connect`（Connect 真人对话）：语音对话不适用（真人侧是「发语音」经 leadingTools 传在右侧组最前），
 *   语音输入（ASR 转文字）保留；
 * - `task-inject`（任务直注坞）：无语音对话。
 */
export const SCENE_BUTTON_VISIBILITY: Readonly<
  Record<ComposerScene, Readonly<Record<ComposerButtonId, boolean>>>
> = {
  bot: { attach: true, emoji: true, voiceInput: true, voiceChat: true, send: true },
  project: { attach: true, emoji: true, voiceInput: true, voiceChat: false, send: true },
  'team-dm': { attach: true, emoji: true, voiceInput: true, voiceChat: true, send: true },
  connect: { attach: true, emoji: true, voiceInput: true, voiceChat: false, send: true },
  'task-inject': { attach: true, emoji: true, voiceInput: true, voiceChat: false, send: true },
};

export const COMPOSER_BUTTON_IDS: readonly ComposerButtonId[] = [
  'attach',
  'emoji',
  'voiceInput',
  'voiceChat',
  'send',
];

export function resolveComposerButtons(
  scene: ComposerScene,
  runtime: ComposerRuntimeStates = {},
  overrides: ComposerButtonsOverride = {},
): ResolvedComposerButtons {
  const preset = SCENE_BUTTON_VISIBILITY[scene];
  const resolved = {} as ResolvedComposerButtons;
  for (const id of COMPOSER_BUTTON_IDS) {
    const runtimeButton = runtime[id];
    const override = overrides[id];
    const presetVisible = preset[id];
    const runtimeVisible = runtimeButton?.visible ?? true;
    resolved[id] = {
      // 运行时硬可见性为 false（能力缺失 / 当前模式不支持）不能被 override 强行点亮；
      // 场景预设为 false 时调用方仍可按需覆写。
      visible: runtimeVisible && (override?.visible ?? presetVisible),
      disabled: (runtimeButton?.disabled ?? false) || (override?.disabled ?? false),
      hint: override?.hint ?? runtimeButton?.hint ?? null,
    };
  }
  return resolved;
}

/** 按当前运行上下文推导默认场景（调用方也可显式传 `scene` 覆盖）。 */
export function resolveComposerScene(input: {
  injectMode: boolean;
  connectMode: boolean;
  conversationType: string | null;
  source: string | null;
}): ComposerScene {
  if (input.injectMode) return 'task-inject';
  if (input.connectMode) return 'connect';
  if (input.conversationType === 'project') return 'project';
  if (input.conversationType === 'dm' && input.source !== null && input.source !== 'local') {
    return 'team-dm';
  }
  return 'bot';
}
