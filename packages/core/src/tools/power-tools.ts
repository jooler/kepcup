import { Type } from 'typebox';
import { AppError } from '@kepcup/shared';
import type { PowerHostRpc } from '../power/facade.js';
import type { RunIdentity, ToolDefinition, ToolResult } from '../agent/types.js';

/**
 * 电源控制工具（docs/design/70-macos-power-helper.md）。
 *
 * 仅在任务 loop 且设置 `powerEnabled`（设置页 user-only 开关）打开时注册：
 * 开关本身是用户的一次性预授权，运行期调用**不会**弹应用内审批卡，也不会
 * 触发任何系统授权 / 密码框（无人值守场景）。动作与参数固定白名单，由主进程
 * 执行器（macOS LaunchDaemon helper / Windows shutdown.exe / Linux systemd-logind）
 * 双侧再校验；执行器或规则未就绪 / 平台不支持时返回结构化错误，引导用户去设置页
 * 安装或说明暂不支持，绝不回退到 sudo / osascript。
 */

export interface PowerToolDeps {
  identity: RunIdentity;
  power: PowerHostRpc;
}

const POWER_ACTIONS = ['shutdown', 'restart', 'sleep', 'cancel'] as const;
type PowerAction = (typeof POWER_ACTIONS)[number];
const MAX_DELAY_SECONDS = 3600;
const DEFAULT_DELAY_SECONDS = 60;

type PowerToolParams = {
  action: PowerAction;
  delay_seconds?: number;
};

