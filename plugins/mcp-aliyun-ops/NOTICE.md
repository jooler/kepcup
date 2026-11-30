# 来源与许可说明（NOTICE）

## 上游

本插件的 MCPB 包含一个极小入口、MCPB 清单、`pyproject.toml` / `uv.lock` /
`requirements.txt` 与离线 wheelhouse；实际的阿里云 OpenAPI 代理逻辑来自阿里云官方发布在
PyPI 的：

- 包名：`alibabacloud.mcp-proxy`
- 版本：`0.2.17`（`mcp/pyproject.toml` 与 `mcp/uv.lock` 固定）
- 上游仓库：<https://github.com/aliyun/alibabacloud-api-mcp-server>
- 许可证：Apache-2.0（<https://www.apache.org/licenses/LICENSE-2.0>）

插件构建时从 PyPI 下载该固定版本及其依赖，`uv.lock` 记录每个依赖的版本、下载地址与哈希；
本仓库不修改上游代码。运行时只从随包的离线 wheelhouse 安装，不访问 PyPI。上游代码的版权
与许可归阿里巴巴集团及其贡献者所有。

构建产物 `aliyun.mcpb` 内含一个离线 wheelhouse：wheel 由 `uv.lock` 里的 URL 下载并逐个
校验 sha256，覆盖 macOS arm64/x64、Linux glibc x64/arm64、Windows x64/arm64 的 CPython 3.12
轮子；纯 Python 包按 Python 3.12 的解析结果保留必要的 `py3-none-any`，原生扩展按平台选
兼容轮子。另含 `alibabacloud-tea` 的纯 Python sdist 与固定版本 `setuptools`（仅用于构建该
sdist）。运行时使用 `--offline --no-index --find-links wheels`，不再访问 PyPI。

`cryptography` 固定 `46.0.3`：这是仍提供 Windows arm64 轮子的最后版本；macOS x64 由
universal2 轮子覆盖。没有修改其代码。

wheelhouse 中的其余依赖 wheel 归其各自作者所有，按其 wheel 内附带的 LICENSE 分发；
`uv.lock` 记录每个包的版本、下载地址与哈希，可用于完整追溯。部分阿里云官方 wheel 内没有
单独 LICENSE 文件，按 Apache-2.0 分发；完整 Apache-2.0 文本见
[`LICENSES/Apache-2.0.txt`](LICENSES/Apache-2.0.txt)。

MCPB 打包格式遵循 Model Context Protocol 的 MCPB 规范：
<https://github.com/modelcontextprotocol/mcpb>。

## 本插件

`plugin.json`、`icon.svg`、`README.md`、`skills/aliyun-ops/SKILL.md`、`mcp/server/launcher.mjs`、
`mcp/server/main.py`、`mcp/manifest.json` 与 `build.mjs` 由 KepCup 项目原创撰写，通过 KepCup
插件市场分发。
技能正文依据阿里云 OpenAPI 官方文档与代理公开行为整理，不含上游仓库的逐字文档或代码。

阿里云、Alibaba Cloud、AccessKey、RAM 等名称与标识属于阿里巴巴集团；本插件是 KepCup 的
集成封装，不是阿里云官方发行物。上游服务的可用性、计费与权限以阿里云官方为准。
