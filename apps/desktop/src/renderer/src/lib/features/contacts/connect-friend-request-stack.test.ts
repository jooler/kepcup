import { describe, expect, it } from 'vitest';
import type { ImContact, ImFriendRequest } from '@kepcup/chat-store';
import {
  friendRequestDialogShouldAutoClose,
  friendRequestEntryCount,
  friendRequestRequesterView,
  friendRequestStackLayers,
  friendRequestStackSnapshot,
  pendingReceivedRequests,
  shouldShowFriendRequestsEntry,
} from './connect-friend-request-stack';

const ME = { userId: 'u-me', displayName: '我自己', avatarUrl: null };
const PEER = { userId: 'u-peer', displayName: '张三', avatarUrl: 'https://cdn/peer.png' };

function request(overrides: Partial<ImFriendRequest> = {}): ImFriendRequest {
  return {
    id: 'fr-1',
    requester: PEER,
    addressee: ME,
    message: '你好',
    status: 'pending',
    createdAt: '2026-12-29T10:00:00Z',
    updatedAt: '2026-12-29T10:00:00Z',
    respondedAt: null,
    ...overrides,
  };
}

function contact(overrides: Partial<ImContact> = {}): ImContact {
  return {
    userId: 'u-peer',
    displayName: '张三',
    avatarUrl: 'https://cdn/peer.png',
    remark: '',
    remarkAvatar: null,
    tags: [],
    blocked: false,
    isSelf: false,
    updatedAt: null,
    ...overrides,
  };
}

describe('Connect 好友请求叠加卡片纯逻辑', () => {
  it('pendingReceivedRequests 只保留收到的待处理请求并保持顺序；空 / 非法输入返回空', () => {
    const pending = [
      request({ id: 'fr-1' }),
      request({ id: 'fr-2', status: 'accepted' }),
      request({ id: 'fr-3' }),
    ];
    expect(pendingReceivedRequests(pending).map((item) => item.id)).toEqual(['fr-1', 'fr-3']);
    expect(pendingReceivedRequests([])).toEqual([]);
    expect(pendingReceivedRequests(null)).toEqual([]);
    expect(pendingReceivedRequests(undefined)).toEqual([]);
  });

  it('左栏入口显示条件 / 计数只看待处理请求数（与 markSeen 无关）', () => {
    expect(shouldShowFriendRequestsEntry([])).toBe(false);
    expect(shouldShowFriendRequestsEntry([request({ status: 'rejected' })])).toBe(false);
    expect(shouldShowFriendRequestsEntry([request()])).toBe(true);
    expect(friendRequestEntryCount([request(), request({ id: 'fr-2' })])).toBe(2);
    expect(friendRequestEntryCount([request(), request({ id: 'fr-2', status: 'accepted' })])).toBe(
      1,
    );
  });

  it('堆叠装饰层数：0 / 1 张为 0 层，2 张 1 层，3 张及以上封顶 2 层', () => {
    expect(friendRequestStackLayers(0)).toBe(0);
    expect(friendRequestStackLayers(1)).toBe(0);
    expect(friendRequestStackLayers(2)).toBe(1);
    expect(friendRequestStackLayers(3)).toBe(2);
    expect(friendRequestStackLayers(10)).toBe(2);
    expect(friendRequestStackLayers(Number.NaN)).toBe(0);
  });

  it('弹框快照：顶层卡 = 第一条待处理请求，层数随待处理数变化，在途只看顶层卡的 pending', () => {
    const received = [request({ id: 'fr-1' }), request({ id: 'fr-2' }), request({ id: 'fr-3' })];
    const idle = friendRequestStackSnapshot(received, () => false);
    expect(idle.pending.map((item) => item.id)).toEqual(['fr-1', 'fr-2', 'fr-3']);
    expect(idle.current?.id).toBe('fr-1');
    expect(idle.layers).toBe(2);
    expect(idle.actionPending).toBe(false);

    // 只有顶层卡的在途状态驱动按钮禁用；其它条目的 pending 不算。
    expect(friendRequestStackSnapshot(received, (id) => id === 'fr-2').actionPending).toBe(false);
    expect(friendRequestStackSnapshot(received, (id) => id === 'fr-1').actionPending).toBe(true);

    // 处理掉一张后：剩下的第一条成为顶层，层数随之收缩。
    const afterOne = friendRequestStackSnapshot(received.slice(1), () => false);
    expect(afterOne.current?.id).toBe('fr-2');
    expect(afterOne.pending).toHaveLength(2);
    expect(afterOne.layers).toBe(1);

    // 全部处理完：无顶层卡、无层数。
    const empty = friendRequestStackSnapshot([], () => true);
    expect(empty.pending).toEqual([]);
    expect(empty.current).toBeNull();
    expect(empty.layers).toBe(0);
    expect(empty.actionPending).toBe(false);
    expect(friendRequestStackSnapshot([], () => false).current).toBeNull();
  });

  it('自动关闭条件：打开且待处理清空才关闭；仍有待处理或已关闭都不动', () => {
    expect(friendRequestDialogShouldAutoClose(true, [])).toBe(true);
    expect(friendRequestDialogShouldAutoClose(true, [request({ status: 'accepted' })])).toBe(true);
    expect(friendRequestDialogShouldAutoClose(true, [request()])).toBe(false);
    expect(friendRequestDialogShouldAutoClose(false, [])).toBe(false);
    expect(friendRequestDialogShouldAutoClose(true, null)).toBe(true);
  });

  it('请求者展示：备注名优先、备注头像优先，无备注回落公开资料', () => {
    expect(
      friendRequestRequesterView(
        [contact({ remark: '老张', remarkAvatar: 'data:image/png;base64,AA==' })],
        PEER,
        'u-me',
      ),
    ).toEqual({ name: '老张', avatar: 'data:image/png;base64,AA==' });
    expect(friendRequestRequesterView([contact()], PEER, 'u-me')).toEqual({
      name: '张三',
      avatar: 'https://cdn/peer.png',
    });
    expect(friendRequestRequesterView([], PEER, 'u-me')).toEqual({
      name: '张三',
      avatar: 'https://cdn/peer.png',
    });
  });
});
