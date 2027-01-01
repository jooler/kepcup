import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MessageRecord } from '@kepcup/chat-store';

/**
 * 官方账号「插件审核通过并上架」通知：
 * - 解析：仅 senderType==='official' && messageType==='text' 且 payload.event==='plugin_review_approved'
 *   且 pluginId 非空时命中，其余（非法 JSON / 缺字段 / 其他 event / 非官方 / 非 text）一律忽略；
 * - 触发：同一条消息只触发一次刷新（loadMarket(true) + kick + 必要时 searchMarket 兜底）。
 */
const mocks = vi.hoisted(() => ({
  loadMarket: vi.fn(async (_force?: boolean) => {}),
  searchMarket: vi.fn(async (_query: string) => {}),
  kick: vi.fn(),
  market: [] as Array<{ id: string }>,
}));

vi.mock('../plugins/plugins.svelte', () => ({
  plugins: {
    get market() {
      return mocks.market;
    },
    loadMarket: mocks.loadMarket,
    searchMarket: mocks.searchMarket,
  },
}));

vi.mock('../extension-center/submission-review-poller', () => ({
  submissionReviewPoller: { kick: mocks.kick },
}));

const { parseOfficialPluginReviewApproval, PLUGIN_REVIEW_APPROVED_EVENT } =
  await import('./connect-im-format');
const { OfficialPluginReviewNotice } = await import('./connect-im-official-plugin-notice');

function approvalPayload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    event: PLUGIN_REVIEW_APPROVED_EVENT,
    pluginId: 'io.kepcup/demo-plugin',
    pluginName: '示例插件',
    version: '0.1.0',
    reviewId: 'rev-1',
    approvedAt: '2027-01-01T15:39:00Z',
    ...overrides,
  });
}

function message(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    localId: 'local-1',
    messageId: 'msg-1',
    clientMessageId: null,
    conversationId: 'conv-official',
    seq: 10,
    senderType: 'official',
    senderUserId: null,
    senderOfficialAccountId: 'official-1',
    messageType: 'text',
    body: '你提交的插件 示例插件 v0.1.0 已通过审核并上架',
    payloadJson: approvalPayload(),
    durationMs: null,
    replyToId: null,
    attachmentId: null,
    status: 'sent',
    errorCode: null,
    createdAtClient: Date.parse('2027-01-01T15:39:00Z'),
    createdAtServer: Date.parse('2027-01-01T15:39:00Z'),
    recalledAt: null,
    deletedAt: null,
    updatedAt: Date.parse('2027-01-01T15:39:00Z'),
    attachment: null,
    ...overrides,
  };
}

beforeEach(() => {
  mocks.loadMarket.mockClear();
  mocks.loadMarket.mockImplementation(async () => {});
  mocks.searchMarket.mockClear();
  mocks.searchMarket.mockImplementation(async () => {});
  mocks.kick.mockClear();
  mocks.market = [];
});

describe('parseOfficialPluginReviewApproval', () => {
  it('官方账号 text 消息 + plugin_review_approved payload 命中', () => {
    expect(parseOfficialPluginReviewApproval(message())).toEqual({
      pluginId: 'io.kepcup/demo-plugin',
      pluginName: '示例插件',
      version: '0.1.0',
      reviewId: 'rev-1',
      approvedAt: '2027-01-01T15:39:00Z',
    });
  });

  it('可选字段缺失仍命中，pluginId 去空白', () => {
    const parsed = parseOfficialPluginReviewApproval(
      message({
        payloadJson: JSON.stringify({
          event: PLUGIN_REVIEW_APPROVED_EVENT,
          pluginId: '  io.kepcup/demo-plugin  ',
        }),
      }),
    );
    expect(parsed).toEqual({
      pluginId: 'io.kepcup/demo-plugin',
      pluginName: null,
      version: null,
      reviewId: null,
      approvedAt: null,
    });
  });

  it('非法 JSON / 空 payload / 缺少 pluginId / 空 pluginId / 其他 event 一律忽略', () => {
    const ignored: Array<string | null> = [
      null,
      '',
      '{bad json',
      '[]',
      JSON.stringify({ event: PLUGIN_REVIEW_APPROVED_EVENT }),
      JSON.stringify({ event: PLUGIN_REVIEW_APPROVED_EVENT, pluginId: '' }),
      JSON.stringify({ event: PLUGIN_REVIEW_APPROVED_EVENT, pluginId: '   ' }),
      JSON.stringify({ event: PLUGIN_REVIEW_APPROVED_EVENT, pluginId: 123 }),
      JSON.stringify({ event: 'plugin_review_rejected', pluginId: 'io.kepcup/demo-plugin' }),
    ];
    for (const payloadJson of ignored) {
      expect(parseOfficialPluginReviewApproval(message({ payloadJson }))).toBeNull();
    }
  });

  it('非官方发送者 / 非 text 类型忽略', () => {
    for (const senderType of ['user', 'system']) {
      expect(parseOfficialPluginReviewApproval(message({ senderType }))).toBeNull();
    }
    for (const messageType of ['image', 'video', 'voice', 'file', 'system']) {
      expect(parseOfficialPluginReviewApproval(message({ messageType }))).toBeNull();
    }
  });
});

