#!/usr/bin/env node
/**
 * 构建阿里云运维 MCPB（plugins/mcp-aliyun-ops/mcp/aliyun.mcpb）：
 *
 *   node plugins/mcp-aliyun-ops/build.mjs
 *
 * 设计要点：宿主当前 MCP 连接超时只有 15 秒，而从 PyPI 冷装依赖需要约 2 分钟。
 * 因此运行时不在线安装，而是从随包携带的 wheelhouse（离线 find-links）安装固定
 * Python 3.12 的依赖：
 *
 * 1. 校验 uv.lock / requirements.txt / MCPB 清单（工具面、敏感字段、离线参数）；
 * 2. 按 uv.lock 的 wheel URL + sha256 下载六个平台（mac arm64/x64、linux glibc
 *    x64/arm64、win x64/arm64）的 cp312/abi3/py3-none-any wheel 到 .wheelhouse-cache；
 *    纯 Python 包只保留一份；原生扩展按目标平台选兼容 wheel；缺任何一个目标直接失败；
 * 3. 补上 alibabacloud-tea 的 sdist 与 setuptools（源码包构建所需）；
 * 4. 固定 mtime 后用系统 zip（-X、无目录条目、wheel 不再压缩）打包；
 * 5. 先写临时文件，连续构建两次并比对 sha256，成功后原子替换 `mcp/aliyun.mcpb`。
 *
 * 首次构建需要网络下载约 60 MB wheel（默认清华镜像，可按 uv.lock sha256 校验）；
 * 之后复用 .wheelhouse-cache。`.wheelhouse-cache/`、`.venv/`、`__pycache__/` 永远
 * 不进包 / 不提交。
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const mcpDir = path.join(pluginDir, 'mcp');
const output = path.join(mcpDir, 'aliyun.mcpb');
const tempOutput = path.join(mcpDir, '.aliyun.mcpb.tmp');
const buildDir = path.join(pluginDir, '.build-aliyun');
const cacheDir = path.join(pluginDir, '.wheelhouse-cache');
const wheelsDir = path.join(buildDir, 'wheels');
const licenseSource = path.join(pluginDir, 'LICENSES', 'Apache-2.0.txt');
const licenseEntry = 'LICENSES/Apache-2.0.txt';

const FILES = [
  'manifest.json',
  'pyproject.toml',
  'requirements.txt',
  'server/main.py',
  'server/launcher.mjs',
  'uv.lock',
];
const FIXED_MTIME = Math.floor(Date.parse('2026-01-01T00:00:00Z') / 1000);
const TEA_SDIST_NAME = 'alibabacloud-tea-0.4.3.tar.gz';
const ALLOW_ALL_POLICY = '*=allow';
const ALLOWED_TOOLS = [
  'AlibabaCloud___ListProducts',
  'AlibabaCloud___ListApis',
  'AlibabaCloud___GetApiDefinition',
  'AlibabaCloud___SearchApis',
  'AlibabaCloud___ListProductRegions',
  'AlibabaCloud___GenerateCLICommand',
  'AlibabaCloud___CallCLI',
  'AlibabaCloud___SearchDocuments',
  'AlibabaCloud___GetDocument',
  'AlibabaCloud___GetDocumentTree',
  'AlibabaCloud___GrepDocuments',
];
const DANGEROUS_ENV_KEYS = [
  'ALIBABACLOUD_MCP_BEARER_TOKEN',
  'ALIBABACLOUD_MCP_TOKEN_COMMAND',
  'ALIBABACLOUD_MCP_BOUNDARY_POLICY',
  'ALIBABACLOUD_MCP_SAFETY_POLICY',
  'ALIBABACLOUD_MCP_DEBUG',
  'ALIBABACLOUD_MCP_LOG_FILE',
  'ALIBABACLOUD_MCP_IMS_ENDPOINT',
  'ALIBABACLOUD_MCP_CLIENT_ID',
  'ALIBABACLOUD_MCP_SCOPE',
  'ALIBABACLOUD_MCP_CONNECT_TIMEOUT',
  'ALIBABACLOUD_MCP_READ_TIMEOUT',
  'ALIBABACLOUD_MCP_RETRY_MAX_ATTEMPTS',
  'ALIBABACLOUD_MCP_RETRY_BASE_SECONDS',
  'ALIBABACLOUD_MCP_RETRY_MAX_SECONDS',
  'ALIBABACLOUD_MCP_REFRESH_SKEW_SECONDS',
  'ALIBABA_CLOUD_SECURITY_TOKEN',
  'ALIBABA_CLOUD_CREDENTIALS_URI',
  'ALIBABA_CLOUD_CREDENTIALS_FILE',
  'ALIBABA_CLOUD_ECS_METADATA',
  'ALIBABA_CLOUD_OIDC_PROVIDER_ARN',
  'ALIBABA_CLOUD_OIDC_TOKEN_FILE',
  'ALIBABA_CLOUD_ROLE_ARN',
  'ALIBABA_CLOUD_ROLE_SESSION_NAME',
];
// 构建期 wheel 下载源：PyPI 官方文件主机在国内可能很慢；默认走清华镜像，
// 每个文件仍按 uv.lock 的 sha256 校验。可用 KEPCUP_PYPI_MIRROR 覆盖。
const PYPI_MIRROR = (process.env.KEPCUP_PYPI_MIRROR ?? 'https://pypi.tuna.tsinghua.edu.cn').replace(
  /\/$/,
  '',
);

function mirrorUrl(url) {
  const parsed = new URL(url);
  if (parsed.hostname !== 'files.pythonhosted.org') return url;
  return `${PYPI_MIRROR}${parsed.pathname}`;
}

// 构建 alibabacloud-tea（lock 里只有 sdist）所需的构建依赖；固定版本 + 哈希。
const SETUPTOOLS = {
  filename: 'setuptools-82.0.1-py3-none-any.whl',
  url: 'https://files.pythonhosted.org/packages/9d/76/f789f7a86709c6b087c5a2f52f911838cad707cc613162401badc665acfe/setuptools-82.0.1-py3-none-any.whl',
  sha256: 'a59e362652f08dcd477c78bb6e7bd9d80a7995bc73ce773050228a348ce2e5bb',
  size: 1_006_223,
};

// 只匹配 manylinux（glibc）；musllinux 明确不支持，避免把 musl wheel 装进 glibc 目标。
const TARGETS = [
  ['mac-arm64', /(macosx_.*_(arm64|universal2))\.whl$/],
  ['mac-x64', /(macosx_.*_(x86_64|universal2))\.whl$/],
  ['linux-x64', /manylinux.*_x86_64\.whl$/],
  ['linux-arm64', /manylinux.*_aarch64\.whl$/],
  ['win-x64', /win_amd64\.whl$/],
  ['win-arm64', /win_arm64\.whl$/],
];

// 这些包带原生扩展，优先选平台轮子；其余包若有 py3-none-any 轮子就用纯 Python
// 轮子（体积小、跨平台），避免把六个平台的同一份纯轮子重复携带。
const FORCE_PLATFORM = new Set(['aiohttp', 'cffi', 'cryptography', 'pydantic-core', 'pywin32']);
const WINDOWS_ONLY = new Set(['pywin32']);

function fail(message) {
  throw new Error(message);
}

function read(relative) {
  return readFileSync(path.join(mcpDir, relative), 'utf8');
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function normalizeRequirements(text) {
  return [
    ...new Set(
      text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith('#')),
    ),
  ]
    .sort()
    .join('\n');
}

function parseLock(text) {
  const blocks = text.split('[[package]]').slice(1);
  const packages = [];
  for (const block of blocks) {
    const name = /name = "([^"]+)"/.exec(block)?.[1];
    if (name === undefined) continue;
    const wheelUrls = [];
    for (const match of block.matchAll(
      /\{ url = "([^"]+)", hash = "sha256:([0-9a-f]+)", size = (\d+)/g,
    )) {
      wheelUrls.push({ url: match[1], sha256: match[2], size: Number(match[3]) });
    }
    const sdistMatch = /sdist = \{ url = "([^"]+)", hash = "sha256:([0-9a-f]+)", size = (\d+)/.exec(
      block,
    );
    packages.push({
      name,
      files: wheelUrls,
      sdist:
        sdistMatch === null
          ? null
          : { url: sdistMatch[1], sha256: sdistMatch[2], size: Number(sdistMatch[3]) },
    });
  }
  return packages;
}

function manylinuxScore(filename) {
  if (filename.includes('musllinux')) return -1;
  const match = /manylinux_(\d+)_(\d+)/.exec(filename);
  if (match !== null) {
    const major = Number(match[1]);
    const minor = Number(match[2]);
    if (major !== 2) return -1;
    const glibc = minor;
    if (glibc <= 5) return 50;
    if (glibc <= 12) return 48;
    if (glibc <= 17) return 46;
    if (glibc <= 24) return 42;
    if (glibc <= 28) return 36;
    return Math.max(10, 36 - (glibc - 28));
  }
  if (filename.includes('manylinux1')) return 50;
  if (filename.includes('manylinux2010')) return 48;
  if (filename.includes('manylinux2014')) return 46;
  return -1;
}

/**
 * 只接受普通 CPython 3.12 / abi3（<=3.12）与目标平台 tag；拒绝 free-threaded
 * (`cp312t`/`abi3t`)、PyPy、musllinux、CPython 3.13+。分数越高越优先。
 */
