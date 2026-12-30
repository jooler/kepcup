import { asApiError } from './errors.js';
import type {
  ChatApi,
  CreateConversationInput,
  CreateConversationResult,
  CreateImFriendRequestInput,
  ImAttachmentDownloadUrl,
  ImContact,
  ImContactListResult,
  ImConversationListResult,
  ImFriendRequest,
  ImFriendRequestListResult,
  ImGroupMemberRole,
  ImMessageListResult,
  ImMessageSearchResult,
  ImSyncResult,
  ImUserSearchResult,
  ImUserSummary,
  SendMessageBody,
  ServerAttachment,
  ServerConversation,
  ServerMessage,
  UpdateConversationInput,
  UpdateImContactMetaInput,
  UploadAttachmentInput,
} from './types.js';

/**
 * 与 `@kepcup/shared` 的 ConnectClient 用户侧 IM 方法结构兼容的最小面。
 * 采用结构类型避免本包对 shared 的运行时依赖；桌面主进程直接把 ConnectClient 传进来。
 */
export interface ConnectImClientLike {
  listConversations(
    query?: { cursor?: string; limit?: number },
    signal?: AbortSignal,
  ): Promise<ImConversationListResult>;
  getConversation(conversationId: string, signal?: AbortSignal): Promise<ServerConversation>;
  listMessages(
    conversationId: string,
    query?: { beforeSeq?: number; afterSeq?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<ImMessageListResult>;
  sendMessage(
    conversationId: string,
    body: SendMessageBody,
    signal?: AbortSignal,
  ): Promise<ServerMessage>;
  uploadImAttachment(
    conversationId: string,
    file: Blob,
    options?: { fileName?: string; signal?: AbortSignal },
  ): Promise<ServerAttachment>;
  downloadImAttachment(
    attachmentId: string,
    options?: { variant?: 'thumb' | 'preview' | 'original'; signal?: AbortSignal },
  ): Promise<ImAttachmentDownloadUrl>;
  syncImEvents(
    query?: { cursor?: number; limit?: number },
    signal?: AbortSignal,
  ): Promise<ImSyncResult>;
  markConversationRead(
    conversationId: string,
    body: { seq: number },
    signal?: AbortSignal,
  ): Promise<void>;
  createConversation(
    body: CreateConversationInput,
    signal?: AbortSignal,
  ): Promise<CreateConversationResult>;
  getOrCreateSelfConversation(signal?: AbortSignal): Promise<ServerConversation>;
  recallMessage(conversationId: string, messageId: string, signal?: AbortSignal): Promise<void>;
  createReport(
    body: { messageId: string; category: string; description?: string },
    signal?: AbortSignal,
  ): Promise<{ id: string; status: string }>;
  searchImUsers(
    query: { q: string; limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<ImUserSearchResult>;
  getImUserProfile(userId: string, signal?: AbortSignal): Promise<ImUserSummary>;
  searchImMessages(
    query: { q: string; limit?: number; cursor?: string },
    signal?: AbortSignal,
  ): Promise<ImMessageSearchResult>;
  listImContacts(signal?: AbortSignal): Promise<ImContactListResult>;
  updateImContactMeta(
    userId: string,
    body: UpdateImContactMetaInput,
    signal?: AbortSignal,
  ): Promise<ImContact>;
  clearImContactMeta(userId: string, signal?: AbortSignal): Promise<void>;
  deleteImContact(userId: string, signal?: AbortSignal): Promise<void>;
  blockImContact(userId: string, signal?: AbortSignal): Promise<ImContact>;
  unblockImContact(userId: string, signal?: AbortSignal): Promise<ImContact>;
  listImFriendRequests(signal?: AbortSignal): Promise<ImFriendRequestListResult>;
  createImFriendRequest(
    body: CreateImFriendRequestInput,
    signal?: AbortSignal,
  ): Promise<ImFriendRequest>;
  acceptImFriendRequest(requestId: string, signal?: AbortSignal): Promise<ImFriendRequest>;
  rejectImFriendRequest(requestId: string, signal?: AbortSignal): Promise<ImFriendRequest>;
  updateConversation(
    conversationId: string,
    body: UpdateConversationInput,
    signal?: AbortSignal,
  ): Promise<ServerConversation>;
  leaveConversation(conversationId: string, signal?: AbortSignal): Promise<void>;
  addConversationMembers(
    conversationId: string,
    body: { userIds: string[] },
    signal?: AbortSignal,
  ): Promise<ServerConversation>;
  removeConversationMember(
    conversationId: string,
    userId: string,
    signal?: AbortSignal,
  ): Promise<void>;
  updateConversationMemberRole(
    conversationId: string,
    userId: string,
    body: { role: ImGroupMemberRole },
    signal?: AbortSignal,
  ): Promise<ServerConversation>;
}

/** 把 ConnectClient（token 由主进程注入）适配为仓储层使用的 ChatApi。 */
export function createChatApiFromConnectClient(client: ConnectImClientLike): ChatApi {
  return {
    listConversations: (query, signal) => client.listConversations(query, signal),
    getConversation: (conversationId, signal) => client.getConversation(conversationId, signal),
    listMessages: (conversationId, query, signal) =>
      client.listMessages(conversationId, query, signal),
    sendMessage: (conversationId, body, signal) => client.sendMessage(conversationId, body, signal),
    uploadImAttachment: (
      conversationId: string,
      file: UploadAttachmentInput,
      signal?: AbortSignal,
    ) => {
      const blob = new Blob([Buffer.from(file.bytes)], { type: 'application/octet-stream' });
      return client.uploadImAttachment(conversationId, blob, {
        fileName: file.fileName,
        ...(signal === undefined ? {} : { signal }),
      });
    },
    downloadImAttachment: (attachmentId, query, signal) =>
      client.downloadImAttachment(attachmentId, {
        ...(query?.variant === undefined ? {} : { variant: query.variant }),
        ...(signal === undefined ? {} : { signal }),
      }),
    syncImEvents: (query, signal) => client.syncImEvents(query, signal),
    markConversationRead: (conversationId, body, signal) =>
      client.markConversationRead(conversationId, body, signal),
    createConversation: (body, signal) => client.createConversation(body, signal),
    getOrCreateSelfConversation: (signal) => client.getOrCreateSelfConversation(signal),
    recallMessage: (conversationId, messageId, signal) =>
      client.recallMessage(conversationId, messageId, signal),
    createReport: (body, signal) => client.createReport(body, signal),
    searchImUsers: (query, signal) => client.searchImUsers(query, signal),
    getImUserProfile: (userId, signal) => client.getImUserProfile(userId, signal),
    searchImMessages: (query, signal) => client.searchImMessages(query, signal),
    listImContacts: (signal) => client.listImContacts(signal),
    updateImContactMeta: (userId, body, signal) => client.updateImContactMeta(userId, body, signal),
    clearImContactMeta: (userId, signal) => client.clearImContactMeta(userId, signal),
    deleteImContact: (userId, signal) => client.deleteImContact(userId, signal),
    blockImContact: (userId, signal) => client.blockImContact(userId, signal),
    unblockImContact: (userId, signal) => client.unblockImContact(userId, signal),
    listImFriendRequests: (signal) => client.listImFriendRequests(signal),
    createImFriendRequest: (body, signal) => client.createImFriendRequest(body, signal),
    acceptImFriendRequest: (requestId, signal) => client.acceptImFriendRequest(requestId, signal),
    rejectImFriendRequest: (requestId, signal) => client.rejectImFriendRequest(requestId, signal),
    updateConversation: (conversationId, body, signal) =>
      client.updateConversation(conversationId, body, signal),
    leaveConversation: (conversationId, signal) => client.leaveConversation(conversationId, signal),
    addConversationMembers: (conversationId, body, signal) =>
      client.addConversationMembers(conversationId, body, signal),
    removeConversationMember: (conversationId, userId, signal) =>
      client.removeConversationMember(conversationId, userId, signal),
    updateConversationMemberRole: (conversationId, userId, body, signal) =>
      client.updateConversationMemberRole(conversationId, userId, body, signal),
  };
}

/**
 * 401 时刷新一次令牌并重试（Connect 令牌轮换；refresh 返回 false 时原样抛出）。
 * 用于桌面主进程持有令牌的 ConnectClient 适配。
 */
export function withRetryOnUnauthorized(
  api: ChatApi,
  refresh: () => Promise<boolean> | boolean,
): ChatApi {
  const retry = async <T>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      const apiError = asApiError(error);
      if (apiError?.status !== 401) throw error;
      const refreshed = await refresh();
      if (!refreshed) throw error;
      return fn();
    }
  };
  return {
    listConversations: (query, signal) => retry(() => api.listConversations(query, signal)),
    getConversation: (conversationId, signal) =>
      retry(() => api.getConversation(conversationId, signal)),
    listMessages: (conversationId, query, signal) =>
      retry(() => api.listMessages(conversationId, query, signal)),
    sendMessage: (conversationId, body, signal) =>
      retry(() => api.sendMessage(conversationId, body, signal)),
    uploadImAttachment: (conversationId, file, signal) =>
      retry(() => api.uploadImAttachment(conversationId, file, signal)),
    downloadImAttachment: (attachmentId, query, signal) =>
      retry(() => api.downloadImAttachment(attachmentId, query, signal)),
    syncImEvents: (query, signal) => retry(() => api.syncImEvents(query, signal)),
    markConversationRead: (conversationId, body, signal) =>
      retry(() => api.markConversationRead(conversationId, body, signal)),
    ...(api.createConversation === undefined
      ? {}
      : {
          createConversation: (body: CreateConversationInput, signal?: AbortSignal) =>
            retry(() => api.createConversation!(body, signal)),
        }),
    ...(api.getOrCreateSelfConversation === undefined
      ? {}
      : {
          getOrCreateSelfConversation: (signal?: AbortSignal) =>
            retry(() => api.getOrCreateSelfConversation!(signal)),
        }),
    ...(api.recallMessage === undefined
      ? {}
      : {
          recallMessage: (conversationId: string, messageId: string, signal?: AbortSignal) =>
            retry(() => api.recallMessage!(conversationId, messageId, signal)),
        }),
    ...(api.createReport === undefined
      ? {}
      : {
          createReport: (
            body: { messageId: string; category: string; description?: string },
            signal?: AbortSignal,
          ) => retry(() => api.createReport!(body, signal)),
        }),
    ...(api.searchImUsers === undefined
      ? {}
      : {
          searchImUsers: (
            query: { q: string; limit?: number; cursor?: string },
            signal?: AbortSignal,
          ) => retry(() => api.searchImUsers!(query, signal)),
        }),
    ...(api.getImUserProfile === undefined
      ? {}
      : {
          getImUserProfile: (userId: string, signal?: AbortSignal) =>
            retry(() => api.getImUserProfile!(userId, signal)),
        }),
    ...(api.searchImMessages === undefined
      ? {}
      : {
          searchImMessages: (
            query: { q: string; limit?: number; cursor?: string },
            signal?: AbortSignal,
          ) => retry(() => api.searchImMessages!(query, signal)),
        }),
    ...(api.listImContacts === undefined
      ? {}
      : {
          listImContacts: (signal?: AbortSignal) => retry(() => api.listImContacts!(signal)),
        }),
    ...(api.updateImContactMeta === undefined
      ? {}
      : {
          updateImContactMeta: (
            userId: string,
            body: UpdateImContactMetaInput,
            signal?: AbortSignal,
          ) => retry(() => api.updateImContactMeta!(userId, body, signal)),
        }),
    ...(api.clearImContactMeta === undefined
      ? {}
      : {
          clearImContactMeta: (userId: string, signal?: AbortSignal) =>
            retry(() => api.clearImContactMeta!(userId, signal)),
        }),
    ...(api.deleteImContact === undefined
      ? {}
      : {
          deleteImContact: (userId: string, signal?: AbortSignal) =>
            retry(() => api.deleteImContact!(userId, signal)),
        }),
    ...(api.blockImContact === undefined
      ? {}
      : {
          blockImContact: (userId: string, signal?: AbortSignal) =>
            retry(() => api.blockImContact!(userId, signal)),
        }),
    ...(api.unblockImContact === undefined
      ? {}
      : {
          unblockImContact: (userId: string, signal?: AbortSignal) =>
            retry(() => api.unblockImContact!(userId, signal)),
        }),
    ...(api.listImFriendRequests === undefined
      ? {}
      : {
          listImFriendRequests: (signal?: AbortSignal) =>
            retry(() => api.listImFriendRequests!(signal)),
        }),
    ...(api.createImFriendRequest === undefined
      ? {}
      : {
          createImFriendRequest: (body: CreateImFriendRequestInput, signal?: AbortSignal) =>
            retry(() => api.createImFriendRequest!(body, signal)),
        }),
    ...(api.acceptImFriendRequest === undefined
      ? {}
      : {
          acceptImFriendRequest: (requestId: string, signal?: AbortSignal) =>
            retry(() => api.acceptImFriendRequest!(requestId, signal)),
        }),
    ...(api.rejectImFriendRequest === undefined
      ? {}
      : {
          rejectImFriendRequest: (requestId: string, signal?: AbortSignal) =>
            retry(() => api.rejectImFriendRequest!(requestId, signal)),
        }),
    ...(api.updateConversation === undefined
      ? {}
      : {
          updateConversation: (
            conversationId: string,
            body: UpdateConversationInput,
            signal?: AbortSignal,
          ) => retry(() => api.updateConversation!(conversationId, body, signal)),
        }),
    ...(api.leaveConversation === undefined
      ? {}
      : {
          leaveConversation: (conversationId: string, signal?: AbortSignal) =>
            retry(() => api.leaveConversation!(conversationId, signal)),
        }),
    ...(api.addConversationMembers === undefined
      ? {}
      : {
          addConversationMembers: (
            conversationId: string,
            body: { userIds: string[] },
            signal?: AbortSignal,
          ) => retry(() => api.addConversationMembers!(conversationId, body, signal)),
        }),
    ...(api.removeConversationMember === undefined
      ? {}
      : {
          removeConversationMember: (
            conversationId: string,
            userId: string,
            signal?: AbortSignal,
          ) => retry(() => api.removeConversationMember!(conversationId, userId, signal)),
        }),
    ...(api.updateConversationMemberRole === undefined
      ? {}
      : {
          updateConversationMemberRole: (
            conversationId: string,
            userId: string,
            body: { role: ImGroupMemberRole },
            signal?: AbortSignal,
          ) => retry(() => api.updateConversationMemberRole!(conversationId, userId, body, signal)),
        }),
  };
}
