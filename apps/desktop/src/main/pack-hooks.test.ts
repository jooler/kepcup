import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

/** Windows can keep @electron/asar mappings open; retry, then ignore leftover dirs. */
function rmTemp(target: string): void {
  try {
    rmSync(target, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  } catch (error) {
    if (process.platform === 'win32') return;
    throw error;
  }
}

const require = createRequire(import.meta.url);
const hooks = require('../../scripts/pack-hooks.cjs') as {
  FORBIDDEN_MARKERS: string[];
  findForbiddenMarker(text: string): string | null;
  assertAsarContents(entries: string[]): void;
  asarEntryMatches(entry: string, segments: string[], sep?: string): boolean;
  requireElectronBuilderAsar(): {
    listPackage(archivePath: string): string[];
    createPackage(src: string, dest: string): Promise<void>;
  };
  CODEMODE_RUNTIME_FILES: string[];
  FORBIDDEN_WORKSPACE_PACKAGES: string[];
  REQUIRED_RUNTIME_PACKAGES: string[];
  FORBIDDEN_PACKAGES: string[];
  assertQueryDriverUnpacked(resourcesPath: string, platform: string, arch: string): string;
  smokeQueryDriver(execPath: string, driverEntry: string): unknown;
  assertComputerSidecarUnpacked(resourcesPath: string): string;
  smokeComputerSidecarImport(execPath: string, entryPath: string): boolean;
  COMPUTER_SIDECAR_OUTFILE: string;
  findSidecarUnresolvedImports(code: string): { specifier: string; reason: string }[];
  assertSelfContainedSidecarCode(code: string, label?: string): string;
  platformDirName(context: {
    electronPlatformName?: string;
    packager?: { platform?: string | { name?: string } };
  }): string;
  ensureWslRootfsSource(
    wslDir: string,
    targetArch: string,
    projectDir: string,
  ): { kept: string | null; warnMissing: boolean };
  assertShareExtension(
    appBundlePath: string,
    groupId: string | null,
  ): {
    appexPath: string;
    bundleId: string;
    extensionPoint: string;
    signed: boolean;
    appGroup: string | null;
  };
  assertCuaDriverBundle(
    resourcesPath: string,
    targetPlatform: 'darwin' | 'win' | 'linux',
    targetArch: string,
    options?: { lockPath?: string; verifySignature?: boolean },
  ): { version: string; executable: string };
  assertNoShareExtension(outDir: string): void;
  readPlist(plistPath: string): unknown;
  firstAppGroupFromEntitlements(text: string): string | null;
  shareGroupIdFromProject(projectDir: string): string | null;
};

describe('afterPack forbidden markers', () => {
  test('the page-level core RPC e2e seam is forbidden in packaged bundles', () => {
    expect(hooks.FORBIDDEN_MARKERS).toContain('__kepcupRpc');
    // A renderer bundle that still contains the seam is caught; a clean one is not.
    const leaked = 'a.b(function(){window.__kepcupRpc=(e,t)=>core.call(e,t)})';
    expect(hooks.findForbiddenMarker(leaked)).toBe('__kepcupRpc');
    expect(hooks.findForbiddenMarker('console.log("clean bundle")')).toBeNull();
  });

  test('the existing seams stay forbidden', () => {
    for (const marker of [
      'KEPCUP_MOCK_LLM_URL',
      'KEPCUP_ONBOARDING',
      'KEPCUP_UPDATE_CHANNEL',
      'KEPCUP_WSL_PROMPT',
      'KEPCUP_FILE_KEYSTORE_PATH',
      'KEPCUP_TEST_PLUGIN_MARKET',
    ]) {
      expect(hooks.findForbiddenMarker(`x ${marker} y`), marker).toBe(marker);
    }
  });
});

// D145 M2 产物校验（2026-11 发版实测修正）：asar 头是嵌套 JSON，路径按目录树
// 分节点存储，整档字节流里搜不到拼接出来的完整路径——按子串硬校验把必在文件
// 误报成缺失（electron-builder 退出 1，阻断发版），文件内容里的引用字符串反而
// 会假命中，工作区包的禁包校验永远落空。改按 @electron/asar 的头部清单判定；
// 本组用例用真实 asar（createPackage 产物）锁住三种形态。
describe('afterPack asar header-list checks', () => {
  const asar = hooks.requireElectronBuilderAsar();

  interface Fixture {
    asarPath: string;
    dir: string;
  }

  /**
   * 造真实 asar：`files` 是归档内相对路径 → 内容；额外 `contentDecoy` 把
   * 运行时路径字符串塞进某个文件的内容（模拟 pi 产物里的引用字符串——旧
   * 字节流子串校验会被它假命中）。
   *
   * 默认先铺一条 `node_modules/ssh2/package.json`（D152 必需运行期包，所有
   * 正常产物都在）；测「缺 ssh2」时传 `withSsh2: false`，`files` 仍可覆盖同名条目。
   */
  async function packedAsar(
    files: Record<string, string>,
    contentDecoy = false,
    options: { withSsh2?: boolean } = {},
  ): Promise<Fixture> {
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-asar-'));
    // Pack a src subdir and write the archive beside it — creating app.asar
    // inside the packed tree can hang or lock files on Windows.
    const src = path.join(dir, 'src');
    mkdirSync(src);
    const allFiles = {
      ...(options.withSsh2 === false
        ? {}
        : { 'node_modules/ssh2/package.json': '{"name":"ssh2","version":"1.17.0"}\n' }),
      ...files,
    };
    for (const [rel, content] of Object.entries(allFiles)) {
      const target = path.join(src, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, content);
    }
    if (contentDecoy) {
      const decoy = path.join(src, 'app', 'pi.js');
      mkdirSync(path.dirname(decoy), { recursive: true });
      writeFileSync(
        decoy,
        `const entry = "pi-coding-agent/dist/codemode-worker.js";\n` +
          `const wasm = "quickjs-wasi/quickjs.wasm";\n`,
      );
    }
    const asarPath = path.join(dir, 'app.asar');
    await asar.createPackage(src, asarPath);
    return { asarPath, dir };
  }

  test('worker entry + quickjs.wasm 随包（真实 asar 头部清单）→ 校验通过', async () => {
    const fixture = await packedAsar({
      'node_modules/@earendil-works/pi-coding-agent/dist/codemode-worker.js': 'worker-entry\n',
      'node_modules/quickjs-wasi/quickjs.wasm': 'wasm-bytes\n',
    });
    try {
      const entries = asar.listPackage(fixture.asarPath);
      expect(() => hooks.assertAsarContents(entries)).not.toThrow();
      // 条目只含真实路径：内容里不含路径字符串也能命中（旧校验在这里误报缺失）。
      expect(
        hooks.asarEntryMatches(
          entries.find((entry) => entry.endsWith('codemode-worker.js'))!,
          hooks.CODEMODE_RUNTIME_FILES[0]!.split('/'),
        ),
      ).toBe(true);
    } finally {
      rmTemp(fixture.dir);
    }
  }, 30_000);

  test('缺 worker 入口 → 构建失败；路径只出现在文件内容里 → 同样失败（旧校验的假命中）', async () => {
    // 只有一个内容里引用了两条运行时路径的文件：没有真实运行时文件。
    const decoyOnly = await packedAsar({}, true);
    try {
      const entries = asar.listPackage(decoyOnly.asarPath);
      // 旧字节流校验在这里会通过（内容命中）——头部清单校验必须拒绝。
      expect(() => hooks.assertAsarContents(entries)).toThrow(/缺少 codemode 运行时文件/);
    } finally {
      rmTemp(decoyOnly.dir);
    }
    // 真文件齐全但缺 quickjs.wasm：第二条缺失也要报出来。
    const partial = await packedAsar({
      'node_modules/@earendil-works/pi-coding-agent/dist/codemode-worker.js': 'worker-entry\n',
    });
    try {
      expect(() => hooks.assertAsarContents(asar.listPackage(partial.asarPath))).toThrow(
        /缺少 codemode 运行时文件 "quickjs-wasi\/quickjs\.wasm"/,
      );
    } finally {
      rmTemp(partial.dir);
    }
  }, 30_000);

  test('工作区包 @kepcup/core / @kepcup/testkit 进包 → 构建失败（旧校验永远落空）', async () => {
    const fixture = await packedAsar({
      'node_modules/@earendil-works/pi-coding-agent/dist/codemode-worker.js': 'worker-entry\n',
      'node_modules/quickjs-wasi/quickjs.wasm': 'wasm-bytes\n',
      'node_modules/@kepcup/core/dist/index.js': 'workspace core\n',
      'node_modules/@kepcup/testkit/index.js': 'workspace testkit\n',
    });
    try {
      const entries = asar.listPackage(fixture.asarPath);
      expect(() => hooks.assertAsarContents(entries)).toThrow(
        /禁止打包的工作区包 "node_modules\/@kepcup\/core"/,
      );
      // 单独只有 testkit 也要报。
      const testkitOnly = entries.filter(
        (entry) => !hooks.asarEntryMatches(entry, ['node_modules', '@kepcup', 'core']),
      );
      expect(() => hooks.assertAsarContents(testkitOnly)).toThrow(/@kepcup\/testkit/);
    } finally {
      rmTemp(fixture.dir);
    }
  }, 30_000);

  // D152 Phase 2C：SSH 运维走 ssh2 的纯 JS 实现——ssh2 必须随包（core 以
  // external 依赖从 asar 的 node_modules 解析），optional native binding
  // cpu-features 不得进包（已从依赖图排除，进包会让 npmRebuild 因缺
  // buildcheck.gypi 重建失败，阻断所有平台 dist）。
  test('ssh2 必须随包、cpu-features 不得随包（存在/缺失两个方向）', async () => {
    const baseline = {
      'node_modules/@earendil-works/pi-coding-agent/dist/codemode-worker.js': 'worker-entry\n',
      'node_modules/quickjs-wasi/quickjs.wasm': 'wasm-bytes\n',
    };
    // 正常包：ssh2 在、cpu-features 不在 → 通过。
    const ok = await packedAsar(baseline);
    try {
      const entries = asar.listPackage(ok.asarPath);
      expect(
        entries.some((entry) => hooks.asarEntryMatches(entry, ['node_modules', 'ssh2', 'package.json'])),
      ).toBe(true);
      expect(() => hooks.assertAsarContents(entries)).not.toThrow();
    } finally {
      rmTemp(ok.dir);
    }
    // 缺 ssh2/package.json：运行时解析不到，硬失败。
    const missing = await packedAsar(baseline, false, { withSsh2: false });
    try {
      expect(() => hooks.assertAsarContents(asar.listPackage(missing.asarPath))).toThrow(
        /缺少必需的运行期包 "node_modules\/ssh2"/,
      );
    } finally {
      rmTemp(missing.dir);
    }
    // cpu-features 进包：纯 JS 承诺被打破（依赖排除失效），硬失败。
    const withCpuFeatures = await packedAsar({
      ...baseline,
      'node_modules/cpu-features/package.json': '{"name":"cpu-features"}\n',
      'node_modules/cpu-features/buildcheck.gypi': '<project/>\n',
    });
    try {
      expect(() => hooks.assertAsarContents(asar.listPackage(withCpuFeatures.asarPath))).toThrow(
        /禁止打包的包 "node_modules\/cpu-features"/,
      );
    } finally {
      rmTemp(withCpuFeatures.dir);
    }
  }, 30_000);

  test('ssh2 / cpu-features 的校验清单与依赖图约定一致', () => {
    expect(hooks.REQUIRED_RUNTIME_PACKAGES).toContain('ssh2');
    expect(hooks.FORBIDDEN_PACKAGES).toContain('cpu-features');
    // 两者不重叠：同一个包不可能既必需又禁止。
    expect(hooks.REQUIRED_RUNTIME_PACKAGES).not.toContain('cpu-features');
  });
});

// D81 §6.1：组件查询子进程（ELECTRON_RUN_AS_NODE）加载的 SQLite 驱动必须整包解出 asar，
// 且能以与查询子进程相同的方式加载并查询加密库。
describe('afterPack query driver checks', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  const driverEntry = createRequire(path.join(repoRoot, 'packages/core/package.json')).resolve(
    'better-sqlite3-multiple-ciphers',
  );
  const driverPackage = path.dirname(path.dirname(driverEntry));

  function fakeResources(): string {
    const resources = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-test-'));
    cpSync(
      driverPackage,
      path.join(resources, 'app.asar.unpacked', 'node_modules', 'better-sqlite3-multiple-ciphers'),
      // 只要运行时文件（lib + prebuilds）：源码与 node-gyp 产物不拷，原生库只认 prebuilds。
      {
        recursive: true,
        dereference: true,
        filter: (src) => !/^[\\/](deps|src|build)([\\/]|$)/.test(src.slice(driverPackage.length)),
      },
    );
    return resources;
  }

  test('unpacked driver is found and a real encrypted query runs through it', () => {
    const resources = fakeResources();
    try {
      const entry = hooks.assertQueryDriverUnpacked(resources, process.platform, process.arch);
      expect(entry).toContain(path.join('app.asar.unpacked', 'node_modules', 'better-sqlite3-multiple-ciphers'));
      // 本机 Node 代替产物里的 Electron（同一 -e 脚本，ELECTRON_RUN_AS_NODE 对 Node 无影响）。
      expect(hooks.smokeQueryDriver(process.execPath, entry)).toEqual({ v: 'ok' });
    } finally {
      rmTemp(resources);
    }
  });

  test('a missing unpacked driver or native library fails the build with a diagnosable error', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-test-'));
    try {
      expect(() => hooks.assertQueryDriverUnpacked(empty, 'linux', 'x64')).toThrow(/未解出 asar/);
    } finally {
      rmTemp(empty);
    }
    const resources = fakeResources();
    try {
      expect(() => hooks.assertQueryDriverUnpacked(resources, 'freebsd', 'x64')).toThrow(/freebsd-x64 原生库/);
      expect(() => hooks.smokeQueryDriver(process.execPath, path.join(resources, 'nope.js'))).toThrow(
        /组件查询驱动冒烟失败/,
      );
    } finally {
      rmTemp(resources);
    }
  });
});

