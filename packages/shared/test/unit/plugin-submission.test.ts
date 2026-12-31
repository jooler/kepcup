import { describe, expect, it } from 'vitest';
import {
  countPluginSourceLines,
  isPluginTextSourceFile,
  PLUGIN_SOURCE_MAX_LINES,
} from '../../src/index.js';

describe('plugin submission line limit helpers', () => {
  it('limits single source files to 500 lines', () => {
    expect(PLUGIN_SOURCE_MAX_LINES).toBe(500);
  });

  it('identifies text source files by extension', () => {
    expect(isPluginTextSourceFile('index.js')).toBe(true);
    expect(isPluginTextSourceFile('src/server.py')).toBe(true);
    expect(isPluginTextSourceFile('skills/a/SKILL.md')).toBe(true);
    expect(isPluginTextSourceFile('plugin.json')).toBe(true);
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
