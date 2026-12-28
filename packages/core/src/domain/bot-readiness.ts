import type { Bot, BotProfile, Message } from '@kepcup/shared';
import { BOT_SETUP_INTERVIEWING } from './bots.js';

/**
 * 画像是否有效：除名字（和头像）之外至少有一项画像内容（不是空壳）。
 * 字段口径与 shared 的 `isSparseBotProfile` 一致（identity.bio、persona 五项、
 * role 两项、boundaries）。
 *
 * 这里不直接调 `isSparseBotProfile`：运行期传入的可能是未经 zod 解析的形状
 * （旧数据 / 测试替身缺 `identity` / `persona` / `role` / `boundaries` 段或
 * 非字符串字段），按「缺字段即空壳」防御读取，不抛 TypeError；zod 解析过的
 * `BotProfile` 两种写法结果一致（单测锁定口径）。
 */
export function hasValidBotProfile(profile: BotProfile | null | undefined): boolean {
  if (profile === null || profile === undefined || typeof profile !== 'object') return false;
  const raw = profile as {
    identity?: { bio?: unknown } | null;
    persona?: {
      personality?: unknown;
      tone?: unknown;
      style?: unknown;
      values?: unknown;
      sample_dialogues?: unknown;
    } | null;
    role?: { expertise?: unknown; responsibilities?: unknown } | null;
    boundaries?: unknown;
  };
  const texts = [
    raw.identity?.bio,
    raw.persona?.personality,
    raw.persona?.tone,
    raw.persona?.style,
    raw.persona?.values,
    raw.persona?.sample_dialogues,
    raw.role?.expertise,
    raw.role?.responsibilities,
  ];
  const boundaries = Array.isArray(raw.boundaries) ? raw.boundaries : [];
  return [...texts, ...boundaries].some(
    (text) => typeof text === 'string' && text.trim().length > 0,
  );
}

/**
 * Bot 是否可被其他 Bot / 团队端发现、委派、发消息、移交或 @ 提及：
 * 结束访谈的照旧；仍在初始化访谈中的，只要已经产出有效 profile 也同等可用；
 * 只有 interviewing 的空壳占位（访谈尚未产出任何画像）才不可见。
 *
 * 注意：访谈机制本身（setup 工具注册、answerSetupQuestion / answerSetupPath、
 * 访谈提示词、目录闸门）仍以 `setupState === 'interviewing'` 为准，不随此判定改变。
 */
export function isBotDiscoverable(
  bot: Pick<Bot, 'setupState' | 'profile'> | null | undefined,
): boolean {
  if (bot === null || bot === undefined) return false;
  return bot.setupState !== BOT_SETUP_INTERVIEWING || hasValidBotProfile(bot.profile);
}

/**
 * 访谈漏调 `finish_setup` 自动收口的触发消息判定：必须是用户本人直接发出的
 * 文本（普通输入、语音 `origin:'voice'`、访谈 / 提问卡作答 `setupAnswer` /
 * `questionAnswer`），且发送主体与会话归属主体一致（都为空 = 单用户桌面；
 * 缺失时保守判否）。其他 Bot 代发（`origin:'relay'` 或 `relay` 标记）、工作台 /
 * 组件回传、委派消息、头像 Bot 代发虽然 `senderType='user'`，但不属于用户
 * 本人的直聊输入。
 */
export function isSetupAutoFinishTriggerMessage(
  message: Pick<Message, 'senderType' | 'kind' | 'content' | 'senderPrincipalId'>,
  ownerPrincipalId: string | null,
): boolean {
  if (message.senderType !== 'user' || message.kind !== 'text') return false;
  const content = message.content as { origin?: unknown; relay?: unknown };
  if (content.relay !== undefined) return false;
  if (content.origin !== undefined && content.origin !== 'voice') return false;
  return (message.senderPrincipalId ?? null) === ownerPrincipalId;
}
