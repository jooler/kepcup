import type {
  AttachmentVariant,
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
  ServerEvent,
  ServerMessage,
  UpdateConversationInput,
  UpdateImContactMetaInput,
  UploadAttachmentInput,
} from '../src/index.js';

type MaybePromise<T> = T | Promise<T>;

/** 可编排行为的 Connect IM API 假实现（测试用）。 */
export class FakeChatApi implements ChatApi {
  conversations: ServerConversation[] = [];
  messagesByConversation = new Map<string, ServerMessage[]>();
  events: ServerEvent[] = [];
  syncCursor = 0;
  resyncRequired = false;

  getConversationImpl?: (conversationId: string) => MaybePromise<ServerConversation>;
  createConversationImpl?: (
    body: CreateConversationInput,
  ) => MaybePromise<CreateConversationResult>;
  getOrCreateSelfConversationImpl?: () => MaybePromise<ServerConversation>;
  listConversationsImpl?: (query?: {
    cursor?: string;
    limit?: number;
  }) => MaybePromise<ImConversationListResult>;
  listMessagesImpl?: (
    conversationId: string,
    query?: { beforeSeq?: number; afterSeq?: number; limit?: number },
  ) => MaybePromise<ImMessageListResult>;
  sendMessageImpl?: (conversationId: string, body: SendMessageBody) => MaybePromise<ServerMessage>;
  uploadImpl?: (
    conversationId: string,
    file: UploadAttachmentInput,
  ) => MaybePromise<ServerAttachment>;
  downloadImpl?: (
    attachmentId: string,
    query?: { variant?: AttachmentVariant },
  ) => MaybePromise<ImAttachmentDownloadUrl>;
  syncImpl?: (query?: { cursor?: number; limit?: number }) => MaybePromise<ImSyncResult>;
  markReadImpl?: (conversationId: string, body: { seq: number }) => MaybePromise<void>;
  recallImpl?: (conversationId: string, messageId: string) => MaybePromise<void>;
  reportImpl?: (body: {
    messageId: string;
    category: string;
    description?: string;
  }) => MaybePromise<{ id: string; status: string }>;
  searchImUsersImpl?: (query: {
    q: string;
    limit?: number;
    cursor?: string;
  }) => MaybePromise<ImUserSearchResult>;
  getImUserProfileImpl?: (userId: string) => MaybePromise<ImUserSummary>;
  searchImMessagesImpl?: (query: {
    q: string;
    limit?: number;
    cursor?: string;
  }) => MaybePromise<ImMessageSearchResult>;
  listImContactsImpl?: () => MaybePromise<ImContactListResult>;
  updateImContactMetaImpl?: (
    userId: string,
    body: UpdateImContactMetaInput,
  ) => MaybePromise<ImContact>;
  clearImContactMetaImpl?: (userId: string) => MaybePromise<void>;
  deleteImContactImpl?: (userId: string) => MaybePromise<void>;
  blockImContactImpl?: (userId: string) => MaybePromise<ImContact>;
  unblockImContactImpl?: (userId: string) => MaybePromise<ImContact>;
  listImFriendRequestsImpl?: () => MaybePromise<ImFriendRequestListResult>;
  createImFriendRequestImpl?: (body: CreateImFriendRequestInput) => MaybePromise<ImFriendRequest>;
  acceptImFriendRequestImpl?: (requestId: string) => MaybePromise<ImFriendRequest>;
  rejectImFriendRequestImpl?: (requestId: string) => MaybePromise<ImFriendRequest>;
  updateConversationImpl?: (
    conversationId: string,
    body: UpdateConversationInput,
  ) => MaybePromise<ServerConversation>;
  leaveConversationImpl?: (conversationId: string) => MaybePromise<void>;
  addConversationMembersImpl?: (
    conversationId: string,
    body: { userIds: string[] },
  ) => MaybePromise<ServerConversation>;
  removeConversationMemberImpl?: (conversationId: string, userId: string) => MaybePromise<void>;
  updateConversationMemberRoleImpl?: (
    conversationId: string,
    userId: string,
    body: { role: ImGroupMemberRole },
  ) => MaybePromise<ServerConversation>;

