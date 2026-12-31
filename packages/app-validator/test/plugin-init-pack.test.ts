import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ZipArchive } from '@kepcup/package-guard';
import { initPluginDirectory } from '../src/plugin/init.js';
import { PluginPackError, packPlugin, packPluginDirectory } from '../src/plugin/pack.js';
import { validatePlugin } from '../src/plugin/validate.js';

/**
 * `kepcup-app init plugin` / `pack` (D104 P2 step 5): the generated skeleton validates, the
 * archive is reproducible and exclusion rules / symlinks / validation errors are enforced.
 */

const dirs: string[] = [];
const ORIGINAL_CWD = process.cwd();

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  process.chdir(ORIGINAL_CWD);
});

async function tmp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'app-validator-pack-'));
  dirs.push(dir);
  return dir;
}

const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"/>';

async function minimalPlugin(dir: string): Promise<string> {
  await mkdir(path.join(dir, 'skills', 'hello'), { recursive: true });
  await writeFile(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      format_version: 1,
      id: 'io.github.tester/demo',
      name: 'Demo',
      version: '1.0.0',
      description: 'A demo plugin',
      usage: '启用即可使用。',
      author: { name: 'Tester' },
      homepage: 'https://example.com',
      icon: 'icon.svg',
      engines: { kepcup: '>=0.4.0' },
      contributions: { skills: [{ dir: 'skills/hello' }] },
    }),
  );
  await writeFile(path.join(dir, 'README.md'), '# Demo\n');
  await writeFile(path.join(dir, 'icon.svg'), ICON_SVG);
  await writeFile(
    path.join(dir, 'skills', 'hello', 'SKILL.md'),
    '---\nname: hello\ndescription: Says hello\n---\n# Hello\n',
  );
  return dir;
}

async function zipNames(file: string): Promise<string[]> {
  const zip = await ZipArchive.open(file);
  try {
    return zip.entries.map((entry) => entry.name);
  } finally {
    await zip.close();
  }
}

describe('initPluginDirectory', () => {
  it('writes a skeleton that validates with no errors', async () => {
    const dir = path.join(await tmp(), 'demo-plugin');
    const result = await initPluginDirectory({ dir });
    expect(result.id).toBe('io.github.your-name/demo-plugin');
    expect(result.files).toEqual(['plugin.json', 'README.md', 'icon.svg', 'skills/hello/SKILL.md']);
    const report = await validatePlugin(dir);
    expect(report.checks.filter((check) => check.severity === 'error')).toEqual([]);
    expect(report.checks.some((check) => check.id === 'plugin.manifest-metadata')).toBe(true);
  });

  it('seeds an example config field and previews the capability line (D105 P5)', async () => {
    const dir = path.join(await tmp(), 'demo-config');
    await initPluginDirectory({ dir });
    const manifest = JSON.parse(await readFile(path.join(dir, 'plugin.json'), 'utf8')) as {
      config?: { fields: Array<Record<string, unknown>> };
    };
    expect(manifest.config?.fields.map((field) => field.key)).toEqual(['greetingPrefix']);
    const report = await validatePlugin(dir);
    expect(report.checks.filter((check) => check.severity === 'error')).toEqual([]);
    const capabilities = report.checks.find((check) => check.id === 'plugin.capabilities');
    expect((capabilities?.details as { configFields: number }).configFields).toBe(1);
    // README points at the development guide and the instances declaration.
    const readme = await readFile(path.join(dir, 'README.md'), 'utf8');
    expect(readme).toContain('write-a-plugin.md');
    expect(readme).toContain('instances');
  });

  it('honours --id and --name', async () => {
    const dir = path.join(await tmp(), 'demo');
    await initPluginDirectory({ dir, id: 'io.github.alice/demo-tools', name: 'Alice Tools' });
    const manifest = JSON.parse(await readFile(path.join(dir, 'plugin.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(manifest['id']).toBe('io.github.alice/demo-tools');
    expect(manifest['name']).toBe('Alice Tools');
  });

  it('protects a non-empty directory unless --force is given', async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, 'keep.txt'), 'keep');
    await expect(initPluginDirectory({ dir })).rejects.toThrow(/not empty/);
    await initPluginDirectory({ dir, force: true });
    expect(await readFile(path.join(dir, 'keep.txt'), 'utf8')).toBe('keep');
    expect(await readFile(path.join(dir, 'plugin.json'), 'utf8')).toContain('"format_version": 1');
  });

  it('rejects invalid and reserved ids', async () => {
    const base = await tmp();
    await expect(
      initPluginDirectory({ dir: path.join(base, 'a'), id: 'not-an-id' }),
    ).rejects.toThrow(/not a valid plugin id/);
    await expect(
      initPluginDirectory({ dir: path.join(base, 'b'), id: 'com.kepcup/evil' }),
    ).rejects.toThrow(/reserved/);
  });
});

