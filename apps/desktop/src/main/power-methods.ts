import type { POWER_CONTROL_RPC_METHODS } from '@kepcup/shared';
import {
  powerInvokeInputSchema,
  powerInvokeOutputSchema,
  type PowerInvokeInput,
  type RpcMethodSpec,
} from '@kepcup/shared';
import type { PowerHost } from './power/power-host';

/**
 * Port B server side（docs/design/70-macos-power-helper.md）：core 的 `power`
 * 工具经 `powerControl.invoke` 调主进程执行白名单电源动作。设置页的状态 /
 * 安装 / 卸载走 IPC（不经 core）。
 *
 * 返回类型按 shared 的 POWER_CONTROL_RPC_METHODS 键控：漏写或拼错即编译失败。
 */
export function powerControlMethodSpecs(
  host: PowerHost,
): Record<(typeof POWER_CONTROL_RPC_METHODS)[number], RpcMethodSpec> {
  return {
    'powerControl.invoke': {
      input: powerInvokeInputSchema,
      output: powerInvokeOutputSchema,
      handle: (input) => host.invoke(input as PowerInvokeInput),
    },
  };
}
