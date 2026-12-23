import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePoster } from '../src/lib/poster.js';

const TINY_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3Z5QAAAABJRU5ErkJggg==';

function textEl(id, extra = '', text = '标题') {
  return `<div data-el-id="${id}" data-el-type="text" data-name="${id}" style="position:absolute;left:100px;top:200px;width:800px;color:#ffffff;font-family:'Noto Sans SC';font-weight:700;font-size:80px;line-height:1.2;${extra}">${text}</div>`;
}

function poster({ width = 1080, height = 1440, bg = '#222222', body = '', fontLink = true } = {}) {
  return `<!doctype html><html data-doc-version="1"><head><meta charset="utf-8"><title>测试</title>${
    fontLink ? '<link rel="stylesheet" href="/fonts/css?ids=noto-sans-sc">' : ''
  }</head><body>
<div class="pg-stage" data-stage data-width="${width}" data-height="${height}" style="position:relative;width:${width}px;height:${height}px;overflow:hidden;background:${bg}">
${body}
</div></body></html>`;
}

test('a clean poster passes and is normalized', () => {
  const result = validatePoster({ html: poster({ body: textEl('t1') }), width: 1080, height: 1440 });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.match(result.normalizedHtml, /data-doc-version="1"/);
  assert.deepEqual(result.stage, { elId: null, width: 1080, height: 1440 });
  assert.ok(result.fonts.includes('Noto Sans SC'));
});

test('missing stage, size mismatch and custom sizes', () => {
  const missing = validatePoster({ html: '<html><body></body></html>', width: 1080, height: 1440 });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join('\n'), /stage|画布/);

  const mismatch = validatePoster({ html: poster({ body: textEl('t1') }), width: 900, height: 383 });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.errors.join('\n'), /stage 尺寸/);

  const custom = validatePoster({
    html: poster({ width: 800, height: 600, body: textEl('t1').replace('width:800px', 'width:500px') }),
    width: 800,
    height: 600,
  });
  assert.equal(custom.ok, true, custom.errors.join('\n'));
});

test('custom aspect ratios are not restricted', () => {
  for (const [width, height] of [
    [1080, 1920], // 9:16
    [1600, 800], // 2:1
    [2100, 900], // 21:9
  ]) {
    const result = validatePoster({
      html: poster({ width, height, body: textEl('t1') }),
      width,
      height,
      strict: false,
    });
    assert.equal(result.ok, true, `${width}×${height}: ${result.errors.join('\n')}`);
  }
});

test('element limit and images are hard errors', () => {
  const elements = Array.from({ length: 31 }, (_, i) =>
    textEl(`t${i + 1}`, `top:${100 + i * 10}px;font-size:18px;`, 'x'),
  ).join('');
  const tooMany = validatePoster({ html: poster({ body: elements }), width: 1080, height: 1440 });
  assert.equal(tooMany.ok, false);
  assert.match(tooMany.errors.join('\n'), /元素数量 31/);

  const image = validatePoster({
    html: poster({
      body: `<img data-el-id="i1" data-el-type="image" data-name="图" src="${TINY_PNG}" style="position:absolute;left:100px;top:100px;width:1px;height:1px">`,
    }),
    width: 1080,
    height: 1440,
  });
  assert.equal(image.ok, false);
  assert.match(image.errors.join('\n'), /<img>/);
});

