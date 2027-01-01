import { contextBridge, ipcRenderer } from 'electron';
import type {
  ExternalUpdateChannel,
  PowerHostActionResult,
  PowerHostStatus,
  SensorKind,
} from '@kepcup/shared';
import { hasE2eArgv } from '../e2e-argv';
import type {
  ScreenshotCaptureResult,
  ScreenshotOverlayDone,
  ScreenshotOverlaySessionConfig,
  ScreenshotPinConfig,
  ScreenshotPinResult,
  ScreenshotPngPayload,
  ScreenshotSaveResult,
  ScreenshotWindowCandidate,
} from '../main/screenshot-capture';

// The renderer asks for the core MessagePort through this bridge; the port
// itself is forwarded via window.postMessage because contextBridge cannot
// transfer MessagePort objects directly. The target is this very window, so
// its own origin is the exact (and only) targetOrigin that must match.
//
// Security (D73 P3 review): the message carries a per-load secret nonce that only this
// preload and the page's own main world (`window.kepcup.portNonce`) know. A sandboxed MCP App
// iframe can post to its parent too, but cannot read the nonce — without it the renderer
// ignores the message, so a page can never swap the core RPC port.
const portNonce = crypto.randomUUID();
ipcRenderer.on('core-port', (event) => {
  window.postMessage({ type: 'core-port', nonce: portNonce }, window.location.origin, event.ports);
});

// T7 融合视图：团队连接的 MessagePort（主进程 team-bridge 持另一端），与 core-port
// 同一条 window.postMessage 通道 + 同一个 nonce（防页面伪造：沙箱 iframe 读不到
// nonce）。载荷多一个 serverHash，渲染层按 `team:${serverHash}` 来源归位；每条
// team-port 消息都携带**全新的** port（首次 connect / 换账号重连 / 窗口重载补发），
// 渲染层收到即应替换该来源的旧 transport。
ipcRenderer.on('team-port', (event, meta) => {
  window.postMessage(
    {
      type: 'team-port',
      nonce: portNonce,
      serverHash: (meta as { serverHash?: unknown } | null)?.serverHash,
      activeMemberId: (meta as { activeMemberId?: unknown } | null)?.activeMemberId,
    },
    window.location.origin,
    event.ports,
  );
});

// 窗口衬底材质标记（main/window.ts 的 acrylic 注释）：Win11 22H2+ 主进程经
// webPreferences.additionalArguments 写进 process.argv，同步可读 —— 渲染层
// 首帧即可据此把侧栏透明化，不走异步 IPC（否则 startup 会有闪色跳变）。
const windowMaterial = process.argv.includes('--kepcup-window-material=acrylic')
  ? ('acrylic' as const)
  : ('opaque' as const);

// e2e 运行标记（同样经 additionalArguments，字面量见 ../e2e-argv.ts）：主进程只在
// 真 e2e（NODE_ENV=test，见 main/e2e-run.ts）注入该参数，渲染层据此只对真 e2e
// 打开界面覆盖，开发时不改写用户的对话信息展示勾选。
// 测试钩子构建之外再折叠一次 __KEPCUP_TEST_HOOKS__：打包产物里整行变成
// `false`，即便外部给渲染进程塞同名参数也打不开界面测试缝（测试缝必须在
// 发布产物里彻底失效）。
const isE2e = __KEPCUP_TEST_HOOKS__ === true && hasE2eArgv(process.argv);

