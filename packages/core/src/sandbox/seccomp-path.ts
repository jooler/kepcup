import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { unpackedAsarPath } from '../infra/asar-path.js';

/**
 * Path sits inside an `app.asar` archive (a file, not a directory).
 * `app.asar.unpacked` does not match: the next character is `.`, not a separator.
 * Electron's patched `fs.existsSync` reports archive members as present, but
 * the kernel cannot exec them (`ENOTDIR` → shell exit 126).
 */
export function isInsideAsarArchive(file: string): boolean {
  return /(?:^|[\\/])app\.asar(?:[\\/]|$)/.test(file);
}

/**
 * Host path of srt's `apply-seccomp` helper.
 *
 * `resolvedEntry` is what `require.resolve('@anthropic-ai/sandbox-runtime')`
 * returns (the package's `dist/index.js`). The helper lives at
 * `<package>/vendor/seccomp/<arch>/apply-seccomp`. When that path is inside
 * `app.asar`, prefer the electron-builder unpack location — the archive path
 * exists only as a virtual file and cannot be executed.
 */
export function resolveHostSeccompBinary(
  resolvedEntry: string,
  arch: string,
  exists: (file: string) => boolean,
): string | null {
  if (arch !== 'x64' && arch !== 'arm64') return null;
  // join+normalize, not resolve: resolve() would prepend the current drive
  // on Windows when the fixture (or a path) is drive-relative (`\opt\...`).
  const packageRoot = path.normalize(path.join(path.dirname(resolvedEntry), '..'));
  const candidate = path.join(packageRoot, 'vendor', 'seccomp', arch, 'apply-seccomp');
  const unpacked = unpackedAsarPath(candidate);
  if (exists(unpacked) && !isInsideAsarArchive(unpacked)) return unpacked;
  if (exists(candidate) && !isInsideAsarArchive(candidate)) return candidate;
  return null;
}

/** Production lookup. Null when the package or this arch's helper is absent. */
export function resolveBundledSeccompApplyPath(
  exists: (file: string) => boolean = existsSync,
): string | null {
  try {
    const entry = createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime');
    return resolveHostSeccompBinary(entry, process.arch, exists);
  } catch {
    return null;
  }
}