describe('afterPack computer sidecar checks', () => {
  test('unpacked 自包含单文件存在且无相对 chunk / 裸包 import → 通过', () => {
    const resources = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-sidecar-'));
    try {
      const entry = path.join(
        resources,
        'app.asar.unpacked',
        ...hooks.COMPUTER_SIDECAR_OUTFILE.split('/'),
      );
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(
        entry,
        'import { tmpdir } from "node:os";\nexport const value = tmpdir();\n',
        'utf8',
      );
      expect(hooks.assertComputerSidecarUnpacked(resources)).toBe(entry);
    } finally {
      rmTemp(resources);
    }
  });

  test('少了 unpacked 的 sidecar 入口 → 构建失败且提示 asarUnpack', () => {
    const resources = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-sidecar-'));
    try {
      expect(() => hooks.assertComputerSidecarUnpacked(resources)).toThrow(/未解出 asar/);
    } finally {
      rmTemp(resources);
    }
  });

  test('旧的坏产物形态（相对 chunk + 裸包 @kepcup/shared）→ 构建失败', () => {
    const resources = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-sidecar-'));
    try {
      const entry = path.join(
        resources,
        'app.asar.unpacked',
        ...hooks.COMPUTER_SIDECAR_OUTFILE.split('/'),
      );
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(
        entry,
        [
          'import { AppError } from "@kepcup/shared";',
          'import { R } from "./chunks/computer-clipboard-paste-validation-x.js";',
          'export const used = [AppError, R];',
        ].join('\n'),
        'utf8',
      );
      expect(() => hooks.assertComputerSidecarUnpacked(resources)).toThrow(
        /不是自包含单文件 bundle.*@kepcup\/shared.*computer-clipboard-paste-validation-x\.js/,
      );
    } finally {
      rmTemp(resources);
    }
  });

  test('真实 import() 冒烟：自包含入口可加载，缺 chunk 的相对引用失败', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-sidecar-smoke-'));
    try {
      const good = path.join(dir, 'good.js');
      writeFileSync(
        good,
        'import { join } from "node:path";\nexport const ok = join("a");\n',
        'utf8',
      );
      expect(hooks.smokeComputerSidecarImport(process.execPath, good)).toBe(true);

      const bad = path.join(dir, 'bad.js');
      writeFileSync(bad, 'import "./chunks/missing.js";\nexport const x = 1;\n', 'utf8');
      expect(() => hooks.smokeComputerSidecarImport(process.execPath, bad)).toThrow(
        /computer sidecar 加载冒烟失败.*ERR_MODULE_NOT_FOUND/s,
      );
    } finally {
      rmTemp(dir);
    }
  });
});