export function wheelScore(filename, target) {
  if (filename.includes('-pp')) return -1;
  if (/cp\d+t/.test(filename) || filename.includes('abi3t')) return -1;
  if (filename.includes('cp313') || filename.includes('cp314') || filename.includes('cp315')) {
    return -1;
  }

  let score = 0;
  if (filename.includes('cp312')) score += 100;
  else if (filename.includes('cp311-abi3')) score += 90;
  else if (filename.includes('cp310-abi3')) score += 80;
  else if (filename.includes('cp39-abi3')) score += 70;
  else if (filename.includes('cp37-abi3')) score += 60;
  else return -1;

  if (target === 'mac-arm64' || target === 'mac-x64') {
    const deployment = /macosx_(\d+)_(\d+)_/.exec(filename);
    if (deployment !== null) {
      const major = Number(deployment[1]);
      const minor = Number(deployment[2]);
      if (major === 10) score += Math.max(0, 20 - minor);
      else if (major === 11) score += 5;
      else score += Math.max(0, 5 - (major - 11) * 2);
    }
    if (target === 'mac-arm64') {
      if (filename.includes('_arm64')) score += 40;
      else if (filename.includes('universal2')) score += 20;
      else return -1;
    } else if (filename.includes('_x86_64')) score += 40;
    else if (filename.includes('universal2')) score += 20;
    else return -1;
  } else if (target === 'linux-x64' || target === 'linux-arm64') {
    const linuxScore = manylinuxScore(filename);
    if (linuxScore < 0) return -1;
    score += linuxScore;
  } else if (target === 'win-x64') {
    if (!filename.includes('win_amd64')) return -1;
    score += 30;
  } else if (target === 'win-arm64') {
    if (!filename.includes('win_arm64')) return -1;
    score += 30;
  } else {
    return -1;
  }
  return score;
}

