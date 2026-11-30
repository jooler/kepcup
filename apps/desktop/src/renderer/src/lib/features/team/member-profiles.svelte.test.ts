import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TeamMemberAnnotation, TeamMemberProfile } from '@kepcup/shared';

/**
 * 成员资料 / 私有备注缓存（2026-11 dm 右栏）：懒加载去重、别名优先、备注写入
 * 后原地替换 annotation（标题即时更新）、失败返回错误码且保留已有快照。
 * connections 全 mock（无网络 / 无 DOM）。
 */

const h = vi.hoisted(() => {
  const state = {
    profileCalls: 0,
    annotateCalls: [] as Array<{ memberId: string; annotation: Record<string, unknown> }>,
    profileResult: null as TeamMemberProfile | null,
    profileError: null as Error | null,
    annotationsResult: [] as Array<{ memberId: string; annotation: TeamMemberAnnotation }>,
    annotationsError: null as Error | null,
    annotationsDeferred: null as Promise<unknown> | null,
    annotateResult: null as TeamMemberAnnotation | null,
    annotateError: null as Error | null,
  };
  return { state };
});

vi.mock('$lib/rpc/connections.svelte', () => ({
  connections: {
    get: () => ({
      callTeam: async (method: string, input: { memberId: string; annotation?: Record<string, unknown> }) => {
        if (method === 'team.members.profile') {
          h.state.profileCalls += 1;
          if (h.state.profileError !== null) throw h.state.profileError;
          return h.state.profileResult;
        }
        if (method === 'team.members.annotate') {
          h.state.annotateCalls.push({
            memberId: input.memberId,
            annotation: input.annotation ?? {},
          });
          if (h.state.annotateError !== null) throw h.state.annotateError;
          return { annotation: h.state.annotateResult };
        }
        if (method === 'team.members.annotations') {
          if (h.state.annotationsError !== null) throw h.state.annotationsError;
          if (h.state.annotationsDeferred !== null) return h.state.annotationsDeferred;
          return { annotations: h.state.annotationsResult };
        }
        throw new Error(`unexpected ${method}`);
      },
    }),
  },
}));

type ProfilesStore = Awaited<ReturnType<typeof loadStore>>;

async function loadStore() {
  return (await import('./member-profiles.svelte')).memberProfiles;
}

async function freshStore(): Promise<ProfilesStore> {
  vi.resetModules();
  return loadStore();
}

function annotation(overrides: Partial<TeamMemberAnnotation> = {}): TeamMemberAnnotation {
  return {
    alias: '',
    mobile: '',
    tags: [],
    remark: '',
    avatar: null,
    photo: null,
    hasPhoto: false,
    updatedAt: 1,
    ...overrides,
  };
}

function profile(alias = '', overrides: Partial<TeamMemberProfile> = {}): TeamMemberProfile {
  return {
    member: { id: 'mbr_bob', displayName: 'Bob', username: 'bob', state: 'online' },
    joinedAt: 1_700_000_000_000,
    friendshipSince: 1_700_000_100_000,
    annotation: annotation({ alias }),
    ...overrides,
  };
}

beforeEach(() => {
  h.state.profileCalls = 0;
  h.state.annotateCalls = [];
  h.state.profileResult = profile('老鲍');
  h.state.profileError = null;
  h.state.annotationsResult = [];
  h.state.annotationsError = null;
  h.state.annotationsDeferred = null;
  h.state.annotateResult = annotation({ alias: 'B 哥' });
  h.state.annotateError = null;
});

