import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSubmitPayload,
  compactSubmissionRow,
  decodeJwtPayload,
  deriveSubmissionStatus,
  mapSubmissionList,
  mapSubmissionRow,
  normalizeAllowCopy,
  normalizeCategoryId,
  normalizeDeclareOriginal,
  normalizeGalleryContentText,
  normalizeImagesInput,
  normalizeSubmissionQuery,
  normalizeSubmissionStatus,
  normalizeTagNames,
  resolvePostMode,
  submissionStatusToAuditResult,
  SUBMISSION_PAGE_SIZE_MAX,
  GALLERY_CONTENT_MAX,
  IMAGES_MAX,
  IMAGE_URL_MAX,
  SUMMARY_MAX,
  extractImageSources,
  hasMeaningfulHtml,
  IMAGE_PLACEHOLDER_PREFIX,
  isPositiveInteger,
  jwtExpiryMs,
  localPathFromSrc,
  maskMobile,
  normalizeDemands,
  normalizeDraftId,
  normalizeMobile,
  normalizePostType,
  normalizeSite,
  normalizeVerificationCode,
  resolveImagePlaceholders,
  siteToPublishSite,
  sniffImageExtension,
  sniffVideoExtension,
  validatePostInput,
  MODE_GALLERY,
  MODE_LONGFORM,
  MODE_VIDEO,
} from '../src/lib.mjs';
import {
  LONGFORM_CONTENT_HEIGHT,
  LONGFORM_CONTENT_WIDTH,
  LONGFORM_MAX_IMAGES,
  LONGFORM_PAGE_HEIGHT,
  LONGFORM_PAGE_WIDTH,
  coverPageHtml,
  customCoverPageHtml,
  deriveLongformSummary,
  escapeHtml,
  htmlToPlainText,
  layoutLongformDocument,
  paginateLongformPieces,
  parseHtml,
  serializeGalleryPublishExt,
  serializeLongformPublishExt,
} from '../src/longform.mjs';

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
  assert.throws(() => normalizeSite('论坛'), /站点只能是/);

  assert.equal(normalizePostType(''), '图文');
  assert.equal(normalizePostType('1'), '图文');
  assert.equal(normalizePostType('图文'), '图文');
  assert.equal(normalizePostType('视频'), '视频');
  assert.equal(normalizePostType('2'), '视频');
  assert.throws(() => normalizePostType('直播'), /帖子类型只能是/);
});

test('投稿形态选择：视频 / 组图（有 images）/ 写长文（只有文字）', () => {
  assert.equal(resolvePostMode('图文', []), MODE_LONGFORM);
  assert.equal(resolvePostMode('图文', undefined), MODE_LONGFORM);
  assert.equal(resolvePostMode('图文', ['https://cdn/a.png']), MODE_GALLERY);
  assert.equal(resolvePostMode('视频', []), MODE_VIDEO);
  // 视频帖即使传了 images 仍按视频走（validatePostInput 会报 IMAGES_NOT_ALLOWED）。
  assert.equal(resolvePostMode('视频', ['https://cdn/a.png']), MODE_VIDEO);
});

test('normalizeImagesInput 校验并保序', () => {
  assert.deepEqual(normalizeImagesInput(undefined), []);
  assert.deepEqual(normalizeImagesInput([]), []);
  assert.deepEqual(
    normalizeImagesInput([' https://cdn/a.png ', '', '/tmp/b.png', 'data:image/png;base64,AA==']),
    ['https://cdn/a.png', '/tmp/b.png', 'data:image/png;base64,AA=='],
  );
  assert.throws(() => normalizeImagesInput('https://cdn/a.png'), /必须是图片数组/);
  assert.throws(() => normalizeImagesInput([1]), /不是字符串/);
  assert.throws(() => normalizeImagesInput([null]), /不是字符串/);
  assert.throws(
    () =>
      normalizeImagesInput(
        Array.from({ length: IMAGES_MAX + 1 }, (_, i) => `https://cdn/${i}.png`),
      ),
    /最多 54 张/,
  );
  assert.equal(IMAGES_MAX, 54);
  assert.equal(IMAGE_URL_MAX, 1024);
  assert.throws(() => normalizeImagesInput([`https://cdn/${'a'.repeat(1100)}`]), /1024/);
  // 本机路径不受 URL 长度限制（上传后会再按 OSS URL 校验）。
  assert.equal(normalizeImagesInput([`/${'a/'.repeat(600)}x.png`]).length, 1);
});

