/**
 * 插件投稿客户端预审规则（设计 72 §4.3 / §7 第 5 条）：包内文本源码文件单文件 ≤500 行。
 * 服务端复审同样按 500 行拒绝（400 `PLUGIN_PACKAGE_LINE_LIMIT`）；客户端在投稿前
 * 先做同样检查，超限阻止投稿并提示具体文件与行数。
 */

export const PLUGIN_SOURCE_MAX_LINES = 500;

/** 视为文本源码 / 文本配置的扩展名（小写、不含点）。 */
const TEXT_SOURCE_EXTENSIONS: ReadonlySet<string> = new Set([
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'kts',
  'swift',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'bat',
  'cmd',
  'sql',
  'html',
  'htm',
  'css',
  'scss',
  'sass',
  'less',
  'vue',
  'svelte',
  'json',
  'jsonc',
  'yaml',
  'yml',
  'toml',
  'ini',
  'conf',
  'md',
  'markdown',
  'txt',
  'xml',
  'svg',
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
