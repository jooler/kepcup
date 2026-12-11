import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CoreHarness } from '@kepcup/core';
import { createTestCore, createTestStack, makeBot, makeProject, openDirect, waitFor } from '@kepcup/testkit';
import type { HandoverView } from '@kepcup/shared';
import { botHomePath, resolvePaths, workspacePathFor } from '../../src/infra/paths.js';

/**
 * D154 Phase 5A: Bot Home lifecycle and asset boundaries
 * (docs/design/67-bot-home.md §4 / §9 / §12-9/10; todo/bot-home.md §4 Phase 5A).
 *
 * - deleting a conversation keeps the home (workspace dies, home does not);
 * - removing a bot from a project keeps the home (the pair's workspace dies);
 * - deleting a bot removes the whole `bots/{id}` directory, home included;
 * - template export / import never carries the home;
 * - handover neither inventories nor copies the home;
 * - archive / read-only never touches the home.
 *
 * Real core wiring and real files: home paths come from `botHomePath` only
 * (never hand-built) and file contents / mtimes are asserted after each
 * unrelated operation.
 */

const SENTINEL = 'bot-home-lifecycle-sentinel';

/** Files seeded under a bot home (relative path, content). */
type HomeFiles = Array<[string, string]>;

async function createLifecycleCore(): Promise<{ core: CoreHarness; home: string }> {
  const home = await mkdtemp(path.join(tmpdir(), 'kepcup-bot-home-lifecycle-'));
  const core = await createTestCore({
    home,
    env: { KEPCUP_MOCK_LLM_URL: 'http://mock.invalid' },
  });
  return { core, home };
}

function homeOf(core: CoreHarness, botId: string): string {
  // Single source of truth: the path is never assembled by hand.
  return botHomePath(resolvePaths(core.services.paths.home), botId);
}