  readonly calls = {
    getConversation: [] as string[],
    createConversation: [] as CreateConversationInput[],
    getOrCreateSelfConversation: 0,
    listConversations: [] as Array<{ cursor?: string; limit?: number } | undefined>,
    listMessages: [] as Array<{
      conversationId: string;
      query?: { beforeSeq?: number; afterSeq?: number; limit?: number };
    }>,
    sendMessage: [] as Array<{ conversationId: string; body: SendMessageBody }>,
    upload: [] as Array<{ conversationId: string; file: UploadAttachmentInput }>,
    download: [] as Array<{ attachmentId: string; variant?: AttachmentVariant }>,
    sync: [] as Array<{ cursor?: number; limit?: number } | undefined>,
    markRead: [] as Array<{ conversationId: string; seq: number }>,
    recall: [] as Array<{ conversationId: string; messageId: string }>,
    report: [] as Array<{ messageId: string; category: string; description?: string }>,
    searchImUsers: [] as Array<{ q: string; limit?: number; cursor?: string }>,
    getImUserProfile: [] as string[],
    searchImMessages: [] as Array<{ q: string; limit?: number; cursor?: string }>,
    listImContacts: 0,
    updateImContactMeta: [] as Array<{ userId: string; body: UpdateImContactMetaInput }>,
    clearImContactMeta: [] as string[],
    deleteImContact: [] as string[],
    blockImContact: [] as string[],
    unblockImContact: [] as string[],
    listImFriendRequests: 0,
    createImFriendRequest: [] as CreateImFriendRequestInput[],
    acceptImFriendRequest: [] as string[],
    rejectImFriendRequest: [] as string[],
    updateConversation: [] as Array<{ conversationId: string; body: UpdateConversationInput }>,
    leaveConversation: [] as string[],
    addConversationMembers: [] as Array<{ conversationId: string; userIds: string[] }>,
    removeConversationMember: [] as Array<{ conversationId: string; userId: string }>,
    updateConversationMemberRole: [] as Array<{
      conversationId: string;
      userId: string;
      role: ImGroupMemberRole;
    }>,
  };

  async getConversation(
    conversationId: string,
    _signal?: AbortSignal,
  ): Promise<ServerConversation> {
    this.calls.getConversation.push(conversationId);
    if (this.getConversationImpl !== undefined) return this.getConversationImpl(conversationId);
    const found = this.conversations.find((c) => c.id === conversationId);
    if (found === undefined) throw new Error(`conversation ${conversationId} not found`);
    return found;
  }

  async createConversation(
    body: CreateConversationInput,
    _signal?: AbortSignal,
  ): Promise<CreateConversationResult> {
    this.calls.createConversation.push(body);
    if (this.createConversationImpl !== undefined) return this.createConversationImpl(body);
    throw new Error('createConversationImpl not configured');
  }

  async getOrCreateSelfConversation(_signal?: AbortSignal): Promise<ServerConversation> {
    this.calls.getOrCreateSelfConversation += 1;
    if (this.getOrCreateSelfConversationImpl !== undefined) {
      return this.getOrCreateSelfConversationImpl();
    }
    throw new Error('getOrCreateSelfConversationImpl not configured');
  }

  async listConversations(
    query?: { cursor?: string; limit?: number },
    _signal?: AbortSignal,
  ): Promise<ImConversationListResult> {
    this.calls.listConversations.push(query);
    if (this.listConversationsImpl !== undefined) return this.listConversationsImpl(query);
    return { items: this.conversations, nextCursor: null };
  }

