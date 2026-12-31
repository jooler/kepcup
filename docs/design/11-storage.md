# 11 存储

## 数据目录

所有平台统一放在用户主目录下：`~/.kepcup/`（Windows 为 `%USERPROFILE%\.kepcup\`）。

```text
~/.kepcup/
  main.db                                  -- 主库
  runs.db                                  -- 执行记录库
  skills-library/{skill}@{hash}/           -- 导入的技能，只读，按内容哈希存放
  toolchains/                              -- 按需安装的运行时与工具
    embedding-model/{version}/             -- 本地向量模型（model.onnx + vocab.json + merges.txt + config.json）
    onnxruntime/{version}/                 -- ONNX Runtime Node 包（含 node_modules/onnxruntime-common）
  cache/                                   -- 依赖包缓存，按内容寻址，多个 workspace 共享
  plugins/{ns}/{name}@{version}/           -- 已安装插件树，只读（更新时整体替换）
  plugins/.staging/                        -- 插件安装暂存（解包 / 目录复制）
  plugin-data/{ns}/{name}/                 -- 执行型插件私有可写数据（0700，版本无关）
    artifacts/                             -- 插件生成产物默认落点（DEV-131）
  logs/                                    -- 运行日志（敏感字段脱敏）
  sandbox/                                 -- 沙箱运行时（例如 Windows 的 WSL2 发行版）
  projects/{project_id}/checkpoints/       -- project 的影子 git 仓库
  projects/{project_id}/wiki/              -- 项目共享的 Wiki（git），D92 T1b
  projects/{project_id}/wiki-store/        -- 仓外内容存储（不进 git）
  projects/{project_id}/wiki.db            -- 项目级 Wiki 检索索引（加密 sqlite，仅 wiki_fts）
  bots/{bot_id}/
    memory.db                              -- 该 Bot 的记忆库
    wiki/                                  -- git
    skills/                                -- git，自建技能
    home/                                  -- D154：Bot 文件夹（跨对话持久，0700）
    workspaces/{conversation_id}/
    maintenance/{loop_type}/
    browser/                               -- 该 Bot 的浏览器会话数据
  conversations/{conversation_id}/attachments/   -- 附件库；D94 分享附件消费后仍落这里
                                              （core 从 inbox/share 取文件后写入，不另设
                                              分享专用目录；给 Bot 的是 workspace 副本路径）
  inbox/share/{intake_id}/                 -- D94：分享中转库（主进程从 App Group 搬来，
                                              core 消费后清掉；失败批次按 TTL 保留）