describe('OfficialPluginReviewNotice', () => {
  it('命中时调用 loadMarket(true) + kick，并在市场仍缺该插件时用 searchMarket 兜底', async () => {
    const notice = new OfficialPluginReviewNotice();
    await expect(notice.handleMessages([message()])).resolves.toBe(1);
    expect(mocks.loadMarket).toHaveBeenCalledTimes(1);
    expect(mocks.loadMarket).toHaveBeenCalledWith(true);
    expect(mocks.kick).toHaveBeenCalledTimes(1);
    expect(mocks.searchMarket).toHaveBeenCalledTimes(1);
    expect(mocks.searchMarket).toHaveBeenCalledWith('io.kepcup/demo-plugin');
  });

  it('loadMarket(true) 后市场已含该插件：不调用 searchMarket', async () => {
    mocks.loadMarket.mockImplementationOnce(async () => {
      mocks.market = [{ id: 'io.kepcup/demo-plugin' }];
    });
    const notice = new OfficialPluginReviewNotice();
    await notice.handleMessages([message()]);
    expect(mocks.loadMarket).toHaveBeenCalledWith(true);
    expect(mocks.searchMarket).not.toHaveBeenCalled();
  });

  it('同一消息（同一 messageId）只触发一次刷新', async () => {
    const notice = new OfficialPluginReviewNotice();
    const same = message();
    await notice.handleMessages([same]);
    await notice.handleMessages([same]);
    await notice.handleMessages([{ ...same, localId: 'local-other' }]);
    expect(mocks.loadMarket).toHaveBeenCalledTimes(1);
    expect(mocks.kick).toHaveBeenCalledTimes(1);
  });

  it('同批内重复消息也只触发一次；不同消息各自触发', async () => {
    const notice = new OfficialPluginReviewNotice();
    const first = message();
    const second = message({ messageId: 'msg-2', localId: 'local-2', seq: 11 });
    await expect(notice.handleMessages([first, first, second])).resolves.toBe(2);
    expect(mocks.loadMarket).toHaveBeenCalledTimes(2);
  });

  it('缺 messageId 时用 localId 去重', async () => {
    const notice = new OfficialPluginReviewNotice();
    const local = message({ messageId: null, localId: 'local-only' });
    await notice.handleMessages([local]);
    await notice.handleMessages([local]);
    expect(mocks.loadMarket).toHaveBeenCalledTimes(1);
  });

  it('非官方审核通过消息不触发刷新', async () => {
    const notice = new OfficialPluginReviewNotice();
    const count = await notice.handleMessages([
      message({ senderType: 'user', senderUserId: 'u1' }),
      message({ payloadJson: null }),
      message({ payloadJson: '{bad json' }),
      message({ messageType: 'image' }),
      message({ payloadJson: JSON.stringify({ event: 'group_created' }) }),
    ]);
    expect(count).toBe(0);
    expect(mocks.loadMarket).not.toHaveBeenCalled();
    expect(mocks.kick).not.toHaveBeenCalled();
    expect(mocks.searchMarket).not.toHaveBeenCalled();
  });

  it('loadMarket 失败仍 kick 并走 searchMarket 兜底，不抛出', async () => {
    mocks.loadMarket.mockRejectedValueOnce(new Error('offline'));
    const notice = new OfficialPluginReviewNotice();
    await expect(notice.handleMessages([message()])).resolves.toBe(1);
    expect(mocks.kick).toHaveBeenCalledTimes(1);
    expect(mocks.searchMarket).toHaveBeenCalledWith('io.kepcup/demo-plugin');
  });

  it('searchMarket 兜底失败静默', async () => {
    mocks.searchMarket.mockRejectedValueOnce(new Error('network'));
    const notice = new OfficialPluginReviewNotice();
    await expect(notice.handleMessages([message()])).resolves.toBe(1);
  });

  it('reset 后同一消息可再次触发（切账号重建状态用）', async () => {
    const notice = new OfficialPluginReviewNotice();
    const same = message();
    await notice.handleMessages([same]);
    notice.reset();
    await notice.handleMessages([same]);
    expect(mocks.loadMarket).toHaveBeenCalledTimes(2);
  });

  it('可注入依赖替换默认实现', async () => {
    const loadMarket = vi.fn(async () => {});
    const kickReviewPoll = vi.fn();
    const searchMarket = vi.fn(async () => {});
    const notice = new OfficialPluginReviewNotice({
      loadMarket,
      kickReviewPoll,
      searchMarket,
      marketHas: () => true,
    });
    await notice.handleMessages([message()]);
    expect(loadMarket).toHaveBeenCalledWith(true);
    expect(kickReviewPoll).toHaveBeenCalledTimes(1);
    expect(searchMarket).not.toHaveBeenCalled();
    expect(mocks.loadMarket).not.toHaveBeenCalled();
  });
});
