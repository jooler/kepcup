import type { z } from 'zod';
import {
  PRESENT_REPORTS_DEFAULT_LIMIT,
  presentListReportsInputSchema,
  presentListReportsOutputSchema,
} from '@kepcup/shared';
import type { CoreServices } from '../start.js';
import { currentCaller } from './caller.js';
import type { RpcMethodSpec } from './server.js';

function method<I extends z.ZodType, O extends z.ZodType>(
  input: I,
  output: O,
  handle: (value: z.infer<I>) => Promise<z.infer<O>>,
): RpcMethodSpec {
  return { input, output, handle: handle as (value: unknown) => Promise<unknown> };
}

/**
 * 右栏「产物 → 报告」（2027-01-01）：Bot 在对话里用 `present` 工具发出的 report 展示卡。
 * `present.listReports` 按发卡 Bot（`present.botId`）时间倒序列出（新在前），带键集
 * 分页与总数；带调用主体时只返回主体可见的会话（本机单用户无主体 = 全库）。团队部署
 * 由 team-server 策略 deny（仅桌面本机）。
 */
export function bindPresentMethods(services: CoreServices): {
  app: Record<string, RpcMethodSpec>;
} {
  return {
    app: {
      'present.listReports': method(
        presentListReportsInputSchema,
        presentListReportsOutputSchema,
        async (input) => {
          const domain = services.domain!;
          const principalId = currentCaller()?.principalId ?? null;
          let conversationIds: string[] | null = null;
          if (principalId !== null) {
            const visible = await domain.conversations.listForPrincipal(principalId, {
              visibleOnly: true,
            });
            const pairs = await domain.conversations.listPairs(principalId);
            conversationIds = [
              ...new Set([...visible.map((c) => c.id), ...pairs.map((c) => c.id)]),
            ];
          }
          const result = await domain.messages.listPresentReports(input.botId, {
            limit: input.limit ?? PRESENT_REPORTS_DEFAULT_LIMIT,
            ...(input.before !== undefined ? { before: input.before } : {}),
            conversationIds,
          });
          return {
            reports: result.reports.map((record) => ({
              messageId: record.messageId,
              messageSeq: record.messageSeq,
              conversationId: record.conversationId,
              conversationTitle: record.conversationTitle,
              createdAt: record.createdAt,
              report: record.report,
            })),
            total: result.total,
            hasMore: result.hasMore,
          };
        },
      ),
    },
  };
}
