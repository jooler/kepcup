import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 消息附件行图片缩略图布局：86×86 正方形，图片 object-cover 按比例填满裁切
 * （容器内不得有空隙），点击仍进灯箱；多图由外层 flex-wrap 横向排列、自动换行。
 */
describe('MessageAttachments image thumbnail layout', () => {
  const source = readFileSync(new URL('./MessageAttachments.svelte', import.meta.url), 'utf8');

  it('renders image thumbnails in a fixed 86x86 square filled with object-cover', () => {
    expect(source).toContain('size-[86px] shrink-0 overflow-hidden');
    expect(source).toContain('block size-full object-cover');
    expect(source).not.toContain('max-h-56 min-h-16 max-w-64 min-w-16');
  });

  it('keeps the loading placeholder the same square and the lightbox click handler', () => {
    expect(source).toContain('data-testid="attachment-image-loading"');
    expect(source).toContain('class="flex size-full items-center justify-center bg-muted/40"');
    expect(source).not.toContain('h-28 w-44');
    expect(source).toContain('data-testid="attachment-image"');
    expect(source).toContain('onclick={() => openLightbox(attachment)}');
  });

  it('wraps multiple images with the flex-wrap container and leaves other kinds untouched', () => {
    expect(source).toContain('<div class="mb-1 flex flex-wrap gap-1">');
    expect(source).toContain('data-testid="attachment-video"');
    expect(source).toContain('data-testid="attachment-audio"');
    expect(source).toContain('data-testid="attachment-chip"');
  });
});
