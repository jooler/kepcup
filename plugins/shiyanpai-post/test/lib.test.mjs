import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSubmitPayload,
  decodeJwtPayload,
  deriveSubmissionStatus,
  mapSubmissionList,
  mapSubmissionRow,
  normalizeSubmissionQuery,
  normalizeSubmissionStatus,
  normalizeTagNames,
  submissionStatusToAuditResult,
  SUBMISSION_PAGE_SIZE_MAX,
  extractImageSources,
  firstImageSrc,
  hasMeaningfulHtml,
  IMAGE_PLACEHOLDER_PREFIX,
  isPositiveInteger,
  jwtExpiryMs,
  localPathFromSrc,
  mapTags,
  maskMobile,
  normalizeDemands,
  normalizeDraftId,
  normalizeMobile,
  normalizePostType,
  normalizeSite,
  normalizeVerificationCode,
  parseTagTokens,
  resolveImagePlaceholders,
  siteToPublishSite,
  siteToTagType,
  sniffImageExtension,
  sniffVideoExtension,
  tagSnapshot,
  validatePostInput,
} from '../src/lib.mjs';

const MP4_HEADER = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d,
]);

test('normalizeMobile accepts 11-digit CN numbers and masks them', () => {
  assert.equal(normalizeMobile(' 13800000000 '), '13800000000');
  assert.equal(normalizeMobile('138-0000-0000'), '13800000000');
  assert.equal(maskMobile('13800000000'), '138****0000');
  assert.equal(maskMobile(''), '');
  for (const bad of ['', '1380000000', '23800000000', '138000000001', 'abc']) {
    assert.throws(() => normalizeMobile(bad), /11 位数字/);
  }
});

test('normalizeVerificationCode strips spaces and rejects non-numeric codes', () => {
  assert.equal(normalizeVerificationCode(' 123 456 '), '123456');
  assert.equal(normalizeVerificationCode(123456), '123456');
  assert.throws(() => normalizeVerificationCode('12345a'), /4–8 位数字/);
  assert.throws(() => normalizeVerificationCode('123'), /4–8 位数字/);
  assert.throws(() => normalizeVerificationCode(''), /4–8 位数字/);
});

test('jwtExpiryMs decodes exp without verifying the signature', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1_234_567 })).toString('base64url');
  assert.equal(jwtExpiryMs(`header.${payload}.sig`), 1_234_567_000);
  assert.equal(jwtExpiryMs('not-a-jwt'), null);
  assert.deepEqual(decodeJwtPayload('not-a-jwt'), null);
});

test('site / post type mapping matches the app payload values', () => {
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

  assert.equal(normalizePostType(''), '图文');
  assert.equal(normalizePostType('1'), '图文');
  assert.equal(normalizePostType('图文'), '图文');
  assert.equal(normalizePostType('视频'), '视频');
  assert.equal(normalizePostType('2'), '视频');
  assert.throws(() => normalizePostType('直播'), /帖子类型只能是/);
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
  assert.deepEqual(mapTags(tags, []), { ids: '', names: [] });
  assert.throws(() => mapTags(tags, ['未知']), /未知标签：未知/);
  // 纯数字标签名优先按名称匹配，不会被当成 id。
  const numericName = [{ id: 23, tagName: '2024' }];
  assert.deepEqual(mapTags(numericName, ['2024']), { ids: '23', names: ['2024'] });
  assert.deepEqual(mapTags(numericName, ['23']), { ids: '23', names: ['2024'] });
});

test('tagSnapshot keeps only usable id/name pairs', () => {
  assert.deepEqual(
    tagSnapshot([
      { id: 4, tagName: '经验分享', tagType: 2, sort: 2 },
      { id: '13', tagName: ' 答疑解惑类 ' },
      { id: 0, tagName: '坏数据' },
      { id: 9, tagName: '' },
      null,
    ]),
    [
      { id: 4, name: '经验分享' },
      { id: 13, name: '答疑解惑类' },
    ],
  );
  assert.deepEqual(tagSnapshot(null), []);
});