describe('platformDirName', () => {
  test('maps electronPlatformName and packager.platform.name without defaulting to darwin', () => {
    expect(hooks.platformDirName({ electronPlatformName: 'win32' })).toBe('win');
    expect(hooks.platformDirName({ electronPlatformName: 'darwin' })).toBe('darwin');
    expect(hooks.platformDirName({ electronPlatformName: 'linux' })).toBe('linux');
    expect(hooks.platformDirName({ electronPlatformName: 'mas' })).toBe('darwin');
    // electron-builder Platform.WINDOWS.name is "windows", not "win"
    expect(hooks.platformDirName({ packager: { platform: { name: 'windows' } } })).toBe('win');
    expect(hooks.platformDirName({ packager: { platform: { name: 'mac' } } })).toBe('darwin');
    expect(hooks.platformDirName({ packager: { platform: 'win32' } })).toBe('win');
    expect(() => hooks.platformDirName({})).toThrow(/unknown platform/);
  });
});

// P13：win pass 的 WSL rootfs 备货——${arch} 子目录存在即用、空目录写 .keep
// 兜底（否则 extraResources 不拷、package 里连 Resources/wsl 都没有）、
// 缺产物按架构告警（legacy 单文件只救 x64 pass）。
describe('ensureWslRootfsSource', () => {
  function projectWithWsl(files: string[] = []): string {
    const project = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-wsl-'));
    for (const rel of files) {
      const target = path.join(project, rel);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, '#fixture');
    }
    return project;
  }

  test('arch-specific tar exists: kept, no dir mutation beyond no-op', () => {
    const project = projectWithWsl(['resources/wsl/x64/rootfs.tar']);
    const result = hooks.ensureWslRootfsSource(path.join(project, 'resources', 'wsl'), 'x64', project);
    expect(result).toEqual({ kept: path.join('resources', 'wsl', 'x64', 'rootfs.tar'), warnMissing: false });
    // 不会在 x64 子目录里偷偷塞 .keep（产物目录必须保持 CI 语义）。
    expect(readdirSync(path.join(project, 'resources', 'wsl', 'x64'))).toEqual(['rootfs.tar']);
  });

  test('missing arch layout: .keep is written so extraResources still copies the dir', () => {
    const project = projectWithWsl();
    const result = hooks.ensureWslRootfsSource(path.join(project, 'resources', 'wsl'), 'x64', project);
    expect(result.kept).toBeNull();
    expect(result.warnMissing).toBe(true);
    expect(readdirSync(path.join(project, 'resources', 'wsl', 'x64'))).toContain('.keep');
  });

  test('legacy single file rescues an x64 pass', () => {
    const project = projectWithWsl(['resources/wsl/rootfs.tar']);
    const result = hooks.ensureWslRootfsSource(path.join(project, 'resources', 'wsl'), 'x64', project);
    expect(result).toEqual({ kept: path.join('resources', 'wsl', 'rootfs.tar'), warnMissing: false });
  });

  test('legacy single file does NOT rescue an arm64 pass', () => {
    const project = projectWithWsl(['resources/wsl/rootfs.tar']);
    const result = hooks.ensureWslRootfsSource(path.join(project, 'resources', 'wsl'), 'arm64', project);
    expect(result).toEqual({ kept: null, warnMissing: true });
  });
});

