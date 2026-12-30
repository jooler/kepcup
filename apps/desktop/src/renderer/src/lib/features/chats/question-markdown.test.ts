import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { insertHardLineBreaks } from './user-markdown';

/**
 * 提问卡正文的 markdown 渲染（对话提问卡 + 任务提问卡）：
 *
 * - 正文复用消息气泡的 Markdown 组件（streamdown 同一套管线），不再原样露出
 *   反引号 / 星号；选项、表单字段与已答行保持纯文本，点击区不被胶囊或链接破坏。
 * - 卡片明暗取反，shiki 代码 token 的主题要反转（页面亮→卡片暗→github-dark），
 *   行内代码 / 代码块底色按卡片局部变量取混色，不能跟随页面主题。
 * - 链接不跳转、不弹「打开链接」确认。
 * - 单换行必须保留（markdown 默认会折成空格）。
 *
 * 这里没有 DOM：「渲染出 <code> / <strong> / <ul>」由共享的 streamdown 管线
 * 保证（Bot 气泡同一条路径），测试钉住卡片确实走的是这条路径、正文没有被
 * 转义或预格式化，以及换行的预处理结果。
 */

function source(name: string): string {
  return readFileSync(new URL(name, import.meta.url), 'utf8');
}

const cardCases = [
  {
    name: '任务提问卡',
    code: source('../tasks/TaskQuestionCard.svelte'),
    bodyTestId: 'task-question-text',
  },
  {
    name: '对话提问卡',
    code: source('./ConversationQuestionCard.svelte'),
    bodyTestId: 'conversation-question-text',
  },
] as const;

function textBlock(code: string, testId: string): string {
  const start = code.indexOf(`data-testid="${testId}"`);
  expect(start).toBeGreaterThanOrEqual(0);
  // 正文块不大：从 testid 往后取到闭合的卡片分支之前即可。
  return code.slice(start, start + 300);
}

describe('提问卡正文 markdown 渲染', () => {
  it('两张卡都走 QuestionMarkdown 共用组件，并标记 data-question-markdown', () => {
    for (const { code, bodyTestId } of cardCases) {
      expect(code).toContain('QuestionMarkdown.svelte');
      expect(code).toContain("<QuestionMarkdown content={content.text ?? ''} />");
      expect(code).toContain('data-question-markdown');
      // 改渲染后不能再靠 whitespace-pre-wrap 显示换行（换行由预处理 + markdown 负责）。
      expect(textBlock(code, bodyTestId)).not.toContain('whitespace-pre-wrap');
    }
  });

  it('选项 / 表单字段 / 已答行保持纯文本，不经过 markdown 渲染', () => {
    for (const { code } of cardCases) {
      // 候选答案按钮直接输出 option 文本；没有把 option 交给 QuestionMarkdown。
      expect(code).toContain('>{option}</span>');
      expect(code).not.toContain('<QuestionMarkdown content={option}');
      expect(code).not.toContain('<QuestionMarkdown content={field.label}');
      expect(code).not.toContain('<QuestionMarkdown content={answer}');
    }
  });

  it('QuestionMarkdown 复用消息气泡的 Markdown 组件（invertTheme + plainLinks + 硬换行）', () => {
    const code = source('./QuestionMarkdown.svelte');
    expect(code).toContain("import Markdown from './Markdown.svelte'");
    expect(code).toContain("import { insertHardLineBreaks } from './user-markdown'");
    expect(code).toContain('insertHardLineBreaks(content)');
    expect(code).toContain('invertTheme');
    expect(code).toContain('plainLinks');
    // 管线未就绪时按原文兜底（保留同样的字符与换行）。
    expect(code).toContain('fallback={content}');
    expect(code).toContain('lazyMarkdown.start()');
  });

  it('Markdown 把 invertTheme / surface 交给 resolveMarkdownShikiTheme 选择 shiki 主题对，plainLinks 关掉链接安全确认并输出纯文本链接', () => {
    const markdown = source('./Markdown.svelte');
    expect(markdown).toContain("import { resolveMarkdownShikiTheme } from './code-block-theme'");
    expect(markdown).toContain(
      'const shikiTheme = $derived(resolveMarkdownShikiTheme({ invertTheme, surface }));',
    );
    expect(markdown).toMatch(/\n\s*\{shikiTheme\}\n/);
    expect(markdown).toContain('linkSafety: { enabled: false }');
    expect(markdown).toContain('components: { a: PlainLink }');

    const plainLink = source('./PlainLink.svelte');
    // 只有 span：不渲染 <a> / button，不会跳转、也不会成为点击区。
    expect(plainLink).toContain('<span');
    const plainLinkMarkup = plainLink.slice(plainLink.indexOf('</script>'));
    expect(plainLinkMarkup).not.toContain('<a');
    expect(plainLinkMarkup).not.toContain('<button');
  });

  it('卡片内的 markdown 排版按卡片局部变量取色（暗色模式下不出现与底色冲突的块）', () => {
    const css = readFileSync(new URL('../../../app.css', import.meta.url), 'utf8');
    expect(css).toContain('[data-question-markdown] [data-streamdown-codespan]');
    expect(css).toContain(
      "[data-question-markdown] [data-streamdown='code-block'] {\n  margin-block: 0;\n  background: color-mix(in oklab, var(--foreground) 6%, var(--background));",
    );
    expect(css).toContain('[data-question-markdown] {\n  overflow-x: auto;');
    // 行内代码底色用 currentColor 混色（任一取反方向都可见），不读 --muted。
    const codespan = /\[data-question-markdown\] \[data-streamdown-codespan\] \{([^}]*)\}/.exec(
      css,
    )?.[1];
    expect(codespan).toBeDefined();
    expect(codespan).toContain('color-mix(in oklab, currentColor 16%, transparent)');
  });

  it('单换行补成硬换行，反引号 / 围栏 / 加粗 / 列表语法原样保留', () => {
    const question = [
      '新增 `tasks.activeByBot` 聚合接口会触发一个域外改动：',
      '`apps/team-server/server/src/policy/method-policy.ts` 用 **satisfies** 强制归类。',
      '',
      '- 选项一',
      '- 选项二',
      '',
      '```ts',
      'const a = 1;',
      'const b = 2;',
      '```',
    ].join('\n');
    const markdown = insertHardLineBreaks(question);
    // 段内单换行 → 行尾两个空格（markdown 硬换行）。
    expect(markdown).toContain('聚合接口会触发一个域外改动：  \n');
    expect(markdown).toContain('强制归类。');
    // 语法本身不被转义 / 破坏。
    expect(markdown).toContain('`tasks.activeByBot`');
    expect(markdown).toContain('**satisfies**');
    expect(markdown).toContain('- 选项一  \n- 选项二');
    // 围栏代码块内部不加硬换行。
    expect(markdown).toContain('```ts\nconst a = 1;\nconst b = 2;\n```');
  });
});
