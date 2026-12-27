import { z } from 'zod';

/**
 * 团队目录（跨实例 Bot 发现）：桌面主进程经端口 B `teamDirectory.listBots`
 * 把已连接团队服务器「当前成员可见」的 Bot 名片递给 core，供 `list_bots` 合并。
 *
 * 卡片形状与 `list_bots` 的内部名片（core `BotCardLine`）一致，外加 `source`
 * （来源服务器显示名：用户起的名称，未命名时回退服务器地址）——团队 Bot 的 id
 * 可能与本机 / 其他服务器撞，来源标注让调用方与模型能区分。
 */
export const teamDirectoryBotCardSchema = z.object({
  id: z.string(),
  name: z.string(),
  bio: z.string(),
  expertise: z.string(),
  responsibilities: z.string(),
  butler: z.boolean(),
  /** 来源服务器显示名（已连接的团队服务器）。 */
  source: z.string(),
});
export type TeamDirectoryBotCard = z.infer<typeof teamDirectoryBotCardSchema>;

/** 主进程 `teamDirectory.listBots` 出参（core → 端口 B）。 */
export const teamDirectoryListBotsOutputSchema = z.object({
  bots: z.array(teamDirectoryBotCardSchema),
});
export type TeamDirectoryListBotsOutput = z.infer<typeof teamDirectoryListBotsOutputSchema>;