/** Creates the home through `BotHomeService.ensure` and writes the files. */
function seedHome(core: CoreHarness, botId: string, files: HomeFiles): string {
  const botHome = core.services.botHome;
  if (botHome === null) throw new Error('BotHomeService not wired');
  const home = botHome.ensure(botId);
  for (const [relative, content] of files) {
    const full = path.join(home, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return home;
}

/** Seeds the per-conversation workspace so its deletion is observable too. */
function seedWorkspace(
  core: CoreHarness,
  botId: string,
  conversationId: string,
  files: HomeFiles,
): string {
  const workspace = workspacePathFor(core.services.paths, botId, conversationId);
  for (const [relative, content] of files) {
    const full = path.join(workspace, relative);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return workspace;
}

function expectFileIntact(file: string, content: string, mtimeMs: number): void {
  expect(existsSync(file)).toBe(true);
  expect(readFileSync(file, 'utf8')).toBe(content);
  expect(statSync(file).mtimeMs).toBe(mtimeMs);
}

describe('Bot Home lifecycle (D154 §4 / §9)', () => {
  const cores: CoreHarness[] = [];
  const homes: string[] = [];

  beforeEach(async () => {
    const created = await createLifecycleCore();
    cores.push(created.core);
    homes.push(created.home);
  });

  afterEach(async () => {
    for (const core of cores.splice(0)) await core.close();
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });

  function core(): CoreHarness {
    return cores[cores.length - 1]!;
  }

  it('deleting a conversation keeps the home; only the conversation workspace goes', async () => {
    const bot = await makeBot(core(), '甲');
    const conversation = await openDirect(core(), bot.id);
    const home = seedHome(core(), bot.id, [
      ['notes.txt', SENTINEL],
      [path.join('tools', 'run.sh'), 'echo home'],
    ]);
    const workspace = seedWorkspace(core(), bot.id, conversation.id, [['tmp.txt', 'workspace']]);
    const notes = path.join(home, 'notes.txt');
    const before = statSync(notes).mtimeMs;

    await core().services.domain!.lifecycle.deleteConversation(conversation.id);

    expect(existsSync(workspace)).toBe(false);
    expect(existsSync(home)).toBe(true);
    expectFileIntact(notes, SENTINEL, before);
    expect(readFileSync(path.join(home, 'tools', 'run.sh'), 'utf8')).toBe('echo home');
    // The home itself is still a real directory, not a dangling path.
    expect(statSync(home).isDirectory()).toBe(true);
  });

  it('removing a bot from a project keeps the home', async () => {
    const lead = await makeBot(core(), '组长');
    const member = await makeBot(core(), '组员');
    const project = await makeProject(core(), '项目组', [lead.id, member.id]);
    const home = seedHome(core(), member.id, [['cache.txt', SENTINEL]]);
    const workspace = seedWorkspace(core(), member.id, project.id, [['pair.txt', 'workspace']]);
    const cache = path.join(home, 'cache.txt');
    const before = statSync(cache).mtimeMs;

    await core().services.domain!.lifecycle.removeProjectMember(project.id, member.id);

    expect(existsSync(workspace)).toBe(false);
    expect(existsSync(home)).toBe(true);
    expectFileIntact(cache, SENTINEL, before);
    // The member row is gone; the home is not tied to the membership.
    const remaining = await core().services.domain!.conversations.memberBotIds(project.id);
    expect(remaining).not.toContain(member.id);
  });

  it('deleting a bot removes the whole bots/{id} directory, home included', async () => {
    const doomed = await makeBot(core(), '要删的');
    const survivor = await makeBot(core(), '留下的');
    const doomedHome = seedHome(core(), doomed.id, [['work.txt', SENTINEL]]);
    const survivorHome = seedHome(core(), survivor.id, [['keep.txt', 'keep']]);
    const survivorFile = path.join(survivorHome, 'keep.txt');
    const survivorMtime = statSync(survivorFile).mtimeMs;
    const doomedBotDir = path.dirname(doomedHome);

    await core().services.domain!.lifecycle.deleteBot(doomed.id);

    expect(existsSync(doomedHome)).toBe(false);
    expect(existsSync(doomedBotDir)).toBe(false);
    // Another bot's home is untouched (no cross-bot cleanup).
    expectFileIntact(survivorFile, 'keep', survivorMtime);
  });
});

describe('Bot Home asset boundaries (D154 §4 / §12-10)', () => {
  const cores: CoreHarness[] = [];
  const homes: string[] = [];

  beforeEach(async () => {
    const created = await createLifecycleCore();
    cores.push(created.core);
    homes.push(created.home);
  });

  afterEach(async () => {
    for (const core of cores.splice(0)) await core.close();
    for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true });
  });

  function core(): CoreHarness {
    return cores[cores.length - 1]!;
  }

  function collectKeys(value: unknown, out: string[] = []): string[] {
    if (Array.isArray(value)) {
      for (const item of value) collectKeys(item, out);
    } else if (value !== null && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        out.push(key);
        collectKeys(child, out);
      }
    }
    return out;
  }

  it('template export carries no home entry and import does not migrate it', async () => {
    const bot = await makeBot(core(), '模板来源');
    const home = seedHome(core(), bot.id, [
      ['draft.md', SENTINEL],
      [path.join('data', 'cache.json'), '{"home":true}'],
    ]);
    const draft = path.join(home, 'draft.md');
    const before = statSync(draft).mtimeMs;
    const exportDir = mkdtempSync(path.join(tmpdir(), 'kepcup-bot-template-export-'));
    const target = path.join(exportDir, 'bot.json');

    try {
      const exported = await core().services.domain!.botTemplates.exportTo(bot.id, target);
      expect(exported.counts).toEqual({
        authoredSkills: 0,
        importedSkills: 0,
        hasAvatar: false,
      });

      const text = readFileSync(target, 'utf8');
      const template = JSON.parse(text) as Record<string, unknown>;
      // No structural slot for the home — and no content of it either.
      expect(collectKeys(template)).not.toContain('home');
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain(home);
      expect(text).not.toContain('cache.json');
      // The home files were not mistaken for authored skills.
      expect(template.skills).toEqual({ authored: [], imported: [] });

      // Import creates a fresh bot; the home is not migrated (absent or empty).
      const inspected = core().services.domain!.botTemplates.inspect(target);
      const imported = await core().services.domain!.botTemplates.importFrom(
        target,
        inspected.sha256,
      );
      expect(imported.botId).not.toBe(bot.id);
      const importedHome = homeOf(core(), imported.botId);
      const entries = existsSync(importedHome) ? readdirSync(importedHome) : [];
      expect(entries).toEqual([]);

      // Export / import never touch the source home.
      expectFileIntact(draft, SENTINEL, before);
    } finally {
      rmSync(exportDir, { recursive: true, force: true });
    }
  });

  it('archiving or marking a conversation read-only leaves the home untouched', async () => {
    const bot = await makeBot(core(), '甲');
    const conversation = await openDirect(core(), bot.id);
    const home = seedHome(core(), bot.id, [['state.txt', SENTINEL]]);
    const file = path.join(home, 'state.txt');
    const before = statSync(file).mtimeMs;

    await core().rpc.call('conversations.archive', { id: conversation.id });
    await core().services.domain!.conversations.setReadOnly(conversation.id, true);

    expectFileIntact(file, SENTINEL, before);
    expect(existsSync(home)).toBe(true);
  });
});

