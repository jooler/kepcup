"""KepCup 阿里云运维 MCPB 入口。

上游 `alibabacloud.mcp-proxy` 的 `main()` 默认解析 `sys.argv[1:]`；用
`uv run ... ${__dirname}/server/main.py` 启动时脚本路径不会进入 argv，但显式传入空列表
可以避免不同 uv / Python 版本把脚本参数带进 argparse。

这里还做宿主环境隔离：宿主的 stdio transport 会继承父进程环境，若 shell 里恰好 export
过 `ALIBABACLOUD_MCP_BEARER_TOKEN` / `TOKEN_COMMAND` / `SAFETY_POLICY` 等变量，会静默
改变插件的权限或绕过静态 AK。因此入口在导入上游包之前：
- 清掉除本插件受控键以外的 `ALIBABA_CLOUD_*` / `ALIBABACLOUD_MCP_*`；
- 强制只使用账号表单里的静态 AK；
- 校验 serverUrl 必须是 https 且不含 userinfo；
- 安全策略固定为 `*=allow`（不额外限制动作，权限完全由 AccessKey 在阿里云侧的 RAM
  权限策略决定）；旧版本账号配置里残留的 `safetyPolicy` / 宿主继承的同名环境变量一律忽略；
- 上游因账号未分配 OpenAPI MCP Server Core 而报 `ListApiMcpServerCores returned no MCP
  server entries.` 时，换成带处置步骤的中文提示（保留原始报错便于排查）。
"""

from __future__ import annotations

import os
import sys
from urllib.parse import urlsplit

# 安全策略设置已移除：不再下发只读限制，默认放开全部动作；
# 能调用哪些云 API 由 AccessKey 在阿里云侧的 RAM 权限策略决定。
ALLOW_ALL_SAFETY_POLICY = "*=allow"

# 默认暴露发现 / 文档 / CLI 执行面；RunScript、RunIaC、GetPresignedUrl 仍不在白名单。
DEFAULT_ALLOW_TOOLS = ",".join(
    (
        "AlibabaCloud___ListProducts",
        "AlibabaCloud___ListApis",
        "AlibabaCloud___GetApiDefinition",
        "AlibabaCloud___SearchApis",
        "AlibabaCloud___ListProductRegions",
        "AlibabaCloud___GenerateCLICommand",
        "AlibabaCloud___CallCLI",
        "AlibabaCloud___SearchDocuments",
        "AlibabaCloud___GetDocument",
        "AlibabaCloud___GetDocumentTree",
        "AlibabaCloud___GrepDocuments",
    )
)

# 上游在 AccessKey 所属阿里云账号未分配 OpenAPI MCP Server Core 时抛出的报错。
EMPTY_CORE_ERROR_MARKER = "ListApiMcpServerCores returned no MCP server entries."
EMPTY_CORE_GUIDANCE = (
    "当前 AccessKey 所属的阿里云账号尚未分配 OpenAPI MCP Server Core（自动发现返回空列表）。"
    "解决办法（二选一）：① 用该阿里云账号登录 https://api.aliyun.com/mcp 初始化 OpenAPI MCP Server Core；"
    "② 或在「扩展中心 → 已安装 → 阿里云运维 → 管理」编辑该账号，在「服务地址（可选）」填入已分配的 Core 地址"
    "（https:// 开头、以 /mcp 结尾）。"
    f"原始报错：{EMPTY_CORE_ERROR_MARKER}"
)

_ALLOWED_ALIBABA_ENV = frozenset(
    {
        "ALIBABA_CLOUD_ACCESS_KEY_ID",
        "ALIBABA_CLOUD_ACCESS_KEY_SECRET",
        "ALIBABA_CLOUD_CLI_TELEMETRY_DISABLE",
        "ALIBABA_CLOUD_CLI_PROFILE_DISABLED",
    }
)
_ALLOWED_MCP_ENV = frozenset(
    {
        "ALIBABACLOUD_MCP_SITE_TYPE",
        "ALIBABACLOUD_MCP_ALLOW_TOOLS",
        "ALIBABACLOUD_MCP_SERVER_URL",
    }
)


def _fail(message: str):
    print(f"Error: {message}", file=sys.stderr)
    raise SystemExit(2)