function formatLocalTime(epochMs: number): string {
  try {
    return new Date(epochMs).toLocaleString('zh-CN', {
      hour12: false,
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
  } catch {
    return new Date(epochMs).toISOString();
  }
}

function failure(content: string, errorCode: string): ToolResult {
  return { ok: false, content, errorCode, outcome: 'not_started' };
}

function mapPowerFailure(error: unknown): ToolResult {
  if (error instanceof AppError) {
    switch (error.code) {
      case 'POWER_UNSUPPORTED':
        return failure(
          '当前平台暂不支持电源操作：目前支持 macOS、Windows、Linux。不要改用 sudo、shutdown、osascript 或 System Events 等方式尝试。',
          error.code,
        );
      case 'POWER_HELPER_UNAVAILABLE':
        return failure(
          `${error.message} 不要改用 sudo、shutdown、osascript 或 System Events 等回退方式；执行器或授权规则未就绪时只会返回本错误，不会弹窗。`,
          error.code,
        );
      case 'POWER_NOT_CANCELLABLE':
        return failure(`当前待执行计划无法取消：${error.message}`, error.code);
      case 'POWER_UNAVAILABLE':
        return failure(
          '电源控制宿主不可用（需要在 KepCup 桌面端应用里运行任务；服务端 / 远程端点没有电源 helper）。',
          error.code,
        );
      case 'POWER_ALREADY_PENDING':
        return failure(
          `已有待执行的关机 / 重启计划：${error.message} 先调用 power action=cancel 取消，再安排新的操作。`,
          error.code,
        );
      case 'POWER_INVALID_REQUEST':
        return failure(`电源请求无效：${error.message}`, error.code);
      default:
        return failure(`电源操作失败：${error.message}`, error.code || 'POWER_HELPER_ERROR');
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  return failure(`电源操作失败：${message}`, 'POWER_HELPER_ERROR');
}

export function buildPowerTools(deps: PowerToolDeps): ToolDefinition[] {
  const powerTool: ToolDefinition<PowerToolParams> = {
    name: 'power',
    description:
      '操作这台电脑的电源（支持 macOS / Windows / Linux；需要用户先在 设置 › 电源控制 中打开开关；' +
      'macOS 需安装一次电源 helper，Linux 建议安装一次 polkit 规则，Windows 使用系统自带命令无需安装）。' +
      'action：shutdown 关机 / restart 重启 / sleep 立即休眠 / cancel 取消待执行的关机或重启。' +
      'shutdown 与 restart 可带 delay_seconds（整数 0–3600，默认 60 秒），延迟期间当前任务可继续收尾并落盘，可用 action=cancel 取消；' +
      'sleep 不支持 delay_seconds。' +
      '重要：开关开启后执行时不会弹出任何系统授权框或应用内确认框；不要把 sudo、shutdown、osascript、System Events 当作替代方式。' +
      '执行器或授权规则未就绪、或平台不支持时工具会返回明确错误，请把错误里的指引转告用户（去 设置 › 电源控制 检查 / 安装）。' +
      '仅在任务确实结束、可以直接安排电源动作时调用；已安排关机 / 重启后不要重复调用覆盖，需要改期先 cancel。',
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal('shutdown'),
        Type.Literal('restart'),
        Type.Literal('sleep'),
        Type.Literal('cancel'),
      ]),
      delay_seconds: Type.Optional(
        Type.Integer({
          minimum: 0,
          maximum: MAX_DELAY_SECONDS,
          description:
            '仅 shutdown / restart 可用：延迟多少秒后执行（0–3600，默认 60）。延迟给当前任务留出收尾与落盘时间，期间可用 cancel 取消。',
        }),
      ),
    }),
    execute: async (params, ctx) => {
      const action = params.action as unknown;
      if (typeof action !== 'string' || !(POWER_ACTIONS as readonly string[]).includes(action)) {
        return failure(
          'action 必须是 shutdown / restart / sleep / cancel 之一。',
          'POWER_INVALID_REQUEST',
        );
      }
      const powerAction = action as PowerAction;
      const rawDelay = params.delay_seconds;
      if ((powerAction === 'sleep' || powerAction === 'cancel') && rawDelay !== undefined) {
        return failure(
          `${powerAction} 不支持 delay_seconds（只有 shutdown / restart 可以延迟）。`,
          'POWER_INVALID_REQUEST',
        );
      }
      if (
        rawDelay !== undefined &&
        (typeof rawDelay !== 'number' ||
          !Number.isInteger(rawDelay) ||
          rawDelay < 0 ||
          rawDelay > MAX_DELAY_SECONDS)
      ) {
        return failure(
          `delay_seconds 必须是 0–${MAX_DELAY_SECONDS} 的整数。`,
          'POWER_INVALID_REQUEST',
        );
      }
      ctx?.progress?.(
        powerAction === 'shutdown'
          ? '正在安排关机'
          : powerAction === 'restart'
            ? '正在安排重启'
            : powerAction === 'sleep'
              ? '正在请求休眠'
              : '正在取消待执行的电源计划',
      );
      try {
        const output = await deps.power.invoke({
          action: powerAction,
          ...(rawDelay !== undefined ? { delaySeconds: rawDelay } : {}),
        });
        if (powerAction === 'cancel') {
          return {
            ok: true,
            outcome: 'completed',
            content: output.cancelled
              ? '已取消待执行的关机 / 重启计划。'
              : '当前没有待执行的关机 / 重启计划。',
          };
        }
        if (powerAction === 'sleep') {
          return {
            ok: true,
            outcome: 'completed',
            content: '已请求立即休眠这台电脑（不会弹出授权或确认框）。',
          };
        }
        const delay = output.delaySeconds ?? rawDelay ?? DEFAULT_DELAY_SECONDS;
        const executeAt = output.executeAt ?? Date.now() + delay * 1000;
        const verb = powerAction === 'shutdown' ? '关机' : '重启';
        return {
          ok: true,
          outcome: 'completed',
          content:
            `已计划在 ${delay} 秒后${verb}（约 ${formatLocalTime(executeAt)}）。` +
            '计划会在执行器侧独立计时，会先给本次任务留出收尾与落盘时间；期间可用 power action=cancel 取消。' +
            `不要再重复调用 power 覆盖该计划。`,
        };
      } catch (error) {
        return mapPowerFailure(error);
      }
    },
  };
  return [powerTool];
}
