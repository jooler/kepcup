import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { openExternalLink } from './external-link';

/**
 * 对话 Markdown 外链确认弹框（替换 streamdown 内置 LinkSafetyModal）：
 * - 暗色 / 亮色主题可读性：内置弹框的 Tailwind 类名在 node_modules 里、构建扫不到，
 *   只剩 bg-white 生效，文字继承页面浅色前景——这里钉住自定义弹框只使用应用语义色
 *   token 与统一 Dialog，不再写死颜色类。
 * - Open link 真实打开：streamdown 默认 onConfirm 走 window.open，被桌面主窗口的
 *   setWindowOpenHandler deny；桌面必须走 window.kepcup.openExternal（IPC →
 *   主进程 shell.openExternal），web / 远程端点才用 window.open，成功后关闭弹框。
 * 没有 DOM（node 环境），交互入口用源码契约 + 纯函数行为测试覆盖。
 */

function source(name: string): string {
  return readFileSync(new URL(name, import.meta.url), 'utf8');
}

describe('外链打开逻辑（Confirm 弹框 Open link）', () => {
  it('桌面端经 openExternal（shell:openExternal IPC）打开，并传入原始 URL', async () => {
    const openExternal = vi.fn(async () => undefined);
    const openWindow = vi.fn();
    await openExternalLink('https://console.kepcup.com/', {
      desktop: true,
      openExternal,
      openWindow,
    });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://console.kepcup.com/');
    expect(openWindow).not.toHaveBeenCalled();
  });

  it('web / 远程端点退化为浏览器新标签页（noopener noreferrer）', async () => {
    const openExternal = vi.fn(async () => undefined);
    const openWindow = vi.fn(() => ({}));
    await openExternalLink('https://example.com/docs', {
      desktop: false,
      openExternal,
      openWindow,
    });
    expect(openWindow).toHaveBeenCalledTimes(1);
    expect(openWindow).toHaveBeenCalledWith(
      'https://example.com/docs',
      '_blank',
      'noopener,noreferrer',
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('IPC 失败时抛错（弹框保持打开并提示），不静默吞掉', async () => {
    const openExternal = vi.fn(async () => {
      throw new Error('invalid url');
    });
    await expect(
      openExternalLink('https://bad.example/', { desktop: true, openExternal }),
    ).rejects.toThrow('invalid url');
  });

  it('空 URL 与缺少打开通道时拒绝，不触发任何打开', async () => {
    const openExternal = vi.fn(async () => undefined);
    const openWindow = vi.fn();
    await expect(
      openExternalLink('   ', { desktop: true, openExternal, openWindow }),
    ).rejects.toThrow('empty');
    expect(openExternal).not.toHaveBeenCalled();
    await expect(openExternalLink('https://example.com/', { desktop: true })).rejects.toThrow(
      'openExternal is unavailable',
    );
    await expect(openExternalLink('https://example.com/', { desktop: false })).rejects.toThrow(
      'openWindow is unavailable',
    );
  });
});

describe('外链确认弹框（ExternalLinkModal）', () => {
  const modal = source('./ExternalLinkModal.svelte');
  const markdown = source('./Markdown.svelte');

  it('Open link 走 openExternalLink 并在成功后关闭弹框，不依赖 streamdown 的 window.open onConfirm', () => {
    expect(modal).toContain("import { openExternalLink } from './external-link'");
    expect(modal).toContain('await openExternalLink(url, {');
    expect(modal).toContain('openExternal: window.kepcup?.openExternal');
    expect(modal).toContain('onClose();');
    expect(modal).toContain("toast.error(t('chats.externalLinkOpenFailed'))");
    expect(modal).toContain('onclick={() => void openLink()}');
    expect(modal).toContain('data-testid="external-link-open"');
    expect(modal).toContain("t('chats.externalLinkOpen')");
  });

  it('复用应用统一样式的 Dialog 与语义色 token，不再有写死的白底 / 灰字类', () => {
    const markup = modal.slice(modal.indexOf('</script>'));
    for (const cls of [
      'bg-white',
      'bg-gray-50',
      'bg-gray-900',
      'text-gray-500',
      'text-gray-600',
      'text-gray-700',
      'text-gray-900',
      'border-gray-200',
    ]) {
      expect(markup, cls).not.toContain(cls);
    }
    expect(modal).toContain("from '$lib/components/ui/dialog'");
    expect(modal).toContain('<DialogContent');
    expect(modal).toContain('<DialogTitle>');
    expect(modal).toContain('<DialogDescription>');
    expect(modal).toContain('<Button');
    expect(modal).toContain('bg-muted');
    expect(modal).toContain('text-foreground');
  });

  it('复制链接使用剪贴板并在 2 秒后复位，关闭重置状态', () => {
    expect(modal).toContain('navigator.clipboard.writeText(url)');
    expect(modal).toContain('t(\'chats.externalLinkCopied\')');
    expect(modal).toContain('t(\'chats.externalLinkCopy\')');
    expect(modal).toContain('}, 2000);');
    expect(modal).toContain('if (!isOpen)');
  });

  it('Markdown 统一注入自定义确认弹框（renderModal），plainLinks 仍禁用确认', () => {
    expect(markdown).toContain("import ExternalLinkModal from './ExternalLinkModal.svelte'");
    expect(markdown).toContain('{#snippet externalLinkModal(props: LinkSafetyModalProps)}');
    expect(markdown).toContain('<ExternalLinkModal {...props} />');
    expect(markdown).toContain('renderModal: externalLinkModal');
    expect(markdown).toContain('linkSafety: { enabled: false }');
    expect(markdown).toContain("import PlainLink from './PlainLink.svelte'");
  });

  it('Wiki 页面也改走 Markdown 统一入口（不再直接用裸 Streamdown 漏掉自定义弹框）', () => {
    const wiki = source('../wiki/WikiBrowser.svelte');
    expect(wiki).toContain("import Markdown from '../chats/Markdown.svelte'");
    expect(wiki).not.toContain('lazyMarkdown.component');
    expect(wiki).toContain('<Markdown content={page?.content ?? \'\'} />');
    expect(wiki).toContain('<Markdown content={historyPage?.content ?? \'\'} />');
  });
});
