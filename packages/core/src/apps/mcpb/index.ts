import type { EnvManager } from '../../env/manager.js';
import {
  isExecutableFile,
  systemRuntimeResolution,
  type ResolvedRuntime,
} from '../../env/runtimes.js';
import path from 'node:path';
import type { McpbRuntimeKind, McpbRuntimeResolution } from './install.js';

export * from './manifest.js';
export * from './install.js';
export { ZipArchive, safeEntryPath } from './zip.js';
export { systemRuntimeResolution } from '../../env/runtimes.js';

const EXE_NAMES: Record<McpbRuntimeKind, readonly string[]> = {
  node: ['node'],
  python: ['python3', 'python'],
  uv: ['uv'],
};

type ManagedRuntimeEnv = Pick<EnvManager, 'installedFor' | 'activeRowFor' | 'binDirsForRow'>;
type RuntimeResolverEnv = Pick<EnvManager, 'resolveRuntime'> | ManagedRuntimeEnv;

/**
 * Runtime lookup backed by the environment manager (D13): custom path > managed
 * `installed` toolchain row > system detection (PATH + version-manager dirs + login
 * shell fallback, see `env/runtimes.ts`). Minimal test doubles that only provide the
 * legacy `installedFor` / `activeRowFor` / `binDirsForRow` methods keep the managed →
 * system fallback without the new probing chain.
 */
export function envManagerRuntimeResolver(
  env: RuntimeResolverEnv,
  platform: string = process.platform,
): (kind: McpbRuntimeKind) => Promise<McpbRuntimeResolution | null> {
  if ('resolveRuntime' in env && typeof env.resolveRuntime === 'function') {
    return async (kind) => {
      const resolved: ResolvedRuntime | null = await env.resolveRuntime(kind);
      return resolved === null ? null : { command: resolved.command, version: resolved.version };
    };
  }
  const legacy = env as ManagedRuntimeEnv;
  const exe = (name: string) => (platform === 'win32' ? `${name}.exe` : name);
  return async (kind) => {
    const installed = await legacy.installedFor(kind);
    const row = await legacy.activeRowFor(kind);
    if (installed !== null && row !== null) {
      const binDir = legacy.binDirsForRow(row)[0];
      if (binDir !== undefined) {
        for (const name of EXE_NAMES[kind]) {
          const candidate = path.join(binDir, exe(name));
          if (isExecutableFile(candidate))
            return { command: candidate, version: installed.version };
        }
      }
    }
    return systemRuntimeResolution(kind, { platform });
  };
}
