import type { REAL_BROWSER_RPC_METHODS } from '@kepcup/shared';
import {
  browserActionOutputSchema,
  browserClickInputSchema,
  browserClearBotDataInputSchema,
  browserClearProfileDataInputSchema,
  browserCloseBotPagesInputSchema,
  browserCloseInputSchema,
  browserEnsurePageOutputSchema,
  browserNavigateInputSchema,
  browserNavigateOutputSchema,
  browserPairInputSchema,
  browserPressInputSchema,
  browserScreenshotOutputSchema,
  browserScrollInputSchema,
  browserSetNetworkContextInputSchema,
  browserSnapshotOutputSchema,
  browserTypeInputSchema,
  okOutputSchema,
  realBrowserCreatePairingInputSchema,
  realBrowserCreatePairingOutputSchema,
  realBrowserEnsurePageInputSchema,
  realBrowserEnsureStartedInputSchema,
  realBrowserEnsureStartedOutputSchema,
  realBrowserRelayStatusInputSchema,
  realBrowserRelayStatusOutputSchema,
  realBrowserResetPairingInputSchema,
  realBrowserResetPairingOutputSchema,
  browserClearBotBrowserDataInputSchema,
  type RpcMethodSpec,
} from '@kepcup/shared';
import type { RealBrowserHost } from './real-browser-host';

/**
 * 真实浏览器可选驱动的端口 B（main 进程）方法表：与 `browserMethodSpecs` 同形，
 * 走 `realBrowser.*` 独立方法名（core 按设置路由）；返回类型按 shared 的
 * `REAL_BROWSER_RPC_METHODS` 注册表键控，漏写或拼错即编译失败。
 */
export function realBrowserMethodSpecs(
  host: RealBrowserHost,
): Record<(typeof REAL_BROWSER_RPC_METHODS)[number], RpcMethodSpec> {
  return {
    'realBrowser.ensurePage': {
      input: realBrowserEnsurePageInputSchema,
      output: browserEnsurePageOutputSchema,
      handle: (input) => Promise.resolve(host.ensurePage(input as never)),
    },
    'realBrowser.navigate': {
      input: browserNavigateInputSchema,
      output: browserNavigateOutputSchema,
      handle: (input) => host.navigate(input as never),
    },
    'realBrowser.snapshot': {
      input: browserPairInputSchema,
      output: browserSnapshotOutputSchema,
      handle: (input) => host.snapshot(input as never),
    },
    'realBrowser.click': {
      input: browserClickInputSchema,
      output: browserActionOutputSchema,
      handle: (input) => host.click(input as never),
    },
    'realBrowser.type': {
      input: browserTypeInputSchema,
      output: browserActionOutputSchema,
      handle: (input) => host.type(input as never),
    },
    'realBrowser.press': {
      input: browserPressInputSchema,
      output: browserActionOutputSchema,
      handle: (input) => host.press(input as never),
    },
    'realBrowser.scroll': {
      input: browserScrollInputSchema,
      output: browserActionOutputSchema,
      handle: (input) => host.scroll(input as never),
    },
    'realBrowser.screenshot': {
      input: browserPairInputSchema,
      output: browserScreenshotOutputSchema,
      handle: (input) => host.screenshot(input as never),
    },
    'realBrowser.back': {
      input: browserPairInputSchema,
      output: browserActionOutputSchema,
      handle: (input) => host.back(input as never),
    },
    'realBrowser.close': {
      input: browserCloseInputSchema,
      output: okOutputSchema,
      handle: (input) => host.close(input as never),
    },
    'realBrowser.setNetworkContext': {
      input: browserSetNetworkContextInputSchema,
      output: okOutputSchema,
      handle: (input) => Promise.resolve(host.setNetworkContext(input as never)),
    },
    'realBrowser.clearBotData': {
      input: browserClearBotDataInputSchema,
      output: okOutputSchema,
      handle: (input) => host.clearBotData(input as never),
    },
    'realBrowser.closeBotPages': {
      input: browserCloseBotPagesInputSchema,
      output: okOutputSchema,
      handle: (input) => host.closeBotPages(input as never),
    },
    'realBrowser.clearProfileData': {
      input: browserClearProfileDataInputSchema,
      output: okOutputSchema,
      handle: (input) => host.clearProfileData(input as never),
    },
    'realBrowser.clearBotBrowserData': {
      input: browserClearBotBrowserDataInputSchema,
      output: okOutputSchema,
      handle: (input) => host.clearBotBrowserData(input as never),
    },
    'realBrowser.relayStatus': {
      input: realBrowserRelayStatusInputSchema,
      output: realBrowserRelayStatusOutputSchema,
      handle: () => host.relayStatus(),
    },
    'realBrowser.createPairing': {
      input: realBrowserCreatePairingInputSchema,
      output: realBrowserCreatePairingOutputSchema,
      handle: () => host.createPairing(),
    },
    'realBrowser.resetPairing': {
      input: realBrowserResetPairingInputSchema,
      output: realBrowserResetPairingOutputSchema,
      handle: () => host.resetPairing(),
    },
    'realBrowser.ensureStarted': {
      input: realBrowserEnsureStartedInputSchema,
      output: realBrowserEnsureStartedOutputSchema,
      handle: () => host.ensureStarted(),
    },
  };
}