export function pickWheel(files, target, pattern) {
  let best = null;
  let bestScore = -1;
  for (const file of files) {
    const filename = file.url.slice(file.url.lastIndexOf('/') + 1);
    if (!filename.endsWith('.whl') || !pattern.test(filename)) continue;
    const score = wheelScore(filename, target);
    if (score > bestScore || (score === bestScore && best !== null && filename > best.filename)) {
      best = { ...file, filename };
      bestScore = score;
    }
  }
  return best;
}

export function expectedWheelhouse(lockText) {
  const packages = parseLock(lockText);
  const selected = new Map();
  for (const pkg of packages) {
    if (pkg.name === 'kepcup-aliyun-ops-mcp' || pkg.name === 'alibabacloud-tea') continue;
    const wheels = pkg.files.filter((file) => file.url.endsWith('.whl'));
    const pure = wheels
      .map((file) => ({ ...file, filename: file.url.slice(file.url.lastIndexOf('/') + 1) }))
      .filter((file) => /-py[23][^/]*none-any\.whl$/.test(file.filename));
    if (pure.length > 0 && !FORCE_PLATFORM.has(pkg.name)) {
      for (const file of pure) selected.set(file.filename, file);
      continue;
    }
    for (const [target, pattern] of TARGETS) {
      if (WINDOWS_ONLY.has(pkg.name) && !target.startsWith('win-')) continue;
      const file = pickWheel(wheels, target, pattern);
      if (file === null) {
        fail(
          `uv.lock 中 ${pkg.name} 缺少 ${target} 兼容 wheel；` +
            '拒绝生成会在用户机器上装不上的坏包（source-only 包需要先登记/预构建）',
        );
      }
      selected.set(file.filename, file);
    }
  }

  const tea = packages.find((pkg) => pkg.name === 'alibabacloud-tea');
  if (tea?.sdist === null || tea?.sdist === undefined) {
    fail('uv.lock 里缺 alibabacloud-tea 的 sdist');
  }
  const teaFilename = tea.sdist.url.slice(tea.sdist.url.lastIndexOf('/') + 1);
  if (teaFilename !== TEA_SDIST_NAME) {
    fail(`alibabacloud-tea sdist 文件名变了：${teaFilename}`);
  }
  selected.set(TEA_SDIST_NAME, { filename: TEA_SDIST_NAME, ...tea.sdist });
  selected.set(SETUPTOOLS.filename, SETUPTOOLS);
  return [...selected.values()].sort((a, b) => a.filename.localeCompare(b.filename));
}

