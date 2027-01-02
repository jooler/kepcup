import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 被引用消息不在当前加载窗口（PAGE_SIZE=60）时的引用行：右栏「报告」引用的报告可能早于
 * 窗口，ChatMessageRow 用引用时留下的快照（`session.quoteSnapshotOf`）渲染引用行；
 * 没有快照（重启后 / 别端发送）退化为占位提示，引用行不再整行消失。
 */
const read = (relative: string): string => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('被引用消息不在加载窗口时的引用行', () => {
  it('ChatMessageRow 用引用快照渲染引用行，没有快照时退化为占位提示', () => {
    const row = read('./ChatMessageRow.svelte');
    expect(row).toContain('session.quoteSnapshotOf(message.replyTo)');
    expect(row).toContain('quotedSnapshotLine(quotedFallback, {');
    expect(row).toContain('data-quoted-fallback="true"');
    expect(row).toContain('data-quoted-earlier="true"');
    expect(row).toContain("t('messages.quotedEarlier')");
    // 分支顺序：窗口内引用优先，其次快照回退，最后才是占位。
    const quotedAt = row.indexOf('{:else if quoted !== null}');
    const fallbackAt = row.indexOf('{:else if quotedFallbackLine !== null}');
    const earlierAt = row.indexOf('{:else if message.replyTo !== null}');
    expect(quotedAt).toBeGreaterThan(-1);
    expect(fallbackAt).toBeGreaterThan(quotedAt);
    expect(earlierAt).toBeGreaterThan(fallbackAt);
  });

  it('中英文都有 messages.quotedEarlier；quoteFailed 文案不再写死「没有会话」', () => {
    const zh = read('../../i18n/locales/zh-CN.ts');
    const en = read('../../i18n/locales/en-US.ts');
    expect(zh).toContain("'messages.quotedEarlier':");
    expect(en).toContain("'messages.quotedEarlier':");
    expect(zh).not.toContain("'reportsTab.quoteFailed': '引用失败：当前没有可发送消息的对话'");
    expect(en).not.toContain(
      "'reportsTab.quoteFailed': 'Could not quote: no conversation is open to send a message'",
    );
  });
});
