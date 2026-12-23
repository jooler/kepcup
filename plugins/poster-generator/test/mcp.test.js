import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const entry = path.resolve(here, '..', 'src', 'main.js');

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

const POSTER_HTML = `<!doctype html><html data-doc-version="1"><head><meta charset="utf-8"><title>春节封面</title>
<link rel="stylesheet" href="/fonts/css?ids=noto-sans-sc"></head><body>
<div class="pg-stage" data-stage data-width="1080" data-height="1440" style="position:relative;width:1080px;height:1440px;overflow:hidden;background:#222222">
<div data-el-id="t1" data-el-type="text" data-name="标题" style="position:absolute;left:100px;top:200px;width:800px;color:#ffffff;font-family:'Noto Sans SC';font-weight:700;font-size:80px;line-height:1.2">春节团圆</div>
</div></body></html>`;

function startServer(env) {
  const child = spawn(process.execPath, [entry], { env: { ...process.env, ...env } });
  let buffer = '';
  const messages = [];
  const waiters = [];
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (line.trim() === '') continue;
      const message = JSON.parse(line);
      messages.push(message);
      for (const waiter of [...waiters]) {
        if (waiter.predicate(message)) {
          waiters.splice(waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    }
  });
  child.stderr.on('data', (chunk) => {
    if (process.env.POSTER_TEST_DEBUG === '1') process.stderr.write(chunk);
  });
  const send = (payload) => child.stdin.write(`${JSON.stringify(payload)}\n`);
  const waitFor = (predicate, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      const found = messages.find(predicate);
      if (found !== undefined) {
        resolve(found);
        return;
      }
      const timer = setTimeout(() => {
        waiters.splice(waiters.indexOf(waiter), 1);
        reject(new Error('timeout waiting for MCP message'));
      }, timeoutMs);
      const waiter = {
        predicate,
        resolve: (message) => {
          clearTimeout(timer);
          resolve(message);
        },
      };
      waiters.push(waiter);
    });
  return { child, send, waitFor };
}