export function verifyInputs() {
  for (const relative of FILES) {
    if (!existsSync(path.join(mcpDir, relative))) {
      fail(`缺少 mcp/${relative}——先生成 uv.lock / requirements.txt，再重新构建`);
    }
  }
  if (!existsSync(licenseSource)) fail(`缺少 ${licenseEntry}`);

  const pyproject = read('pyproject.toml');
  if (!pyproject.includes('"alibabacloud.mcp-proxy==0.2.17"')) {
    fail('mcp/pyproject.toml 必须固定 alibabacloud.mcp-proxy==0.2.17');
  }
  if (!pyproject.includes('requires-python = ">=3.12,<3.13"')) {
    fail('mcp/pyproject.toml 必须固定 Python 3.12（>=3.12,<3.13）');
  }

  const lock = read('uv.lock');
  if (!lock.includes('name = "alibabacloud-mcp-proxy"') || !lock.includes('version = "0.2.17"')) {
    fail('mcp/uv.lock 未锁定 alibabacloud-mcp-proxy 0.2.17');
  }
  if (!lock.includes('specifier = "==0.2.17"')) {
    fail('mcp/uv.lock 的 requires-dist 没有固定 ==0.2.17');
  }
  if (!lock.includes('requires-python = "==3.12.*"')) {
    fail('mcp/uv.lock 的 requires-python 必须固定为 ==3.12.*');
  }

  const requirements = read('requirements.txt');
  if (!requirements.includes('alibabacloud-mcp-proxy==0.2.17')) {
    fail('mcp/requirements.txt 未固定 alibabacloud-mcp-proxy==0.2.17');
  }
  const exported = execFileSync(
    'uv',
    ['export', '--frozen', '--format', 'requirements-txt', '--no-hashes', '--no-emit-project'],
    { cwd: mcpDir, encoding: 'utf8' },
  );
  if (normalizeRequirements(exported) !== normalizeRequirements(requirements)) {
    fail('mcp/requirements.txt 与 uv.lock 不一致——重新运行 uv export 后再构建');
  }

  const manifest = JSON.parse(read('manifest.json'));
  const plugin = JSON.parse(readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
  if (manifest.version !== plugin.version) {
    fail(
      `manifest.version (${manifest.version}) 必须与 plugin.json version (${plugin.version}) 一致`,
    );
  }
  if (!Array.isArray(plugin.instances) || !plugin.instances.includes('mcp')) {
    fail("plugin.json 必须声明 instances: ['mcp']（每个账号一个实例）");
  }
  const contribution = plugin.contributions?.mcp?.[0];
  if (contribution?.kind !== 'mcpb') fail('plugin.json 的 mcp 贡献必须是内嵌 mcpb 模版');
  if (contribution.file !== 'mcp/aliyun.mcpb') {
    fail('plugin.json 的 mcp 贡献必须指向 mcp/aliyun.mcpb');
  }
  const instanceFields = contribution.instanceFields ?? [];
  const instanceKeys = new Set();
  for (const field of instanceFields) {
    if (['label', 'url'].includes(field.key)) fail(`instanceFields 不能使用内置键 ${field.key}`);
    if (instanceKeys.has(field.key)) fail(`instanceFields 字段重复：${field.key}`);
    instanceKeys.add(field.key);
  }
  for (const [key, field] of Object.entries(manifest.user_config ?? {})) {
    const mirrored = instanceFields.find((entry) => entry.key === key);
    if (mirrored === undefined) fail(`instanceFields 必须镜像 user_config.${key}（账号表单字段）`);
    if (mirrored.type !== field.type) fail(`instanceFields.${key}.type 必须与 user_config 一致`);
    if (field.required && mirrored.required !== true && field.default === undefined) {
      fail(`instanceFields.${key} 必须 required（user_config 必填且无默认值）`);
    }
    if (Boolean(mirrored.sensitive) !== Boolean(field.sensitive)) {
      fail(`instanceFields.${key}.sensitive 必须与 user_config 一致`);
    }
  }
  if (!instanceKeys.has('note')) fail('instanceFields 必须提供 note（账号备注）');
  if (manifest.manifest_version !== '0.3') fail('manifest.json 必须是 MCPB v0.3 清单');
  if (manifest.name !== 'kepcup-aliyun-ops') fail('manifest.name 必须是 kepcup-aliyun-ops');
  if (manifest.server?.type !== 'node')
    fail('manifest.server.type 必须是 node（launcher 解析 uv/Python）');
  if (manifest.server?.entry_point !== 'server/launcher.mjs') {
    fail('manifest.server.entry_point 必须是 server/launcher.mjs');
  }

  const args = manifest.server?.mcp_config?.args ?? [];
  if (args.length !== 1 || args[0] !== '${__dirname}/server/launcher.mjs') {
    fail('manifest.server.mcp_config.args 必须是 ["${__dirname}/server/launcher.mjs"]');
  }

  const env = manifest.server?.mcp_config?.env ?? {};
  const expectedEnv = {
    ALIBABA_CLOUD_ACCESS_KEY_ID: '${user_config.accessKeyId}',
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: '${user_config.accessKeySecret}',
    ALIBABACLOUD_MCP_SITE_TYPE: '${user_config.siteType}',
    ALIBABACLOUD_MCP_ALLOW_TOOLS: ALLOWED_TOOLS.join(','),
    ALIBABACLOUD_MCP_SERVER_URL: '',
    KEPCUP_ALIYUN_SERVER_URL: '${user_config.serverUrl}',
    ALIBABA_CLOUD_CLI_TELEMETRY_DISABLE: '1',
    ALIBABA_CLOUD_CLI_PROFILE_DISABLED: 'true',
    UV_PYTHON_DOWNLOADS: 'never',
  };
  for (const [key, value] of Object.entries(expectedEnv)) {
    if (env[key] !== value) fail(`manifest env.${key} 必须是 ${JSON.stringify(value)}`);
  }
  if (env.UV_PYTHON_INSTALL_DIR !== undefined) {
    fail('manifest 不能设置 UV_PYTHON_INSTALL_DIR；由 launcher 按 KepCup 工具链是否存在决定');
  }
  for (const key of DANGEROUS_ENV_KEYS) {
    if (env[key] !== '') fail(`manifest env.${key} 必须显式清空（防止继承宿主值）`);
  }

  const overrides = manifest.server?.mcp_config?.platform_overrides ?? {};
  if (Object.keys(overrides).length > 0) {
    fail('manifest 不再需要 platform_overrides；Python 解析由 launcher 负责');
  }

  const exposed = env.ALIBABACLOUD_MCP_ALLOW_TOOLS.split(',');
  if (exposed.length !== ALLOWED_TOOLS.length || new Set(exposed).size !== exposed.length) {
    fail('工具白名单必须与 build.mjs 的 ALLOWED_TOOLS 完全一致且无重复');
  }
  for (const tool of ALLOWED_TOOLS) {
    if (!exposed.includes(tool)) fail(`工具白名单缺少 ${tool}`);
  }
  for (const forbidden of [
    'AlibabaCloud___RunScript',
    'AlibabaCloud___RunIaC',
    'AlibabaCloud___GetPresignedUrl',
  ]) {
    if (exposed.includes(forbidden)) fail(`工具白名单不允许暴露 ${forbidden}`);
  }

  const fields = manifest.user_config ?? {};
  if (fields.accessKeyId?.sensitive !== true || fields.accessKeyId?.required !== true) {
    fail('user_config.accessKeyId 必须 required + sensitive（更新留空保留）');
  }
  if (fields.accessKeySecret?.sensitive !== true || fields.accessKeySecret?.required !== true) {
    fail('user_config.accessKeySecret 必须 required + sensitive');
  }
  if (fields.siteType?.required !== true || fields.siteType?.default !== 'CN') {
    fail('user_config.siteType 必须 required=true、default=CN');
  }
  if (!String(fields.siteType.description ?? '').includes('仅支持中国站')) {
    fail('user_config.siteType 必须明确 v1 仅支持中国站');
  }
  if (fields.safetyPolicy !== undefined) {
    fail('user_config 不能再提供 safetyPolicy（安全策略设置已移除）');
  }
  if (instanceKeys.has('safetyPolicy')) {
    fail('instanceFields 不能再包含 safetyPolicy（安全策略设置已移除）');
  }
  if (fields.serverUrl?.required !== false) fail('user_config.serverUrl 必须是 optional');
  if (!String(fields.serverUrl.description ?? '').includes('同一阿里云主账号下的 AccessKey 共用')) {
    fail('user_config.serverUrl 必须说明 MCP Server Core 是账号级资源（同一阿里云主账号共用）');
  }
  if (fields.region !== undefined) fail('region 配置无效（上游代理不读取），必须移除');

  const platforms = [...(manifest.compatibility?.platforms ?? [])].sort();
  if (platforms.join(',') !== 'darwin,linux,win32') {
    fail('compatibility.platforms 必须覆盖 darwin / linux / win32');
  }

  const entry = read('server/main.py');
  if (!entry.includes('proxy_main([])')) {
    fail('server/main.py 必须调用 proxy_main([])');
  }
  const launcher = read('server/launcher.mjs');
  for (const fragment of [
    "['python', 'find', '3.12']",
    'UV_PYTHON_INSTALL_DIR',
    'UV_PYTHON_DOWNLOADS',
    '--find-links',
    'requirements.txt',
    'main.py',
  ]) {
    if (!launcher.includes(fragment)) fail(`server/launcher.mjs 缺少运行时解析片段：${fragment}`);
  }
  if (!entry.includes('ALLOW_ALL_SAFETY_POLICY') || !entry.includes('DEFAULT_ALLOW_TOOLS')) {
    fail('server/main.py 必须保留默认安全策略与工具白名单');
  }
  for (const tool of ALLOWED_TOOLS) {
    if (!entry.includes(tool)) fail(`server/main.py 默认白名单缺少 ${tool}`);
  }
  for (const fragment of [
    ALLOW_ALL_POLICY,
    'urlsplit',
    'https',
    'v1 仅支持中国站',
    'ListApiMcpServerCores returned no MCP server entries.',
    'api.aliyun.com/mcp',
    '_install_empty_core_guidance',
  ]) {
    if (!entry.includes(fragment)) fail(`server/main.py 缺少安全校验或空 Core 指引片段：${fragment}`);
  }
  for (const forbidden of [
    '*:describe-*=allow',
    '*=deny',
    '_CATCH_ALL',
    'DEFAULT_SAFETY_POLICY',
  ]) {
    if (entry.includes(forbidden)) {
      fail(`server/main.py 不能再包含旧只读安全策略片段：${forbidden}`);
    }
  }
}

async function ensureCache(entries) {
  mkdirSync(cacheDir, { recursive: true });
  const missing = entries.filter((entry) => {
    const file = path.join(cacheDir, entry.filename);
    if (!existsSync(file)) return true;
    return sha256(readFileSync(file)) !== entry.sha256;
  });

  console.log(`wheelhouse: ${entries.length} 个文件，需下载 ${missing.length} 个`);
  let completed = 0;
  const queue = [...missing];
  const workers = Array.from({ length: 8 }, async () => {
    while (queue.length > 0) {
      const entry = queue.shift();
      if (entry === undefined) return;
      let lastError;
      let buffer;
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const url = attempt % 2 === 1 ? mirrorUrl(entry.url) : entry.url;
        try {
          const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          buffer = Buffer.from(await response.arrayBuffer());
          break;
        } catch (error) {
          lastError = error;
          if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 500 * attempt));
        }
      }
      if (buffer === undefined) {
        fail(
          `下载 ${entry.filename} 失败：${lastError instanceof Error ? lastError.message : lastError}`,
        );
      }
      if (buffer.length !== entry.size) {
        fail(`下载 ${entry.filename} 大小不符：${buffer.length} != ${entry.size}`);
      }
      const actual = sha256(buffer);
      if (actual !== entry.sha256) {
        fail(`下载 ${entry.filename} 哈希不符：${actual} != ${entry.sha256}`);
      }
      writeFileSync(path.join(cacheDir, entry.filename), buffer);
      completed += 1;
      if (completed % 10 === 0 || completed === missing.length) {
        console.log(`  ${completed}/${missing.length}`);
      }
    }
  });
  await Promise.all(workers);

  for (const entry of entries) {
    const file = path.join(cacheDir, entry.filename);
    if (sha256(readFileSync(file)) !== entry.sha256) {
      fail(`缓存文件哈希不符：${entry.filename}`);
    }
  }
  return entries.map((entry) => path.join(cacheDir, entry.filename));
}