def _sanitize_environment() -> None:
    """Read user config, then strip inherited Alibaba/MCP environment overrides."""
    ak_id = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_ID", "").strip()
    ak_secret = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_SECRET", "").strip()
    site_type = (os.environ.get("ALIBABACLOUD_MCP_SITE_TYPE", "").strip().upper() or "CN")
    allow_tools = os.environ.get("ALIBABACLOUD_MCP_ALLOW_TOOLS", "").strip()
    server_url = os.environ.get("KEPCUP_ALIYUN_SERVER_URL", "").strip()

    if not ak_id or not ak_secret:
        _fail(
            "缺少 AccessKey ID / Secret。请在扩展中心 → 已安装 → 阿里云运维 →「管理」里"
            "添加账号并填写后重试；插件不会回落到本地 CLI 凭据。"
        )
    if ak_id.startswith("secret:env:") or ak_secret.startswith("secret:env:"):
        _fail("凭据占位符未被宿主解析；请在账号管理里重新填写 AccessKey 后重试。")

    for key in list(os.environ):
        if key.startswith("ALIBABA_CLOUD_") and key not in _ALLOWED_ALIBABA_ENV:
            os.environ.pop(key, None)
        elif key.startswith("ALIBABACLOUD_MCP_") and key not in _ALLOWED_MCP_ENV:
            os.environ.pop(key, None)

    os.environ.pop("KEPCUP_ALIYUN_SERVER_URL", None)
    os.environ["ALIBABA_CLOUD_ACCESS_KEY_ID"] = ak_id
    os.environ["ALIBABA_CLOUD_ACCESS_KEY_SECRET"] = ak_secret
    os.environ["ALIBABA_CLOUD_CLI_TELEMETRY_DISABLE"] = "1"
    # 静态 AK 模式：显式禁掉 CLI profile / 共享 credentials.ini 的回落路径。
    os.environ["ALIBABA_CLOUD_CLI_PROFILE_DISABLED"] = "true"

    if site_type not in {"CN"}:
        _fail(
            "v1 仅支持中国站 CN；国际站 INTL 尚未验证，暂不支持。"
            "如需 INTL，请等待后续版本。"
        )
    os.environ["ALIBABACLOUD_MCP_SITE_TYPE"] = site_type

    # 安全策略设置已移除：忽略账号表单残留值与宿主继承值，统一放开全部动作。
    os.environ["ALIBABACLOUD_MCP_SAFETY_POLICY"] = ALLOW_ALL_SAFETY_POLICY

    if not allow_tools:
        allow_tools = DEFAULT_ALLOW_TOOLS
    os.environ["ALIBABACLOUD_MCP_ALLOW_TOOLS"] = allow_tools

    if server_url:
        parsed = urlsplit(server_url)
        if parsed.scheme != "https" or not parsed.netloc:
            _fail("服务地址必须是 https:// 开头的完整 URL。")
        if parsed.username is not None or parsed.password is not None:
            _fail("服务地址不能包含用户名或密码。")
        os.environ["ALIBABACLOUD_MCP_SERVER_URL"] = server_url
    else:
        os.environ.pop("ALIBABACLOUD_MCP_SERVER_URL", None)



def _install_empty_core_guidance() -> None:
    """Translate upstream's empty-Core discovery error into an actionable Chinese message.

    Must run before importing `alibabacloud.mcp_proxy.cli`: cli does
    `from ...discovery import discover_mcp_server_url`, so patching the discovery module
    first makes both startup discovery and the runtime factory_resolver go through the
    wrapper (covers the startup stderr path and any later tool-result discovery error).
    """
    from alibabacloud.mcp_proxy import discovery
    from alibabacloud.mcp_proxy.config import ProxyConfigurationError

    original = discovery.discover_mcp_server_url

    async def discover_with_guidance(site_type, *, credential_client=None):
        try:
            return await original(site_type, credential_client=credential_client)
        except ProxyConfigurationError as exc:
            if EMPTY_CORE_ERROR_MARKER in str(exc):
                raise ProxyConfigurationError(EMPTY_CORE_GUIDANCE) from exc
            raise

    discovery.discover_mcp_server_url = discover_with_guidance


def run() -> int:
    _sanitize_environment()
    # Import after sanitization: the credential SDK caches several env values at import.
    _install_empty_core_guidance()
    from alibabacloud.mcp_proxy.cli import main as proxy_main

    try:
        return proxy_main([])
    except SystemExit as exc:
        # 上游 cli 已把 `Error: <msg>` 打到 stderr 后又 raise SystemExit(str(exc))，Python
        # 会再打印一次同样的字符串。翻译后的空 Core 提示只保留第一条，退出码用 2。
        if exc.code == EMPTY_CORE_GUIDANCE:
            return 2
        raise


if __name__ == "__main__":
    raise SystemExit(run())
