import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPostPayload,
  extensionFor,
  extractImageSources,
  firstImageSrc,
  IMAGE_PLACEHOLDER_PREFIX,
  jwtExpiryMs,
  localPathFromSrc,
  mapTags,
  matchAuthor,
  normalizeJwt,
  normalizeSite,
  parseTagTokens,
  resolveImagePlaceholders,
  siteToPublishSite,
  sniffImageExtension,
  siteToTagType,
  validatePostFields,
} from '../src/lib.mjs';

test('normalizeJwt accepts raw / Bearer / localStorage JSON', () => {
  assert.equal(normalizeJwt('  eyJabc.def.sig  '), 'eyJabc.def.sig');
  assert.equal(normalizeJwt('Bearer eyJabc.def.sig'), 'eyJabc.def.sig');
  assert.equal(normalizeJwt('{"value":"eyJabc.def.sig"}'), 'eyJabc.def.sig');
  assert.equal(normalizeJwt('"eyJabc.def.sig"'), 'eyJabc.def.sig');
  assert.equal(normalizeJwt(undefined), '');
});

test('jwtExpiryMs decodes exp without verifying the signature', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1_234_567 })).toString('base64url');
  assert.equal(jwtExpiryMs(`header.${payload}.sig`), 1_234_567_000);
  assert.equal(jwtExpiryMs('not-a-jwt'), null);
});

test('site mapping matches the captured admin form values', () => {
  assert.equal(normalizeSite(''), '首页');
  assert.equal(normalizeSite('首页'), '首页');
  assert.equal(normalizeSite('1'), '首页');
  assert.equal(normalizeSite('市集'), '市集');
  assert.equal(normalizeSite('2'), '市集');
  assert.equal(siteToPublishSite('首页'), 1);
  assert.equal(siteToPublishSite('市集'), 2);
  assert.equal(siteToTagType('首页'), 2);
  assert.equal(siteToTagType('市集'), 3);
  assert.throws(() => normalizeSite('论坛'), /站点只能是/);
});

test('parseTagTokens accepts arrays and comma-separated strings', () => {
  assert.deepEqual(parseTagTokens(['基因编辑', '生物医工']), ['基因编辑', '生物医工']);
  assert.deepEqual(parseTagTokens('基因编辑，生物医工, 23'), ['基因编辑', '生物医工', '23']);
  assert.deepEqual(parseTagTokens(undefined), []);
  assert.deepEqual(parseTagTokens('  '), []);
});

test('mapTags resolves names and ids and reports unknown tags', () => {
  const tags = [
    { id: 23, tagName: '基因编辑' },
    { id: 21, tagName: '生物医工' },
  ];
  assert.deepEqual(mapTags(tags, ['基因编辑', '21']), {
    ids: '23,21',
    names: ['基因编辑', '生物医工'],
  });
  assert.throws(() => mapTags(tags, ['未知']), /未知标签：未知/);
  // 纯数字标签名优先按名称匹配，不会被当成 id。
  const numericName = [{ id: 23, tagName: '2024' }];
  assert.deepEqual(mapTags(numericName, ['2024']), { ids: '23', names: ['2024'] });
  assert.deepEqual(mapTags(numericName, ['23']), { ids: '23', names: ['2024'] });
});

test('matchAuthor prefers exact matches and rejects ambiguous queries', () => {
  const list = [
    { id: 56, nickName: 'alice', mobile: '13800000000' },
    { id: 57, nickName: 'alicia', mobile: '13900000001' },
  ];
  assert.equal(matchAuthor(list, 'alice').id, 56);
  assert.equal(matchAuthor(list, '13800000000').id, 56);
  assert.equal(matchAuthor(list, '56').id, 56);
  // 唯一搜索结果但不是精确匹配：不能直接采用，必须让调用方确认。
  assert.throws(
    () => matchAuthor([{ id: 9, nickName: 'solo', mobile: '' }], 'anything'),
    /没有精确匹配/,
  );
  assert.throws(() => matchAuthor(list, 'ali'), /没有精确匹配/);
  assert.throws(() => matchAuthor([], 'alice'), /没有精确匹配/);
});

test('buildPostPayload mirrors the captured /post/save body', () => {
  assert.deepEqual(
    buildPostPayload({
      userId: '56',
      site: '市集',
      title: '标题',
      summary: '简介',
      coverImg: 'https://cdn/x.webp',
      content: '<p>正文</p>',
      tagIds: '23,21',
    }),
    {
      userId: 56,
      postType: 1,
      publishSite: 2,
      title: '标题',
      summary: '简介',
      coverImg: 'https://cdn/x.webp',
      content: '<p>正文</p>',
      tagIds: '23,21',
      demands: [],
    },
  );
});

