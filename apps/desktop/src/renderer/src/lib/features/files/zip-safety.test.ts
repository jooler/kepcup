import JSZip from 'jszip';
import * as XLSX from 'xlsx';
import { describe, expect, it } from 'vitest';
import {
  checkRenderedCssSize,
  checkRenderedHtmlSize,
  checkZipSafety,
  OfficeLimitError,
  OFFICE_ZIP_LIMITS,
  type ZipSafetyLimits,
} from './zip-safety';

async function makeZip(files: Record<string, string>, compress = false): Promise<Uint8Array> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  return zip.generateAsync({
    type: 'uint8array',
    compression: compress ? 'DEFLATE' : 'STORE',
  });
}

const smallLimits: ZipSafetyLimits = {
  maxEntries: 10,
  maxEntryBytes: 10_000,
  maxTotalBytes: 10_000,
  maxCompressionRatio: 50,
  ratioMinBytes: 1_000,
};

describe('checkZipSafety（解压炸弹护栏）', () => {
  it('普通小 zip 放行', async () => {
    const bytes = await makeZip({ 'word/document.xml': '<w:document/>' });
    expect(checkZipSafety(bytes, smallLimits)).toEqual({ ok: true });
  });

  it('非 ZIP 数据（如 xls 的 OLE 容器）交给解析器处理', () => {
    const ole = new Uint8Array(128);
    ole.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    expect(checkZipSafety(ole, smallLimits)).toEqual({ ok: true });
    expect(checkZipSafety(new Uint8Array(0), smallLimits)).toEqual({ ok: true });
  });

  it('条目数超限拒绝', async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 6; i += 1) files[`f${i}.xml`] = 'x';
    const bytes = await makeZip(files);
    expect(checkZipSafety(bytes, { ...smallLimits, maxEntries: 5 })).toEqual({
      ok: false,
      reason: 'too_many_entries',
    });
  });

  it('单条解压大小超限拒绝', async () => {
    const bytes = await makeZip({ 'a.xml': 'x'.repeat(2_000) });
    expect(checkZipSafety(bytes, { ...smallLimits, maxEntryBytes: 1_000 })).toEqual({
      ok: false,
      reason: 'entry_too_large',
    });
  });

  it('总解压大小超限拒绝', async () => {
    const bytes = await makeZip({ 'a.xml': 'x'.repeat(600), 'b.xml': 'y'.repeat(600) });
    expect(
      checkZipSafety(bytes, { ...smallLimits, maxEntryBytes: 1_000, maxTotalBytes: 1_000 }),
    ).toEqual({ ok: false, reason: 'total_too_large' });
  });

  it('高压缩比（zip 炸弹）拒绝', async () => {
    const bytes = await makeZip({ 'bomb.xml': 'A'.repeat(200_000) }, true);
    const result = checkZipSafety(bytes, {
      ...OFFICE_ZIP_LIMITS,
      ratioMinBytes: 10_000,
      maxCompressionRatio: 50,
    });
    expect(result).toEqual({ ok: false, reason: 'compression_ratio' });
  });

  it('截断 / 损坏的 zip 不报超限（由解析器走失败回退）', async () => {
    const bytes = await makeZip({ 'a.xml': 'x'.repeat(100) });
    const truncated = bytes.slice(0, 20);
    expect(checkZipSafety(truncated, smallLimits)).toEqual({ ok: true });
  });

  function locateEocd(bytes: Uint8Array): { offset: number; view: DataView } {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let i = bytes.byteLength - 22; i >= 0; i -= 1) {
      if (view.getUint32(i, true) === 0x06054b50) return { offset: i, view };
    }
    throw new Error('EOCD not found');
  }

  it('ZIP64 标记的 EOCD 按超限拒绝，不能绕过护栏', async () => {
    const bytes = await makeZip({ 'a.xml': 'x'.repeat(100) });
    const entries = new Uint8Array(bytes);
    const { offset, view } = locateEocd(entries);
    view.setUint16(offset + 10, 0xffff, true);
    expect(checkZipSafety(entries, smallLimits)).toEqual({
      ok: false,
      reason: 'too_many_entries',
    });

    const dir = new Uint8Array(bytes);
    const located = locateEocd(dir);
    located.view.setUint32(located.offset + 12, 0xffffffff, true);
    expect(checkZipSafety(dir, smallLimits)).toEqual({ ok: false, reason: 'total_too_large' });
  });

  it('单条 ZIP64 大小标记（0xFFFFFFFF）按超限拒绝', async () => {
    const bytes = await makeZip({ 'a.xml': 'x'.repeat(100) });
    const patched = new Uint8Array(bytes);
    const { offset, view } = locateEocd(patched);
    const cdOffset = view.getUint32(offset + 16, true);
    view.setUint32(cdOffset + 24, 0xffffffff, true);
    expect(checkZipSafety(patched, smallLimits)).toEqual({
      ok: false,
      reason: 'entry_too_large',
    });
  });

  it('伪造 EOCD 的 totalEntries / cdSize / cdOffset / commentLen 返回 malformed_zip', async () => {
    const bytes = await makeZip({ 'a.xml': 'x', 'b.xml': 'y' });

    const badCount = new Uint8Array(bytes);
    const countLoc = locateEocd(badCount);
    countLoc.view.setUint16(countLoc.offset + 10, 1, true);
    expect(checkZipSafety(badCount, smallLimits)).toEqual({
      ok: false,
      reason: 'malformed_zip',
    });

    // 少报中央目录大小：签名链会多走出条目，与 EOCD 自报不一致。
    const badCdSize = new Uint8Array(bytes);
    const sizeLoc = locateEocd(badCdSize);
    sizeLoc.view.setUint32(
      sizeLoc.offset + 12,
      sizeLoc.view.getUint32(sizeLoc.offset + 12, true) - 4,
      true,
    );
    expect(checkZipSafety(badCdSize, smallLimits)).toEqual({
      ok: false,
      reason: 'malformed_zip',
    });

    const badCdOffset = new Uint8Array(bytes);
    const offsetLoc = locateEocd(badCdOffset);
    offsetLoc.view.setUint32(offsetLoc.offset + 16, 0, true);
    expect(checkZipSafety(badCdOffset, smallLimits)).toEqual({
      ok: false,
      reason: 'malformed_zip',
    });

    const badComment = new Uint8Array(bytes);
    const commentLoc = locateEocd(badComment);
    commentLoc.view.setUint16(commentLoc.offset + 20, 8, true);
    expect(checkZipSafety(badComment, smallLimits)).toEqual({
      ok: false,
      reason: 'malformed_zip',
    });
  });

  it('分卷字段 / 分卷条目数不一致返回 malformed_zip', async () => {
    const bytes = await makeZip({ 'a.xml': 'x' });
    const disk = new Uint8Array(bytes);
    const diskLoc = locateEocd(disk);
    diskLoc.view.setUint16(diskLoc.offset + 4, 1, true);
    expect(checkZipSafety(disk, smallLimits)).toEqual({ ok: false, reason: 'malformed_zip' });

    const entryMismatch = new Uint8Array(bytes);
    const loc = locateEocd(entryMismatch);
    loc.view.setUint16(loc.offset + 8, 2, true);
    expect(checkZipSafety(entryMismatch, smallLimits)).toEqual({
      ok: false,
      reason: 'malformed_zip',
    });
  });

  function patchCentralEntryName(
    bytes: Uint8Array,
    originalName: string,
    newName: string,
  ): Uint8Array {
    const patched = new Uint8Array(bytes);
    const { offset, view } = locateEocd(patched);
    let pos = view.getUint32(offset + 16, true);
    const decoder = new TextDecoder();
    while (pos + 46 <= offset && view.getUint32(pos, true) === 0x02014b50) {
      const nameLen = view.getUint16(pos + 28, true);
      const extraLen = view.getUint16(pos + 30, true);
      const commentLen = view.getUint16(pos + 32, true);
      const name = decoder.decode(patched.subarray(pos + 46, pos + 46 + nameLen));
      if (name === originalName) {
        expect(newName.length).toBe(nameLen);
        for (let i = 0; i < nameLen; i += 1) patched[pos + 46 + i] = newName.charCodeAt(i);
        return patched;
      }
      pos += 46 + nameLen + extraLen + commentLen;
    }
    throw new Error(`central entry not found: ${originalName}`);
  }

  it('条目名带 ../ 或绝对路径返回 unsafe_path', async () => {
    const relative = await makeZip({ 'aa/bb.xml': 'x' });
    expect(
      checkZipSafety(patchCentralEntryName(relative, 'aa/bb.xml', '../cd.xml'), smallLimits),
    ).toEqual({
      ok: false,
      reason: 'unsafe_path',
    });

    const absolute = await makeZip({ 'aa/bb.xml': 'x' });
    expect(
      checkZipSafety(patchCentralEntryName(absolute, 'aa/bb.xml', '/etc/pass'), smallLimits),
    ).toEqual({
      ok: false,
      reason: 'unsafe_path',
    });
  });

  it('正常 Office 文件（JSZip 与 SheetJS 产出）不被误杀', async () => {
    const jsZipFile = await makeZip(
      {
        '[Content_Types].xml': '<Types/>',
        'word/document.xml': '<w:document/>',
        'word/media/image1.png': 'x'.repeat(512),
      },
      true,
    );
    expect(checkZipSafety(jsZipFile)).toEqual({ ok: true });

    const sheet = XLSX.utils.aoa_to_sheet([
      ['A', 'B'],
      [1, 2],
    ]);
    sheet['!merges'] = [{ s: { r: 0, c: 0 }, e: { r: 0, c: 1 } }];
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, sheet, 'Data');
    const xlsxBytes = new Uint8Array(
      XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer,
    );
    expect(checkZipSafety(xlsxBytes)).toEqual({ ok: true });
  });
});

