import { describe, expect, it } from 'vitest';
import { buildMentionRegex, resolveTextMentions, stripMentionNoise } from '@kepcup/shared';

/**
 * 正文 `@成员名` 的解析（`@kepcup/shared` 的 domain/mentions.ts）。任务的写域
 * 只到 `packages/shared/src/**`，所以纯函数用例落在 core 的单测项目里（vitest
 * 把 `@kepcup/shared` 别名到 src，测的就是同一份源码）。
 */
const A = { id: 'bot_a', name: '阿甲' };
const B = { id: 'bot_b', name: '阿乙' };

function ids(text: string, candidates = [A, B], selfBotId: string | null = null): string[] {
  return resolveTextMentions({ text, candidates, selfBotId }).map((m) => m.id);
}

describe('buildMentionRegex', () => {
  it('returns null when no usable name is given', () => {
    expect(buildMentionRegex([])).toBeNull();
    expect(buildMentionRegex(['', '  ', 'a\nb'])).toBeNull();
  });

  it('prefers the longer name', () => {
    const regex = buildMentionRegex(['KepCup', 'KepCup开发主力']);
    const match = regex!.exec('请 @KepCup开发主力 看一下');
    expect(match?.[1]).toBe('KepCup开发主力');
  });
});

describe('stripMentionNoise', () => {
  it('drops fenced code blocks and quote lines', () => {
    const text = ['正常 @阿甲', '```', '@阿乙 在代码里', '```', '> @阿乙 引用', '结束'].join('\n');
    const stripped = stripMentionNoise(text);
    expect(stripped).not.toContain('@阿乙');
    expect(stripped).toContain('正常 @阿甲');
    expect(stripped).toContain('结束');
  });
});

describe('resolveTextMentions', () => {
  it('resolves a plain @name in the body', () => {
    expect(ids('@阿乙 请接力')).toEqual([B.id]);
  });

  it('long name wins over its prefix', () => {
    const long = { id: 'bot_long', name: 'KepCup开发主力' };
    const short = { id: 'bot_short', name: 'KepCup' };
    expect(
      resolveTextMentions({ text: '@KepCup开发主力 你来', candidates: [short, long] }).map(
        (m) => m.id,
      ),
    ).toEqual([long.id]);
    expect(
      resolveTextMentions({ text: '@KepCup 你来', candidates: [short, long] }).map((m) => m.id),
    ).toEqual([short.id]);
  });

  it('needs boundaries on both sides', () => {
    // 邮箱 / 更长名字不算提及；前置标点与句末都算。
    expect(ids('a@阿乙.com')).toEqual([]);
    expect(ids('@阿乙x')).toEqual([]);
    expect(ids('你好，@阿乙。')).toEqual([B.id]);
    expect(ids('（@阿甲）')).toEqual([A.id]);
  });

  it('handles names with spaces and Chinese names', () => {
    const zhang = { id: 'bot_zhang', name: '张三 开发' };
    expect(
      resolveTextMentions({ text: '请 @张三 开发 看一下', candidates: [zhang] }).map((m) => m.id),
    ).toEqual([zhang.id]);
    expect(ids('@阿甲 和 @阿乙 一起看')).toEqual([A.id, B.id]);
  });

  it('never resolves self', () => {
    expect(ids('@阿甲 我自己', [A, B], A.id)).toEqual([]);
    expect(ids('@阿甲 @阿乙', [A, B], A.id)).toEqual([B.id]);
  });

  it('ignores names outside the candidate set (non-members / external bots)', () => {
    expect(ids('@外部Bot @阿丙 你们看')).toEqual([]);
  });

  it('dedupes repeated mentions', () => {
    expect(ids('@阿乙 先看，@阿乙 再看')).toEqual([B.id]);
  });

  it('skips code blocks and quote lines', () => {
    const text = ['@阿甲 你看这段：', '```', 'send_message("@阿乙")', '```', '> @阿乙 说过', ''].join(
      '\n',
    );
    expect(ids(text)).toEqual([A.id]);
  });

  it('keeps an empty candidate list as no mentions', () => {
    expect(resolveTextMentions({ text: '@阿乙', candidates: [] })).toEqual([]);
  });
});
