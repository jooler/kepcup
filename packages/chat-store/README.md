# @kepcup/chat-store

KepCup Connect 阶段 2 客户端本地聊天仓储（步骤 6）：加密 SQLite 缓存、发送幂等队列、同步与附件下载。

## 加密与选型

- **实现**：`better-sqlite3-multiple-ciphers` 13.2.0（SQLite3 Multiple Ciphers，仓库已为 Electron 编译，与 `@kepcup/core` / 桌面 `team-cache` 同款）。
- **加密参数**：`PRAGMA cipher='chacha20'`（256-bit ChaCha20-Poly1305，SQLCipher 4 等价强度）→ `PRAGMA key="x'<64位hex>'"` → `journal_mode=WAL`、`foreign_keys=ON`、`temp_store=MEMORY`。
  - 实测主库 / `chat.db-wal` 页内容全部加密（无 `SQLite format 3` 明文头、正文不以明文出现在 wal），关闭时 `wal_checkpoint(TRUNCATE)` 清空 wal/shm。
  - `-shm` 为 SQLite 共享内存索引文件（仅页号 / 校验元数据，不含正文），关闭即删。
- **每账号 32 字节库密钥**：由 `ChatKeyStore` 抽象注入。
  - 桌面：`SafeStorageChatKeyStore`（Electron `safeStorage.encryptString` 密文落 `<userData>/kepcup-chat-keys/<userId>.key`，0600；`safeStorage` 不可用 fail-closed，不做明文兜底）。
  - 移动端：`SecureBridgeChatKeyStore`（`SecureStorageBridge` 需接到 iOS Keychain / Android Keystore 原生插件；禁止 localStorage / Preferences）。
  - 测试：`MemoryChatKeyStore`（仅进程内存）。
- **目录**：`<appData>/kepcup-chat/<userId>/`（目录 0700、文件 0600）；`chat.db`（SQLite 加密库，只存文本 / 元数据 / 附件相对路径，无 BLOB）与 `attachments/<yyyy>/<MM>/<attachmentId>.<ext>`（原图）；衍生变体单独分目录：`attachments/<yyyy>/<MM>/thumb/<attachmentId>.<ext>`、`attachments/<yyyy>/<MM>/preview/<attachmentId>.<ext>`。
- **本地缓存清理口径**：30 天原文件清理只在服务端执行；客户端不按时间自动清理本地缓存（既不删原图也不删缩略图 / 预览图），仅保留既有容量上限 LRU 与用户手动「清除本地聊天记录」入口。
- **退出登录 / 清除**：退出登录只 `close()`（保留本地数据与密钥）；`clearLocalData()` 删账号目录并删除 KeyStore 中的库密钥；有库无密钥时打开直接抛 `CHAT_KEY_MISSING`。

## 主要接口

- `ChatStore`：打开 / 迁移（v2 起支持 video / voice 消息、`duration_ms`、附件 `media_type` / `variant_status` / `original_expires_at` / `original_deleted_at`、`attachments.thumb_*` / `preview_*` 元数据与 `attachment_variants` 本地变体缓存表）/ 会话与成员 / 消息分页与 upsert / 发送（outbox，voice 携带 `payload_json: {durationMs}`）/ `syncOnce` 增量与 `resyncRequired` 全量重建 / 附件下载（预签名 URL + Range 续传 + sha256 校验，`variant=thumb|preview|original`；原图已清理时按服务端返回的降级变体落盘并记录 `original_deleted_at`）/ `getAttachmentUrl`（换取短时效播放 URL）/ LRU 淘汰 / 清空。
- `ChatAccountManager`：账号切换（只打开当前 userId 目录，物理隔离）、`logout()` 保留缓存、`clearAccount()`。
- `createChatApiFromConnectClient(client)`：复用 `@kepcup/shared` ConnectClient 的用户侧 IM 方法。
- `ChatIpcHost`：桌面主进程 `platform:chat:*` IPC handlers（renderer 不直接碰 SQLite / 文件）。
  - 步骤 7 增补：`refreshConversation`（拉会话详情含成员并 upsert，1:1 用于对端显示名）、`createConversation`（返回归一后的本地 `ConversationRecord`）、`getAttachment`、`readAttachment`（本地附件 base64，≤16 MiB，支持 `variant`，仅供图片预览）。
  - 阶段 B 增补：`sendAttachment` 支持 `image|video|voice|file` 与 voice `durationMs`；`downloadAttachment` / `getAttachmentLocalPath` / `readAttachment` 支持 `variant`；新增 `getAttachmentUrl`（渲染层视频 / 语音播放的短时效预签名 URL）。

## 桌面端聊天 UI 接入（步骤 7）

- 渲染层 `apps/desktop/src/renderer/src/lib/features/connect-im/`：会话列表 / 聊天窗口 / 附件预览下载 / 系统消息 / 撤回 / 已读 / 失败重试 / 离线与重连提示；只经 preload `platform.chat.*` 调本包，不直连 SQLite。
- 实时提示：主进程 `ConnectRealtime`（`centrifuge` 官方客户端）用 `ConnectAccount.mainProcessRealtimeToken()` 连接 Centrifugo，收到 `{"type":"sync","cursor"}` 仅经 IPC 通知渲染层调 `platform.chat.sync()`；未连上时前台 30s 轮询兜底。
- 入口与开关：设置 → 个人资料下的 KepCup Connect 条目（条目最后）在桌面端点且 `platform.connectAccount` 可用时始终显示（不再受 `connectEntryVisible()` 限制）；`connectEntryVisible()` 只控制左栏 Connect IM 的混排会话与初始化（按 Vite `import.meta.env.DEV`：开发环境开启，生产环境关闭），左栏不设单独的 Connect 入口项。

## 移动端接入现状（如实说明）

- 密钥存储适配器已提供（`SecureBridgeChatKeyStore`）。
- **阻塞项**：`better-sqlite3-multiple-ciphers` 是 Node 原生模块，无法在 Capacitor WebView / 移动原生壳内加载；当前仓库也没有安装带 SQLCipher / SQLite3MC 加密的 Capacitor SQLite 插件（无网络安装条件）。移动端需新增原生 SQLite 加密插件（建议直接包 SQLite3 Multiple Ciphers，参数与本包一致：`chacha20` + 32 字节 raw key），并把 `ChatStore` 的同步 SQL 访问换成该插件的同进程桥；在此之前移动端不启用本地聊天缓存。
