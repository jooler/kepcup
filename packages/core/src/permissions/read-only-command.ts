import { BUILTIN_PATTERNS, platformOf } from './allowlist.js';
import { matchAllowlistCommand } from './allowlist-match.js';

/**
 * 对话轮只读命令分级（任务派发摩擦③）：判断一条 shell 命令是否"纯只读、
 * 无副作用"。命中内置只读白名单（BUILTIN_PATTERNS，与权限层同一份）且不含
 * 管道写入 / 重定向写 / 命令替换 / 变量展开 / 危险参数（find -exec、
 * git branch -D 等）才算只读。
 *
 * 判据复用 `matchAllowlistCommand`，所以语义与「只读命令白名单」完全一致：
 * 宁可漏判（判成非只读 → 拉任务）也不误判（把写入命令当只读放行）。
 * 路径可达性交给沙箱策略判定（read-wide + denyRead），这里只关心"命令本身
 * 是否只读"，因此 `isPathAllowed` 恒为 true。
 *
 * 对话轮据此把「只读查询」与「写操作」分开：只读命令在轮内直接跑，其余仍
 * 走 delegate_task / 拉任务，不再一刀切全部排队。
 */
export async function isReadOnlyCommand(
  command: string,
  osPlatform: string = process.platform,
): Promise<boolean> {
  const platform = platformOf(osPlatform);
  return (
    await matchAllowlistCommand(command, {
      platform,
      entries: BUILTIN_PATTERNS[platform],
      isPathAllowed: async () => true,
    })
  ).exempt;
}
