import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const bridgeFile = path.join(os.tmpdir(), `pg-render-bridge-${process.pid}.json`);
process.env.POSTER_RENDER_BRIDGE_FILE = bridgeFile;

const { buildRenderHtml, renderPoster } = await import('../src/lib/render.mjs');
const { buildSavedHtml } = await import('../src/lib/fonts.js');

const base = `<!doctype html><html data-doc-version="1"><head><meta charset="utf-8"><title>t</title>
<link rel="stylesheet" href="/fonts/css?ids=noto-sans-sc,space-grotesk"></head><body>
<div class="pg-stage" data-stage data-width="1080" data-height="1440" style="position:relative;width:1080px;height:1440px;overflow:hidden;background:#222222">
<div data-el-id="t1" data-el-type="text" data-name="标题" style="position:absolute;left:100px;top:200px;width:800px;color:#ffffff;font-family:'Noto Sans SC';font-weight:700;font-size:80px">标题</div>
</div></body></html>`;

// A real PNG header with patched IHDR dimensions; the bridge only reads the
// signature + width/height, so a full encoder is unnecessary.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Z5QAAAABJRU5ErkJggg==',
  'base64',
);
function pngOfSize(width, height) {
  const png = Buffer.from(TINY_PNG);
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
}

test('buildRenderHtml uses bundled local fonts and no CDN', async () => {
  const { html, fontIds } = await buildRenderHtml(base);
  assert.deepEqual(fontIds.sort(), ['noto-sans-sc', 'space-grotesk']);
  assert.ok(!html.includes('/fonts/css?ids='));
  assert.ok(!html.includes('jsdelivr'));
  assert.ok(!/https?:\/\//.test(html), 'no external URLs in render HTML');
  assert.match(html, /\/fonts\/file\/fonts\/noto-sans-sc\/5\.3\.1\/[^)]+\.woff2/);
  assert.match(html, /html,body\{margin:0/);
});

test('inherited font-family loads the child font-weight face', async () => {
  const inherited = `<!doctype html><html data-doc-version="1"><head><meta charset="utf-8"><title>t</title>
<link rel="stylesheet" href="/fonts/css?ids=noto-sans-sc"></head><body>
<div class="pg-stage" data-stage data-width="1080" data-height="1440" style="position:relative;width:1080px;height:1440px;overflow:hidden;background:#222222;font-family:'Noto Sans SC';font-weight:400">
<div data-el-id="t1" data-el-type="text" data-name="标题" style="position:absolute;left:100px;top:200px;width:800px;color:#ffffff;font-weight:700;font-size:80px">标题</div>
</div></body></html>`;
  const { html, fontIds } = await buildRenderHtml(inherited);
  assert.deepEqual(fontIds, ['noto-sans-sc']);
  assert.match(html, /font-weight:\s*700;/);
  assert.match(html, /noto-sans-sc\/[^)]*-700-normal\.woff2/);
  const saved = await buildSavedHtml(inherited);
  assert.match(saved.html, /font-weight:\s*700;/);
  assert.ok(saved.embeddedBytes > 0);
});

