import assert from 'node:assert/strict';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  analyzeImages,
  contrastRatioForTesting,
  replaceImageSrcs,
  validateArticleMeta,
  validateHtml,
} from '../src/html.mjs';
import { loadImageSource } from '../src/images.mjs';
import {
  describeWechatError,
  extractWhitelistIp,
  maskAppId,
  redactSecrets,
  ToolError,
} from '../src/lib.mjs';
import { TokenStore } from '../src/session.mjs';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);
const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

const GOOD_HTML = `<section style="font-size:16px; line-height:1.75; letter-spacing:0.5px;">
  <section style="margin:32px 0 16px; padding-left:12px; border-left:4px solid #2563eb; font-size:20px; font-weight:700; line-height:1.4;">一、章节标题</section>
  <p style="margin:0 0 16px;">普通正文段落，这里有<strong style="color:#2563eb; font-weight:700;">重点强调</strong>。</p>
  <section style="margin:20px 0; padding:12px 16px; border-left:3px solid #0f766e; background-color:rgba(15,118,110,0.08); border-radius:6px; font-size:15px; line-height:1.7;">引用内容</section>
  <section style="margin:20px 0; padding:14px 16px; background-color:#1e293b; border-radius:8px;"><pre style="margin:0; white-space:pre-wrap; font-family:Menlo,Consolas,monospace; font-size:13px; line-height:1.6; color:#e2e8f0;"><code>const a = 1;</code></pre></section>
  <p style="margin:6px 0 18px; text-align:center; font-size:13px; line-height:1.6; color:#6b7280;">图注</p>
  <img src="/tmp/a.png" alt="图" style="display:block; max-width:100%; margin:16px auto; border-radius:8px;">
</section>`;

test('validateHtml: 合格 HTML 通过且无警告', () => {
  const result = validateHtml(GOOD_HTML);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.ok(result.stats.inlineStyleCount >= 6);
  assert.ok(result.colors.some((item) => item.color === '#2563eb' && item.light >= 3 && item.dark >= 3));
});

test('validateHtml: class 属性 / <style> / 外链 CSS / 脚本 / 事件属性 / javascript: 都是 error', () => {
  const result = validateHtml(
    '<section style="font-size:16px;"><p class="x" style="margin:0">a</p><style>p{color:red}</style><link rel="stylesheet" href="x.css"><script>alert(1)</script><p onclick="x()" style="margin:0">b</p><a href="javascript:void(0)">c</a><iframe src="x"></iframe></section>',
  );
  assert.equal(result.ok, false);
  const codes = new Set(result.errors.map((item) => item.code));
  for (const code of [
    'class_attribute',
    'style_tag',
    'external_stylesheet',
    'script_tag',
    'event_handler',
    'javascript_url',
    'active_content_tag',
  ]) {
    assert.ok(codes.has(code), `缺少错误码 ${code}`);
  }
});

test('validateHtml: Markdown 与纯文本被拒绝，且能区分 markdown_detected', () => {
  const markdown = validateHtml('# 标题\n\n这是 **正文**，\n\n```js\nconst a = 1;\n```');
  assert.equal(markdown.ok, false);
  const codes = new Set(markdown.errors.map((item) => item.code));
  assert.ok(codes.has('not_html'));
  assert.ok(codes.has('markdown_detected'));

  const plain = validateHtml('只是纯文本，没有任何标签');
  assert.equal(plain.ok, false);
  assert.deepEqual(plain.errors.map((item) => item.code), ['not_html']);
});

test('validateHtml: 空正文与超长正文被拒绝', () => {
  assert.equal(validateHtml('').ok, false);
  assert.equal(validateHtml('   ').ok, false);
  const long = validateHtml(`<section style="font-size:16px;">${'字'.repeat(20001)}</section>`);
  assert.ok(long.errors.some((item) => item.code === 'content_too_long'));
});

test('validateHtml: 无内联样式给出 warning；主体容器 / 普通段落设色是 error', () => {
  const noStyle = validateHtml('<section><p>没有样式</p></section>');
  assert.ok(noStyle.warnings.some((item) => item.code === 'no_inline_style'));

  const bodyColor = validateHtml(
    '<section style="font-size:16px; color:#333333; line-height:1.75;"><p style="margin:0;">正文</p></section>',
  );
  assert.equal(bodyColor.ok, false);
  assert.ok(bodyColor.errors.some((item) => item.code === 'body_color_set'));
  assert.equal(bodyColor.warnings.some((item) => item.code === 'body_color_set'), false);
  assert.ok(bodyColor.warnings.some((item) => item.code === 'low_contrast'));

  const pColor = validateHtml(
    '<section style="font-size:16px;"><p style="margin:0; color:#2563eb;">整段设色</p></section>',
  );
  assert.equal(pColor.ok, false);
  assert.ok(pColor.errors.some((item) => item.code === 'body_text_color'));
  assert.equal(pColor.warnings.some((item) => item.code === 'body_text_color'), false);
});

