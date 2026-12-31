import type {
  CaptureScreenshotResult,
  ScreenshotOverlayDone,
  ScreenshotOverlaySessionConfig,
  ScreenshotPinConfig,
  ScreenshotPinResult,
  ScreenshotPngPayload,
  ScreenshotSaveResult,
  ScreenshotWindowCandidate,
} from './features/screenshot/screenshot-types';
import type {
  CoreStatusPayload,
  ExternalUpdateChannel,
  PowerHostActionResult,
  PowerHostStatus,
  SensorKind,
} from '@kepcup/shared';

export interface PlatformInfo {
  version: string;
  platform: string;
  arch: string;
  electronVersion: string;
  nodeVersion: string;
  /**
   * Store / Flatpak / Snap builds: the platform owns updates. Non-null means
   * the renderer must hide every in-app update entry (check / download /
   * install) — the main-process updater is disabled for the same channel.
   */
  updateChannel: ExternalUpdateChannel | null;
  /** P13 任务 4: false only via the e2e seam (KEPCUP_ONBOARDING=off). */
  onboardingVisible: boolean;
}

export interface AutostartResult {
  outcome: string;
  enabled: boolean;
  reason?: string;
}

declare global {
  interface Window {
    kepcup: {
      /** Secret nonce of the core-port window message (preload ↔ this page only). */
      portNonce: string;
      /**
       * D96 web 构建（手机 PWA）：web-main.ts 的垫片先于任何 renderer 模块打标；
       * Electron 有真实 preload，恒无此字段。端点形态判定（endpoint.ts）与
       * CoreConnection 的传输选择都读它。
       */
      isWeb?: boolean;
      /** 窗口衬底材质（sync，来自 preload 的 argv 标记）：'acrylic' 仅 Win11 22H2+。 */
      windowMaterial: 'acrylic' | 'opaque';
      /**
       * 宿主操作系统（sync 常量，preload 的 process.platform；web 端点为
       * 'web'）。文件卡的「选择其他应用…」只在 Windows 出现。
       */
      osPlatform: string;
      /**
       * e2e 运行标记（sync，来自 preload 的 argv 标记）：仅 Playwright 启动的
       * Electron（NODE_ENV=test）为 true；主窗口与组件窗口一致，打包产物恒 false。
       * 渲染层把它用于只该在真 e2e 生效的界面覆盖（如对话信息展示强制全开）——
       * 不能用 __KEPCUP_TEST_HOOKS__，后者在 pnpm dev 里也是 true，会让覆盖
       * 每次刷新都落在开发环境上。主进程侧的窗口尺寸钉死用同一判定（见
       * main/e2e-run.ts），并不读这个字段。
       */
      isE2e: boolean;
      platform: {
        info(): Promise<PlatformInfo>;
        /** System directory picker (workdir selector, P04; optional prompt, D104 plugins); null when cancelled. */
        selectDirectory(options?: { message?: string }): Promise<string | null>;
        /** System file picker (D73 P2 MCPB install); null when cancelled. */
        selectFile(extensions: string[]): Promise<string | null>;
        /** System save-as picker (D48 Bot 模板导出); null when cancelled. */
        saveFile(options: {
          title?: string;
          defaultFileName?: string;
          extensions?: string[];
        }): Promise<string | null>;
        /** 对话里 @ 本地文件/文件夹：只返回路径与类型，不上传文件字节。 */
        selectLocalPath(): Promise<{ path: string; kind: 'file' | 'folder' } | null>;
        /**
         * T7 融合视图：团队服务器凭据 / 多账号 / 桥接启停（钉死契约——A2 按此消费；
         * 实现见 apps/desktop/src/main/team-servers.ts）。token / 密码永不出主进程：
         * 任何返回值都不含凭据字段。错误约定：reject 的 Error.message 为
         * `JSON.stringify({code, message, details?})`（code 取 shared ERROR_CODES；
         * JSON.parse 失败按通用错误处理）。可选字段——web 垫片不提供（判空兜底）。
         */
        teamServers?: {
          list(): Promise<
            Array<{
              serverHash: string;
              url: string;
              /** 用户在本机起的显示名（'' = 未设，UI 回退显示 url）。 */
              name: string;
              /** 是否启用（本机配置）；停用后该来源在左栏 / 团队面整体休眠。 */
              enabled: boolean;
              accounts: Array<{
                memberId: string;
                username: string;
                displayName: string;
                remembered: boolean;
              }>;
              activeMemberId: string | null;
              status:
                'idle' | 'connecting' | 'connected' | 'unauthenticated' | 'error' | 'unreachable';
            }>
          >;
          add(input: { url: string }): Promise<{ serverHash: string }>;
          remove(input: { serverHash: string }): Promise<{ ok: true }>;
          /** 本机重命名（name trim 落盘，空 = 清除回退显示 url）；只存本机。 */
          rename(input: { serverHash: string; name: string }): Promise<{ ok: true }>;
          /** 启用 / 停用（停用断连并隐藏来源；启用立即建连）。 */
          setEnabled(input: { serverHash: string; enabled: boolean }): Promise<{ ok: true }>;
          login(input: {
            serverHash: string;
            username: string;
            password: string;
            remember: boolean;
          }): Promise<{ member: { id: string; displayName: string } }>;
          logout(input: { serverHash: string }): Promise<{ ok: true }>;
          switchAccount(input: { serverHash: string; memberId: string }): Promise<{ ok: true }>;
          connect(input: { serverHash: string }): Promise<{ ok: true }>;
          disconnect(input: { serverHash: string }): Promise<{ ok: true }>;
          probe(input: { url: string }): Promise<{
            reachable: boolean;
            kind: 'team' | 'personal' | 'unknown';
            authenticated?: boolean;
            member?: { id: string; displayName: string };
            detail?: string;
          }>;
          onChanged(cb: () => void): () => void;
        };
        /**
         * KepCup Connect 账号（`platform.connectAccount.*`，主进程 connect-account.ts
         * 实现）：设置 → 个人资料 → KepCup Connect 的手机验证码登录 / 状态 / 退出。
         * token 永不出主进程（返回值只有 userId / displayName / avatarUrl /
         * phoneMasked）；错误约定同 teamServers（reject Error.message 是 JSON 载荷
         * `{ code, message, details?, retryAfterSec? }`）；可选字段——web 垫片不提供。
         */
        connectAccount?: {
          status(): Promise<
            | {
                authenticated: false;
                user: null;
              }
            | {
                authenticated: true;
                user: {
                  userId: string;
                  displayName: string;
                  avatarUrl: string | null;
                  bio: string | null;
                  phoneMasked: string | null;
                };
              }
          >;
          sendCode(input: {
            phone: string;
          }): Promise<{ requestId: string; expiresInSec: number; resendAfterSec: number }>;
          login(input: { phone: string; code: string; requestId?: string }): Promise<{
            authenticated: true;
            user: {
              userId: string;
              displayName: string;
              avatarUrl: string | null;
              bio: string | null;
              phoneMasked: string | null;
            };
            isNewUser: boolean;
          }>;
          logout(): Promise<{ ok: true }>;
          getProfile(): Promise<{
            userId: string;
            displayName: string;
            avatarUrl: string | null;
            bio: string | null;
            phoneMasked: string | null;
          } | null>;
          updateProfile(input: { displayName?: string; bio?: string }): Promise<{
            userId: string;
            displayName: string;
            avatarUrl: string | null;
            bio: string | null;
            phoneMasked: string | null;
          }>;
          uploadAvatar(input: { mime: string; bytesBase64: string }): Promise<{
            userId: string;
            displayName: string;
            avatarUrl: string | null;
            bio: string | null;
            phoneMasked: string | null;
          }>;
          listOAuthProviders(): Promise<{
            providers: Array<{
              provider: string;
              enabled: boolean;
              displayName: string | null;
              reason: string | null;
            }>;
            smsEnabled: boolean;
          }>;
          oauthLogin(input: { provider: string }): Promise<{
            authenticated: true;
            user: {
              userId: string;
              displayName: string;
              avatarUrl: string | null;
              bio: string | null;
              phoneMasked: string | null;
            };
            isNewUser: boolean;
          }>;
          cancelOAuth(): Promise<{ cancelled: boolean }>;
        };
        /**
         * T8 客户端本地缓存（platform.teamCache.*，README 固定契约）：分区整库加密的
         * 只读镜像（主进程 team-cache/ 实现）。会话 / 消息视图字段与
         * team.bootstrap / messages.list 完全一致（shared conversationCacheSchema /
         * messageCacheSchema）。错误约定同 teamServers。可选字段——web 垫片不提供
         * （web 缓存走渲染层 IndexedDB 适配器，同名 TeamCacheStore 接口）。
         */
        teamCache?: {
          open(input: { serverHash: string; memberId: string }): Promise<{ ok: true }>;
          close(input: { serverHash: string; memberId: string }): Promise<{ ok: true }>;
          putConversations(input: {
            serverHash: string;
            memberId: string;
            conversations: unknown[];
            replace?: boolean;
          }): Promise<{ ok: true }>;
          putMessages(input: {
            serverHash: string;
            memberId: string;
            conversationId: string;
            messages: unknown[];
            replace?: boolean;
          }): Promise<{ ok: true }>;
          getConversations(input: {
            serverHash: string;
            memberId: string;
          }): Promise<{ conversations: unknown[] }>;
          getMessages(input: {
            serverHash: string;
            memberId: string;
            conversationId: string;
            limit?: number;
            beforeSeq?: number;
          }): Promise<{ messages: unknown[] }>;
          putAttachment(input: {
            serverHash: string;
            memberId: string;
            key: string;
            bytes: string;
          }): Promise<{ ok: true }>;
          getAttachment(input: {
            serverHash: string;
            memberId: string;
            key: string;
          }): Promise<{ bytes: string } | { missing: true }>;
          clearPartition(input: { serverHash: string; memberId: string }): Promise<{ ok: true }>;
          clearServer(input: { serverHash: string }): Promise<{ ok: true }>;
          usage(input: {
            serverHash: string;
            memberId: string;
          }): Promise<{ cacheBytes: number | null; attachmentLimitBytes: number }>;
          setAttachmentLimit(input: { limitBytes: number }): Promise<{ ok: true }>;
        };
        /**
         * 阶段 2 步骤 6 IM 本地聊天仓储（platform.chat.*，主进程 @kepcup/chat-store）：
         * 每账号加密 SQLite + 附件目录。错误约定同 teamCache（reject Error.message 是 JSON 载荷）。
         * 可选字段——web 垫片不提供；聊天 UI 在步骤 7 接入。
         */
        chat?: {
          open(input: { accountId: string }): Promise<{ accountId: string }>;
          logout(): Promise<{ ok: true }>;
          clearLocalData(input?: { accountId?: string }): Promise<{ ok: true }>;
          getConversations(): Promise<{ conversations: unknown[] }>;
          getConversation(input: {
            conversationId: string;
          }): Promise<{ conversation: unknown; members: unknown[] }>;
          refreshConversation(input: {
            conversationId: string;
          }): Promise<{ conversation: unknown; members: unknown[] }>;
          updateSelfProfile?(input: {
            displayName?: string;
            avatarUrl?: string | null;
          }): Promise<{ updated: number }>;
          pruneMessages?(input: {
            conversationId: string;
            maxSeq: number;
          }): Promise<{ removedMessages: number; removedAttachments: number }>;
          createConversation(input: {
            type: 'direct' | 'group';
            targetUserId?: string;
            title?: string;
            memberUserIds?: string[];
          }): Promise<{ created: boolean; conversation: unknown }>;
          getOrCreateSelfConversation?(): Promise<{ conversation: unknown }>;
          searchImUsers(input: {
            q: string;
            limit?: number;
            cursor?: string;
          }): Promise<{ items: unknown[]; nextCursor: string | null }>;
          searchImMessages?(input: {
            q: string;
            limit?: number;
            cursor?: string;
          }): Promise<{ items: unknown[]; nextCursor: string | null }>;
          getImUserProfile(input: { userId: string }): Promise<{ user: unknown }>;
          listImContacts?(): Promise<{ items: unknown[]; pendingRequestCount?: number }>;
          updateImContactMeta?(input: {
            userId: string;
            remark?: string;
            remarkAvatar?: string | null;
            tags?: string[];
          }): Promise<unknown>;
          clearImContactMeta?(input: { userId: string }): Promise<{ ok: true }>;
          deleteImContact?(input: { userId: string }): Promise<{ ok: true }>;
          blockImContact?(input: { userId: string }): Promise<unknown>;
          unblockImContact?(input: { userId: string }): Promise<unknown>;
          listImFriendRequests?(): Promise<{
            received: unknown[];
            sent: unknown[];
            pendingCount: number;
          }>;
          createImFriendRequest?(input: {
            targetUserId: string;
            message?: string;
          }): Promise<unknown>;
          acceptImFriendRequest?(input: { requestId: string }): Promise<unknown>;
          rejectImFriendRequest?(input: { requestId: string }): Promise<unknown>;
          updateConversation(input: {
            conversationId: string;
            title?: string;
            avatarUrl?: string;
            announcement?: string;
          }): Promise<{ conversation: unknown; members: unknown[] }>;
          addConversationMembers(input: {
            conversationId: string;
            userIds: string[];
          }): Promise<{ conversation: unknown; members: unknown[] }>;
          removeConversationMember(input: {
            conversationId: string;
            userId: string;
          }): Promise<{ conversation: unknown | null; members: unknown[] }>;
          updateConversationMemberRole(input: {
            conversationId: string;
            userId: string;
            role: 'owner' | 'admin' | 'member';
          }): Promise<{ conversation: unknown; members: unknown[] }>;
          leaveConversation(input: { conversationId: string }): Promise<{ ok: true }>;
          getAttachment(input: { attachmentId: string }): Promise<{ attachment: unknown }>;
          readAttachment(input: {
            attachmentId: string;
            variant?: 'thumb' | 'preview' | 'original';
            maxBytes?: number;
          }): Promise<unknown>;
          getMessages(input: {
            conversationId: string;
            limit?: number;
            beforeSeq?: number;
            afterSeq?: number;
          }): Promise<{ items: unknown[]; hasMore: boolean }>;
          getMessagesAround?(input: {
            conversationId: string;
            seq: number;
            limit?: number;
          }): Promise<{ items: unknown[]; hasMore: boolean }>;
          sendText(input: {
            conversationId: string;
            text: string;
            replyToId?: string;
            clientMessageId?: string;
          }): Promise<{ message: unknown }>;
          sendAttachment(input: {
            conversationId: string;
            fileName: string;
            messageType: 'image' | 'video' | 'voice' | 'file';
            caption?: string;
            durationMs?: number;
            replyToId?: string;
            clientMessageId?: string;
            bytesBase64?: string;
          }): Promise<{ message: unknown; attachment: unknown }>;
          retryMessage(input: { localId: string }): Promise<{ ok: boolean }>;
          flushOutbox(): Promise<{
            sent: number;
            failed: number;
            retried: number;
            messages?: unknown[];
          }>;
          sync(): Promise<{
            appliedEvents: number;
            resynced: boolean;
            cursor: number;
            messages?: unknown[];
            metadataChanged?: boolean;
          }>;
          loadOlderMessages(input: {
            conversationId: string;
            beforeSeq?: number;
            limit?: number;
          }): Promise<{ items: unknown[]; hasMore: boolean }>;
          syncConversation(input: { conversationId: string }): Promise<{ fetched: number }>;
          downloadAttachment(input: {
            attachmentId: string;
            variant?: 'thumb' | 'preview' | 'original';
          }): Promise<unknown>;
          getAttachmentLocalPath(input: {
            attachmentId: string;
            variant?: 'thumb' | 'preview' | 'original';
          }): Promise<unknown>;
          getAttachmentUrl(input: {
            attachmentId: string;
            variant?: 'thumb' | 'preview' | 'original';
          }): Promise<unknown>;
          markRead(input: {
            conversationId: string;
            seq: number;
          }): Promise<{ lastReadSeq: number }>;
          queuePendingAction(input: {
            actionType: 'read' | 'recall' | 'report';
            conversationId?: string;
            payload?: Record<string, unknown>;
          }): Promise<{ id: string }>;
          flushPendingActions(): Promise<{
            done: number;
            retried: number;
            dropped: number;
            messages?: unknown[];
          }>;
          clearConversation(input: {
            conversationId: string;
          }): Promise<{ removedMessages: number; removedAttachments: number }>;
          setAttachmentLimit(input: {
            limitBytes: number;
          }): Promise<{ evicted: string[]; freedBytes: number }>;
          usage(): Promise<unknown>;
          realtimeStart(): Promise<{ ok: true }>;
          realtimeStop(): Promise<{ ok: true }>;
          onSyncHint(callback: (hint: { cursor: number | null }) => void): () => void;
          onRealtimeStatus(
            callback: (payload: { status: string; detail: string | null }) => void,
          ): () => void;
        };
      };
      /** Syncs nativeTheme.themeSource (macOS vibrancy material follows the app theme). */
      setNativeThemeSource(mode: 'light' | 'dark' | 'system'): Promise<void>;
      /** P11 查看窗口: shows the bot's page for this conversation (任务 5). */
      showBotBrowser(
        botId: string,
        conversationId: string,
        title: string,
        labels?: { agent: string; user: string; handback: string },
      ): Promise<void>;
      /** 组件「在新窗口打开」（widget-window.md）：把 { messageId, card } 交给主进程开窗。 */
      openWidgetWindow(input: { messageId: string; card: unknown }): Promise<{ opened: boolean }>;
      /**
       * 左栏 Bot 双击「摘出独立对话窗口」：主进程按 botId 去重（已开则聚焦），窗口只
       * 渲染该 Bot 的对话组件（`?kcWindow=bot&botId=…`）；入参在主进程重验。
       */
      openBotChatWindow(input: {
        botId: string;
        conversationId?: string;
        title?: string;
      }): Promise<{ opened: boolean }>;
      /** 独立对话窗口：把设置深链交给主窗口打开设置页（本窗口不渲染设置页）。 */
      openMainSettings(input: {
        section?: string | null;
        anchor?: string | null;
      }): Promise<{ ok: boolean }>;
      /** 主窗口：独立对话窗口请求打开设置页。 */
      onOpenSettings(
        callback: (payload: { section: string | null; anchor: string | null }) => void,
      ): () => void;
      /** 组件窗口模式：主进程在 did-finish-load 后推送的启动载荷。 */
      onWidgetWindowPayload(
        callback: (payload: { messageId: string; card: unknown }) => void,
      ): () => void;
      /** 强制释放该 (Bot, 对话) 的浏览器页面（接管中也直接关；会话数据保留）。 */
      closeBotBrowser(botId: string, conversationId: string): Promise<void>;
      getBotBrowserPages(): Promise<Array<{ botId: string; conversationId: string }>>;
      onBotBrowserPagesChanged(
        callback: (pages: Array<{ botId: string; conversationId: string }>) => void,
      ): () => void;
      onCoreProcessState(callback: (state: string) => void): () => void;
      onNavigateConversation(callback: (conversationId: string) => void): () => void;
      /** D96: 托盘「连接手机…」→ 打开配对二维码小窗（设置页 remote 分区）。 */
      onOpenRemotePairing(callback: () => void): () => void;
      /** P13 任务 6 诊断: reveals the logs directory in the OS file manager. */
      openLogsDir(): Promise<void>;
      /** Bot 文件卡片：用系统默认程序打开 / 在文件管理器中显示。 */
      openPath(target: string): Promise<void>;
      showItemInFolder(target: string): Promise<void>;
      /** 消息附件：按会话 id + relPath 解析本机绝对路径（无效 / 不存在 / 非桌面为 null）。 */
      resolveAttachmentPath(conversationId: string, relPath: string): Promise<string | null>;
      /** 文件卡「打开方式」：本机可打开该文件的应用（macOS LaunchServices / Linux XDG；Windows 走系统选择器）。 */
      listFileApps(
        target: string,
      ): Promise<Array<{ path: string; name: string; icon: string | null }>>;
      /** 文件卡「打开方式」：用指定应用打开文件。 */
      openWithApp(target: string, appPath: string): Promise<void>;
      /** 文件卡「打开方式」：系统自带的应用选择器（Windows；应用由用户选）。 */
      openWithPicker(target: string): Promise<void>;
      /** FileViewer HTML 预览（47 号设计）：预览页外链转交系统浏览器（主进程校验 scheme）。 */
      openExternal(url: string): Promise<void>;
      /** P13 任务 4 引导: posts a test notification (macOS permission prompt). */
      sendTestNotification(title: string, body: string): Promise<void>;
      /** Composer「+ → 截图」：截屏 + 框选，返回裁剪后的 PNG data URL（取消 / 失败见结果）。 */
      captureScreenshot(): Promise<CaptureScreenshotResult>;
      /** 截图框选 overlay 窗口初始化：取本窗口当前会话配置（截图 + 显示器信息）。 */
      screenshotOverlayInit(): Promise<ScreenshotOverlaySessionConfig | null>;
      /** 截图框选 overlay 窗口：主进程推送新会话。 */
      onScreenshotOverlayBegin(
        callback: (config: ScreenshotOverlaySessionConfig) => void,
      ): () => void;
      /** 截图框选 overlay 窗口：主进程通知会话结束并复位。 */
      onScreenshotOverlayEnd(callback: () => void): () => void;
      /** 截图框选 overlay 窗口：首帧已渲染，通知主进程显示窗口。 */
      screenshotOverlayReady(): void;
      /** 截图框选 overlay 窗口：取悬停吸附可用的应用窗口列表（全局 DIP 坐标）。 */
      screenshotOverlayWindows(): Promise<ScreenshotWindowCandidate[]>;
      /** 截图框选 overlay 窗口：保存合成后的选区 PNG（原生保存对话框）。 */
      screenshotOverlaySave(payload: ScreenshotPngPayload): Promise<ScreenshotSaveResult>;
      /** 截图框选 overlay 窗口：把选区画面钉在桌面最上层。 */
      screenshotOverlayPin(payload: ScreenshotPngPayload): Promise<ScreenshotPinResult>;
      /** 截图框选 overlay 窗口提交选区裁剪结果或取消。 */
      screenshotOverlayDone(result: ScreenshotOverlayDone): void;
      /** 钉图窗口：取本窗口要显示的图像配置。 */
      screenshotPinInit(): Promise<ScreenshotPinConfig | null>;
      /** 钉图窗口：关闭自己。 */
      screenshotPinClose(): Promise<void>;
      /** 钉图窗口：首帧图像已就绪，通知主进程显示窗口。 */
      screenshotPinReady(): void;
      /** 传感器（31 号设计）的系统权限三件套（macOS TCC；其他平台恒 granted）。 */
      sensorPermissionStatus(
        kind: SensorKind,
      ): Promise<'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'>;
      sensorPermissionRequest(kind: SensorKind): Promise<boolean>;
      sensorOpenSettings(kind: SensorKind): Promise<void>;
      /** P13 任务 3: verdict of applying the launch-at-login setting to the OS. */
      onAutostartResult(callback: (result: AutostartResult) => void): () => void;
      /** D105 / P-B2 计算机操控：kill switch 直达 main + 宿主 TCC 权限三态与设置深链。 */
      computerStop(reason?: string): Promise<{ stopped: boolean }>;
      computerPermissionStatus(): Promise<{
        accessibility: 'granted' | 'not-granted' | 'unknown';
        screenRecording: 'granted' | 'not-granted' | 'unknown';
        directCapture: 'granted' | 'not-granted' | 'unknown';
      }>;
      /** 截屏自检：让 CuaDriver 真抓一帧判断直采是否可用（会短暂抢焦点）。 */
      computerPermissionProbeCapture(): Promise<{
        status: {
          accessibility: 'granted' | 'not-granted' | 'unknown';
          screenRecording: 'granted' | 'not-granted' | 'unknown';
          directCapture: 'granted' | 'not-granted' | 'unknown';
        };
        /** not-granted / unknown 时 driver 给的原始原因（设置页就地显示）。 */
        reason: string | null;
      }>;
      computerPermissionOpen(permission: 'accessibility' | 'screen-recording'): Promise<void>;
      /** D105 设置页可用性行：重新握手（结果落盘 userData），「本次能不能用」与 TCC 分开。 */
      computerCapabilitiesStatus(): Promise<{
        available: boolean;
        error: string | null;
        checkedAt: number;
      }>;
      /** 电源控制（docs/design/70-macos-power-helper.md）：状态 / 安装 / 卸载 / 取消。 */
      powerStatus(): Promise<PowerHostStatus>;
      powerInstall(): Promise<PowerHostActionResult>;
      powerUninstall(): Promise<PowerHostActionResult>;
      powerCancel(): Promise<PowerHostActionResult>;
      /** P13 任务 2 update gate surface. */
      updateStatus(): Promise<unknown>;
      installUpdateNow(): Promise<{ ok: boolean; message?: string }>;
      checkForUpdate(): Promise<{ ok: boolean; message?: string }>;
      /** BR-P13-002: re-arms the gate's drain poll (「继续等待」). */
      keepWaitingOnUpdate(): Promise<void>;
      /** 「取消更新」：停下本次下载并跳过该版本（gate 相位守卫：仅 downloading 有效）。 */
      cancelUpdateDownload(): Promise<void>;
      /** 「下载此版本」：把被跳过的版本移出跳过集合并手动启动下载；失败经 { ok, message } 回传。 */
      downloadSkippedUpdate(version: string): Promise<{ ok: boolean; message?: string }>;
      /** dev/e2e-only (DCE'd in packaged builds): drives the real gate's evaluate(). */
      testGateEvaluate?(version: string): Promise<void>;
      onUpdateStatus(callback: (status: unknown) => void): () => void;
    };
  }

  /**
   * Bundler-injected build-time constant (see src/main/build-constants.d.ts):
   * `true` for dev/e2e builds, `false` in the packaged artifact where guarded
   * code (dev status bar, test seams) is dead-code-eliminated.
   */
  const __KEPCUP_TEST_HOOKS__: boolean;

  /**
   * D96 web 构建注入的应用版本（vite.config.web.ts 从 package.json 读入），
   * web 垫片的 platform.info 返回它。
   */
  const __KEPCUP_WEB_VERSION__: string;
}

export type { CoreStatusPayload };
