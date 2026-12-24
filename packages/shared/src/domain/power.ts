import { z } from 'zod';

/**
 * 电源控制（macOS 特权 LaunchDaemon helper，docs/design/70-macos-power-helper.md）。
 *
 * 安全模型：
 * - 唯一开关是设置目录的 user-only 全局开关 `power.enabled` → `powerEnabled`
 *   （默认关闭）。开启即视为用户一次性预授权：运行期执行关机 / 重启 / 休眠不再弹
 *   应用内审批卡，也不触发任何系统授权框（无人值守场景的核心要求）。
 * - 动作白名单固定为 `shutdown / restart / sleep / cancel`，参数只有有界延迟
 *   （0–3600 秒，默认 60 秒）；helper 侧再次校验并用写死的绝对路径命令直接执行，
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

/** 设置页「电源控制」读取的主机状态（Electron IPC；不展示凭据）。 */
export const powerHostStatusSchema = z.object({
  platform: z.string(),
  /** 当前平台是否实现了电源 helper（目前仅 darwin）。 */
  supported: z.boolean(),
  /** 应用资源里是否带有 helper 可执行文件。 */
  helperBundled: z.boolean(),
  /** 安装文件（plist + 二进制）是否就位。 */
  helperInstalled: z.boolean(),
  /** helper 是否正在响应 socket 请求。 */
  helperRunning: z.boolean(),
  helperVersion: z.string().nullable(),
  allowedUid: z.number().int().nonnegative(),
  socketPath: z.string(),
  /** 当前待执行的关机 / 重启计划。 */
  pending: powerPendingSchema.nullable(),
  /** 读取状态时的最近错误（不可达 / 未安装等；正常为 null）。 */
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