test('validateHtml: 主体设色 error 不误伤自定义美化（加粗标题 / 强调 span / 深色块自带背景）', () => {
  const result = validateHtml(
    '<section style="font-size:16px; line-height:1.75;">' +
      '<p style="margin:0 0 16px; font-weight:700; color:#2563eb;">加粗设色的小标题</p>' +
      '<p style="margin:0 0 16px;">正文<span style="color:#0f766e; font-weight:600;">关键词强调</span></p>' +
      '<section style="background-color:#1e293b; color:#e2e8f0; padding:12px;"><pre style="margin:0;">code</pre></section>' +
      '<p style="margin:6px 0 18px; text-align:center; font-size:13px; color:#6b7280;">图注</p>' +
      '</section>',
  );
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.deepEqual(result.errors, []);
});

test('validateHtml: 颜色对比度检查（亮 / 暗双背景）', () => {
  const low = validateHtml(
    '<section style="font-size:16px;"><p style="margin:0;">文字<span style="color:#bbbbbb;">浅灰</span></p></section>',
  );
  assert.ok(low.warnings.some((item) => item.code === 'low_contrast'));
  const entry = low.colors.find((item) => item.color === '#bbbbbb');
  assert.ok(entry.light < 3 && entry.dark > 3);

  const ok = validateHtml(
    '<section style="font-size:16px;"><p style="margin:0;">文字<strong style="color:#2563eb;">蓝</strong></p></section>',
  );
  assert.equal(ok.warnings.some((item) => item.code.startsWith('low_contrast')), false);

  const pureWhite = validateHtml(
    '<section style="font-size:16px;"><p style="margin:0;"><span style="color:#fff;">白字</span></p></section>',
  );
  assert.ok(pureWhite.warnings.some((item) => item.code === 'low_contrast'));
  assert.ok(pureWhite.warnings.some((item) => item.code === 'extreme_color'));

  // 自带深色背景 + 浅色文字：按自身背景计算，不误报
  const codeBlock = validateHtml(
    '<section style="font-size:16px;"><section style="background-color:#1e293b; color:#e2e8f0;"><pre style="margin:0;">code</pre></section></section>',
  );
  assert.equal(codeBlock.warnings.some((item) => item.code.startsWith('low_contrast')), false);
  assert.equal(contrastRatioForTesting('#2563eb', '#ffffff'), 5.17);
});

test('validateHtml: 固定纯白背景给出暗色模式风险 warning', () => {
  const result = validateHtml(
    '<section style="font-size:16px;"><section style="background-color:#ffffff;"><p style="margin:0;">内容</p></section></section>',
  );
  assert.ok(result.warnings.some((item) => item.code === 'white_background_risk'));
});

test('validateArticleMeta: 标题 / 作者 / 摘要长度与原文链接', () => {
  const ok = validateArticleMeta({
    title: '标'.repeat(32),
    author: '作'.repeat(16),
    digest: '摘'.repeat(120),
    contentSourceUrl: 'https://example.com/a',
    requireTitle: true,
  });
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.warnings, []);

  const bad = validateArticleMeta({
    title: '标'.repeat(33),
    author: '作'.repeat(17),
    digest: '摘'.repeat(121),
    contentSourceUrl: 'ftp://x',
    requireTitle: true,
  });
  const codes = new Set(bad.errors.map((item) => item.code));
  assert.ok(codes.has('title_too_long'));
  assert.ok(codes.has('author_too_long'));
  assert.ok(codes.has('digest_too_long'));
  assert.ok(codes.has('invalid_source_url'));

  const missing = validateArticleMeta({ requireTitle: true });
  assert.ok(missing.errors.some((item) => item.code === 'title_required'));
  const noDigest = validateArticleMeta({ title: '标题' });
  assert.ok(noDigest.warnings.some((item) => item.code === 'digest_auto'));
});

test('analyzeImages / replaceImageSrcs：分类与只替换目标 img 的 src', () => {
  const html =
    '<p style="margin:0;">文字</p><img src="/abs/a.png" alt="a" style="max-width:100%"><img src="data:image/png;base64,AAAA" alt="b"><img src="https://example.com/x.png"><img src="rel/x.png"><img alt="no-src">';
  const images = analyzeImages(html);
  assert.deepEqual(
    images.map((item) => item.srcType),
    ['local', 'data', 'remote', 'relative', 'missing'],
  );
  const replaced = replaceImageSrcs(html, new Map([['/abs/a.png', 'http://mmbiz.qpic.cn/a']]));
  assert.ok(replaced.includes('src="http://mmbiz.qpic.cn/a"'));
  assert.ok(!replaced.includes('/abs/a.png'));
  assert.ok(replaced.includes('src="data:image/png;base64,AAAA"'));
  assert.ok(replaced.includes('<p style="margin:0;">文字</p>'));
});

