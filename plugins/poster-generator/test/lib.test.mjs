import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CONTENT_MAX,
  FIELD_GUIDE,
  REFERENCE_MAX_BYTES,
  REQUIREMENT_MAX,
  SIZE_PRESETS,
  STYLE_MAX,
  TITLE_MAX,
  ToolError,
  clampText,
  configuredEmail,
  generationError,
  jwtExpiryMs,
  maskEmail,
  mimeForExtension,
  normalizeEmail,
  normalizeSizePreset,
  posterError,
  safeFileStem,
  sizePresetInfo,
  sniffImageExtension,
  stageLabel,
  validateGenerationInput,
} from '../src/lib.mjs';

test('normalizeEmail lowercases and validates the login email', () => {
  assert.equal(normalizeEmail(' User@Example.COM '), 'user@example.com');
  assert.equal(configuredEmail('User@Example.COM'), 'user@example.com');
  assert.equal(configuredEmail('not-an-email'), '');
  assert.equal(maskEmail('user@example.com'), 'us***@example.com');
  assert.equal(maskEmail('a@b.co'), 'a***@b.co');
  assert.equal(maskEmail(''), '');
  for (const bad of ['', 'a@b', '@example.com', 'user@', 'user example@x.com']) {
    assert.throws(() => normalizeEmail(bad), /邮箱格式/);
  }
});

test('jwtExpiryMs decodes exp without verifying the signature', () => {
  const payload = Buffer.from(JSON.stringify({ exp: 1_234_567 })).toString('base64url');
  assert.equal(jwtExpiryMs(`header.${payload}.sig`), 1_234_567_000);
  assert.equal(jwtExpiryMs('not-a-jwt'), null);
  assert.equal(jwtExpiryMs(''), null);
});

test('normalizeSizePreset accepts wire keys and common Chinese aliases', () => {
  assert.equal(normalizeSizePreset(undefined), 'xhs-vertical');
  assert.equal(normalizeSizePreset(''), 'xhs-vertical');
  assert.equal(normalizeSizePreset('3:4'), 'xhs-vertical');
  assert.equal(normalizeSizePreset('竖版'), 'xhs-vertical');
  assert.equal(normalizeSizePreset('小红书笔记'), 'xhs-note');
  assert.equal(normalizeSizePreset('1:1'), 'square-1080');
  assert.equal(normalizeSizePreset('视频封面'), 'video-cover');
  assert.equal(normalizeSizePreset('视频横版'), 'video-cover');
  assert.equal(normalizeSizePreset('4:3'), 'classic-4-3');
  assert.equal(normalizeSizePreset('横版'), 'classic-4-3');
  assert.equal(normalizeSizePreset('公众号头图'), 'wechat-cover');
  assert.throws(() => normalizeSizePreset('2:1'), /不支持的尺寸/);
});

test('sizePresetInfo returns the exact output dimensions', () => {
  assert.deepEqual(sizePresetInfo('xhs-vertical'), {
    key: 'xhs-vertical',
    label: '竖版 3:4',
    width: 1080,
    height: 1440,
    usage: '小红书 / 竖版海报（默认）',
  });
  assert.equal(sizePresetInfo('video-cover').width, 1920);
  assert.equal(sizePresetInfo('classic-4-3').height, 900);
  assert.equal(sizePresetInfo('wechat-cover').height, 383);
  assert.equal(SIZE_PRESETS.length, 6);
});

test('validateGenerationInput requires title and requirement, applies defaults', () => {
  assert.throws(() => validateGenerationInput({ requirement: '清新校园风' }), /缺少海报主题/);
  assert.throws(
    () => validateGenerationInput({ title: '开学季', requirement: '   ' }),
    /缺少补充要求/,
  );
  const value = validateGenerationInput({
    title: '  开学季读书计划  ',
    content: '正文',
    requirement: '  清新校园风，突出标题  ',
    style: '清新自然',
    size_preset: '3:4',
  });
  assert.deepEqual(value, {
    title: '开学季读书计划',
    content: '正文',
    requirement: '清新校园风，突出标题',
    style: '清新自然',
    sizePreset: 'xhs-vertical',
    purpose: '发布封面',
    referenceImage: '',
  });
});

test('validateGenerationInput accepts service field aliases', () => {
  const value = validateGenerationInput({
    theme: '主题',
    copy: '文案',
    instruction: '补充',
    sizePreset: 'video-cover',
    purpose: '视频封面',
    referenceImage: '/tmp/ref.png',
  });
  assert.equal(value.title, '主题');
  assert.equal(value.content, '文案');
  assert.equal(value.requirement, '补充');
  assert.equal(value.sizePreset, 'video-cover');
  assert.equal(value.purpose, '视频封面');
  assert.equal(value.referenceImage, '/tmp/ref.png');
});

test('validateGenerationInput falls back to aliases when the primary value is blank', () => {
  const value = validateGenerationInput({
    title: '',
    theme: '主题',
    content: '   ',
    copy: '文案',
    requirement: '',
    instruction: '补充',
    size_preset: '',
    sizePreset: 'video-cover',
    reference_image: '',
    referenceImage: '/tmp/ref.png',
  });
  assert.equal(value.title, '主题');
  assert.equal(value.content, '文案');
  assert.equal(value.requirement, '补充');
  assert.equal(value.sizePreset, 'video-cover');
  assert.equal(value.referenceImage, '/tmp/ref.png');
});