// D94 §10.2：Share Extension 的落位校验（macOS 产物里 .appex 必须在
// Contents/PlugIns/ 下且扩展点正确；非 macOS 产物里不得出现 .appex）。
describe('share extension packaging checks', () => {
  function fakeAppex(
    overrides: { point?: string; bundleId?: string; groupId?: string | null } = {},
  ): string {
    const bundle = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-appex-'));
    const appex = path.join(bundle, 'KepCup.app', 'Contents', 'PlugIns', 'KepCupShare.appex');
    mkdirSync(path.join(appex, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(
      path.join(appex, 'Contents', 'Info.plist'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '<key>CFBundleIdentifier</key>',
        `<string>${overrides.bundleId ?? 'app.kepcup.desktop.ShareExtension'}</string>`,
        '<key>NSExtension</key>',
        '<dict>',
        '<key>NSExtensionPointIdentifier</key>',
        `<string>${overrides.point ?? 'com.apple.share-services'}</string>`,
        '</dict>',
        '</dict>',
        '</plist>',
        '',
      ].join('\n'),
    );
    // codesign 要求包里有可执行文件。
    writeFileSync(path.join(appex, 'Contents', 'MacOS', 'KepCupShare'), '#!/bin/sh\n');
    // 打包产物里主进程读的组 id 快照（extraResources 拷进 Resources 的那份）。
    // groupId 传 null 时不写——模拟「包内缺 group.json」的坏产物。
    const packagedGroupId = overrides.groupId === undefined ? '8CL9PRK85J.app.kepcup.desktop' : overrides.groupId;
    if (packagedGroupId !== null) {
      const resources = path.join(bundle, 'KepCup.app', 'Contents', 'Resources', 'share-extension');
      mkdirSync(resources, { recursive: true });
      writeFileSync(
        path.join(resources, 'group.json'),
        JSON.stringify({ groupId: packagedGroupId, teamId: '8CL9PRK85J' }),
      );
    }
    return path.join(bundle, 'KepCup.app');
  }

  /**
   * ad-hoc 签名并带上给定 entitlements（macOS 的 codesign 可用时）。
   *
   * 可执行文件换真的 Mach-O：对 shell 脚本签名时 codesign 会静默丢掉
   * entitlements（签名成功、entitlements 为空）。
   */
  function signAppex(
    appBundle: string,
    entitlementsXml: string | null,
  ): { ok: boolean; reason?: string } {
    const appex = path.join(appBundle, 'Contents', 'PlugIns', 'KepCupShare.appex');
    cpSync('/usr/bin/true', path.join(appex, 'Contents', 'MacOS', 'KepCupShare'));
    const args = ['--force', '--sign', '-'];
    if (entitlementsXml !== null) {
      const entFile = path.join(path.dirname(appex), 'test-entitlements.plist');
      writeFileSync(entFile, entitlementsXml);
      args.push('--entitlements', entFile);
    }
    args.push(appex);
    const result = spawnSync('/usr/bin/codesign', args, { encoding: 'utf8' });
    return result.status === 0 ? { ok: true } : { ok: false, reason: result.stderr };
  }

  const hasCodesign = existsSync('/usr/bin/codesign') && existsSync('/usr/bin/true');

  /** codesign -d --entitlements 的真实输出格式（新旧 macOS 版本都可能出现）。 */
  const ENTITLEMENTS_XML = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '<key>com.apple.security.app-sandbox</key><true/>',
    '<key>com.apple.security.application-groups</key>',
    '<array>',
    '<string>TEAM123456.app.kepcup.desktop</string>',
    '<string>group.something.else</string>',
    '</array>',
    '</dict>',
    '</plist>',
    '',
  ].join('\n');

  test('entitlements 解析：取第一个 application-group，容忍 Executable= 前缀与格式差异', () => {
    // 旧版 codesign：带 DOCTYPE 的完整 plist，前面混着 Executable= 行（stderr）。
    expect(hooks.firstAppGroupFromEntitlements(`Executable=${ENTITLEMENTS_XML}`)).toBe(
      'TEAM123456.app.kepcup.desktop',
    );
    // 新版 codesign：裸 XML（无 DOCTYPE）。
    const bare = ENTITLEMENTS_XML.replace(/<!DOCTYPE[^>]*>\n/, '');
    expect(hooks.firstAppGroupFromEntitlements(bare)).toBe('TEAM123456.app.kepcup.desktop');
    // 没有 App Group 键 / 空输入：null。
    expect(hooks.firstAppGroupFromEntitlements('<plist><dict></dict></plist>')).toBeNull();
    expect(hooks.firstAppGroupFromEntitlements('')).toBeNull();
  });

  test('shareGroupIdFromProject：读 group.json，缺失 / 损坏为 null', () => {
    const project = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-group-'));
    try {
      expect(hooks.shareGroupIdFromProject(project)).toBeNull();
      mkdirSync(path.join(project, 'resources', 'share-extension'), { recursive: true });
      writeFileSync(
        path.join(project, 'resources', 'share-extension', 'group.json'),
        JSON.stringify({ groupId: 'TEAM123456.app.kepcup.desktop', teamId: 'TEAM123456' }),
      );
      expect(hooks.shareGroupIdFromProject(project)).toBe('TEAM123456.app.kepcup.desktop');
      writeFileSync(path.join(project, 'resources', 'share-extension', 'group.json'), 'not json');
      expect(hooks.shareGroupIdFromProject(project)).toBeNull();
    } finally {
      rmTemp(project);
    }
  });

  test('a well-formed appex passes and reports its bundle id', () => {
    const appBundle = fakeAppex();
    try {
      const summary = hooks.assertShareExtension(appBundle, '8CL9PRK85J.app.kepcup.desktop');
      expect(summary.bundleId).toBe('app.kepcup.desktop.ShareExtension');
      expect(summary.extensionPoint).toBe('com.apple.share-services');
      expect(summary.appexPath).toContain(path.join('PlugIns', 'KepCupShare.appex'));
    } finally {
      rmTemp(path.dirname(appBundle));
    }
  });

  test.skipIf(!hasCodesign)('a signed appex with matching App Group passes the consistency check', () => {
    const appBundle = fakeAppex({ groupId: 'TEAM123456.app.kepcup.desktop' });
    try {
      const signed = signAppex(appBundle, ENTITLEMENTS_XML);
      expect(signed.ok, signed.reason).toBe(true);
      const summary = hooks.assertShareExtension(appBundle, 'TEAM123456.app.kepcup.desktop');
      expect(summary.signed).toBe(true);
      expect(summary.appGroup).toBe('TEAM123456.app.kepcup.desktop');
    } finally {
      rmTemp(path.dirname(appBundle));
    }
  });

  test.skipIf(!hasCodesign)(
    'a signed appex whose App Group differs from group.json fails the build',
    () => {
      const appBundle = fakeAppex({ groupId: 'OTHERTEAM.app.kepcup.desktop' });
      try {
        const signed = signAppex(appBundle, ENTITLEMENTS_XML);
        expect(signed.ok, signed.reason).toBe(true);
        expect(() =>
          hooks.assertShareExtension(appBundle, 'OTHERTEAM.app.kepcup.desktop'),
        ).toThrow(/App Group 不一致/);
      } finally {
        rmTemp(path.dirname(appBundle));
      }
    },
  );

  test.skipIf(!hasCodesign)(
    'a signed appex without application-groups fails when a group is expected',
    () => {
      const appBundle = fakeAppex({ groupId: 'TEAM123456.app.kepcup.desktop' });
      try {
        const signed = signAppex(
          appBundle,
          [
            '<plist version="1.0"><dict>',
            '<key>com.apple.security.app-sandbox</key><true/>',
            '</dict></plist>',
          ].join('\n'),
        );
        expect(signed.ok, signed.reason).toBe(true);
        expect(() => hooks.assertShareExtension(appBundle, 'TEAM123456.app.kepcup.desktop')).toThrow(
          /没有 application-groups/,
        );
      } finally {
        rmTemp(path.dirname(appBundle));
      }
    },
  );

  test('a missing packaged Resources/share-extension/group.json fails the build', () => {
    // extraResources 单文件条目的 to 不带文件名时，group.json 会被拷成名为
    // share-extension 的文件——主进程读不到就回落无前缀组 id，快照写错容器。
    const appBundle = fakeAppex({ groupId: null });
    try {
      expect(() => hooks.assertShareExtension(appBundle, '8CL9PRK85J.app.kepcup.desktop')).toThrow(
        /包内缺少 Resources\/share-extension\/group\.json/,
      );
    } finally {
      rmTemp(path.dirname(appBundle));
    }
  });

  test('a packaged group.json whose groupId differs from the build baseline fails', () => {
    const appBundle = fakeAppex({ groupId: 'STALE.app.kepcup.desktop' });
    try {
      expect(() => hooks.assertShareExtension(appBundle, '8CL9PRK85J.app.kepcup.desktop')).toThrow(
        /与构建基准（8CL9PRK85J\.app\.kepcup\.desktop）不一致/,
      );
    } finally {
      rmTemp(path.dirname(appBundle));
    }
  });

  test('a missing appex fails the build with a diagnosable error', () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-appex-'));
    try {
      expect(() => hooks.assertShareExtension(empty, null)).toThrow(/缺少 Share Extension/);
    } finally {
      rmTemp(empty);
    }
  });

  test('a wrong extension point fails the build', () => {
    const appBundle = fakeAppex({ point: 'com.apple.widget-extension' });
    try {
      expect(() => hooks.assertShareExtension(appBundle, null)).toThrow(/扩展点不对/);
    } finally {
      rmTemp(path.dirname(appBundle));
    }
  });

  test('a wrong bundle id fails the build', () => {
    const appBundle = fakeAppex({ bundleId: 'com.example.other' });
    try {
      expect(() => hooks.assertShareExtension(appBundle, null)).toThrow(/bundle id 不对/);
    } finally {
      rmTemp(path.dirname(appBundle));
    }
  });

  test('non-macOS artifacts must not contain an appex', () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-win-'));
    try {
      expect(() => hooks.assertNoShareExtension(outDir)).not.toThrow();
      const plugins = path.join(outDir, 'resources', 'app', 'PlugIns');
      mkdirSync(plugins, { recursive: true });
      mkdirSync(path.join(plugins, 'KepCupShare.appex'), { recursive: true });
      expect(() => hooks.assertNoShareExtension(outDir)).toThrow(/非 macOS 产物里出现了 Share Extension/);
    } finally {
      rmTemp(outDir);
    }
  });
});

