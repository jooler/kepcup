'use strict';

/**
 * electron-builder beforePack / afterPack 钩子（P13 任务 1 + 产物剔除验证）。
 *
 * beforePack：确保按平台条件的 extraResources 源目录存在（bin/{os}-{arch}、
 *   resources/wsl），缺文件的场景只警告不阻塞（rootfs.tar 是 CI 产出，
 *   resources/wsl 目录不存在时 glob 自然不打包任何内容——existsSync 条件打包）。
 *
 * afterPack：对打包产物做硬校验（任何一条失败则构建失败）：
 *   1. app.asar 中不得出现测试路径标记（mock LLM 播种 / WSL fixture seam /
 *      KEYSTORE=memory|file / Mock LLM 提供方）；
 *   2. @kepcup/core（工作区 dist 仍含测试缝）与 @kepcup/testkit
 *      （mock 模型服务与测试夹具）不得进入 asar；
 *   3. macOS/Linux 产物必须自带平台 rg（resources/bin/{os}-{arch}/rg，
 *      extraResources 落在 asar 外的 resources/bin/）。
 *   4. 组件查询子进程（D81，设计 32 §6.1；`ELECTRON_RUN_AS_NODE=1`）加载的 SQLite
 *      驱动整包解出在 app.asar.unpacked 下（core resolveQueryDriverPath 的落点），且带
 *      目标平台的原生库；目标平台 = 构建机平台时，再用产物里的 Electron（Node 模式）
 *      对加密临时库做一次真实读写查询（与查询子进程同一加载路径）。
 *   5. macOS：Share Extension（D94，docs/design/44-macos-share-extension.md §10.2）
 *      的 .appex 落在 Contents/PlugIns/ 下，Info.plist 可解析、扩展点正确、
 *      App Group 与主应用一致；Windows / Linux 产物里不得出现 .appex。
 *      （扩展没构建时只警告——本机没装 Xcode 的本地构建不该因此失败。）
 *   6. D152 纯 JS SSH：运行期包 ssh2 必须随 asar；其 optional native binding
 *      cpu-features 不得进包（已从依赖图排除，进包会让 npmRebuild 重建失败）。
 *   7. D105 computer sidecar：解出的 app.asar.unpacked/out/main/computer-sidecar.js
 *      必须是自包含单文件（无相对 chunk / 裸包 import）；同平台构建再用产物里的
 *      Electron（Node 模式）真实 import() 一次，拦住「从 app.asar.unpacked 加载不到
 *      app.asar 内 chunk / node_modules」的回归。
 */

const { spawnSync } = require('node:child_process');
const {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  COMPUTER_SIDECAR_OUTFILE,
  assertSelfContainedSidecarCode,
  findSidecarUnresolvedImports,
} = require('./computer-sidecar-bundle-guard.cjs');

/** Map electron-builder / Node platform ids → resources/bin/{os}-{arch} dir prefix. */
const PLATFORM_DIR_NAME = {
  mac: 'darwin',
  darwin: 'darwin',
  mas: 'darwin',
  win: 'win',
  windows: 'win', // Platform.WINDOWS.name (NOT "win")
  win32: 'win',
  linux: 'linux',
};

/** 产物中绝不允许出现的测试路径标记（P13 注意事项「产物剔除」）。 */
const FORBIDDEN_MARKERS = [
  // seedMockLlm（mock 模型服务播种，start.ts）
  'KEPCUP_MOCK_LLM_URL',
  '"Mock LLM"',
  // WSL fixture runner（KEPCUP_WSL_TEST_FIXTURE e2e seam）
  'KEPCUP_WSL_TEST_FIXTURE',
  // memory/file keystore（KEPCUP_KEYSTORE=memory 的代码路径）
  '=memory is only allowed when NODE_ENV=test',
  'KEPCUP_FILE_KEYSTORE_PATH',
  // P13-B 首启引导 e2e seam（KEPCUP_ONBOARDING=off，main/index.ts）
  'KEPCUP_ONBOARDING',
  // 商店版更新 UI e2e seam（KEPCUP_UPDATE_CHANNEL=microsoft-store，main/index.ts）
  'KEPCUP_UPDATE_CHANNEL',
  // P12-B Windows 沙箱提示 e2e seam（KEPCUP_WSL_PROMPT=off，start.ts）
  'KEPCUP_WSL_PROMPT',
  // D72 P6 外部智能体 e2e seam（假 ACP Agent，start.ts fakeAcpAgentSeamFromEnv）
  'KEPCUP_FAKE_ACP_AGENT_BIN',
  'KEPCUP_FAKE_ACP_AGENT_SCRIPT',
  'KEPCUP_FAKE_ACP_AGENT_RECORD',
  // D73 P3 MCP Apps e2e seam：渲染端 main.ts 的 window.__kepcupRpc（页面可直接调用 core RPC）
  '__kepcupRpc',
  // D104 P1-3 插件市场 e2e seam（本地签名索引 + 回环包下载，start.ts）
  'KEPCUP_TEST_PLUGIN_MARKET',
  // AI 内容举报端点测试缝（__KEPCUP_TEST_HOOKS__ 门控，start.ts）：打包产物
  // 固定 reports.kepcup.com，环境变量不得重定向举报流量。
  'KEPCUP_REPORT_ENDPOINT',
];

/**
 * codemode 运行时随包文件（D145 M2，dist.mjs §3c 预拷进 pi 的 dist）与禁止
 * 进包的工作区包（P13 产物剔除）。路径按 asar 头部清单（@electron/asar
 * listPackage）判存在——asar 头是嵌套 JSON，路径按目录树分节点存储，整档
 * 字节流里不存在拼接出来的完整路径：2026-11 发版实测按子串硬校验把必在文件
 * 误报成缺失（构建阻断），quickjs.wasm 的「命中」全部来自文件内容里的引用
 * 字符串，工作区包的禁包校验则永远 NOT FOUND。清单只含真实路径，两类校验
 * 都以它为准（seam 标记仍在文件内容字节流里扫，见 FORBIDDEN_MARKERS）。
 */
const CODEMODE_RUNTIME_FILES = [
  'pi-coding-agent/dist/codemode-worker.js',
  'quickjs-wasi/quickjs.wasm',
];
const FORBIDDEN_WORKSPACE_PACKAGES = ['@kepcup/core', '@kepcup/testkit'];

/**
 * D152 Phase 2C：SSH 运维走 ssh2 的纯 JS 实现，运行期包必须随 asar
 * （Electron main 进程内建连，core 以 external 依赖从 asar 的 node_modules 解析）。
 * 判 `node_modules/<pkg>/package.json` 在清单里——丢了它运行时直接 MODULE_NOT_FOUND。
 */