test('normalizeDemands validates the market demand payload', () => {
  assert.deepEqual(normalizeDemands(undefined), []);
  assert.deepEqual(
    normalizeDemands([
      { description: '求购抗体', amount: 1200, img: 'https://cdn.example/a.png' },
      { name: '设备', amount: 0, sort: 5 },
    ]),
    [
      {
        img: 'https://cdn.example/a.png',
        amount: 1200,
        name: '',
        description: '求购抗体',
        sort: 0,
      },
      { img: '', amount: 0, name: '设备', description: '设备', sort: 5 },
    ],
  );
  assert.throws(() => normalizeDemands([{ amount: 1.5 }]), /金额必须/);
  assert.throws(() => normalizeDemands([{ amount: -1 }]), /金额必须/);
  assert.throws(() => normalizeDemands([{ description: 'x'.repeat(51) }]), /最多 50 字/);
  assert.throws(() => normalizeDemands([{}]), /是空的/);
  assert.throws(() => normalizeDemands('x'), /必须是数组/);
});

test('hasMeaningfulHtml ignores empty markup but keeps text or http images', () => {
  assert.equal(hasMeaningfulHtml('一段文字'), true);
  assert.equal(hasMeaningfulHtml('<p>正文</p>'), true);
  assert.equal(hasMeaningfulHtml('<p><img src="https://cdn.example/a.png"></p>'), true);
  assert.equal(hasMeaningfulHtml('<p></p><p><br></p>'), false);
  assert.equal(hasMeaningfulHtml('<p>&nbsp;</p>'), false);
  assert.equal(hasMeaningfulHtml('<p>\u200b</p>'), false);
  assert.equal(hasMeaningfulHtml('<img src="data:image/png;base64,AAAA">'), false);
  assert.equal(hasMeaningfulHtml('<img src="/tmp/a.png">'), false);
  assert.equal(hasMeaningfulHtml('<img src="/tmp/a.png">', { remoteImagesOnly: false }), true);
  assert.equal(
    hasMeaningfulHtml('<img src="data:image/png;base64,AAAA">', { remoteImagesOnly: false }),
    true,
  );
});

test('validatePostInput enforces title / summary / content rules for image posts', () => {
  const base = {
    postType: '图文',
    title: ' 标题 ',
    summary: ' 简介 ',
    contentHtml: ' <p>正文</p> ',
    coverImg: '/tmp/cover.png',
    videoUrl: '',
    videoWidth: undefined,
    videoHeight: undefined,
  };
  assert.deepEqual(validatePostInput(base), {
    postType: '图文',
    title: '标题',
    summary: '简介',
    contentHtml: '<p>正文</p>',
    coverImg: '/tmp/cover.png',
    videoUrl: '',
  });
  assert.throws(() => validatePostInput({ ...base, title: ' ' }), /缺少帖子标题/);
  assert.throws(() => validatePostInput({ ...base, title: 'x'.repeat(256) }), /最多 255/);
  assert.throws(() => validatePostInput({ ...base, summary: 'x'.repeat(101) }), /最多 100/);
  assert.throws(() => validatePostInput({ ...base, contentHtml: ' ' }), /缺少正文/);
  assert.throws(() => validatePostInput({ ...base, contentHtml: '<p></p>' }), /没有可发布的内容/);
  assert.throws(() => validatePostInput({ ...base, coverImg: '' }), /缺少封面图/);
  assert.throws(
    () => validatePostInput({ ...base, videoUrl: 'https://cdn.example/a.mp4' }),
    /图文帖不能带 video_url/,
  );
  // 只有一张本机图片的正文在上传前也算有内容（上传后还会再校验一次）。
  assert.equal(
    validatePostInput({ ...base, contentHtml: '<p><img src="/tmp/a.png"></p>' }).contentHtml,
    '<p><img src="/tmp/a.png"></p>',
  );
});

test('validatePostInput enforces the video post shape', () => {
  const video = {
    postType: '视频',
    title: '视频标题',
    summary: '说明',
    contentHtml: '',
    coverImg: 'https://cdn.example/cover.png',
    videoUrl: '/tmp/a.mp4',
    videoWidth: 1920,
    videoHeight: 1080,
  };
  assert.deepEqual(validatePostInput(video), {
    postType: '视频',
    title: '视频标题',
    summary: '说明',
    contentHtml: '',
    coverImg: 'https://cdn.example/cover.png',
    videoUrl: '/tmp/a.mp4',
    videoWidth: 1920,
    videoHeight: 1080,
  });
  assert.throws(() => validatePostInput({ ...video, contentHtml: '<p>x</p>' }), /不需要正文/);
  assert.throws(() => validatePostInput({ ...video, videoUrl: '' }), /必须提供 video_url/);
  assert.throws(() => validatePostInput({ ...video, videoWidth: undefined }), /video_width/);
  assert.throws(() => validatePostInput({ ...video, videoHeight: 0 }), /video_width/);
  assert.throws(() => validatePostInput({ ...video, coverImg: '' }), /必须提供封面图/);
});

