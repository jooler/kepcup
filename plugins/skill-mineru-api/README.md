# 文档解析（MinerU API）

KepCup 官方插件：调用 MinerU **官方云端 API**（mineru.net）把 PDF、扫描件、图片、Word/PPT/Excel、HTML 解析为 Markdown，公式、表格、OCR 高保真还原——**无需在本机安装 MinerU CLI 或 Python 模型环境**。

与 `skill-mineru`（文档解析（MinerU））的关系：

| | skill-mineru（本地） | skill-mineru-api（本插件） |
|---|---|---|
| 解析位置 | 本机（安装 `mineru` CLI + 模型） | mineru.net 云端 |
| 安装成本 | Python ≥3.10 + CLI，高质量档需下载模型（~2GB+） | 零安装 |
| 凭据 | 无（隐私默认本地） | 轻量解析免 Token；精准解析需 API Token |
| 隐私 | 文档不出本机 | **文档上传到 mineru.net** |

按能力拆成两个独立插件，用户可以只启用其一；两个都启用时，技能正文约定涉密文档默认走本地、上传永远先问用户。

## 能力与凭据

- **轻量解析 API**（`api/v1/agent/...`）：免 Token、IP 限频，≤20 页 / ≤10MB，输出单个 Markdown；适合预览与快速取正文。
- **精准解析 API**（`api/v4/...`）：需 Token（mineru.net「API 管理」页面创建），≤200 页 / 200MB，`vlm` / `pipeline` / `MinerU-HTML` 三种模型，结果 zip（`full.md` + 图片 + 布局 JSON）；每天前 1000 页最高优先级。
- **选路规则**：未提供 Token 直接走轻量（不为询问 Token 打断解析）；**用户已提供 Token 则优先精准解析**——Key 鉴权失败（401/403 等）先报告用户、再回退轻量（见下条），不静默降级。
- **无官方 Token 校验 / 额度查询端点**（额度在官网「API 管理」页查看），因此不设「测试连接」；技能正文约定运行时行为：精准解析遇 401 / 403 等鉴权失败时，Bot 先向用户报告 Token 失效，再**降级到免 Token 轻量 API 继续尝试**（≤20 页且 ≤10MB 可完成并注明质量差异；>20 页或 >10MB 需有效 Token），不静默切换、不反复重试同一 Token。
- **上传签名坑**（实测）：OSS 签名上传对 Content-Type 敏感——curl 的 `--data-binary` 会默认附加 Content-Type，导致 403 `SignatureDoesNotMatch`，任务侧还会包装成 `-60010 parsing failed` 误导排障。技能要求：PUT 一律带空值头 `-H 'Content-Type:'`、确认返回 2xx 再轮询；`-60010` 优先复核上传环节。
- 插件 `config.fields` 声明 `apiToken`（非敏感、仅存本机，`masked` 掩码回显）并声明 `"env": "MINERU_TOKEN"`：**宿主把该值注入为 Bot 任务沙箱的环境变量**（`config.fields[].env` 机制——非敏感取 config_json、敏感取 secrets 解密，逐命令现读现注，值登记进 secrets redact 名单防回显）。技能正文直接引用 `$MINERU_TOKEN`，用户无需粘贴 Token。卡片「管理」按钮进入的**插件设置页**（⋮ 菜单「设置…」同落点）是保存 / 更新 Token 的入口；技能类插件原本没有「管理」按钮（那是连接 / 工具 / 邮件 / IM / 模型五类实例贡献专属），声明 config.fields 后宿主给出与其他插件同形的「管理」入口。

## 使用

1. 扩展中心安装本插件，添加到 Bot。
2. ≤20 页文档直接让 Bot 解析（免 Token）。
3. >20 页或要高精度：去 mineru.net「API 管理」创建 API Token，到插件卡点「管理」进插件设置页粘贴保存——**保存后新任务自动注入为 `$MINERU_TOKEN`，无需粘贴给 Bot**。

## 发布

`engines.kepcup >=0.5.7`（`usage` + `config` 字段门槛）。校验 / 打包 / 签名 / 上架走 `plugins/README.md` 既有流程。

**发布门槛提醒**：1.0.7 起清单用了 `config.fields[].masked`、1.0.8 起用了 `config.fields[].env`（均为 strict schema 新字段，宿主 0.6.2 及更早不认识）。上架市场前必须把 `engines.kepcup` 抬到携带这些特性的宿主版本（下一版 0.6.3 / 0.6.4），否则旧宿主会先看到可更新、下载后清单解析失败。
