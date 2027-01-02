import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { messageViewer } from '../chats/message-viewer.svelte';
import {
  reportViewer,
  reportViewerRequestStale,
  type OpenReportDocument,
} from './report-viewer.svelte';

/**
 * 报告阅读浮层状态：一次只开一份、与会话归属守卫（切会话 / 消息被删自动关闭）、
 * 快照复制，以及与消息全屏查看互斥。
 */

function reportDocument(patch: Partial<OpenReportDocument> = {}): OpenReportDocument {
  return {
    messageId: 'msg_1',
    messageSeq: 1,
    conversationId: 'conv_1',
    session: { conversationId: 'conv_1', view: { messages: [{ id: 'msg_1', seq: 1 }] } },
    host: 'chats',
    report: {
      title: '研究报告',
      summary: '摘要',
      sections: [{ heading: '小节', body: '正文' }],
    },
    ...patch,
  };
}

describe('reportViewer state', () => {
  beforeEach(() => {
    reportViewer.close();
    messageViewer.close();
  });
  afterEach(() => {
    reportViewer.close();
    messageViewer.close();
  });

  it('show / close 切换开关并保存文档', () => {
    expect(reportViewer.open).toBe(false);
    reportViewer.show(reportDocument());
    expect(reportViewer.open).toBe(true);
    expect(reportViewer.current).toMatchObject({
      messageId: 'msg_1',
      conversationId: 'conv_1',
      host: 'chats',
    });
    reportViewer.close();
    expect(reportViewer.open).toBe(false);
    expect(reportViewer.current).toBeNull();
  });

  it('快照复制分节数组与结论文案，外部后续改动不渗入', () => {
    const sections = [{ heading: '小节', body: '正文' }];
    const doc = reportDocument({
      report: { title: 'T', summary: 'S', sections, conclusion: 'C' },
    });
    reportViewer.show(doc);
    sections.push({ heading: '新增', body: 'x' });
    sections[0]!.body = '被改';
    expect(reportViewer.current?.report.sections).toEqual([{ heading: '小节', body: '正文' }]);
    expect(reportViewer.current?.report.conclusion).toBe('C');
  });

  it('打开报告时自动收起消息全屏查看（同一时间只允许一个全文浮层）', () => {
    messageViewer.show({
      messageId: 'msg_1',
      conversationId: 'conv_1',
      session: { conversationId: 'conv_1' },
      host: 'chats',
      title: '数字员工',
      role: 'bot',
      content: '正文',
      mentions: [],
    });
    expect(messageViewer.open).toBe(true);
    reportViewer.show(reportDocument());
    expect(messageViewer.open).toBe(false);
    expect(reportViewer.open).toBe(true);
  });

  it('会话切走或临时会话被释放后判为失效', () => {
    const owner = $state<{ conversationId: string | null }>({ conversationId: 'conv_ex' });
    const doc = reportDocument({ conversationId: 'conv_ex', session: owner });
    reportViewer.show(doc);
    expect(reportViewerRequestStale(reportViewer.current)).toBe(false);

    const stop = $effect.root(() => {
      $effect(() => {
        if (reportViewerRequestStale(reportViewer.current)) reportViewer.close();
      });
    });
    try {
      flushSync();
      expect(reportViewer.open).toBe(true);

      owner.conversationId = 'conv_other';
      flushSync();
      expect(reportViewer.open).toBe(false);
    } finally {
      stop();
    }
    expect(reportViewerRequestStale(null)).toBe(false);
  });

  it('打开的报告所属消息从当前消息列表消失（远程同步删除）时判为失效', () => {
    const session = $state<{
      conversationId: string | null;
      view: { messages: { id: string; seq: number }[] } | null;
    }>({ conversationId: 'conv_1', view: { messages: [{ id: 'msg_1', seq: 1 }] } });
    reportViewer.show(reportDocument({ session }));
    expect(reportViewerRequestStale(reportViewer.current)).toBe(false);

    session.view = { messages: [{ id: 'msg_other', seq: 1 }] };
    expect(reportViewerRequestStale(reportViewer.current)).toBe(true);

    // 删除的是最新一条（消息列表整体都在它之前）。
    session.view = { messages: [{ id: 'msg_older', seq: 1 }] };
    expect(reportViewerRequestStale(reportViewer.current)).toBe(true);

    // 消息列表尚未加载（view 为 null）时不误关闭。
    session.view = null;
    expect(reportViewerRequestStale(reportViewer.current)).toBe(false);
  });

  it('更早的消息被分页裁剪到加载窗口之外时不误判失效', () => {
    const doc = reportDocument({
      messageId: 'msg_5',
      messageSeq: 5,
      session: {
        conversationId: 'conv_1',
        view: {
          messages: [
            { id: 'msg_10', seq: 10 },
            { id: 'msg_11', seq: 11 },
          ],
        },
      },
    });
    expect(reportViewerRequestStale(doc)).toBe(false);
  });

  it('没有 messageId / messageSeq 时只按会话归属判断', () => {
    const doc = reportDocument({
      messageId: null,
      messageSeq: null,
      session: { conversationId: 'conv_1', view: { messages: [] } },
    });
    expect(reportViewerRequestStale(doc)).toBe(false);
  });

  it('右栏独立文档（host panel、session null）不判失效、不参与 park / restore', () => {
    reportViewer.show(
      reportDocument({
        host: 'panel',
        session: null,
        messageId: 'msg_r1',
        messageSeq: 3,
        conversationId: 'conv_other',
      }),
    );
    expect(reportViewer.open).toBe(true);
    expect(reportViewer.current?.host).toBe('panel');
    expect(reportViewerRequestStale(reportViewer.current)).toBe(false);
    // 离开当前会话（park）不收进缓存、也不关掉这个浮层。
    reportViewer.park('conv_current');
    expect(reportViewer.open).toBe(true);
    expect(reportViewer.current?.host).toBe('panel');
    reportViewer.restore('conv_other');
    expect(reportViewer.current?.host).toBe('panel');
    reportViewer.close();
    expect(reportViewer.open).toBe(false);
  });

  it('右栏独立文档不清掉其它会话缓存的报告', () => {
    reportViewer.show(reportDocument({ conversationId: 'conv_1' }));
    reportViewer.park('conv_1');
    expect(reportViewer.open).toBe(false);
    reportViewer.show(
      reportDocument({
        host: 'panel',
        session: null,
        conversationId: 'conv_1',
        messageId: 'msg_panel',
      }),
    );
    expect(reportViewer.current?.host).toBe('panel');
    reportViewer.close();
    reportViewer.restore('conv_1');
    expect(reportViewer.open).toBe(true);
    expect(reportViewer.current?.messageId).toBe('msg_1');
  });

  it('右栏独立文档开着时 restore：不挡该会话缓存的报告恢复（它让位）', () => {
    reportViewer.show(reportDocument({ messageId: 'msg_1', conversationId: 'conv_1' }));
    reportViewer.park('conv_1');
    reportViewer.show(
      reportDocument({
        host: 'panel',
        session: null,
        messageId: 'msg_panel',
        conversationId: 'conv_1',
      }),
    );
    expect(reportViewer.current?.messageId).toBe('msg_panel');
    reportViewer.restore('conv_1');
    expect(reportViewer.current?.messageId).toBe('msg_1');
    expect(reportViewer.current?.host).toBe('chats');
  });
});