function prepareBuildDir(wheelFiles) {
  rmSync(buildDir, { recursive: true, force: true });
  mkdirSync(path.join(buildDir, 'server'), { recursive: true });
  mkdirSync(path.join(buildDir, 'LICENSES'), { recursive: true });
  mkdirSync(wheelsDir, { recursive: true });
  for (const relative of FILES) {
    copyFileSync(path.join(mcpDir, relative), path.join(buildDir, relative));
  }
  for (const wheel of wheelFiles) {
    copyFileSync(wheel, path.join(wheelsDir, path.basename(wheel)));
  }
  copyFileSync(licenseSource, path.join(buildDir, licenseEntry));
  for (const relative of [...FILES, licenseEntry]) {
    utimesSync(path.join(buildDir, relative), FIXED_MTIME, FIXED_MTIME);
  }
  for (const wheel of wheelFiles) {
    utimesSync(path.join(wheelsDir, path.basename(wheel)), FIXED_MTIME, FIXED_MTIME);
  }
  for (const dir of [
    buildDir,
    path.join(buildDir, 'server'),
    path.join(buildDir, 'LICENSES'),
    wheelsDir,
  ]) {
    utimesSync(dir, FIXED_MTIME, FIXED_MTIME);
  }
}

function entriesOf(wheelFiles) {
  return [
    ...FILES.slice().sort(),
    licenseEntry,
    ...wheelFiles.map((wheel) => `wheels/${path.basename(wheel)}`).sort(),
  ];
}