describe('memberProfiles', () => {
  it('ensure 懒加载一次并缓存；别名优先于成员显示名', async () => {
    const store = await freshStore();
    await store.ensure('local', 'mbr_bob');
    expect(h.state.profileCalls).toBe(1);
    expect(store.aliasOf('local', 'mbr_bob')).toBe('老鲍');

    await store.ensure('local', 'mbr_bob');
    expect(h.state.profileCalls).toBe(1);
  });

  it('未设置替代头像时回退成员自己的头像（名册失败也能显示真头像）', async () => {
    h.state.profileResult = profile('', {
      member: {
        id: 'mbr_bob',
        displayName: 'Bob',
        username: 'bob',
        avatar: 'data:image/png;base64,PROFILE',
        state: 'online',
      },
    });
    const store = await freshStore();
    await store.ensure('local', 'mbr_bob');
    expect(store.avatarOf('local', 'mbr_bob')).toBe('data:image/png;base64,PROFILE');
  });

  it('没有资料 / 别名为空时回退成员显示名', async () => {
    h.state.profileResult = profile('  ');
    const store = await freshStore();
    await store.ensure('local', 'mbr_bob');
    expect(store.aliasOf('local', 'mbr_bob')).toBeNull();
  });

  it('update 发 annotate 补丁并原地替换 annotation（别名即时生效）', async () => {
    const store = await freshStore();
    await store.ensure('local', 'mbr_bob');
    const code = await store.update('local', 'mbr_bob', { alias: 'B 哥' });
    expect(code).toBeNull();
    expect(h.state.annotateCalls).toEqual([{ memberId: 'mbr_bob', annotation: { alias: 'B 哥' } }]);
    expect(store.aliasOf('local', 'mbr_bob')).toBe('B 哥');
    // 写入不重拉 profile（已有快照直接换 annotation）。
    expect(h.state.profileCalls).toBe(1);
  });

  it('detail / 拉取中的并发调用合并成一次', async () => {
    const store = await freshStore();
    await Promise.all([
      store.ensure('local', 'mbr_bob'),
      store.ensure('local', 'mbr_bob'),
      store.ensure('local', 'mbr_bob'),
    ]);
    expect(h.state.profileCalls).toBe(1);
  });

  it('web 账号切换：A 的在途备注响应不会写进 B 的内存', async () => {
    let resolveAnnotations: (value: unknown) => void = () => undefined;
    h.state.annotationsDeferred = new Promise((resolve) => {
      resolveAnnotations = resolve;
    });
    const store = await freshStore();
    store.setLocalViewer('mbr_a');
    const pending = store.loadAnnotations('local');
    store.setLocalViewer('mbr_b');
    resolveAnnotations({
      annotations: [
        { memberId: 'mbr_bob', annotation: annotation({ alias: 'A 的别名' }) },
      ],
    });
    await pending;
    expect(store.aliasOf('local', 'mbr_bob')).toBeNull();
  });

  it('批量 annotations 不含照片：同版本时保留已从 profile 拉到的照片备注', async () => {
    h.state.profileResult = profile('老鲍', {
      annotation: annotation({ alias: '老鲍', photo: 'data:image/png;base64,PHOTO', hasPhoto: true }),
    });
    h.state.annotationsResult = [
      { memberId: 'mbr_bob', annotation: annotation({ alias: '老鲍', photo: null, hasPhoto: true }) },
    ];
    const store = await freshStore();
    await store.ensure('local', 'mbr_bob');
    expect(store.annotationOf('local', 'mbr_bob')?.photo).toBe('data:image/png;base64,PHOTO');
    await store.loadAnnotations('local');
    expect(store.annotationOf('local', 'mbr_bob')?.photo).toBe('data:image/png;base64,PHOTO');
  });

  it('loadAnnotations：一次拉全备注（别名 / 替代头像供左栏），服务端空集清除旧备注', async () => {
    h.state.annotationsResult = [
      {
        memberId: 'mbr_bob',
        annotation: annotation({ alias: '老鲍', avatar: 'data:image/png;base64,AVATAR' }),
      },
    ];
    const store = await freshStore();
    await store.loadAnnotations('local');
    expect(store.aliasOf('local', 'mbr_bob')).toBe('老鲍');
    expect(store.avatarOf('local', 'mbr_bob')).toBe('data:image/png;base64,AVATAR');

    // 服务端是唯一真实源：另一台设备清空备注后，本端下次拉取也要清掉。
    h.state.annotationsResult = [];
    await store.loadAnnotations('local');
    expect(store.aliasOf('local', 'mbr_bob')).toBeNull();
    expect(store.avatarOf('local', 'mbr_bob')).toBeNull();
  });

  it('失败返回错误码并保留已有快照；再次 ensure 可重试', async () => {
    const store = await freshStore();
    await store.ensure('local', 'mbr_bob');
    h.state.annotateError = Object.assign(new Error('nope'), { code: 'INVALID_INPUT' });
    expect(await store.update('local', 'mbr_bob', { alias: 'x' })).toBe('INVALID_INPUT');
    expect(store.aliasOf('local', 'mbr_bob')).toBe('老鲍');

    h.state.profileError = Object.assign(new Error('offline'), { code: 'INTERNAL' });
    const fresh = await freshStore();
    const before = h.state.profileCalls;
    await fresh.ensure('local', 'mbr_bob');
    expect(fresh.profileOf('local', 'mbr_bob')).toBeNull();
    expect(fresh.entryOf('local', 'mbr_bob')?.error).toBe('INTERNAL');

    h.state.profileError = null;
    await fresh.ensure('local', 'mbr_bob');
    expect(fresh.profileOf('local', 'mbr_bob')).not.toBeNull();
    expect(h.state.profileCalls).toBe(before + 2);
  });
});
