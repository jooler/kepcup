import { describe, expect, it } from 'vitest';
import { detectSilenceControlTag } from '../../src/agent/silence-control-tag.js';

/**
 * 2026-12-10：模型把「保持静默」写成整段正文控制标记（而不是调用
 * skip_reply 工具），结算时被原样落成可见消息。宿主只把「整段只是一个
 * 标记」按 skip_reply 处理；正文里的合法引用与「正文 + 标记」混写一律
 * 原样保留（误删正文比多一条标签更糟）。
 */

describe('detectSilenceControlTag', () => {
  it('整段就是带正文的 skip_reply 标记 → 静默', () => {
    const tag = detectSilenceControlTag(
      '<skip_reply>资讯订阅（Latent Space），已标已读，无需上报。</skip_reply>',
    );
    expect(tag).toMatchObject({ tag: 'skip_reply' });
    expect(tag!.chars).toBeGreaterThan(0);
  });

  it('前后空白 / 换行 → 静默', () => {
    expect(detectSilenceControlTag('  \n<skip_reply>无需上报</skip_reply>\n\t ')).not.toBeNull();
  });

  it('跨行正文 → 静默', () => {
    expect(detectSilenceControlTag('<skip_reply>\n第一行\n第二行\n</skip_reply>')).not.toBeNull();
  });

  it('大小写不敏感 → 静默', () => {
    expect(detectSilenceControlTag('<SKIP_REPLY>无需上报</SKIP_REPLY>')).not.toBeNull();
    expect(detectSilenceControlTag('<Skip_Reply>无需上报</Skip_Reply>')).not.toBeNull();
  });

  it('连字符写法 → 静默', () => {
    expect(detectSilenceControlTag('<skip-reply>无需上报</skip-reply>')).not.toBeNull();
  });

  it('自闭合变体 → 静默', () => {
    expect(detectSilenceControlTag('<skip_reply/>')).not.toBeNull();
    expect(detectSilenceControlTag('<skip_reply />')).not.toBeNull();
  });

  it('带属性的标记 → 静默', () => {
    expect(detectSilenceControlTag('<skip_reply reason="无需上报">x</skip_reply>')).not.toBeNull();
  });

  it('开标签不带闭标签（输出被截断）→ 静默', () => {
    expect(detectSilenceControlTag('<skip_reply>')).not.toBeNull();
    expect(detectSilenceControlTag('  <skip_reply>  ')).not.toBeNull();
  });

  it('连续两个标记 → 静默', () => {
    expect(
      detectSilenceControlTag('<skip_reply>a</skip_reply><skip_reply>b</skip_reply>'),
    ).not.toBeNull();
  });

  it('连续标记末尾被截断只剩开标签 → 静默', () => {
    expect(detectSilenceControlTag('<skip_reply>a</skip_reply><skip_reply>')).not.toBeNull();
    expect(
      detectSilenceControlTag('<skip_reply>a</skip_reply> <skip_reply reason="x">'),
    ).not.toBeNull();
  });

  it('普通正文不误伤', () => {
    expect(detectSilenceControlTag('已处理完，没有需要汇报的内容。')).toBeNull();
    expect(detectSilenceControlTag('')).toBeNull();
    expect(detectSilenceControlTag('   ')).toBeNull();
  });

  it('正文中间合法引用（讨论 / 示例）原样保留', () => {
    expect(
      detectSilenceControlTag(
        '要说静默，调用 skip_reply 工具，而不是写 <skip_reply>…</skip_reply> 这种标签。',
      ),
    ).toBeNull();
    expect(detectSilenceControlTag('```\n<skip_reply>x</skip_reply>\n```')).toBeNull();
  });

  it('「正文 + 标记」混写不剥离、不当静默', () => {
    expect(
      detectSilenceControlTag('处理完了。<skip_reply>资讯订阅，已标已读，无需上报。</skip_reply>'),
    ).toBeNull();
    expect(detectSilenceControlTag('<skip_reply>无需上报</skip_reply>处理完了。')).toBeNull();
  });

  it('标记不完整（只有闭标签 / 名字不同）→ 不静默', () => {
    expect(detectSilenceControlTag('</skip_reply>')).toBeNull();
    expect(detectSilenceControlTag('<skip>无需上报</skip>')).toBeNull();
  });
});