  async listMessages(
    conversationId: string,
    query?: { beforeSeq?: number; afterSeq?: number; limit?: number },
    _signal?: AbortSignal,
  ): Promise<ImMessageListResult> {
    this.calls.listMessages.push(
      query === undefined ? { conversationId } : { conversationId, query },
    );
    if (this.listMessagesImpl !== undefined) return this.listMessagesImpl(conversationId, query);
    const items = this.messagesByConversation.get(conversationId) ?? [];
    const limit = query?.limit ?? 50;
    if (query?.beforeSeq !== undefined) {
      const filtered = items.filter((m) => m.seq < query.beforeSeq!).sort((a, b) => a.seq - b.seq);
      return { items: filtered.slice(-limit), hasMore: filtered.length > limit };
    }
    if (query?.afterSeq !== undefined) {
      const filtered = items.filter((m) => m.seq > query.afterSeq!).sort((a, b) => a.seq - b.seq);
      return { items: filtered.slice(0, limit), hasMore: filtered.length > limit };
    }
    return {
      items: items
        .slice()
        .sort((a, b) => a.seq - b.seq)
        .slice(-limit),
      hasMore: items.length > limit,
    };
  }

  async sendMessage(
    conversationId: string,
    body: SendMessageBody,
    _signal?: AbortSignal,
  ): Promise<ServerMessage> {
    this.calls.sendMessage.push({ conversationId, body });
    if (this.sendMessageImpl !== undefined) return this.sendMessageImpl(conversationId, body);
    throw new Error('sendMessageImpl not configured');
  }

  async uploadImAttachment(
    conversationId: string,
    file: UploadAttachmentInput,
    _signal?: AbortSignal,
  ): Promise<ServerAttachment> {
    this.calls.upload.push({ conversationId, file });
    if (this.uploadImpl !== undefined) return this.uploadImpl(conversationId, file);
    throw new Error('uploadImpl not configured');
  }

  async downloadImAttachment(
    attachmentId: string,
    query?: { variant?: AttachmentVariant },
    _signal?: AbortSignal,
  ): Promise<ImAttachmentDownloadUrl> {
    this.calls.download.push({
      attachmentId,
      ...(query?.variant === undefined ? {} : { variant: query.variant }),
    });
    if (this.downloadImpl !== undefined) return this.downloadImpl(attachmentId, query);
    throw new Error('downloadImpl not configured');
  }

  async syncImEvents(
    query?: { cursor?: number; limit?: number },
    _signal?: AbortSignal,
  ): Promise<ImSyncResult> {
    this.calls.sync.push(query);
    if (this.syncImpl !== undefined) return this.syncImpl(query);
    if (query?.cursor === undefined) {
      return { events: [], cursor: this.syncCursor, hasMore: false, resyncRequired: false };
    }
    if (this.resyncRequired) {
      return { events: [], cursor: this.syncCursor, hasMore: false, resyncRequired: true };
    }
    const pending = this.events
      .filter((event) => event.seq > query.cursor!)
      .sort((a, b) => a.seq - b.seq);
    const limit = query.limit ?? 100;
    const events = pending.slice(0, limit);
    const hasMore = pending.length > events.length;
    const cursor = events.length > 0 ? events[events.length - 1]!.seq : this.syncCursor;
    return { events, cursor, hasMore, resyncRequired: false };
  }

  async markConversationRead(
    conversationId: string,
    body: { seq: number },
    _signal?: AbortSignal,
  ): Promise<void> {
    this.calls.markRead.push({ conversationId, seq: body.seq });
    if (this.markReadImpl !== undefined) await this.markReadImpl(conversationId, body);
  }

  async recallMessage(
    conversationId: string,
    messageId: string,
    _signal?: AbortSignal,
  ): Promise<void> {
    this.calls.recall.push({ conversationId, messageId });
    if (this.recallImpl !== undefined) await this.recallImpl(conversationId, messageId);
  }

  async createReport(
    body: { messageId: string; category: string; description?: string },
    _signal?: AbortSignal,
  ): Promise<{ id: string; status: string }> {
    this.calls.report.push(body);
    if (this.reportImpl !== undefined) return this.reportImpl(body);
    return { id: 'report-1', status: 'pending' };
  }