```

## 存储管理与保留策略

设置页提供「存储」分区（RPC `storage.usage` / `storage.cleanup`，核心服务 `StorageMaintenanceService`，仅本机 SQLite 桌面宿主启用；team-server 走 PostgreSQL 且 method-policy 已拒绝这两条 RPC）。只读扫描按分类给出 `bytes / files / truncated / safety / availableActions`；`bytes` 是分类总量，`reclaimableBytes` 是该分类按默认清理动作**实际可回收**的估算（请求存档只算孤儿 + 超保留期部分；browser 只算缓存白名单；logs 扣掉活跃日志与 decision-model.jsonl；backups 只算超出默认保留份数的部分；cache 只算白名单子目录；widget-posters 只算超 24h 宽限期且未引用的海报；extracted-media / share-inbox / workdir-checkpoints / runs-db 需执行后才能确定，省略该字段）。顶层 `cleanableBytes / autoSafeBytes / confirmBytes` 按 `reclaimableBytes` 汇总，`protectedBytes` 按受保护分类的 `bytes` 汇总。清理动作全部是白名单 action id、路径只从 `AppPaths` 推导、不跟随符号链接（清理入口逐级 lstat 校验从 home 到目标的每一级目录，含 requests 分片目录与 media/工作目录中间层），入参不接受任何路径；重复 action id 被 schema 拒绝。

- **自动维护**（仅本机 SQLite 宿主；启动 + 每日，`setInterval().unref()`，只做 auto-safe）：清理孤儿请求存档（未被任何 `run_steps.request` 引用且 mtime 超过 24h 宽限，顺手删空分片目录）、终态 run 超过 7 天保留期的请求存档（进行中/等待审批/等待租约的 run 永不删）、未被引用且超过 24h 宽限期的组件海报。`clean-unreferenced-media` **不在自动 sweep 内**：它要读取并解压全部剩余请求存档（长期使用后可达数十 GiB），只作为手动动作，执行时按页/按文件让出事件循环；扫描中只要任一请求存档损坏或超过 64MB 上限被跳过，本轮就不进入删除阶段（fail-closed，`deletedFiles=0`），在 `failures` 中说明并提示先执行 `prune-old-requests` / `purge-old-runs` 再重试。行保留，读取降级为 `unavailable`。
- **请求存档 gzip**：写入侧直接落 `.json.gz`；历史 `.json` 可经手动 `compress-old-requests` 就地压缩（默认只压早于 1 天的 `.json`）。目标 `.json.gz` 已存在时：若 DB 仍引用该 `.json`，用重新压缩的 `.json.gz` 覆盖并删掉旧 `.json`（读取端对 `.json` 引用会回退 `.json.gz`）；否则视为已有较新（脱敏）副本，跳过并计入 `skippedFiles`。压缩节省与删除释放分开上报。
- **手动清理项**：`clean-orphan-requests`、`prune-old-requests{olderThanDays}`、`compress-old-requests{olderThanDays}`、`clean-unreferenced-media`（同时扫描 DB 内联请求载荷中的媒体引用）、`clean-unreferenced-widget-posters`（24h 宽限）、`clear-logs`（**只删** `kepcup(.N).log` 历史轮转日志，保留最新活跃日志与 `decision-model.jsonl` 等其它文件）、`prune-backups{keep≥1}`（默认保留 2 份 main.db 备份）、`clear-cache`（cache 下 npm/pip/cargo/uv/xdg/pycache/plugins/plugins-market/agent-probe 等可再生成缓存）、`clear-browser-cache`（Chromium Cache/Code Cache/GPUCache 等，保留登录与站点数据）、`clear-expired-share`（目录删除失败时不删 DB 行）、`purge-old-runs{olderThanDays}`（删前先删请求文件，`deletedRows` 同时累计 run_steps 与 runs 删除数，完事 WAL checkpoint）、`vacuum-dbs`（main.db 与 runs.db 都先 checkpoint(TRUNCATE) 再 VACUUM）、`gc-workdir-checkpoints`（`workdirs/*/checkpoints.git` 逐个 `git gc`，超时 10 分钟，合并松散对象不删数据）。
- **仅展示（protected）**：toolchains、plugins、skills-library、sandbox、projects、plugin-data、agents、bots 的 home/wiki/skills/memory、conversation-workspaces、conversation-attachments、main.db 本体。
- **互斥与审计**：同一时刻只允许一个 cleanup / sweep（重入报 `STORAGE_CLEANUP_BUSY`）；单个 action 失败只记入 `failures` 不影响其它项；每个 action 结束写 `audit_log` 的 `storage_cleanup`。

## 数据库引擎

选择 **`better-sqlite3-multiple-ciphers`**，配合内置 FTS5 与 `sqlite-vec`。

- 成熟的 SQLite；默认使用带完整性校验的 ChaCha20-Poly1305 整库加密，也兼容 SQLCipher 格式。
- 三个平台的 x64 与 arm64 都有预编译包。
- 混合检索：FTS5 全文检索 + `sqlite-vec` 精确向量检索，用倒数排名融合（RRF）合并结果。每个 Bot 的记忆量级下，精确检索足够快且召回完整。
- 非 N-API 模块，需按 Electron 版本重新编译原生依赖（electron-builder 的 `install-app-deps`）。

不采用 libSQL 的原因：

- 只有整库加密，**没有字段级加密**；可用的算法只有 `aes256cbc`，没有完整性校验。
- 没有 Windows arm64 构建。
- JS 客户端中 FTS5 是否可用尚未明确；向量索引存在已知缺陷。
- Turso 的新 Rust 版本中加密仍是实验性功能。

持续关注 Turso Database，待其 1.0 且加密不再是实验性功能后再评估。

## 库文件划分

| 库 | 内容 |
|---|---|
| `main.db` | 消息、对话、Bot 注册表与 Profile、Project、用户画像、定时任务、授权与审批、技能库、各 Bot 的技能安装记录与公共技能（public_skills）、环境安装记录、用量账本、输入框草稿（多客户端共享，见 [57](57-multi-client-collaboration.md)）、敏感数据表 |
| `runs.db` | 执行记录与步骤（体积大，独立清理与压缩，不影响聊天读写） |
| `bots/{bot_id}/memory.db` | 该 Bot 的记忆条目、FTS5 索引、向量索引；删除 Bot 时连同目录一起删除 |

- 全部启用 WAL 模式，设置 `busy_timeout`，写事务保持短小。
- **所有数据库连接只由核心服务持有**，界面通过 IPC 访问；加密密钥不进入界面进程。
- 跨库事务不是原子的，写入设计上避免依赖跨库原子性。
- Bot 记忆库按需打开，不同时挂载全部。
- **运行时元数据统一存放在数据库中**（Bot Profile、技能安装记录、环境安装记录）；文件系统只存放文件类内容（Wiki、Skills 内容、Bot Home、workspace、附件、检查点）。
- **Bot Home（D154）是文件类数据**：不加数据库表 / 列，路径由 `bots/{id}/home/` 推导；不做应用层加密，与 workspace / Wiki / Skills 一样依赖操作系统磁盘加密；不在数据库备份内，桌面用户可通过「文件夹」tab 打开目录自行备份。

## 加密

- 首次运行生成随机 32 字节主密钥，存入系统钥匙串（`@napi-rs/keyring`）。
  - Linux 上强制使用 Secret Service；不允许退回到内核密钥环，它在重启后丢失，会导致数据无法解密。
- 没有可用钥匙串时（例如无桌面环境的 Linux），要求用户设置口令，用 Argon2id 从口令派生主密钥。**明文密钥永远不写入磁盘。**
- 用 HKDF 从主密钥为每个库派生独立密钥，另派生一把敏感数据专用密钥。
- 设置 `PRAGMA temp_store=MEMORY`，避免临时数据落盘。
- 文件类数据（Wiki、Skills、Bot Home、workspace、附件、检查点）不做应用层加密：沙箱和工具需要直接读写，依赖操作系统的磁盘加密保护。

## 敏感数据（API key 等凭据）

- 存放在 `main.db` 的敏感数据表中，在整库加密之上再做**字段级加密**（AES-256-GCM，以记录 id 作为附加认证数据）。
- 只在核心服务发出请求的那一刻解密。
- LLM 与工具只能看到代号（例如 `secret://openai`），执行记录中的敏感值自动脱敏。
- 永远不发送到界面；界面只显示掩码。

## git

- Wiki、Skills、project 检查点使用 **`es-git`**（基于 libgit2，六种平台架构都有预编译包，支持回退提交）。
- 备选：isomorphic-git（纯 JS，无原生依赖，但没有 revert，需要用“恢复旧版本再提交”实现）。