describe('checkRenderedHtmlSize（渲染产出护栏）', () => {
  it('正常 HTML 放行', () => {
    expect(() =>
      checkRenderedHtmlSize('<p>hello</p>', { maxChars: 100, maxElements: 10 }),
    ).not.toThrow();
  });

  it('字符数超限抛出 OfficeLimitError', () => {
    expect(() => checkRenderedHtmlSize('<p>hello</p>', { maxChars: 4, maxElements: 10 })).toThrow(
      OfficeLimitError,
    );
  });

  it('元素数超限抛出 OfficeLimitError', () => {
    expect(() =>
      checkRenderedHtmlSize('<p>1</p><p>2</p><p>3</p>', { maxChars: 1_000, maxElements: 2 }),
    ).toThrow(OfficeLimitError);
  });

  it('忽略注释 / 闭合标签，只数开始标签', () => {
    expect(() =>
      checkRenderedHtmlSize('<!-- <div> --><p>ok</p>', { maxChars: 1_000, maxElements: 1 }),
    ).not.toThrow();
  });
});

describe('checkRenderedCssSize（CSS 产出护栏）', () => {
  it('正常 CSS 放行，超限抛 OfficeLimitError', () => {
    expect(() => checkRenderedCssSize('.docx{color:red}', { maxChars: 100 })).not.toThrow();
    expect(() => checkRenderedCssSize('x'.repeat(20), { maxChars: 10 })).toThrow(OfficeLimitError);
  });
});
