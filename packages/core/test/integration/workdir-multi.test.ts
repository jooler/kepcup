import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createTestStack,
  listMessages,
  makeBot,
  openDirect,
  type TestStack,
} from '@kepcup/testkit';
import type { Conversation, ConversationWorkdirBinding } from '@kepcup/shared';
import type { RunIdentity } from '../../src/agent/types.js';

/**
 * 多工作目录（main 0094）：one primary + additional workdirs.
 * - bindings invariant: a conversation with bindings has exactly one primary
 *   (reflected in legacy `conversation.workdirId`), removing the primary
 *   promotes the earliest-bound remaining directory, removing the last one
 *   unbinds the conversation.
 * - runtime: each workdir keeps its own lease/protect rules; the prompt
 *   clearly labels the primary and lists the other bound directories.
 */

const stacks: TestStack[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const stack of stacks.splice(0)) {
    stack.llm.releaseAll();
    await stack.cleanup();
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeDir(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `multi-${name}-`));
  dirs.push(dir);
  return dir;
}

async function start(): Promise<TestStack> {
  const stack = await createTestStack();
  stacks.push(stack);
  return stack;
}

async function bindingsOf(
  stack: TestStack,
  conversationId: string,
): Promise<ConversationWorkdirBinding[]> {
  const result = (await stack.core.rpc.call('workdirs.bindings', { conversationId })) as {
    bindings: ConversationWorkdirBinding[];
  };
  return result.bindings;
}

async function conversationOf(stack: TestStack, id: string): Promise<Conversation> {
  const result = (await stack.core.rpc.call('conversations.get', { id })) as {
    conversation: Conversation;
  };
  return result.conversation;
}

