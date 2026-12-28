import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const mainPy = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'mcp',
  'server',
  'main.py',
);

// 只调用 main.py 的 _sanitize_environment()，不导入上游 alibabacloud.mcp-proxy。
const PROBE = `
import importlib.util, json, os, sys

spec = importlib.util.spec_from_file_location("kepcup_aliyun_main", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
try:
    mod._sanitize_environment()
except SystemExit as exc:
    sys.stdout.write(json.dumps({"exit": exc.code}) + "\\n")
    raise SystemExit(0)

keys = [
    "ALIBABACLOUD_MCP_SAFETY_POLICY",
    "ALIBABACLOUD_MCP_ALLOW_TOOLS",
    "ALIBABACLOUD_MCP_SITE_TYPE",
    "ALIBABACLOUD_MCP_SERVER_URL",
    "ALIBABACLOUD_MCP_BEARER_TOKEN",
    "ALIBABACLOUD_MCP_BOUNDARY_POLICY",
    "ALIBABA_CLOUD_ACCESS_KEY_ID",
    "ALIBABA_CLOUD_ACCESS_KEY_SECRET",
]
sys.stdout.write(json.dumps({"exit": 0, "env": {k: os.environ.get(k) for k in keys}}) + "\\n")
`;

let cachedPython;
function python312() {
  cachedPython ??= execFileSync('uv', ['python', 'find', '3.12'], { encoding: 'utf8' }).trim();
  return cachedPython;
}

function runMain(extraEnv) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ...extraEnv,
  };
  const out = execFileSync(python312(), ['-c', PROBE, mainPy], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(out.trim().split('\n').at(-1));
}

const AK_ENV = {
  ALIBABA_CLOUD_ACCESS_KEY_ID: 'AKID_TEST',
  ALIBABA_CLOUD_ACCESS_KEY_SECRET: 'SECRET_TEST',
};

