import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CollabDraft } from '@kepcup/shared';

/**
 * D120 共享草稿 store：claim / 只读镜像 / 版本化上传 / 接管 / 发送清空 /
 * IME 组合期不广播。
 */

const h = vi.hoisted(() => ({
  calls: [] as Array<{ method: string; input: Record<string, unknown> }>,
  handlers: new Map<string, (payload: unknown) => void>(),
  draft: {
    conversationId: 'conv-1',
    doc: { type: 'doc', content: [] },
    mentions: [],
    replyTo: null,
    attachments: [],
    version: 0,
    updatedAt: 0,
  } as CollabDraft,
  lease: null as Record<string, unknown> | null,
  busy: false,
  draftForbidden: false,
  updateError: null as (Error & { code?: string }) | null,
  /** 模拟真实 core：update / send 校验 baseVersion，不一致回 DRAFT_STALE。 */
  enforceVersion: false,
  /** 下一次 collab.draft.update 在写入（推进版本）之后延迟回应，模拟在途推送。 */
  updateGate: null as Promise<void> | null,
  composer: {
    hasContent: false,
    dirtyNow: false,
    localVersion: 0,
    localDoc: { type: 'doc', content: [] } as CollabDraft['doc'],
    hydrated: [] as string[],
    applied: [] as Array<Record<string, unknown>>,
    synced: [] as Array<{ version: number; dirty: boolean }>,
    dirty: [] as string[],
    cleared: [] as string[],
    clearedUploads: [] as string[],
  },
}));

vi.mock('$lib/rpc/client.svelte', () => ({
  core: {
    onEvent: (name: string, fn: (payload: unknown) => void) => {
      h.handlers.set(name, fn);
      return () => h.handlers.delete(name);
    },
    call: async (method: string, input?: Record<string, unknown>) => {
      h.calls.push({ method, input: input ?? {} });
      if (h.draftForbidden) {
        const error = new Error('forbidden') as Error & { code: string };
        error.code = 'FORBIDDEN';
        throw error;
      }
      if (method === 'collab.draft.get') {
        return { draft: h.draft, lease: h.lease };
      }
      if (method === 'collab.draft.claim') {
        if (h.busy && input?.force !== true) {
          const error = new Error('busy') as Error & { code: string };
          error.code = 'DRAFT_BUSY';
          throw error;
        }
        h.busy = false;
        h.lease = {
          ownerClientId: input?.clientId,
          ownerConnectionId: input?.connectionId ?? 'conn-x',
          ownerName: input?.clientName,
          expiresAt: 2,
        };
        return { draft: h.draft, lease: h.lease };
      }
      if (method === 'collab.draft.update') {
        if (h.updateError !== null) {
          const error = h.updateError;
          if ((error as { code?: string }).code === 'DRAFT_STALE') {
            // 模拟“别处已推进版本”：重载后客户端用新 baseVersion 重试。
            h.updateError = null;
            h.draft = { ...h.draft, version: h.draft.version + 1 };
          }
          throw error;
        }
        if (h.enforceVersion && input?.baseVersion !== h.draft.version) {
          const error = new Error('stale') as Error & { code: string };
          error.code = 'DRAFT_STALE';
          throw error;
        }
        h.draft = {
          ...h.draft,
          doc: input?.doc as CollabDraft['doc'],
          version: h.draft.version + 1,
        };
        if (h.updateGate !== null) {
          const gate = h.updateGate;
          h.updateGate = null;
          await gate;
        }
        return { version: h.draft.version, updatedAt: 1 };
      }
      if (method === 'collab.draft.send') {
        if (h.enforceVersion && input?.baseVersion !== h.draft.version) {
          const error = new Error('stale') as Error & { code: string };
          error.code = 'DRAFT_STALE';
          throw error;
        }
        if (h.enforceVersion) {
          h.draft = {
            ...h.draft,
            doc: { type: 'doc', content: [{ type: 'paragraph' }] },
            version: 0,
          };
        }
        return { message: {}, runId: null };
      }
      return { ok: true };
    },
  },
}));