test('validatePostFields enforces the 255 / 100 limits', () => {
  assert.deepEqual(
    validatePostFields({ title: ' 标题 ', summary: ' 简介 ', contentHtml: ' <p>x</p> ' }),
    { title: '标题', summary: '简介', contentHtml: '<p>x</p>' },
  );
  assert.throws(
    () => validatePostFields({ title: '', summary: '', contentHtml: 'x' }),
    /缺少帖子标题/,
  );
  assert.throws(
    () => validatePostFields({ title: 'x'.repeat(256), summary: '', contentHtml: 'x' }),
    /最多 255/,
  );
  assert.throws(
    () => validatePostFields({ title: 't', summary: 'x'.repeat(101), contentHtml: 'x' }),
    /最多 100/,
  );
  assert.throws(
    () => validatePostFields({ title: 't', summary: '', contentHtml: ' ' }),
    /缺少正文/,
  );
});

test('extractImageSources/resolveImagePlaceholders upload local & data images once', async () => {
  const dataSrc = 'data:image/png;base64,AA==';
  const html = `<img src="/tmp/a.png"><img src="https://example.com/b.png"><img src="/tmp/a.png"><img src="${dataSrc}">`;
  const prepared = extractImageSources(html);
  assert.equal(prepared.sources.length, 4);
  assert.equal(prepared.html.includes(IMAGE_PLACEHOLDER_PREFIX), true);
  assert.equal(prepared.html.includes('/tmp/a.png'), false);

  const calls = [];
  const output = await resolveImagePlaceholders(prepared.html, prepared.sources, async (src) => {
    calls.push(src);
    return src.startsWith('data:')
      ? 'https://cdn.example/data.png'
      : `https://cdn.example/${src.split('/').pop()}`;
  });
  assert.deepEqual(calls, ['/tmp/a.png', dataSrc]);
  assert.equal(output.includes('https://cdn.example/a.png'), true);
  assert.equal(output.includes('https://example.com/b.png'), true);
  assert.equal(output.includes('https://cdn.example/data.png'), true);
  assert.equal(output.includes('data:'), false);
});

test('images inside a removed script block are never resolved/uploaded', async () => {
  const prepared = extractImageSources('<script><img src="/tmp/secret.png"></script><p>ok</p>');
  const calls = [];
  const output = await resolveImagePlaceholders('<p>ok</p>', prepared.sources, async (src) => {
    calls.push(src);
    return 'https://cdn.example/leak.png';
  });
  assert.deepEqual(calls, []);
  assert.equal(output, '<p>ok</p>');
});

test('sniffImageExtension trusts bytes, not filenames', () => {
  assert.equal(
    sniffImageExtension(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
    'png',
  );
  assert.equal(sniffImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0x00])), 'jpg');
  assert.equal(sniffImageExtension(Buffer.from('GIF89a')), 'gif');
  assert.equal(sniffImageExtension(Buffer.from('RIFF0000WEBP')), 'webp');
  assert.equal(sniffImageExtension(Buffer.from('BM')), 'bmp');
  assert.equal(sniffImageExtension(Buffer.from([0x49, 0x49, 0x2a, 0x00])), 'tiff');
  assert.equal(sniffImageExtension(Buffer.from('not an image')), null);
});

test('firstImageSrc and extensionFor handle common cover inputs', () => {
  assert.equal(firstImageSrc('<p>x</p><img alt="a" src="/tmp/c.webp">'), '/tmp/c.webp');
  assert.equal(firstImageSrc('<p>x</p>'), null);
  assert.equal(extensionFor('cover.WEBP', ''), 'webp');
  assert.equal(extensionFor('cover', 'image/jpeg'), 'jpg');
  assert.equal(extensionFor('cover.svg', 'image/svg+xml'), null);
  assert.equal(localPathFromSrc('file:///tmp/a%20b.png'), '/tmp/a b.png');
  assert.equal(localPathFromSrc('C:\\images\\a.png'), 'C:\\images\\a.png');
  // marked 会把 Windows 反斜杠编码成 %5C。
  assert.equal(localPathFromSrc('C:%5Cimages%5Ca.png'), 'C:\\images\\a.png');
  assert.equal(localPathFromSrc('relative/a.png'), null);
});