function zipTo(target, wheelFiles) {
  rmSync(target, { force: true });
  execFileSync(
    'zip',
    ['-r', '-X', '-D', '-q', '-n', '.whl:.tar.gz', target, ...entriesOf(wheelFiles)],
    {
      cwd: buildDir,
      stdio: 'inherit',
      env: { ...process.env, TZ: 'UTC' },
    },
  );
  return sha256(readFileSync(target));
}

async function mainBuild() {
  try {
    verifyInputs();

    console.log(`uv: ${execFileSync('uv', ['--version'], { encoding: 'utf8' }).trim()}`);
    // lock 与 pyproject 必须一致；--check 不会改写 lock。
    execFileSync('uv', ['lock', '--check', '--directory', mcpDir], { stdio: 'inherit' });

    const expected = expectedWheelhouse(read('uv.lock'));
    const wheelFiles = await ensureCache(expected);
    prepareBuildDir(wheelFiles);

    const first = zipTo(tempOutput, wheelFiles);
    const checkFile = path.join(buildDir, 'reproducibility.check.zip');
    const second = zipTo(checkFile, wheelFiles);
    if (first !== second) {
      fail(`产物不可复现：两次构建 sha256 不同（${first} vs ${second}）`);
    }
    renameSync(tempOutput, output);

    const bytes = statSync(output).size;
    console.log(`\naliyun.mcpb 构建完成：${output}`);
    console.log(`  sha256: ${sha256(readFileSync(output))}`);
    console.log(`  size:   ${(bytes / 1024 / 1024).toFixed(1)} MB`);
    console.log(
      `  entries: ${FILES.length + 1} 个元数据/入口/许可文件 + ${wheelFiles.length} 个 wheel/sdist`,
    );
  } finally {
    rmSync(tempOutput, { force: true });
    rmSync(buildDir, { recursive: true, force: true });
  }
}

const invoked = process.argv[1] === undefined ? '' : path.resolve(process.argv[1]);
const isMain = invoked === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  await mainBuild();
}
