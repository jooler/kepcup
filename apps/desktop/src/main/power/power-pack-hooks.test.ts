import { createRequire } from 'node:module';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const hooks = require('../../../scripts/pack-hooks.cjs') as {
  assertPowerHelper(resourcesPath: string): string;
};

/** 打包产物校验：电源 helper 必须是可执行 Mach-O（docs/design/70-macos-power-helper.md）。 */
// 电源 helper 只在 macOS 打包产物中存在，断言依赖 POSIX 可执行权限位。
describe.skipIf(process.platform === 'win32')('pack-hooks power helper assertion', () => {
  function writeHelper(resourcesPath: string, bytes: number[], mode = 0o755): string {
    const dir = join(resourcesPath, 'power-helper');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'kepcup-power-helper');
    writeFileSync(file, Buffer.from(bytes));
    chmodSync(file, mode);
    return file;
  }

  it('accepts a 64-bit Mach-O executable in Resources/power-helper', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kepcup-pack-power-'));
    try {
      const file = writeHelper(dir, [0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
      expect(hooks.assertPowerHelper(dir)).toBe(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('rejects missing, non-executable and non-Mach-O helpers', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kepcup-pack-power-'));
    try {
      expect(() => hooks.assertPowerHelper(dir)).toThrow(/缺少电源 helper/);
      writeHelper(dir, [0xcf, 0xfa, 0xed, 0xfe], 0o644);
      expect(() => hooks.assertPowerHelper(dir)).toThrow(/可执行权限/);
      rmSync(join(dir, 'power-helper'), { recursive: true, force: true });
      writeHelper(dir, [0x7f, 0x45, 0x4c, 0x46]);
      expect(() => hooks.assertPowerHelper(dir)).toThrow(/Mach-O/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
