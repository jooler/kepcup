import { describe, expect, test } from 'vitest';
import { getSchema } from '@tiptap/core';
import { Fragment, Slice } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { composerMention, composerNodes } from './composer-editor';
import {
  PASTE_ATTACHMENT_NODE_THRESHOLD,
  PASTED_MARKDOWN_MIME,
  buildPastedMarkdownFileName,
  countOrderedListPastedNodes,
  countPlainTextPastedNodes,
  countSliceNodes,
  createPastedMarkdownFile,
  effectivePastedNodeCount,
  exceedsPasteAttachmentThreshold,
  normalizePastedPlainText,
  pastePlainTextAsSingleNode,
  pickPastedTextForMarkdown,
  slicePlainText,
  type PlainTextPasteTarget,
} from './composer-paste';

const schema = getSchema([...composerNodes, composerMention]);

function emptyState(): EditorState {
  return EditorState.create({
    doc: schema.nodeFromJSON({ type: 'doc', content: [{ type: 'paragraph' }] }),
  });
}

function sliceFromParagraphs(lines: string[]): Slice {
  return new Slice(
    Fragment.from(
      lines.map((line) =>
        schema.node('paragraph', null, line.length > 0 ? [schema.text(line)] : []),
      ),
    ),
    0,
    0,
  );
}

describe('exceedsPasteAttachmentThreshold', () => {
  test('严格超过 20 个节点才触发', () => {
    expect(PASTE_ATTACHMENT_NODE_THRESHOLD).toBe(20);
    expect(exceedsPasteAttachmentThreshold(20)).toBe(false);
    expect(exceedsPasteAttachmentThreshold(21)).toBe(true);
    expect(exceedsPasteAttachmentThreshold(0)).toBe(false);
  });
});

describe('countSliceNodes（ProseMirror 切片节点口径）', () => {
  test('段落 + 文本节点都计入；20 节点不触发、22 节点触发', () => {
    // 10 段各 1 个 paragraph + 1 个 text = 20 节点。
    const ten = sliceFromParagraphs(Array.from({ length: 10 }, (_, i) => `line ${i}`));
    expect(countSliceNodes(ten)).toBe(20);
    expect(exceedsPasteAttachmentThreshold(countSliceNodes(ten))).toBe(false);
    const eleven = sliceFromParagraphs(Array.from({ length: 11 }, (_, i) => `line ${i}`));
    expect(countSliceNodes(eleven)).toBe(22);
    expect(exceedsPasteAttachmentThreshold(countSliceNodes(eleven))).toBe(true);
  });

  test('空段落计 1 个节点；硬换行与提及也算节点', () => {
    expect(countSliceNodes(sliceFromParagraphs(['']))).toBe(1);
    const rich = new Slice(
      Fragment.from(
        schema.node('paragraph', null, [
          schema.text('a'),
          schema.node('hardBreak'),
          schema.node('mention', { id: 'bot_1', label: 'Helper' }),
        ]),
      ),
      0,
      0,
    );
    // paragraph + text + hardBreak + mention = 4
    expect(countSliceNodes(rich)).toBe(4);
  });
});

describe('countPlainTextPastedNodes（与 ProseMirror asText 拆段同口径）', () => {
  test('普通短文本不触发', () => {
    expect(countPlainTextPastedNodes('hello')).toBe(2);
    expect(countPlainTextPastedNodes('a\nb\nc')).toBe(6);
    expect(exceedsPasteAttachmentThreshold(countPlainTextPastedNodes('a\nb\nc'))).toBe(false);
    expect(countPlainTextPastedNodes('')).toBe(0);
  });

  test('连续换行被合并为一次分段，末尾换行生成空段落', () => {
    expect(countPlainTextPastedNodes('a\n\nb')).toBe(4);
    expect(countPlainTextPastedNodes('a\n')).toBe(3);
    expect(countPlainTextPastedNodes('\n\n')).toBe(2);
  });

  test('10 行不触发、11 行触发；CRLF / CR 同口径', () => {
    const tenLines = Array.from({ length: 10 }, (_, i) => `line ${i}`).join('\n');
    expect(countPlainTextPastedNodes(tenLines)).toBe(20);
    expect(exceedsPasteAttachmentThreshold(countPlainTextPastedNodes(tenLines))).toBe(false);
    const elevenLines = Array.from({ length: 11 }, (_, i) => `line ${i}`).join('\n');
    expect(countPlainTextPastedNodes(elevenLines)).toBe(22);
    expect(exceedsPasteAttachmentThreshold(countPlainTextPastedNodes(elevenLines))).toBe(true);
    expect(countPlainTextPastedNodes(elevenLines.replace(/\n/g, '\r\n'))).toBe(22);
    expect(countPlainTextPastedNodes(elevenLines.replace(/\n/g, '\r'))).toBe(22);
  });

  test('代码块上下文整段是单个文本节点', () => {
    expect(countPlainTextPastedNodes('a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk', { code: true })).toBe(1);
    expect(countPlainTextPastedNodes('', { code: true })).toBe(0);
  });
});

