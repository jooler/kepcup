import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { leaseWaitingText, statusTextClass } from './lease-waiting';

/**
 * 审查 S3：写入租约的 reason（持有者正在做什么）在状态行不得被省略号截断。
 * 数据链路本身无损（core `LeaseHolder.reason` → `lease.waiting` 的
 * `z.string()` → 渲染端 store），截断只发生在状态行的 `truncate` 类上；这里
 * 钉住文案不剪字 + 状态行在有租约时改用换行。
 */

/** 与 i18n 的 `t` 同形的假实现（只认这两条文案，参数替换规则照抄）。 */
function fakeTranslate(key: string, params?: Record<string, string | number>): string {
  const templates: Record<string, string> = {
    'workdirs.leaseWaiting': '等待 {name} 完成对工作目录的修改',
    'workdirs.leaseWaitingDoing': ' · {reason}',
  };
  const template = templates[key] ?? key;
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (_, name: string) =>
    name in params ? String(params[name]) : `{${name}}`,
  );
}

describe('租约排队文案（leaseWaitingText）', () => {
  test('长 reason 全文保留，不打省略号', () => {
    // 任务标题上限 80 字（TASK_TITLE_MAX_CHARS），加上「任务「…」」远超一行。
    const reason = `任务「${'联'.repeat(80)}」`;
    const text = leaseWaitingText({ name: '开发主力', reason }, fakeTranslate);
    expect(text).toContain(reason);
    expect(text).not.toContain('…');
  });

  test('外部智能体的说明同样全文保留', () => {
    const reason = '外部智能体在 workdir 内执行（整 run 持有写入租约）';
    const text = leaseWaitingText({ name: '开发主力', reason }, fakeTranslate);
    expect(text.endsWith(reason)).toBe(true);
  });

  test('没有 reason 时只有基文案', () => {
    const base = '等待 开发主力 完成对工作目录的修改';
    expect(leaseWaitingText({ name: '开发主力', reason: null }, fakeTranslate)).toBe(base);
    expect(leaseWaitingText({ name: '开发主力', reason: '' }, fakeTranslate)).toBe(base);
    expect(leaseWaitingText({ name: '开发主力', reason: '   ' }, fakeTranslate)).toBe(base);
  });

  test('只去首尾空白，正文不动（换行与中间的空白保留）', () => {
    const text = leaseWaitingText(
      { name: '开发主力', reason: '  任务「改完之后 再 自检」  ' },
      fakeTranslate,
    );
    expect(text).toContain('任务「改完之后 再 自检」');
    expect(text).not.toContain('  ·  ');
  });
});

describe('状态行文字容器类名（statusTextClass）', () => {
  test('有租约 reason 时换行，不带截断类', () => {
    expect(statusTextClass(true)).toContain('break-words');
    expect(statusTextClass(true)).not.toContain('truncate');
  });

  test('其余状态仍单行省略', () => {
    expect(statusTextClass(false)).toContain('truncate');
    expect(statusTextClass(false)).not.toContain('break-words');
  });
});

const COMPONENT = readFileSync(new URL('./LeaseWaitingText.svelte', import.meta.url), 'utf8');
const RUN_STATUS_LINE = readFileSync(
  new URL('../chats/RunStatusLine.svelte', import.meta.url),
  'utf8',
);
const TASK_STATUS_LINE = readFileSync(
  new URL('../tasks/TaskStatusLine.svelte', import.meta.url),
  'utf8',
);

describe('租约状态文字组件（LeaseWaitingText.svelte）', () => {
  test('不截断：没有 truncate，换行 + 悬停全文', () => {
    expect(COMPONENT).not.toContain('truncate');
    expect(COMPONENT).toContain('break-words');
    expect(COMPONENT).toContain('whitespace-normal');
    expect(COMPONENT).toContain('title={text}');
  });

  test('文案走 leaseWaitingText（组件不自己拼字符串）', () => {
    expect(COMPONENT).toContain("import { leaseWaitingText } from './lease-waiting'");
    expect(COMPONENT).toContain('leaseWaitingText({ name, reason }, t)');
    expect(COMPONENT).not.toContain('workdirs.leaseWaitingDoing');
  });
});

describe('两处状态行都接上组件（不再各写一份截断的内联文案）', () => {
  for (const [file, source] of [
    ['RunStatusLine.svelte', RUN_STATUS_LINE],
    ['TaskStatusLine.svelte', TASK_STATUS_LINE],
  ] as const) {
    test(`${file}：租约分支用 LeaseWaitingText + 换行容器`, () => {
      expect(source).toContain(
        '<LeaseWaitingText name={holderName} reason={lease.holderReason} />',
      );
      expect(source).toContain('class={statusTextClass(lease !== undefined)}');
      // 旧实现：内联拼 i18n 文案 + 内联的租约文字块。
      expect(source).not.toContain("t('workdirs.leaseWaiting'");
      expect(source).not.toContain("t('workdirs.leaseWaitingDoing'");
      expect(source).not.toContain('data-testid="lease-waiting-text"');
    });
  }

  test('两处都从 workdirs 引入同一份实现', () => {
    for (const source of [RUN_STATUS_LINE, TASK_STATUS_LINE]) {
      expect(source).toContain(
        "import LeaseWaitingText from '../workdirs/LeaseWaitingText.svelte'",
      );
      expect(source).toContain("import { statusTextClass } from '../workdirs/lease-waiting'");
    }
  });
});
