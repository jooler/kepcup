import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AppError } from '@kepcup/shared';
import {
  botHomePath,
  canonicalPath,
  defaultHome,
  ensurePluginDataDir,
  expandTilde,
  pluginArtifactDirFor,
  pluginDataDirFor,
  resolvePaths,
  workspacePathFor,
  type AppPaths,
} from '../../src/infra/paths.js';

describe('resolvePaths', () => {
  it('defaults to ~/.kepcup', () => {
    const paths = resolvePaths();
    expect(paths.home).toBe(path.join(homedir(), '.kepcup'));
    expect(paths.logsDir).toBe(path.join(paths.home, 'logs'));
    expect(paths.mainDbPath).toBe(path.join(paths.home, 'main.db'));
    expect(paths.runsDbPath).toBe(path.join(paths.home, 'runs.db'));
  });

  it('places plugins under {home}/plugins (D104)', () => {
    const paths = resolvePaths();
    expect(paths.pluginsDir).toBe(path.join(paths.home, 'plugins'));
  });

  it('places execution-type plugin data under {home}/plugin-data (D125 补丁)', () => {
    const paths = resolvePaths();
    expect(paths.pluginDataDir).toBe(path.join(paths.home, 'plugin-data'));
  });

  it('honors the KEPCUP_HOME override passed by the caller', () => {
    const paths = resolvePaths('/tmp/kepcup-home-x');
    // macOS canonicalizes /tmp → /private/tmp (resolvePaths realpaths).
    expect(paths.home).toBe(canonicalPath('/tmp/kepcup-home-x'));
    expect(paths.mainDbPath).toBe(path.join(canonicalPath('/tmp/kepcup-home-x'), 'main.db'));
  });

  it('expands a leading tilde', () => {
    const paths = resolvePaths('~/kepcup-home');
    expect(paths.home).toBe(path.join(homedir(), 'kepcup-home'));
  });
});

describe('expandTilde', () => {
  it('expands ~ and ~/ prefixes', () => {
    expect(expandTilde('~')).toBe(homedir());
    expect(expandTilde('~/x/y')).toBe(path.join(homedir(), 'x/y'));
    expect(expandTilde('/plain/path')).toBe('/plain/path');
  });
});

describe('defaultHome', () => {
  it('matches the documented data directory', () => {
    expect(defaultHome()).toBe(path.join(homedir(), '.kepcup'));
  });
});

describe('botHomePath (D154)', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'bot-home-paths-'));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const paths = resolvePaths(path.join(root, 'data'));

  it('places the bot home at bots/{botId}/home', () => {
    expect(botHomePath(paths, 'bot_abc')).toBe(path.join(paths.home, 'bots', 'bot_abc', 'home'));
  });

  it('derives the bots/{botId} directory consistently and keeps bots distinct', () => {
    const first = botHomePath(paths, 'bot_a');
    expect(path.dirname(first)).toBe(path.join(paths.home, 'bots', 'bot_a'));
    expect(botHomePath(paths, 'bot_a')).toBe(first);
    expect(botHomePath(paths, 'bot_b')).not.toBe(first);
  });

  it('shares the bots/{botId} root with workspacePathFor but nests in neither', () => {
    const home = botHomePath(paths, 'bot_abc');
    const workspace = workspacePathFor(paths, 'bot_abc', 'conv_1');
    const botRoot = path.join(paths.home, 'bots', 'bot_abc');
    expect(path.dirname(home)).toBe(botRoot);
    expect(path.dirname(path.dirname(workspace))).toBe(botRoot);
    expect(workspace.startsWith(`${home}${path.sep}`)).toBe(false);
    expect(home.startsWith(`${workspace}${path.sep}`)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')(
    'resolves the path only: no realpath and no directory creation',
    () => {
      const real = path.join(root, 'real-data');
      mkdirSync(real, { recursive: true });
      const alias = path.join(root, 'data-link');
      symlinkSync(real, alias);
      // A deliberately non-canonical home: the helper must return it verbatim
      // instead of resolving the symlink.
      const aliased: AppPaths = { ...resolvePaths(real), home: alias };
      const home = botHomePath(aliased, 'bot_abc');
      expect(home).toBe(path.join(alias, 'bots', 'bot_abc', 'home'));
      expect(home).not.toBe(path.join(real, 'bots', 'bot_abc', 'home'));
      expect(existsSync(home)).toBe(false);
    },
  );
});

describe('plugin data directories (D125 补丁)', () => {
  const pluginRoot = mkdtempSync(path.join(tmpdir(), 'plugin-data-paths-'));
  afterAll(() => rmSync(pluginRoot, { recursive: true, force: true }));

  it('uses the lower-cased {ns}/{name} and no version segment', () => {
    const dir = pluginDataDirFor(pluginRoot, 'IO.GitHub.Alice/Doc-Tools');
    expect(dir).toBe(path.join(pluginRoot, 'io.github.alice', 'doc-tools'));
    // Version-independent: the same plugin id always resolves to the same dir.
    expect(pluginDataDirFor(pluginRoot, 'io.github.alice/doc-tools')).toBe(dir);
    expect(pluginArtifactDirFor(pluginRoot, 'io.github.alice/doc-tools')).toBe(
      path.join(dir, 'artifacts'),
    );
  });

  it('rejects ids that are not exactly two safe segments (PLUGIN_INVALID)', () => {
    for (const bad of [
      '../escape',
      'nodash',
      'a/b/c',
      '/abs/path',
      'a/../b',
      'io.test/..',
      'io.test/../escape',
      'io.test\\x',
      'io.test/na me',
      '',
    ]) {
      expect(() => pluginDataDirFor(pluginRoot, bad)).toThrow(AppError);
      try {
        pluginDataDirFor(pluginRoot, bad);
      } catch (error) {
        expect((error as AppError).code).toBe('PLUGIN_INVALID');
      }
    }
  });

  it('ensurePluginDataDir creates the private directory (0700) and returns it', () => {
    const dir = ensurePluginDataDir(pluginRoot, 'io.test/ensured');
    expect(dir).toBe(path.join(pluginRoot, 'io.test', 'ensured'));
    expect(statSync(dir).isDirectory()).toBe(true);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  });
});
