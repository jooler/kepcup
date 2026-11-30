"""KepCup 阿里云运维 MCPB 入口。

上游 `alibabacloud.mcp-proxy` 的 `main()` 默认解析 `sys.argv[1:]`；用
`uv run ... ${__dirname}/server/main.py` 启动时脚本路径不会进入 argv，但显式传入空列表
可以避免不同 uv / Python 版本把脚本参数带进 argparse。

这里还做宿主环境隔离：宿主的 stdio transport 会继承父进程环境，若 shell 里恰好 export
过 `ALIBABACLOUD_MCP_BEARER_TOKEN` / `TOKEN_COMMAND` / `SAFETY_POLICY` 等变量，会静默
改变插件的只读默认或绕过静态 AK。因此入口在导入上游包之前：
- 清掉除本插件受控键以外的 `ALIBABA_CLOUD_*` / `ALIBABACLOUD_MCP_*`；
- 强制只使用账号表单里的静态 AK；
- 校验 serverUrl 必须是 https 且不含 userinfo；
- 校验安全策略至少有一条 catch-all，缺失时追加 `*=deny`。
"""

from __future__ import annotations

import os
import re
import sys
from urllib.parse import urlsplit

DEFAULT_SAFETY_POLICY = (
    "*:describe-*=allow,*:Describe*=allow,*:list-*=allow,*:List*=allow,"
    "*:get-*=allow,*:Get*=allow,*:query-*=allow,*:Query*=allow,"
    "*:search-*=allow,*:Search*=allow,oss:ls=allow,*=deny"
)

# 默认只暴露发现 / 文档 / 受策略约束的 CLI 执行面。
# RunScript、RunIaC、GetPresignedUrl 可绕过 CLI 安全策略，v1 不暴露。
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
        "ALIBABACLOUD_MCP_SAFETY_POLICY",
        "ALIBABACLOUD_MCP_ALLOW_TOOLS",
        "ALIBABACLOUD_MCP_SERVER_URL",
    }
)
_CATCH_ALL = re.compile(r"(^|,)\s*\*=(allow|deny)\s*(,|$)")


def _warn(message: str) -> None:
    print(f"Warning: {message}", file=sys.stderr)


def _fail(message: str):
    print(f"Error: {message}", file=sys.stderr)
    raise SystemExit(2)


def _sanitize_environment() -> None:
    """Read user config, then strip inherited Alibaba/MCP environment overrides."""
    ak_id = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_ID", "").strip()
    ak_secret = os.environ.get("ALIBABA_CLOUD_ACCESS_KEY_SECRET", "").strip()
    site_type = (os.environ.get("ALIBABACLOUD_MCP_SITE_TYPE", "").strip().upper() or "CN")
    policy = os.environ.get("ALIBABACLOUD_MCP_SAFETY_POLICY", "").strip()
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
            "v1 仅支持中国站 CN；国际站 INTL 的上游安全策略端点未验证，暂不支持。"
            "如需 INTL，请等待后续版本。"
        )
    os.environ["ALIBABACLOUD_MCP_SITE_TYPE"] = site_type

    if not policy:
        policy = DEFAULT_SAFETY_POLICY
    if _CATCH_ALL.search(policy) is None:
        policy = f"{policy},*=deny"
        _warn("安全策略缺少 catch-all，已追加 ',*=deny' 以保证默认拒绝。")
    os.environ["ALIBABACLOUD_MCP_SAFETY_POLICY"] = policy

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



def run() -> int:
    _sanitize_environment()
    # Import after sanitization: the credential SDK caches several env values at import.
    from alibabacloud.mcp_proxy.cli import main as proxy_main

    return proxy_main([])


if __name__ == "__main__":
    raise SystemExit(run())