describe('Bot Home and handover (D154 §4 / §12-10)', () => {
  const stacks: Array<{ cleanup(): Promise<void> }> = [];

  afterEach(async () => {
    for (const stack of stacks.splice(0)) await stack.cleanup();
  });

  type Identity = Parameters<
    NonNullable<CoreHarness['services']['handover']>['propose']
  >[0];

  it('handover neither inventories nor copies the home', async () => {
    const stack = await createTestStack();
    stacks.push(stack);
    const { core } = stack;
    const to = await makeBot(core, '接手方');
    // The butler can hand over any bot's assets; a regular bot's inventory hides
    // `model:*`, so the butler keeps the model entry (a real, non-empty plan) visible.
    const { bot: from, conversationId } = (await core.rpc.call('butler.ensure', {})) as {
      bot: { id: string };
      conversationId: string;
    };
    const home = seedHome(core, from.id, [
      ['toolbox.sh', SENTINEL],
      [path.join('data', 'notes.txt'), 'home data'],
    ]);
    const toolbox = path.join(home, 'toolbox.sh');
    const before = statSync(toolbox).mtimeMs;
    const identity = {
      botId: from.id,
      conversationId,
      runId: 'run_lifecycle',
      loopType: 'turn',
    } as Identity;

    const host = core.services.handover!;
    const inspected = await host.inspect(identity, { botId: from.id });
    if (!inspected.ok) throw new Error(inspected.message);
    const keys = inspected.inspection.entries.map((entry) => entry.key);
    // The inventory is a real asset list (the model entry is always there)...
    expect(keys).toContain('model:inherit');
    // ...and contains no home asset of any shape.
    expect(keys.filter((key) => key.startsWith('home:') || key.includes('/home'))).toEqual([]);
    expect(JSON.stringify(inspected.inspection)).not.toContain(home);

    const proposed = await host.propose(identity, {
      fromBotId: from.id,
      target: { kind: 'existing', botId: to.id },
      items: [{ key: 'model:inherit' }],
      handoverNote: '',
      note: '',
    });
    expect(proposed, proposed.message).toMatchObject({ ok: true });

    const approval = await waitFor(
      async () =>
        (await core.services.domain!.approvals.list(conversationId)).find(
          (entry) => entry.kind === 'bot_handover' && entry.status === 'pending',
        ) ?? null,
      { label: 'pending bot_handover card' },
    );
    // The copy plan carries only the selected model item — never the home.
    const payload = approval.payload as { items: Array<{ key: string }> };
    expect(payload.items.map((item) => item.key)).toEqual(['model:inherit']);

    await core.rpc.call('approvals.decide', {
      id: approval.id,
      approve: true,
      handoverSelection: ['model:inherit'],
    });
    const view: HandoverView = await waitFor(
      async () => {
        const current = await host.view(approval.id);
        return current !== null &&
          current.status !== 'proposed' &&
          current.status !== 'applying'
          ? current
          : null;
      },
      { label: 'handover settled', timeoutMs: 30_000 },
    );
    expect(view.status).toBe('completed');

    // The target got no copy of the source home, and the source kept it.
    const toHome = homeOf(core, to.id);
    const toEntries = existsSync(toHome) ? readdirSync(toHome) : [];
    expect(toEntries).toEqual([]);
    expectFileIntact(toolbox, SENTINEL, before);
    expect(readFileSync(path.join(home, 'data', 'notes.txt'), 'utf8')).toBe('home data');
  });
});
