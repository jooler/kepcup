/** scripts/build-computer-sidecar.mjs 的类型（electron.vite.config.ts / 测试 import 用；脚本是纯 JS）。 */
export const COMPUTER_SIDECAR_ENTRY: string;
export const COMPUTER_SIDECAR_OUTFILE: string;
export function buildComputerSidecar(options?: {
  appDir?: string;
  outfile?: string;
  define?: Record<string, string>;
  write?: boolean;
}): Promise<{ code: string; outfile: string; inputs: string[] }>;
