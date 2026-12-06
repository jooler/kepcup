import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { selfTestFailureReason } from '../../src/sandbox/backend-srt.js';
import { isInsideAsarArchive, resolveHostSeccompBinary } from '../../src/sandbox/seccomp-path.js';

const ENTRY = path.join('/opt/KepCup/resources/app.asar/node_modules/@anthropic-ai/sandbox-runtime/dist/index.js');
const UNPACKED = path.join(
  '/opt/KepCup/resources/app.asar.unpacked/node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/x64/apply-seccomp',
);

describe('resolveHostSeccompBinary', () => {
  it('prefers the unpacked ELF when the package resolves inside app.asar', () => {
    const seen: string[] = [];
    const resolved = resolveHostSeccompBinary(ENTRY, 'x64', (file) => {
      seen.push(file);
      return file === UNPACKED || file.includes(`${path.sep}app.asar${path.sep}`);
    });
    expect(resolved).toBe(UNPACKED);
    expect(isInsideAsarArchive(resolved!)).toBe(false);
  });

  it('does not return the archive path when only the virtual member exists', () => {
    const resolved = resolveHostSeccompBinary(ENTRY, 'x64', (file) => file.includes(`${path.sep}app.asar${path.sep}`));
    expect(resolved).toBeNull();
  });

  it('uses the real package path in a dev checkout', () => {
    const entry = path.join('/src/node_modules/@anthropic-ai/sandbox-runtime/dist/index.js');
    const binary = path.join('/src/node_modules/@anthropic-ai/sandbox-runtime/vendor/seccomp/arm64/apply-seccomp');
    expect(resolveHostSeccompBinary(entry, 'arm64', (file) => file === binary)).toBe(binary);
  });

  it('returns null for an architecture without a helper', () => {
    expect(resolveHostSeccompBinary(ENTRY, 'ia32', () => true)).toBeNull();
  });
});

describe('isInsideAsarArchive', () => {
  it('matches an archive member and not the unpacked tree', () => {
    expect(isInsideAsarArchive(path.join('/opt/KepCup/resources/app.asar/node_modules/x'))).toBe(true);
    expect(isInsideAsarArchive(UNPACKED)).toBe(false);
  });
});

describe('selfTestFailureReason', () => {
  it('keeps the exit-code sentence and appends the last stderr line', () => {
    expect(selfTestFailureReason(126, 'noise\n/usr/bin/bash: apply-seccomp: Not a directory\n')).toBe(
      '沙箱自检命令失败（退出码 126）：/usr/bin/bash: apply-seccomp: Not a directory',
    );
  });

  it('stays a single sentence when stderr is empty', () => {
    expect(selfTestFailureReason(1, '  \n')).toBe('沙箱自检命令失败（退出码 1）');
  });
});
