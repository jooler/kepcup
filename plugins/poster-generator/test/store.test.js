import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { findPoster, listPosters, readPng, savePoster } from '../src/lib/store.js';

const fakePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Z5QAAAABJRU5ErkJggg==',
  'base64',
);

test('save, list and find posters with sidecar metadata', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'pg-store-'));
  try {
    const first = await savePoster({
      png: fakePng,
      html: '<html></html>',
      title: '年夜饭封面',
      direction: 'festive',
      directionName: '节庆红金',
      preset: 'xhs-vertical',
      width: 1080,
      height: 1440,
      scale: 1,
      warnings: [],
      outputDir: dir,
      renderer: 'electron',
      htmlSelfContained: true,
      htmlFonts: ['Noto Sans SC'],
      htmlBytes: 1234,
    });
    assert.ok(first.id.startsWith('poster-'));
    assert.equal(first.width, 1080);
    assert.equal(first.pixelWidth, 1080);
    assert.match(path.basename(first.png), /^年夜饭封面-\d{8}-\d{6}\.png$/);
    const raw = JSON.parse(await readFile(`${first.png}.json`, 'utf8'));
    assert.equal(raw.id, first.id);
    assert.equal(raw.direction, 'festive');
    assert.equal(raw.renderer, 'electron');
    assert.equal(raw.htmlSelfContained, true);
    assert.deepEqual(raw.htmlFonts, ['Noto Sans SC']);
    assert.equal(raw.htmlBytes, 1234);

    const second = await savePoster({
      png: fakePng,
      html: '<html>2</html>',
      title: 'Square',
      width: 1080,
      height: 1080,
      outputDir: dir,
    });

    const list = await listPosters(dir, 10);
    assert.equal(list.length, 2);
    assert.equal(list[0].id, second.id);
    assert.equal(list[1].id, first.id);

    const byId = await findPoster(dir, first.id);
    assert.equal(byId?.png, first.png);
    const byBase = await findPoster(dir, path.basename(first.png, '.png'));
    assert.equal(byBase?.id, first.id);
    const byPath = await findPoster(dir, first.png);
    assert.equal(byPath?.title, '年夜饭封面');
    const byFileName = await findPoster(dir, path.basename(first.png));
    assert.equal(byFileName?.id, first.id);
    assert.equal(await findPoster(dir, 'nope'), null);

    const outside = `${dir}-outside.png`;
    await writeFile(outside, fakePng);
    try {
      assert.equal(await findPoster(dir, outside), null);
      assert.equal(await findPoster(dir, path.join('..', path.basename(outside))), null);
    } finally {
      await rm(outside, { force: true });
    }

    const bytes = await readPng(first.png);
    assert.deepEqual(bytes, fakePng);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
