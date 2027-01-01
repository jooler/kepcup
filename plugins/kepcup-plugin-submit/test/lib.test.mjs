import assert from 'node:assert/strict';
import { writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  countTextLines,
  devicePlatformOf,
  hashFile,
  isValidPluginId,
  isValidVersion,
  isPluginTextSourceFile,
  isReservedNamespace,
  isUsableIcon,
  maskPhone,
  normalizePhone,
  redactText,
  sha256Hex,
  sniffImageMime,
  ToolError,
  truncate,
  tryNormalizePhone,
} from '../src/lib.mjs';
import { PNG_1X1, SVG_ICON } from './helpers.mjs';

test('normalizePhone accepts E.164 and tolerates spaces / hyphens', () => {
  assert.equal(normalizePhone('+8613800000000'), '+8613800000000');
  assert.equal(normalizePhone(' +86 138-0000-0000 '), '+8613800000000');
  assert.equal(tryNormalizePhone('+8613800000000'), '+8613800000000');
  assert.equal(tryNormalizePhone('not-a-phone'), '');
  for (const bad of ['', '13800000000', '+0861234567', '+123', '++8613800000000', 'abc']) {
    assert.throws(() => normalizePhone(bad), /E\.164/);
  }
  assert.throws(
    () => normalizePhone('bad'),
    (error) => error instanceof ToolError && error.code === 'INVALID_PHONE',
  );
});

test('maskPhone keeps only prefix and last 4 digits', () => {
  assert.equal(maskPhone('+8613800000000'), '+86****0000');
  assert.equal(maskPhone('+123456'), '****');
  assert.equal(maskPhone(''), '');
});

test('redactText replaces secrets and their URL-encoded variants', () => {
  const secret = 'tok/with+special=chars';
  const text = `token=${secret} enc=${encodeURIComponent(secret)} short=abc`;
  const redacted = redactText(text, [secret, 'abc']);
  assert.ok(!redacted.includes(secret));
  assert.ok(!redacted.includes(encodeURIComponent(secret)));
  assert.ok(redacted.includes('short=abc'));
  assert.equal(redactText('nothing', ['', undefined, null]).length > 0, true);
});

test('sha256Hex / hashFile and truncate', async () => {
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
  const file = path.join(os.tmpdir(), `kepcup-hash-${process.pid}.txt`);
  await writeFile(file, 'hello');
  try {
    const result = await hashFile(file);
    assert.equal(result.sizeBytes, 5);
    assert.equal(result.sha256, sha256Hex('hello'));
  } finally {
    await rm(file, { force: true });
  }
  assert.equal(truncate('abcdef', 3), 'abc…');
  assert.equal(truncate('abc', 3), 'abc');
});

test('sniffImageMime recognizes PNG / JPEG / GIF / WebP and rejects SVG', () => {
  assert.equal(sniffImageMime(PNG_1X1), 'image/png');
  assert.equal(
    sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])),
    'image/jpeg',
  );
  assert.equal(sniffImageMime(Buffer.from('GIF89a' + '0'.repeat(10))), 'image/gif');
  assert.equal(sniffImageMime(Buffer.from('RIFF0000WEBPVP8 ')), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), null);
  assert.equal(sniffImageMime(Buffer.alloc(0)), null);
});

test('isUsableIcon validates SVG and PNG magic', () => {
  assert.equal(isUsableIcon('icon.svg', SVG_ICON), true);
  assert.equal(isUsableIcon('icon.svg', Buffer.from('not svg')), false);
  assert.equal(isUsableIcon('icon.png', PNG_1X1), true);
  assert.equal(isUsableIcon('icon.png', SVG_ICON), false);
  assert.equal(isUsableIcon('icon.jpg', PNG_1X1), false);
  // 对齐服务端：SVG 头必须直接以 <svg 或 <?xml 开头
  assert.equal(isUsableIcon('icon.svg', Buffer.from('<svg></svg>')), true);
  assert.equal(
    isUsableIcon('icon.svg', Buffer.from('\uFEFF  <?xml version="1.0"?><svg></svg>')),
    true,
  );
  assert.equal(
    isUsableIcon('icon.svg', Buffer.from('<!-- generated -->\n<svg xmlns="x"></svg>')),
    false,
  );
  assert.equal(
    isUsableIcon('icon.svg', Buffer.from('<!DOCTYPE svg PUBLIC "x"><svg></svg>')),
    false,
  );
});

test('plugin id / version / namespace helpers', () => {
  assert.equal(isValidPluginId('io.kepcup/plugin-submit'), true);
  assert.equal(isValidPluginId('io.github.alice/doc_tools.v2'), true);
  assert.equal(isValidPluginId('ab'), false);
  assert.equal(isValidPluginId('no-slash'), false);
  assert.equal(isValidPluginId('io.github.alice/'), false);
  assert.equal(isReservedNamespace('com.kepcup/demo'), true);
  assert.equal(isReservedNamespace('Local.KepCup/demo'), true);
  assert.equal(isReservedNamespace('io.kepcup/demo'), false);
  assert.equal(isValidVersion('1.2.3'), true);
  assert.equal(isValidVersion('1.2.3-beta.1+build.5'), true);
  assert.equal(isValidVersion('1.2'), false);
  assert.equal(isValidVersion('v1.2.3'), false);
});

test('text source extension whitelist and line counting', () => {
  assert.equal(isPluginTextSourceFile('src/main.mjs'), true);
  assert.equal(isPluginTextSourceFile('x/y.PY'), true);
  assert.equal(isPluginTextSourceFile('README.md'), false);
  assert.equal(isPluginTextSourceFile('plugin.json'), false);
  assert.equal(isPluginTextSourceFile('noext'), false);
  assert.equal(countTextLines(''), 0);
  assert.equal(countTextLines('a\nb\n'), 2);
  assert.equal(countTextLines('a\nb'), 2);
  assert.equal(countTextLines('a\r\nb\rc'), 3);
  assert.equal(devicePlatformOf('darwin'), 'macos');
  assert.equal(devicePlatformOf('win32'), 'windows');
  assert.equal(devicePlatformOf('linux'), 'linux');
  assert.equal(devicePlatformOf('aix'), 'unknown');
});
