import { describe, expect, it } from 'vitest';
import {
  countPluginSourceLines,
  isPluginTextSourceFile,
  PLUGIN_SOURCE_MAX_LINES,
} from '../../src/index.js';

describe('plugin submission line limit helpers', () => {
  it('limits single source files to 5000 lines', () => {
    expect(PLUGIN_SOURCE_MAX_LINES).toBe(5000);
  });

  it('identifies text source files by extension (same whitelist as Connect server)', () => {
    expect(isPluginTextSourceFile('index.js')).toBe(true);
    expect(isPluginTextSourceFile('src/server.py')).toBe(true);
    expect(isPluginTextSourceFile('src/app.tsx')).toBe(true);
    expect(isPluginTextSourceFile('src/module.mts')).toBe(true);
    expect(isPluginTextSourceFile('src/module.cts')).toBe(true);
    expect(isPluginTextSourceFile('src/init.lua')).toBe(true);
    // 文档 / 配置 / 图片不计入行数限制（与服务端 sourceCodeExts 一致）。
    expect(isPluginTextSourceFile('skills/a/SKILL.md')).toBe(false);
    expect(isPluginTextSourceFile('plugin.json')).toBe(false);
    expect(isPluginTextSourceFile('config.yaml')).toBe(false);
    expect(isPluginTextSourceFile('README.txt')).toBe(false);
    expect(isPluginTextSourceFile('assets/logo.svg')).toBe(false);
    expect(isPluginTextSourceFile('assets/logo.png')).toBe(false);
    expect(isPluginTextSourceFile('Makefile')).toBe(false);
  });

  it('counts lines regardless of line ending and ignores a trailing newline', () => {
    expect(countPluginSourceLines('')).toBe(0);
    expect(countPluginSourceLines('a')).toBe(1);
    expect(countPluginSourceLines('a\n')).toBe(1);
    expect(countPluginSourceLines('a\nb\n')).toBe(2);
    expect(countPluginSourceLines('a\r\nb')).toBe(2);
    expect(countPluginSourceLines(`${'x\n'.repeat(501)}`)).toBe(501);
  });
});