const REQUIRED_RUNTIME_PACKAGES = ['ssh2'];
/**
 * 纯 JS 承诺：ssh2 的 optional native binding cpu-features 已从依赖图排除
 * （pnpm-workspace.yaml 的 ignoredOptionalDependencies）。它一旦进 asar，
 * electron-builder 的 npmRebuild 就会尝试 node-gyp 重建并因缺 buildcheck.gypi
 * 让所有平台 dist 失败（Phase 2C P0）；进包也说明依赖排除失效，硬失败。
 */
const FORBIDDEN_PACKAGES = ['cpu-features'];

/** electron-builder 依赖树里的 @electron/asar（本包不直接依赖，按链解析）。 */
function requireElectronBuilderAsar() {
  const { createRequire } = require('node:module');
  const builderEntry = require.resolve('electron-builder', { paths: [__dirname] });
  const libEntry = createRequire(builderEntry).resolve('app-builder-lib');
  return createRequire(libEntry)('@electron/asar');
}

/** 清单条目是否含有连续的 segments 目录序列（任意 hoist 层级，分隔符无关）。 */
function asarEntryMatches(entry, segments, sep = path.sep) {
  const parts = entry.split(sep).join('/').split('/');
  for (let i = 0; i + segments.length <= parts.length; i += 1) {
    if (segments.every((segment, j) => parts[i + j] === segments[j])) return true;
  }
  return false;
}

/**
 * asar 头部清单的内容校验（导出供单测）：工作区包不得进包、codemode 运行时
 * 两件必须随包、ssh2 必须随包且 cpu-features 不得随包（D152 纯 JS 承诺）。
 * `entries` 是 `asar.listPackage()` 的原始清单（平台原生分隔符）。
 */
function assertAsarContents(entries) {
  for (const pkg of FORBIDDEN_WORKSPACE_PACKAGES) {
    const segments = ['node_modules', ...pkg.split('/')];
    const hit = entries.find((entry) => asarEntryMatches(entry, segments));
    if (hit !== undefined) {
      throw new Error(
        `[pack] 打包产物包含禁止打包的工作区包 "node_modules/${pkg}"（清单条目 ${hit}，P13 产物剔除校验失败）`,
      );
    }
  }
  for (const pkg of REQUIRED_RUNTIME_PACKAGES) {
    const segments = ['node_modules', pkg, 'package.json'];
    if (!entries.some((entry) => asarEntryMatches(entry, segments))) {
      throw new Error(
        `[pack] 打包产物缺少必需的运行期包 "node_modules/${pkg}"（D152：core 以 external 依赖从 asar 的 ` +
          'node_modules 解析，缺失时 SSH 运维运行时直接 MODULE_NOT_FOUND；检查 electron-builder 的依赖收集）',
      );
    }
  }
  for (const pkg of FORBIDDEN_PACKAGES) {
    const segments = ['node_modules', pkg];
    const hit = entries.find((entry) => asarEntryMatches(entry, segments));
    if (hit !== undefined) {
      throw new Error(
        `[pack] 打包产物包含禁止打包的包 "node_modules/${pkg}"（清单条目 ${hit}，D152 纯 JS 承诺：` +
          '它已从依赖图排除，进包会让 electron-builder 的 npmRebuild 因缺 buildcheck.gypi 重建失败）',
      );
    }
  }
  for (const rel of CODEMODE_RUNTIME_FILES) {
    if (!entries.some((entry) => asarEntryMatches(entry, rel.split('/')))) {
      throw new Error(
        `[pack] 打包产物缺少 codemode 运行时文件 "${rel}"（D145 M2：dist.mjs 预拷 / 依赖收集校验失败，` +
          'codemode 脚本在打包态无法启动）',
      );
    }
  }
}

/** 文本里出现的第一个禁止标记；干净 = null（导出供单测）。 */
function findForbiddenMarker(text) {
  return FORBIDDEN_MARKERS.find((marker) => text.includes(marker)) ?? null;
}

/**
 * Resolve the resources/bin/{os}-{arch} OS segment for this pack context.
 * Prefer electronPlatformName (darwin|win32|linux|mas); fall back to
 * packager.platform.name (mac|windows|linux). Never default to darwin — a
 * wrong guess makes Windows afterPack look for bin/darwin-*.
 */
function platformDirName(context) {
  const ep = context.electronPlatformName;
  if (typeof ep === 'string' && PLATFORM_DIR_NAME[ep]) {
    return PLATFORM_DIR_NAME[ep];
  }
  const p = context.packager && context.packager.platform;
  const name = typeof p === 'string' ? p : p && p.name;
  const mapped = typeof name === 'string' ? PLATFORM_DIR_NAME[name] : undefined;
  if (!mapped) {
    throw new Error(
      `[pack] unknown platform for bin dir: electronPlatformName=${ep} packager.platform=${name}`,
    );
  }
  return mapped;
}

function archName(context) {
  // context.arch is electron-builder's numeric Arch enum; map it (the target
  // arch — NOT process.arch, which differs when one config pass builds both
  // mac arches back to back).
  const ARCH_NAMES = { 0: 'ia32', 1: 'x64', 2: 'armv7l', 3: 'arm64', 4: 'universal' };
  return ARCH_NAMES[context.arch] ?? process.arch;
}

/** 组件查询子进程 require 的 SQLite 驱动（与 core widgets/query-runner.ts 同名）。 */
const QUERY_DRIVER = 'better-sqlite3-multiple-ciphers';

/**
 * 校验查询驱动整包解出在 `<resources>/app.asar.unpacked/node_modules/<驱动>/`：入口 JS
 * 与目标平台原生库（prebuilds/{platform}-{arch}.node 或 node-gyp 的 build/Release）
 * 都在磁盘上。返回入口路径（导出供单测）。
 */
function assertQueryDriverUnpacked(resourcesPath, platform, arch) {
  const packageDir = path.join(resourcesPath, 'app.asar.unpacked', 'node_modules', QUERY_DRIVER);
  const entry = path.join(packageDir, 'lib', 'index.js');
  if (!existsSync(entry)) {
    throw new Error(
      `[pack] 组件查询驱动未解出 asar：缺少 ${entry}——子进程（ELECTRON_RUN_AS_NODE）只能退回 asar 内路径，` +
        '依赖 Electron 的 asar 补丁（检查 electron-builder.yml 的 asarUnpack 规则）',
    );
  }
  if (arch === 'x64' || arch === 'arm64') {
    const prebuild = path.join(packageDir, 'prebuilds', `${platform}-${arch}.node`);
    const built = path.join(packageDir, 'build', 'Release', 'better_sqlite3.node');
    if (!existsSync(prebuild) && !existsSync(built)) {
      throw new Error(
        `[pack] 组件查询驱动缺少 ${platform}-${arch} 原生库（${prebuild} 或 ${built}）`,
      );
    }
  }
  return entry;
}