test('validateGenerationInput clamps to service limits and reports truncation', () => {
  const value = validateGenerationInput({
    title: 't'.repeat(TITLE_MAX + 10),
    content: 'c'.repeat(CONTENT_MAX + 10),
    requirement: 'r'.repeat(REQUIREMENT_MAX + 10),
    style: 's'.repeat(STYLE_MAX + 10),
  });
  assert.equal([...value.title].length, TITLE_MAX);
  assert.equal([...value.content].length, CONTENT_MAX);
  assert.equal([...value.requirement].length, REQUIREMENT_MAX);
  assert.equal([...value.style].length, STYLE_MAX);
  assert.equal(value.warnings?.length, 4);
});

test('validateGenerationInput clamps the title by UTF-16 length (emoji safe)', () => {
  const value = validateGenerationInput({
    title: '😀'.repeat(TITLE_MAX),
    requirement: '要求',
  });
  assert.ok(value.title.length <= TITLE_MAX);
  assert.equal(/[\uD800-\uDBFF]$/.test(value.title), false);
  assert.match(value.warnings?.[0] ?? '', /UTF-16/);
});

test('clampText counts Unicode code points instead of UTF-16 units', () => {
  assert.equal(clampText('😀😀😀', 2), '😀😀');
  assert.equal(clampText('  abc  ', 10), 'abc');
});

test('FIELD_GUIDE documents every generate_poster input', () => {
  assert.deepEqual(
    FIELD_GUIDE.map((field) => field.key),
    ['title', 'content', 'requirement', 'style', 'size_preset', 'purpose', 'reference_image'],
  );
  assert.equal(FIELD_GUIDE.find((field) => field.key === 'title').required, true);
  assert.equal(FIELD_GUIDE.find((field) => field.key === 'requirement').required, true);
  assert.equal(FIELD_GUIDE.find((field) => field.key === 'size_preset').default, 'xhs-vertical');
  assert.equal(REFERENCE_MAX_BYTES, 4 * 1024 * 1024);
});

test('posterError maps login / AI / export codes to actionable messages', () => {
  const invalid = posterError(401, 'invalid_credentials', 'auth');
  assert.ok(invalid instanceof ToolError);
  assert.equal(invalid.code, 'LOGIN_INVALID_CREDENTIALS');
  assert.match(invalid.message, /邮箱或密码/);

  assert.match(posterError(429, 'rate_limited', 'auth').message, /等待几分钟/);
  assert.match(posterError(403, 'account_disabled', 'auth').message, /停用/);
  assert.match(posterError(429, 'quota_exceeded', 'ai').message, /20 次/);
  assert.match(posterError(429, 'model_busy', 'ai').message, /稍后重试/);
  assert.match(posterError(503, 'llm_not_configured', 'ai').message, /暂未配置/);
  assert.match(posterError(400, 'invalid_html', 'export').message, /未通过校验/);
  assert.match(posterError(429, 'quota_exceeded', 'export').message, /导出次数/);
  assert.match(posterError(401, '', 'api').message, /登录已失效/);
  assert.match(posterError(500, '', 'api').message, /HTTP 500/);
});

test('generationError preserves the provider message', () => {
  assert.match(generationError('generation_invalid').message, /未通过校验/);
  assert.equal(generationError('').code, 'AI_FAILED');
  assert.match(generationError('AI 生成服务暂时不可用').message, /AI 生成服务暂时不可用/);
});

test('sniffImageExtension trusts file magic, not the extension', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const webp = Buffer.from([
    0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50,
  ]);
  const gif = Buffer.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
  assert.equal(sniffImageExtension(png), 'png');
  assert.equal(sniffImageExtension(jpg), 'jpg');
  assert.equal(sniffImageExtension(webp), 'webp');
  assert.equal(sniffImageExtension(gif), 'gif');
  assert.equal(sniffImageExtension(Buffer.from('not an image')), null);
  assert.equal(sniffImageExtension(Buffer.alloc(4)), null);
  assert.equal(mimeForExtension('png'), 'image/png');
  assert.equal(mimeForExtension('jpg'), 'image/jpeg');
  assert.equal(mimeForExtension('webp'), 'image/webp');
  assert.equal(mimeForExtension('gif'), 'image/gif');
});

test('safeFileStem keeps job ids path-safe', () => {
  assert.equal(safeFileStem('pjob_abc-123'), 'pjob_abc-123');
  assert.equal(safeFileStem('../../etc/passwd'), 'etc-passwd');
  assert.equal(safeFileStem('   '), 'poster');
  assert.ok(safeFileStem('x'.repeat(300)).length <= 120);
});

test('stageLabel describes every generation stage', () => {
  assert.equal(stageLabel('queued'), '排队中');
  assert.equal(stageLabel('searching'), '正在检索参考信息');
  assert.equal(stageLabel('generating'), 'AI 正在设计');
  assert.equal(stageLabel('validating'), '正在校验设计稿');
  assert.equal(stageLabel('rendering'), '正在渲染图片');
  assert.equal(stageLabel('downloading'), '正在下载图片');
  assert.equal(stageLabel('saved'), '已完成');
  assert.equal(stageLabel('failed'), '失败');
});
