import { describe, expect, it } from 'vitest';
import type { EnvRuntimeStatus } from '@kepcup/shared';
import { nodeRuntimeView } from './node-runtime-view';

/** 「设置 → 环境」Node.js 运行时行：runtimes + customNodePath → 一行展示状态。 */

const node = (patch: Partial<EnvRuntimeStatus> = {}): EnvRuntimeStatus => ({
  item: 'node',
  available: true,
  detail: '使用系统检测到的运行时',
  path: '/opt/homebrew/bin/node',
  version: 'v22.1.0',
  source: 'system',
  ...patch,
});

describe('nodeRuntimeView', () => {
  it('系统检测到的 node：可用、版本、路径、来源与 detail 原样带出', () => {
    expect(nodeRuntimeView([node()], '')).toEqual({
      found: true,
      available: true,
      version: 'v22.1.0',
      path: '/opt/homebrew/bin/node',
      source: 'system',
      customFallback: false,
      customPath: '',
      detail: '使用系统检测到的运行时',
    });
  });

  it('自定义路径生效（source = custom）不算回退', () => {
    const view = nodeRuntimeView(
      [node({ source: 'custom', path: '/Users/me/.nvm/versions/node/v20.11.0/bin/node' })],
      '  /Users/me/.nvm/versions/node/v20.11.0/bin/node  ',
    );
    expect(view.source).toBe('custom');
    expect(view.customPath).toBe('/Users/me/.nvm/versions/node/v20.11.0/bin/node');
    expect(view.customFallback).toBe(false);
  });

  it('填了自定义路径但解析落在别的来源：标为回退', () => {
    const view = nodeRuntimeView([node({ source: 'managed' })], '/bad/path/node');
    expect(view.available).toBe(true);
    expect(view.source).toBe('managed');
    expect(view.customFallback).toBe(true);
    expect(view.customPath).toBe('/bad/path/node');
  });

  it('自定义路径不可用且未检测到任何运行时：不可用 + 回退，detail 保留 core 原文', () => {
    const view = nodeRuntimeView(
      [
        node({
          available: false,
          path: '',
          version: null,
          source: null,
          detail: '自定义路径不可用，已回退；未检测到运行时',
        }),
      ],
      '/bad/path/node',
    );
    expect(view.found).toBe(true);
    expect(view.available).toBe(false);
    expect(view.version).toBeNull();
    expect(view.path).toBe('');
    expect(view.source).toBeNull();
    expect(view.customFallback).toBe(true);
    expect(view.detail).toBe('自定义路径不可用，已回退；未检测到运行时');
  });

  it('仅空白字符的自定义路径按未配置处理（不回退）', () => {
    const view = nodeRuntimeView([node()], '   ');
    expect(view.customPath).toBe('');
    expect(view.customFallback).toBe(false);
  });

  it('旧 core 没有 runtimes 字段 / 未加载：有自定义路径也不误报回退', () => {
    expect(nodeRuntimeView([], '/bad/path/node')).toEqual({
      found: false,
      available: false,
      version: null,
      path: '',
      source: null,
      customFallback: false,
      customPath: '/bad/path/node',
      detail: '',
    });
    expect(nodeRuntimeView(undefined, undefined).found).toBe(false);
    expect(nodeRuntimeView(null, null).available).toBe(false);
  });

  it('只有 python / uv 的行时 node 视为缺失', () => {
    const view = nodeRuntimeView(
      [node({ item: 'python', path: '/usr/bin/python3', source: 'system' })],
      '',
    );
    expect(view.found).toBe(false);
    expect(view.available).toBe(false);
  });
});
