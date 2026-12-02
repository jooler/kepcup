import { describe, expect, it } from 'vitest';
import { NARRATION_MAX_CHARS } from '@kepcup/shared';
import { createInterimTexts, formatNarrationText } from '../../src/dispatch/interim-texts.js';

describe('createInterimTexts', () => {
  it('开场白先交出，toolUse 结束用全文覆盖', () => {
    const texts = createInterimTexts();
    expect(texts.preamble('  我先看一下文档。 ')).toBe('我先看一下文档。');
    expect(texts.messageEnd('我先看一下文档。\n顺便核对日期。', 'toolUse')).toBe(
      '我先看一下文档。\n顺便核对日期。',
    );
  });

  it('空开场白不更新；结束时有全文才覆盖', () => {
    const texts = createInterimTexts();
    expect(texts.preamble('  \n ')).toBeNull();
    expect(texts.messageEnd('工具之后才写的说明', 'toolUse')).toBe('工具之后才写的说明');
  });

  it('toolUse 全文为空时不覆盖，保留上一条', () => {
    const texts = createInterimTexts();
    expect(texts.preamble('我先查一下。')).toBe('我先查一下。');
    expect(texts.messageEnd('   ', 'toolUse')).toBeNull();
  });

  it('出错、中止、超长和最终回复都不刷新', () => {
    for (const stopReason of ['error', 'aborted', 'length', 'stop', undefined]) {
      const texts = createInterimTexts();
      expect(texts.preamble('我先看看。')).toBe('我先看看。');
      expect(texts.messageEnd('我先看看。后面还有', stopReason)).toBeNull();
    }
  });

  it('上一条没有正常结束时，下一条开场白仍然交出', () => {
    const texts = createInterimTexts();
    expect(texts.preamble('第一句。')).toBe('第一句。');
    expect(texts.messageEnd('第一句。', 'error')).toBeNull();
    expect(texts.preamble('第二句。')).toBe('第二句。');
  });
});

describe('formatNarrationText', () => {
  it('折叠空白、脱敏，再截到 120 字', () => {
    const redact = (text: string) => text.replaceAll('sk-secret', '[REDACTED]');
    expect(formatNarrationText('  请用   sk-secret   查一下  ', redact, NARRATION_MAX_CHARS)).toBe(
      '请用 [REDACTED] 查一下',
    );
    const long = `前缀 ${'字'.repeat(200)}`;
    const formatted = formatNarrationText(long, (text) => text, NARRATION_MAX_CHARS);
    expect(formatted).toHaveLength(NARRATION_MAX_CHARS + 1);
    expect(formatted.endsWith('…')).toBe(true);
    expect(formatted.startsWith('前缀 ')).toBe(true);
  });

  it('去掉 Markdown 记号，状态行不露出 ** / 反引号 / 链接语法', () => {
    const keep = (text: string) => text;
    expect(formatNarrationText('先看下 **README** 和 `config.ts`', keep, 120)).toBe(
      '先看下 README 和 config.ts',
    );
    expect(formatNarrationText('参考[官方文档](https://example.com/a)再核对', keep, 120)).toBe(
      '参考官方文档再核对',
    );
    expect(formatNarrationText('## 计划\n- 先查日志\n- 再看配置', keep, 120)).toBe(
      '计划 先查日志 再看配置',
    );
    expect(formatNarrationText('> 引用一句\n1. 第一步', keep, 120)).toBe('引用一句 第一步');
    expect(formatNarrationText('我先跑一下：\n```sh\nls -la\n```\n看结果', keep, 120)).toBe(
      '我先跑一下： 看结果',
    );
  });

  it('不误伤标识符和算式（snake_case、__init__、2*3）', () => {
    const keep = (text: string) => text;
    expect(formatNarrationText('读 read_file 和 __init__.py，算 2*3*4', keep, 120)).toBe(
      '读 read_file 和 __init__.py，算 2*3*4',
    );
  });

  it('脱敏发生在去记号之后：被 ** 包住的密钥照样被抹掉', () => {
    const redact = (text: string) => text.replaceAll('sk-secret', '[REDACTED]');
    expect(formatNarrationText('用 **sk-secret** 查', redact, 120)).toBe('用 [REDACTED] 查');
  });

  it('先按原文脱敏：含换行的秘钥在折叠空白后仍已被盖住', () => {
    // 模拟「只匹配带换行的 PEM 块」的脱敏器——若只在折叠后再脱敏会漏掉。
    const redact = (text: string) =>
      text.replace(/-----BEGIN[^\n]*\n[\s\S]*?-----END[^\n]*-----/g, '[REDACTED]');
    expect(
      formatNarrationText(
        '密钥是\n-----BEGIN KEY-----\nabc\ndef\n-----END KEY-----\n请核对',
        redact,
        120,
      ),
    ).toBe('密钥是 [REDACTED] 请核对');
  });

  it('空白或脱敏后为空时不更新', () => {
    expect(formatNarrationText(' \n\t ', (text) => text, 120)).toBe('');
    expect(formatNarrationText('secret', () => '', 120)).toBe('');
  });
});