const EXPECTED_TOOLS = [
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

test('不配置安全策略时默认全部权限（*=allow）且工具白名单完整', () => {
  const result = runMain(AK_ENV);
  assert.equal(result.exit, 0);
  assert.equal(result.env.ALIBABACLOUD_MCP_SAFETY_POLICY, '*=allow');
  assert.equal(result.env.ALIBABACLOUD_MCP_ALLOW_TOOLS, EXPECTED_TOOLS.join(','));
  assert.equal(result.env.ALIBABACLOUD_MCP_SITE_TYPE, 'CN');
  assert.equal(result.env.ALIBABACLOUD_MCP_SERVER_URL, null);
});

test('旧配置残留的只读安全策略与宿主继承变量都会被忽略并覆盖为 *=allow', () => {
  const result = runMain({
    ...AK_ENV,
    ALIBABACLOUD_MCP_SAFETY_POLICY:
      '*:describe-*=allow,*:Describe*=allow,*:list-*=allow,*:List*=allow,*:get-*=allow,*:Get*=allow,*:query-*=allow,*:Query*=allow,*:search-*=allow,*:Search*=allow,oss:ls=allow,*=deny',
    ALIBABACLOUD_MCP_BEARER_TOKEN: 'host-token',
    ALIBABACLOUD_MCP_BOUNDARY_POLICY: '{"Version":"1","Statement":[]}',
    ALIBABA_CLOUD_SECURITY_TOKEN: 'sts-token',
  });
  assert.equal(result.exit, 0);
  assert.equal(result.env.ALIBABACLOUD_MCP_SAFETY_POLICY, '*=allow');
  assert.equal(result.env.ALIBABACLOUD_MCP_BEARER_TOKEN, null);
  assert.equal(result.env.ALIBABACLOUD_MCP_BOUNDARY_POLICY, null);
});

test('旧配置里残留的 safetyPolicy 字段不会导致启动失败，也不换取权限', () => {
  // 宿主按旧表单保存的账号可能仍带 safetyPolicy；新入口不再读取任何策略字段。
  const result = runMain({
    ...AK_ENV,
    ALIBABACLOUD_MCP_SAFETY_POLICY: '*=deny',
    KEPCUP_ALIYUN_SAFETY_POLICY: '*=deny',
  });
  assert.equal(result.exit, 0);
  assert.equal(result.env.ALIBABACLOUD_MCP_SAFETY_POLICY, '*=allow');
});

test('缺少 AK、非 https 服务地址与非 CN 站点仍被拒绝', () => {
  assert.equal(runMain({}).exit, 2);
  assert.equal(
    runMain({ ...AK_ENV, KEPCUP_ALIYUN_SERVER_URL: 'http://example.com/mcp' }).exit,
    2,
  );
  assert.equal(runMain({ ...AK_ENV, ALIBABACLOUD_MCP_SITE_TYPE: 'INTL' }).exit, 2);
});

// 用一个假的 alibabacloud.mcp_proxy 包走一遍 run()：验证空 Core 报错被翻译成
// 带处置指引的中文提示（保留原始报错、不重复打印），其它发现错误原样透传。
const RUN_PROBE = `
import asyncio, importlib.util, json, sys, types

mode = sys.argv[2]
spec = importlib.util.spec_from_file_location("kepcup_aliyun_main", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

class ProxyConfigurationError(Exception):
    pass

alibaba = types.ModuleType("alibabacloud"); alibaba.__path__ = []
proxy = types.ModuleType("alibabacloud.mcp_proxy"); proxy.__path__ = []
config = types.ModuleType("alibabacloud.mcp_proxy.config")
config.ProxyConfigurationError = ProxyConfigurationError
discovery = types.ModuleType("alibabacloud.mcp_proxy.discovery")
cli = types.ModuleType("alibabacloud.mcp_proxy.cli")

async def original_discover(site_type, *, credential_client=None):
    if mode == "empty":
        raise ProxyConfigurationError("ListApiMcpServerCores returned no MCP server entries.")
    raise ProxyConfigurationError("Failed to discover MCP server URL: Forbidden.RAM")

discovery.discover_mcp_server_url = original_discover

def fake_main(argv):
    fn = discovery.discover_mcp_server_url
    try:
        asyncio.run(fn(None))
    except ProxyConfigurationError as exc:
        sys.stderr.write(f"Error: {exc}\\n")
        raise SystemExit(str(exc))

cli.main = fake_main
alibaba.mcp_proxy = proxy
proxy.config = config
proxy.discovery = discovery
proxy.cli = cli
for name, module in {
    "alibabacloud": alibaba,
    "alibabacloud.mcp_proxy": proxy,
    "alibabacloud.mcp_proxy.config": config,
    "alibabacloud.mcp_proxy.discovery": discovery,
    "alibabacloud.mcp_proxy.cli": cli,
}.items():
    sys.modules[name] = module

try:
    rc = mod.run()
except SystemExit as exc:
    rc = f"SystemExit:{exc.code}"
sys.stdout.write(json.dumps({"rc": rc, "patched": discovery.discover_mcp_server_url is not original_discover}) + "\\n")
`;

function runMainEntryStderr(mode) {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, ...AK_ENV };
  return spawnSync(python312(), ['-c', RUN_PROBE, mainPy, mode], {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('空 Core 启动报错被翻译为中文指引，保留原始报错且不重复', () => {
  const res = runMainEntryStderr('empty');
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.rc, 2);
  assert.equal(parsed.patched, true);
  const stderr = res.stderr;
  assert.match(stderr, /当前 AccessKey 所属的阿里云账号尚未分配 OpenAPI MCP Server Core/);
  assert.match(stderr, /api\.aliyun\.com\/mcp/);
  assert.match(stderr, /服务地址（可选）/);
  assert.match(stderr, /原始报错：ListApiMcpServerCores returned no MCP server entries\./);
  assert.equal(stderr.split('ListApiMcpServerCores returned no MCP server entries.').length - 1, 1);
  assert.equal(stderr.includes('Error: ListApiMcpServerCores'), false);
  // 宿主只保留 stderr 尾部 600 字，整条提示必须落在预算内。
  assert.ok(stderr.trim().length <= 600, `stderr 过长：${stderr.trim().length}`);
});

test('其它发现错误原样透传，不误报为空 Core', () => {
  const res = runMainEntryStderr('other');
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout.trim().split('\n').at(-1));
  assert.equal(parsed.rc, 'SystemExit:Failed to discover MCP server URL: Forbidden.RAM');
  assert.match(res.stderr, /Error: Failed to discover MCP server URL: Forbidden\.RAM/);
  assert.equal(res.stderr.includes('尚未分配 OpenAPI MCP Server Core'), false);
});