describe('countOrderedListPastedNodes / effectivePastedNodeCount', () => {
  const orderedLines = (count: number): string =>
    Array.from({ length: count }, (_, i) => `${i + 1}. item ${i + 1}`).join('\n');

  test('TipTap OrderedList 会把连续编号行转成有序列表，按列表节点数计', () => {
    // 7 项：orderedList(1) + 7×listItem + 7×paragraph + 7×text = 22 > 20；
    // 逐段纯文本口径只有 14 个节点。
    expect(countPlainTextPastedNodes(orderedLines(7))).toBe(14);
    expect(countOrderedListPastedNodes(orderedLines(7))).toBe(22);
    expect(countOrderedListPastedNodes(orderedLines(6))).toBe(19);
    expect(countOrderedListPastedNodes('普通文本\n第二行')).toBeNull();
    expect(countOrderedListPastedNodes('')).toBeNull();
    // 非连续编号不命中插件，返回 null。
    expect(countOrderedListPastedNodes('1. a\n3. b')).toBeNull();
  });

  test('effectivePastedNodeCount：无有效 HTML 时才考虑有序列表插件', () => {
    expect(effectivePastedNodeCount({ text: orderedLines(7), html: '', fallbackCount: 14 })).toBe(
      22,
    );
    // 空白 HTML 在插件眼里等同无 HTML（html.trim() 为空）。
    expect(effectivePastedNodeCount({ text: orderedLines(7), html: '  ', fallbackCount: 14 })).toBe(
      22,
    );
    expect(
      effectivePastedNodeCount({
        text: orderedLines(7),
        html: '<ol><li>a</li></ol>',
        fallbackCount: 14,
      }),
    ).toBe(14);
    expect(effectivePastedNodeCount({ text: '普通文本', html: '', fallbackCount: 2 })).toBe(2);
  });
});

describe('pickPastedTextForMarkdown / slicePlainText', () => {
  test('优先剪贴板 text/plain；空白时回退切片纯文本', () => {
    const slice = sliceFromParagraphs(['第一段', '第二段']);
    expect(pickPastedTextForMarkdown({ text: '原始\r\n文本', slice })).toBe('原始\r\n文本');
    expect(pickPastedTextForMarkdown({ text: '   \n', slice })).toBe('第一段\n第二段');
    expect(pickPastedTextForMarkdown({ text: '', slice: sliceFromParagraphs(['']) })).toBeNull();
  });

  test('切片纯文本保留段落换行、硬换行与提及标签', () => {
    const slice = new Slice(
      Fragment.from([
        schema.node('paragraph', null, [
          schema.text('a'),
          schema.node('hardBreak'),
          schema.node('mention', { id: 'bot_1', label: 'Helper' }),
        ]),
        schema.node('paragraph', null, [schema.text('b')]),
      ]),
      0,
      0,
    );
    expect(slicePlainText(slice)).toBe('a\n@Helper\nb');
  });
});

describe('normalizePastedPlainText', () => {
  test('CRLF / CR 统一为 LF，LF 原样保留', () => {
    expect(normalizePastedPlainText('a\r\nb\rc\nd')).toBe('a\nb\nc\nd');
    expect(normalizePastedPlainText('plain')).toBe('plain');
  });
});