vi.mock('$lib/features/chats/composer-drafts.svelte', () => ({
  composerDrafts: {
    hydrate: (conversationId: string) => h.composer.hydrated.push(conversationId),
    hasContent: () => h.composer.hasContent,
    isDirty: () => h.composer.dirtyNow,
    syncVersion: () => h.composer.localVersion,
    loadDraft: () => ({ doc: h.composer.localDoc, mentions: [], reply: null }),
    attachmentsMetadata: () => [],
    applyServerDraft: (_conversationId: string, input: Record<string, unknown>) =>
      h.composer.applied.push(input),
    setSyncState: (_conversationId: string, state: { version: number; dirty: boolean }) =>
      h.composer.synced.push(state),
    markDirty: (conversationId: string) => h.composer.dirty.push(conversationId),
    clearDocState: (conversationId: string) => h.composer.cleared.push(conversationId),
    clearUploads: (conversationId: string) => h.composer.clearedUploads.push(conversationId),
  },
}));

vi.mock('./client-identity', () => ({
  clientIdentity: { id: 'self', name: 'Me', connectionId: 'conn-self', color: '#000000' },
}));

const { SharedDraftStore } = await import('./shared-draft.svelte');
let sharedDraft: InstanceType<typeof SharedDraftStore>;

function calls(method: string) {
  return h.calls.filter((call) => call.method === method);
}

beforeEach(() => {
  vi.useFakeTimers();
  h.calls.length = 0;
  h.handlers.clear();
  h.updateError = null;
  h.draft = {
    conversationId: 'conv-1',
    doc: { type: 'doc', content: [] },
    mentions: [],
    replyTo: null,
    attachments: [],
    version: 0,
    updatedAt: 0,
  };
  h.lease = null;
  h.busy = false;
  h.draftForbidden = false;
  h.enforceVersion = false;
  h.updateGate = null;
  h.composer.hasContent = false;
  h.composer.dirtyNow = false;
  h.composer.localVersion = 0;
  h.composer.localDoc = { type: 'doc', content: [] };
  h.composer.hydrated.length = 0;
  h.composer.applied.length = 0;
  h.composer.synced.length = 0;
  h.composer.dirty.length = 0;
  h.composer.cleared.length = 0;
  h.composer.clearedUploads.length = 0;
  sharedDraft = new SharedDraftStore();
  sharedDraft.start();
});

afterEach(() => {
  sharedDraft.stop();
  vi.useRealTimers();
});