describe('multi-workdir bindings', () => {
  it('binds a primary + additional directories, promotes on primary removal and unbinds cleanly', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '多目录');
    const conv = await openDirect(core, bot.id);
    const a = makeDir('a');
    const b = makeDir('b');
    const c = makeDir('c');

    // 1) First bind = primary.
    const first = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: a,
    })) as { workdir: { id: string; path: string }; bindings: ConversationWorkdirBinding[] };
    expect(first.bindings).toHaveLength(1);
    expect(first.bindings[0]).toMatchObject({ isPrimary: true });
    expect(first.bindings[0]!.workdir.path).toBe(first.workdir.path);
    expect((await conversationOf(stack, conv.id)).workdirId).toBe(first.workdir.id);

    // 2) Additional bindings keep the primary unchanged.
    const second = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: b,
      asPrimary: false,
    })) as { workdir: { id: string }; bindings: ConversationWorkdirBinding[] };
    const third = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: c,
      asPrimary: false,
    })) as { workdir: { id: string }; bindings: ConversationWorkdirBinding[] };
    const ids = [first.workdir.id, second.workdir.id, third.workdir.id];
    let bindings = await bindingsOf(stack, conv.id);
    expect(bindings.map((entry) => entry.workdir.id)).toEqual(ids);
    expect(bindings.map((entry) => entry.isPrimary)).toEqual([true, false, false]);
    expect((await conversationOf(stack, conv.id)).workdirId).toBe(ids[0]);

    // 3) Promoting a bound additional switches primary in place (old primary stays additional).
    await core.rpc.call('workdirs.select', { conversationId: conv.id, path: b });
    bindings = await bindingsOf(stack, conv.id);
    expect(bindings.map((entry) => [entry.workdir.id, entry.isPrimary])).toEqual([
      [ids[1], true],
      [ids[0], false],
      [ids[2], false],
    ]);
    expect((await conversationOf(stack, conv.id)).workdirId).toBe(ids[1]);

    // 4) Selecting a NEW path as primary replaces the primary; additional bindings stay.
    const d = makeDir('d');
    const fourth = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: d,
    })) as { workdir: { id: string }; bindings: ConversationWorkdirBinding[] };
    bindings = await bindingsOf(stack, conv.id);
    expect(bindings.map((entry) => [entry.workdir.id, entry.isPrimary])).toEqual([
      [fourth.workdir.id, true],
      [ids[0], false],
      [ids[2], false],
    ]);
    expect((await conversationOf(stack, conv.id)).workdirId).toBe(fourth.workdir.id);

    // 5) Removing the primary promotes the earliest-bound remaining workdir (ids[0]).
    await core.rpc.call('workdirs.unbind', {
      conversationId: conv.id,
      workdirId: fourth.workdir.id,
    });
    bindings = await bindingsOf(stack, conv.id);
    expect(bindings.map((entry) => [entry.workdir.id, entry.isPrimary])).toEqual([
      [ids[0], true],
      [ids[2], false],
    ]);
    expect((await conversationOf(stack, conv.id)).workdirId).toBe(ids[0]);

    // 6) Removing an additional leaves the primary alone.
    await core.rpc.call('workdirs.unbind', { conversationId: conv.id, workdirId: ids[2] });
    bindings = await bindingsOf(stack, conv.id);
    expect(bindings.map((entry) => [entry.workdir.id, entry.isPrimary])).toEqual([[ids[0], true]]);

    // 7) Removing the last binding unbinds the conversation.
    await core.rpc.call('workdirs.unbind', { conversationId: conv.id, workdirId: ids[0] });
    expect(await bindingsOf(stack, conv.id)).toEqual([]);
    expect((await conversationOf(stack, conv.id)).workdirId).toBeNull();

    const messages = await listMessages(core, conv.id);
    const texts = messages
      .filter((m) => m.senderType === 'system' && 'text' in m.content)
      .map((m) => (m.content as { text: string }).text);
    expect(texts).toContainEqual(expect.stringContaining('工作目录已绑定为'));
    expect(texts).toContainEqual(expect.stringContaining('已添加其它工作目录'));
    expect(texts).toContainEqual(expect.stringContaining('主工作目录已切换为'));
    expect(texts).toContainEqual(expect.stringContaining('主工作目录'));
    expect(texts).toContainEqual(expect.stringContaining('主工作目录转为'));
    expect(texts).toContainEqual(expect.stringContaining('已取消工作目录绑定'));
  }, 120_000);

  it('unbind without workdirId clears all bindings (legacy), and global remove promotes survivors', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '全解绑');
    const conv = await openDirect(core, bot.id);
    const a = makeDir('a');
    const b = makeDir('b');
    const resA = (await core.rpc.call('workdirs.select', { conversationId: conv.id, path: a })) as {
      workdir: { id: string };
    };
    await core.rpc.call('workdirs.select', { conversationId: conv.id, path: b, asPrimary: false });
    await core.rpc.call('workdirs.unbind', { conversationId: conv.id });
    expect(await bindingsOf(stack, conv.id)).toEqual([]);
    expect((await conversationOf(stack, conv.id)).workdirId).toBeNull();

    // Global remove of a bound primary promotes the remaining additional workdir.
    const resB = (await core.rpc.call('workdirs.select', { conversationId: conv.id, path: b })) as {
      workdir: { id: string };
    };
    await core.rpc.call('workdirs.select', { conversationId: conv.id, path: a, asPrimary: false });
    await core.rpc.call('workdirs.remove', { id: resB.workdir.id });
    const bindings = await bindingsOf(stack, conv.id);
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({ isPrimary: true });
    expect((await conversationOf(stack, conv.id)).workdirId).toBe(resA.workdir.id);
  }, 120_000);

  it('D157: bot_direct pair conversations do not copy bindings — resolved dynamically per acting bot', async () => {
    const stack = await start();
    const { core } = stack;
    const a = makeDir('a');
    const b = makeDir('b');
    const botA = await makeBot(core, '甲');
    const botB = await makeBot(core, '乙');
    const chat = await openDirect(core, botB.id);
    await core.rpc.call('workdirs.select', { conversationId: chat.id, path: a });
    await core.rpc.call('workdirs.select', {
      conversationId: chat.id,
      path: b,
      asPrimary: false,
    });
    const exchange = await core.services.domain!.conversations.openExchange(botA.id, botB.id);
    // No copied rows on the pair conversation itself.
    const stored = await bindingsOf(stack, exchange.id);
    expect(stored).toHaveLength(0);
    // Dynamic resolution: acting bot gets its own direct chat's bindings.
    const dynamic = await core.services.workdirRuntime!.boundBindings(exchange.id, botB.id);
    expect(dynamic).toHaveLength(2);
    expect(dynamic.map((entry) => entry.isPrimary)).toEqual([true, false]);
    expect(dynamic.map((entry) => entry.workdir.path)).toEqual([
      expect.stringContaining(path.basename(a)),
      expect.stringContaining(path.basename(b)),
    ]);
    expect(await core.services.workdirRuntime!.boundBindings(exchange.id, botA.id)).toEqual([]);
  }, 120_000);

  it('labels the primary and lists additional workdirs in the <workdir> prompt section', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '上下文');
    const conv = await openDirect(core, bot.id);
    const primary = makeDir('primary');
    const extra = makeDir('extra');
    const first = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: primary,
    })) as { workdir: { path: string; name: string } };
    const second = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: extra,
      asPrimary: false,
    })) as { workdir: { path: string; name: string } };

    const section = await core.services.workdirRuntime!.promptSection(conv.id);
    expect(section).not.toBeNull();
    expect(section).toContain(`主工作目录：${first.workdir.path}`);
    expect(section).toContain('其它工作目录');
    expect(section).toContain(`${second.workdir.name}：${second.workdir.path}`);
    expect(section).toContain('写入需先取得对应目录的写入租约');
  }, 120_000);

  it('keeps leases and protect rules independent per bound workdir', async () => {
    const stack = await start();
    const { core } = stack;
    const bot = await makeBot(core, '权限');
    const conv = await openDirect(core, bot.id);
    const primary = makeDir('primary');
    const extra = makeDir('extra');
    const pRes = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: primary,
    })) as { workdir: { id: string; path: string } };
    const eRes = (await core.rpc.call('workdirs.select', {
      conversationId: conv.id,
      path: extra,
      asPrimary: false,
    })) as { workdir: { id: string; path: string } };
    // Independent protect rules: only the extra workdir denies secret.txt.
    await core.rpc.call('workdirs.update', {
      id: eRes.workdir.id,
      protectRules: { denyRead: ['secret.txt'], denyWrite: [] },
    });

    const runtime = core.services.workdirRuntime!;
    const host: RunIdentity = {
      runId: 'run_host_lease',
      botId: null,
      conversationId: conv.id,
      loopType: 'host',
    };
    // No lease initially: both workdirs report no lease; primary stays the default lookup.
    expect((await runtime.boundWorkdir(conv.id))?.id).toBe(pRes.workdir.id);
    const before = await runtime.policyInfo(host);
    expect(before?.workdirs.map((w) => [w.path, w.hasLease])).toEqual([
      [pRes.workdir.path, false],
      [eRes.workdir.path, false],
    ]);

    // Acquiring a lease for a path in the extra workdir leases that directory only.
    const acquired = await runtime.ensureWriteLease(host, path.join(eRes.workdir.path, 'note.txt'));
    expect(acquired.key).toBe(eRes.workdir.path);
    expect(runtime.holdsLease(host, eRes.workdir.path)).toBe(true);
    expect(runtime.holdsLease(host, pRes.workdir.path)).toBe(false);
    const after = await runtime.policyInfo(host);
    expect(after?.workdirs.map((w) => [w.path, w.hasLease])).toEqual([
      [pRes.workdir.path, false],
      [eRes.workdir.path, true],
    ]);
    // Protect rules are applied against the matching workdir.
    const extraRule = (await core.rpc.call('workdirs.get', { id: eRes.workdir.id })) as {
      workdir: { protectRules: { denyRead: string[] } };
    };
    expect(extraRule.workdir.protectRules.denyRead).toEqual(['secret.txt']);
    expect(
      runtime.matchesProtectRule(
        {
          id: eRes.workdir.id,
          path: eRes.workdir.path,
          name: path.basename(eRes.workdir.path),
          protectRules: { denyRead: ['secret.txt'], denyWrite: [] },
          allowedPorts: null,
          status: 'available',
          createdAt: 0,
          lastUsedAt: 0,
        },
        path.join(eRes.workdir.path, 'secret.txt'),
        'read',
      ),
    ).toBe(true);
    expect(
      runtime.matchesProtectRule(
        {
          id: pRes.workdir.id,
          path: pRes.workdir.path,
          name: path.basename(pRes.workdir.path),
          protectRules: { denyRead: ['secret.txt'], denyWrite: [] },
          allowedPorts: null,
          status: 'available',
          createdAt: 0,
          lastUsedAt: 0,
        },
        path.join(pRes.workdir.path, 'secret.txt'),
        'read',
      ),
    ).toBe(true);

    await runtime.releaseRun(host.runId);
    expect(runtime.holdsLease(host, eRes.workdir.path)).toBe(false);
  }, 120_000);
});