describe('packPluginDirectory', () => {
  it('is reproducible: two runs and a different creation order give the same sha256', async () => {
    const first = await minimalPlugin(await tmp());
    const a = await packPluginDirectory({ dir: first, out: path.join(await tmp(), 'a.kepcup') });
    const b = await packPluginDirectory({ dir: first, out: path.join(await tmp(), 'b.kepcup') });
    expect(a.sha256).toBe(b.sha256);
    expect(await readFile(a.path)).toEqual(await readFile(b.path));

    const second = await tmp();
    await writeFile(path.join(second, 'README.md'), '# Demo\n');
    const manifest = await readFile(path.join(first, 'plugin.json'));
    const icon = await readFile(path.join(first, 'icon.svg'));
    const skill = await readFile(path.join(first, 'skills/hello/SKILL.md'));
    await mkdir(path.join(second, 'skills', 'hello'), { recursive: true });
    await writeFile(path.join(second, 'skills/hello/SKILL.md'), skill);
    await writeFile(path.join(second, 'plugin.json'), manifest);
    await writeFile(path.join(second, 'icon.svg'), icon);
    const c = await packPluginDirectory({ dir: second, out: path.join(await tmp(), 'c.kepcup') });
    expect(c.sha256).toBe(a.sha256);
  });

  it('excludes .git, node_modules, .DS_Store, *.kepcup and .kepcup-ignore paths', async () => {
    const dir = await minimalPlugin(await tmp());
    await mkdir(path.join(dir, '.git'), { recursive: true });
    await writeFile(path.join(dir, '.git', 'config'), 'git');
    await mkdir(path.join(dir, 'node_modules', 'x'), { recursive: true });
    await writeFile(path.join(dir, 'node_modules', 'x', 'index.js'), 'x');
    await writeFile(path.join(dir, '.DS_Store'), 'junk');
    await writeFile(path.join(dir, 'old.kepcup'), 'junk');
    await writeFile(path.join(dir, 'secret.txt'), 'secret');
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'dist', 'out.txt'), 'out');
    await writeFile(path.join(dir, '.kepcup-ignore'), '# ignore\nsecret.txt\ndist/\n');
    const result = await packPluginDirectory({ dir, out: path.join(await tmp(), 'out.kepcup') });
    const names = await zipNames(result.path);
    expect(names).toContain('plugin.json');
    expect(names).toContain('skills/hello/SKILL.md');
    for (const name of names) {
      expect(name.startsWith('.git')).toBe(false);
      expect(name.startsWith('node_modules')).toBe(false);
      expect(name.includes('.DS_Store')).toBe(false);
      expect(name.endsWith('.kepcup')).toBe(false);
      expect(name.includes('secret.txt')).toBe(false);
      expect(name.startsWith('dist')).toBe(false);
    }
  });

  it('refuses symbolic links', async () => {
    const dir = await minimalPlugin(await tmp());
    await symlink(path.join(dir, 'README.md'), path.join(dir, 'link.md'));
    const failure = packPluginDirectory({ dir, out: path.join(await tmp(), 'out.kepcup') });
    await expect(failure).rejects.toMatchObject({ report: { exitCode: 1 } });
    const report = await failure.catch((error: PluginPackError) => error.report);
    expect(report?.checks.some((check) => check.id === 'plugin.files-path')).toBe(true);
  });

  it('validates the packed view, so excluded trees may contain anything (symlinks, junk)', async () => {
    const dir = await minimalPlugin(await tmp());
    // A real development directory: node_modules with symlinked binaries, an ignored build
    // directory with a symlink, and an upper-case stale archive.
    await mkdir(path.join(dir, 'node_modules', '.bin'), { recursive: true });
    await symlink(path.join(dir, 'README.md'), path.join(dir, 'node_modules', '.bin', 'tool'));
    await mkdir(path.join(dir, 'build'), { recursive: true });
    await symlink(path.join(dir, 'README.md'), path.join(dir, 'build', 'link.md'));
    await writeFile(path.join(dir, 'OLD.KEPCUP'), 'junk');
    await writeFile(path.join(dir, '.kepcup-ignore'), 'build/\n');
    const result = await packPluginDirectory({ dir, out: path.join(await tmp(), 'out.kepcup') });
    const names = await zipNames(result.path);
    expect(names).toEqual(['README.md', 'icon.svg', 'plugin.json', 'skills/hello/SKILL.md']);
    expect(names.some((name) => name.endsWith('/'))).toBe(false);
    // The raw directory would NOT validate (symlinks) — pack judges what ships instead.
    expect((await validatePlugin(dir)).exitCode).toBe(1);
    expect((await validatePlugin(result.path)).exitCode).toBe(0);
  });

  it('CLI exit codes: plugin content problems → 1 with the report, tool failures → 2', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    };
    const args = (dir: string, file: string, json = false) =>
      ({ command: 'packPlugin', dir, out: file, json }) as const;

    const linked = await minimalPlugin(await tmp());
    await symlink(path.join(linked, 'README.md'), path.join(linked, 'link.md'));
    expect(await packPlugin(args(linked, path.join(await tmp(), 'a.kepcup')), io)).toBe(1);
    expect(err.join('')).toContain('plugin.files-path');

    const badIgnore = await minimalPlugin(await tmp());
    await writeFile(path.join(badIgnore, '.kepcup-ignore'), '../outside\n');
    expect(await packPlugin(args(badIgnore, path.join(await tmp(), 'b.kepcup')), io)).toBe(2);
    expect(err.join('')).toContain('.kepcup-ignore has an invalid path');

    const ok = await minimalPlugin(await tmp());
    out.length = 0;
    expect(await packPlugin(args(ok, path.join(await tmp(), 'c.kepcup'), true), io)).toBe(0);
    const parsed = JSON.parse(out.join('')) as { path: string; sha256: string; size: number };
    expect(parsed.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(parsed.size).toBeGreaterThan(0);
  });

  it('writes no output when validation fails', async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, 'plugin.json'), '{"format_version":1}');
    const out = path.join(await tmp(), 'out.kepcup');
    await expect(packPluginDirectory({ dir, out })).rejects.toMatchObject({
      report: { exitCode: 1 },
    });
    await expect(readFile(out)).rejects.toThrow();
  });

  it('skips top-level dist/ for non-executing plugins but keeps it when runtime.entry is under dist/', async () => {
    const nonExec = await minimalPlugin(await tmp());
    await mkdir(path.join(nonExec, 'dist'), { recursive: true });
    await writeFile(path.join(nonExec, 'dist', 'build.txt'), 'build output');
    await writeFile(path.join(nonExec, 'dist', 'old.kepcup'), 'old package');
    const dataPlugin = await packPluginDirectory({
      dir: nonExec,
      out: path.join(await tmp(), 'data.kepcup'),
    });
    const dataNames = await zipNames(dataPlugin.path);
    expect(dataNames.some((name) => name === 'dist' || name.startsWith('dist/'))).toBe(false);

    const execDir = await minimalPlugin(await tmp());
    const manifest = JSON.parse(
      await readFile(path.join(execDir, 'plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    manifest['runtime'] = { entry: 'dist/main.js', hostApi: '^1' };
    await writeFile(path.join(execDir, 'plugin.json'), JSON.stringify(manifest));
    await mkdir(path.join(execDir, 'dist'), { recursive: true });
    await writeFile(path.join(execDir, 'dist', 'main.js'), 'export default 1;\n');
    await writeFile(path.join(execDir, 'dist', 'chunk.js'), 'export const chunk = 1;\n');
    const execPlugin = await packPluginDirectory({
      dir: execDir,
      out: path.join(await tmp(), 'exec.kepcup'),
    });
    const execNames = await zipNames(execPlugin.path);
    expect(execNames).toContain('dist/main.js');
    expect(execNames).toContain('dist/chunk.js');
    expect(execNames.some((name) => name.endsWith('/'))).toBe(false);
  });

  it('ignores top-level Dist/ case-insensitively but keeps nested dist/ directories', async () => {
    const dir = await minimalPlugin(await tmp());
    await mkdir(path.join(dir, 'Dist'), { recursive: true });
    await writeFile(path.join(dir, 'Dist', 'stale.txt'), 'stale build output');
    await mkdir(path.join(dir, 'skills', 'hello', 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'skills', 'hello', 'dist', 'keep.txt'), 'keep me');
    const result = await packPluginDirectory({ dir, out: path.join(await tmp(), 'out.kepcup') });
    const names = await zipNames(result.path);
    expect(
      names.some((name) => name.toLowerCase() === 'dist' || name.toLowerCase().startsWith('dist/')),
    ).toBe(false);
    expect(names).toContain('skills/hello/dist/keep.txt');
  });

  it('fails closed when runtime.entry is missing or hidden by .kepcup-ignore', async () => {
    const dir = await minimalPlugin(await tmp());
    const manifest = JSON.parse(await readFile(path.join(dir, 'plugin.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    manifest['runtime'] = { entry: 'dist/main.js', hostApi: '^1' };
    await writeFile(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'dist', 'main.js'), 'export default 1;\n');
    await writeFile(path.join(dir, '.kepcup-ignore'), 'dist/\n');
    const out = path.join(await tmp(), 'out.kepcup');
    const failure = packPluginDirectory({ dir, out });
    await expect(failure).rejects.toMatchObject({ report: { exitCode: 1 } });
    const report = await failure.catch((error: PluginPackError) => error.report);
    expect(
      report?.checks.some(
        (check) => check.id === 'plugin.files-path' && check.message.includes('dist/main.js'),
      ),
    ).toBe(true);
    await expect(readFile(out)).rejects.toThrow();
  });

  it('fails closed when runtime.entry casing does not match the shipped entry', async () => {
    const dir = await minimalPlugin(await tmp());
    const manifest = JSON.parse(await readFile(path.join(dir, 'plugin.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    manifest['runtime'] = { entry: 'DIST/main.js', hostApi: '^1' };
    await writeFile(path.join(dir, 'plugin.json'), JSON.stringify(manifest));
    await mkdir(path.join(dir, 'dist'), { recursive: true });
    await writeFile(path.join(dir, 'dist', 'main.js'), 'export default 1;\n');
    const out = path.join(await tmp(), 'out.kepcup');
    const failure = packPluginDirectory({ dir, out });
    await expect(failure).rejects.toMatchObject({ report: { exitCode: 1 } });
    const report = await failure.catch((error: PluginPackError) => error.report);
    expect(report?.checks.some((check) => check.message.includes('DIST/main.js'))).toBe(true);
    await expect(readFile(out)).rejects.toThrow();
  });

  it('ignores a top-level dist symlink for non-executing plugins but still rejects it when executing', async () => {
    const nonExec = await minimalPlugin(await tmp());
    const sharedDist = path.join(await tmp(), 'shared-dist');
    await mkdir(sharedDist, { recursive: true });
    await writeFile(path.join(sharedDist, 'main.js'), 'export default 1;\n');
    await symlink(sharedDist, path.join(nonExec, 'dist'));
    const dataPlugin = await packPluginDirectory({
      dir: nonExec,
      out: path.join(await tmp(), 'data.kepcup'),
    });
    const dataNames = await zipNames(dataPlugin.path);
    expect(
      dataNames.some(
        (name) => name.toLowerCase() === 'dist' || name.toLowerCase().startsWith('dist/'),
      ),
    ).toBe(false);

    const execDir = await minimalPlugin(await tmp());
    const manifest = JSON.parse(
      await readFile(path.join(execDir, 'plugin.json'), 'utf8'),
    ) as Record<string, unknown>;
    manifest['runtime'] = { entry: 'dist/main.js', hostApi: '^1' };
    await writeFile(path.join(execDir, 'plugin.json'), JSON.stringify(manifest));
    await symlink(sharedDist, path.join(execDir, 'dist'));
    await expect(
      packPluginDirectory({ dir: execDir, out: path.join(await tmp(), 'exec.kepcup') }),
    ).rejects.toMatchObject({ report: { exitCode: 1 } });
  });

  it('uses <id with __>-<version>.kepcup by default', async () => {
    const dir = await minimalPlugin(await tmp());
    const cwd = await tmp();
    process.chdir(cwd);
    try {
      const result = await packPluginDirectory({ dir });
      expect(await realpath(result.path)).toBe(
        path.join(await realpath(cwd), 'io.github.tester__demo-1.0.0.kepcup'),
      );
      expect(await zipNames(result.path)).toContain('plugin.json');
    } finally {
      process.chdir(ORIGINAL_CWD);
    }
  });

  it('surfaces the validation report on PluginPackError', async () => {
    const dir = await tmp();
    await writeFile(path.join(dir, 'plugin.json'), '{"format_version":2}');
    await expect(
      packPluginDirectory({ dir, out: path.join(await tmp(), 'out.kepcup') }),
    ).rejects.toBeInstanceOf(PluginPackError);
  });
});