describe('shared draft store', () => {
  it('claims an empty draft and becomes the owner', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(h.composer.hydrated).toContain('conv-1');
    expect(calls('collab.draft.claim')).toHaveLength(1);
    expect(sharedDraft.state).toBe('owner');
    expect(sharedDraft.owner?.id).toBe('self');
  });

  it('applies the server draft when there are no local changes', async () => {
    h.draft = { ...h.draft, version: 3 };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(h.composer.applied.at(-1)).toMatchObject({ version: 3 });
    expect(sharedDraft.version).toBe(3);
    expect(calls('collab.draft.update')).toHaveLength(0);
  });

  it('migrates local content when the server draft is empty', async () => {
    h.composer.hasContent = true;
    h.composer.dirtyNow = true;
    h.composer.localDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'local text' }] }],
    };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('collab.draft.update')).toHaveLength(1);
    expect(calls('collab.draft.update')[0]?.input).toMatchObject({
      baseVersion: 0,
      connectionId: 'conn-self',
    });
    expect(sharedDraft.version).toBe(1);
  });

  it('does not apply a versioned empty server draft over restored local content', async () => {
    h.composer.hasContent = true;
    h.composer.dirtyNow = false;
    h.composer.localVersion = 2;
    h.composer.localDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'restored draft' }] }],
    };
    h.draft = {
      ...h.draft,
      version: 2,
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
    };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    await vi.advanceTimersByTimeAsync(0);
    expect(h.composer.applied).toHaveLength(0);
    expect(calls('collab.draft.update')).toHaveLength(1);
    expect(calls('collab.draft.update')[0]?.input).toMatchObject({
      baseVersion: 2,
      doc: h.composer.localDoc,
    });
  });

  it('ignores empty editor noise while loading so a server draft can still apply', async () => {
    // 重启后：IDB 空、服务端有正文；水合前空编辑器 update 若占住 pending，
    // claim 后会推空并跳过 #apply——输入框一直空白。
    h.composer.hasContent = false;
    h.composer.localDoc = { type: 'doc', content: [{ type: 'paragraph' }] };
    h.draft = {
      ...h.draft,
      version: 4,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'from server' }] }],
      },
    };
    const source = Symbol('composer');
    const enterPromise = sharedDraft.enter('conv-1', source);
    // enter 里 await get/claim 之前 state=loading：模拟编辑器空 update。
    sharedDraft.noteLocalChange({
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await enterPromise;
    expect(h.composer.applied.at(-1)).toMatchObject({
      version: 4,
      doc: h.draft.doc,
    });
    expect(calls('collab.draft.update')).toHaveLength(0);
  });

  it('drops empty pending and pushes restored local content instead', async () => {
    h.composer.hasContent = true;
    h.composer.dirtyNow = false;
    h.composer.localVersion = 0;
    h.composer.localDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'idb draft' }] }],
    };
    h.draft = {
      ...h.draft,
      version: 0,
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
    };
    const source = Symbol('composer');
    const enterPromise = sharedDraft.enter('conv-1', source);
    sharedDraft.noteLocalChange({
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await enterPromise;
    await vi.advanceTimersByTimeAsync(0);
    expect(h.composer.applied).toHaveLength(0);
    expect(calls('collab.draft.update')).toHaveLength(1);
    expect(calls('collab.draft.update')[0]?.input).toMatchObject({
      doc: h.composer.localDoc,
    });
  });

  it('becomes a reader when another client holds the lease', async () => {
    h.busy = true;
    h.lease = {
      ownerClientId: 'other',
      ownerConnectionId: 'conn-other',
      ownerName: 'Other',
      expiresAt: 2,
    };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.state).toBe('reader');
    expect(sharedDraft.owner).toEqual({ id: 'other', name: 'Other' });
  });

  it('a reader that types force-claims the lease and pushes the local text', async () => {
    h.busy = true;
    h.lease = {
      ownerClientId: 'other',
      ownerConnectionId: 'conn-other',
      ownerName: 'Other',
      expiresAt: 2,
    };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.state).toBe('reader');
    h.calls.length = 0;

    sharedDraft.noteLocalChange({
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'take over' }] }],
      },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(300);

    expect(calls('collab.draft.claim').at(-1)?.input.force).toBe(true);
    expect(sharedDraft.state).toBe('owner');
    expect(calls('collab.draft.update')).toHaveLength(1);
  });

  it('oversized draft stays local without pushing and resumes once it shrinks', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.state).toBe('owner');
    h.calls.length = 0;
    sharedDraft.noteLocalChange({
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(300_000) }] }],
      },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls('collab.draft.update')).toHaveLength(0);
    expect(sharedDraft.state).toBe('owner');

    const smallDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'ok' }] }],
    };
    sharedDraft.noteLocalChange({ doc: smallDoc, mentions: [], replyTo: null, attachments: [] });
    await vi.advanceTimersByTimeAsync(300);
    expect(calls('collab.draft.update')).toHaveLength(1);
    expect(calls('collab.draft.update')[0]?.input.doc).toEqual(smallDoc);
  });

  it('sending while a reader claims the lease first', async () => {
    h.busy = true;
    h.lease = {
      ownerClientId: 'other',
      ownerConnectionId: 'conn-other',
      ownerName: 'Other',
      expiresAt: 2,
    };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.state).toBe('reader');
    h.calls.length = 0;

    const result = await sharedDraft.send({ text: 'hello' });
    expect(result).toEqual({ ok: true });
    expect(calls('collab.draft.claim').at(-1)?.input.force).toBe(true);
    expect(calls('collab.draft.send')).toHaveLength(1);
  });

  it('demotes the old owner to reader when another client claims', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.state).toBe('owner');

    h.handlers.get('collab.draftOwnerChanged')?.({
      conversationId: 'conv-1',
      owner: { id: 'other', name: 'Other' },
      ownerConnectionId: 'conn-other',
      expiresAt: 2,
    });
    expect(sharedDraft.state).toBe('reader');
    expect(sharedDraft.owner).toEqual({ id: 'other', name: 'Other' });
  });

  it('keeps text typed as a reader when another client sends', async () => {
    h.busy = true;
    h.lease = {
      ownerClientId: 'other',
      ownerConnectionId: 'conn-other',
      ownerName: 'Other',
      expiresAt: 2,
    };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.state).toBe('reader');

    const doc = {
      type: 'doc' as const,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
    };
    h.composer.localDoc = doc;
    sharedDraft.noteLocalChange({ doc, mentions: [], replyTo: null, attachments: [] });
    h.calls.length = 0;

    // 另一端的发送清空事件先到，本端的 force claim 还在途：内容不能丢。
    h.handlers.get('collab.draftCleared')?.({
      conversationId: 'conv-1',
      byClientId: 'other',
    });
    expect(sharedDraft.hasPendingChanges).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    expect(sharedDraft.state).toBe('owner');
    expect(calls('collab.draft.update').at(-1)?.input).toMatchObject({ doc });
  });

  it('re-creates the next draft typed during a send', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;
    const nextDoc = {
      type: 'doc' as const,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'next' }] }],
    };
    h.composer.localDoc = nextDoc;

    const result = await sharedDraft.send(
      { conversationId: 'conv-1', text: 'first' },
      { keepLocalDraft: true },
    );
    expect(result).toEqual({ ok: true });

    await vi.advanceTimersByTimeAsync(300);
    expect(calls('collab.draft.update').at(-1)?.input).toMatchObject({ doc: nextDoc });
    expect(sharedDraft.hasPendingChanges).toBe(false);
  });

  it('recovers from a stale update by reloading and retrying the pending text', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;
    const stale = new Error('stale') as Error & { code: string };
    stale.code = 'DRAFT_STALE';
    h.updateError = stale;

    sharedDraft.noteLocalChange({
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(h.updateError).toBeNull();
    expect(sharedDraft.state).toBe('owner');
    expect(calls('collab.draft.update').length).toBeGreaterThanOrEqual(2);
    expect(sharedDraft.version).toBe(2);
  });

  it('retains pending text through an offline failure and pushes it after reconnect', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;
    h.updateError = new Error('offline');

    sharedDraft.noteLocalChange({
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'offline text' }] }],
      },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(sharedDraft.state).toBe('offline');

    // 网络恢复：core ready 重新 get + claim，然后重推本地 pending。
    h.updateError = null;
    h.calls.length = 0;
    h.handlers.get('core.status')?.({ status: 'ready' });
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    const update = calls('collab.draft.update').at(-1);
    expect(update?.input).toMatchObject({ baseVersion: 0 });
    expect(sharedDraft.state).toBe('owner');
  });

  it('exposes pending state so remote caret reporting only uses synced positions', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.hasPendingChanges).toBe(false);

    sharedDraft.noteLocalChange({
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    expect(sharedDraft.hasPendingChanges).toBe(true);

    await vi.advanceTimersByTimeAsync(300);
    expect(sharedDraft.hasPendingChanges).toBe(false);
  });

  it('debounces local changes into a versioned update', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;

    sharedDraft.noteLocalChange({
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
      mentions: ['bot:1'],
      replyTo: null,
      attachments: [],
    });
    expect(calls('collab.draft.update')).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls('collab.draft.update')).toHaveLength(1);
    expect(sharedDraft.version).toBe(1);
    expect(h.composer.synced.at(-1)).toEqual({ version: 1, dirty: false });
  });

  it('holds updates while the IME composition is active', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;

    sharedDraft.setComposing(true);
    sharedDraft.noteLocalChange({
      doc: { type: 'doc', content: [{ type: 'paragraph' }] },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(calls('collab.draft.update')).toHaveLength(0);

    sharedDraft.setComposing(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(calls('collab.draft.update')).toHaveLength(1);
  });

  it('mirrors draft events for readers and ignores owner echoes', async () => {
    h.busy = true;
    h.lease = {
      ownerClientId: 'other',
      ownerConnectionId: 'conn-other',
      ownerName: 'Other',
      expiresAt: 2,
    };
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.composer.applied.length = 0;

    h.handlers.get('collab.draftChanged')?.({
      conversationId: 'conv-1',
      draft: { ...h.draft, version: 4 },
    });
    expect(h.composer.applied.at(-1)).toMatchObject({ version: 4 });

    // 持有者忽略回声。
    h.busy = false;
    h.lease = null;
    await sharedDraft.claimForEdit();
    h.composer.applied.length = 0;
    h.handlers.get('collab.draftChanged')?.({
      conversationId: 'conv-1',
      draft: { ...h.draft, version: 5 },
    });
    expect(h.composer.applied).toHaveLength(0);
  });

  it('clears the editor when the draft is sent', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    const result = await sharedDraft.send({ text: 'hello' });
    expect(result).toEqual({ ok: true });
    expect(calls('collab.draft.send')).toHaveLength(1);
    expect(sharedDraft.state).toBe('no-owner');
    expect(h.composer.cleared).toContain('conv-1');
  });

  it('发送前补推与在途防抖推送串行化，不会触发 DRAFT_STALE 把旧正文回填编辑器', async () => {
    h.enforceVersion = true;
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;
    h.composer.applied.length = 0;
    h.composer.cleared.length = 0;
    const helloDoc = {
      type: 'doc' as const,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
    };
    const emptyDoc = { type: 'doc' as const, content: [{ type: 'paragraph' }] };
    h.composer.localDoc = emptyDoc;
    let release!: () => void;
    h.updateGate = new Promise<void>((resolve) => {
      release = resolve;
    });

    // 键入后的防抖推送已经发出（在途，版本已写但响应未回）。
    sharedDraft.noteLocalChange({ doc: helloDoc, mentions: [], replyTo: null, attachments: [] });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls('collab.draft.update')).toHaveLength(1);

    // 按 Enter：编辑器先清空，随后 sharedDraft.send 补推空草稿。
    sharedDraft.noteLocalChange({ doc: emptyDoc, mentions: [], replyTo: null, attachments: [] });
    const sending = sharedDraft.send({ conversationId: 'conv-1', text: 'hello' });
    release();
    expect(await sending).toEqual({ ok: true });

    const updates = calls('collab.draft.update');
    expect(updates).toHaveLength(2);
    // 第二次补推排在在途推送之后，用推进后的 baseVersion（1）而不是旧版本。
    expect(updates[1]?.input).toMatchObject({ baseVersion: 1, doc: emptyDoc });
    // 旧正文绝不能被 #load 回填编辑器；清空收尾照常执行。
    expect(h.composer.applied).toHaveLength(0);
    expect(h.composer.cleared).toContain('conv-1');
    expect(sharedDraft.clearedRevision).toBe(sharedDraft.revision);
    expect(sharedDraft.clearedConversationId).toBe('conv-1');
    expect(sharedDraft.doc).toEqual(emptyDoc);
  });

  it('发送中预推送遇到 DRAFT_STALE：只对齐版本/租约并继续发送，不把服务端旧草稿回填编辑器', async () => {
    h.enforceVersion = true;
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;
    h.composer.applied.length = 0;
    h.composer.cleared.length = 0;
    // 另一处把服务端草稿推进到 v1（仍是发送前的旧正文）。
    h.draft = {
      ...h.draft,
      version: 1,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
      },
    };
    const emptyDoc = { type: 'doc' as const, content: [{ type: 'paragraph' }] };
    h.composer.localDoc = emptyDoc;
    sharedDraft.noteLocalChange({ doc: emptyDoc, mentions: [], replyTo: null, attachments: [] });

    expect(await sharedDraft.send({ conversationId: 'conv-1', text: 'hello' })).toEqual({
      ok: true,
    });
    expect(h.composer.applied).toHaveLength(0);
    expect(calls('collab.draft.send')[0]?.input).toMatchObject({ baseVersion: 1 });
    expect(h.composer.cleared).toContain('conv-1');
    expect(sharedDraft.doc).toEqual(emptyDoc);
  });

  it('发送清空后迟到的 draftChanged 旧广播不会把已发送正文灌回', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.composer.applied.length = 0;
    expect(await sharedDraft.send({ conversationId: 'conv-1', text: 'hello' })).toEqual({
      ok: true,
    });
    expect(sharedDraft.state).toBe('no-owner');
    const revision = sharedDraft.revision;
    h.handlers.get('collab.draftChanged')?.({
      conversationId: 'conv-1',
      draft: {
        ...h.draft,
        version: 9,
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
        },
      },
    });
    expect(h.composer.applied).toHaveLength(0);
    expect(sharedDraft.revision).toBe(revision);
  });

  it('前一次推送长时间不回包时不无限阻塞发送补推，且迟到响应不会回填或改状态', async () => {
    h.enforceVersion = true;
    await sharedDraft.enter('conv-1', Symbol('composer'));
    h.calls.length = 0;
    h.composer.applied.length = 0;
    h.composer.cleared.length = 0;
    const helloDoc = {
      type: 'doc' as const,
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
    };
    const emptyDoc = { type: 'doc' as const, content: [{ type: 'paragraph' }] };
    h.composer.localDoc = emptyDoc;
    // 第一次 update 写入推进后永不回包（连接假死）。
    h.updateGate = new Promise<void>(() => undefined);

    sharedDraft.noteLocalChange({ doc: helloDoc, mentions: [], replyTo: null, attachments: [] });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls('collab.draft.update')).toHaveLength(1);

    sharedDraft.noteLocalChange({ doc: emptyDoc, mentions: [], replyTo: null, attachments: [] });
    const sending = sharedDraft.send({ conversationId: 'conv-1', text: 'hello' });
    // 等待超时后不再等前一次；第二次 update 拿旧 version 被拒 → #load 对齐版本
    // 并继续发送（发送中不回填旧草稿）。
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await sending).toEqual({ ok: true });
    expect(calls('collab.draft.update')).toHaveLength(2);
    expect(h.composer.applied).toHaveLength(0);
    expect(h.composer.cleared).toContain('conv-1');
    expect(sharedDraft.state).toBe('no-owner');
    expect(sharedDraft.doc).toEqual(emptyDoc);
  });

  it('切会话后丢弃旧的推送排队：新会话推送不被旧会话挂起请求阻塞', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer-1'));
    h.updateGate = new Promise<void>(() => undefined);
    sharedDraft.noteLocalChange({
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }],
      },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls('collab.draft.update')).toHaveLength(1);

    await sharedDraft.enter('conv-2', Symbol('composer-2'));
    h.calls.length = 0;
    sharedDraft.noteLocalChange({
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'b' }] }],
      },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    await vi.advanceTimersByTimeAsync(200);
    expect(calls('collab.draft.update')).toHaveLength(1);
    expect(calls('collab.draft.update')[0]?.input).toMatchObject({ conversationId: 'conv-2' });
  });

  it('发送清空后出现本地新输入时作废旧「权威清空」标记', async () => {
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(await sharedDraft.send({ conversationId: 'conv-1', text: 'hello' })).toEqual({
      ok: true,
    });
    expect(sharedDraft.clearedConversationId).toBe('conv-1');
    sharedDraft.noteLocalChange({
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'next' }] }],
      },
      mentions: [],
      replyTo: null,
      attachments: [],
    });
    expect(sharedDraft.clearedConversationId).toBeNull();
  });

  it('FORBIDDEN draft RPCs stay local-only: no retries and remote draft events never applied', async () => {
    h.draftForbidden = true;
    await sharedDraft.enter('conv-1', Symbol('composer'));
    expect(sharedDraft.state).toBe('offline');
    expect(h.composer.applied).toHaveLength(0);
    expect(calls('collab.draft.get')).toHaveLength(1);

    // 迟到的草稿事件也不能把别端的未发送正文写进本机输入框。
    h.handlers.get('collab.draftChanged')?.({
      conversationId: 'conv-1',
      draft: {
        ...h.draft,
        version: 9,
        doc: {
          type: 'doc',
          content: [{ type: 'paragraph', content: [{ type: 'text', text: 'other client draft' }] }],
        },
      },
    });
    h.handlers.get('collab.draftOwnerChanged')?.({
      conversationId: 'conv-1',
      owner: { id: 'other', name: 'Other' },
      ownerConnectionId: 'conn-other',
      expiresAt: 2,
    });
    expect(h.composer.applied).toHaveLength(0);
    expect(sharedDraft.revision).toBe(0);
    expect(sharedDraft.state).toBe('offline');
    expect(sharedDraft.owner).toBeNull();

    // 发送 / 切会话都不再发草稿 RPC（Composer 回退 messages.send 直发）。
    expect(await sharedDraft.send({ text: 'hi' })).toEqual({ ok: false, code: 'OFFLINE' });
    expect(calls('collab.draft.claim')).toHaveLength(0);
    expect(calls('collab.draft.send')).toHaveLength(0);
    await sharedDraft.enter('conv-2', Symbol('composer-2'));
    expect(calls('collab.draft.get')).toHaveLength(1);
    expect(sharedDraft.state).toBe('offline');
  });

  it('共享草稿退回直发成功后清理服务端残留草稿行（claim → update 空草稿 → release）', async () => {
    h.draft = {
      ...h.draft,
      version: 2,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '已经发出的正文' }] }],
      },
    };
    h.lease = null;
    await sharedDraft.clearAfterDirectSend('conv-1', 'local');
    expect(calls('collab.draft.get')).toHaveLength(1);
    expect(calls('collab.draft.claim')).toHaveLength(1);
    expect(calls('collab.draft.update')).toHaveLength(1);
    expect(calls('collab.draft.update')[0]?.input).toMatchObject({ baseVersion: 2 });
    expect(JSON.stringify(h.draft.doc)).not.toContain('已经发出的正文');
    expect(calls('collab.draft.release')).toHaveLength(1);
  });

  it('另一客户端持有草稿租约时退回直发后不抢租约、不清他人草稿', async () => {
    h.draft = {
      ...h.draft,
      version: 3,
      doc: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '他人的草稿' }] }],
      },
    };
    h.lease = {
      ownerClientId: 'other',
      ownerConnectionId: 'conn-other',
      ownerName: 'Other',
      expiresAt: 99,
    };
    await sharedDraft.clearAfterDirectSend('conv-1', 'local');
    expect(calls('collab.draft.get')).toHaveLength(1);
    expect(calls('collab.draft.claim')).toHaveLength(0);
    expect(calls('collab.draft.update')).toHaveLength(0);
    expect(calls('collab.draft.release')).toHaveLength(0);
    expect(JSON.stringify(h.draft.doc)).toContain('他人的草稿');
  });

  it('服务端草稿已空时只释放本端遗留租约，不发空 update', async () => {
    h.draft = { ...h.draft, version: 0, doc: { type: 'doc', content: [] } };
    h.lease = {
      ownerClientId: 'self',
      ownerConnectionId: 'conn-self',
      ownerName: 'Me',
      expiresAt: 99,
    };
    await sharedDraft.clearAfterDirectSend('conv-1', 'local');
    expect(calls('collab.draft.update')).toHaveLength(0);
    expect(calls('collab.draft.release')).toHaveLength(1);
  });
});