test('saved HTML embeds the used font faces as data URLs', async () => {
  const saved = await buildSavedHtml(base);
  assert.deepEqual(saved.fontIds.sort(), ['noto-sans-sc', 'space-grotesk']);
  assert.match(saved.html, /data:font\/woff2;base64,/);
  assert.ok(saved.html.indexOf('charset') < 1024, 'meta charset must stay in the prescan window');
  assert.ok(saved.html.indexOf('charset') < saved.html.indexOf('data:font'), 'charset before embedded fonts');
  assert.ok(!saved.html.includes('/fonts/file/fonts/'));
  assert.ok(!saved.html.includes('/fonts/css?ids='));
  assert.ok(!/https?:\/\//.test(saved.html), 'no external URLs in saved HTML');
  assert.match(saved.html, /html,body\{margin:0/);
  assert.ok(saved.embeddedBytes > 0);
});

test('saved HTML strips alternate /fonts/ stylesheet links', async () => {
  const alternate = base.replace(
    '/fonts/css?ids=noto-sans-sc,space-grotesk',
    '/fonts/file/fonts/noto-sans-sc/5.3.1/index.css',
  );
  const saved = await buildSavedHtml(alternate);
  assert.ok(!saved.html.includes('/fonts/'), 'no local font path may remain');
  assert.match(saved.html, /data:font\/woff2;base64,/);
});

test(
  'renderPoster posts to the desktop render bridge and returns the PNG',
  { timeout: 30_000 },
  async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'pg-render-'));
    let received = null;
    let authorization = '';
    const server = createServer((req, res) => {
      authorization = req.headers.authorization ?? '';
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        received = JSON.parse(body);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            data: pngOfSize(received.width * received.scale, received.height * received.scale).toString(
              'base64',
            ),
            width: received.width * received.scale,
            height: received.height * received.scale,
            warnings: [],
          }),
        );
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    await writeFile(
      bridgeFile,
      JSON.stringify({
        version: 1,
        url: `http://127.0.0.1:${port}/render`,
        token: 'a'.repeat(64),
      }),
    );
    try {
      const result = await renderPoster({
        html: base,
        width: 1080,
        height: 1440,
        scale: 1,
        timeoutMs: 10_000,
      });
      assert.equal(result.ok, true, result.error);
      assert.equal(result.width, 1080);
      assert.equal(result.height, 1440);
      assert.equal(result.png.subarray(1, 4).toString('ascii'), 'PNG');
      assert.equal(received.width, 1080);
      assert.equal(received.height, 1440);
      assert.equal(received.scale, 1);
      assert.match(received.url, /^http:\/\/127\.0\.0\.1:\d+\/[a-f0-9]{32}\/$/);
      assert.equal(authorization, `Bearer ${'a'.repeat(64)}`);
      assert.ok(result.fontIds.includes('noto-sans-sc'));
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
      await rm(bridgeFile, { force: true });
    }
  },
);

test('missing render bridge yields a clear error (no system Chrome fallback)', async () => {
  await rm(bridgeFile, { force: true });
  const result = await renderPoster({
    html: base,
    width: 1080,
    height: 1440,
    scale: 1,
    timeoutMs: 10_000,
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /渲染桥|桌面端/);
});

test('render timeout defaults to five minutes and clamps to 10–300s', { timeout: 30_000 }, async () => {
  const payloads = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      payloads.push(parsed);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          data: pngOfSize(parsed.width * parsed.scale, parsed.height * parsed.scale).toString('base64'),
          width: parsed.width * parsed.scale,
          height: parsed.height * parsed.scale,
          warnings: [],
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await writeFile(
    bridgeFile,
    JSON.stringify({ version: 1, url: `http://127.0.0.1:${port}/render`, token: 'a'.repeat(64) }),
  );
  try {
    // [requested, expected]: finite values are clamped to 10–300s; anything
    // that is not a finite number falls back to the 300s default.
    const cases = [
      [300_000, 300_000],
      [undefined, 300_000],
      [900_000, 300_000],
      [5_000, 10_000],
      [0, 10_000],
      [-1, 10_000],
      [Number.NaN, 300_000],
      ['120000', 300_000],
    ];
    for (const [timeoutMs, expected] of cases) {
      const result = await renderPoster({ html: base, width: 600, height: 600, scale: 1, timeoutMs });
      assert.equal(result.ok, true, `${String(timeoutMs)}: ${result.error}`);
      assert.equal(payloads.at(-1)?.timeoutMs, expected, `timeoutMs ${String(timeoutMs)}`);
    }
    assert.equal(
      payloads.some((payload) => payload.timeoutMs === 50_000),
      false,
      'no residual 50s clamp may reach the bridge',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(bridgeFile, { force: true });
  }
});

test('saved HTML file is readable and self-contained', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pg-html-'));
  try {
    const saved = await buildSavedHtml(base);
    const file = path.join(dir, 'poster.html');
    await writeFile(file, saved.html);
    const raw = await readFile(file, 'utf8');
    assert.match(raw, /data:font\/woff2;base64,/);
    assert.match(raw, /data-doc-version="1"/);

    // Saved HTML must still pass validation (the embedded font style is
    // ignored for the 64KB authored-size check) and re-render.
    const { validatePoster } = await import('../src/lib/poster.js');
    const checked = validatePoster({ html: raw, width: 1080, height: 1440, strict: false });
    assert.equal(checked.ok, true, checked.errors.join('\n'));
    assert.ok(checked.normalizedHtml.length < 100_000);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
