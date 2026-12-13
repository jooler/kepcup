import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, symlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const root = await mkdtemp(path.join(os.tmpdir(), 'pg-bot-home-'));
process.env.KEPCUP_HOME = root;
const { botOutput, resolveBotHome, OUTPUT_SUBDIR } = await import('../src/lib/bot-home.js');

const botsRoot = path.join(root, 'bots');
const bot1 = path.join(botsRoot, 'bot1', 'home');
const bot2 = path.join(botsRoot, 'bot2', 'home');

test('Bot Home validation and lazy output directory creation', async () => {
  try {
    await mkdir(bot1, { recursive: true });

    // Exactly one Bot directory: the fallback is unambiguous.
    const fallback = await resolveBotHome(undefined);
    assert.equal(fallback.home, bot1);

    const first = await botOutput(bot1);
    assert.equal(first.outputDir, path.join(bot1, ...OUTPUT_SUBDIR.split(path.sep)));
    assert.equal((await stat(first.outputDir)).isDirectory(), true);
    if (process.platform !== 'win32') {
      assert.equal((await stat(first.outputDir)).mode & 0o777, 0o700);
    }

    // A second Bot directory makes the no-argument fallback ambiguous.
    await mkdir(bot2, { recursive: true });
    const ambiguous = await resolveBotHome(undefined);
    assert.match(ambiguous.error, /2 个 Bot/);

    // Explicit bot_home still works, and a missing home is created lazily.
    const second = await botOutput(bot2);
    assert.equal(second.home, bot2);
    assert.equal((await stat(second.outputDir)).isDirectory(), true);

    for (const bad of [
      '/tmp/not-a-bot-home',
      path.join(botsRoot, 'bot1'),
      path.join(botsRoot, 'bot1', 'other'),
      path.join(root, 'etc'),
    ]) {
      const result = await resolveBotHome(bad);
      assert.ok(result.error, bad);
    }

    if (process.platform !== 'win32') {
      const outside = path.join(root, 'outside');
      await mkdir(outside, { recursive: true });
      const linkedBot = path.join(botsRoot, 'linked');
      await symlink(outside, linkedBot, 'dir');
      const linked = await resolveBotHome(path.join(linkedBot, 'home'));
      assert.match(linked.error ?? '', /父目录不安全|不在/);

      const realHome = path.join(botsRoot, 'realhome', 'home');
      await mkdir(realHome, { recursive: true });
      const linkedHome = path.join(botsRoot, 'linkhome');
      await symlink(path.join(botsRoot, 'realhome'), linkedHome, 'dir');
      const viaLink = await resolveBotHome(path.join(linkedHome, 'home'));
      assert.match(viaLink.error ?? '', /父目录不安全|不在/);

      await rm(path.join(bot1, 'generator'), { recursive: true, force: true });
      await symlink(outside, path.join(bot1, 'generator'), 'dir');
      const unsafeOutput = await botOutput(bot1);
      assert.match(unsafeOutput.error ?? '', /不安全/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
