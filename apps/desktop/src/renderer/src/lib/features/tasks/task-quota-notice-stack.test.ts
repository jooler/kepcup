import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * 模型额度耗尽排队通知独立堆叠组件（docs/design/30-supervisor-and-tasks.md §3.2）：
 * 固定在右下角（窄屏顶部居中）、每条独立红色卡片、无自动关闭计时（只能手动点
 * × 关闭）、按任务叠加、不受通用 sonner Toaster 的 visibleToasts 切片限制，
 * 并通过实测高度给通用 Toaster 让位避免重叠。
 */
const COMPONENT = readFileSync(new URL('./TaskQuotaNoticeStack.svelte', import.meta.url), 'utf8');
const APP = readFileSync(new URL('../../../App.svelte', import.meta.url), 'utf8');

describe('TaskQuotaNoticeStack', () => {
  it('容器固定在右下角，窄屏顶部居中', () => {
    expect(COMPONENT).toContain('top-3 left-1/2 -translate-x-1/2');
    expect(COMPONENT).toContain('right-4 bottom-4');
    expect(COMPONENT).toContain('{narrow');
  });

  it('卡片是明确的红色底 + 红边 + 白字，并带关闭按钮', () => {
    expect(COMPONENT).toContain('bg-red-600');
    expect(COMPONENT).toContain('border-red-700');
    expect(COMPONENT).toContain('text-white');
    expect(COMPONENT).toContain("aria-label={t('common.close')}");
    expect(COMPONENT).toContain('onclick={() => taskQuotaNotices.dismiss(notice.taskId)}');
  });

  it('按任务叠加渲染，没有自动关闭计时器', () => {
    expect(COMPONENT).toContain('{#each taskQuotaNotices.notices as notice (notice.taskId)}');
    expect(COMPONENT).not.toContain('setTimeout');
    expect(COMPONENT).not.toContain('setInterval');
    expect(COMPONENT).not.toContain('onMount');
    expect(COMPONENT).not.toContain('duration');
  });

  it('堆叠高度封顶可滚动，防多条时溢出视口', () => {
    expect(COMPONENT).toContain('max-height: min(60vh, calc(100vh - 160px))');
    expect(COMPONENT).toContain('overflow-y: auto');
    expect(COMPONENT).toContain('bind:clientHeight={height}');
  });

  it('App 挂载独立堆叠，通用 Toaster 不再用 visibleToasts 硬撑条数，而是按堆叠高度让位', () => {
    expect(APP).toContain('<TaskQuotaNoticeStack narrow={narrowLayout.narrow}');
    expect(APP).not.toContain('visibleToasts=');
    expect(APP).toContain('offset={toasterOffset}');
    expect(APP).toContain('mobileOffset={toasterOffset}');
    expect(APP).toContain('taskQuotaNotices.notices.length > 0 ? quotaNoticeStackHeight : 0');
  });
});
