/**
 * 插件投稿客户端预审规则（设计 72 §4.3 / §7 第 5 条）：包内文本源码文件单文件 ≤5000 行。
 * 服务端复审同样按 5000 行拒绝（400 `PLUGIN_PACKAGE_LINE_LIMIT`）；客户端在投稿前
 * 先做同样检查，超限阻止投稿并提示具体文件与行数。
 */

export const PLUGIN_SOURCE_MAX_LINES = 5000;

/**
 * 视为文本源码的扩展名（小写、不含点）；与 Connect 服务端复审的
 * `sourceCodeExts`（apps/connect/internal/pluginmarket/submission_package.go）保持同一白名单：
 * 文档（md / txt）、配置（json / yaml / toml / xml）与图片（svg）不计入行数限制。
 */
const TEXT_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'ts',
  'tsx',
  'js',
  'jsx',
  'mjs',
  'cjs',
  'mts',
  'cts',
  'py',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'rb',
  'php',
  'lua',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'c',
  'h',
  'cc',
  'cpp',
  'hpp',
  'cs',
  'sql',
  'css',
  'scss',
  'less',
  'html',
  'htm',
  'vue',
  'svelte',
]);

/** 按文件名扩展名判定是否属于需要做行数限制的文本源码文件。 */
export function isPluginTextSourceFile(fileName: string): boolean {
  const base = fileName.split('/').pop() ?? fileName;
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return false;
  return TEXT_SOURCE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/**
 * 文本行数：CRLF / CR / LF 都算换行；末尾换行不额外算一行；空文本 0 行。
 */
export function countPluginSourceLines(text: string): number {
  if (text.length === 0) return 0;
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.length;
}
