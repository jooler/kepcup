import { z } from 'zod';

/**
 * 电源控制（docs/design/70-macos-power-helper.md）。
 *
 * 三平台执行后端：
 * - macOS：root LaunchDaemon helper（Unix domain socket，固定白名单命令）；
 * - Windows：系统自带 `shutdown.exe` / `rundll32.exe`（普通用户即可，无需安装与 UAC）；
 * - Linux：systemd-logind（`systemctl --no-ask-password`）+ 可选一次性安装的 polkit
 *   规则（指定本机用户的本地会话免认证，无人值守不弹授权框）。
 *
 * 安全模型：
 * - 唯一开关是设置目录的 user-only 全局开关 `power.enabled` → `powerEnabled`
 *   （默认关闭）。开启即视为用户一次性预授权：运行期执行关机 / 重启 / 休眠不再弹
 *   应用内审批卡，也不触发任何系统授权框（无人值守场景的核心要求）。
 * - 动作白名单固定为 `shutdown / restart / sleep / cancel`，参数只有有界延迟
 *   （0–3600 秒，默认 60 秒）；执行器再次校验并用写死的绝对路径命令直接执行，
 *   不接受任意命令、不经过 shell。
 */

export const POWER_ACTIONS = ['shutdown', 'restart', 'sleep', 'cancel'] as const;
export const powerActionSchema = z.enum(POWER_ACTIONS);
export type PowerAction = z.infer<typeof powerActionSchema>;

/** 延迟上限（秒）。 */
export const POWER_DELAY_MAX_SECONDS = 3600;
/** 默认延迟：给当前 run 收尾与落盘留时间（秒）。 */
export const POWER_DELAY_DEFAULT_SECONDS = 60;

export const powerDelaySecondsSchema = z.number().int().min(0).max(POWER_DELAY_MAX_SECONDS);
export type PowerDelaySeconds = z.infer<typeof powerDelaySecondsSchema>;

/** 待执行的关机 / 重启计划（仅这两种动作支持延迟与取消）。 */
export const powerPendingSchema = z.object({
  action: z.enum(['shutdown', 'restart']),
  /** Unix epoch 毫秒。 */
  executeAt: z.number().int().nonnegative(),
});
export type PowerPending = z.infer<typeof powerPendingSchema>;

/** 主进程 `powerControl.invoke` 入参（core → 端口 B）。 */
export const powerInvokeInputSchema = z.object({
  action: powerActionSchema,
  /** 仅 shutdown / restart 可用；缺省 60。 */
  delaySeconds: powerDelaySecondsSchema.optional(),
});
export type PowerInvokeInput = z.infer<typeof powerInvokeInputSchema>;

/** 主进程 `powerControl.invoke` 出参（成功路径；错误以 AppError 跨 RPC）。 */
export const powerInvokeOutputSchema = z.object({
  action: powerActionSchema,
  /** shutdown / restart / sleep 已受理时存在。 */
  scheduled: z.boolean().optional(),
  delaySeconds: z.number().int().min(0).max(POWER_DELAY_MAX_SECONDS).optional(),
  /** 关机 / 重启的执行时间（epoch 毫秒）。 */
  executeAt: z.number().int().nonnegative().nullable().optional(),
  /** cancel：是否确实取消了一项待执行计划。 */
  cancelled: z.boolean().optional(),
  /** 受理后 helper 报告的待执行计划（无则 null）。 */
  pending: powerPendingSchema.nullable().optional(),
});
export type PowerInvokeOutput = z.infer<typeof powerInvokeOutputSchema>;

/** 电源执行后端标识。 */
export const POWER_BACKENDS = [
  'macos-launchdaemon',
  'windows-shutdown',
  'linux-systemd-logind',
] as const;
export const powerBackendSchema = z.enum(POWER_BACKENDS);
export type PowerBackend = z.infer<typeof powerBackendSchema>;

/** 设置页「电源控制」读取的主机状态（Electron IPC；不展示凭据）。 */
export const powerHostStatusSchema = z.object({
  platform: z.string(),
  /** 当前平台使用的执行后端；未知平台或 systemd 不可用时为 null。 */
  backend: powerBackendSchema.nullable(),
  /** 当前平台是否实现了电源控制（darwin / win32 / linux）。 */
  supported: z.boolean(),
  /** 当前是否可以立即执行电源动作。 */
  available: z.boolean(),
  /** 设置页是否需要/支持一次性安装卸载（macOS helper、Linux polkit 规则；Windows 无需安装）。 */
  installSupported: z.boolean(),
  /** 运行所需资源是否就绪（macOS 打包的 helper；Windows 系统命令；Linux systemd + polkit）。 */
  helperBundled: z.boolean(),
  /**
   * 一次性安装是否完成：macOS helper 文件（plist + 二进制）；Linux polkit 规则文件；
   * Windows 系统命令视为已就绪（恒 true）。
   */
  helperInstalled: z.boolean(),
  /** 后端当前是否就绪：macOS helper 响应 socket；Linux systemd-logind 可用；Windows 系统命令存在。 */
  helperRunning: z.boolean(),
  helperVersion: z.string().nullable(),
  allowedUid: z.number().int().nonnegative(),
  /** macOS helper 的 Unix socket 路径；其它平台为空串。 */
  socketPath: z.string(),
  /** 当前待执行的关机 / 重启计划。 */
  pending: powerPendingSchema.nullable(),
  /** 读取状态时的最近错误 / 不可用原因（正常为 null）。 */
  error: z.string().nullable(),
});
export type PowerHostStatus = z.infer<typeof powerHostStatusSchema>;

export const powerHostErrorSchema = z.object({
  code: z.string(),
  message: z.string(),
});
export type PowerHostError = z.infer<typeof powerHostErrorSchema>;

/** 设置页安装 / 卸载 / 取消等动作的统一结果。 */
export const powerHostActionResultSchema = z.object({
  ok: z.boolean(),
  status: powerHostStatusSchema,
  error: powerHostErrorSchema.nullable(),
});
export type PowerHostActionResult = z.infer<typeof powerHostActionResultSchema>;
