import js from '@eslint/js';
import svelte from 'eslint-plugin-svelte';
import tseslint from 'typescript-eslint';
import globals from 'globals';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/out/**',
      '**/.astro/**',
      '**/node_modules/**',
      '**/*.svelte-check/**',
      'docs/**',
      'resources/**',
      'playwright-report/**',
      'test-results/**',
      // D102 headless 服务端：web 构建产物（pack-server.mjs 生成）与打包暂存目录。
      'apps/server/web/**',
      'release-server/**',
      // D126 team server: web build artifact served from the package dir
      // (desktop render layer build). console 的源码在私有仓子目录里正常参与
      // lint；其构建产物 console/dist 由全局 **/dist/** 覆盖。
      'apps/team-server/web/**',
      // D122 手机原生壳:cap add 生成的原生工程(Java/Swift/ObjC,由 Xcode /
      // Android Studio 维护),web 构建产物与同步资产已被各自 .gitignore 覆盖。
      'apps/mobile/android/**',
      'apps/mobile/ios/**',
      // T11 收口：本机 web 构建产物（relay 托管的压缩 bundle）与 iOS archive
      // 里的资产副本——git 已忽略的生成物，与 apps/server/web 同类，不进 lint。
      'infra/cloudflare/relay/public/assets/**',
      'apps/mobile/release/**',
      'packages/core/src/**/migrations/**',
      // P12 rootfs build scripts: distro-side CI artifacts (CommonJS/bash by
      // contract, executed inside the image build — not app source).
      'apps/desktop/scripts/build-wsl-rootfs/**',
      // P13 packaging hook: electron-builder contract requires CommonJS
      // (module.exports = { beforePack, afterPack }) — build tooling, not app code.
      'apps/desktop/scripts/pack-hooks.cjs',
      // D105 computer sidecar bundle 静态守卫：与 pack-hooks 同为 CommonJS 构建
      // 工具链（afterPack 同步 require，不进应用产物）。
      'apps/desktop/scripts/computer-sidecar-bundle-guard.cjs',
      // P13 品牌图标/dev 壳补丁：generate-icons-electron.cjs 是 Electron 主进程
      // 脚本（.cjs 由 Electron 拉起），patch-dev-electron.cjs 用 PlistBuddy +
      // require('electron') 改 dev 壳 Info.plist——均为构建工具链，非应用代码。
      'apps/desktop/scripts/generate-icons-electron.cjs',
      'apps/desktop/scripts/patch-dev-electron.cjs',
      // D122 移动端图标渲染器：同款 Electron 拉起的 CommonJS 构建工具链。
      'apps/mobile/scripts/generate-icons-electron.cjs',
      // P-B2 computer-use orchestration smoke host: Electron main-process script
      // (package.json "type": "commonjs", launched as `<Electron> <directory>`).
      // CommonJS by contract — not app source.
      'apps/desktop/scripts/computer-orchestration-smoke-host/**',
      // D87 P3-0 spike: a standalone Electron main-process script (CommonJS, run by the electron
      // binary directly) kept for re-running the sandbox measurements on macOS / Windows.
      'apps/desktop/scripts/spikes/**',
      // poster-generator：随仓库打包的 parse5 7.3.0 产物（文件头注明 Do not edit by hand），第三方生成代码，不进 lint。
      'plugins/poster-generator/src/vendor/parse5.mjs',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...svelte.configs['flat/recommended'],
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: {
        ...globals.browser,
        ...globals.node,
        // Bundler-injected build-time constant (see
        // apps/desktop/src/main/build-constants.d.ts).
        __KEPCUP_TEST_HOOKS__: 'readonly',
        // D122 mobile home build-time constant (see apps/mobile/src/vite-env.d.ts).
        __KEPCUP_MOBILE_VERSION__: 'readonly',
        // D72 agent catalog release gates (apps/desktop/scripts/dist.mjs).
        __KEPCUP_AGENT_RELEASE_GATES__: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': ['error', { allow: ['warn', 'error'] }],
    },
  },
  {
    files: ['**/*.svelte'],
    languageOptions: {
      parserOptions: {
        parser: tseslint.parser,
        extraFileExtensions: ['.svelte'],
      },
    },
  },
  {
    // Svelte 5 rune modules: plain TypeScript, not Svelte template syntax.
    files: ['**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      parser: tseslint.parser,
    },
  },
  {
    files: [
      'scripts/**',
      'apps/desktop/scripts/**',
      'apps/mobile/scripts/**',
      'plugins/**/build.mjs',
      'plugins/**/scripts/**',
      '**/*.config.*',
      'packages/*/test/**',
    ],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // D102 headless 服务端：CLI / 服务端控制台输出就是产品面（二维码、配对链接、
    // 设备列表），与桌面「renderer 不许 console」的约束不同域。
    files: ['apps/server/src/**', 'apps/server/test/**'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // D126 team server：同 server——CLI 输出与服务端日志是产品面，不适用
    // 「renderer 不许 console」的约束。
    files: ['apps/team-server/server/src/**', 'apps/team-server/server/test/**'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // T10-B 管理台（D133）：对齐 apps/server 先例放开 no-console（新应用；
    // 服务端日志与运维排查输出不属于桌面 renderer 的约束域）。
    files: ['apps/team-server/console/src/**', 'apps/team-server/console/test/**'],
    rules: {
      'no-console': 'off',
    },
  },
  {
    // AI 内容举报 Worker（todo/ai-content-reporting.md §7.4 步骤 12 / §8）：
    // console.log 是这个 Worker 的结构化日志管线本身（只打 {reportId,status,
    // httpStatus} / {path,method,status} JSON 行，与 D102 服务端同域——服务端
    // 日志输出是产品面，不适用桌面 renderer 的约束）。verify.mjs 同理：冒烟
    // harness 的 PASS/FAIL 汇总打印就是它的输出本体。
    files: ['infra/cloudflare/reports/src/**', 'infra/cloudflare/reports/verify.mjs'],
    rules: {
      'no-console': 'off',
    },
  },
);
