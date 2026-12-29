import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 折叠审批记录行（处理后的单行记录）的布局契约：回执文案截断为最多 7 字符 +
 * 省略号（完整文本保留在悬停 title，并用 sr-only 全文给读屏），标题单行截断，
 * 状态与回执不收缩，整行不横向撑出容器。
 */
const APPROVAL_CARD = readFileSync(new URL('./ApprovalCard.svelte', import.meta.url), 'utf8');
const HANDOVER_CARD = readFileSync(
  new URL('../handover/HandoverCard.svelte', import.meta.url),
  'utf8',
);

function foldedBlock(source: string, recordNeedle: string, endNeedle: string): string {
  const record = source.indexOf(recordNeedle);
  expect(record, `missing ${recordNeedle}`).toBeGreaterThan(-1);
  const start = source.lastIndexOf('<div', record);
  expect(start).toBeGreaterThan(-1);
  const end = source.indexOf(endNeedle, record);
  expect(end, `missing ${endNeedle}`).toBeGreaterThan(record);
  return source.slice(start, end);
}

function openingTagAt(text: string, start: number): string {
  const end = text.indexOf('>', start);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end + 1);
}

function openingTagBefore(text: string, tag: string, index: number): string {
  const start = text.lastIndexOf(tag, index);
  expect(start).toBeGreaterThan(-1);
  const end = text.indexOf('>', start);
  expect(end).toBeGreaterThan(start);
  expect(end).toBeLessThanOrEqual(index);
  return text.slice(start, end + 1);
}

const FOLDED = foldedBlock(
  APPROVAL_CARD,
  'data-testid={`approval-record-${approval.id}`}',
  'data-testid={`approval-card-${approval.id}`}',
);

describe('ApprovalCard folded record layout', () => {
  it('clips the row so nothing can stretch the container', () => {
    expect(openingTagAt(FOLDED, 0)).toContain('overflow-hidden');
  });

  it('title spans stay on one line, truncate instead of wrapping, and can shrink', () => {
    const titleMarks = [...FOLDED.matchAll(/\{title\} ·/g)];
    expect(titleMarks.length).toBe(10);
    for (const mark of titleMarks) {
      const tag = openingTagBefore(FOLDED, '<span', mark.index!);
      expect(tag).toContain('whitespace-nowrap');
      // 窄宽下标题可收缩并单行省略（flex-shrink 默认 1），不会竖排，也不会挤压其他段。
      expect(tag).toContain('min-w-0');
      expect(tag).toContain('truncate');
      expect(tag).not.toContain('shrink-0');
    }
  });

  it('receipt text is compacted to 7 chars with the full text kept in title and sr-only', () => {
    const script = APPROVAL_CARD.slice(0, APPROVAL_CARD.indexOf('</script>'));
    expect(script).toContain('compactReceipt(effectReceipt)');
    // Visible text uses the truncated receipt, not the raw one.
    expect(FOLDED).toMatch(
      /data-testid="approval-effect-receipt"[\s\S]*?\{effectReceiptShort\}<\/span/,
    );
    expect(FOLDED).not.toMatch(/data-testid="approval-effect-receipt"[^>]*>\{effectReceipt\}</);
    // 可见截断文本对读屏隐藏，完整回执另用 sr-only 给读屏（裸 span 上的 aria-label 不被支持）。
    expect(FOLDED).not.toContain('aria-label={effectReceipt');
    expect(FOLDED).toMatch(
      /data-testid="approval-effect-receipt"[\s\S]*?aria-hidden="true"[\s\S]*?<span class="sr-only"[^>]*>\{effectReceipt\}<\/span/,
    );
    // Full receipt is still exposed on hover and to assistive tech.
    expect(FOLDED).toContain('title={effectReceipt ?? undefined}');
  });

  it('effect status + receipt stays fixed-width and decidedBy truncates instead of clipping', () => {
    const statusIdx = FOLDED.indexOf('data-testid="approval-effect-status"');
    expect(statusIdx).toBeGreaterThan(-1);
    const statusTag = openingTagAt(FOLDED, FOLDED.lastIndexOf('<span', statusIdx));
    expect(statusTag).toContain('shrink-0');
    expect(statusTag).toContain('whitespace-nowrap');
    const decidedIdx = FOLDED.indexOf('data-testid="approval-decided-by"');
    expect(decidedIdx).toBeGreaterThan(-1);
    const decidedTag = openingTagAt(FOLDED, FOLDED.lastIndexOf('<span', decidedIdx));
    expect(decidedTag).toContain('ml-auto');
    expect(decidedTag).toContain('min-w-0');
    expect(decidedTag).toContain('truncate');
    expect(decidedTag).toContain('whitespace-nowrap');
    expect(decidedTag).not.toContain('shrink-0');
  });

  it('pending card prior-effect banner wraps long receipts instead of overflowing', () => {
    const bannerSpan = openingTagBefore(
      APPROVAL_CARD,
      '<span',
      APPROVAL_CARD.indexOf("t('approvals.priorCompleted'"),
    );
    expect(bannerSpan).toContain('min-w-0');
    expect(bannerSpan).toContain('break-all');
  });

  it('the code segment keeps a weighted shrink share so it is not squeezed to zero first', () => {
    const codeTags = [...FOLDED.matchAll(/<code\b[^>]*>/g)].map((m) => m[0]);
    expect(codeTags.length).toBeGreaterThanOrEqual(3);
    for (const tag of codeTags) {
      expect(tag).toContain('min-w-0');
      expect(tag).toContain('truncate');
      // flex-basis 非 0 才能参与加权收缩；常见宽度下 grow 仍占满剩余空间。
      expect(tag).toContain('grow');
      expect(tag).toContain('shrink');
      expect(tag).toMatch(/\bbasis-(?:\d+|\[[^\]]+\])/);
      expect(tag).not.toContain('flex-1');
    }
  });
});

describe('HandoverCard folded record layout', () => {
  const HANDOVER_FOLDED = foldedBlock(
    HANDOVER_CARD,
    'data-testid={`approval-record-${approval.id}`}',
    'data-testid={pending ?',
  );

  it('clips the row and lets the title + direction truncate instead of wrapping', () => {
    expect(openingTagAt(HANDOVER_FOLDED, 0)).toContain('overflow-hidden');
    const titleTag = openingTagBefore(
      HANDOVER_FOLDED,
      '<span',
      HANDOVER_FOLDED.indexOf("{t('handover.title')}"),
    );
    expect(titleTag).toContain('whitespace-nowrap');
    expect(titleTag).toContain('min-w-0');
    expect(titleTag).toContain('truncate');
  });
});