/**
 * 用 `execPath`（打包产物里的 Electron，以 Node 模式运行）在子进程里加载 `driverEntry`，
 * 对一个 chacha20 加密的临时库建表写入、再以 readonly + query_only 打开读回——与组件
 * 查询子进程的加载与开库方式一致。返回读回的行（导出供单测）；失败抛错（构建失败）。
 */
function smokeQueryDriver(execPath, driverEntry) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kepcup-pack-query-'));
  const script = [
    "'use strict';",
    'const Database = require(process.argv[1]);',
    "const key = 'key=\"x\\'' + '5a'.repeat(32) + '\\'\"';",
    'const w = new Database(process.argv[2]);',
    'w.pragma("cipher=\'chacha20\'"); w.pragma(key);',
    'w.exec("create table t (v text); insert into t values (\'ok\')"); w.close();',
    'const r = new Database(process.argv[2], { readonly: true, fileMustExist: true });',
    "r.pragma(\"cipher='chacha20'\"); r.pragma(key); r.pragma('query_only = ON');",
    "process.stdout.write(JSON.stringify(r.prepare('select v from t').get()) + '\\n');",
  ].join('\n');
  try {
    const result = spawnSync(execPath, ['-e', script, driverEntry, path.join(dir, 'smoke.db')], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    if (result.status !== 0) {
      const reason = result.error?.message ?? (result.stderr.trim() || `退出码 ${result.status}`);
      throw new Error(`[pack] 组件查询驱动冒烟失败（${execPath} 加载 ${driverEntry}）：${reason}`);
    }
    const lines = result.stdout.trim().split('\n');
    return JSON.parse(lines[lines.length - 1]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * D105 computer sidecar：校验入口已解出到 `app.asar.unpacked/out/main/computer-sidecar.js`
 * 且是**自包含单文件**（不引用相对 chunk、不引用 app.asar 里的 node_modules 裸包）。
 * 打包版以 `ELECTRON_RUN_AS_NODE=1` 从该路径加载，Node 从 unpacked 目录向上解析
 * 看不到 app.asar/out/main/chunks 与 app.asar/node_modules——出现这类 import 时
 * sidecar 启动即 ERR_MODULE_NOT_FOUND（2026-12-17 0.6.22 实测）。返回入口路径。
 */
function assertComputerSidecarUnpacked(resourcesPath) {
  const entry = path.join(resourcesPath, 'app.asar.unpacked', COMPUTER_SIDECAR_OUTFILE);
  if (!existsSync(entry)) {
    throw new Error(
      `[pack] computer sidecar 未解出 asar：缺少 ${entry}（检查 electron-builder.yml 的 asarUnpack 规则）`,
    );
  }
  assertSelfContainedSidecarCode(readFileSync(entry, 'utf8'), entry);
  return entry;
}

/**
 * 用 `execPath`（打包产物里的 Electron，Node 模式）真实 `import()` sidecar 入口，
 * 复现子进程加载路径：任何未解析的相对 chunk / 裸包依赖都会在这里报
 * ERR_MODULE_NOT_FOUND（导出供单测）。成功返回 true；失败抛错（构建失败）。
 */
function smokeComputerSidecarImport(execPath, entryPath) {
  const entryUrl = pathToFileURL(entryPath).href;
  const script = [
    `import(${JSON.stringify(entryUrl)}).then(`,
    '  () => process.exit(0),',
    '  (error) => { process.stderr.write(String((error && error.stack) || error)); process.exit(1); }',
    ');',
  ].join('\n');
  const result = spawnSync(execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: true,
  });
  if (result.status !== 0) {
    const reason = result.error?.message ?? (result.stderr.trim() || `退出码 ${result.status}`);
    throw new Error(
      `[pack] computer sidecar 加载冒烟失败（${execPath} 加载 ${entryPath}）：${reason}`,
    );
  }
  return true;
}

/** 产物里的 Electron 可执行文件。 */
function packagedExecutable(context, appBundle) {
  const name = context.packager.appInfo.productFilename;
  if (appBundle !== undefined)
    return path.join(context.appOutDir, appBundle, 'Contents', 'MacOS', name);
  if (context.electronPlatformName === 'win32') return path.join(context.appOutDir, `${name}.exe`);
  return path.join(context.appOutDir, context.packager.executableName ?? name.toLowerCase());
}

/**
 * 解析 XML plist 的常见子集（dict / array / string / true / false / integer / real）。
 * 单测与 Linux/Windows CI 没有 plutil；发版 macOS 仍优先走 plutil。
 */
function parseXmlPlist(xml) {
  let i = 0;
  const source = String(xml).replace(/<!--[\s\S]*?-->/g, '');

  function skipWs() {
    while (i < source.length && /\s/.test(source[i])) i += 1;
  }

  function match(re) {
    skipWs();
    const m = re.exec(source.slice(i));
    if (m === null || m.index !== 0) return null;
    i += m[0].length;
    return m;
  }

  function expect(re, label) {
    const m = match(re);
    if (m === null) throw new Error(`期望 ${label}（偏移 ${i}）`);
    return m;
  }

  function parseValue() {
    skipWs();
    if (match(/^<true\s*\/>/)) return true;
    if (match(/^<false\s*\/>/)) return false;
    if (match(/^<string>/)) {
      const end = source.indexOf('</string>', i);
      if (end < 0) throw new Error('未闭合的 <string>');
      const value = source.slice(i, end);
      i = end + '</string>'.length;
      return value
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&apos;/g, "'")
        .replace(/&amp;/g, '&');
    }
    const numOpen = match(/^<(integer|real)>/);
    if (numOpen) {
      const tag = numOpen[1];
      const end = source.indexOf(`</${tag}>`, i);
      if (end < 0) throw new Error(`未闭合的 <${tag}>`);
      const raw = source.slice(i, end).trim();
      i = end + `</${tag}>`.length;
      return tag === 'integer' ? Number.parseInt(raw, 10) : Number.parseFloat(raw);
    }
    if (match(/^<dict>/)) {
      const obj = {};
      for (;;) {
        skipWs();
        if (match(/^<\/dict>/)) return obj;
        expect(/^<key>/, '<key>');
        const keyEnd = source.indexOf('</key>', i);
        if (keyEnd < 0) throw new Error('未闭合的 <key>');
        const key = source.slice(i, keyEnd);
        i = keyEnd + '</key>'.length;
        obj[key] = parseValue();
      }
    }
    if (match(/^<array>/)) {
      const arr = [];
      for (;;) {
        skipWs();
        if (match(/^<\/array>/)) return arr;
        arr.push(parseValue());
      }
    }
    throw new Error(`无法解析的 plist 节点（偏移 ${i}）：${source.slice(i, i + 40)}`);
  }

  const plistOpen = source.search(/<plist\b[^>]*>/i);
  if (plistOpen < 0) throw new Error('缺少 <plist> 根元素');
  i = source.indexOf('>', plistOpen) + 1;
  return parseValue();
}

/** 解析 plist：macOS 优先 plutil；否则（及 plutil 失败时）走纯 JS XML 解析。 */
function readPlist(plistPath) {
  const xml = readFileSync(plistPath, 'utf8');
  if (existsSync('/usr/bin/plutil')) {
    const result = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', plistPath], {
      encoding: 'utf8',
    });
    if (result.status === 0) {
      try {
        return JSON.parse(result.stdout);
      } catch (error) {
        throw new Error(`[pack] plist 解析失败：${plistPath}（${error.message}）`);
      }
    }
  }
  try {
    return parseXmlPlist(xml);
  } catch (error) {
    throw new Error(
      `[pack] plist 解析失败：${plistPath}（${error instanceof Error ? error.message : String(error)}）`,
    );
  }
}

