import { isSparseBotProfile, type Bot, type BotProfile } from '@kepcup/shared';
import { BOT_SETUP_INTERVIEWING } from './bots.js';

/**
 * 画像是否有效：除名字（和头像）之外至少有一项画像内容（不是空壳）。
 * 与 shared 的 `isSparseBotProfile` 同一口径。
 */
export function hasValidBotProfile(profile: BotProfile): boolean {
  return !isSparseBotProfile(profile);
}

/**
 * Bot 是否可被其他 Bot / 团队端发现、委派、发消息、移交或 @ 提及：
 * 结束访谈的照旧；仍在初始化访谈中的，只要已经产出有效 profile 也同等可用；
 * 只有 interviewing 的空壳占位（访谈尚未产出任何画像）才不可见。
 *
 * 注意：访谈机制本身（setup 工具注册、answerSetupQuestion / answerSetupPath、
 * 访谈提示词、目录闸门）仍以 `setupState === 'interviewing'` 为准，不随此判定改变。
 */
export function isBotDiscoverable(bot: Pick<Bot, 'setupState' | 'profile'>): boolean {
  return bot.setupState !== BOT_SETUP_INTERVIEWING || hasValidBotProfile(bot.profile);
}
