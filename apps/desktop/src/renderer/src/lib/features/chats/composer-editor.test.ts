import { describe, expect, it } from 'vitest';
import type { JSONContent } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { fileMentionToken, folderMentionToken, projectMentionToken } from '@kepcup/shared';
import { buildMentionTargets, type MentionTarget } from './composer-text';
import {
  collectMentionTokens,
  composerDocToMarkdown,
  composerMention,
  composerNodes,
  mergeMentionTokens,
} from './composer-editor';

/** 与 Composer 相同的提及注册表（成员阿甲 + 外部 Bot + 一个项目组）。 */
const targets: MentionTarget[] = buildMentionTargets({
  memberBots: [],
  allBots: [
    {
      id: 'bot_jia',
      name: '阿甲',
      avatar: null,
      bio: '',
      profile: {} as never,
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
    },
  ],
  projects: [{ id: 'conv_g1', title: '项目讨论组' }],
});

const manager = new MarkdownManager({ extensions: [...composerNodes, composerMention] });

describe('composer markdown round-trip', () => {
  it('普通段落原样往返', () => {
    const md = '第一行\n第二行';
    expect(manager.serialize(manager.parse(md))).toBe(md);
  });

  it('有序/无序列表往返（发送给 AI 的就是标准 markdown）', () => {
    const ordered = '1. 第一步\n2. 第二步';
    expect(manager.serialize(manager.parse(ordered))).toBe(ordered);
    const bullet = '- 待办甲\n- 待办乙';
    expect(manager.serialize(manager.parse(bullet))).toBe(bullet);
  });

  it('列表与后续段落往返', () => {
    const md = '- 项目一\n- 项目二\n\n总结一句';
    expect(manager.serialize(manager.parse(md))).toBe(md);
  });

  it('mention 节点序列化为 @名字 纯文本', () => {
    const json = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '请问 ' },
            { type: 'mention', attrs: { id: 'bot_jia', label: '阿甲' } },
            { type: 'text', text: ' 看看' },
          ],
        },
      ],
    };
    expect(manager.serialize(json)).toBe('请问 @阿甲 看看');
  });

  it('本地文件/文件夹 mention 序列化为 @绝对路径（不上传文件）', () => {
    const json = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '处理 ' },
            { type: 'mention', attrs: { id: fileMentionToken('/tmp/报告.md'), label: '报告.md' } },
            { type: 'text', text: ' 和 ' },
            { type: 'mention', attrs: { id: folderMentionToken('/tmp/素材'), label: '素材' } },
          ],
        },
      ],
    };
    expect(manager.serialize(json)).toBe('处理 @/tmp/报告.md 和 @/tmp/素材');
  });

  it('硬换行序列化为单个换行', () => {
    const json = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '甲' },
            { type: 'hardBreak' },
            { type: 'text', text: '乙' },
          ],
        },
      ],
    };
    expect(manager.serialize(json)).toBe('甲\n乙');
  });
});

describe('mention token collection', () => {
  it('按出现顺序收集文档里的 mention 节点并去重', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'mention', attrs: { id: projectMentionToken('conv_g1'), label: '项目讨论组' } },
            { type: 'text', text: ' 和 ' },
            { type: 'mention', attrs: { id: 'bot_jia', label: '阿甲' } },
            { type: 'mention', attrs: { id: 'bot_jia', label: '阿甲' } },
          ],
        },
      ],
    };
    expect(collectMentionTokens(doc)).toEqual([projectMentionToken('conv_g1'), 'bot_jia']);
  });

  it('merge = 文档节点 ∪ 正文手打名称的正则解析', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'mention', attrs: { id: 'bot_jia', label: '阿甲' } }],
        },
      ],
    };
    expect(mergeMentionTokens(doc, '后面补一句 @项目讨论组', targets)).toEqual([
      'bot_jia',
      projectMentionToken('conv_g1'),
    ]);
  });

  it('纯文本草稿（mention 节点已退化）靠正则兜底', () => {
    const doc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: '@阿甲 看看' }] }],
    };
    expect(mergeMentionTokens(doc, '@阿甲 看看', targets)).toEqual(['bot_jia']);
  });
});