/**
 * 从 `codesign -d --entitlements :-` 的输出里取第一个 application-group。
 * 输出格式随 macOS 版本变（旧版带 DOCTYPE 的完整 plist、新版裸 XML、前面可能
 * 还混着 `Executable=…` 行），所以只按「key 后第一个 <string>」匹配（导出供单测）。
 */
function firstAppGroupFromEntitlements(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  const match =
    /<key>com\.apple\.security\.application-groups<\/key>\s*(?:<array>\s*)?<string>([^<]+)<\/string>/.exec(
      text,
    );
  return match === null ? null : match[1].trim();
}

/** appex 签名里实际生效的 entitlements 文本；codesign 不可用时返回 null（跳过校验）。 */
function codesignEntitlements(appexPath) {
  const result = spawnSync('/usr/bin/codesign', ['-d', '--entitlements', ':-', appexPath], {
    encoding: 'utf8',
  });
  if (result.error || result.status !== 0) return null;
  return `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
}

/**
 * 校验 macOS 产物里的 Share Extension（D94 §10.2）：.appex 在 Contents/PlugIns/ 下、
 * Info.plist 可解析、扩展点是 com.apple.share-services、bundle id 以主应用 id 为前缀、
 * 包内 Resources/share-extension/group.json 存在且组 id 与构建基准一致（主进程靠它
 * 定位容器，读不到就回落无前缀组 id）、签名里的 App Group 与主应用一致（groupId
 * 来自 resources/share-extension/group.json，即构建脚本展开 TeamID 后写的同一个值）。
 * 返回校验摘要（导出供单测）。
 */
function assertShareExtension(appBundlePath, groupId) {
  const pluginsDir = path.join(appBundlePath, 'Contents', 'PlugIns');
  const appexPath = path.join(pluginsDir, 'KepCupShare.appex');
  if (!existsSync(appexPath)) {
    throw new Error(
      `[pack] 缺少 Share Extension：${appexPath}（先跑 scripts/build-share-extension.mjs）`,
    );
  }
  const info = readPlist(path.join(appexPath, 'Contents', 'Info.plist'));
  const extension = info?.NSExtension ?? {};
  if (extension.NSExtensionPointIdentifier !== 'com.apple.share-services') {
    throw new Error(
      `[pack] Share Extension 扩展点不对：${extension.NSExtensionPointIdentifier}（应为 com.apple.share-services）`,
    );
  }
  const bundleId = String(info.CFBundleIdentifier ?? '');
  if (!bundleId.startsWith('app.kepcup.desktop')) {
    throw new Error(`[pack] Share Extension bundle id 不对：${bundleId}`);
  }
  // 主进程靠包内 Resources/share-extension/group.json 定位 App Group 容器
  // （src/main/share-intake/app-group.ts 的 resolveShareGroupId）：读不到就回落
  // 无前缀组 id，目标快照写进错误容器、扩展永远「读不到目标列表」。曾因
  // extraResources 单文件条目的 to 不带文件名，group.json 被拷成名为
  // share-extension 的文件——对着产物硬校验，防这类静默回归。
  const packagedGroupJson = path.join(
    appBundlePath,
    'Contents',
    'Resources',
    'share-extension',
    'group.json',
  );
  if (!existsSync(packagedGroupJson)) {
    throw new Error(
      `[pack] 包内缺少 Resources/share-extension/group.json（${
        packagedGroupJson
      }）——主进程将回落无前缀 App Group id，快照写错容器。extraResources 的 to 必须写完整文件名 share-extension/group.json。`,
    );
  }
  if (groupId !== null) {
    let packagedGroupId = null;
    try {
      const parsed = JSON.parse(readFileSync(packagedGroupJson, 'utf8'));
      if (typeof parsed.groupId === 'string' && parsed.groupId.length > 0) {
        packagedGroupId = parsed.groupId;
      }
    } catch {
      packagedGroupId = null;
    }
    if (packagedGroupId !== groupId) {
      throw new Error(
        `[pack] 包内 group.json 的组 id（${packagedGroupId ?? '不可解析'}）与构建基准（${groupId}）不一致。`,
      );
    }
  }
  // 签名校验：已签名的扩展必须通过 codesign --verify --strict（未签名的本地
  // 构建只警告——发版流水线不允许）。
  const signed = existsSync(path.join(appexPath, 'Contents', '_CodeSignature'));
  if (signed) {
    const verify = spawnSync('/usr/bin/codesign', ['--verify', '--strict', appexPath], {
      encoding: 'utf8',
    });
    if (verify.status !== 0) {
      throw new Error(
        `[pack] Share Extension 签名校验失败：${appexPath}（${verify.stderr?.trim() || `退出码 ${verify.status}`}）`,
      );
    }
  } else {
    console.warn(`[pack] Share Extension 未签名：${appexPath}（发版前必须签名）。`);
  }
  // App Group 一致性（§9.6）：扩展签名 entitlements 里实际生效的组 id 必须与
  // 主应用的一致——对不上时扩展拿不到容器、功能整体不可用，硬失败。未签名 /
  // codesign 不可用 / 没有 group.json（groupId 为 null）时无法取证，只警告。
  let appGroup = null;
  if (groupId === null) {
    console.warn('[pack] 没有 App Group 基准（group.json 缺失）——跳过 App Group 一致性校验。');
  } else if (!signed) {
    console.warn('[pack] Share Extension 未签名，取不到 entitlements——跳过 App Group 一致性校验。');
  } else {
    const entitlements = codesignEntitlements(appexPath);
    if (entitlements === null) {
      console.warn('[pack] codesign 不可用——跳过 App Group 一致性校验。');
    } else {
      appGroup = firstAppGroupFromEntitlements(entitlements);
      if (appGroup === null) {
        throw new Error(
          `[pack] Share Extension 的 entitlements 里没有 application-groups（期望 ${groupId}）`,
        );
      }
      if (appGroup !== groupId) {
        throw new Error(
          `[pack] Share Extension 与主应用的 App Group 不一致：${appGroup}（期望 ${groupId}）`,
        );
      }
    }
  }
  return {
    appexPath,
    bundleId,
    extensionPoint: extension.NSExtensionPointIdentifier,
    signed,
    appGroup,
  };
}

/** resources/share-extension/group.json 里的组 id（构建脚本写入）；读不到为 null。 */
function shareGroupIdFromProject(projectDir) {
  try {
    const group = JSON.parse(
      readFileSync(path.join(projectDir, 'resources', 'share-extension', 'group.json'), 'utf8'),
    );
    return typeof group.groupId === 'string' && group.groupId.length > 0 ? group.groupId : null;
  } catch {
    return null;
  }
}

/** 产物里不该出现 .appex（Windows / Linux）。 */
function assertNoShareExtension(outDir) {
  const stack = [outDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith('.appex')) {
          throw new Error(`[pack] 非 macOS 产物里出现了 Share Extension：${full}`);
        }
        stack.push(full);
      }
    }
  }
}

/**
 * D94：把主应用的 entitlements 模板展开成实际使用的 plist。
 *
 * App Group 的组 id 带 TeamID 前缀（`$(TeamIdentifierPrefix)` 在 Xcode 构建期
 * 才会展开，electron-builder 直接把文件交给 codesign，不会展开）。TeamID 由
 * scripts/build-share-extension.mjs 解析并写进 resources/share-extension/group.json；
 * 没有 TeamID（本地未签名构建）时去掉 App Group 权限。
 */
function expandMainEntitlements(projectDir) {
  const template = path.join(projectDir, 'resources', 'entitlements.mac.plist');
  const target = path.join(projectDir, 'resources', 'entitlements.mac.expanded.plist');
  if (!existsSync(template)) return null;
  let team = null;
  try {
    const group = JSON.parse(
      readFileSync(path.join(projectDir, 'resources', 'share-extension', 'group.json'), 'utf8'),
    );
    team = typeof group.teamId === 'string' && group.teamId.length > 0 ? group.teamId : null;
  } catch {
    team = null;
  }
  const raw = readFileSync(template, 'utf8');
  const expanded =
    team === null
      ? raw.replace(
          /\s*<key>com\.apple\.security\.application-groups<\/key>\s*<array>[\s\S]*?<\/array>/,
          '',
        )
      : raw.replaceAll('$(TeamIdentifierPrefix)', `${team}.`);
  writeFileSync(target, expanded);
  return target;
}

function beforePack(context) {
  const projectDir = context.packager.projectDir;
  const dirName = platformDirName(context);
  // D94：macOS 主应用也要 App Group 权限（它读扩展写的 inbox、给扩展写快照）。
  if (dirName === 'darwin') expandMainEntitlements(projectDir);
  const arch = archName(context);
  // extraResources 的 from 源目录不存在时 electron-builder 直接报错——确保目录存在。
  const binDir = path.join(projectDir, 'resources', 'bin', `${dirName}-${arch}`);
  if (!existsSync(binDir)) {
    mkdirSync(binDir, { recursive: true });
    console.warn(
      `[pack] created empty extraResources source dir: ${path.relative(projectDir, binDir)}`,
    );
  }
  // electron-builder FileSet skips empty directories — a marker keeps win-* (no rg yet) in the package.
  if (readdirSync(binDir).length === 0) {
    writeFileSync(path.join(binDir, '.keep'), '');
    console.warn(
      `[pack] wrote .keep under ${path.relative(projectDir, binDir)} so extraResources copies the dir`,
    );
  }
  // Windows 私有 WSL2 发行版的 rootfs（Linux 发行包不带）。
  // extraResources 从 resources/wsl/${arch} 取，目录缺失时 electron-builder 会报错。
  if (dirName === 'win') {
    const wslDir = path.join(projectDir, 'resources', 'wsl');
    ensureWslRootfsSource(wslDir, arch, projectDir);
  }
}

/**
 * Win 打包前把 resources/wsl/<arch> 备货成 extraResources 可用的 source dir
 * （P13）：
 *  - electron-builder 的 `from: resources/wsl/${arch}` 在整目录缺失或为空时
 *    什么都不拷（空 source dir 会被跳过），package 里连 Resources/wsl 这层
 *    都不建——core 的 KEPCUP_WSL_ROOTFS 注入会缺席，报错形态变成「安装包
 *    不完整」。所以这里兜底建目录 + 写 .keep（bin 目录同法，见上）。
 *  - 迁移期兼容：CI 产出的旧布局是单文件 resources/wsl/rootfs.tar（只有
 *    x64 架构语义）。新布局没到位（arch 子目录缺 rootfs.tar）且旧文件在，
 *    x64 pass 仍可出包（core 侧 resolveRootfsTarPath 有 legacy 回退），
 *    因此只警告不阻塞；arm64 pass 的警告按缺失处理——旧布局不能被 arm64
 *    打包误用（导入能过但 distro 里二进制跑不了）。
 *  - 返回 { kept, warnMissing } 便于单测断言。
 */
function ensureWslRootfsSource(wslDir, targetArch, projectDir) {
  if (!existsSync(wslDir)) {
    mkdirSync(wslDir, { recursive: true });
    console.warn(
      `[pack] created empty WSL rootfs source dir: ${path.relative(projectDir, wslDir)}`,
    );
  }
  const archDir = path.join(wslDir, targetArch);
  mkdirSync(archDir, { recursive: true });
  if (readdirSync(archDir).length === 0) {
    writeFileSync(path.join(archDir, '.keep'), '');
    console.warn(
      `[pack] wrote .keep under ${path.relative(projectDir, path.dirname(path.join(archDir, '.keep')))} ` +
        'so extraResources copies the (empty) wsl dir',
    );
  }
  const archTar = path.join(archDir, 'rootfs.tar');
  if (existsSync(archTar)) {
    return { kept: path.relative(projectDir, archTar), warnMissing: false };
  }
  const legacyTar = path.join(wslDir, 'rootfs.tar');
  if (targetArch === 'x64' && existsSync(legacyTar)) {
    console.warn(
      '[pack] 新双架构布局缺位，回退旧单文件 resources/wsl/rootfs.tar（x64 语义）出包——' +
        'CI 需重跑根 rootfs job 产 x64/arm64 双目录；arm64 安装包将不含 rootfs。',
    );
    return { kept: path.relative(projectDir, legacyTar), warnMissing: false };
  }
  console.warn(
    `[pack] resources/wsl/${targetArch}/rootfs.tar 不存在——WSL 发行版 rootfs 由 CI 产出` +
      '（apps/desktop/scripts/build-wsl-rootfs，P12/P13）' +
      (targetArch === 'arm64' && existsSync(legacyTar)
        ? '，旧单文件 rootfs.tar 是 x64 语义，不能给 arm64 打包（导入后 distro 内二进制跑不了），'
        : '') +
      '；本次打包不含该文件（不阻塞），用户端沙箱准备向导会报「安装包不完整」。',
  );
  return { kept: null, warnMissing: true };
}

/**
 * P-B2 + 2026-11 三端启用修订：cua-driver provider 产物校验（唯一 provider，必须随包）。
 * 按平台校验 `<resources>/cua-driver/` 下的产物：
 * - darwin：完整 CuaDriver.app（Contents/MacOS/cua-driver + Info.plist——AMFI 要求
 *   bundle 形态，裸二进制会被 SIGKILL）+ 上游签名可验（禁止重签）。
 * - win：cua-driver.exe 与同级 cua-driver-uia.exe / cua_driver_sdk.dll。
 * - linux：cua-driver 与同级 cua-cursor-theme，外加 wayland-helper/ 目录（Wayland
 *   窗口矩形定位的 GNOME 扩展，缺目录会在 Wayland 会话降级）。
 * 三平台都校验：lock 文件随包、随包版本与仓内一致、lock.assets["<platform>-<arch>"].files
 * 的每个 pin 与产物实际 sha256 一致。返回摘要（导出供单测）。
 */
function assertCuaDriverBundle(resourcesPath, targetPlatform, targetArch, options = {}) {
  const verifySignature = options.verifySignature !== false;
  const driverDir = path.join(resourcesPath, 'cua-driver');
  if (!existsSync(driverDir)) {
    throw new Error(
      `[pack] 缺少 cua-driver 产物：${driverDir}（唯一 provider，必须随包；先跑 scripts/fetch-cua-driver.mjs --os ${targetPlatform} --arch ${targetArch}）`,
    );
  }
  const executableRelPath =
    targetPlatform === 'darwin'
      ? path.join('CuaDriver.app', 'Contents', 'MacOS', 'cua-driver')
      : targetPlatform === 'win'
        ? 'cua-driver.exe'
        : 'cua-driver';
  const executable = path.join(driverDir, executableRelPath);
  if (
    !existsSync(executable) ||
    (targetPlatform === 'darwin' &&
      !existsSync(path.join(driverDir, 'CuaDriver.app', 'Contents', 'Info.plist')))
  ) {
    throw new Error(
      targetPlatform === 'darwin'
        ? `[pack] cua-driver 产物不完整：${driverDir}（必须是完整 CuaDriver.app bundle；裸二进制会被 AMFI 拒绝执行，重跑 scripts/fetch-cua-driver.mjs）`
        : `[pack] cua-driver 产物不完整：缺 ${executableRelPath}（win/linux 运行时主二进制必须与 helper/SDK 同目录，重跑 scripts/fetch-cua-driver.mjs）`,
    );
  }
  const packagedLockPath = path.join(resourcesPath, 'cua-driver.lock.json');
  if (!existsSync(packagedLockPath)) {
    throw new Error(
      `[pack] 缺少 cua-driver.lock.json：${packagedLockPath}（打包版 readCuaDriverLock 需要它）`,
    );
  }
  const lockPath =
    options.lockPath ?? path.join(__dirname, '..', 'resources', 'cua-driver.lock.json');
  let lock = null;
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch {
    throw new Error(`[pack] cua-driver lock 文件不可读：${lockPath}`);
  }
  const packagedLock = JSON.parse(readFileSync(packagedLockPath, 'utf8'));
  if (packagedLock.version !== lock.version) {
    throw new Error(
      `[pack] 随包 cua-driver.lock.json 版本不一致：${packagedLock.version || '（缺失）'} ≠ ${lock.version || '（缺失）'}`,
    );
  }
  const archKey = `${targetPlatform}-${targetArch}`;
  const pinnedFiles = lock?.assets?.[archKey]?.files ?? {};
  const pinnedExecutable = pinnedFiles[executableRelPath.split(path.sep).join('/')];
  if (typeof pinnedExecutable !== 'string' || !/^[0-9a-f]{64}$/i.test(pinnedExecutable)) {
    throw new Error(
      `[pack] cua-driver lock 缺少可执行文件 sha256 pin（${archKey}）——发版必须 pin 住上游产物，不允许 PENDING/缺失`,
    );
  }
  if (targetPlatform === 'linux' && !existsSync(path.join(driverDir, 'wayland-helper'))) {
    throw new Error(
      `[pack] cua-driver 产物缺少 wayland-helper/：${driverDir}（Wayland 会话的窗口定位依赖它，重跑 scripts/fetch-cua-driver.mjs）`,
    );
  }
  for (const [rel, pinned] of Object.entries(pinnedFiles)) {
    const filePath = path.join(driverDir, ...rel.split('/'));
    if (typeof pinned !== 'string' || !/^[0-9a-f]{64}$/i.test(pinned)) {
      throw new Error(
        `[pack] cua-driver lock 的 ${rel} sha256 pin 无效（${archKey}）——发版必须 pin 住上游产物，不允许 PENDING/缺失`,
      );
    }
    if (!existsSync(filePath)) {
      throw new Error(
        `[pack] cua-driver 产物缺少 lock pin 的文件 ${rel}：${filePath}（重跑 scripts/fetch-cua-driver.mjs）`,
      );
    }
    const actual = require('node:crypto')
      .createHash('sha256')
      .update(readFileSync(filePath))
      .digest('hex');
    if (actual !== pinned) {
      throw new Error(
        `[pack] cua-driver 文件 sha256 与 lock 不一致（${archKey}）：${rel} 产物 ${actual} ≠ pin ${pinned}（重跑 scripts/fetch-cua-driver.mjs 或同步 lock）`,
      );
    }
  }
  if (verifySignature && targetPlatform === 'darwin') {
    const verify = spawnSync(
      '/usr/bin/codesign',
      ['--verify', '--strict', path.join(driverDir, 'CuaDriver.app')],
      {
        encoding: 'utf8',
      },
    );
    if (verify.status !== 0) {
      throw new Error(
        `[pack] cua-driver bundle 签名校验失败：${driverDir}（${verify.stderr?.trim() || `退出码 ${verify.status}`}）——不许重签上游产物`,
      );
    }
  }
  console.log(`[pack] cua-driver provider 校验通过（${lock.version}，${archKey}）。`);
  return { version: lock.version, executable };
}

const POWER_HELPER_RESOURCE_DIR = 'power-helper';
const POWER_HELPER_BINARY = 'kepcup-power-helper';
const POWER_HELPER_CODE_IDENTIFIER = 'app.kepcup.power-helper';

/**
 * 电源特权 helper 产物校验（docs/design/70-macos-power-helper.md）：
 * macOS 资源里必须有可执行 Mach-O（scripts/build-power-helper.mjs 产物）。
 * 缺失说明 dist.mjs 没跑构建脚本，或有人手工跳过了 mac 构建步骤。
 */
function assertPowerHelper(resourcesPath) {
  const helperPath = path.join(resourcesPath, POWER_HELPER_RESOURCE_DIR, POWER_HELPER_BINARY);
  if (!existsSync(helperPath)) {
    throw new Error(
      `[pack] 缺少电源 helper 产物：${helperPath}（先跑 node scripts/build-power-helper.mjs）`,
    );
  }
  const stat = statSync(helperPath);
  if (!stat.isFile()) {
    throw new Error(`[pack] 电源 helper 不是普通文件：${helperPath}`);
  }
  if ((stat.mode & 0o111) === 0) {
    throw new Error(`[pack] 电源 helper 缺少可执行权限：${helperPath}`);
  }
  // 只认单架构 64 位 Mach-O（cf fa ed fe 小端）或通用二进制（ca fe ba be）。
  const header = Buffer.alloc(4);
  const fd = openSync(helperPath, 'r');
  try {
    if (readSync(fd, header, 0, 4, 0) !== 4) {
      throw new Error(`[pack] 电源 helper 文件过短：${helperPath}`);
    }
  } finally {
    closeSync(fd);
  }
  const magic = header.readUInt32BE(0);
  if (magic !== 0xcffaedfe && magic !== 0xcafebabe) {
    throw new Error(`[pack] 电源 helper 不是有效 Mach-O 可执行文件：${helperPath}`);
  }
  return helperPath;
}

function codesignTeamIdentifier(targetPath) {
  const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', targetPath], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const match = /^TeamIdentifier=(.+)$/m.exec(text);
  const value = match?.[1]?.trim() ?? '';
  return value.length > 0 && value !== 'not set' ? value : null;
}

function codesignIdentifier(targetPath) {
  const result = spawnSync('/usr/bin/codesign', ['-dv', '--verbose=4', targetPath], {
    encoding: 'utf8',
  });
  if (result.status !== 0) return null;
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const match = /^Identifier=(.+)$/m.exec(text);
  return match?.[1]?.trim() ?? null;
}

/**
 * 签名后校验：应用已签名（有 TeamIdentifier）时，helper 必须通过
 * codesign --verify --strict、Identifier 固定、TeamID 与应用一致——防止构建
 * 脚本漏签、被 electron-builder 重签改标识或被替换。未签名的本地构建只警告。
 */
function assertPowerHelperSignature(appBundlePath, resourcesPath) {
  const helperPath = assertPowerHelper(resourcesPath);
  const appTeam = codesignTeamIdentifier(appBundlePath);
  if (appTeam === null) {
    console.warn(
      '[pack] 应用未签名（无 TeamIdentifier）——跳过电源 helper 签名校验（仅本地未签名构建）。',
    );
    return null;
  }
  const verify = spawnSync('/usr/bin/codesign', ['--verify', '--strict', helperPath], {
    encoding: 'utf8',
  });
  if (verify.status !== 0) {
    throw new Error(
      `[pack] 电源 helper 签名校验失败：${helperPath}（${verify.stderr?.trim() || `退出码 ${verify.status}`}）`,
    );
  }
  const identifier = codesignIdentifier(helperPath);
  const team = codesignTeamIdentifier(helperPath);
  if (identifier !== POWER_HELPER_CODE_IDENTIFIER || team !== appTeam) {
    throw new Error(
      `[pack] 电源 helper 签名与应用不一致：Identifier=${identifier ?? '（缺失）'} ` +
        `TeamIdentifier=${team ?? '（缺失）'}（期望 ${POWER_HELPER_CODE_IDENTIFIER} / ${appTeam}）`,
    );
  }
  return { helperPath, identifier, team };
}

function afterPack(context) {
  // macOS: everything lives inside the .app bundle; win/linux: resources/ next
  // to the executable. (Detect by bundle presence — packager.platform naming
  // has changed across electron-builder majors.)
  const appBundle = readdirSync(context.appOutDir).find((name) => name.endsWith('.app'));
  const resourcesPath =
    appBundle !== undefined
      ? path.join(context.appOutDir, appBundle, 'Contents', 'Resources')
      : path.join(context.appOutDir, 'resources');
  const asarPath = path.join(resourcesPath, 'app.asar');
  if (existsSync(asarPath)) {
    const asar = readFileSync(asarPath);
    const asarText = asar.toString('latin1');
    const marker = findForbiddenMarker(asarText);
    if (marker !== null) {
      throw new Error(`[pack] 打包产物包含测试路径标记 "${marker}"（P13 产物剔除校验失败）`);
    }
    // D145 M2 codemode 运行时三件必须随 asar（路径解析在运行时经 pi 自身的
    // import.meta.url / createRequire 完成，asar 内读取走宿主补丁；worker 线程
    // 不能从 asar 加载 ESM 脚本——pi 的 bundled-node data: URL 机制读这份入口，
    // 由 dist.mjs §3c 预拷进 pi-coding-agent）：
    //   1. worker 入口（pi-coding-agent/dist/codemode-worker.js）；
    //   2. QuickJS wasm（quickjs-wasi 依赖，pi 的 createRequire 解析）。
    // 存在性按 asar 头部清单（@electron/asar listPackage）判定——嵌套 JSON 头
    // 里搜不到拼接路径，字节流子串会把必在文件误报缺失、被文件内容里的引用
    // 字符串假命中（2026-11 发版实测：真实 asar 上必然误报，dist 全流程 EXIT=1）。
    assertAsarContents(requireElectronBuilderAsar().listPackage(asarPath));
    console.log(
      '[pack] codemode 运行时文件随包校验通过（worker 入口 + quickjs.wasm），' +
        'ssh2 随包且 cpu-features 未进包（D152 纯 JS）。',
    );
  }

  // 平台二进制布局（core-host.bundledBinEnv 按 process.resourcesPath/bin/{os}-{arch} 注入）。
  const dirName = platformDirName(context);
  const binDir = path.join(resourcesPath, 'bin', `${dirName}-${archName(context)}`);
  if (!existsSync(binDir)) {
    throw new Error(`[pack] 缺少平台二进制目录 ${binDir}`);
  }
  if (dirName !== 'win') {
    const entries = readdirSync(binDir);
    if (!entries.includes('rg')) {
      throw new Error(`[pack] 平台二进制目录缺少 rg：${binDir}`);
    }
  } else {
    // Windows 的 rg 二进制尚未随仓库分发（沙箱走 WSL 发行版自带工具链，P12）；
    // 目录存在即可，宿主 rg 经系统 PATH 兜底。
    console.warn('[pack] win: resources/bin 下暂无预置二进制（rg 走系统 PATH 兜底）。');
  }

  // 托盘四件套（app-brand.trayIconPath 运行时读取 extraResources tray/；
  // 缺失时托盘静默变空白，这里硬校验兜住）。
  const trayDir = path.join(resourcesPath, 'tray');
  for (const name of ['trayTemplate.png', 'trayTemplate@2x.png', 'tray.png', 'tray@2x.png']) {
    if (!existsSync(path.join(trayDir, name))) {
      throw new Error(`[pack] 缺少托盘图标资源 ${name}（extraResources resources/tray）`);
    }
  }
  // 组件查询子进程的 SQLite 驱动（D81 §6.1）：整包解出 + 目标平台原生库；能在本机
  // 运行产物时（目标平台 = 构建机平台）再跑一次真实查询。
  const driverPlatform =
    context.electronPlatformName === 'mas' ? 'darwin' : context.electronPlatformName;
  const driverEntry = assertQueryDriverUnpacked(resourcesPath, driverPlatform, archName(context));
  if (driverPlatform === process.platform && archName(context) === process.arch) {
    const row = smokeQueryDriver(packagedExecutable(context, appBundle), driverEntry);
    if (row === null || typeof row !== 'object' || row.v !== 'ok') {
      throw new Error(`[pack] 组件查询驱动冒烟读回异常：${JSON.stringify(row)}`);
    }
    console.log(
      '[pack] 组件查询驱动冒烟通过（Electron Node 模式加载 app.asar.unpacked 驱动，加密库读写）。',
    );
  } else {
    console.warn(
      `[pack] 跨平台构建（${driverPlatform}-${archName(context)}），跳过组件查询驱动的运行冒烟；` +
        '到目标平台按 docs/design/32-bot-widgets.md §6.1 的打包态验证步骤手工验证。',
    );
  }

  // D105 computer sidecar：解出的入口必须是自包含单文件；同平台构建再用产物里的
  // Electron（Node 模式）从 app.asar.unpacked 真实 import() 一次（旧形态在这里必挂）。
  const sidecarEntry = assertComputerSidecarUnpacked(resourcesPath);
  if (driverPlatform === process.platform && archName(context) === process.arch) {
    smokeComputerSidecarImport(packagedExecutable(context, appBundle), sidecarEntry);
    console.log(
      '[pack] computer sidecar 自包含校验通过（Electron Node 模式从 app.asar.unpacked 加载入口）。',
    );
  } else {
    console.warn(
      `[pack] 跨平台构建（${driverPlatform}-${archName(context)}），已做 computer sidecar 静态自包含校验，` +
        '跳过真实加载冒烟；到目标平台按 docs/design/52-computer-use.md 的打包态验证步骤手工验证。',
    );
  }

  // D94 §10.2：Share Extension 的落位与一致性校验。
  if (dirName === 'darwin') {
    const appBundlePath = path.join(
      context.appOutDir,
      `${context.packager.appInfo.productFilename}.app`,
    );
    if (process.env.KEPCUP_SKIP_SHARE_EXTENSION === '1') {
      console.warn(
        '[pack] Share Extension 未构建（KEPCUP_SKIP_SHARE_EXTENSION=1，dist.mjs 按 appex 产物存在性设置）——产物不带系统分享入口。',
      );
    } else {
      // 基准组 id 来自构建脚本写的 group.json（TeamID 展开后的同一个值），
      // 不再读无人设置的 KEPCUP_SHARE_GROUP_ID env。
      const summary = assertShareExtension(
        appBundlePath,
        shareGroupIdFromProject(context.packager.projectDir),
      );
      console.log(
        `[pack] Share Extension 校验通过（${summary.bundleId}，${summary.extensionPoint}）。`,
      );
    }
    // P-B2：CuaDriver 是唯一 provider，必须随包（缺产物时 dist 前应已 fetch）。
    if (process.env.KEPCUP_SKIP_COMPUTER_USE === '1') {
      console.warn(
        '[pack] CuaDriver 未随包（KEPCUP_SKIP_COMPUTER_USE=1）——产物没有计算机操控能力。',
      );
    } else {
      assertCuaDriverBundle(resourcesPath, 'darwin', archName(context));
    }
    // 电源特权 helper 必须随包（docs/design/70-macos-power-helper.md）。
    assertPowerHelper(resourcesPath);
  } else {
    assertNoShareExtension(context.appOutDir);
    // 三端启用修订：win/linux 同样必须随包（运行时目录形态，无 codesign 校验）。
    if (process.env.KEPCUP_SKIP_COMPUTER_USE === '1') {
      console.warn(
        '[pack] CuaDriver 未随包（KEPCUP_SKIP_COMPUTER_USE=1）——产物没有计算机操控能力。',
      );
    } else {
      assertCuaDriverBundle(resourcesPath, dirName, archName(context));
    }
  }

  console.log(
    `[pack] afterPack 校验通过（${dirName}-${archName(context)}，无测试路径标记，无工作区包）。`,
  );
}

function afterSign(context) {
  if (platformDirName(context) !== 'darwin') return;
  const appBundlePath = path.join(
    context.appOutDir,
    `${context.packager.appInfo.productFilename}.app`,
  );
  const resourcesPath = path.join(appBundlePath, 'Contents', 'Resources');
  // 电源 helper：签完名后最终校验（TeamID / Identifier / 严格验证）。
  assertPowerHelperSignature(appBundlePath, resourcesPath);
  // P-B2：electron-builder 的签名步骤在 afterPack 之后。mac.signIgnore 负责不重签
  // CuaDriver.app；这里在签名后再校验一次最终产物（哈希 + 上游签名），防止
  // signIgnore 配置失效或后续步骤改写嵌套 bundle。
  if (process.env.KEPCUP_SKIP_COMPUTER_USE === '1') return;
  assertCuaDriverBundle(resourcesPath, 'darwin', archName(context));
}

module.exports = {
  beforePack,
  afterPack,
  afterSign,
  assertShareExtension,
  assertNoShareExtension,
  assertCuaDriverBundle,
  assertPowerHelper,
  assertPowerHelperSignature,
  readPlist,
  firstAppGroupFromEntitlements,
  shareGroupIdFromProject,
  ensureWslRootfsSource,
  FORBIDDEN_MARKERS,
  findForbiddenMarker,
  assertAsarContents,
  asarEntryMatches,
  requireElectronBuilderAsar,
  CODEMODE_RUNTIME_FILES,
  FORBIDDEN_WORKSPACE_PACKAGES,
  REQUIRED_RUNTIME_PACKAGES,
  FORBIDDEN_PACKAGES,
  assertQueryDriverUnpacked,
  smokeQueryDriver,
  assertComputerSidecarUnpacked,
  smokeComputerSidecarImport,
  COMPUTER_SIDECAR_OUTFILE,
  findSidecarUnresolvedImports,
  assertSelfContainedSidecarCode,
  platformDirName,
  PLATFORM_DIR_NAME,
};