const api = {
  /** 窗口衬底材质（sync 常量）：'acrylic' = Win11 22H2+ 已开原生亚克力。 */
  windowMaterial,
  /** e2e 运行标记（sync 常量）：true 仅 Playwright 启动的 Electron（打包产物恒 false）。 */
  isE2e,
  /** Secret accompanying the core port message (see above); never sent anywhere else. */
  portNonce,
  /**
   * 宿主操作系统（sync 常量）：文件卡的「选择其他应用…」只在 Windows 出现
   * （macOS 走 LaunchServices 枚举，Linux 走 GIO 的 MIME 关联）。
   */
  osPlatform: process.platform,
  platform: {
    info: (): Promise<{
      version: string;
      platform: string;
      arch: string;
      electronVersion: string;
      nodeVersion: string;
      /** Store / Flatpak / Snap builds: the platform owns updates (UI hides them). */
      updateChannel: ExternalUpdateChannel | null;
      /** P13 任务 4: false only via the e2e seam; packaged builds are always true. */
      onboardingVisible: boolean;
    }> => ipcRenderer.invoke('platform:info'),
    /** System directory picker (workdir selector; optional prompt, D104 plugins); null when cancelled. */
    selectDirectory: (options?: { message?: string }): Promise<string | null> =>
      ipcRenderer.invoke('dialog:selectDirectory', options),
    /** System file picker (D73 P2 MCPB install); null when cancelled. */
    selectFile: (extensions: string[]): Promise<string | null> =>
      ipcRenderer.invoke('dialog:selectFile', extensions),
    /** System save-as picker (D48 Bot 模板导出); null when cancelled. */
    saveFile: (options: {
      title?: string;
      defaultFileName?: string;
      extensions?: string[];
    }): Promise<string | null> => ipcRenderer.invoke('dialog:saveFile', options),
    /** 对话里 @ 本地文件/文件夹：只返回路径与类型，绝不上传文件字节。 */
    selectLocalPath: (): Promise<{ path: string; kind: 'file' | 'folder' } | null> =>
      ipcRenderer.invoke('dialog:selectLocalPath'),
    /**
     * T7 融合视图：凭据 / 多账号 / 桥接启停（主进程 team-servers.ts 实现；token
     * 永不出主进程——任何返回值都不含 token / 密码）。错误约定：reject 的
     * Error.message 是 `JSON.stringify({code, message, details?})`（code 取 shared
     * ERROR_CODES；解析失败按通用错误处理）。
     */
    teamServers: {
      list: (): Promise<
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
          status: 'idle' | 'connecting' | 'connected' | 'unauthenticated' | 'error' | 'unreachable';
        }>
      > => ipcRenderer.invoke('platform:teamServers:list'),
      add: (input: { url: string }): Promise<{ serverHash: string }> =>
        ipcRenderer.invoke('platform:teamServers:add', input),
      remove: (input: { serverHash: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamServers:remove', input),
      login: (input: {
        serverHash: string;
        username: string;
        password: string;
        remember: boolean;
      }): Promise<{ member: { id: string; displayName: string } }> =>
        ipcRenderer.invoke('platform:teamServers:login', input),
      logout: (input: { serverHash: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamServers:logout', input),
      switchAccount: (input: { serverHash: string; memberId: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamServers:switchAccount', input),
      /** 本机重命名（name trim 落盘，空 = 清除回退显示 url）；只存本机。 */
      rename: (input: { serverHash: string; name: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamServers:rename', input),
      /** 启用 / 停用（停用断连并隐藏来源；启用立即建连）。 */
      setEnabled: (input: { serverHash: string; enabled: boolean }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamServers:setEnabled', input),
      connect: (input: { serverHash: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamServers:connect', input),
      disconnect: (input: { serverHash: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamServers:disconnect', input),
      /** 健康检查（whoami 探测）：添加流程第一步，确认服务可用再出现登录表单。 */
      probe: (input: {
        url: string;
      }): Promise<{
        reachable: boolean;
        kind: 'team' | 'personal' | 'unknown';
        authenticated?: boolean;
        member?: { id: string; displayName: string };
        detail?: string;
      }> => ipcRenderer.invoke('platform:teamServers:probe', input),
      /** 状态 / 名单变化（主进程推送 ipc 事件 team-servers:changed）；返回解绑函数。 */
      onChanged: (callback: () => void): (() => void) => {
        const listener = (): void => callback();
        ipcRenderer.on('team-servers:changed', listener);
        return () => {
          ipcRenderer.removeListener('team-servers:changed', listener);
        };
      },
    },
    /**
     * KepCup Connect 账号（主进程 connect-account.ts 实现）：设置 → KepCup Connect
     * → 账户 的手机验证码登录 / 状态查询 / 退出。token 永不出主进程，
     * 返回值只有 userId / displayName / avatarUrl / phoneMasked 等展示信息。
     * 错误约定同 teamServers：reject 的 Error.message 是
     * `JSON.stringify({ code, message, details?, retryAfterSec? })`。
     */
    connectAccount: {
      status: (): Promise<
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
      > => ipcRenderer.invoke('platform:connectAccount:status'),
      sendCode: (input: {
        phone: string;
      }): Promise<{ requestId: string; expiresInSec: number; resendAfterSec: number }> =>
        ipcRenderer.invoke('platform:connectAccount:sendCode', input),
      login: (input: {
        phone: string;
        code: string;
        requestId?: string;
      }): Promise<{
        authenticated: true;
        user: {
          userId: string;
          displayName: string;
          avatarUrl: string | null;
          bio: string | null;
          phoneMasked: string | null;
        };
        isNewUser: boolean;
      }> => ipcRenderer.invoke('platform:connectAccount:login', input),
      logout: (): Promise<{ ok: true }> => ipcRenderer.invoke('platform:connectAccount:logout'),
      getProfile: (): Promise<{
        userId: string;
        displayName: string;
        avatarUrl: string | null;
        bio: string | null;
        phoneMasked: string | null;
      } | null> => ipcRenderer.invoke('platform:connectAccount:getProfile'),
      updateProfile: (input: {
        displayName?: string;
        bio?: string;
      }): Promise<{
        userId: string;
        displayName: string;
        avatarUrl: string | null;
        bio: string | null;
        phoneMasked: string | null;
      }> => ipcRenderer.invoke('platform:connectAccount:updateProfile', input),
      uploadAvatar: (input: {
        mime: string;
        bytesBase64: string;
      }): Promise<{
        userId: string;
        displayName: string;
        avatarUrl: string | null;
        bio: string | null;
        phoneMasked: string | null;
      }> => ipcRenderer.invoke('platform:connectAccount:uploadAvatar', input),
      listOAuthProviders: (): Promise<{
        providers: Array<{
          provider: string;
          enabled: boolean;
          displayName: string | null;
          reason: string | null;
        }>;
        smsEnabled: boolean;
      }> => ipcRenderer.invoke('platform:connectAccount:listOAuthProviders'),
      oauthLogin: (input: { provider: string }): Promise<{
        authenticated: true;
        user: {
          userId: string;
          displayName: string;
          avatarUrl: string | null;
          bio: string | null;
          phoneMasked: string | null;
        };
        isNewUser: boolean;
      }> => ipcRenderer.invoke('platform:connectAccount:oauthLogin', input),
      cancelOAuth: (): Promise<{ cancelled: boolean }> =>
        ipcRenderer.invoke('platform:connectAccount:cancelOAuth'),
    },
    /**
     * 「设置 → KepCup Connect → 我的插件」（设计 72 §3.2，原扩展中心「我的」tab）：Connect 插件投稿 / 管理端点。token 永不出
     * 主进程；投稿直传由主进程读本地文件计算 sha256 并 PUT 预签名 OSS 地址。
     * 错误约定同 connectAccount：reject 的 Error.message 是 `JSON.stringify({code,message})`。
     */
    connectPlugins: {
      listMyPlugins: (): Promise<{ items: unknown[] }> =>
        ipcRenderer.invoke('platform:connectPlugins:listMyPlugins'),
      updateMyPlugin: (input: {
        pluginId: string;
        name?: string;
        description?: string;
        readmeMarkdown?: string;
      }): Promise<unknown> => ipcRenderer.invoke('platform:connectPlugins:updateMyPlugin', input),
      withdrawPlugin: (input: { pluginId: string }): Promise<unknown> =>
        ipcRenderer.invoke('platform:connectPlugins:withdrawPlugin', input),
      unpublishPlugin: (input: { pluginId: string }): Promise<unknown> =>
        ipcRenderer.invoke('platform:connectPlugins:unpublishPlugin', input),
      submitPlugin: (input: {
        filePath: string;
        fileName?: string;
        pluginId: string;
        version: string;
        sha256: string;
        sizeBytes: number;
        encrypted: boolean;
        password?: string;
        readmeMarkdown?: string;
      }): Promise<unknown> => ipcRenderer.invoke('platform:connectPlugins:submitPlugin', input),
      submitPluginVersion: (input: {
        pluginId: string;
        version: string;
        filePath: string;
        fileName?: string;
        sha256: string;
        sizeBytes: number;
        encrypted: boolean;
        password?: string;
        releaseNotes?: string;
      }): Promise<unknown> =>
        ipcRenderer.invoke('platform:connectPlugins:submitPluginVersion', input),
      transferReadmeMedia: (input: { markdown: string }): Promise<unknown> =>
        ipcRenderer.invoke('platform:connectPlugins:transferReadmeMedia', input),
    },
    /**
     * T8 客户端本地缓存（platform.teamCache.*，主进程 team-cache/ 实现）：分区整库
     * 加密的只读镜像。会话 / 消息视图字段与 team.bootstrap / messages.list 一致
     * （shared conversationCacheSchema / messageCacheSchema）。错误约定同 teamServers
     * （reject 的 Error.message 是 JSON 载荷）。web 垫片不提供（web 走 IndexedDB）。
     */
    teamCache: {
      open: (input: { serverHash: string; memberId: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamCache:open', input),
      close: (input: { serverHash: string; memberId: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamCache:close', input),
      putConversations: (input: {
        serverHash: string;
        memberId: string;
        conversations: unknown[];
        replace?: boolean;
      }): Promise<{ ok: true }> => ipcRenderer.invoke('platform:teamCache:putConversations', input),
      putMessages: (input: {
        serverHash: string;
        memberId: string;
        conversationId: string;
        messages: unknown[];
        replace?: boolean;
      }): Promise<{ ok: true }> => ipcRenderer.invoke('platform:teamCache:putMessages', input),
      getConversations: (input: {
        serverHash: string;
        memberId: string;
      }): Promise<{ conversations: unknown[] }> =>
        ipcRenderer.invoke('platform:teamCache:getConversations', input),
      getMessages: (input: {
        serverHash: string;
        memberId: string;
        conversationId: string;
        limit?: number;
        beforeSeq?: number;
      }): Promise<{ messages: unknown[] }> =>
        ipcRenderer.invoke('platform:teamCache:getMessages', input),
      putAttachment: (input: {
        serverHash: string;
        memberId: string;
        key: string;
        bytes: string;
      }): Promise<{ ok: true }> => ipcRenderer.invoke('platform:teamCache:putAttachment', input),
      getAttachment: (input: {
        serverHash: string;
        memberId: string;
        key: string;
      }): Promise<{ bytes: string } | { missing: true }> =>
        ipcRenderer.invoke('platform:teamCache:getAttachment', input),
      clearPartition: (input: { serverHash: string; memberId: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamCache:clearPartition', input),
      clearServer: (input: { serverHash: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamCache:clearServer', input),
      usage: (input: {
        serverHash: string;
        memberId: string;
      }): Promise<{ cacheBytes: number | null; attachmentLimitBytes: number }> =>
        ipcRenderer.invoke('platform:teamCache:usage', input),
      setAttachmentLimit: (input: { limitBytes: number }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:teamCache:setAttachmentLimit', input),
    },
    /**
     * 阶段 2 步骤 6：IM 本地聊天仓储（platform:chat.*，主进程 @kepcup/chat-store 实现）：
     * 每账号加密 SQLite + 附件目录（<userData>/kepcup-chat/<userId>/）。错误约定同上
     * （reject Error.message 是 JSON 载荷）；退出登录不清本地缓存，clearLocalData 才清
     * 数据与密钥。聊天页面 UI 在步骤 7 接入，本层只提供数据/同步/附件 IPC 面。
     */
    chat: {
      open: (input: { accountId: string }): Promise<{ accountId: string }> =>
        ipcRenderer.invoke('platform:chat:open', input),
      logout: (): Promise<{ ok: true }> => ipcRenderer.invoke('platform:chat:logout'),
      clearLocalData: (input?: { accountId?: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:chat:clearLocalData', input ?? {}),
      getConversations: (): Promise<{ conversations: unknown[] }> =>
        ipcRenderer.invoke('platform:chat:getConversations'),
      getConversation: (input: {
        conversationId: string;
      }): Promise<{ conversation: unknown; members: unknown[] }> =>
        ipcRenderer.invoke('platform:chat:getConversation', input),
      refreshConversation: (input: {
        conversationId: string;
      }): Promise<{ conversation: unknown; members: unknown[] }> =>
        ipcRenderer.invoke('platform:chat:refreshConversation', input),
      updateSelfProfile: (input: {
        displayName?: string;
        avatarUrl?: string | null;
      }): Promise<{ updated: number }> =>
        ipcRenderer.invoke('platform:chat:updateSelfProfile', input),
      pruneMessages: (input: {
        conversationId: string;
        maxSeq: number;
      }): Promise<{ removedMessages: number; removedAttachments: number }> =>
        ipcRenderer.invoke('platform:chat:pruneMessages', input),
      createConversation: (input: {
        type: 'direct' | 'group';
        targetUserId?: string;
        title?: string;
        memberUserIds?: string[];
      }): Promise<{ created: boolean; conversation: unknown }> =>
        ipcRenderer.invoke('platform:chat:createConversation', input),
      getOrCreateSelfConversation: (): Promise<{ conversation: unknown }> =>
        ipcRenderer.invoke('platform:chat:getOrCreateSelfConversation'),
      searchImUsers: (input: {
        q: string;
        limit?: number;
        cursor?: string;
      }): Promise<{ items: unknown[]; nextCursor: string | null }> =>
        ipcRenderer.invoke('platform:chat:searchImUsers', input),
      searchImMessages: (input: {
        q: string;
        limit?: number;
        cursor?: string;
      }): Promise<{ items: unknown[]; nextCursor: string | null }> =>
        ipcRenderer.invoke('platform:chat:searchImMessages', input),
      getImUserProfile: (input: { userId: string }): Promise<{ user: unknown }> =>
        ipcRenderer.invoke('platform:chat:getImUserProfile', input),
      listImContacts: (): Promise<{ items: unknown[]; pendingRequestCount: number }> =>
        ipcRenderer.invoke('platform:chat:listImContacts'),
      updateImContactMeta: (input: {
        userId: string;
        remark?: string;
        remarkAvatar?: string | null;
        tags?: string[];
      }): Promise<unknown> => ipcRenderer.invoke('platform:chat:updateImContactMeta', input),
      clearImContactMeta: (input: { userId: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:chat:clearImContactMeta', input),
      deleteImContact: (input: { userId: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:chat:deleteImContact', input),
      blockImContact: (input: { userId: string }): Promise<unknown> =>
        ipcRenderer.invoke('platform:chat:blockImContact', input),
      unblockImContact: (input: { userId: string }): Promise<unknown> =>
        ipcRenderer.invoke('platform:chat:unblockImContact', input),
      listImFriendRequests: (): Promise<{
        received: unknown[];
        sent: unknown[];
        pendingCount: number;
      }> => ipcRenderer.invoke('platform:chat:listImFriendRequests'),
      createImFriendRequest: (input: {
        targetUserId: string;
        message?: string;
      }): Promise<unknown> => ipcRenderer.invoke('platform:chat:createImFriendRequest', input),
      acceptImFriendRequest: (input: { requestId: string }): Promise<unknown> =>
        ipcRenderer.invoke('platform:chat:acceptImFriendRequest', input),
      rejectImFriendRequest: (input: { requestId: string }): Promise<unknown> =>
        ipcRenderer.invoke('platform:chat:rejectImFriendRequest', input),
      updateConversation: (input: {
        conversationId: string;
        title?: string;
        avatarUrl?: string;
        announcement?: string;
      }): Promise<{ conversation: unknown; members: unknown[] }> =>
        ipcRenderer.invoke('platform:chat:updateConversation', input),
      addConversationMembers: (input: {
        conversationId: string;
        userIds: string[];
      }): Promise<{ conversation: unknown; members: unknown[] }> =>
        ipcRenderer.invoke('platform:chat:addConversationMembers', input),
      removeConversationMember: (input: {
        conversationId: string;
        userId: string;
      }): Promise<{ conversation: unknown | null; members: unknown[] }> =>
        ipcRenderer.invoke('platform:chat:removeConversationMember', input),
      updateConversationMemberRole: (input: {
        conversationId: string;
        userId: string;
        role: 'owner' | 'admin' | 'member';
      }): Promise<{ conversation: unknown; members: unknown[] }> =>
        ipcRenderer.invoke('platform:chat:updateConversationMemberRole', input),
      leaveConversation: (input: { conversationId: string }): Promise<{ ok: true }> =>
        ipcRenderer.invoke('platform:chat:leaveConversation', input),
      getAttachment: (input: { attachmentId: string }): Promise<{ attachment: unknown }> =>
        ipcRenderer.invoke('platform:chat:getAttachment', input),
      readAttachment: (input: {
        attachmentId: string;
        variant?: 'thumb' | 'preview' | 'original';
        maxBytes?: number;
      }): Promise<unknown> => ipcRenderer.invoke('platform:chat:readAttachment', input),
      getMessages: (input: {
        conversationId: string;
        limit?: number;
        beforeSeq?: number;
        afterSeq?: number;
      }): Promise<{ items: unknown[]; hasMore: boolean }> =>
        ipcRenderer.invoke('platform:chat:getMessages', input),
      getMessagesAround: (input: {
        conversationId: string;
        seq: number;
        limit?: number;
      }): Promise<{ items: unknown[]; hasMore: boolean }> =>
        ipcRenderer.invoke('platform:chat:getMessagesAround', input),
      sendText: (input: {
        conversationId: string;
        text: string;
        replyToId?: string;
        clientMessageId?: string;
      }): Promise<{ message: unknown }> => ipcRenderer.invoke('platform:chat:sendText', input),
      sendAttachment: (input: {
        conversationId: string;
        fileName: string;
        messageType: 'image' | 'video' | 'voice' | 'file';
        caption?: string;
        durationMs?: number;
        replyToId?: string;
        clientMessageId?: string;
        bytesBase64?: string;
      }): Promise<{ message: unknown; attachment: unknown }> =>
        ipcRenderer.invoke('platform:chat:sendAttachment', input),
      retryMessage: (input: { localId: string }): Promise<{ ok: boolean }> =>
        ipcRenderer.invoke('platform:chat:retryMessage', input),
      flushOutbox: (): Promise<{
        sent: number;
        failed: number;
        retried: number;
        messages?: unknown[];
      }> => ipcRenderer.invoke('platform:chat:flushOutbox'),
      sync: (): Promise<{
        appliedEvents: number;
        resynced: boolean;
        cursor: number;
        messages?: unknown[];
        metadataChanged?: boolean;
      }> => ipcRenderer.invoke('platform:chat:sync'),
      loadOlderMessages: (input: {
        conversationId: string;
        beforeSeq?: number;
        limit?: number;
      }): Promise<{ items: unknown[]; hasMore: boolean }> =>
        ipcRenderer.invoke('platform:chat:loadOlderMessages', input),
      syncConversation: (input: { conversationId: string }): Promise<{ fetched: number }> =>
        ipcRenderer.invoke('platform:chat:syncConversation', input),
      downloadAttachment: (input: {
        attachmentId: string;
        variant?: 'thumb' | 'preview' | 'original';
      }): Promise<unknown> => ipcRenderer.invoke('platform:chat:downloadAttachment', input),
      getAttachmentLocalPath: (input: {
        attachmentId: string;
        variant?: 'thumb' | 'preview' | 'original';
      }): Promise<unknown> => ipcRenderer.invoke('platform:chat:getAttachmentLocalPath', input),
      getAttachmentUrl: (input: {
        attachmentId: string;
        variant?: 'thumb' | 'preview' | 'original';
      }): Promise<unknown> => ipcRenderer.invoke('platform:chat:getAttachmentUrl', input),
      markRead: (input: {
        conversationId: string;
        seq: number;
      }): Promise<{ lastReadSeq: number }> => ipcRenderer.invoke('platform:chat:markRead', input),
      queuePendingAction: (input: {
        actionType: 'read' | 'recall' | 'report';
        conversationId?: string;
        payload?: Record<string, unknown>;
      }): Promise<{ id: string }> => ipcRenderer.invoke('platform:chat:queuePendingAction', input),
      flushPendingActions: (): Promise<{
        done: number;
        retried: number;
        dropped: number;
        messages?: unknown[];
      }> => ipcRenderer.invoke('platform:chat:flushPendingActions'),
      clearConversation: (input: {
        conversationId: string;
      }): Promise<{ removedMessages: number; removedAttachments: number }> =>
        ipcRenderer.invoke('platform:chat:clearConversation', input),
      setAttachmentLimit: (input: {
        limitBytes: number;
      }): Promise<{ evicted: string[]; freedBytes: number }> =>
        ipcRenderer.invoke('platform:chat:setAttachmentLimit', input),
      usage: (): Promise<unknown> => ipcRenderer.invoke('platform:chat:usage'),
      realtimeStart: (): Promise<{ ok: true }> => ipcRenderer.invoke('platform:chat:realtimeStart'),
      realtimeStop: (): Promise<{ ok: true }> => ipcRenderer.invoke('platform:chat:realtimeStop'),
      onSyncHint: (callback: (hint: { cursor: number | null }) => void): (() => void) => {
        const listener = (_event: unknown, hint: { cursor?: unknown }) => {
          callback({ cursor: typeof hint?.cursor === 'number' ? hint.cursor : null });
        };
        ipcRenderer.on('chat:sync-hint', listener);
        return () => {
          ipcRenderer.removeListener('chat:sync-hint', listener);
        };
      },
      onRealtimeStatus: (
        callback: (payload: { status: string; detail: string | null }) => void,
      ): (() => void) => {
        const listener = (
          _event: unknown,
          payload: { status?: unknown; detail?: unknown } | undefined,
        ) => {
          callback({
            status: typeof payload?.status === 'string' ? payload.status : 'idle',
            detail: typeof payload?.detail === 'string' ? payload.detail : null,
          });
        };
        ipcRenderer.on('chat:realtime-status', listener);
        return () => {
          ipcRenderer.removeListener('chat:realtime-status', listener);
        };
      },
    },
  },
  /**
   * Syncs nativeTheme.themeSource so the macOS vibrancy material follows the
   * in-app theme (mode-watcher owns the UI theme; the native blur does not).
   */
  setNativeThemeSource: (mode: 'light' | 'dark' | 'system'): Promise<void> =>
    ipcRenderer.invoke('window:setThemeSource', mode),
  /** P13 任务 6 诊断: reveals `{dataHome}/logs` in the OS file manager. */
  openLogsDir: (): Promise<void> => ipcRenderer.invoke('shell:openLogsDir'),
  /** Bot 文件卡片：用系统默认程序打开 / 在文件管理器中显示。 */
  openPath: (target: string): Promise<void> => ipcRenderer.invoke('shell:openPath', target),
  showItemInFolder: (target: string): Promise<void> =>
    ipcRenderer.invoke('shell:showItemInFolder', target),
  /** 消息附件：按会话 id + relPath 解析本机绝对路径（无效 / 不存在返回 null）。 */
  resolveAttachmentPath: (conversationId: string, relPath: string): Promise<string | null> =>
    ipcRenderer.invoke('shell:resolveAttachmentPath', conversationId, relPath),
  /** 文件卡「打开方式」：本机可打开该文件的应用（macOS LaunchServices / Linux XDG；Windows 走系统选择器）。 */
  listFileApps: (
    target: string,
  ): Promise<Array<{ path: string; name: string; icon: string | null }>> =>
    ipcRenderer.invoke('shell:listFileApps', target),
  /** 文件卡「打开方式」：用指定应用打开文件。 */
  openWithApp: (target: string, appPath: string): Promise<void> =>
    ipcRenderer.invoke('shell:openWithApp', target, appPath),
  /** 文件卡「打开方式」：系统自带的应用选择器（Windows；应用由用户选）。 */
  openWithPicker: (target: string): Promise<void> =>
    ipcRenderer.invoke('shell:openWithPicker', target),
  /** FileViewer HTML 预览（docs/design/47）：预览页外链转交系统浏览器；scheme 白名单在主进程兜底。 */
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('shell:openExternal', url),
  /** P13 任务 4 引导步骤 3: posts a test notification (macOS permission prompt). */
  sendTestNotification: (title: string, body: string): Promise<void> =>
    ipcRenderer.invoke('notify:test', title, body),
  /**
   * 输入组件「+ → 截图」：主进程抓每块屏幕并弹全屏框选 overlay，选完返回裁剪后的
   * PNG data URL；取消返回 `{ ok: false, canceled: true }`，失败带 errorCode。
   */
  captureScreenshot: (): Promise<ScreenshotCaptureResult> =>
    ipcRenderer.invoke('screenshot:capture'),
  /** 截图框选 overlay 窗口：取本窗口的当前会话配置（预热复用窗口 / 按需创建都靠它补齐）。 */
  screenshotOverlayInit: (): Promise<ScreenshotOverlaySessionConfig | null> =>
    ipcRenderer.invoke('screenshot-overlay:init'),
  /** 截图框选 overlay 窗口：主进程推送新会话（屏幕截图 + 显示器信息）。 */
  onScreenshotOverlayBegin: (
    callback: (config: ScreenshotOverlaySessionConfig) => void,
  ): (() => void) => {
    const listener = (_event: unknown, config: ScreenshotOverlaySessionConfig) => callback(config);
    ipcRenderer.on('screenshot-overlay:begin', listener);
    return () => {
      ipcRenderer.removeListener('screenshot-overlay:begin', listener);
    };
  },
  /** 截图框选 overlay 窗口：主进程通知会话结束（复位并释放旧图）。 */
  onScreenshotOverlayEnd: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on('screenshot-overlay:end', listener);
    return () => {
      ipcRenderer.removeListener('screenshot-overlay:end', listener);
    };
  },
  /** 截图框选 overlay 窗口：截图已渲染首帧，通知主进程显示窗口。 */
  screenshotOverlayReady: (): void => {
    ipcRenderer.send('screenshot-overlay:ready');
  },
  /** 截图框选 overlay 窗口：取可悬停吸附的应用窗口列表（全局 DIP 坐标）。 */
  screenshotOverlayWindows: (): Promise<ScreenshotWindowCandidate[]> =>
    ipcRenderer.invoke('screenshot-overlay:windows'),
  /** 截图框选 overlay 窗口：保存合成后的选区 PNG（主进程弹原生保存对话框）。 */
  screenshotOverlaySave: (payload: ScreenshotPngPayload): Promise<ScreenshotSaveResult> =>
    ipcRenderer.invoke('screenshot-overlay:save', payload),
  /** 截图框选 overlay 窗口：把选区画面钉在桌面最上层。 */
  screenshotOverlayPin: (payload: ScreenshotPngPayload): Promise<ScreenshotPinResult> =>
    ipcRenderer.invoke('screenshot-overlay:pin', payload),
  /** 截图框选 overlay 窗口：提交选区裁剪结果或取消。 */
  screenshotOverlayDone: (result: ScreenshotOverlayDone): void => {
    ipcRenderer.send('screenshot-overlay:done', result);
  },
  /** 钉图窗口：取要显示的图像配置（非钉图窗口返回 null）。 */
  screenshotPinInit: (): Promise<ScreenshotPinConfig | null> =>
    ipcRenderer.invoke('screenshot-pin:init'),
  /** 钉图窗口：关闭自己。 */
  screenshotPinClose: (): Promise<void> => ipcRenderer.invoke('screenshot-pin:close'),
  /** 钉图窗口：首帧图像已就绪，通知主进程显示窗口（避免先露背景）。 */
  screenshotPinReady: (): void => {
    ipcRenderer.send('screenshot-pin:ready');
  },
  /**
   * 传感器系统权限（docs/design/31-sensors.md，D76；由 26 号的 mic* 泛化）：
   * 状态查询、主动拉起系统授权弹框（仅 macOS not-determined 时有系统反馈）、
   * 深链打开系统设置对应面板（已拒绝后的唯一去路）。
   */
  sensorPermissionStatus: (
    kind: SensorKind,
  ): Promise<'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'> =>
    ipcRenderer.invoke('sensor:permission:status', kind),
  sensorPermissionRequest: (kind: SensorKind): Promise<boolean> =>
    ipcRenderer.invoke('sensor:permission:request', kind),
  sensorOpenSettings: (kind: SensorKind): Promise<void> =>
    ipcRenderer.invoke('sensor:permission:openSettings', kind),
  /**
   * P13 任务 3: verdict of applying the launch-at-login setting to the OS
   * ({ outcome: 'applied' | 'failed', enabled, reason? }); pushed after each
   * settings change (packaged builds only — dev/e2e never touch login items).
   */
  onAutostartResult: (
    callback: (result: { outcome: string; enabled: boolean; reason?: string }) => void,
  ): (() => void) => {
    const listener = (
      _event: unknown,
      result: { outcome: string; enabled: boolean; reason?: string },
    ) => callback(result);
    ipcRenderer.on('autostart:result', listener);
    return () => {
      ipcRenderer.removeListener('autostart:result', listener);
    };
  },
  /** P11 查看窗口: shows the bot's browser page for this conversation (任务 5). */
  showBotBrowser: (
    botId: string,
    conversationId: string,
    title: string,
    labels?: { agent: string; user: string; handback: string },
  ): Promise<void> => ipcRenderer.invoke('browser:show', botId, conversationId, title, labels),
  /**
   * 组件「在新窗口打开」（widget-window.md）：把 { messageId, card } 交给主进程起独立
   * 窗口。主进程按 widgetCardSchema 重验后再开窗；打开方负责随后关闭覆盖层（移交语义）。
   */
  openWidgetWindow: (input: { messageId: string; card: unknown }): Promise<{ opened: boolean }> =>
    ipcRenderer.invoke('window:openWidget', input),
  /**
   * 左栏 Bot 双击「摘出独立对话窗口」：主进程按 botId 去重（已开则聚焦），窗口只渲染该
   * Bot 的对话组件（`?kcWindow=bot&botId=…`）；入参在主进程重验。
   */
  openBotChatWindow: (input: {
    botId: string;
    conversationId?: string;
    title?: string;
  }): Promise<{ opened: boolean }> => ipcRenderer.invoke('window:openBotChat', input),
  /** 独立对话窗口里的设置深链交给主窗口打开设置页（对话窗口不渲染设置页）。 */
  openMainSettings: (input: {
    section?: string | null;
    anchor?: string | null;
  }): Promise<{ ok: boolean }> => ipcRenderer.invoke('window:openMainSettings', input),
  /** 主窗口：独立对话窗口请求打开设置页（window:openMainSettings → 主进程转发）。 */
  onOpenSettings: (
    callback: (payload: { section: string | null; anchor: string | null }) => void,
  ): (() => void) => {
    const listener = (
      _event: unknown,
      payload: { section?: string | null; anchor?: string | null },
    ) =>
      callback({
        section: payload?.section ?? null,
        anchor: payload?.anchor ?? null,
      });
    ipcRenderer.on('open-settings', listener);
    return () => {
      ipcRenderer.removeListener('open-settings', listener);
    };
  },
  /**
   * 组件窗口的启动载荷（主进程在 did-finish-load 后推送一次；窗口模式渲染层据此挂
   * WidgetRuntime）。只在该窗口模式页面上监听。
   */
  onWidgetWindowPayload: (
    callback: (payload: { messageId: string; card: unknown }) => void,
  ): (() => void) => {
    const listener = (_event: unknown, payload: { messageId: string; card: unknown }) =>
      callback(payload);
    ipcRenderer.on('widget-window:payload', listener);
    return () => {
      ipcRenderer.removeListener('widget-window:payload', listener);
    };
  },
  /** 强制释放该 (Bot, 对话) 的浏览器页面（接管中也直接关；会话数据保留）。 */
  closeBotBrowser: (botId: string, conversationId: string): Promise<void> =>
    ipcRenderer.invoke('browser:close', botId, conversationId),
  /**
   * D105 / P-B2 计算机操控（docs/design/52 §3）：用户 kill switch 直达 main（不经 core，
   * core 卡死也要能停）+ 宿主 TCC 权限三态与系统设置深链（设置页引导区块）。
   */
  computerStop: (reason?: string): Promise<{ stopped: boolean }> =>
    ipcRenderer.invoke('computer:stop', reason),
  computerPermissionStatus: (): Promise<{
    accessibility: 'granted' | 'not-granted' | 'unknown';
    screenRecording: 'granted' | 'not-granted' | 'unknown';
    directCapture: 'granted' | 'not-granted' | 'unknown';
  }> => ipcRenderer.invoke('computer:permissions-status'),
  computerPermissionProbeCapture: (): Promise<{
    status: {
      accessibility: 'granted' | 'not-granted' | 'unknown';
      screenRecording: 'granted' | 'not-granted' | 'unknown';
      directCapture: 'granted' | 'not-granted' | 'unknown';
    };
    reason: string | null;
  }> => ipcRenderer.invoke('computer:permissions-probe-capture'),
  computerPermissionOpen: (permission: 'accessibility' | 'screen-recording'): Promise<void> =>
    ipcRenderer.invoke('computer:permissions-open', permission),
  /** 设置页可用性行：重新握手并落盘（computer-use-capabilities.json），失败原因随结果返回。 */
  computerCapabilitiesStatus: (): Promise<{
    available: boolean;
    error: string | null;
    checkedAt: number;
  }> => ipcRenderer.invoke('computer:capabilities-status'),
  /**
   * 电源控制（docs/design/70-macos-power-helper.md）：设置页状态与安装 / 卸载 / 取消。
   * macOS 经 osascript、Linux 经 pkexec 在安装 / 卸载时弹一次管理员授权（Windows 无需安装）；
   * 运行期的关机 / 重启 / 休眠只走端口 B powerControl.invoke（不弹任何授权或确认框）。
   */
  powerStatus: (): Promise<PowerHostStatus> => ipcRenderer.invoke('power:status'),
  powerInstall: (): Promise<PowerHostActionResult> => ipcRenderer.invoke('power:install'),
  powerUninstall: (): Promise<PowerHostActionResult> => ipcRenderer.invoke('power:uninstall'),
  powerCancel: (): Promise<PowerHostActionResult> => ipcRenderer.invoke('power:cancel'),
  /** Open bot browser pages (bot × conversation); pushed on every open / close. */
  getBotBrowserPages: (): Promise<Array<{ botId: string; conversationId: string }>> =>
    ipcRenderer.invoke('browser:pages'),
  onBotBrowserPagesChanged: (
    callback: (pages: Array<{ botId: string; conversationId: string }>) => void,
  ): (() => void) => {
    const listener = (_event: unknown, pages: Array<{ botId: string; conversationId: string }>) =>
      callback(pages);
    ipcRenderer.on('browser:pages', listener);
    return () => {
      ipcRenderer.removeListener('browser:pages', listener);
    };
  },
  onCoreProcessState: (callback: (state: string) => void): (() => void) => {
    const listener = (_event: unknown, state: string) => callback(state);
    ipcRenderer.on('core-process-state', listener);
    return () => {
      ipcRenderer.removeListener('core-process-state', listener);
    };
  },
  /** Notification click → open the window on this conversation (P03). */
  onNavigateConversation: (callback: (conversationId: string) => void): (() => void) => {
    const listener = (_event: unknown, conversationId: string) => callback(conversationId);
    ipcRenderer.on('navigate-conversation', listener);
    return () => {
      ipcRenderer.removeListener('navigate-conversation', listener);
    };
  },
  /** D96: 托盘「连接手机…」→ 打开窗口并弹出配对二维码小窗。 */
  onOpenRemotePairing: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on('open-remote-pairing', listener);
    return () => {
      ipcRenderer.removeListener('open-remote-pairing', listener);
    };
  },
  // --- P13 任务 2: update gate surface (P13-B consumes the UI) ---------------
  /** Latest update-gate snapshot (safe to call before the first push). */
  updateStatus: (): Promise<unknown> => ipcRenderer.invoke('update:status'),
  /**
   * User-confirmed install: interrupts in-flight executions (gate cancels via
   * core), waits for them to settle, then quits and installs.
   */
  installUpdateNow: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('update:installNow'),
  /** Manual update check. */
  checkForUpdate: (): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('update:checkNow'),
  /**
   * 「继续等待」(BR-P13-002): re-arms the gate's drain poll after the user
   * deferred the interrupt decision.
   */
  keepWaitingOnUpdate: (): Promise<void> => ipcRenderer.invoke('update:keepWaiting'),
  /**
   * 「取消更新」：停下本次下载并跳过该版本（gate 相位守卫：仅 downloading
   * 有效；跳过版本持久化，不再自动下载；设置页手动检查仍可查到并手动下载）。
   */
  cancelUpdateDownload: (): Promise<void> => ipcRenderer.invoke('update:cancelDownload'),
  /**
   * 「下载此版本」：手动检查查到被跳过的版本（available-skipped）后，设置页
   * 的显式下载入口——移出跳过集合并手动启动下载。失败经 { ok, message } 回传，
   * 由调用方提示。
   */
  downloadSkippedUpdate: (version: string): Promise<{ ok: boolean; message?: string }> =>
    ipcRenderer.invoke('update:downloadSkipped', version),
  /**
   * dev/e2e-only seam (DCE'd from packaged builds, same mechanism as the
   * mock-LLM seeding): drives the REAL gate through evaluate() so e2e can
   * exercise the production transition without a real update feed.
   */
  ...(__KEPCUP_TEST_HOOKS__
    ? {
        testGateEvaluate: (version: string): Promise<void> =>
          ipcRenderer.invoke('update:testEvaluate', version),
      }
    : {}),
  /** Pushed on every gate transition (payload matches updateStatusPayloadSchema). */
  onUpdateStatus: (callback: (status: unknown) => void): (() => void) => {
    const listener = (_event: unknown, status: unknown) => callback(status);
    ipcRenderer.on('update:status', listener);
    return () => {
      ipcRenderer.removeListener('update:status', listener);
    };
  },
};

contextBridge.exposeInMainWorld('kepcup', api);

export type PreloadApi = typeof api;