test('loadImageSource: 本机路径 / data URI / 格式 / 大小 / 远程与相对路径拒绝', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wechat-mp-img-'));
  try {
    const pngPath = path.join(dir, 'a.png');
    const gifPath = path.join(dir, 'a.gif');
    const bigPath = path.join(dir, 'big.png');
    await writeFile(pngPath, PNG_1X1);
    await writeFile(gifPath, GIF_1X1);
    await writeFile(bigPath, Buffer.concat([PNG_1X1, Buffer.alloc(1024 * 1024)]));

    const loaded = await loadImageSource(pngPath, { kind: 'content' });
    assert.equal(loaded.mime, 'image/png');
    assert.equal(loaded.bytes, PNG_1X1.length);

    const fromData = await loadImageSource(
      `data:image/png;base64,${PNG_1X1.toString('base64')}`,
      { kind: 'cover' },
    );
    assert.equal(fromData.mime, 'image/png');

    await assert.rejects(
      () => loadImageSource(gifPath, { kind: 'content' }),
      (error) => error instanceof ToolError && error.code === 'IMAGE_FORMAT',
    );
    const gifCover = await loadImageSource(gifPath, { kind: 'cover' });
    assert.equal(gifCover.mime, 'image/gif');

    await assert.rejects(
      () => loadImageSource(bigPath, { kind: 'content' }),
      (error) => error instanceof ToolError && error.code === 'IMAGE_TOO_LARGE',
    );
    await assert.rejects(
      () => loadImageSource('https://example.com/a.png', { kind: 'content' }),
      (error) => error instanceof ToolError && error.code === 'REMOTE_IMAGE_UNSUPPORTED',
    );
    await assert.rejects(
      () => loadImageSource('relative/a.png', { kind: 'content' }),
      (error) => error instanceof ToolError && error.code === 'IMAGE_PATH',
    );
    await assert.rejects(
      () => loadImageSource(path.join(dir, 'missing.png'), { kind: 'content' }),
      (error) => error instanceof ToolError && error.code === 'IMAGE_NOT_FOUND',
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('敏感信息脱敏与微信错误码解释', () => {
  assert.equal(maskAppId('wx1234567890abcdef'), 'wx12****cdef');
  assert.equal(redactSecrets('secret=abc123 token=xyztoken', ['abc123', 'xyztoken']), 'secret=[REDACTED] token=[REDACTED]');
  assert.equal(
    extractWhitelistIp('invalid ip 8.149.12.34 ipv6 ::ffff:8.149.12.34, not in whitelist'),
    '8.149.12.34',
  );
  const ipError = describeWechatError(40164, 'invalid ip 1.2.3.4, not in whitelist');
  assert.equal(ipError.ip, '1.2.3.4');
  assert.equal(ipError.hint, 'IP_WHITELIST');
  assert.ok(ipError.message.includes('IP 白名单'));
  assert.ok(describeWechatError(48001).message.includes('2025 年 7 月'));
  assert.ok(describeWechatError(40125).message.includes('AppSecret'));
  assert.ok(describeWechatError(40009).message.includes('1MB'));
});

test('TokenStore: 按 AppID 分文件隔离、0600 权限、清缓存', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'wechat-mp-store-'));
  try {
    const store = new TokenStore({ dir });
    await store.save('wx1111111111111111', { accessToken: 'token-a', expiresAt: Date.now() + 600000 });
    await store.save('wx2222222222222222', { accessToken: 'token-b', expiresAt: Date.now() + 600000 });
    const a = await store.load('wx1111111111111111');
    const b = await store.load('wx2222222222222222');
    assert.equal(a.accessToken, 'token-a');
    assert.equal(b.accessToken, 'token-b');
    if (process.platform !== 'win32') {
      const info = await stat(path.join(dir, `token-${await hashPrefix('wx1111111111111111')}.json`));
      assert.equal(info.mode & 0o777, 0o600);
    }
    assert.equal(await store.clear('wx1111111111111111'), true);
    assert.equal(await store.load('wx1111111111111111'), null);
    assert.notEqual(await store.load('wx2222222222222222'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function hashPrefix(value) {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(value).digest('hex').slice(0, 24);
}