  async searchImUsers(
    query: { q: string; limit?: number; cursor?: string },
    _signal?: AbortSignal,
  ): Promise<ImUserSearchResult> {
    this.calls.searchImUsers.push(query);
    if (this.searchImUsersImpl !== undefined) return this.searchImUsersImpl(query);
    return { items: [], nextCursor: null };
  }

  async getImUserProfile(userId: string, _signal?: AbortSignal): Promise<ImUserSummary> {
    this.calls.getImUserProfile.push(userId);
    if (this.getImUserProfileImpl !== undefined) return this.getImUserProfileImpl(userId);
    throw new Error(`user ${userId} not found`);
  }

  async searchImMessages(
    query: { q: string; limit?: number; cursor?: string },
    _signal?: AbortSignal,
  ): Promise<ImMessageSearchResult> {
    this.calls.searchImMessages.push(query);
    if (this.searchImMessagesImpl !== undefined) return this.searchImMessagesImpl(query);
    return { items: [], nextCursor: null };
  }

  async listImContacts(_signal?: AbortSignal): Promise<ImContactListResult> {
    this.calls.listImContacts += 1;
    if (this.listImContactsImpl !== undefined) return this.listImContactsImpl();
    return { items: [], pendingRequestCount: 0 };
  }

  async updateImContactMeta(
    userId: string,
    body: UpdateImContactMetaInput,
    _signal?: AbortSignal,
  ): Promise<ImContact> {
    this.calls.updateImContactMeta.push({ userId, body });
    if (this.updateImContactMetaImpl !== undefined)
      return this.updateImContactMetaImpl(userId, body);
    throw new Error('updateImContactMetaImpl not configured');
  }

  async clearImContactMeta(userId: string, _signal?: AbortSignal): Promise<void> {
    this.calls.clearImContactMeta.push(userId);
    if (this.clearImContactMetaImpl !== undefined) await this.clearImContactMetaImpl(userId);
  }

  async deleteImContact(userId: string, _signal?: AbortSignal): Promise<void> {
    this.calls.deleteImContact.push(userId);
    if (this.deleteImContactImpl !== undefined) await this.deleteImContactImpl(userId);
  }

  async blockImContact(userId: string, _signal?: AbortSignal): Promise<ImContact> {
    this.calls.blockImContact.push(userId);
    if (this.blockImContactImpl !== undefined) return this.blockImContactImpl(userId);
    throw new Error('blockImContactImpl not configured');
  }

  async unblockImContact(userId: string, _signal?: AbortSignal): Promise<ImContact> {
    this.calls.unblockImContact.push(userId);
    if (this.unblockImContactImpl !== undefined) return this.unblockImContactImpl(userId);
    throw new Error('unblockImContactImpl not configured');
  }

  async listImFriendRequests(_signal?: AbortSignal): Promise<ImFriendRequestListResult> {
    this.calls.listImFriendRequests += 1;
    if (this.listImFriendRequestsImpl !== undefined) return this.listImFriendRequestsImpl();
    return { received: [], sent: [], pendingCount: 0 };
  }

  async createImFriendRequest(
    body: CreateImFriendRequestInput,
    _signal?: AbortSignal,
  ): Promise<ImFriendRequest> {
    this.calls.createImFriendRequest.push(body);
    if (this.createImFriendRequestImpl !== undefined) return this.createImFriendRequestImpl(body);
    throw new Error('createImFriendRequestImpl not configured');
  }

  async acceptImFriendRequest(requestId: string, _signal?: AbortSignal): Promise<ImFriendRequest> {
    this.calls.acceptImFriendRequest.push(requestId);
    if (this.acceptImFriendRequestImpl !== undefined)
      return this.acceptImFriendRequestImpl(requestId);
    throw new Error('acceptImFriendRequestImpl not configured');
  }

  async rejectImFriendRequest(requestId: string, _signal?: AbortSignal): Promise<ImFriendRequest> {
    this.calls.rejectImFriendRequest.push(requestId);
    if (this.rejectImFriendRequestImpl !== undefined)
      return this.rejectImFriendRequestImpl(requestId);
    throw new Error('rejectImFriendRequestImpl not configured');
  }