test('font family, weight and latin-only fallback are enforced', () => {
  const unknown = validatePoster({
    html: poster({ body: textEl('t1', "font-family:'Arial';") }),
    width: 1080,
    height: 1440,
  });
  assert.equal(unknown.ok, false);
  assert.match(unknown.errors.join('\n'), /不在白名单/);

  const generic = validatePoster({
    html: poster({ body: textEl('t1', "font-family:sans-serif;font-weight:400;") }),
    width: 1080,
    height: 1440,
  });
  assert.equal(generic.ok, false);
  assert.match(generic.errors.join('\n'), /不是白名单族名/);

  const weight = validatePoster({
    html: poster({ body: textEl('t1', 'font-weight:600;') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(weight.ok, false);
  assert.match(weight.errors.join('\n'), /不支持字重 600/);

  const latin = validatePoster({
    html: poster({ body: textEl('t1', "font-family:'Inter';font-weight:400;", '中文标题') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(latin.ok, false);
  assert.match(latin.errors.join('\n'), /仅拉丁字体/);

  const latinWithFallback = validatePoster({
    html: poster({
      body: textEl('t1', "font-family:'Inter','Noto Sans SC';font-weight:400;", '中文标题'),
    }),
    width: 1080,
    height: 1440,
  });
  assert.equal(latinWithFallback.ok, true, latinWithFallback.errors.join('\n'));

  const missing = validatePoster({
    html: poster({ body: textEl('t1').replace(/font-family:[^;]+;/, '') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join('\n'), /没有可用的 font-family/);

  const inherited = validatePoster({
    html: poster({
      body: `<div data-el-id="g1" data-el-type="group" style="position:absolute;left:100px;top:100px;width:800px;font-family:'Noto Sans SC'">${textEl('t1').replace(/font-family:[^;]+;/, '')}</div>`,
    }),
    width: 1080,
    height: 1440,
  });
  assert.equal(inherited.ok, true, inherited.errors.join('\n'));

  const kana = validatePoster({
    html: poster({ body: textEl('t1', "font-family:'Inter';font-weight:400;", 'こんにちは') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(kana.ok, false);
  assert.match(kana.errors.join('\n'), /仅拉丁字体/);
});

test('safe area and contrast are blocking; strict=false only relaxes lint', () => {
  const safe = validatePoster({
    html: poster({ body: textEl('t1', 'left:10px;') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(safe.ok, false);
  assert.match(safe.errors.join('\n'), /安全区/);
  assert.equal(safe.lintErrors.length > 0, true);

  const contrast = validatePoster({
    html: poster({ bg: '#1f1f1f', body: textEl('t1', 'color:#2a2a2a;font-size:30px;font-weight:400;') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(contrast.ok, false);
  assert.match(contrast.errors.join('\n'), /对比度/);

  const relaxed = validatePoster({
    html: poster({ body: textEl('t1', 'left:10px;') }),
    width: 1080,
    height: 1440,
    strict: false,
  });
  assert.equal(relaxed.ok, true);
  assert.equal(relaxed.errors.length, 0);
  assert.ok(relaxed.lintErrors.length > 0);
  assert.match(relaxed.warnings.join('\n'), /安全区/);

  const stillStructural = validatePoster({
    html: poster({ body: `<div data-el-id="t1" data-el-type="text" style="position:absolute;left:10px;top:10px;width:10px;color:#fff;font-family:'Arial';font-size:20px">x</div>` }),
    width: 1080,
    height: 1440,
    strict: false,
  });
  assert.equal(stillStructural.ok, false);
  assert.match(stillStructural.errors.join('\n'), /不在白名单/);
});

test('style blocks, scripts and non-pg classes are blocking', () => {
  const style = validatePoster({
    html: poster({ body: '<style>.title{color:red}</style>' + textEl('t1') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(style.ok, false);
  assert.match(style.errors.join('\n'), /<style>/);

  const script = validatePoster({
    html: poster({ body: '<script>1</script>' + textEl('t1') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(script.ok, false);
  assert.match(script.errors.join('\n'), /<script>/);

  const className = validatePoster({
    html: poster({ body: textEl('t1').replace('data-name="t1"', 'data-name="t1" class="title"') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(className.ok, false);
  assert.match(className.errors.join('\n'), /class「title」/);

  const stray = validatePoster({
    html: poster({ body: textEl('t1') }).replace('</body>', '<p>画面外</p></body>'),
    width: 1080,
    height: 1440,
  });
  assert.equal(stray.ok, false);
  assert.match(stray.errors.join('\n'), /stage 外/);

  const strayText = validatePoster({
    html: poster({ body: textEl('t1') }).replace('<div class="pg-stage"', '画面外文字<div class="pg-stage"'),
    width: 1080,
    height: 1440,
  });
  assert.equal(strayText.ok, false);
  assert.match(strayText.errors.join('\n'), /stage 外/);

  const fixed = validatePoster({
    html: poster({ body: textEl('t1', 'position:fixed;') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(fixed.ok, false);
  assert.match(fixed.errors.join('\n'), /position:fixed/);

  const backgroundImage = validatePoster({
    html: poster({ body: textEl('t1', "background-image:url('data:image/png;base64,AAAA');") }),
    width: 1080,
    height: 1440,
  });
  assert.equal(backgroundImage.ok, false);
  assert.match(backgroundImage.errors.join('\n'), /禁止图片/);

  const svgGradient = validatePoster({
    html: poster({
      body: `<div data-el-id="s1" data-el-type="shape" data-name="图形" style="position:absolute;left:100px;top:800px;width:200px;height:200px">
<svg viewBox="0 0 200 200" width="200" height="200"><defs><linearGradient id="g1"><stop offset="0" stop-color="#ffffff"/><stop offset="1" stop-color="#eeeeee"/></linearGradient></defs><rect width="200" height="200" fill="url(#g1)"/></svg>
</div>`,
    }),
    width: 1080,
    height: 1440,
  });
  assert.equal(svgGradient.ok, true, svgGradient.errors.join('\n'));

  const pgClass = validatePoster({
    html: poster({ body: textEl('t1').replace('data-name="t1"', 'data-name="t1" class="pg-internal"') }),
    width: 1080,
    height: 1440,
  });
  assert.equal(pgClass.ok, true, pgClass.errors.join('\n'));
});

test('the injector style marker is ignored so saved HTML can be re-rendered', () => {
  const saved = poster({ body: textEl('t1') }).replace(
    '</head>',
    '<style data-kepcup-render="1">html,body{margin:0}</style></head>',
  );
  const result = validatePoster({ html: saved, width: 1080, height: 1440 });
  assert.equal(result.ok, true, result.errors.join('\n'));
});

test('warnings are reported without blocking', () => {
  const result = validatePoster({
    html: poster({
      body: [
        textEl('t1', 'font-family:\'Noto Sans SC\';', '主标题'),
        textEl('t2', "font-family:'Noto Serif SC';font-size:30px;top:500px;", '正文'),
        textEl('t3', "font-family:'ZCOOL XiaoWei';font-weight:400;font-size:20px;top:700px;", '辅文'),
        textEl('t4', "font-family:'Noto Sans SC';font-size:18px;top:900px;letter-spacing:2px;", '标签'),
      ].join(''),
    }),
    width: 1080,
    height: 1440,
  });
  assert.equal(result.ok, true, result.errors.join('\n'));
  const warnings = result.warnings.join('\n');
  assert.match(warnings, /字族 3 个/);
  assert.match(warnings, /小标签|字距/);
});

test('emoji is a warning by default and allowed when requested', () => {
  const base = poster({ body: textEl('t1', '', '开工啦 🎉') });
  const warned = validatePoster({ html: base, width: 1080, height: 1440 });
  assert.match(warned.warnings.join('\n'), /emoji/);
  const allowed = validatePoster({ html: base, width: 1080, height: 1440, allowEmoji: true });
  assert.ok(!allowed.warnings.join('\n').includes('emoji'));
});