test('buildSubmitPayload mirrors the app /post/submit body without userId', () => {
  assert.deepEqual(
    buildSubmitPayload({
      postType: '图文',
      site: '市集',
      title: '标题',
      summary: '简介',
      coverImg: 'https://cdn/x.webp',
      content: '<p>正文</p>',
      tagIds: '23,21',
      demands: [{ img: 'https://cdn/d.png', amount: 100, name: 'n', description: 'd', sort: 0 }],
    }),
    {
      postType: 1,
      publishSite: 2,
      title: '标题',
      summary: '简介',
      coverImg: 'https://cdn/x.webp',
      content: '<p>正文</p>',
      tagIds: '23,21',
      demands: [{ img: 'https://cdn/d.png', amount: 100, name: 'n', description: 'd', sort: 0 }],
    },
  );
  const video = buildSubmitPayload({
    postType: '视频',
    site: '首页',
    title: 't',
    summary: '',
    coverImg: 'https://cdn/c.png',
    content: '',
    tagIds: '',
    videoUrl: 'https://cdn/v.mp4',
    videoWidth: 1280,
    videoHeight: 720,
  });
  assert.equal(video.postType, 2);
  assert.equal(video.publishSite, 1);
  assert.equal(video.videoUrl, 'https://cdn/v.mp4');
  assert.equal(video.videoWidth, 1280);
  assert.equal(video.videoHeight, 720);
  assert.equal('userId' in video, false);
  assert.equal(
    'videoUrl' in
      buildSubmitPayload({
        postType: '图文',
        site: '首页',
        title: 't',
        summary: '',
        coverImg: 'https://cdn/c.png',
        content: '<p>x</p>',
        tagIds: '',
      }),
    false,
  );
});

