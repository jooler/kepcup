import { describe, expect, it } from 'vitest';
import {
  createTestStack,
  makeBot,
  openDirect,
  sendDrafts,
  step,
  waitFor,
  type MockLlmStep,
  type TestStack,
} from '@kepcup/testkit';

import { rawMain } from '../support/raw-db.js';

/**
 * Bot 独立主体三次复审 P2-3 / P3-3：
 * - 团队多成员部署（CoreServicesOptions.principals）下，无主体 turn 不注入单用户
 *   '' 桶的画像卡与硬约束（profileCardSection / hardConstraintsSection fail-closed）；
 * - 无主体反思不读 '' 桶画像卡 / 不检索他人私有记忆——这条同时验证 start.ts 真的把
 *   principalScoped 透传给了 JobsRunner / 反思循环（缺透传时 '' 卡与私有记忆都会进请求）。
 */

const TEST_ENV = {
  KEPCUP_PROFILE_CURATION_DELAY_MS: '60000',
  KEPCUP_REFLECTION_DEBOUNCE_MS: '0',
};

function emptyReflection() {
  return {
    runSummary: '无新记忆',
    memories: [],
    profileProposals: [],
    wikiSuggestions: [],
    skillSuggestion: null,
  };
}

function scriptReplies(stack: TestStack, mainSteps: MockLlmStep[]): void {
  stack.llm.script('mock-main', [
    ...mainSteps,
    ...Array.from({ length: 8 }, () => step().replyText('好的')),
  ]);
  stack.llm.script(
    'mock-light',
    Array.from({ length: 32 }, () => step().replyJson(emptyReflection())),
  );
}

async function teamStack(): Promise<TestStack> {
  return await createTestStack({
    env: TEST_ENV,
    principals: { describe: (id) => ({ name: `成员 ${id}` }) },
  });
}

describe('团队部署无主体 turn / 反思 fail-closed（P2-3）', () => {
  it('无主体 turn 不注入单用户默认桶画像卡与硬约束，也不注入他人私有约束', async () => {
    const stack = await teamStack();
    try {
      const bot = await makeBot(stack.core, '阿转');
      const memory = stack.core.services.memory!;
      const conversations = stack.core.services.domain!.conversations;
      const store = await memory.storeFor(bot.id);
      await memory.profileStore.setCard('SINGLE_PROFILE_CARD_TEAM_TURN', '');
      await memory.profileStore.insert(
        {
          category: 'boundaries',
          content: 'SINGLE_BOUNDARY_TEAM_TURN',
          source: 'explicit',
          evidence: [],
          contributedBy: null,
          confidence: 1,
        },
        '',
      );
      const convA = (await conversations.openDirect(bot.id, { ownerPrincipalId: 'm_a' }))
        .conversation;
      await store.insert({
        kind: 'fact',
        content: '我对花生过敏 PRIVATE_HARD_TEAM_TURN',
        source: 'explicit',
        evidence: [],
        origin: 'private',
        originConversationId: convA.id,
        sourcePrincipalId: 'm_a',
        confidence: 1,
        sensitivity: 'normal',
      });

      // 团队部署下 owner=null 的直聊：无人类主体（#turnPrincipalOf → null）。
      const convNoPrincipal = await openDirect(stack.core, bot.id);
      const trigger = 'TEAM_NO_PRINCIPAL_TURN_TRIGGER';
      scriptReplies(stack, [
        step()
          .expect((request) => request.lastUserText().includes(trigger))
          .replyText('好的'),
      ]);
      await sendDrafts(stack.core, convNoPrincipal.id, [{ text: trigger }]);
      const request = await waitFor(
        () =>
          stack.llm.requestsFor('mock-main').find((req) => req.lastUserText().includes(trigger)) ??
          null,
        { label: '无主体 turn 请求' },
      );
      const body = JSON.stringify(request.body);
      expect(body).not.toContain('SINGLE_PROFILE_CARD_TEAM_TURN');
      expect(body).not.toContain('SINGLE_BOUNDARY_TEAM_TURN');
      expect(body).not.toContain('PRIVATE_HARD_TEAM_TURN');
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('无主体反思不读单用户默认桶画像卡，且 start.ts 把 principalScoped 透传给了反思循环（P3-3）', async () => {
    const stack = await teamStack();
    try {
      const bot = await makeBot(stack.core, '阿反');
      const memory = stack.core.services.memory!;
      const domain = stack.core.services.domain!;
      await memory.profileStore.setCard('SINGLE_PROFILE_CARD_TEAM_REFLECT', '');
      const conv = await openDirect(stack.core, bot.id);
      const store = await memory.storeFor(bot.id);
      const queryToken = 'inqtokenx';
      await store.insert({
        kind: 'fact',
        content: `${queryToken} SHARED_MEMORY_TEAM_REFLECT`,
        source: 'explicit',
        evidence: [],
        origin: 'private',
        confidence: 1,
        sensitivity: 'normal',
      });
      await store.insert({
        kind: 'fact',
        content: `${queryToken} PRIVATE_MEMORY_TEAM_REFLECT`,
        source: 'explicit',
        evidence: [],
        origin: 'private',
        originConversationId: conv.id,
        sourcePrincipalId: 'm_a',
        confidence: 1,
        sensitivity: 'normal',
      });
      const trigger = `${queryToken} REFLECT_TRIGGER_TEAM_NO_PRINCIPAL`;
      const msg = await domain.messages.append({
        conversationId: conv.id,
        senderType: 'user',
        kind: 'text',
        text: trigger,
      });
      const run = await domain.runs.create({
        botId: bot.id,
        conversationId: conv.id,
        loopType: 'turn',
        triggerReason: 'direct',
        triggerMessageIds: [msg.id],
      });
      await domain.runs.update(run.id, { status: 'completed' });
      scriptReplies(stack, []);
      await memory.registerReflection({
        runId: run.id,
        botId: bot.id,
        conversationId: conv.id,
        triggerMessageIds: [msg.id],
        batchId: null,
        kind: 'task',
      });
      const request = await waitFor(
        () =>
          stack.llm
            .requestsFor('mock-light')
            .find((req) => JSON.stringify(req.body).includes(trigger)) ?? null,
        { label: '无主体反思请求', timeoutMs: 20_000 },
      );
      const body = JSON.stringify(request.body);
      expect(body).not.toContain('SINGLE_PROFILE_CARD_TEAM_REFLECT');
      expect(body).toContain('SHARED_MEMORY_TEAM_REFLECT');
      expect(body).not.toContain('PRIVATE_MEMORY_TEAM_REFLECT');
      // 确保反思 job 确实落库并执行过（而非仅命中其它请求）。
      const jobs = rawMain(stack.core.services)
        .prepare("select status from jobs where type = 'reflection'")
        .all() as Array<{ status: string }>;
      expect(jobs.length).toBeGreaterThan(0);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);
});