test('normalizeGalleryContentText 限制组图描述 1000 字（按码点）', () => {
  assert.equal(normalizeGalleryContentText('  描述文字  '), '描述文字');
  assert.equal(normalizeGalleryContentText(''), '');
  assert.equal(normalizeGalleryContentText('字'.repeat(GALLERY_CONTENT_MAX)).length, 1000);
  assert.throws(
    () => normalizeGalleryContentText('字'.repeat(GALLERY_CONTENT_MAX + 1)),
    /最多 1000 字/,
  );
  // 表情占两个 UTF-16 单元但只算一个字。
  assert.equal(normalizeGalleryContentText('😀'.repeat(1000)).length, 2000);
});

test('normalizeCategoryId / allowCopy / declareOriginal', () => {
  assert.equal(normalizeCategoryId(undefined), null);
  assert.equal(normalizeCategoryId(''), null);
  assert.equal(normalizeCategoryId(null), null);
  assert.equal(normalizeCategoryId(12), 12);
  assert.equal(normalizeCategoryId('12'), 12);
  for (const bad of [0, -1, 1.5, 'x', '0', true, {}]) {
    assert.throws(() => normalizeCategoryId(bad), /正整数/);
  }
  assert.equal(normalizeAllowCopy(undefined), true);
  assert.equal(normalizeAllowCopy(true), true);
  assert.equal(normalizeAllowCopy(false), false);
  assert.equal(normalizeAllowCopy('false'), false);
  assert.throws(() => normalizeAllowCopy('maybe'), /布尔/);
  assert.equal(normalizeDeclareOriginal(undefined), false);
  assert.equal(normalizeDeclareOriginal(true), true);
  assert.equal(normalizeDeclareOriginal('true'), true);
  assert.throws(() => normalizeDeclareOriginal('yes'), /布尔/);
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

test('redactSecrets：抹掉完整 token 与类 JWT，不误伤普通文字', async () => {
  const { redactSecrets } = await import('../src/lib.mjs');
  const token = 'mock.member.token.value';
  assert.equal(
    redactSecrets(`上游回显 ${token} 与 eyJhbGciOiJub25lIn0.eyJleHAiOjF9.sig1 结束`, [token]),
    '上游回显 [REDACTED] 与 [REDACTED] 结束',
  );
  assert.equal(redactSecrets('普通错误文案', [token]), '普通错误文案');
  assert.equal(redactSecrets('短 token abc 不替换', ['abc']), '短 token abc 不替换');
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

test('validatePostInput：组图（图文 + images）走纯文本描述，cover 可选', () => {
  const gallery = {
    postType: '图文',
    title: ' 标题 ',
    summary: ' 简介 ',
    contentHtml: '',
    contentText: ' 纯文本描述 #话题 ',
    hasImages: true,
    coverImg: '',
    videoUrl: '',
    videoWidth: undefined,
    videoHeight: undefined,
  };
  assert.deepEqual(validatePostInput(gallery), {
    postType: '图文',
    mode: MODE_GALLERY,
    title: '标题',
    summary: '简介',
    contentHtml: '',
    contentText: '纯文本描述 #话题',
    coverImg: '',
    videoUrl: '',
  });
  // 组图可以完全没有正文（只有图）。
  assert.equal(validatePostInput({ ...gallery, contentText: '' }).contentText, '');
  assert.throws(() => validatePostInput({ ...gallery, title: ' ' }), /缺少帖子标题/);
  assert.throws(() => validatePostInput({ ...gallery, title: 'x'.repeat(256) }), /最多 255/);
  assert.throws(
    () => validatePostInput({ ...gallery, summary: 'x'.repeat(SUMMARY_MAX + 1) }),
    /最多 500/,
  );
  assert.throws(
    () => validatePostInput({ ...gallery, contentText: '字'.repeat(1001) }),
    /最多 1000 字/,
  );
  assert.throws(() => validatePostInput({ ...gallery, contentHtml: '<p>x</p>' }), /只能传一个/);
  assert.throws(
    () => validatePostInput({ ...gallery, videoUrl: 'https://cdn.example/a.mp4' }),
    /图文帖不能带 video_url/,
  );
  // 组图帖正文只支持纯文本：content_html 富文本入口已被移除（会与组图重复展示）。
  assert.throws(
    () => validatePostInput({ ...gallery, contentText: '', contentHtml: ' <p>富文本</p> ' }),
    (error) => error.code === 'CONTENT_HTML_NOT_ALLOWED' && /只支持纯文本/.test(error.message),
  );
});

test('validatePostInput：写长文（图文 + 只有文字）要求正文且不支持插图', () => {
  const longform = {
    postType: '图文',
    title: '长文标题',
    summary: '',
    contentHtml: '<p>正文</p>',
    contentText: '',
    hasImages: false,
    coverImg: '',
    videoUrl: '',
  };
  const result = validatePostInput(longform);
  assert.equal(result.mode, MODE_LONGFORM);
  assert.equal(result.contentHtml, '<p>正文</p>');
  assert.equal(result.coverImg, '');
  assert.throws(
    () => validatePostInput({ ...longform, contentHtml: '', contentText: '' }),
    /缺少正文/,
  );
  // contentText（Markdown 原文）不参与长文校验：调用方先把 Markdown 转成 contentHtml 再校验。
  assert.equal(
    validatePostInput({ ...longform, contentHtml: '', contentText: 'md 原文' }).mode,
    MODE_LONGFORM,
  );
  assert.throws(
    () => validatePostInput({ ...longform, contentHtml: '<p></p>' }),
    /没有可发布的内容/,
  );
  assert.throws(
    () => validatePostInput({ ...longform, contentHtml: '<p><img src="https://cdn/a.png"></p>' }),
    /不支持插图/,
  );
});

test('validatePostInput enforces the video post shape', () => {
  const video = {
    postType: '视频',
    title: '视频标题',
    summary: '说明',
    contentHtml: '',
    contentText: '',
    hasImages: false,
    coverImg: 'https://cdn.example/cover.png',
    videoUrl: '/tmp/a.mp4',
    videoWidth: 1920,
    videoHeight: 1080,
  };
  const result = validatePostInput(video);
  assert.equal(result.mode, MODE_VIDEO);
  assert.equal(result.videoWidth, 1920);
  assert.equal(result.videoHeight, 1080);
  assert.equal(result.videoUrl, '/tmp/a.mp4');
  assert.throws(() => validatePostInput({ ...video, contentHtml: '<p>x</p>' }), /不需要正文/);
  assert.throws(() => validatePostInput({ ...video, contentText: '正文' }), /不需要正文/);
  assert.throws(() => validatePostInput({ ...video, hasImages: true }), /不要传 images/);
  assert.throws(() => validatePostInput({ ...video, videoUrl: '' }), /必须提供 video_url/);
  assert.throws(() => validatePostInput({ ...video, videoWidth: undefined }), /video_width/);
  assert.throws(() => validatePostInput({ ...video, videoHeight: 0 }), /video_width/);
  assert.throws(() => validatePostInput({ ...video, coverImg: '' }), /必须提供封面图/);
});

test('buildSubmitPayload 对齐 PostSaveDto：无 tagIds / userId，带 images / publishExt / 类别与声明', () => {
  assert.deepEqual(
    buildSubmitPayload({
      postType: '图文',
      site: '市集',
      title: '标题',
      summary: '简介',
      coverImg: 'https://cdn/x.webp',
      content: '纯文本描述',
      images: ['https://cdn/1.png', 'https://cdn/2.png'],
      categoryId: 7,
      declareOriginal: true,
      allowCopy: false,
      publishExt: '{"v":1,"source":"desktop-gallery"}',
      demands: [{ img: 'https://cdn/d.png', amount: 100, name: 'n', description: 'd', sort: 0 }],
    }),
    {
      postType: 1,
      publishSite: 2,
      title: '标题',
      summary: '简介',
      content: '纯文本描述',
      demands: [{ img: 'https://cdn/d.png', amount: 100, name: 'n', description: 'd', sort: 0 }],
      declareOriginal: true,
      allowCopy: false,
      coverImg: 'https://cdn/x.webp',
      images: ['https://cdn/1.png', 'https://cdn/2.png'],
      categoryId: 7,
      publishExt: '{"v":1,"source":"desktop-gallery"}',
    },
  );
  const video = buildSubmitPayload({
    postType: '视频',
    site: '首页',
    title: 't',
    summary: '',
    coverImg: 'https://cdn/c.png',
    content: '',
    videoUrl: 'https://cdn/v.mp4',
    videoWidth: 1280,
    videoHeight: 720,
  });
  assert.equal(video.postType, 2);
  assert.equal(video.publishSite, 1);
  assert.equal(video.videoUrl, 'https://cdn/v.mp4');
  assert.equal(video.videoWidth, 1280);
  assert.equal(video.videoHeight, 720);
  assert.equal(video.declareOriginal, false);
  assert.equal(video.allowCopy, true);
  assert.equal('userId' in video, false);
  assert.equal('tagIds' in video, false);
  assert.equal('images' in video, false);
  assert.equal('categoryId' in video, false);
  assert.equal('publishExt' in video, false);
  const minimal = buildSubmitPayload({
    postType: '图文',
    site: '首页',
    title: 't',
    summary: '',
    content: '长文纯文本',
    images: ['https://cdn/1.png'],
  });
  assert.equal('coverImg' in minimal, false);
  assert.equal('videoUrl' in minimal, false);
  assert.equal(minimal.allowCopy, true);
});

test('normalizeDraftId accepts positive ids only', () => {
  assert.equal(normalizeDraftId(undefined), null);
  assert.equal(normalizeDraftId(''), null);
  assert.equal(normalizeDraftId(12), 12);
  assert.equal(normalizeDraftId('12'), 12);
  assert.throws(() => normalizeDraftId(0), /正整数/);
  assert.throws(() => normalizeDraftId(-1), /正整数/);
  assert.throws(() => normalizeDraftId('x'), /正整数/);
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

test('mapSubmissionRow 归一后端行字段（含 images / 原创 / 类别 / 话题），空 rejectReason 变 null', () => {
  const row = {
    id: 105,
    postType: 1,
    publishSite: 1,
    title: ' 标题 ',
    summary: ' 简介 ',
    coverImg: 'https://cdn.example/cover.png',
    images: ['https://cdn.example/1.png', 'https://cdn.example/2.png'],
    videoUrl: null,
    tagNames: '多组学,转录调控',
    categoryId: 12,
    categoryName: '科研方法',
    topics: [{ id: 3, name: '多组学' }],
    original: true,
    originalFlag: 1,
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
    images: ['https://cdn.example/1.png', 'https://cdn.example/2.png'],
    original: true,
    originalFlag: 1,
    categoryId: 12,
    categoryName: '科研方法',
    topics: [{ id: 3, name: '多组学' }],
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
    images: null,
    categoryId: 0,
    categoryName: null,
    topics: 'x',
    original: false,
    originalFlag: 0,
  });
  assert.equal(failed.status, 'failed');
  assert.equal(failed.postType, '视频');
  assert.equal(failed.site, '市集');
  assert.equal(failed.rejectReason, '内容包含违规词');
  assert.equal(failed.rePublishable, true);
  assert.equal(failed.videoUrl, 'https://cdn.example/v.mp4');
  assert.deepEqual(failed.images, []);
  assert.equal(failed.categoryId, null);
  assert.equal(failed.categoryName, '');
  assert.deepEqual(failed.topics, []);
  assert.equal(failed.original, false);
  assert.equal(failed.originalFlag, 0);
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
  assert.deepEqual(sparse.images, []);
  assert.equal(mapSubmissionRow(null), null);
  assert.equal(mapSubmissionRow('x'), null);
  assert.deepEqual(
    mapSubmissionList([row, null, 5]).map((item) => item.id),
    [105],
  );
  assert.deepEqual(mapSubmissionList('x'), []);
});

test('compactSubmissionRow 把 images 折叠成 imageCount（列表输出控长）', () => {
  const row = mapSubmissionRow({
    id: 1,
    postType: 1,
    publishSite: 1,
    title: 't',
    images: ['https://cdn/a.png', 'https://cdn/b.png'],
  });
  const compact = compactSubmissionRow(row);
  assert.equal('images' in compact, false);
  assert.equal(compact.imageCount, 2);
  assert.equal(compact.id, 1);
  assert.deepEqual(compact.topics, []);
  assert.equal(compact.original, false);
  assert.equal(compact.categoryId, null);
});

test('localPathFromSrc handles common cover inputs', () => {
  assert.equal(localPathFromSrc('file:///tmp/a%20b.png'), '/tmp/a b.png');
  assert.equal(localPathFromSrc('C:\\images\\a.png'), 'C:\\images\\a.png');
  // marked 会把 Windows 反斜杠编码成 %5C。
  assert.equal(localPathFromSrc('C:%5Cimages%5Ca.png'), 'C:\\images\\a.png');
  assert.equal(localPathFromSrc('relative/a.png'), null);
});

// --- 长文排版（官方版式口径） -------------------------------------------------

test('parseHtml 解析 sanitize 后的规范 HTML 并还原实体', () => {
  const tree = parseHtml('<h2>标题 &amp; 副标</h2><p>正文<strong>粗</strong><br>换行</p>');
  assert.equal(tree.children.length, 2);
  const h2 = tree.children[0];
  assert.equal(h2.tag, 'h2');
  assert.equal(h2.children[0].text, '标题 & 副标');
  const p = tree.children[1];
  assert.equal(p.children[1].tag, 'strong');
  assert.equal(p.children[2].tag, 'br');
  assert.equal(escapeHtml('<a href="x">&'), '&lt;a href=&quot;x&quot;&gt;&amp;');
});

test('版面常量与官方 LongformPages.module.css 对齐', () => {
  assert.equal(LONGFORM_PAGE_WIDTH, 375);
  assert.equal(LONGFORM_PAGE_HEIGHT, 500);
  assert.equal(LONGFORM_CONTENT_WIDTH, 375 - 24 * 2);
  // 500 - 上 28 - 页脚 46（页脚 30 + 下边距 16）= 426
  assert.equal(LONGFORM_CONTENT_HEIGHT, 426);
  assert.equal(LONGFORM_MAX_IMAGES, 54);
});

test('layoutLongformDocument：第 1 页封面 + 正文页，页脚有页码与「作者 · 标题」', () => {
  const html = '<h1>第一章</h1><p>这是一段正文。</p>';
  const layout = layoutLongformDocument({
    title: '长文标题',
    contentHtml: html,
    summary: '摘要文字',
    author: '研究员',
    dateText: '2027-01-01',
  });
  assert.equal(layout.totalPages, 2);
  assert.equal(layout.contentPages, 1);
  assert.equal(layout.overflowBlocks, 0);
  const cover = layout.pages[0];
  assert.equal(cover.role, 'cover');
  assert.equal(cover.html.includes('长文标题'), true);
  assert.equal(cover.html.includes('摘要文字'), true);
  assert.equal(cover.html.includes('LONGFORM · 长文'), true);
  assert.equal(cover.html.includes('研究员'), true);
  assert.equal(cover.html.includes('2027-01-01'), true);
  assert.equal(cover.html.includes('width:375px;height:500px'), true);
  const content = layout.pages[1];
  assert.equal(content.role, 'content');
  assert.equal(content.html.includes('<h1 style="margin:'), true);
  assert.equal(content.html.includes('<p style="margin:'), true);
  assert.equal(content.html.includes('研究员 · 长文标题'), true);
  assert.equal(content.html.includes('2/2'), true);
  assert.equal(content.html.includes('pageInner prose'), true);
});

test('layoutLongformDocument：长正文跨页、标题与下一块同页', () => {
  const paragraph = '字'.repeat(120);
  const html = `<p>${paragraph}</p><h2>小标题</h2><p>${paragraph}</p>`;
  const layout = layoutLongformDocument({ title: 'T', contentHtml: html });
  assert.ok(layout.totalPages >= 2, `pages=${layout.totalPages}`);
  assert.equal(layout.pages[1].html.includes('<h2'), true);
  const pagesHtml = layout.pages.slice(1).map((page) => page.html);
  // 小标题后面的段落不会孤立在下一页开头（keepWithNext 预留 48px）。
  const headingPage = pagesHtml.find((page) => page.includes('<h2'));
  assert.ok(headingPage !== undefined);
  assert.equal(headingPage.includes('<h2') && headingPage.includes('字'), true);
  // 每页都有页码 n/total。
  layout.pages.slice(1).forEach((page, index) => {
    assert.equal(page.html.includes(`${index + 2}/${layout.totalPages}`), true);
  });
});

test('paginateLongformPieces：拆页、不可拆块独立缩放与溢出计数', () => {
  const piece = (height, extra = {}) => ({ html: '<p>x</p>', height, ...extra });
  // 每片 200 高、页高 420：两片一页，第三片新开一页。
  const flow = paginateLongformPieces(
    [
      piece(200, { breakable: true }),
      piece(200, { breakable: true }),
      piece(200, { breakable: true }),
    ],
    { contentHeight: 420 },
  );
  assert.equal(flow.totalPages, 2);
  assert.equal(flow.pages[0].fragments.length, 2);
  assert.equal(flow.pages[1].fragments.length, 1);

  // 不可拆块高于一页：独占一页并按比例缩小（下限 0.5）。
  const big = paginateLongformPieces(
    [piece(500, { breakable: false }), piece(100, { breakable: false })],
    { contentHeight: 400 },
  );
  assert.equal(big.totalPages, 2);
  assert.equal(Number((400 / 500).toFixed(2)), 0.8);
  assert.ok(Math.abs(big.pages[0].fragments[0].scale - 0.8) < 1e-9);
  assert.equal(big.overflowBlocks, 0);

  // 超高块缩到下限 0.5 仍放不下 → 计入 overflowBlocks。
  const huge = paginateLongformPieces([piece(1200, { breakable: false })], { contentHeight: 400 });
  assert.equal(huge.pages[0].fragments[0].scale, 0.5);
  assert.equal(huge.overflowBlocks, 1);

  // 标题（keepWithNext）放不下「标题 + 预留 48px」时另起一页。
  const keep = paginateLongformPieces(
    [
      piece(300, { breakable: false }),
      piece(80, { breakable: false, keepWithNext: true }),
      piece(100, { breakable: false }),
    ],
    { contentHeight: 420 },
  );
  assert.equal(keep.totalPages, 2);
  assert.equal(keep.pages[0].fragments.length, 1);
});

test('htmlToPlainText：块级换行、列表 - 、表格制表符、代码块原样', () => {
  const html =
    '<h1>标题</h1><p>第一段<strong>重点</strong></p><ul><li>甲</li><li>乙</li></ul>' +
    '<blockquote><p>引用</p></blockquote><pre><code>line1\n  line2</code></pre>' +
    '<table><thead><tr><th>A</th><th>B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>';
  assert.equal(
    htmlToPlainText(html),
    '标题\n第一段重点\n- 甲\n- 乙\n引用\nline1\n  line2\nA\tB\n1\t2',
  );
  assert.equal(htmlToPlainText(''), '');
});

test('deriveLongformSummary 取前 120 字并压平空白', () => {
  assert.equal(deriveLongformSummary('  多行\n文本  '), '多行 文本');
  const long = deriveLongformSummary('字'.repeat(200));
  assert.equal(Array.from(long).length, 121);
  assert.equal(long.endsWith('…'), true);
  assert.equal(deriveLongformSummary(''), '');
});

test('serializeLongformPublishExt：结构与 20000 字符裁剪顺序', () => {
  const base = {
    categoryId: 12,
    declareOriginal: true,
    allowCopy: false,
    summary: '摘要',
    rawText: '<p>正文</p>',
  };
  const parsed = JSON.parse(serializeLongformPublishExt(base));
  assert.deepEqual(parsed, {
    v: 1,
    source: 'desktop-longform',
    categoryId: 12,
    declareOriginal: true,
    allowCopy: false,
    summary: '摘要',
    longform: {
      templateId: 'clear',
      paletteId: 'white',
      fontId: 'sans',
      titleColor: '',
      coverMode: 'template',
      rawText: '<p>正文</p>',
    },
  });
  assert.equal(parsed.longform.rawTextOmitted, undefined);

  // 1) 超过 20000：先丢 rawText（置 rawTextOmitted）。
  const big = serializeLongformPublishExt({ ...base, rawText: `<p>${'字'.repeat(25000)}</p>` });
  assert.ok(big.length <= 20000);
  const bigParsed = JSON.parse(big);
  assert.equal(bigParsed.longform.rawText, '');
  assert.equal(bigParsed.longform.rawTextOmitted, true);
  assert.equal(bigParsed.summary, '摘要');

  // 2) 再丢 summary（summary 本身超长时）。
  const bigSummary = serializeLongformPublishExt({
    ...base,
    summary: '字'.repeat(25000),
    allowCopy: true,
  });
  const bigSummaryParsed = JSON.parse(bigSummary);
  assert.equal(bigSummaryParsed.summary, '');
  assert.equal(bigSummaryParsed.longform.rawTextOmitted, true);

  // 自定义封面：coverMode=custom + customCover{url, crop}。
  const custom = JSON.parse(
    serializeLongformPublishExt({
      ...base,
      coverMode: 'custom',
      customCover: { url: 'https://cdn/cover.png' },
    }),
  );
  assert.equal(custom.longform.coverMode, 'custom');
  assert.deepEqual(custom.longform.customCover, {
    url: 'https://cdn/cover.png',
    crop: { ratio: '3:4', zoom: 1, offsetX: 0, offsetY: 0 },
  });
});

test('serializeGalleryPublishExt：desktop-gallery 结构与裁剪', () => {
  const parsed = JSON.parse(
    serializeGalleryPublishExt({
      categoryId: 3,
      declareOriginal: false,
      allowCopy: true,
      content: '纯文本描述',
      summary: '',
      images: ['https://cdn/1.png', 'https://cdn/2.png'],
    }),
  );
  assert.deepEqual(parsed, {
    v: 1,
    source: 'desktop-gallery',
    activeIndex: 0,
    categoryId: 3,
    declareOriginal: false,
    content: '纯文本描述',
    images: ['https://cdn/1.png', 'https://cdn/2.png'],
  });
  const withSummary = JSON.parse(
    serializeGalleryPublishExt({
      categoryId: null,
      declareOriginal: true,
      allowCopy: false,
      content: 'x',
      summary: '摘要',
      images: [],
    }),
  );
  assert.equal(withSummary.summary, '摘要');
  assert.equal(withSummary.allowCopy, false);
  assert.equal('images' in withSummary, false);
  const huge = serializeGalleryPublishExt({
    categoryId: null,
    declareOriginal: false,
    allowCopy: true,
    content: '字'.repeat(25000),
    summary: '摘要',
    images: ['https://cdn/1.png'],
  });
  assert.ok(huge.length <= 20000);
  const hugeParsed = JSON.parse(huge);
  assert.equal('images' in hugeParsed, false);
  assert.equal('content' in hugeParsed, false);
  assert.equal(hugeParsed.summary, '摘要');
});

test('封面页 HTML：clear 模板与自定义封面页', () => {
  const cover = coverPageHtml({ title: '标题<>&', summary: '摘要', author: '', dateText: '' });
  assert.equal(cover.includes('标题&lt;&gt;&amp;'), true);
  assert.equal(cover.includes('clearAccent'), true);
  assert.equal(cover.includes('<p class="clearSummary">摘要</p>'), true);
  // 空作者输出空 span、空日期不输出；空摘要不输出摘要节点。
  assert.equal(cover.includes('<span></span>'), true);
  assert.equal(cover.includes('coverFooter"><span></span></div>'), true);
  const bare = coverPageHtml({ title: '', summary: '', author: '研究员', dateText: '' });
  assert.equal(bare.includes('未命名文章'), true);
  assert.equal(bare.includes('<p class="clearSummary">'), false);
  assert.equal(bare.includes('<span>研究员</span>'), true);
  const custom = customCoverPageHtml('data:image/png;base64,AAAA');
  assert.equal(custom.includes('customCoverImage'), true);
  assert.equal(custom.includes('data:image/png;base64,AAAA'), true);
});