// P-B2 + 三端启用修订：CuaDriver 是唯一 provider，必须随包分发（三平台）；
// bundle / lock / 版本 / 全部 pin 文件都要校验。
describe('afterPack CuaDriver checks', () => {
  const FAKE_EXECUTABLE = '#!/bin/sh\n';
  const FAKE_EXECUTABLE_SHA256 = createHash('sha256').update(FAKE_EXECUTABLE).digest('hex');
  const FAKE_HELPER = 'helper-bytes\n';
  const FAKE_HELPER_SHA256 = createHash('sha256').update(FAKE_HELPER).digest('hex');

  type FakeRuntimeOverrides = {
    withRuntime?: boolean;
    withLock?: boolean;
    packagedVersion?: string;
    withWaylandHelper?: boolean;
  };

  /** 造 `<resources>/cua-driver/` 产物：darwin 是 .app bundle，win/linux 是运行时目录。 */
  function fakeResources(
    platform: 'darwin' | 'win' | 'linux',
    overrides: FakeRuntimeOverrides = {},
  ): string {
    const bundle = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-cua-'));
    const resources = path.join(bundle, 'resources');
    mkdirSync(resources, { recursive: true });
    if (overrides.withRuntime !== false) {
      const driverDir = path.join(resources, 'cua-driver');
      if (platform === 'darwin') {
        const driver = path.join(driverDir, 'CuaDriver.app');
        mkdirSync(path.join(driver, 'Contents', 'MacOS'), { recursive: true });
        writeFileSync(path.join(driver, 'Contents', 'Info.plist'), '<plist/>');
        writeFileSync(path.join(driver, 'Contents', 'MacOS', 'cua-driver'), FAKE_EXECUTABLE);
      } else {
        mkdirSync(driverDir, { recursive: true });
        writeFileSync(
          path.join(driverDir, platform === 'win' ? 'cua-driver.exe' : 'cua-driver'),
          FAKE_EXECUTABLE,
        );
        writeFileSync(
          path.join(driverDir, platform === 'win' ? 'cua_driver_sdk.dll' : 'libcua_driver_sdk.so'),
          FAKE_HELPER,
        );
        if (platform === 'linux' && overrides.withWaylandHelper !== false) {
          mkdirSync(path.join(driverDir, 'wayland-helper'), { recursive: true });
        }
      }
    }
    if (overrides.withLock !== false) {
      writeFileSync(
        path.join(resources, 'cua-driver.lock.json'),
        JSON.stringify({ version: overrides.packagedVersion ?? '0.40.1' }),
      );
    }
    return resources;
  }

  function fakeLock(platform: 'darwin' | 'win' | 'linux'): { dir: string; lockPath: string } {
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-lock-'));
    const lockPath = path.join(dir, 'cua-driver.lock.json');
    const files =
      platform === 'darwin'
        ? { 'CuaDriver.app/Contents/MacOS/cua-driver': FAKE_EXECUTABLE_SHA256 }
        : platform === 'win'
          ? { 'cua-driver.exe': FAKE_EXECUTABLE_SHA256, 'cua_driver_sdk.dll': FAKE_HELPER_SHA256 }
          : { 'cua-driver': FAKE_EXECUTABLE_SHA256, 'libcua_driver_sdk.so': FAKE_HELPER_SHA256 };
    writeFileSync(
      lockPath,
      JSON.stringify({ version: '0.40.1', assets: { [`${platform}-arm64`]: { files } } }),
    );
    return { dir, lockPath };
  }

  function assertPass(
    platform: 'darwin' | 'win' | 'linux',
    resources: string,
    lockPath: string,
  ): { version: string; executable: string } {
    return hooks.assertCuaDriverBundle(resources, platform, 'arm64', {
      lockPath,
      verifySignature: false,
    });
  }

  function cleanupAll(paths: string[]): void {
    for (const p of paths) rmTemp(p);
  }

  test.each(['darwin', 'win', 'linux'] as const)(
    '%s: a well-formed runtime passes and reports its version',
    (platform) => {
      const resources = fakeResources(platform);
      const { dir, lockPath } = fakeLock(platform);
      try {
        const summary = assertPass(platform, resources, lockPath);
        expect(summary.version).toBe('0.40.1');
        expect(summary.executable).toContain('cua-driver');
      } finally {
        cleanupAll([path.dirname(resources), dir]);
      }
    },
  );

  test.each(['darwin', 'win', 'linux'] as const)('%s: a missing runtime fails the build', (platform) => {
    const resources = fakeResources(platform, { withRuntime: false });
    const { dir, lockPath } = fakeLock(platform);
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, platform, 'arm64', {
          lockPath,
          verifySignature: false,
        }),
      ).toThrow(/缺少 cua-driver 产物/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });

  test.each(['darwin', 'win', 'linux'] as const)('%s: a missing packaged lock fails the build', (platform) => {
    const resources = fakeResources(platform, { withLock: false });
    const { dir, lockPath } = fakeLock(platform);
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, platform, 'arm64', {
          lockPath,
          verifySignature: false,
        }),
      ).toThrow(/缺少 cua-driver\.lock\.json/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });

  test.each(['darwin', 'win', 'linux'] as const)('%s: a version mismatch fails the build', (platform) => {
    const resources = fakeResources(platform, { packagedVersion: '0.39.0' });
    const { dir, lockPath } = fakeLock(platform);
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, platform, 'arm64', {
          lockPath,
          verifySignature: false,
        }),
      ).toThrow(/版本不一致/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });

  test.each(['darwin', 'win', 'linux'] as const)('%s: a lock without a pinned sha256 fails closed', (platform) => {
    const resources = fakeResources(platform);
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-lock-'));
    const lockPath = path.join(dir, 'cua-driver.lock.json');
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: '0.40.1',
        assets: {
          [`${platform}-arm64`]: {
            files:
              platform === 'darwin'
                ? { 'CuaDriver.app/Contents/MacOS/cua-driver': 'PENDING' }
                : platform === 'win'
                  ? { 'cua-driver.exe': 'PENDING' }
                  : { 'cua-driver': 'PENDING' },
          },
        },
      }),
    );
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, platform, 'arm64', {
          lockPath,
          verifySignature: false,
        }),
      ).toThrow(/pin 无效|缺少可执行文件 sha256 pin/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });

  test.each(['darwin', 'win', 'linux'] as const)('%s: a hash mismatch fails the build', (platform) => {
    const resources = fakeResources(platform);
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-lock-'));
    const lockPath = path.join(dir, 'cua-driver.lock.json');
    const wrongSha = '0'.repeat(64);
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: '0.40.1',
        assets: {
          [`${platform}-arm64`]: {
            files:
              platform === 'darwin'
                ? { 'CuaDriver.app/Contents/MacOS/cua-driver': wrongSha }
                : platform === 'win'
                  ? { 'cua-driver.exe': wrongSha }
                  : { 'cua-driver': wrongSha },
          },
        },
      }),
    );
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, platform, 'arm64', {
          lockPath,
          verifySignature: false,
        }),
      ).toThrow(/sha256 与 lock 不一致/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });

  test('win/linux pin 哈希但产物缺 helper 文件 → 构建失败', () => {
    const resources = fakeResources('win');
    rmSync(path.join(resources, 'cua-driver', 'cua_driver_sdk.dll'));
    const { dir, lockPath } = fakeLock('win');
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, 'win', 'arm64', {
          lockPath,
          verifySignature: false,
        }),
      ).toThrow(/缺少 lock pin 的文件/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });

  test('linux 缺 wayland-helper 目录 → 构建失败', () => {
    const resources = fakeResources('linux', { withWaylandHelper: false });
    const dir = mkdtempSync(path.join(tmpdir(), 'kepcup-pack-lock-'));
    const lockPath = path.join(dir, 'cua-driver.lock.json');
    writeFileSync(
      lockPath,
      JSON.stringify({
        version: '0.40.1',
        assets: { 'linux-arm64': { files: { 'cua-driver': FAKE_EXECUTABLE_SHA256 } } },
      }),
    );
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, 'linux', 'arm64', {
          lockPath,
          verifySignature: false,
        }),
      ).toThrow(/wayland-helper/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });

  test('an unsigned bundle fails the signature check', () => {
    const resources = fakeResources('darwin');
    const { dir, lockPath } = fakeLock('darwin');
    try {
      expect(() =>
        hooks.assertCuaDriverBundle(resources, 'darwin', 'arm64', { lockPath }),
      ).toThrow(/签名校验失败/);
    } finally {
      cleanupAll([path.dirname(resources), dir]);
    }
  });
});
