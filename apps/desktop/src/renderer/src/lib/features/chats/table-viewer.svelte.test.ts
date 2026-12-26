import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  tableViewer,
  tableViewerRequestStale,
  type OpenTableDocument,
} from './table-viewer.svelte';

/**
 * 表格全屏查看浮层状态：一次只开一张表、快照字段、会话归属守卫（切会话 / 临时
 * 会话被释放自动关闭）。
 */

function tableDocument(patch: Partial<OpenTableDocument> = {}): OpenTableDocument {
  return {
    conversationId: 'conv_1',
    session: { conversationId: 'conv_1' },
    host: 'chats',
    markdown: '| A | B |\n| --- | --- |\n| 1 | 2 |',
    userMessage: false,
    mentions: [],
    ...patch,
  };
}

describe('tableViewer state', () => {
  beforeEach(() => {
    tableViewer.close();
  });
  afterEach(() => {
    tableViewer.close();
  });

  it('show / close 切换开关并保存文档', () => {
    expect(tableViewer.open).toBe(false);
    tableViewer.show(tableDocument());
    expect(tableViewer.open).toBe(true);
    expect(tableViewer.current).toMatchObject({
      conversationId: 'conv_1',
      host: 'chats',
      markdown: '| A | B |\n| --- | --- |\n| 1 | 2 |',
      userMessage: false,
    });
    tableViewer.close();
    expect(tableViewer.open).toBe(false);
    expect(tableViewer.current).toBeNull();
  });

  it('再次打开覆盖上一张表（只保留最新一个）', () => {
    tableViewer.show(tableDocument({ markdown: '| 旧 |' }));
    tableViewer.show(tableDocument({ markdown: '| 新 |', host: 'card', userMessage: true }));
    expect(tableViewer.current).toMatchObject({
      markdown: '| 新 |',
      host: 'card',
      userMessage: true,
    });
  });

  it('抓取来源消息的 mentions 快照，关闭后清空', () => {
    const mentions = ['file:/tmp/a.md'];
    tableViewer.show(tableDocument({ userMessage: true, mentions }));
    // 外部数组后续变更不影响已打开的浮层。
    mentions.push('folder:/tmp/b');
    expect(tableViewer.current?.mentions).toEqual(['file:/tmp/a.md']);
    tableViewer.close();
    expect(tableViewer.current).toBeNull();
  });

  it('会话切走或临时会话被释放后判为失效', () => {
    const owner = $state<{ conversationId: string | null }>({ conversationId: 'conv_ex' });
    const doc = tableDocument({ conversationId: 'conv_ex', session: owner });
    tableViewer.show(doc);
    expect(tableViewerRequestStale(tableViewer.current)).toBe(false);

    const stop = $effect.root(() => {
      $effect(() => {
        if (tableViewerRequestStale(tableViewer.current)) tableViewer.close();
      });
    });
    try {
      flushSync();
      expect(tableViewer.open).toBe(true);

      owner.conversationId = 'conv_other';
      flushSync();
      expect(tableViewer.open).toBe(false);
    } finally {
      stop();
    }
    expect(tableViewerRequestStale(null)).toBe(false);
  });
});
