/**
 * Markdown → HTML。
 *
 * 用 GFM（表格、删除线、任务列表、代码块），正文由模型产出 Markdown 更稳定；
 * 转换后的 HTML 还会经过 `sanitizeHtml` 清洗，再提交给实研派编辑器。
 * `marked` 在构建时由 build.mjs 安装并打进 MCPB，单文件运行时无 node_modules。
 */
import { marked } from 'marked';

/**
 * @param {string} markdown
 * @returns {string}
 */
export function markdownToHtml(markdown) {
  const source = String(markdown ?? '');
  const html = marked.parse(source, {
    gfm: true,
    breaks: false,
    async: false,
  });
  return typeof html === 'string' ? html : String(html);
}
