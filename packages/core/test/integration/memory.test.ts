import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createTestStack,
  listMessages,
  makeBot,
  mockEmbedding,
  openDirect,
  sendDrafts,
  step,
  waitFor,
  waitForEvent,
} from '@kepcup/testkit';
import type { Bot, Run } from '@kepcup/shared';
import type { CoreHarness } from '@kepcup/core';

import { rawMain, rawRuns } from '../support/raw-db.js';

const TEST_ENV = {
  KEPCUP_PROFILE_CURATION_DELAY_MS: '50',
  KEPCUP_REFLECTION_DEBOUNCE_MS: '0',
};

/**
 * 真正注入的 `<user_profile>` 段（标签后紧跟换行）。平台规则的画像查询引导文本
 * 里也写着 `<user_profile>`（73cc2e0a），裸子串会把规则文本当成注入段定位到错
 * 的请求；序列化后的换行是 `\n` 两个字符，故按它区分。
 */
function hasProfileSection(req: { body: { messages?: unknown } }): boolean {
  return JSON.stringify(req.body.messages ?? []).includes('<user_profile>\\n');
}

function emptyReflection() {
  return {
    runSummary: '无新记忆',
    memories: [],
    profileProposals: [],
    wikiSuggestions: [],
    skillSuggestion: null,
  };
}

async function listMemoryItems(core: CoreHarness, botId: string) {
  const result = (await core.rpc.call('memory.list', { botId })) as {
    items: Array<{
      id: string;
      kind: string;
      content: string;
      status: string;
      dueAt: number | null;
    }>;
  };
  return result.items;
}

async function listProfileItems(core: CoreHarness) {
  const result = (await core.rpc.call('profile.list')) as {
    items: Array<{
      id: string;
      content: string;
      contributedBy: string | null;
      category: string;
      evidence: Array<{ messageId: string | null; conversationId: string | null }>;
    }>;
  };
  return result.items;
}

async function getCard(core: CoreHarness) {
  return (await core.rpc.call('profile.card')) as {
    card: { content: string | null; compiledAt: number | null };
  };
}

/**
 * cardIsStale 按毫秒比较 max(updated_at) > compiled_at：紧随 setCard 的写入若
 * 落在同一毫秒会被判为不陈旧、跳过重编译（偶发 flake）。关键写入前等墙钟
 * 越过卡片编译时间，消除同毫秒边界。
 */
async function waitPastMs(ms: number): Promise<void> {
  while (Date.now() <= ms) await new Promise((resolve) => setTimeout(resolve, 1));
}

async function completedRun(core: CoreHarness, conversationId: string): Promise<Run> {
  return waitFor(
    async () => {
      const result = (await core.rpc.call('runs.list', { conversationId, limit: 20 })) as {
        runs: Run[];
      };
      return (
        result.runs.find((run) => run.status === 'completed' && run.loopType === 'turn') ?? null
      );
    },
    { label: 'completed response run' },
  );
}

async function waitForRunnableJobsSettled(core: CoreHarness, timeoutMs = 15_000): Promise<void> {
  await waitFor(
    async () => {
      const runnable = (await rawMain(core.services)
        .prepare(
          "select count(*) as n from jobs where status in ('pending','running') and run_after <= ? and type not in ('wiki_suggestion','skill_suggestion')",
        )
        .get(Date.now() + 1000)) as { n: number };
      const active = (await rawRuns(core.services)
        .prepare(
          "select count(*) as n from runs where status in ('queued','running','waiting_approval','waiting_lease')",
        )
        .get()) as { n: number };
      return runnable.n === 0 && active.n === 0 ? true : null;
    },
    { timeoutMs, intervalMs: 50, label: 'background jobs to settle' },
  );
}

