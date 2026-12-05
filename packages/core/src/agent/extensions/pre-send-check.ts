import type { InlineExtension } from '@earendil-works/pi-coding-agent';
import { buildUserMessageContent } from '../user-message-content.js';
import type { KepcupRunWiring } from './wiring.js';

/**
 * D147 P1（todo/bot-speech-model.md §3.4）：发前必检新消息。
 *
 * 对话轮最终回复落地前（`turn_end` 且本消息以 `stop` 结束、未因 `skip_reply`
 * 终止、且轮数与 run 状态仍允许继续下一轮），同步检查同一邮箱内是否有可合并的
 * 新用户消息 / 编辑 / 同 episode `bot_mention`。若有则吸收并附加一条隐藏的
 * `custom_message`（Pi 将其转为 user 角色继续请求），本轮刚生成的草稿不会发出。
 */
export function preSendCheckExtension(wiring: KepcupRunWiring): InlineExtension {
  const check = wiring.spec.beforeSendCheck;
  return {
    name: 'kepcup-pre-send-check',
    hidden: true,
    factory: (pi) => {
      if (check === undefined) return;
      pi.on('turn_end', async (event) => {
        if (event.outcome !== 'completed') return undefined;
        if (wiring.isTerminated() || !wiring.canContinueTurn()) return undefined;
        const msg = event.message as { role?: string; stopReason?: string };
        if (msg.role !== 'assistant' || msg.stopReason !== 'stop') return undefined;
        const absorbed = await check();
        if (absorbed === null) return undefined;
        return {
          entries: [
            {
              type: 'custom_message',
              customType: 'kepcup-pre-send-check',
              content: buildUserMessageContent(
                absorbed.content,
                absorbed.images,
                wiring.acceptsImages.current,
              ),
              display: false,
            },
          ],
          continue: true,
        };
      });
    },
  };
}