describe('composerDocToMarkdown', () => {
  const paragraph = (...texts: string[]): JSONContent => ({
    type: 'paragraph',
    content: [{ type: 'text', text: texts.join('') }],
  });
  const doc = (...blocks: JSONContent[]): JSONContent => ({ type: 'doc', content: blocks });

  it('URL 片段逐字输出：下划线等合法字符不被转义或实体编码', () => {
    const url = 'https://mp.weixin.qq.com/s/XyUHuedQMISG1GG_kDLVVA';
    expect(composerDocToMarkdown(doc(paragraph(url)))).toBe(url);
    const urlEndingWithUnderscore = 'https://example.com/ends_with_';
    expect(composerDocToMarkdown(doc(paragraph(urlEndingWithUnderscore)))).toBe(
      urlEndingWithUnderscore,
    );
    const urlWithQuery = 'https://example.com/a_b-c.d~e%20f?x=1&y=2#z';
    expect(composerDocToMarkdown(doc(paragraph(urlWithQuery)))).toBe(urlWithQuery);
  });

  it('URL 片段之外的文本按旧链路转义（保持行内 markdown 按字面显示的既有语义）', () => {
    const symbols = 'a_b *x* [y] ~z~ `c` <b> a & b \\path';
    expect(composerDocToMarkdown(doc(paragraph(symbols)))).toBe(
      'a\\_b \\*x\\* \\[y\\] \\~z\\~ \\`c\\` &lt;b&gt; a &amp; b \\\\path',
    );
    expect(composerDocToMarkdown(doc(paragraph('看 https://example.com/a_b 和 *粗*')))).toBe(
      '看 https://example.com/a_b 和 \\*粗\\*',
    );
    expect(composerDocToMarkdown(doc(paragraph('见https://example.com/a_b')))).toBe(
      '见https://example.com/a_b',
    );
  });

  it('行内 markdown 语法在用户消息里按字面显示（输出与旧 MarkdownManager 一致）', () => {
    const samples = [
      '2*3*4',
      '**粗体**',
      '`x`',
      '~~x~~',
      '[文字](https://example.com)',
      '![图](https://example.com/x.png)',
    ];
    for (const sample of samples) {
      expect(composerDocToMarkdown(doc(paragraph(sample)))).toBe(
        manager.serialize(doc(paragraph(sample))),
      );
    }
  });

  it('段落、硬换行与空段落的分隔结构', () => {
    const hardBreakDoc = doc({
      type: 'paragraph',
      content: [
        { type: 'text', text: '第一行' },
        { type: 'hardBreak' },
        { type: 'text', text: '第二行' },
      ],
    });
    expect(composerDocToMarkdown(hardBreakDoc)).toBe('第一行\n第二行');
    expect(composerDocToMarkdown(doc(paragraph('第一段'), paragraph('第二段')))).toBe(
      '第一段\n\n第二段',
    );
    expect(composerDocToMarkdown(doc(paragraph('a'), { type: 'paragraph' }, paragraph('b')))).toBe(
      'a\n\n\n\nb',
    );
    expect(composerDocToMarkdown(doc())).toBe('');
    expect(composerDocToMarkdown(undefined)).toBe('');
  });

  it('无序 / 有序（起始编号） / 嵌套列表 / 多段落列表项', () => {
    const list = (...items: JSONContent[][]): JSONContent => ({
      type: 'bulletList',
      content: items.map((content) => ({ type: 'listItem', content })),
    });
    const ordered = (start: number, ...items: JSONContent[][]): JSONContent => ({
      type: 'orderedList',
      attrs: { start },
      content: items.map((content) => ({ type: 'listItem', content })),
    });
    expect(composerDocToMarkdown(doc(list([paragraph('甲')], [paragraph('乙')])))).toBe(
      '- 甲\n- 乙',
    );
    expect(
      composerDocToMarkdown(doc(ordered(1, [paragraph('第一步')], [paragraph('第二步')]))),
    ).toBe('1. 第一步\n2. 第二步');
    expect(composerDocToMarkdown(doc(ordered(7, [paragraph('x')])))).toBe('7. x');
    expect(composerDocToMarkdown(doc(list([paragraph('外层'), list([paragraph('内层')])])))).toBe(
      '- 外层\n  - 内层',
    );
    expect(
      composerDocToMarkdown(
        doc(list([paragraph('a'), ordered(5, [paragraph('b')], [paragraph('c')])])),
      ),
    ).toBe('- a\n  5. b\n  6. c');
    expect(
      composerDocToMarkdown(
        doc(list([paragraph('首'), ordered(1, [paragraph('子')]), paragraph('尾')])),
      ),
    ).toBe('- 首\n  1. 子\n\n  尾');
    expect(composerDocToMarkdown(doc(paragraph('前言'), list([paragraph('项')])))).toBe(
      '前言\n\n- 项',
    );
  });

  it('无特殊字符的结构型文档与 MarkdownManager 输出逐字节相同', () => {
    const structural = doc(
      paragraph('第一段'),
      {
        type: 'bulletList',
        content: [
          {
            type: 'listItem',
            content: [
              paragraph('外层'),
              {
                type: 'bulletList',
                content: [{ type: 'listItem', content: [paragraph('内层')] }],
              },
            ],
          },
        ],
      },
      {
        type: 'orderedList',
        attrs: { start: 2 },
        content: [{ type: 'listItem', content: [paragraph('第二项')] }],
      },
    );
    expect(composerDocToMarkdown(structural)).toBe(manager.serialize(structural));
  });

  it('mention 节点：Bot / 项目组输出 @label，本地路径输出 @绝对路径', () => {
    const mention = (id: string, label: string): JSONContent => ({
      type: 'mention',
      attrs: { id, label },
    });
    const withMentions = doc({
      type: 'paragraph',
      content: [
        { type: 'text', text: '请问 ' },
        mention('bot_jia', '阿甲'),
        { type: 'text', text: ' 和 ' },
        mention(fileMentionToken('/tmp/报告_a.md'), '报告_a.md'),
        { type: 'text', text: ' 看看' },
      ],
    });
    expect(composerDocToMarkdown(withMentions)).toBe('请问 @阿甲 和 @/tmp/报告_a.md 看看');
  });
});