describe('P07 记忆与画像（集成）', () => {
  it('用户说“记住我下周三要交报告”→ remember 写入承诺，下一次执行的 <my_state> 中出现', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿忆');
      const conv = await openDirect(stack.core, bot.id);
      const dueAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();

      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('记住'))
          .replyToolCall('remember', {
            content: '下周三之前提交周报',
            kind: 'commitment',
            due_at: dueAt,
          }),
        step().replyText('好的，我记住了'),
      ]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);

      await sendDrafts(stack.core, conv.id, [{ text: '记住我下周三要交报告' }]);
      await completedRun(stack.core, conv.id);

      const items = await listMemoryItems(stack.core, bot.id);
      const commitment = items.find((item) => item.kind === 'commitment');
      expect(commitment).toBeDefined();
      expect(commitment!.content).toContain('周报');
      expect(commitment!.dueAt).not.toBeNull();
      expect(commitment!.status).toBe('active');

      stack.llm.script('mock-main', [step().replyText('在的')]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '在吗' }]);
      await waitFor(
        () =>
          stack.llm
            .requestsFor('mock-main')
            .some((req) => JSON.stringify(req.body).includes('<my_state>'))
            ? true
            : null,
        { label: 'my_state injection' },
      );
      const injected = stack.llm
        .requestsFor('mock-main')
        .find((req) => JSON.stringify(req.body).includes('<my_state>'));
      expect(JSON.stringify(injected?.body)).toContain('周报');
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('两个 Bot 同时产生画像提案 → 一次整理合并处理，卡片更新且另一个 Bot 可见', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const botA = await makeBot(stack.core, '阿甲');
      const botB = await makeBot(stack.core, '阿乙');
      const convA = await openDirect(stack.core, botA.id);
      const convB = await openDirect(stack.core, botB.id);

      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('简洁'))
          .replyToolCall('remember', {
            content: '用户偏好简洁的回复',
            kind: 'preference',
          }),
        step().replyText('好的'),
        step()
          .expect((req) => req.lastUserText().includes('工程师'))
          .replyToolCall('remember', {
            content: '用户是后端工程师',
            kind: 'fact',
          }),
        step().replyText('好的'),
      ]);
      stack.llm.script('mock-light', [
        step().replyJson(emptyReflection()),
        step().replyJson(emptyReflection()),
      ]);

      await sendDrafts(stack.core, convA.id, [{ text: '记住：我偏好简洁回复' }]);
      await completedRun(stack.core, convA.id);
      await sendDrafts(stack.core, convB.id, [{ text: '记住：我是工程师' }]);
      await completedRun(stack.core, convB.id);
      // 两个提案 pending（延迟整理在本测试中被冻结在 60s 后）。
      const proposals = await waitFor(
        async () => {
          const pending = await stack.core.services.memory!.profileStore.pendingProposals();
          return pending.length === 2 ? pending : null;
        },
        { label: 'two pending proposals' },
      );
      const first = proposals.find(
        (p) => (p.payload as { content?: string }).content === '用户偏好简洁的回复',
      )!;
      const second = proposals.find(
        (p) => (p.payload as { content?: string }).content === '用户是后端工程师',
      )!;
      // 脚本就绪后立即触发整理（真实链路：同一 dedupe 键的 profile_curation 任务）。
      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('<pending_proposals>'))
          .replyJson({
            operations: [
              {
                op: 'add',
                proposalId: first.id,
                category: 'communication',
                content: '用户偏好简洁的回复',
              },
              { op: 'add', proposalId: second.id, category: 'work', content: '用户是后端工程师' },
            ],
            card: '画像卡片：后端工程师，偏好简洁回复',
          }),
      ]);
      stack.core.services.memory!.scheduleCuration(true);
      await waitForRunnableJobsSettled(stack.core);

      const items = await listProfileItems(stack.core);
      expect(items.map((item) => item.content).sort()).toEqual(
        ['用户偏好简洁的回复', '用户是后端工程师'].sort(),
      );
      // 证据的 conversationId 回填自消息（BR-P07-010，不是恒 null）。
      const byContent = new Map(items.map((item) => [item.content, item] as const));
      for (const [content, conversation] of [
        ['用户偏好简洁的回复', convA.id],
        ['用户是后端工程师', convB.id],
      ] as const) {
        const item = byContent.get(content)!;
        expect(item.contributedBy).toBeTruthy();
        expect(item.evidence.length).toBeGreaterThan(0);
        expect(item.evidence.every((e) => e.conversationId === conversation)).toBe(true);
      }
      const contributors = new Set(items.map((item) => item.contributedBy));
      expect(contributors.has(botA.id)).toBe(true);
      expect(contributors.has(botB.id)).toBe(true);
      expect((await getCard(stack.core)).card.content).toContain('后端工程师');

      // 另一个 Bot（阿乙）的下一次执行中可以看到画像卡片。
      stack.llm.script('mock-main', [step().replyText('好')]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, convB.id, [{ text: '在忙吗' }]);
      await waitFor(
        () => (stack.llm.requestsFor('mock-main').some(hasProfileSection) ? true : null),
        { label: 'user_profile injection' },
      );
      const injected = stack.llm.requestsFor('mock-main').find(hasProfileSection);
      expect(JSON.stringify(injected?.body)).toContain('画像卡片：后端工程师');
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('forget 画像条目 → 立即整理后不再出现在卡片中', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿忘');
      const conv = await openDirect(stack.core, bot.id);
      // 种子：直接经画像存储（整理任务的同一写入函数）建一条 active 条目。
      const memory = stack.core.services.memory!;
      const item = await memory.profileStore.insert({
        category: 'work',
        content: '用户在做记忆系统',
        source: 'inferred',
        evidence: [],
        contributedBy: bot.id,
        confidence: 0.9,
      });
      await memory.profileStore.setCard('画像卡片：在做记忆系统');

      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('忘掉'))
          .replyToolCall('forget', {
            item_ids: [item.id],
          }),
        step().replyText('好的，已忘掉'),
        step()
          .expect((req) => req.lastUserText().includes('<pending_proposals>'))
          .replyJson({
            operations: [],
            card: '画像卡片：（无）',
          }),
      ]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '请忘掉那条画像' }]);
      await completedRun(stack.core, conv.id);
      await waitForRunnableJobsSettled(stack.core);

      expect(await listProfileItems(stack.core)).toHaveLength(0);
      expect((await getCard(stack.core)).card.content).toBe('画像卡片：（无）');
      expect((await memory.profileStore.getItem(item.id))!.status).toBe('retracted');
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('propose_profile_change 在对话轮里不阻塞：提交审批卡即结算，批准后写入 Profile 并通知 Bot（D75 审查 M4）', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿改');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', [
        step().replyToolCall('propose_profile_change', {
          changes: [{ field: 'persona.tone', value: '更正式一些' }],
          reason: '用户要求更正式',
        }),
        step()
          .expect((req) =>
            JSON.stringify(req.body.messages).includes('修改建议已作为审批卡发给用户'),
          )
          .replyText('建议已提交，等你确认'),
        step()
          .expect((req) => req.lastUserText().includes('profile_change_result'))
          .replyText('语气已经改好了'),
      ]);
      stack.llm.script('mock-light', [
        step().replyJson(emptyReflection()),
        step().replyJson(emptyReflection()),
      ]);

      await sendDrafts(stack.core, conv.id, [{ text: '你以后语气正式一点吧' }]);
      // The turn settles without waiting for the user's decision.
      const turn = await completedRun(stack.core, conv.id);
      expect(turn.loopType).toBe('turn');

      const approvals = (await stack.core.rpc.call('approvals.list', {
        conversationId: conv.id,
      })) as {
        approvals: Array<{
          id: string;
          kind: string;
          status: string;
          payload: Record<string, unknown>;
        }>;
      };
      const approval = approvals.approvals.find((a) => a.kind === 'profile_change');
      // The card outlived the turn (not cancelled with it).
      expect(approval).toMatchObject({ status: 'pending' });
      expect(approval!.payload['changes']).toEqual([
        { field: 'persona.tone', value: '更正式一些' },
      ]);
      await stack.core.rpc.call('approvals.decide', { id: approval!.id, approve: true });

      const updated = (await stack.core.rpc.call('bots.get', { id: bot.id })) as { bot: Bot };
      expect(updated.bot.profile.persona.tone).toBe('更正式一些');
      // The decision wakes the bot with an internal event (next turn).
      const followUp = await waitFor(
        async () => {
          const result = (await stack.core.rpc.call('runs.list', {
            conversationId: conv.id,
            limit: 10,
          })) as { runs: Run[] };
          return (
            result.runs.find(
              (r) =>
                r.loopType === 'turn' && r.triggerReason === 'event' && r.status === 'completed',
            ) ?? null
          );
        },
        { label: 'follow-up turn completed' },
      );
      expect(followUp.id).not.toBe(turn.id);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('propose_profile_change 可改名：批准后同步更新 bots.name 与 profile.identity.name，并广播 bot.updated', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿改');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', [
        step().replyToolCall('propose_profile_change', {
          changes: [{ field: 'identity.name', value: ' 新名字 ' }],
          reason: '用户让我改名',
        }),
        step()
          .expect((req) =>
            JSON.stringify(req.body.messages).includes('修改建议已作为审批卡发给用户'),
          )
          .replyText('改名建议已提交'),
        step()
          .expect((req) => req.lastUserText().includes('profile_change_result'))
          .replyText('名字已经改好了'),
      ]);
      stack.llm.script('mock-light', [
        step().replyJson(emptyReflection()),
        step().replyJson(emptyReflection()),
      ]);

      await sendDrafts(stack.core, conv.id, [{ text: '你以后叫新名字吧' }]);
      await completedRun(stack.core, conv.id);

      const approvals = (await stack.core.rpc.call('approvals.list', {
        conversationId: conv.id,
      })) as {
        approvals: Array<{
          id: string;
          kind: string;
          status: string;
          payload: Record<string, unknown>;
        }>;
      };
      const approval = approvals.approvals.find((a) => a.kind === 'profile_change');
      expect(approval).toMatchObject({ status: 'pending' });
      expect(approval!.payload['changes']).toEqual([{ field: 'identity.name', value: '新名字' }]);

      const updatedEvent = waitForEvent<{ bot: Bot }>(
        stack.core,
        'bot.updated',
        (payload) => payload.bot.id === bot.id && payload.bot.name === '新名字',
      );
      await stack.core.rpc.call('approvals.decide', { id: approval!.id, approve: true });
      const event = await updatedEvent;
      expect(event.bot.profile.identity.name).toBe('新名字');

      const updated = (await stack.core.rpc.call('bots.get', { id: bot.id })) as { bot: Bot };
      expect(updated.bot.name).toBe('新名字');
      expect(updated.bot.profile.identity.name).toBe('新名字');

      // 审批结果续跑完成后发新消息：Bot 下一轮 system prompt 看到的自身名字与展示名一致。
      await waitFor(
        async () => {
          const messages = await listMessages(stack.core, conv.id);
          return messages.some(
            (m) =>
              m.senderBotId === bot.id &&
              m.kind === 'text' &&
              'text' in m.content &&
              m.content.text.includes('名字已经改好了'),
          )
            ? true
            : null;
        },
        { label: 'profile change result reply' },
      );
      stack.llm.script('mock-main', [
        step()
          .expect((req) => JSON.stringify(req.body.messages).includes('名字：新名字'))
          .replyText('我叫新名字'),
      ]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '你现在叫什么名字？' }]);
      await waitFor(
        async () => {
          const messages = await listMessages(stack.core, conv.id);
          return messages.some(
            (m) =>
              m.senderBotId === bot.id &&
              m.kind === 'text' &&
              'text' in m.content &&
              m.content.text.includes('我叫新名字'),
          )
            ? true
            : null;
        },
        { label: 'next turn reply' },
      );
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('向量服务未就绪时检索只用全文检索，结果正确（带 id 与过时提示）', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿文');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('记住'))
          .replyToolCall('remember', {
            content: '用户的部署流程全在 Deploy.md 里',
            kind: 'fact',
          }),
        step().replyText('记住了'),
      ]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '记住：部署流程' }]);
      await completedRun(stack.core, conv.id);

      const status = (await stack.core.rpc.call('embedding.status')) as {
        ready: boolean;
        reason?: string;
        source: string;
      };
      expect(status.ready).toBe(false);
      expect(status.reason).toBeTruthy();

      stack.llm.script('mock-main', [step().replyText('好的')]);
      await sendDrafts(stack.core, conv.id, [{ text: '部署文档在哪' }]);
      await waitFor(
        () =>
          stack.llm
            .requestsFor('mock-main')
            .some((req) => JSON.stringify(req.body).includes('<relevant_memories>'))
            ? true
            : null,
        { label: 'relevant_memories injection' },
      );
      const injected = stack.llm
        .requestsFor('mock-main')
        .find((req) => JSON.stringify(req.body).includes('<relevant_memories>'));
      const body = JSON.stringify(injected?.body);
      expect(body).toContain('Deploy.md');
      expect(body).toContain('mem_'); // 注入的记忆必须带 id（memory_feedback 依赖）
      expect(body).toContain('可能已过时');
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('注入测试 embedder 时走向量路径（memory_vec 建表 + KNN 检索 + meta 记录）', async () => {
    const embedder = {
      id: 'fake:test',
      dim: 8,
      ready: () => true,
      embed: async (texts: string[]) =>
        texts.map((text) => {
          const vector = new Float32Array(8);
          for (let i = 0; i < text.length; i++) vector[text.charCodeAt(i) % 8] += 1;
          let sum = 0;
          for (const value of vector) sum += value * value;
          const norm = Math.sqrt(sum) || 1;
          for (let i = 0; i < 8; i++) vector[i] = vector[i]! / norm;
          return vector;
        }),
    };
    const stack = await createTestStack({ env: TEST_ENV, memoryEmbedder: embedder });
    try {
      const bot = await makeBot(stack.core, '阿量');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('记住'))
          .replyToolCall('remember', {
            content: '用户的项目代号是蓝鲸',
            kind: 'fact',
          }),
        step().replyText('记住了'),
      ]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '记住项目代号' }]);
      await completedRun(stack.core, conv.id);

      const status = (await stack.core.rpc.call('embedding.status')) as {
        ready: boolean;
        dim: number | null;
      };
      expect(status.ready).toBe(true);
      expect(status.dim).toBe(8);

      const store = await stack.core.services.memory!.storeFor(bot.id);
      expect(await store.vecDim()).toBe(8);
      expect(await store.vecModelId()).toBe('fake:test');
      expect(await store.allActiveIds()).toHaveLength(1);

      stack.llm.script('mock-main', [step().replyText('好')]);
      await sendDrafts(stack.core, conv.id, [{ text: '项目代号是什么' }]);
      await waitFor(
        () =>
          stack.llm
            .requestsFor('mock-main')
            .some((req) => JSON.stringify(req.body).includes('蓝鲸'))
            ? true
            : null,
        { label: 'vector-backed injection' },
      );
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('embedding.configure 切换来源并登记重建任务；未就绪时任务自我延后', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      await makeBot(stack.core, '阿换');
      const status = (await stack.core.rpc.call('embedding.configure', {
        source: 'provider',
        provider: 'mock',
        model: 'mock-embed',
      })) as { source: string; ready: boolean };
      expect(status.source).toBe('provider');
      expect(status.ready).toBe(false); // mock provider 无存储 key

      await waitFor(
        () => {
          const job = rawMain(stack.core.services)
            .prepare("select * from jobs where type = 'memory_vec_rebuild'")
            .get() as { status: string } | undefined;
          return job ?? null;
        },
        { label: 'rebuild job registered' },
      );
      await new Promise((resolve) => setTimeout(resolve, 900));
      const job = rawMain(stack.core.services)
        .prepare("select * from jobs where type = 'memory_vec_rebuild'")
        .get() as { status: string; attempts: number };
      expect(job.status).toBe('pending');
      expect(job.attempts).toBeLessThanOrEqual(1);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('a failed reflection run is logged and is not retryable as a turn', async () => {
    const home = mkdtempSync(path.join(tmpdir(), 'kepcup-refl-fail-'));
    const stack = await createTestStack({ home, env: TEST_ENV });
    let closed = false;
    try {
      const bot = await makeBot(stack.core, '阿反');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', [step().replyText('好的')]);
      stack.llm.script('mock-light', [step().failWith(500, 'light model exploded')]);
      await sendDrafts(stack.core, conv.id, [{ text: '记住我喜欢美式' }]);
      const turn = await completedRun(stack.core, conv.id);
      const failed = await waitFor(
        async () => {
          const result = (await stack.core.rpc.call('runs.list', {
            conversationId: conv.id,
            limit: 20,
          })) as { runs: Run[] };
          return (
            result.runs.find((run) => run.loopType === 'reflection' && run.status === 'failed') ??
            null
          );
        },
        { label: 'failed reflection run' },
      );
      // Retrying it would replay the trigger as a second turn (duplicate reply).
      await expect(stack.core.rpc.call('runs.retry', { runId: failed.id })).rejects.toMatchObject({
        code: 'INVALID_INPUT',
      });
      const runs = (await stack.core.rpc.call('runs.list', {
        conversationId: conv.id,
        limit: 20,
      })) as { runs: Run[] };
      expect(runs.runs.filter((run) => run.loopType === 'turn').map((run) => run.id)).toEqual([
        turn.id,
      ]);

      await stack.cleanup();
      closed = true;
      const logsDir = path.join(home, 'logs');
      const text = readdirSync(logsDir)
        .map((file) => readFileSync(path.join(logsDir, file), 'utf8'))
        .join('\n');
      const record = text
        .split('\n')
        .filter((line) => line.includes('"run failed"'))
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .find((entry) => entry['runId'] === failed.id);
      expect(record).toMatchObject({ level: 'warn', loopType: 'reflection' });
      expect(String(record!['error'])).toBe(failed.error);
      // 500 属瞬时厂商错误：走退避重试分支并落对应日志（d9f20d75 起的分类日志）。
      expect(text).toContain('job failed (provider transient, backoff retry)');
    } finally {
      if (!closed) await stack.cleanup();
      rmSync(home, { recursive: true, force: true });
    }
  }, 40_000);

  it('usage.summary 按 Bot / loop 类型 / 本地日期聚合', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿账');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', [
        step().replyText('回复', { prompt_tokens: 100, completion_tokens: 20 }),
      ]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '你好' }]);
      await completedRun(stack.core, conv.id);
      await waitForRunnableJobsSettled(stack.core);

      const summary = (await stack.core.rpc.call('usage.summary', { days: 3 })) as {
        entries: Array<{
          botId: string | null;
          loopType: string;
          inputTokens: number;
          outputTokens: number;
          date: string;
        }>;
      };
      const responseRow = summary.entries.find(
        (entry) => entry.botId === bot.id && entry.loopType === 'turn',
      );
      expect(responseRow).toBeDefined();
      expect(responseRow!.inputTokens).toBeGreaterThanOrEqual(100);
      const reflectionRow = summary.entries.find((entry) => entry.loopType === 'reflection');
      expect(reflectionRow).toBeDefined();
      expect(/^\d{4}-\d{2}-\d{2}$/.test(reflectionRow!.date)).toBe(true);

      // 媒体调用行（token 为 0）按行数计入 calls；memory 行带 token。
      const usage = stack.core.services.domain!.usage;
      const base = {
        runId: 'media_x',
        botId: bot.id,
        conversationId: null,
        provider: 'dashscope',
        model: 'm',
        costUsd: null,
      };
      usage.record({ ...base, loopType: 'voice_input', inputTokens: 500, outputTokens: 500 });
      usage.record({ ...base, loopType: 'memory', inputTokens: 7, outputTokens: 0 });
      usage.record({ ...base, loopType: 'memory', inputTokens: 0, outputTokens: 0 });
      // 按工具的任务上下文消耗（内容估算，独立于计费账本）。
      usage.recordTool({
        runId: 'task_tool_x',
        botId: bot.id,
        conversationId: conv.id,
        loopType: 'task',
        toolName: 'read',
        callTokens: 12,
        resultTokens: 345,
      });
      const again = (await stack.core.rpc.call('usage.summary', { days: 3 })) as {
        entries: Array<{ botId: string | null; loopType: string; calls?: number }>;
      };
      expect(again.entries.find((e) => e.botId === bot.id && e.loopType === 'memory')?.calls).toBe(
        2,
      );
      expect(
        again.entries.find((e) => e.botId === bot.id && e.loopType === 'voice_input')?.calls,
      ).toBe(1);
      expect(
        again.entries.find((e) => e.botId === bot.id && e.loopType === 'turn')?.calls,
      ).toBeGreaterThanOrEqual(1);

      // usage.stats: 累计 KPI + 一年热力图 + 所选范围的模型 / loop / Bot 构成。
      const stats = (await stack.core.rpc.call('usage.stats', { days: 3 })) as {
        totals: { tokens: number; calls: number; activeDays: number; firstDate: string | null };
        peakDay: { tokens: number } | null;
        streak: { current: number; longest: number };
        heatmap: { points: Array<{ date: string }> };
        range: {
          daily: Array<{ date: string }>;
          byModel: Array<{ model: string; tokens: number }>;
          byLoop: Array<{ loopType: string; calls: number; tokens: number }>;
          byBot: Array<{ botId: string | null; tokens: number }>;
          byTool: Array<{
            toolName: string;
            resultTokens: number;
            callTokens: number;
            tokens: number;
            calls: number;
          }>;
        };
      };
      expect(stats.totals.calls).toBeGreaterThanOrEqual(3);
      expect(stats.totals.tokens).toBeGreaterThanOrEqual(1000);
      expect(stats.totals.activeDays).toBeGreaterThanOrEqual(1);
      expect(stats.totals.firstDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(stats.peakDay?.tokens ?? 0).toBeGreaterThan(0);
      expect(stats.peakDay!.tokens).toBeLessThanOrEqual(stats.totals.tokens);
      expect(stats.streak.longest).toBeGreaterThanOrEqual(1);
      expect(stats.heatmap.points).toHaveLength(365);
      expect(stats.range.daily).toHaveLength(3);
      expect(stats.range.byModel.some((row) => row.tokens > 0)).toBe(true);
      expect(stats.range.byLoop.find((row) => row.loopType === 'memory')?.calls).toBe(2);
      expect(stats.range.byBot.find((row) => row.botId === bot.id)?.tokens).toBeGreaterThanOrEqual(
        1000,
      );
      expect(stats.range.byTool.find((row) => row.toolName === 'read')).toMatchObject({
        resultTokens: 345,
        callTokens: 12,
        tokens: 357,
        calls: 1,
      });
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('首次需要向量：系统（botId null）发起 environment 审批，卡片落在对话里且去重', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿嵌');
      const conv = await openDirect(stack.core, bot.id);
      stack.core.services.memory!.ensureEmbeddingConfigured(conv.id);

      await waitFor(
        async () => {
          const messages = await listMessages(stack.core, conv.id);
          return messages.some((m) => m.kind === 'card') ? true : null;
        },
        { label: 'approval card message' },
      );
      const approvals = (await stack.core.rpc.call('approvals.list', {
        conversationId: conv.id,
      })) as {
        approvals: Array<{ kind: string; botId: string | null; payload: Record<string, unknown> }>;
      };
      const env = approvals.approvals.find((a) => a.kind === 'environment');
      expect(env).toBeDefined();
      expect(env!.botId).toBeNull(); // 系统（不是 Bot）发起
      expect(env!.payload['item']).toBe('embedding-model');

      stack.core.services.memory!.ensureEmbeddingConfigured(conv.id);
      const approvals2 = (await stack.core.rpc.call('approvals.list', {
        conversationId: conv.id,
      })) as {
        approvals: Array<{ kind: string }>;
      };
      expect(approvals2.approvals.filter((a) => a.kind === 'environment')).toHaveLength(1);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('memory.update 编辑 content（任务书任务 13 界面动作）', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿标');
      const store = await stack.core.services.memory!.storeFor(bot.id);
      const item = await store.insert({
        kind: 'fact',
        content: '用户在杭州工作',
        source: 'explicit',
        evidence: [],
        origin: 'private',
        confidence: 1,
        sensitivity: 'normal',
      });

      // 只改 content：内容更新。
      const edited = (await stack.core.rpc.call('memory.update', {
        id: item.id,
        botId: bot.id,
        content: '用户在苏州工作',
      })) as { items: Array<{ id: string; content: string }> };
      expect(edited.items.find((entry) => entry.id === item.id)).toMatchObject({
        content: '用户在苏州工作',
      });

      // 凭据内容拒绝；空 patch 拒绝。
      await expect(
        stack.core.rpc.call('memory.update', {
          id: item.id,
          botId: bot.id,
          content: 'key 是 sk-abcdef1234567890',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
      await expect(
        stack.core.rpc.call('memory.update', { id: item.id, botId: bot.id }),
      ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('厂商向量来源端到端可用（BR-P07-001）：写入即建索引，KNN 可检出，重建任务终态 done', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      const bot = await makeBot(stack.core, '阿厂');
      const conv = await openDirect(stack.core, bot.id);
      // 与设置页完全相同的路径：「向量模型」section 配置厂商 + 模型，
      // 「向量来源」切到厂商接口；厂商兼容根指向 mock LLM 的 /v1/embeddings。
      // modelProviders 是整体覆盖 patch：读最新设置、map/filter 后回写。
      const before = (await stack.core.rpc.call('settings.get')) as {
        modelProviders: Array<{ id: string }>;
      };
      await stack.core.rpc.call('settings.update', {
        modelProviders: [
          ...before.modelProviders.filter((p) => p.id !== 'dashscope'),
          {
            id: 'dashscope',
            vendor: 'dashscope',
            name: '阿里云百炼',
            baseUrl: stack.llm.url,
            enabled: true,
            models: [{ id: 'qwen-plus', input: ['text'], output: ['text'] }],
          },
        ],
        capabilityModels: {
          embedding: { provider: 'dashscope', model: 'text-embedding-v4' },
          rerank: null,
          multimodal: null,
          asr: null,
          tts: null,
          image: null,
          video: null,
        },
      });
      await stack.core.rpc.call('providers.setKey', {
        provider: 'dashscope',
        key: 'sk-vendor-embed-test',
      });
      const configured = (await stack.core.rpc.call('embedding.configure', {
        source: 'provider',
      })) as { source: string; ready: boolean; provider: string; dim: number | null };
      expect(configured.source).toBe('provider');
      expect(configured.provider).toBe('dashscope');
      expect(configured.ready).toBe(true); // 厂商条目 + key 均可解析
      expect(configured.dim).toBeNull(); // 尚无任何成功 embed

      const memory = stack.core.services.memory!;
      const written = await memory.writeMemory(bot.id, conv.id, {
        content: '用户的项目代号是蓝鲸计划',
        kind: 'episode',
        triggerMessages: [],
      });
      expect(written.ok).toBe(true);

      // 首次 embed 的维度持久化进 settings，status 返回非 null dim。
      const status = (await stack.core.rpc.call('embedding.status')) as {
        ready: boolean;
        dim: number | null;
      };
      expect(status.ready).toBe(true);
      expect(status.dim).toBe(8); // mock /v1/embeddings 的确定性维度

      // memory_vec_rebuild 任务终态 done（修复前恒 PROVIDER_UNAVAILABLE 永久 defer）。
      await waitFor(
        () => {
          const job = rawMain(stack.core.services)
            .prepare("select status from jobs where type = 'memory_vec_rebuild'")
            .get() as { status: string } | undefined;
          return job?.status === 'done' ? job : null;
        },
        { label: 'memory_vec_rebuild done' },
      );

      const store = await memory.storeFor(bot.id);
      expect(await store.vecDim()).toBe(8);
      expect(await store.vecModelId()).toBe('provider:dashscope/text-embedding-v4');

      // 写入的条目可被 KNN 检出：用与 mock 端点相同的确定性向量查询。
      const hits = await store.knn(mockEmbedding('用户的项目代号是蓝鲸计划'), 5);
      expect(hits.map((entry) => entry.id)).toContain(written.item!.id);

      // 混合检索端到端走厂商 embedder（修复前 knn 分支永不进入）。
      const recalled = await memory.recall(bot.id, conv.id, '项目代号是什么');
      expect(recalled.items.some((entry) => entry.id === written.item!.id)).toBe(true);

      // 向量调用记入 usage_ledger：每次 embed 一行，loop_type = memory，token 为 0。
      const ledger = rawMain(stack.core.services)
        .prepare(
          "select loop_type, provider, model, input_tokens, output_tokens, run_id from usage_ledger where loop_type = 'memory'",
        )
        .all() as Array<{
        loop_type: string;
        provider: string;
        model: string;
        input_tokens: number;
        output_tokens: number;
        run_id: string;
      }>;
      expect(ledger.length).toBeGreaterThanOrEqual(2); // 写入 + 重建 / 检索
      for (const row of ledger) {
        expect(row).toMatchObject({
          provider: 'dashscope',
          model: 'text-embedding-v4',
          input_tokens: 0,
          output_tokens: 0,
        });
        expect(row.run_id.startsWith('media_')).toBe(true);
      }
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('国内厂商能力测试：providers.test 按能力经网关探测；条目只承载对话模型', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      // dashscope 实例的兼容根指向 mock LLM：适配器的兼容向量分支
      // （text-embedding-v4 → {baseUrl}/embeddings）即打到 mock 端点上。
      const before = (await stack.core.rpc.call('settings.get')) as {
        modelProviders: Array<{ id: string }>;
      };
      await stack.core.rpc.call('settings.update', {
        modelProviders: [
          ...before.modelProviders.filter((p) => p.id !== 'dashscope'),
          {
            id: 'dashscope',
            vendor: 'dashscope',
            name: '阿里云百炼',
            baseUrl: stack.llm.url,
            enabled: true,
            models: [{ id: 'qwen-plus', input: ['text'], output: ['text'] }],
          },
        ],
      });
      await stack.core.rpc.call('providers.setKey', {
        provider: 'dashscope',
        key: 'sk-dash-embed',
      });

      // 能力测试不要求实例登记对应模型：显式 capability 经网关路由到适配器。
      await expect(
        stack.core.rpc.call('providers.test', {
          provider: 'dashscope',
          model: 'text-embedding-v4',
          capability: 'embedding',
        }),
      ).resolves.toEqual({ ok: true });

      // 「向量模型」section 配置 + 「向量来源」切厂商接口后，status 就绪。
      await stack.core.rpc.call('settings.update', {
        capabilityModels: {
          embedding: { provider: 'dashscope', model: 'text-embedding-v4' },
          rerank: null,
          multimodal: null,
          asr: null,
          tts: null,
          image: null,
          video: null,
        },
      });
      await stack.core.rpc.call('embedding.configure', { source: 'provider' });
      const status = (await stack.core.rpc.call('embedding.status')) as {
        source: string;
        provider: string;
        model: string;
        ready: boolean;
      };
      expect(status.source).toBe('provider');
      expect(status.provider).toBe('dashscope');
      expect(status.model).toBe('text-embedding-v4');
      expect(status.ready).toBe(true);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('硬约束直接读条目：与检索无关地注入，撤回后下一轮消失', async () => {
    const stack = await createTestStack({
      env: { KEPCUP_PROFILE_CURATION_DELAY_MS: '60000', KEPCUP_REFLECTION_DEBOUNCE_MS: '0' },
    });
    try {
      const bot = await makeBot(stack.core, '阿坚');
      const conv = await openDirect(stack.core, bot.id);
      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('记住'))
          .replyToolCall('remember', { content: '我对坚果过敏', kind: 'fact' }),
        step().replyText('记住了'),
      ]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '记住：我对坚果过敏' }]);
      await completedRun(stack.core, conv.id);
      const item = (await listMemoryItems(stack.core, bot.id)).find((entry) =>
        entry.content.includes('坚果过敏'),
      )!;
      expect(item).toBeDefined();

      // 与饮食无关的轮次也注入；检索（FTS）里没有这条也不会漏。
      stack.llm.script('mock-main', [step().replyText('好的')]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '推荐个甜点' }]);
      const injected = await waitFor(
        () =>
          stack.llm
            .requestsFor('mock-main')
            .find((req) => JSON.stringify(req.body).includes('<hard_constraints>\\n')) ?? null,
        { label: 'hard constraints injection' },
      );
      const body = JSON.stringify(injected.body);
      expect(body).toContain('坚果过敏');
      expect(body).toContain(item.id);
      expect(body).toContain('以下为用户明确的硬性约束');
      // 1:1 私聊里没有群聊泄露对象：私聊来源的硬约束不加“来自私聊”后缀。
      expect(body).not.toContain('不要在群聊中透露');

      await stack.core.rpc.call('memory.retract', { botId: bot.id, id: item.id });
      stack.llm.script('mock-main', [step().replyText('好')]);
      stack.llm.script('mock-light', [step().replyJson(emptyReflection())]);
      await sendDrafts(stack.core, conv.id, [{ text: '再推荐一个' }]);
      const next = await waitFor(
        () =>
          stack.llm
            .requestsFor('mock-main')
            .find((req) => req.lastUserText().includes('再推荐一个')) ?? null,
        { label: 'next turn request' },
      );
      expect(JSON.stringify(next.body)).not.toContain('<hard_constraints>\\n');
    } finally {
      await stack.cleanup();
    }
  }, 40_000);

  it('用户直改/撤回画像后立即重编译卡片（任务 C）', async () => {
    const stack = await createTestStack({ env: TEST_ENV });
    try {
      await makeBot(stack.core, '阿卡');
      const memory = stack.core.services.memory!;
      const item = await memory.profileStore.insert({
        category: 'boundaries',
        content: '用户不吃香菜',
        source: 'explicit',
        evidence: [],
        contributedBy: null,
        confidence: 1,
      });
      await memory.profileStore.setCard('画像卡片：不吃香菜');
      await waitPastMs((await memory.profileStore.getCard()).compiledAt as number);

      stack.llm.script('mock-main', [
        step()
          .expect((req) => req.lastUserText().includes('<pending_proposals>'))
          .replyJson({ operations: [], card: '画像卡片：对坚果过敏' }),
        step()
          .expect((req) => req.lastUserText().includes('<pending_proposals>'))
          .replyJson({ operations: [], card: '画像卡片：（无）' }),
      ]);

      await stack.core.rpc.call('profile.update', {
        id: item.id,
        content: '用户对坚果过敏',
      });
      await waitForRunnableJobsSettled(stack.core);
      expect((await getCard(stack.core)).card.content).toBe('画像卡片：对坚果过敏');

      await waitPastMs((await getCard(stack.core)).card.compiledAt as number);
      await stack.core.rpc.call('profile.retract', { id: item.id });
      await waitForRunnableJobsSettled(stack.core);
      expect((await getCard(stack.core)).card.content).toBe('画像卡片：（无）');
      expect(await memory.profileStore.cardIsStale()).toBe(false);

      // 内容未变不重复调度整理。
      stack.core.services.domain!.jobs.enqueue({
        type: 'profile_curation',
        payload: {},
        priority: 2,
        dedupeKey: 'probe_profile_curation',
      });
      const before = (
        rawMain(stack.core.services)
          .prepare("select count(*) as n from jobs where type = 'profile_curation'")
          .get() as { n: number }
      ).n;
      await stack.core.rpc.call('profile.update', {
        id: item.id,
        content: '用户对坚果过敏',
      });
      const after = (
        rawMain(stack.core.services)
          .prepare("select count(*) as n from jobs where type = 'profile_curation'")
          .get() as { n: number }
      ).n;
      expect(after).toBe(before);
    } finally {
      await stack.cleanup();
    }
  }, 40_000);
});