test('normalizeDraftId accepts positive ids only', () => {
  assert.equal(normalizeDraftId(undefined), null);
  assert.equal(normalizeDraftId(''), null);
  assert.equal(normalizeDraftId(12), 12);
  assert.equal(normalizeDraftId('12'), 12);
  assert.throws(() => normalizeDraftId(0), /正整数/);
  assert.throws(() => normalizeDraftId(-1), /正整数/);
  assert.throws(() => normalizeDraftId('x'), /正整数/);
  // 超出安全整数范围（> 2^53）的 id 会被精度截断，必须拒绝。
  assert.throws(() => normalizeDraftId('9007199254740993'), /正整数/);
  assert.throws(() => normalizeDraftId(9007199254740992), /正整数/);
  assert.equal(normalizeDraftId(Number.MAX_SAFE_INTEGER), Number.MAX_SAFE_INTEGER);
  assert.equal(isPositiveInteger(3), true);
  assert.equal(isPositiveInteger(0), false);
  assert.equal(isPositiveInteger(9007199254740992), false);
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

test('sniffVideoExtension requires an ISO BMFF ftyp box', () => {
  assert.equal(sniffVideoExtension(MP4_HEADER), 'mp4');
  assert.equal(
    sniffVideoExtension(Buffer.from([0x00, 0x00, 0x00, 0x01, 0x66, 0x74, 0x79, 0x70])),
    'mp4',
  );
  assert.equal(sniffVideoExtension(Buffer.from('not a video')), null);
  assert.equal(sniffVideoExtension(Buffer.from([0x00, 0x00, 0x00])), null);
});

test('normalizeSubmissionQuery 校验入参并映射为后端查询参数', () => {
  assert.deepEqual(normalizeSubmissionQuery({}), {
    status: 'all',
    postType: undefined,
    publishSite: undefined,
    auditResult: undefined,
    postId: null,
    pageNum: 1,
    pageSize: 10,
  });
  assert.deepEqual(normalizeSubmissionQuery(undefined), normalizeSubmissionQuery({}));
  assert.deepEqual(
    normalizeSubmissionQuery({
      status: 'failed',
      post_type: '视频',
      site: '市集',
      post_id: '123',
      page: '2',
      page_size: 50,
    }),
    {
      status: 'failed',
      postType: 2,
      publishSite: 2,
      auditResult: 3,
      postId: 123,
      pageNum: 2,
      pageSize: 50,
    },
  );
  assert.equal(normalizeSubmissionQuery({ status: 'reviewing' }).auditResult, 1);
  assert.equal(normalizeSubmissionQuery({ status: 'published' }).auditResult, 2);
  assert.equal(normalizeSubmissionQuery({ status: 'all' }).auditResult, undefined);
  assert.throws(
    () => normalizeSubmissionQuery({ status: '已发布' }),
    (error) => error.code === 'INVALID_ARGS',
  );
  assert.equal(normalizeSubmissionQuery({ post_type: '1', site: '2' }).postType, 1);
  assert.equal(normalizeSubmissionQuery({ post_type: '1', site: '2' }).publishSite, 2);
  assert.equal(normalizeSubmissionQuery({ post_type: '图文', site: '首页' }).postType, 1);
  assert.equal(SUBMISSION_PAGE_SIZE_MAX, 50);
  // 传 post_id 时 page / page_size 只影响首屏范围：非法值忽略并回退默认值，不阻断按 id 查询。
  assert.deepEqual(normalizeSubmissionQuery({ post_id: 123, page: 0, page_size: 51 }), {
    status: 'all',
    postType: undefined,
    publishSite: undefined,
    auditResult: undefined,
    postId: 123,
    pageNum: 1,
    pageSize: 10,
  });
  assert.equal(normalizeSubmissionQuery({ post_id: 123, page: 2, page_size: 50 }).pageNum, 2);
  assert.equal(normalizeSubmissionQuery({ post_id: 123, page: 2, page_size: 50 }).pageSize, 50);

  const invalid = [
    { status: 'done' },
    { post_type: '直播' },
    { site: '论坛' },
    { post_id: 0 },
    { post_id: -1 },
    { post_id: 1.5 },
    { post_id: 'abc' },
    { post_id: true },
    { post_id: '1e3' },
    { post_id: '9007199254740993' },
    { page: 0 },
    { page: 'x' },
    { page: '+2' },
    { page: 1.2 },
    { page: '9007199254740993' },
    { page_size: 0 },
    { page_size: 51 },
    { page_size: 1.2 },
    { page_size: '0x10' },
  ];
  for (const input of invalid) {
    assert.throws(
      () => normalizeSubmissionQuery(input),
      (error) => error.code === 'INVALID_ARGS',
      JSON.stringify(input),
    );
  }
  assert.equal(normalizeSubmissionStatus(''), 'all');
  assert.equal(submissionStatusToAuditResult('reviewing'), 1);
  assert.equal(submissionStatusToAuditResult('all'), undefined);
});

test('deriveSubmissionStatus 优先 statusText，回退 auditResult', () => {
  assert.equal(deriveSubmissionStatus({ statusText: '已发布', auditResult: 3 }), 'published');
  assert.equal(deriveSubmissionStatus({ statusText: '审核通过', auditResult: 1 }), 'published');
  assert.equal(deriveSubmissionStatus({ statusText: '审核拒绝', auditResult: 1 }), 'failed');
  assert.equal(deriveSubmissionStatus({ statusText: '审核中', auditResult: 2 }), 'reviewing');
  assert.equal(deriveSubmissionStatus({ statusText: '发布失败', auditResult: 2 }), 'failed');
  assert.equal(deriveSubmissionStatus({ statusText: '', auditResult: 1 }), 'reviewing');
  assert.equal(deriveSubmissionStatus({ statusText: '', auditResult: 2 }), 'published');
  assert.equal(deriveSubmissionStatus({ statusText: '', auditResult: 3 }), 'failed');
  assert.equal(deriveSubmissionStatus({ statusText: '未知文案', auditResult: 3 }), 'failed');
  assert.equal(deriveSubmissionStatus({ statusText: '未知文案', auditResult: 9 }), 'unknown');
  assert.equal(deriveSubmissionStatus({}), 'unknown');
  assert.equal(deriveSubmissionStatus(null), 'unknown');
});

test('normalizeTagNames 把逗号分隔快照拆成数组', () => {
  assert.deepEqual(normalizeTagNames('多组学, 转录调控'), ['多组学', '转录调控']);
  assert.deepEqual(normalizeTagNames('多组学，转录调控、'), ['多组学', '转录调控']);
  assert.deepEqual(normalizeTagNames(['a', ' ', 'b']), ['a', 'b']);
  assert.deepEqual(normalizeTagNames(''), []);
  assert.deepEqual(normalizeTagNames(null), []);
});

test('mapSubmissionRow 归一后端行字段，空 rejectReason 变 null', () => {
  const row = {
    id: 105,
    postType: 1,
    publishSite: 1,
    title: ' 标题 ',
    summary: ' 简介 ',
    coverImg: 'https://cdn.example/cover.png',
    videoUrl: null,
    tagNames: '多组学,转录调控',
    gmtCreated: '2026-12-29 10:00:00',
    publishTime: null,
    readCount: 12,
    likeCount: 3,
    commentCount: 1,
    collectCount: 2,
    auditResult: 2,
    statusText: '已发布',
    rePublishable: false,
    rejectReason: '',
    sensitiveStatus: 2,
    auditStatus: 2,
  };
  assert.deepEqual(mapSubmissionRow(row), {
    id: 105,
    title: '标题',
    summary: '简介',
    postType: '图文',
    site: '首页',
    status: 'published',
    statusText: '已发布',
    auditResult: 2,
    rejectReason: null,
    rePublishable: false,
    tagNames: ['多组学', '转录调控'],
    coverImg: 'https://cdn.example/cover.png',
    videoUrl: '',
    gmtCreated: '2026-12-29 10:00:00',
    publishTime: null,
    readCount: 12,
    likeCount: 3,
    commentCount: 1,
    collectCount: 2,
  });
  const failed = mapSubmissionRow({
    ...row,
    id: 103,
    postType: 2,
    publishSite: 2,
    auditResult: 3,
    statusText: '发布失败',
    rePublishable: true,
    rejectReason: ' 内容包含违规词 ',
    videoUrl: 'https://cdn.example/v.mp4',
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.postType, '视频');
  assert.equal(failed.site, '市集');
  assert.equal(failed.rejectReason, '内容包含违规词');
  assert.equal(failed.rePublishable, true);
  assert.equal(failed.videoUrl, 'https://cdn.example/v.mp4');
  // rePublishable 兼容 1 / '1' / 'true' 等后端可能返回的真值形态。
  for (const truthy of [1, '1', 'true', true]) {
    assert.equal(mapSubmissionRow({ ...row, rePublishable: truthy }).rePublishable, true);
  }
  for (const falsy of [0, '0', 'false', null, undefined]) {
    assert.equal(mapSubmissionRow({ ...row, rePublishable: falsy }).rePublishable, false);
  }

  // 未知枚举 / 缺字段 / 非对象行的兜底。
  const sparse = mapSubmissionRow({ id: 'bad', postType: 9, publishSite: null, auditResult: 'x' });
  assert.equal(sparse.id, null);
  assert.equal(sparse.postType, null);
  assert.equal(sparse.site, null);
  assert.equal(sparse.auditResult, null);
  assert.equal(sparse.status, 'unknown');
  assert.equal(sparse.rejectReason, null);
  assert.equal(sparse.readCount, 0);
  assert.equal(mapSubmissionRow(null), null);
  assert.equal(mapSubmissionRow('x'), null);
  assert.deepEqual(
    mapSubmissionList([row, null, 5]).map((item) => item.id),
    [105],
  );
  assert.deepEqual(mapSubmissionList('x'), []);
});

test('firstImageSrc and localPathFromSrc handle common cover inputs', () => {
  assert.equal(firstImageSrc('<p>x</p><img alt="a" src="/tmp/c.webp">'), '/tmp/c.webp');
  assert.equal(firstImageSrc('<p>x</p>'), null);
  assert.equal(localPathFromSrc('file:///tmp/a%20b.png'), '/tmp/a b.png');
  assert.equal(localPathFromSrc('C:\\images\\a.png'), 'C:\\images\\a.png');
  // marked 会把 Windows 反斜杠编码成 %5C。
  assert.equal(localPathFromSrc('C:%5Cimages%5Ca.png'), 'C:\\images\\a.png');
  assert.equal(localPathFromSrc('relative/a.png'), null);
});
