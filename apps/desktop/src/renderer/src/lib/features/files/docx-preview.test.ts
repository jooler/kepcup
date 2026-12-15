import { describe, expect, it, vi } from 'vitest';
import { renderDocxPreview } from './docx-preview';
import { OfficeLimitError } from './zip-safety';

const dummyBytes = new Uint8Array([1, 2, 3]);

describe('renderDocxPreview', () => {
  it('主路径使用 docx-preview，结果经消毒并清理 CSS', async () => {
    const seen: string[] = [];
    const convert = vi.fn(async () => '<p>mammoth</p>');
    const result = await renderDocxPreview(dummyBytes, {
      checkZip: () => ({ ok: true }),
      renderWithDocxPreview: async () => ({
        html: '<div class="docx">raw</div><script>alert(1)</script>',
        css: '@import url(https://evil.example/a.css);\n.docx{color:red;background:url(https://evil.example/x.png)}',
      }),
      convertWithMammoth: convert,
      sanitizeHtml: async (html) => {
        seen.push(html);
        return html.replace(/<script[\s\S]*?<\/script>/g, '');
      },
    });
    expect(result.renderer).toBe('docx-preview');
    expect(result.html).toBe('<div class="docx">raw</div>');
    expect(seen).toHaveLength(1);
    expect(convert).not.toHaveBeenCalled();
    expect(result.css).not.toContain('@import');
    expect(result.css).not.toContain('evil.example');
    expect(result.css).toContain('.docx-preview-body .docx');
    expect(result.css).toContain('color: red');
  });

  it('docx-preview 失败时回退 mammoth，并对回退输出消毒', async () => {
    const sanitized: string[] = [];
    const result = await renderDocxPreview(dummyBytes, {
      checkZip: () => ({ ok: true }),
      renderWithDocxPreview: async () => {
        throw new Error('unsupported document');
      },
      convertWithMammoth: async () => '<p>fallback</p><img src=x onerror=alert(1)>',
      sanitizeHtml: async (html) => {
        sanitized.push(html);
        return html.replace(/<img[^>]*>/, '');
      },
    });
    expect(result.renderer).toBe('mammoth');
    expect(result.css).toBe('');
    expect(result.html).toBe('<p>fallback</p>');
    expect(sanitized[0]).toContain('onerror');
  });

  it('ZIP 护栏超限直接拒绝，不调用任何渲染器也不回退', async () => {
    const primary = vi.fn(async () => ({ html: '', css: '' }));
    const fallback = vi.fn(async () => '');
    await expect(
      renderDocxPreview(dummyBytes, {
        checkZip: () => ({ ok: false, reason: 'total_too_large' }),
        renderWithDocxPreview: primary,
        convertWithMammoth: fallback,
        sanitizeHtml: async (html) => html,
      }),
    ).rejects.toBeInstanceOf(OfficeLimitError);
    expect(primary).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
  });

  it('主路径产出超过渲染护栏时抛 OfficeLimitError，不回退', async () => {
    const fallback = vi.fn(async () => '<p>small</p>');
    await expect(
      renderDocxPreview(dummyBytes, {
        checkZip: () => ({ ok: true }),
        renderWithDocxPreview: async () => ({ html: '<p>'.repeat(20), css: '' }),
        convertWithMammoth: fallback,
        sanitizeHtml: async (html) => html,
        renderedLimits: { maxChars: 1_000, maxElements: 5 },
      }),
    ).rejects.toBeInstanceOf(OfficeLimitError);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('主路径 CSS 超过护栏时抛 OfficeLimitError，不回退', async () => {
    const fallback = vi.fn(async () => '<p>small</p>');
    await expect(
      renderDocxPreview(dummyBytes, {
        checkZip: () => ({ ok: true }),
        renderWithDocxPreview: async () => ({ html: '<p>x</p>', css: '.a{color:red}'.repeat(50) }),
        convertWithMammoth: fallback,
        sanitizeHtml: async (html) => html,
        renderedCssLimits: { maxChars: 100 },
      }),
    ).rejects.toBeInstanceOf(OfficeLimitError);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('回退产出超过渲染护栏时同样拒绝', async () => {
    await expect(
      renderDocxPreview(dummyBytes, {
        checkZip: () => ({ ok: true }),
        renderWithDocxPreview: async () => {
          throw new Error('primary failed');
        },
        convertWithMammoth: async () => '<p>x</p>'.repeat(20),
        sanitizeHtml: async (html) => html,
        renderedLimits: { maxChars: 1_000, maxElements: 5 },
      }),
    ).rejects.toBeInstanceOf(OfficeLimitError);
  });

  it('主路径与回退都失败时给出包含两段原因的错误', async () => {
    await expect(
      renderDocxPreview(dummyBytes, {
        checkZip: () => ({ ok: true }),
        renderWithDocxPreview: async () => {
          throw new Error('primary boom');
        },
        convertWithMammoth: async () => '<p>x</p>',
        sanitizeHtml: async () => {
          throw new Error('sanitize boom');
        },
      }),
    ).rejects.toThrow(/primary boom.*sanitize boom/s);
  });
});
