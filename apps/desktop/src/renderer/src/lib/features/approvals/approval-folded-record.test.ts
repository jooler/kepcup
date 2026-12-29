import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 折叠审批记录行（处理后的单行记录）的布局契约：回执文案截断为最多 7 字符 +
 * 省略号（完整文本保留在 title / aria-label），标题单行不换行不被压缩，整行
 * 不横向撑出容器。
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

  it('title spans stay on one line and never wrap', () => {
    const titleMarks = [...FOLDED.matchAll(/\{title\} ·/g)];
    expect(titleMarks.length).toBe(10);
    for (const mark of titleMarks) {
      const tag = openingTagBefore(FOLDED, '<span', mark.index!);
      expect(tag).toContain('whitespace-nowrap');
      // 普通标题不收缩；失败原因可能很长，用 min-w-0 + truncate 单行截断。
      expect(
        tag.includes('shrink-0') || (tag.includes('min-w-0') && tag.includes('truncate')),
      ).toBe(true);
    }
  });

  it('receipt text is compacted to 7 chars with the full text kept in title / aria-label', () => {
    const script = APPROVAL_CARD.slice(0, APPROVAL_CARD.indexOf('</script>'));
    expect(script).toContain('compactReceipt(effectReceipt)');
    // Visible text uses the truncated receipt, not the raw one.
    expect(FOLDED).toMatch(
      /data-testid="approval-effect-receipt"[\s\S]*?\{effectReceiptShort\}<\/span/,
    );
    expect(FOLDED).not.toMatch(/data-testid="approval-effect-receipt"[^>]*>\{effectReceipt\}</);
    // Full receipt is still exposed.
    expect(FOLDED).toContain('title={effectReceipt ?? undefined}');
    expect(FOLDED).toContain('aria-label={effectReceipt ?? undefined}');
  });

  it('the code segment keeps the flexible shrink role', () => {
    expect(FOLDED).toContain('class="min-w-0 flex-1 truncate"');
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