  #findConversation(conversationId: string): ServerConversation {
    const found = this.conversations.find((c) => c.id === conversationId);
    if (found === undefined) throw new Error(`conversation ${conversationId} not found`);
    return found;
  }

  async updateConversation(
    conversationId: string,
    body: UpdateConversationInput,
    _signal?: AbortSignal,
  ): Promise<ServerConversation> {
    this.calls.updateConversation.push({ conversationId, body });
    if (this.updateConversationImpl !== undefined) {
      return this.updateConversationImpl(conversationId, body);
    }
    const found = this.#findConversation(conversationId);
    const updated: ServerConversation = {
      ...found,
      ...(body.title === undefined ? {} : { title: body.title }),
      ...(body.avatarUrl === undefined ? {} : { avatarUrl: body.avatarUrl }),
      ...(body.announcement === undefined ? {} : { announcement: body.announcement }),
    };
    this.conversations = this.conversations.map((c) => (c.id === conversationId ? updated : c));
    return updated;
  }

  async leaveConversation(conversationId: string, _signal?: AbortSignal): Promise<void> {
    this.calls.leaveConversation.push(conversationId);
    if (this.leaveConversationImpl !== undefined) {
      await this.leaveConversationImpl(conversationId);
      return;
    }
    this.#findConversation(conversationId);
  }

  async addConversationMembers(
    conversationId: string,
    body: { userIds: string[] },
    _signal?: AbortSignal,
  ): Promise<ServerConversation> {
    this.calls.addConversationMembers.push({ conversationId, userIds: body.userIds });
    if (this.addConversationMembersImpl !== undefined) {
      return this.addConversationMembersImpl(conversationId, body);
    }
    const found = this.#findConversation(conversationId);
    const members = found.members ?? [];
    const existing = new Set(members.map((m) => m.userId));
    const added = body.userIds
      .filter((userId) => !existing.has(userId))
      .map((userId) => ({
        userId,
        displayName: userId,
        avatarUrl: null,
        role: 'member',
        lastReadSeq: 0,
        joinedAt: '2026-12-29T00:00:00.000Z',
      }));
    const updated = {
      ...found,
      members: [...members, ...added],
      memberCount: found.memberCount + added.length,
    };
    this.conversations = this.conversations.map((c) => (c.id === conversationId ? updated : c));
    return updated;
  }

  async removeConversationMember(
    conversationId: string,
    userId: string,
    _signal?: AbortSignal,
  ): Promise<void> {
    this.calls.removeConversationMember.push({ conversationId, userId });
    if (this.removeConversationMemberImpl !== undefined) {
      await this.removeConversationMemberImpl(conversationId, userId);
      return;
    }
    const found = this.#findConversation(conversationId);
    const updated = {
      ...found,
      members: (found.members ?? []).filter((m) => m.userId !== userId),
      memberCount: Math.max(0, found.memberCount - 1),
    };
    this.conversations = this.conversations.map((c) => (c.id === conversationId ? updated : c));
  }

  async updateConversationMemberRole(
    conversationId: string,
    userId: string,
    body: { role: ImGroupMemberRole },
    _signal?: AbortSignal,
  ): Promise<ServerConversation> {
    this.calls.updateConversationMemberRole.push({ conversationId, userId, role: body.role });
    if (this.updateConversationMemberRoleImpl !== undefined) {
      return this.updateConversationMemberRoleImpl(conversationId, userId, body);
    }
    const found = this.#findConversation(conversationId);
    const previousOwner = found.ownerUserId;
    const members = (found.members ?? []).map((member) => {
      if (member.userId === userId) return { ...member, role: body.role };
      if (body.role === 'owner' && member.userId === previousOwner) {
        return { ...member, role: 'member' as const };
      }
      return member;
    });
    const updated: ServerConversation = {
      ...found,
      ownerUserId: body.role === 'owner' ? userId : found.ownerUserId,
      members,
    };
    this.conversations = this.conversations.map((c) => (c.id === conversationId ? updated : c));
    return updated;
  }
}