test('MCP tools work with Bot Home and the desktop render bridge', { timeout: 60_000 }, async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pg-mcp-'));
  const botHome = path.join(root, 'bots', 'bot1', 'home');
  const outputDir = path.join(botHome, 'generator', 'plugins', 'poster-generator');
  const bridgeFile = path.join(root, 'render-bridge.json');
  await mkdir(botHome, { recursive: true });

  let received = null;
  const bridge = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      received = JSON.parse(body);
      const width = received.width * received.scale;
      const height = received.height * received.scale;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          data: pngOfSize(width, height).toString('base64'),
          width,
          height,
          warnings: [],
        }),
      );
    });
  });
  await new Promise((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const port = bridge.address().port;
  await writeFile(
    bridgeFile,
    JSON.stringify({ version: 1, url: `http://127.0.0.1:${port}/render`, token: 'a'.repeat(64) }),
  );

  const server = startServer({
    KEPCUP_HOME: root,
    POSTER_RENDER_BRIDGE_FILE: bridgeFile,
  });
  try {
    server.send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
    });
    const init = await server.waitFor((m) => m.id === 1);
    assert.equal(init.result.serverInfo.name, 'poster-generator');
    assert.equal(init.result.serverInfo.version, '0.4.5');
    assert.match(init.result.instructions, /bot_home/);
    assert.match(init.result.instructions, /可一次读一个或多个/);

    server.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const tools = await server.waitFor((m) => m.id === 2);
    assert.deepEqual(
      tools.result.tools.map((t) => t.name),
      ['poster_brief', 'poster_guide', 'render_poster', 'list_posters', 'get_poster'],
    );
    const renderSchema = tools.result.tools.find((t) => t.name === 'render_poster').inputSchema;
    assert.ok(renderSchema.properties.bot_home);
    assert.equal(renderSchema.properties.strict, undefined);
    const guideSchema = tools.result.tools.find((t) => t.name === 'poster_guide').inputSchema;
    assert.ok(guideSchema.properties.sections, 'poster_guide must allow reading multiple direction cards');
    assert.equal(guideSchema.properties.sections.type, 'array');

    server.send({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'poster_brief',
        arguments: {
          theme: '春节团圆家宴',
          style: '喜庆红金',
          purpose: '活动海报',
          size_preset: 'xhs-vertical',
          bot_home: botHome,
        },
      },
    });
    const brief = await server.waitFor((m) => m.id === 4);
    assert.equal(brief.result.isError, undefined);
    assert.match(brief.result.content[0].text, /direction=festive/);
    assert.match(brief.result.content[0].text, /本次建议方向：节庆红金（festive）/);
    assert.match(brief.result.content[0].text, /references\/directions\/festive\.md/);
    // 直接比较路径字符串：Windows 路径里的反斜杠放进正则会被当成转义（\U、\A 等）。
    assert.ok(
      brief.result.content[0].text.includes(outputDir),
      `poster_brief 应包含保存位置 ${outputDir}`,
    );
    assert.match(brief.result.content[0].text, /渲染桥：可用/);
    assert.match(brief.result.content[0].text, /字体包：内置 29 款 OFL 字体/);
    assert.match(brief.result.content[0].text, /最近保存：无/);
    // Duplicated universal guidance / font catalog / index must not be poured into the brief.
    assert.ok(!brief.result.content[0].text.includes('字体白名单'));
    assert.ok(!brief.result.content[0].text.includes('气质'));
    assert.ok(!brief.result.content[0].text.includes('Ma Shan Zheng'));
    assert.ok(!brief.result.content[0].text.includes('文档骨架'));
    assert.ok(!brief.result.content[0].text.includes('用户明确要求'));

    server.send({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'poster_brief', arguments: { theme: '年度总结' } },
    });
    const noSize = await server.waitFor((m) => m.id === 41);
    assert.match(noSize.result.content[0].text, /尚未确定尺寸/);

    server.send({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'poster_brief', arguments: { theme: '年度总结', purpose: '小红书配图' } },
    });
    const inferred = await server.waitFor((m) => m.id === 42);
    assert.match(inferred.result.content[0].text, /size=xhs-vertical/);
    assert.match(inferred.result.content[0].text, /size_source=purpose/);

    server.send({
      jsonrpc: '2.0',
      id: 48,
      method: 'tools/call',
      params: {
        name: 'poster_brief',
        arguments: { theme: '竖屏故事', width: 1080, height: 1920, bot_home: botHome },
      },
    });
    const customSize = await server.waitFor((m) => m.id === 48);
    assert.equal(customSize.result.isError, undefined, customSize.result.content[0].text);
    assert.match(customSize.result.content[0].text, /size=custom-1080x1920/);
    assert.match(customSize.result.content[0].text, /width=1080/);
    assert.match(customSize.result.content[0].text, /height=1920/);
    assert.match(customSize.result.content[0].text, /size_source=explicit/);
    assert.match(customSize.result.content[0].text, /1080×1920px/);

    server.send({
      jsonrpc: '2.0',
      id: 49,
      method: 'tools/call',
      params: { name: 'poster_brief', arguments: { theme: '竖屏故事', purpose: '竖版 9:16' } },
    });
    const ratioNineSixteen = await server.waitFor((m) => m.id === 49);
    assert.equal(ratioNineSixteen.result.isError, undefined);
    assert.match(ratioNineSixteen.result.content[0].text, /尚未确定尺寸/);
    assert.ok(!ratioNineSixteen.result.content[0].text.includes('size=xhs-vertical'));
    assert.ok(!ratioNineSixteen.result.content[0].text.includes('size=classic-4-3'));
    assert.match(ratioNineSixteen.result.content[0].text, /width \+ height/);

    server.send({
      jsonrpc: '2.0',
      id: 50,
      method: 'tools/call',
      params: { name: 'poster_brief', arguments: { theme: '发布会主视觉', purpose: '横版 16:9' } },
    });
    const ratioSixteenNine = await server.waitFor((m) => m.id === 50);
    assert.equal(ratioSixteenNine.result.isError, undefined);
    assert.match(ratioSixteenNine.result.content[0].text, /size=video-cover/);
    assert.match(ratioSixteenNine.result.content[0].text, /width=1920/);
    assert.match(ratioSixteenNine.result.content[0].text, /height=1080/);
    assert.ok(!ratioSixteenNine.result.content[0].text.includes('classic-4-3'));

    server.send({
      jsonrpc: '2.0',
      id: 51,
      method: 'tools/call',
      params: { name: 'poster_brief', arguments: { theme: '画册', purpose: '竖版' } },
    });
    const verticalKeyword = await server.waitFor((m) => m.id === 51);
    assert.match(verticalKeyword.result.content[0].text, /size=xhs-vertical/);

    const ratioCases = [
      [52, '方形 1:1', 'square-1080', 1080, 1080],
      [53, '文章 4:3', 'classic-4-3', 1200, 900],
      [54, '3:4 手机海报', 'xhs-vertical', 1080, 1440],
    ];
    for (const [id, purpose, preset, width, height] of ratioCases) {
      server.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'poster_brief', arguments: { theme: '比例测试', purpose } },
      });
      const reply = await server.waitFor((m) => m.id === id);
      assert.equal(reply.result.isError, undefined);
      assert.match(reply.result.content[0].text, new RegExp(`size=${preset}`));
      assert.match(reply.result.content[0].text, new RegExp(`width=${width}`));
      assert.match(reply.result.content[0].text, new RegExp(`height=${height}`));
    }

    for (const [id, purpose] of [
      [55, '21:9 宽银幕'],
      [56, '竖版 9：16'],
      [57, '2:1 横幅'],
    ]) {
      server.send({
        jsonrpc: '2.0',
        id,
        method: 'tools/call',
        params: { name: 'poster_brief', arguments: { theme: '比例测试', purpose } },
      });
      const reply = await server.waitFor((m) => m.id === id);
      assert.equal(reply.result.isError, undefined);
      assert.match(reply.result.content[0].text, /尚未确定尺寸/);
      assert.ok(!/size=(xhs-vertical|classic-4-3|video-cover|square-1080)/.test(reply.result.content[0].text));
    }

    server.send({
      jsonrpc: '2.0',
      id: 46,
      method: 'tools/call',
      params: { name: 'render_poster', arguments: { html: POSTER_HTML, width: 119, height: 1440, bot_home: botHome } },
    });
    const tooSmall = await server.waitFor((m) => m.id === 46);
    assert.equal(tooSmall.result.isError, true);
    assert.match(tooSmall.result.content[0].text, /120–8192/);

    server.send({
      jsonrpc: '2.0',
      id: 47,
      method: 'tools/call',
      params: { name: 'render_poster', arguments: { html: POSTER_HTML, width: 8193, height: 1440, bot_home: botHome } },
    });
    const tooLarge = await server.waitFor((m) => m.id === 47);
    assert.equal(tooLarge.result.isError, true);
    assert.match(tooLarge.result.content[0].text, /120–8192/);

    const outsideHtml = path.join(root, 'outside.html');
    await writeFile(outsideHtml, POSTER_HTML);
    server.send({
      jsonrpc: '2.0',
      id: 43,
      method: 'tools/call',
      params: {
        name: 'render_poster',
        arguments: { html_path: outsideHtml, title: '越权文件', bot_home: botHome },
      },
    });
    const outside = await server.waitFor((m) => m.id === 43);
    assert.equal(outside.result.isError, true);
    assert.match(outside.result.content[0].text, /Bot Home/);

    server.send({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'render_poster',
        arguments: { html: POSTER_HTML, title: '春节团圆', bot_home: botHome, direction: 'festive' },
      },
    });
    const rendered = await server.waitFor((m) => m.id === 5);
    assert.equal(rendered.result.isError, undefined, rendered.result.content[0].text);
    const text = rendered.result.content[0].text;
    assert.match(text, /海报已生成并保存/);
    assert.match(text, /应用内置 Electron 浏览器/);
    assert.ok(rendered.result.content.some((block) => block.type === 'image'));
    assert.equal(received.width, 1080);
    assert.equal(received.height, 1440);
    assert.equal(received.scale, 1);

    const pngPath = /PNG：(.+)/.exec(text)[1].trim();
    const htmlPath = /HTML（字体已内嵌）：(.+)/.exec(text)[1].trim();
    const meta = JSON.parse(await readFile(`${pngPath}.json`, 'utf8'));
    assert.equal(meta.renderer, 'electron');
    assert.equal(meta.htmlSelfContained, true);
    assert.deepEqual(meta.htmlFonts, ['noto-sans-sc']);
    assert.equal(meta.scale, 1);
    const html = await readFile(htmlPath, 'utf8');
    assert.match(html, /data:font\/woff2;base64,/);
    assert.ok(!html.includes('/fonts/css?ids='));
    assert.ok(!html.includes('jsdelivr'));

    server.send({
      jsonrpc: '2.0',
      id: 44,
      method: 'tools/call',
      params: {
        name: 'render_poster',
        arguments: {
          html: POSTER_HTML.replace('left:100px', 'left:10px'),
          title: '安全区警告',
          bot_home: botHome,
        },
      },
    });
    const relaxed = await server.waitFor((m) => m.id === 44);
    assert.equal(relaxed.result.isError, undefined, relaxed.result.content[0].text);
    assert.match(relaxed.result.content[0].text, /安全区/);

    server.send({
      jsonrpc: '2.0',
      id: 45,
      method: 'tools/call',
      params: {
        name: 'render_poster',
        arguments: {
          html: POSTER_HTML.replaceAll("'Noto Sans SC'", "'Arial'"),
          title: '字体错误',
          bot_home: botHome,
        },
      },
    });
    const blocked = await server.waitFor((m) => m.id === 45);
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /不在白名单/);

    server.send({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'poster_guide', arguments: { direction: 'editorial' } },
    });
    const guide = await server.waitFor((m) => m.id === 6);
    assert.match(guide.result.content[0].text, /报刊编辑/);
    assert.ok(!guide.result.content[0].text.includes('节庆红金'));

    server.send({
      jsonrpc: '2.0',
      id: 61,
      method: 'tools/call',
      params: { name: 'poster_guide', arguments: { direction: 'festive' } },
    });
    const card = await server.waitFor((m) => m.id === 61);
    assert.match(card.result.content[0].text, /节庆红金/);
    assert.ok(!card.result.content[0].text.includes('报刊编辑'));

    server.send({
      jsonrpc: '2.0',
      id: 62,
      method: 'tools/call',
      params: { name: 'poster_guide', arguments: { sections: ['editorial', 'festive'] } },
    });
    const cards = await server.waitFor((m) => m.id === 62);
    assert.match(cards.result.content[0].text, /报刊编辑/);
    assert.match(cards.result.content[0].text, /节庆红金/);
    assert.match(cards.result.content[0].text, /\n\n---\n\n/, 'multiple docs are returned independently, not merged');

    server.send({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'list_posters', arguments: { bot_home: botHome } },
    });
    const list = await server.waitFor((m) => m.id === 7);
    assert.match(list.result.content[0].text, /春节团圆/);
  } finally {
    server.child.kill();
    await new Promise((resolve) => bridge.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});
