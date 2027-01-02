import { describe, expect, it } from 'vitest';
import type { McpbUserConfigField } from '@kepcup/shared';
import {
  buildUserConfig,
  canInstall,
  clearSensitive,
  formatBytes,
  initialForm,
  mergeForm,
  missingRequired,
} from './mcpb-install';

const field = (patch: Partial<McpbUserConfigField> & { key: string }): McpbUserConfigField => ({
  type: 'string',
  title: patch.key,
  description: '',
  required: false,
  sensitive: false,
  masked: false,
  multiple: false,
  ...patch,
});

describe('mcpb install form helpers', () => {
  const fields = [
    field({ key: 'api_key', title: 'API Key', required: true, sensitive: true }),
    field({ key: 'port', type: 'number', default: 8080 }),
    field({ key: 'verbose', type: 'boolean', default: true }),
    field({ key: 'roots', type: 'directory', multiple: true }),
  ];

  it('seeds the form from defaults', () => {
    expect(initialForm(fields)).toEqual({ api_key: '', port: '8080', verbose: true, roots: '' });
  });

  it('lists missing required fields by title', () => {
    expect(missingRequired(fields, initialForm(fields))).toEqual(['API Key']);
    expect(missingRequired(fields, { ...initialForm(fields), api_key: '  ' })).toEqual(['API Key']);
    expect(missingRequired(fields, { ...initialForm(fields), api_key: 'k' })).toEqual([]);
  });

  it('builds typed userConfig, dropping empty values', () => {
    const form = { api_key: 'sk', port: '9090', verbose: false, roots: '/a\n\n /b ' };
    expect(buildUserConfig(fields, form)).toEqual({
      api_key: 'sk',
      port: 9090,
      verbose: false,
      roots: ['/a', '/b'],
    });
    expect(buildUserConfig(fields, { ...form, port: '', roots: '' })).toEqual({
      api_key: 'sk',
      verbose: false,
    });
  });

  it('clears only sensitive fields after submit', () => {
    expect(clearSensitive(fields, { api_key: 'sk', port: '1', verbose: true, roots: '' })).toEqual({
      api_key: '',
      port: '1',
      verbose: true,
      roots: '',
    });
  });

  it('gates the install button', () => {
    expect(canInstall({ compatible: true, runtime: null, missing: [] })).toBe(true);
    expect(canInstall({ compatible: false, runtime: null, missing: [] })).toBe(false);
    expect(canInstall({ compatible: true, runtime: { available: false }, missing: [] })).toBe(
      false,
    );
    expect(canInstall({ compatible: true, runtime: { available: true }, missing: ['x'] })).toBe(
      false,
    );
  });

  it('formats sizes', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 MB');
    expect(formatBytes(41.1 * 1024 * 1024 * 1024)).toBe('41.1 GB');
    expect(formatBytes(2 * 1024 * 1024 * 1024 * 1024)).toBe('2.0 TB');
  });

  it('mergeForm keeps previously entered values for fields that still exist', () => {
    // 重新预检（如点「重新检测」运行时后）：已填值沿用，已消失的字段丢弃，新字段用默认值。
    const two = [
      field({ key: 'api_key', title: 'API Key', required: true, sensitive: true }),
      field({ key: 'port', type: 'number', default: 8080 }),
    ];
    expect(mergeForm(two, initialForm(two), { api_key: 'sk-1', port: '9090', gone: 'x' })).toEqual({
      api_key: 'sk-1',
      port: '9090',
    });
    const grown = [...two, field({ key: 'region', default: 'us' })];
    expect(mergeForm(grown, initialForm(grown), { port: '9090' })).toEqual({
      api_key: '',
      port: '9090',
      region: 'us',
    });
    // 旧值为空字符串 / false 也照旧沿用（不能用 truthy 判定）。
    expect(
      mergeForm(
        [field({ key: 'verbose', type: 'boolean', default: true }), field({ key: 'note' })],
        initialForm([
          field({ key: 'verbose', type: 'boolean', default: true }),
          field({ key: 'note' }),
        ]),
        { verbose: false, note: '' },
      ),
    ).toEqual({ verbose: false, note: '' });
  });
});