describe('buildPastedMarkdownFileName', () => {
  const now = new Date(2026, 11, 24, 13, 56, 7);

  test('首行摘要 + 时间戳，去掉 markdown 前缀并处理非法字符 / 空白', () => {
    expect(buildPastedMarkdownFileName('# 周会纪要\n正文', now)).toBe(
      '周会纪要-20261224-135607.md',
    );
    expect(buildPastedMarkdownFileName('- hello   world\nbody', now)).toBe(
      'hello-world-20261224-135607.md',
    );
    expect(buildPastedMarkdownFileName('a/b:c*d?e"f<g>h|i\nsecond', now)).toBe(
      'a_b_c_d_e_f_g_h_i-20261224-135607.md',
    );
  });

  test('跳过前导空行，摘要截断到 24 个字符，无可用摘要回退 pasted', () => {
    expect(buildPastedMarkdownFileName('\n\n  title  \nbody', now)).toBe(
      'title-20261224-135607.md',
    );
    const long = 'x'.repeat(40);
    expect(buildPastedMarkdownFileName(long, now)).toBe(`${'x'.repeat(24)}-20261224-135607.md`);
    expect(buildPastedMarkdownFileName('///\nbody', now)).toBe('pasted-20261224-135607.md');
    expect(buildPastedMarkdownFileName('\n\n', now)).toBe('pasted-20261224-135607.md');
  });
});

describe('createPastedMarkdownFile', () => {
  const now = new Date(2026, 11, 24, 13, 56, 7);

  test('规范换行为 LF，类型 text/markdown，文件名合理', async () => {
    const file = createPastedMarkdownFile('第一行\r\n第二行\rc', now);
    expect(file).not.toBeNull();
    expect(file!.name).toBe('第一行-20261224-135607.md');
    expect(file!.type).toBe(PASTED_MARKDOWN_MIME);
    expect(await file!.text()).toBe('第一行\n第二行\nc');
    expect(file!.size).toBe(new TextEncoder().encode('第一行\n第二行\nc').length);
  });

  test('空白内容不生成附件', () => {
    expect(createPastedMarkdownFile('', now)).toBeNull();
    expect(createPastedMarkdownFile(' \n\t\r\n ', now)).toBeNull();
  });
});

describe('pastePlainTextAsSingleNode（无法附件化时的回退路径）', () => {
  function pasteWithMeta(
    state: EditorState,
    text: string,
  ): { state: EditorState; pasteMeta: unknown } {
    let current = state;
    let pasteMeta: unknown;
    const target: PlainTextPasteTarget = {
      get state() {
        return current;
      },
      dispatch(tr) {
        pasteMeta = tr.getMeta('paste');
        current = current.apply(tr);
      },
    };
    pastePlainTextAsSingleNode(target, text);
    return { state: current, pasteMeta };
  }

  test('多行文本只产生一个文本节点，不被拆成几百个段落；带 paste meta', () => {
    const text = Array.from({ length: 600 }, (_, i) => `line-${i}-${'x'.repeat(30)}`).join('\n');
    const { state, pasteMeta } = pasteWithMeta(emptyState(), text);
    expect(pasteMeta).toBe(true);
    expect(state.doc.childCount).toBe(1);
    const paragraph = state.doc.firstChild!;
    expect(paragraph.type.name).toBe('paragraph');
    expect(paragraph.childCount).toBe(1);
    expect(paragraph.firstChild!.isText).toBe(true);
    expect(paragraph.firstChild!.text).toBe(text);
    expect(state.selection.from).toBe(1 + text.length);
    expect(state.selection.to).toBe(1 + text.length);
  });

  test('CRLF 粘贴统一为 LF 写入', () => {
    const { state } = pasteWithMeta(emptyState(), 'a\r\nb\r\nc');
    expect(state.doc.textContent).toBe('a\nb\nc');
  });

  test('替换当前选区内容，保留选区外文本', () => {
    const doc = schema.nodeFromJSON({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello world' }] }],
    });
    // 选中 "hello"（doc positions 1..6），再粘贴两行文本。
    const { state } = pasteWithMeta(
      EditorState.create({ doc, selection: TextSelection.create(doc, 1, 6) }),
      'A\nB',
    );
    expect(state.doc.textContent).toBe('A\nB world');
    expect(state.selection.from).toBe(4);
    expect(state.selection.to).toBe(4);
  });
});
