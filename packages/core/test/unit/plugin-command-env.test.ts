import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { type PluginConflict } from '@kepcup/shared';
import { buildPluginFixture } from '@kepcup/testkit';

import { PluginPackager } from '../../src/plugins/package.js';
import {
  type PluginIdentity,
  type PluginLedger,
  type PluginProjector,
  type PluginProjectionContext,
} from '../../src/plugins/projectors/index.js';
import { PluginRegistry } from '../../src/plugins/registry.js';
import { PluginStore } from '../../src/plugins/store.js';
import { createSqliteDatabase } from '../../src/data/sqlite.js';
import { openDatabase } from '../../src/infra/db.js';
import { deriveKey, KEY_INFO } from '../../src/infra/crypto.js';
import { runMigrations } from '../../src/infra/migrate.js';
import { migrationsUrl } from '../../src/start.js';

/**
 * PluginRegistry.commandEnvFor（`config.fields[].env`）：Bot 任务命令环境的注入源——
 * 非敏感 config_json 直读、敏感走 secrets 解密、注入值登记 redact 名单；isConsumable
 * 闸门（停用排除）、空值跳过、同名 env 先到先得。
 */

const root = mkdtempSync(path.join(tmpdir(), 'plugin-command-env-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const noopLogger = {
  info() {},
  warn() {},
  error() {},
  debug() {},
  child: () => noopLogger,
};

/** 最小技能投影器：只维护账本（commandEnvFor 不关心投影内容，install 管线需要它）。 */
class SkillProjectorFake implements PluginProjector {
  readonly kind = 'skill' as const;
  async inspect(_ctx: PluginProjectionContext) {
    return { items: [], conflicts: [] as PluginConflict[], blockers: [] as string[] };
  }
  async project(ctx: PluginProjectionContext): Promise<void> {
    for (const ref of ctx.manifest.contributions.skills.map((skill) => skill.dir)) {
      ctx.ledger.add(this.kind, ref);
    }
  }
  async unproject(
    _plugin: PluginIdentity,
    refs: readonly string[],
    ledger: PluginLedger,
  ): Promise<void> {
    for (const ref of refs) ledger.remove(this.kind, ref);
  }
  async setEnabled(): Promise<void> {}
  async update(oldCtx: PluginProjectionContext, newCtx: PluginProjectionContext): Promise<void> {
    const refs = newCtx.manifest.contributions.skills.map((skill) => skill.dir);
    for (const ref of refs) await newCtx.ledger.add(this.kind, ref);
    for (const ref of oldCtx.manifest.contributions.skills.map((skill) => skill.dir)) {
      if (!refs.includes(ref)) await oldCtx.ledger.remove(this.kind, ref);
    }
  }
}

let fixtureCounter = 0;
async function makeRegistry(options: { omitGetValue?: boolean } = {}): Promise<{
  registry: PluginRegistry;
  redactValues: string[];
  store: PluginStore;
  install: (configFields: Array<Record<string, unknown>>) => Promise<string>;
  corruptConfigJson: (id: string) => void;
}> {
  fixtureCounter += 1;
  const home = mkdtempSync(path.join(root, `home-${fixtureCounter}-`));
  const paths = {
    pluginsDir: path.join(home, 'plugins'),
    pluginDataDir: path.join(home, 'plugin-data'),
    toolchainsDir: path.join(home, 'toolchains'),
  };
  mkdirSync(paths.pluginsDir, { recursive: true });
  const raw = openDatabase({
    path: path.join(home, 'main.db'),
    key: deriveKey(Buffer.alloc(32, 7), KEY_INFO.mainDb),
  });
  runMigrations(raw, migrationsUrl('main'));
  const db = createSqliteDatabase(raw);
  const store = new PluginStore(db);
  const packager = new PluginPackager({
    pluginsDir: paths.pluginsDir,
    logger: noopLogger,
    appVersion: '0.0.0-test',
  });
  const secretValues = new Map<string, string>();
  const redactValues: string[] = [];
  const secrets = {
    hasValue: async (name: string) => secretValues.has(name),
    ...(options.omitGetValue === true
      ? {}
      : { getValue: async (name: string) => secretValues.get(name) ?? null }),
    setValue: async (name: string, value: string) => void secretValues.set(name, value),
    removeValue: async (name: string) => void secretValues.delete(name),
    names: async () => [...secretValues.keys()],
    registerRedactValue: async (value: string) => void redactValues.push(value),
  };
  const registry = new PluginRegistry({
    store,
    packager,
    projectors: [new SkillProjectorFake()],
    pluginsDir: paths.pluginsDir,
    pluginDataDir: paths.pluginDataDir,
    clock: { now: () => 1 },
    logger: noopLogger,
    secrets,
    events: { emit: () => undefined },
    audit: { recordSystem: () => null },
  });
  const install = async (configFields: Array<Record<string, unknown>>): Promise<string> => {
    fixtureCounter += 1;
    const id = `io.github.tester/env${fixtureCounter}`;
    const built = await buildPluginFixture({
      dir: path.join(paths.pluginsDir, `fixture-${fixtureCounter}`),
      manifest: {
        id,
        version: '1.0.0',
        config: { fields: configFields },
        contributions: {
          skills: [{ dir: 'skills/alpha' }],
          connectors: [],
          mcp: [],
          mail: [],
        },
      },
      skills: [{ name: 'alpha' }],
    });
    await registry.install({
      source: { kind: 'file', path: built.path } as const,
      sha256: built.sha256,
    });
    return id;
  };
  return {
    registry,
    redactValues,
    store,
    install,
    corruptConfigJson: async (id: string) => store.update(id, { configJson: '{broken' }),
  };
}

describe('PluginRegistry.commandEnvFor', () => {
  it('非敏感 config 值注入 + 登记 redact 名单', async () => {
    const rig = await makeRegistry();
    const id = await rig.install([
      { key: 'apiToken', type: 'string', title: 'Token', env: 'MINERU_TOKEN', masked: true },
    ]);
    await rig.registry.setConfig(id, { apiToken: 'ab-1234567890wxyz' });
    expect(await rig.registry.commandEnvFor([id])).toEqual({
      MINERU_TOKEN: 'ab-1234567890wxyz',
    });
    expect(rig.redactValues).toContain('ab-1234567890wxyz');
  });

  it('敏感字段走 secrets 解密（config_json 不含值）', async () => {
    const rig = await makeRegistry();
    const id = await rig.install([
      { key: 'secret', type: 'string', title: 'Secret', sensitive: true, env: 'X_SECRET' },
    ]);
    await rig.registry.setConfig(id, { secret: 's3cret-value' });
    const env = await rig.registry.commandEnvFor([id]);
    expect(env.X_SECRET).toBe('s3cret-value');
    expect(rig.redactValues).toContain('s3cret-value');
    expect(JSON.parse((await rig.store.get(id))?.configJson ?? '{}')).not.toHaveProperty('secret');
  });

  it('空值 / 未设置 env 的字段跳过；未存配置 = 空环境', async () => {
    const rig = await makeRegistry();
    const id = await rig.install([
      { key: 'apiToken', type: 'string', title: 'Token', env: 'MINERU_TOKEN' },
      { key: 'plain', type: 'string', title: 'Plain' },
    ]);
    expect(await rig.registry.commandEnvFor([id])).toEqual({});
    await rig.registry.setConfig(id, { apiToken: '', plain: 'visible' });
    expect(await rig.registry.commandEnvFor([id])).toEqual({});
  });

  it('停用插件不注入（isConsumable 闸门）', async () => {
    const rig = await makeRegistry();
    const id = await rig.install([
      { key: 'apiToken', type: 'string', title: 'Token', env: 'MINERU_TOKEN' },
    ]);
    await rig.registry.setConfig(id, { apiToken: 'tok-1234567890' });
    await rig.registry.setEnabled(id, false);
    expect(await rig.registry.commandEnvFor([id])).toEqual({});
  });

  it('同名 env 先到先得；数字值字符串化', async () => {
    const rig = await makeRegistry();
    const first = await rig.install([
      { key: 'shared', type: 'string', title: 'Shared', env: 'SHARED_VAR' },
    ]);
    const second = await rig.install([
      { key: 'shared', type: 'string', title: 'Shared', env: 'SHARED_VAR' },
      { key: 'port', type: 'number', title: 'Port', env: 'APP_PORT' },
    ]);
    await rig.registry.setConfig(first, { shared: 'first-value' });
    await rig.registry.setConfig(second, { shared: 'second-value', port: 8080 });
    const env = await rig.registry.commandEnvFor([first, second]);
    expect(env.SHARED_VAR).toBe('first-value');
    expect(env.APP_PORT).toBe('8080');
  });

  it('同插件内两个字段声明同名 env：声明顺序先到先得；布尔值字符串化', async () => {
    const rig = await makeRegistry();
    const id = await rig.install([
      { key: 'primary', type: 'string', title: 'Primary', env: 'SAME_VAR' },
      { key: 'secondary', type: 'string', title: 'Secondary', env: 'SAME_VAR' },
      { key: 'verbose', type: 'boolean', title: 'Verbose', env: 'APP_VERBOSE' },
    ]);
    await rig.registry.setConfig(id, { primary: 'p', secondary: 's', verbose: true });
    const env = await rig.registry.commandEnvFor([id]);
    expect(env.SAME_VAR).toBe('p');
    expect(env.APP_VERBOSE).toBe('true');
  });

  it('config_json 损坏：非敏感跳过、敏感（secrets 独立存储）照常注入', async () => {
    const rig = await makeRegistry();
    const id = await rig.install([
      { key: 'apiToken', type: 'string', title: 'Token', env: 'MINERU_TOKEN' },
      { key: 'secret', type: 'string', title: 'Secret', sensitive: true, env: 'X_SECRET' },
    ]);
    await rig.registry.setConfig(id, { apiToken: 'tok-1234567890', secret: 's3cret-1' });
    rig.corruptConfigJson(id);
    const env = await rig.registry.commandEnvFor([id]);
    expect(env.X_SECRET).toBe('s3cret-1');
    expect(env.MINERU_TOKEN).toBeUndefined();
  });

  it('secrets 依赖缺 getValue：敏感字段跳过、非敏感照常', async () => {
    const rig = await makeRegistry({ omitGetValue: true });
    const id = await rig.install([
      { key: 'apiToken', type: 'string', title: 'Token', env: 'MINERU_TOKEN' },
      { key: 'secret', type: 'string', title: 'Secret', sensitive: true, env: 'X_SECRET' },
    ]);
    await rig.registry.setConfig(id, { apiToken: 'tok-1234567890', secret: 's3cret-1' });
    const env = await rig.registry.commandEnvFor([id]);
    expect(env.MINERU_TOKEN).toBe('tok-1234567890');
    expect(env.X_SECRET).toBeUndefined();
  });
});
