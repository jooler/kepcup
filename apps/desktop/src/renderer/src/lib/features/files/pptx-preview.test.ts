import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { decodeXmlEntities, extractPptxOutline, sanitizePptxTextRuns } from './pptx-preview';

async function makePptx(files: Record<string, string>): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({ type: 'uint8array' });
}

function slideXml(...paragraphs: string[]): string {
  return `<p:sld xmlns:a="a"><p:cSld><p:spTree>${paragraphs
    .map((text) => `<p:sp><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp>`)
    .join('')}</p:spTree></p:cSld></p:sld>`;
}

describe('decodeXmlEntities', () => {
  it('解码命名与数字实体，非法码点保持原样', () => {
    expect(decodeXmlEntities('A &amp; B &lt;x&gt; &quot;q&quot; &apos;s&apos;')).toBe(
      'A & B <x> "q" \'s\'',
    );
    expect(decodeXmlEntities('&#x4E2D;&#25991;')).toBe('中文');
    expect(decodeXmlEntities('&#0; &#x110000;')).toBe('&#0; &#x110000;');
  });
});

describe('extractPptxOutline', () => {
  it('按 slide 序号排序，提取每页段落并忽略空段落', async () => {
    const bytes = await makePptx({
      'ppt/slides/slide10.xml': slideXml('Ten'),
      'ppt/slides/slide2.xml': slideXml('Two &amp; more', '   '),
      'ppt/slides/slide1.xml': slideXml('Hello', '&#x4E2D;&#25991;'),
      'ppt/notesSlides/notesSlide1.xml': slideXml('note'),
      'docProps/core.xml': '<cp:coreProperties/>',
    });
    const outline = await extractPptxOutline(bytes);
    expect(outline).toEqual([
      { index: 1, lines: ['Hello', '中文'] },
      { index: 2, lines: ['Two & more'] },
      { index: 10, lines: ['Ten'] },
    ]);
  });

  it('同一段落多个 run 拼接成一行，空段落丢弃', async () => {
    const xml = `<p:sld><p:cSld><p:spTree><p:sp><p:txBody>
      <a:p><a:r><a:t>B</a:t></a:r><a:r><a:t>ullet</a:t></a:r></a:p>
      <a:p><a:r><a:t>  </a:t></a:r></a:p>
      <a:p><a:r><a:t>Second</a:t></a:r></a:p>
    </p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
    const bytes = await makePptx({ 'ppt/slides/slide1.xml': xml });
    expect((await extractPptxOutline(bytes))[0]?.lines).toEqual(['Bullet', 'Second']);
  });

  it('没有幻灯片时返回空大纲', async () => {
    const bytes = await makePptx({ 'docProps/core.xml': '<x/>' });
    expect(await extractPptxOutline(bytes)).toEqual([]);
  });

  it('损坏的 zip 会抛出，由调用方降级', async () => {
    await expect(extractPptxOutline(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow();
  });
});

describe('sanitizePptxTextRuns（防 pptx-preview innerHTML 注入）', () => {
  it('把 <a:t> 里的标签字符双重转义，最终 innerHTML 只显示为文本', async () => {
    const bytes = await makePptx({
      'ppt/slides/slide1.xml': `<p:sld><a:p><a:r><a:t>&lt;img src=x onerror=alert(1)&gt; &amp; A</a:t></a:r></a:p></p:sld>`,
    });
    const safe = await sanitizePptxTextRuns(bytes);
    const zip = await JSZip.loadAsync(safe);
    const xml = await zip.file('ppt/slides/slide1.xml')!.async('string');
    // XML 解析后得到 `&lt;img ...&gt; &amp; A`，innerHTML 再解析一层 → 纯文本
    expect(xml).not.toContain('<img');
    expect(xml).toContain('&amp;lt;img');
    expect(xml).toContain('&amp;amp;');
    // XML 解一层后是 HTML 转义形式（再经 innerHTML 解一层才显示为原文）
    const outline = await extractPptxOutline(safe);
    expect(outline[0]?.lines).toEqual(['&lt;img src=x onerror=alert(1)&gt; &amp; A']);
  });

  it('普通文本无需修改时原样返回同一份字节', async () => {
    const bytes = await makePptx({
      'ppt/slides/slide1.xml': slideXml('Hello world'),
    });
    const safe = await sanitizePptxTextRuns(bytes);
    expect(safe).toBe(bytes);
  });
});
