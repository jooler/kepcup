import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
const serverPath = path.join(tmpdir(), 'kepcup-wechat-mp-post-build', 'server.mjs');

// 每次都按当前源码重建（没有第三方依赖，很快），避免命中旧 bundle。
execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs'), '--no-zip'], {
  stdio: 'inherit',
});

const requireFromCore = createRequire(path.join(repoRoot, 'packages', 'core', 'package.json'));
const { Client } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/index.js')).href
);
const { StdioClientTransport } = await import(
  pathToFileURL(requireFromCore.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href
);

const APP_A = 'wx1111111111111111';
const APP_B = 'wx2222222222222222';
const SECRET_A = 'fake-secret-AAAAAAAAAAAA';
const SECRET_B = 'fake-secret-BBBBBBBBBBBB';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);
const GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');

function goodHtml({ imageSrc = '', digest = '这是一段摘要' } = {}) {
  const img = imageSrc
    ? `<img src="${imageSrc}" alt="图" style="display:block; max-width:100%; margin:16px auto; border-radius:8px;">`
    : '';
  return `<section style="font-size:16px; line-height:1.75; letter-spacing:0.5px;">
  <section style="margin:32px 0 16px; padding-left:12px; border-left:4px solid #2563eb; font-size:20px; font-weight:700; line-height:1.4;">一、章节标题</section>
  <p style="margin:0 0 16px;">正文段落，包含<strong style="color:#2563eb; font-weight:700;">重点强调</strong>。</p>
  <section style="margin:20px 0; padding:12px 16px; border-left:3px solid #0f766e; background-color:rgba(15,118,110,0.08); border-radius:6px; font-size:15px; line-height:1.7;">引用内容：${digest}</section>
  ${img}
</section>`;
}

function makeEnv(mock, overrides = {}) {
  const values = {
    WECHAT_MP_NOTE: '测试公众号 A',
    WECHAT_MP_APP_ID: APP_A,
    WECHAT_MP_APP_SECRET: SECRET_A,
    WECHAT_MP_DEFAULT_AUTHOR: '默认作者',
    WECHAT_MP_API_BASE: mock.state.baseUrl,
    ...overrides,
  };
  const merged = { ...process.env };
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete merged[key];
    else merged[key] = String(value);
  }
  return merged;
}

async function startMock() {
  const state = {
    baseUrl: '',
    requests: [],
    stableTokenCalls: [],
    tokenCounter: 0,
    tokens: new Map(),
    badTokens: new Set(),
    secrets: new Map([
      [APP_A, SECRET_A],
      [APP_B, SECRET_B],
    ]),
    ipBlock: false,
    ipBlockIp: '8.149.12.34',
    draftCount: 3,
    uploads: [],
    covers: [],
    drafts: new Map(),
    draftCounter: 0,
    publishCounter: 0,
    publishSubmits: [],
    errorOnce: new Map(),
    shots: { draftAdds: 0 },
  };
  const pending = new Set();

  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const method = request.method ?? '';
      const token = url.searchParams.get('access_token') ?? '';
      let tokenOwner = null;
      for (const [appId, tok] of state.tokens) {
        if (tok === token && !state.badTokens.has(token)) tokenOwner = appId;
      }
      state.requests.push({ method, pathname, tokenOwner, query: Object.fromEntries(url.searchParams) });
      const sendJson = (payload, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify(payload));
      };
      const jsonBody = () => {
        try {
          return JSON.parse(body.toString('utf8'));
        } catch {
          return null;
        }
      };
      const multipartInfo = () => {
        const raw = body.toString('latin1');
        return {
          filename: /filename="([^"]*)"/.exec(raw)?.[1] ?? '',
          size: body.length,
          contentType: request.headers['content-type'] ?? '',
        };
      };

      if (pathname === '/cgi-bin/stable_token') {
        const payload = jsonBody() ?? {};
        state.stableTokenCalls.push(payload);
        if (state.ipBlock) {
          return sendJson({
            errcode: 40164,
            errmsg: `invalid ip ${state.ipBlockIp} ipv6 ::ffff:${state.ipBlockIp}, not in whitelist rid: test`,
          });
        }
        const expectedSecret = state.secrets.get(payload.appid);
        if (expectedSecret === undefined) {
          return sendJson({ errcode: 40013, errmsg: 'invalid appid' });
        }
        if (payload.secret !== expectedSecret) {
          return sendJson({ errcode: 40125, errmsg: 'invalid appsecret' });
        }
        const current = state.tokens.get(payload.appid);
        const currentUsable = current !== undefined && !state.badTokens.has(current);
        if (payload.force_refresh !== true && currentUsable) {
          return sendJson({ access_token: current, expires_in: 7200 });
        }
        const next = `${payload.appid}-token-${++state.tokenCounter}`;
        state.tokens.set(payload.appid, next);
        state.badTokens.delete(next);
        return sendJson({
          access_token: next,
          expires_in: payload.force_refresh === true ? 7200 : 345,
        });
      }

      // 其余接口都要求 token 有效。
      if (!tokenOwner) {
        return sendJson({ errcode: 40001, errmsg: 'invalid credential, access_token isinvalid or not latest' });
      }
      if (state.errorOnce.has(pathname)) {
        const injected = state.errorOnce.get(pathname);
        state.errorOnce.delete(pathname);
        return sendJson(injected);
      }

      if (pathname === '/cgi-bin/draft/count' && method === 'GET') {
        return sendJson({ total_count: state.draftCount });
      }
      if (pathname === '/cgi-bin/media/uploadimg' && method === 'POST') {
        const info = multipartInfo();
        state.uploads.push({ ...info, by: tokenOwner });
        const n = state.uploads.length;
        return sendJson({
          url: `http://mmbiz.qpic.cn/mmbiz_png/upload${n}.png`,
          errcode: 0,
          errmsg: 'ok',
        });
      }
      if (pathname === '/cgi-bin/material/add_material' && method === 'POST') {
        const info = multipartInfo();
        state.covers.push({ ...info, type: url.searchParams.get('type'), by: tokenOwner });
        const n = state.covers.length;
        return sendJson({ media_id: `thumb-${n}`, url: `http://mmbiz.qpic.cn/cover${n}.jpg` });
      }
      if (pathname === '/cgi-bin/draft/add' && method === 'POST') {
        const payload = jsonBody();
        state.shots.draftAdds += 1;
        const mediaId = `draft-${++state.draftCounter}`;
        state.drafts.set(mediaId, {
          mediaId,
          articles: payload?.articles ?? [],
          updateTime: 1700000000 + state.draftCounter,
          by: tokenOwner,
        });
        return sendJson({ media_id: mediaId });
      }
      if (pathname === '/cgi-bin/draft/get' && method === 'POST') {
        const payload = jsonBody();
        const draft = state.drafts.get(payload?.media_id);
        if (draft === undefined) return sendJson({ errcode: 40007, errmsg: 'invalid media_id' });
        return sendJson({
          news_item: draft.articles.map((article) => ({
            ...article,
            url: `http://mp.weixin.qq.com/s/draft-${draft.mediaId}`,
          })),
        });
      }
      if (pathname === '/cgi-bin/draft/update' && method === 'POST') {
        const payload = jsonBody();
        const draft = state.drafts.get(payload?.media_id);
        if (draft === undefined) return sendJson({ errcode: 40007, errmsg: 'invalid media_id' });
        const index = Number(payload.index) || 0;
        draft.articles[index] = payload.articles;
        return sendJson({ errcode: 0, errmsg: 'ok' });
      }
      if (pathname === '/cgi-bin/draft/delete' && method === 'POST') {
        const payload = jsonBody();
        if (!state.drafts.delete(payload?.media_id)) {
          return sendJson({ errcode: 40007, errmsg: 'invalid media_id' });
        }
        return sendJson({ errcode: 0, errmsg: 'ok' });
      }
      if (pathname === '/cgi-bin/draft/batchget' && method === 'POST') {
        const payload = jsonBody() ?? {};
        const offset = Number(payload.offset) || 0;
        const count = Number(payload.count) || 10;
        const all = [...state.drafts.values()];
        const slice = all.slice(offset, offset + count);
        return sendJson({
          total_count: all.length,
          item_count: slice.length,
          item: slice.map((draft) => ({
            media_id: draft.mediaId,
            content: {
              news_item: draft.articles.map((article) => ({
                ...article,
                content: payload.no_content === 1 ? '' : article.content,
              })),
            },
            update_time: draft.updateTime,
          })),
        });
      }
      if (pathname === '/cgi-bin/freepublish/submit' && method === 'POST') {
        const payload = jsonBody();
        const draft = state.drafts.get(payload?.media_id);
        if (draft === undefined) return sendJson({ errcode: 40007, errmsg: 'invalid media_id' });
        const publishId = `pub-${++state.publishCounter}`;
        state.publishSubmits.push({ ...payload, publish_id: publishId, by: tokenOwner });
        return sendJson({
          errcode: 0,
          errmsg: 'ok',
          publish_id: publishId,
          msg_data_id: `msg-${state.publishCounter}`,
        });
      }
      if (pathname === '/cgi-bin/freepublish/get' && method === 'POST') {
        const payload = jsonBody();
        const id = String(payload?.publish_id ?? '');
        if (id.startsWith('pub-fail')) {
          return sendJson({
            publish_id: id,
            publish_status: 4,
            article_id: '',
            article_detail: { count: 0, item: [] },
            fail_idx: [1],
          });
        }
        if (id.startsWith('pub-pending')) {
          return sendJson({
            publish_id: id,
            publish_status: 1,
            article_id: '',
            article_detail: { count: 0, item: [] },
            fail_idx: [],
          });
        }
        return sendJson({
          publish_id: id,
          publish_status: 0,
          article_id: 'art-1',
          article_detail: {
            count: 1,
            item: [{ idx: 1, article_url: 'https://mp.weixin.qq.com/s/final' }],
          },
          fail_idx: [],
        });
      }
      if (pathname === '/cgi-bin/freepublish/batchget' && method === 'POST') {
        const payload = jsonBody() ?? {};
        return sendJson({
          total_count: 1,
          item_count: 1,
          item: [
            {
              article_id: 'art-1',
              content: {
                news_item: [
                  {
                    title: '已发布文章',
                    author: '作者',
                    digest: '摘要',
                    content: payload.no_content === 1 ? '' : '<section>content</section>',
                    url: 'https://mp.weixin.qq.com/s/final',
                    thumb_url: 'http://mmbiz.qpic.cn/cover1.jpg',
                    is_deleted: false,
                  },
                ],
              },
              update_time: 1700000100,
            },
          ],
        });
      }
      sendJson({ errcode: 404, errmsg: `mock 未实现 ${method} ${pathname}` });
    });
  });
  server.on('connection', (socket) => {
    pending.add(socket);
    socket.on('close', () => pending.delete(socket));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock server has no port');
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    state,
    close: () =>
      new Promise((resolve, reject) => {
        for (const socket of pending) socket.destroy();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

async function connect(mock, overrides = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: makeEnv(mock, overrides),
  });
  const client = new Client({ name: 'wechat-mp-post-test', version: '0.0.1' });
  await client.connect(transport);
  return client;
}

function firstText(result) {
  const item = Array.isArray(result.content)
    ? result.content.find((entry) => entry.type === 'text')
    : undefined;
  return typeof item?.text === 'string' ? item.text : '';
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = firstText(result);
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { isError: result.isError === true, text, json };
}

async function tempStateDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wechat-mp-post-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function tempImages(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wechat-mp-post-images-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const png = path.join(dir, 'figure.png');
  const gif = path.join(dir, 'anim.gif');
  const big = path.join(dir, 'big.png');
  const cover = path.join(dir, 'cover.png');
  await writeFile(png, PNG_1X1);
  await writeFile(gif, GIF_1X1);
  await writeFile(big, Buffer.concat([PNG_1X1, Buffer.alloc(1024 * 1024)]));
  await writeFile(cover, PNG_1X1);
  return { dir, png, gif, big, cover };
}

function tokenFile(stateDir, appId) {
  const hash = createHash('sha256').update(appId).digest('hex').slice(0, 24);
  return path.join(stateDir, `token-${hash}.json`);
}

test('工具清单：12 个工具、注解正确、描述带备注与 HTML 硬规则且不泄露凭据', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    'create_draft',
    'delete_draft',
    'get_account_context',
    'get_draft',
    'get_freepublish_status',
    'list_drafts',
    'list_published',
    'publish_draft',
    'update_draft',
    'upload_content_image',
    'upload_cover_image',
    'validate_content',
  ]);
  const byName = new Map(listed.tools.map((tool) => [tool.name, tool]));
  assert.equal(byName.get('get_account_context').annotations?.readOnlyHint, true);
  assert.equal(byName.get('validate_content').annotations?.readOnlyHint, true);
  assert.equal(byName.get('publish_draft').annotations?.destructiveHint, true);
  assert.equal(byName.get('delete_draft').annotations?.destructiveHint, true);
  assert.equal(byName.get('create_draft').annotations?.readOnlyHint, false);
  const createDesc = byName.get('create_draft').description;
  assert.ok(createDesc.includes('当前公众号：测试公众号 A'));
  assert.ok(createDesc.includes('内联'));
  assert.ok(createDesc.includes('class'));
  assert.ok(createDesc.includes('主体文字'));
  const allText = listed.tools.map((tool) => `${tool.description} ${JSON.stringify(tool.inputSchema)}`).join('\n');
  assert.ok(!allText.includes(SECRET_A));
  assert.ok(!allText.includes('-token-'));
});

test('get_account_context：脱敏、连通性、token 缓存落盘（0600）与重启复用、过期刷新', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  let client = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => client.close());

  const first = await call(client, 'get_account_context');
  assert.equal(first.isError, false, first.text);
  assert.equal(first.json.status, 'ok');
  assert.equal(first.json.connection ?? first.json.connectivity.ok, true);
  assert.equal(first.json.connectivity.draftCount, 3);
  assert.equal(first.json.account.note, '测试公众号 A');
  assert.equal(first.json.account.appId, 'wx11****1111');
  assert.equal(first.json.tokenCache.cached, true);
  assert.ok(first.json.contentRules.bodyTextColor.includes('主体文字'));
  assert.ok(!first.text.includes(SECRET_A));
  assert.ok(!first.text.includes(`${APP_A}-token`));
  assert.equal(mock.state.stableTokenCalls.length, 1);
  assert.equal(mock.state.stableTokenCalls[0].force_refresh, undefined);

  if (process.platform !== 'win32') {
    const info = await stat(tokenFile(stateDir, APP_A));
    assert.equal(info.mode & 0o777, 0o600);
  }
  const cacheRaw = await readFile(tokenFile(stateDir, APP_A), 'utf8');
  assert.ok(cacheRaw.includes(`${APP_A}-token-1`));
  assert.ok(!cacheRaw.includes(SECRET_A));

  // 同一 stateDir 新进程：命中磁盘缓存，不再请求 stable_token。
  const second = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => second.close());
  const secondCtx = await call(second, 'get_account_context');
  assert.equal(secondCtx.json.status, 'ok');
  assert.equal(mock.state.stableTokenCalls.length, 1);

  // 缓存过期：改写 expiresAt 为过去，下一次应重新取 token。
  const cached = JSON.parse(cacheRaw);
  cached.expiresAt = Date.now() - 1000;
  await writeFile(tokenFile(stateDir, APP_A), JSON.stringify(cached));
  const third = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => third.close());
  const thirdCtx = await call(third, 'get_account_context');
  assert.equal(thirdCtx.json.status, 'ok');
  assert.equal(mock.state.stableTokenCalls.length, 2);
});

test('token 失效（40001）自动清缓存、强制刷新并重试一次', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const client = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => client.close());

  const warm = await call(client, 'get_account_context');
  assert.equal(warm.json.status, 'ok');
  assert.equal(mock.state.stableTokenCalls.length, 1);

  // 让已缓存的 token 失效：下一次调用会收到 40001。
  mock.state.badTokens.add(`${APP_A}-token-1`);
  const refreshed = await call(client, 'get_account_context');
  assert.equal(refreshed.isError, false);
  assert.equal(refreshed.json.status, 'ok', refreshed.text);
  assert.equal(mock.state.stableTokenCalls.length, 2);
  assert.equal(mock.state.stableTokenCalls[1].force_refresh, true);
  const countRequests = mock.state.requests.filter((item) => item.pathname === '/cgi-bin/draft/count');
  assert.equal(countRequests.length, 3); // 2 次正常 + 1 次 40001 失败
  assert.ok(!refreshed.text.includes(`${APP_A}-token-2`));
  const disk = JSON.parse(await readFile(tokenFile(stateDir, APP_A), 'utf8'));
  assert.equal(disk.accessToken, `${APP_A}-token-2`);
});

test('40164 IP 白名单错误：返回出口 IP 与可执行指引，且不回显凭据', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  mock.state.ipBlock = true;
  const stateDir = await tempStateDir(t);
  const client = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => client.close());

  const ctx = await call(client, 'get_account_context');
  assert.equal(ctx.isError, false);
  assert.equal(ctx.json.status, 'ip_whitelist_blocked');
  assert.equal(ctx.json.connectivity.ip, '8.149.12.34');
  assert.ok(ctx.json.message.includes('8.149.12.34'));
  assert.ok(ctx.json.message.includes('IP 白名单'));
  assert.ok(!ctx.text.includes(SECRET_A));
});

test('validate_content：HTML / 内联样式 / 颜色对比度 / 图片检查', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const images = await tempImages(t);
  const client = await connect(mock);
  t.after(() => client.close());

  const good = await call(client, 'validate_content', {
    title: '测试标题',
    content_html: goodHtml({ imageSrc: images.png }),
  });
  assert.equal(good.isError, false, good.text);
  assert.equal(good.json.ok, true, good.text);
  assert.deepEqual(good.json.errors, []);
  assert.ok(good.json.colors.some((entry) => entry.color === '#2563eb' && entry.light >= 3 && entry.dark >= 3));
  assert.equal(good.json.images[0].status, 'ok');

  const bad = await call(client, 'validate_content', {
    title: '标'.repeat(33),
    content_html:
      '<section style="font-size:16px; color:#bbbbbb;"><p class="x" style="margin:0;">文字</p><script>1</script></section>',
  });
  assert.equal(bad.json.ok, false);
  const errorCodes = new Set(bad.json.errors.map((item) => item.code));
  assert.ok(errorCodes.has('class_attribute'));
  assert.ok(errorCodes.has('script_tag'));
  assert.ok(errorCodes.has('title_too_long'));
  const warningCodes = new Set(bad.json.warnings.map((item) => item.code));
  assert.ok(errorCodes.has('body_color_set'));
  assert.equal(warningCodes.has('body_color_set'), false);
  assert.ok(warningCodes.has('low_contrast'));

  const pColor = await call(client, 'validate_content', {
    title: '测试标题',
    content_html:
      '<section style="font-size:16px;"><p style="margin:0; color:#2563eb;">整段设色</p></section>',
  });
  assert.equal(pColor.json.ok, false);
  assert.ok(pColor.json.errors.some((item) => item.code === 'body_text_color'));
  assert.equal(pColor.json.warnings.some((item) => item.code === 'body_text_color'), false);

  const markdown = await call(client, 'validate_content', { content_html: '# 标题\n\n正文 **加粗**' });
  assert.equal(markdown.json.ok, false);
  const mdCodes = new Set(markdown.json.errors.map((item) => item.code));
  assert.ok(mdCodes.has('not_html'));
  assert.ok(mdCodes.has('markdown_detected'));

  const remote = await call(client, 'validate_content', {
    content_html: `<section style="font-size:16px;"><p style="margin:0;">图<img src="https://example.com/a.png"></p></section>`,
  });
  assert.equal(remote.json.ok, true);
  assert.ok(remote.json.warnings.some((item) => item.code === 'external_image_url'));
});

test('图片上传工具：正文图（multipart）/ 封面永久素材 / 拒绝 GIF、超限与远程', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const images = await tempImages(t);
  const client = await connect(mock);
  t.after(() => client.close());

  const up = await call(client, 'upload_content_image', { image: images.png });
  assert.equal(up.isError, false, up.text);
  assert.equal(up.json.url, 'http://mmbiz.qpic.cn/mmbiz_png/upload1.png');
  assert.equal(mock.state.uploads.length, 1);
  assert.equal(mock.state.uploads[0].filename, 'figure.png');
  assert.ok(mock.state.uploads[0].contentType.startsWith('multipart/form-data; boundary='));
  assert.ok(mock.state.uploads[0].size > PNG_1X1.length);

  const fromData = await call(client, 'upload_content_image', {
    image: `data:image/png;base64,${PNG_1X1.toString('base64')}`,
  });
  assert.equal(fromData.isError, false, fromData.text);
  assert.equal(mock.state.uploads.length, 2);

  const cover = await call(client, 'upload_cover_image', { image: images.cover });
  assert.equal(cover.isError, false, cover.text);
  assert.equal(cover.json.media_id, 'thumb-1');
  assert.equal(cover.json.thumb_media_id, 'thumb-1');
  assert.equal(mock.state.covers.length, 1);
  assert.equal(mock.state.covers[0].type, 'image');
  assert.equal(mock.state.covers[0].filename, 'cover.png');

  const gif = await call(client, 'upload_content_image', { image: images.gif });
  assert.equal(gif.isError, true);
  assert.ok(gif.text.includes('jpg/png'));

  const big = await call(client, 'upload_content_image', { image: images.big });
  assert.equal(big.isError, true);
  assert.ok(big.text.includes('1MB') || big.text.includes('超过'));

  const remote = await call(client, 'upload_content_image', { image: 'https://example.com/a.png' });
  assert.equal(remote.isError, true);
  assert.ok(remote.text.includes('不下载远程图片'));

  const gifCover = await call(client, 'upload_cover_image', { image: images.gif });
  assert.equal(gifCover.isError, false, gifCover.text);
});

test('create_draft：自动上传正文图片并替换 src、自动上传封面、字段映射正确', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const images = await tempImages(t);
  const stateDir = await tempStateDir(t);
  const client = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => client.close());

  const dataUri = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
  const html = goodHtml({ imageSrc: images.png }).replace(
    '</section>',
    `<img src="${dataUri}" alt="data 图" style="display:block; max-width:100%;"><img src="${images.png}" alt="重复图" style="max-width:100%;"></section>`,
  );
  const created = await call(client, 'create_draft', {
    title: '公众号投稿测试标题',
    content_html: html,
    digest: '一段摘要',
    cover_image: images.cover,
    content_source_url: 'https://example.com/source',
    need_open_comment: 1,
    only_fans_can_comment: 1,
  });
  assert.equal(created.isError, false, created.text);
  assert.equal(created.json.ok, true);
  assert.equal(created.json.media_id, 'draft-1');
  assert.equal(created.json.article.author, '默认作者');
  assert.equal(created.json.uploadedContentImages.length, 2);
  assert.equal(created.json.uploadedCover.media_id, 'thumb-1');
  assert.ok(!created.text.includes(SECRET_A));
  assert.ok(!created.text.includes(`${APP_A}-token`));

  // 同 src 只上传一次：2 个本机/重复 + 1 个 data URI = 2 次 uploadimg。
  assert.equal(mock.state.uploads.length, 2);
  assert.equal(mock.state.covers.length, 1);
  assert.equal(mock.state.drafts.size, 1);
  const draft = [...mock.state.drafts.values()][0];
  const article = draft.articles[0];
  assert.equal(article.title, '公众号投稿测试标题');
  assert.equal(article.author, '默认作者');
  assert.equal(article.digest, '一段摘要');
  assert.equal(article.thumb_media_id, 'thumb-1');
  assert.equal(article.content_source_url, 'https://example.com/source');
  assert.equal(article.need_open_comment, 1);
  assert.equal(article.only_fans_can_comment, 1);
  assert.ok(!article.content.includes('data:image'));
  assert.ok(!article.content.includes(images.png));
  assert.ok(article.content.includes('http://mmbiz.qpic.cn/mmbiz_png/upload1.png'));
  assert.ok(article.content.includes('http://mmbiz.qpic.cn/mmbiz_png/upload2.png'));
  assert.equal(draft.by, APP_A);
});

test('create_draft / update_draft 校验拦截：Markdown、缺封面、超长标题都不触发写入', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const images = await tempImages(t);
  const client = await connect(mock);
  t.after(() => client.close());

  const markdown = await call(client, 'create_draft', {
    title: '标题',
    content_html: '# Markdown 正文\n\n不是 HTML',
    cover_image: images.cover,
  });
  assert.equal(markdown.isError, true);
  assert.ok(markdown.text.includes('CONTENT_INVALID') || markdown.text.includes('校验未通过'));
  assert.ok(markdown.text.includes('Markdown') || markdown.text.includes('HTML'));
  assert.equal(mock.state.shots.draftAdds, 0);

  const noCover = await call(client, 'create_draft', {
    title: '标题',
    content_html: goodHtml(),
  });
  assert.equal(noCover.isError, true);
  assert.ok(noCover.text.includes('封面'));
  assert.equal(mock.state.shots.draftAdds, 0);

  const longTitle = await call(client, 'create_draft', {
    title: '标'.repeat(33),
    content_html: goodHtml(),
    cover_image: images.cover,
  });
  assert.equal(longTitle.isError, true);
  assert.ok(longTitle.text.includes('32'));
  assert.equal(mock.state.shots.draftAdds, 0);

  const bothCover = await call(client, 'create_draft', {
    title: '标题',
    content_html: goodHtml(),
    cover_image: images.cover,
    thumb_media_id: 'thumb-x',
  });
  assert.equal(bothCover.isError, true);
  assert.ok(bothCover.text.includes('只能传一个'));

  const containerColor = await call(client, 'create_draft', {
    title: '标题',
    content_html:
      '<section style="font-size:16px; color:#333333;"><p style="margin:0;">正文</p></section>',
    cover_image: images.cover,
  });
  assert.equal(containerColor.isError, true);
  assert.ok(
    containerColor.text.includes('CONTENT_INVALID') || containerColor.text.includes('校验未通过'),
  );
  assert.ok(containerColor.text.includes('主体容器') || containerColor.text.includes('主体文字'));
  assert.equal(mock.state.shots.draftAdds, 0);

  const paragraphColor = await call(client, 'create_draft', {
    title: '标题',
    content_html:
      '<section style="font-size:16px;"><p style="margin:0; color:#2563eb;">整段设色</p></section>',
    cover_image: images.cover,
  });
  assert.equal(paragraphColor.isError, true);
  assert.ok(
    paragraphColor.text.includes('CONTENT_INVALID') || paragraphColor.text.includes('校验未通过'),
  );
  assert.equal(mock.state.shots.draftAdds, 0);
});

test('草稿管理：get_draft / list_drafts / update_draft / delete_draft', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const images = await tempImages(t);
  const client = await connect(mock);
  t.after(() => client.close());

  const created = await call(client, 'create_draft', {
    title: '原始标题',
    author: '作者甲',
    content_html: goodHtml(),
    cover_image: images.cover,
  });
  assert.equal(created.isError, false, created.text);
  const mediaId = created.json.media_id;

  const got = await call(client, 'get_draft', { media_id: mediaId });
  assert.equal(got.isError, false, got.text);
  assert.equal(got.json.articles[0].title, '原始标题');
  assert.equal(got.json.articles[0].author, '作者甲');
  assert.equal(got.json.articles[0].thumb_media_id, 'thumb-1');
  assert.equal('content' in got.json.articles[0], false);

  const gotFull = await call(client, 'get_draft', { media_id: mediaId, include_content: true });
  assert.ok(gotFull.json.articles[0].content.includes('章节标题'));

  const listed = await call(client, 'list_drafts', { offset: 0, count: 10 });
  assert.equal(listed.isError, false, listed.text);
  assert.equal(listed.json.total_count, 1);
  assert.equal(listed.json.items[0].media_id, mediaId);
  assert.equal(listed.json.items[0].articles[0].title, '原始标题');
  assert.ok(listed.json.items[0].articles[0].contentChars === 0); // no_content 默认 true

  const badCount = await call(client, 'list_drafts', { count: 21 });
  assert.equal(badCount.isError, true);

  const newHtml = goodHtml({ digest: '更新后的摘要', imageSrc: images.png });
  const updated = await call(client, 'update_draft', {
    media_id: mediaId,
    title: '更新后的标题',
    author: '作者乙',
    digest: '更新后的摘要',
    content_html: newHtml,
    cover_image: images.cover,
  });
  assert.equal(updated.isError, false, updated.text);
  assert.equal(updated.json.ok, true);
  assert.equal(updated.json.uploadedContentImages.length, 1);
  assert.equal(updated.json.uploadedCover.media_id, 'thumb-2');
  const afterUpdate = await call(client, 'get_draft', { media_id: mediaId });
  assert.equal(afterUpdate.json.articles[0].title, '更新后的标题');
  assert.equal(afterUpdate.json.articles[0].author, '作者乙');
  assert.equal(afterUpdate.json.articles[0].thumb_media_id, 'thumb-2');

  const deleted = await call(client, 'delete_draft', { media_id: mediaId });
  assert.equal(deleted.isError, false, deleted.text);
  assert.equal(deleted.json.deleted_media_id, mediaId);
  const gone = await call(client, 'get_draft', { media_id: mediaId });
  assert.equal(gone.isError, true);
  assert.ok(gone.text.includes('40007'));
});

test('发布：publish_draft / get_freepublish_status（成功、发布中、审核不通过）/ list_published / 48001', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const images = await tempImages(t);
  const client = await connect(mock);
  t.after(() => client.close());

  const created = await call(client, 'create_draft', {
    title: '待发布文章',
    content_html: goodHtml(),
    cover_image: images.cover,
  });
  const mediaId = created.json.media_id;
  const submitted = await call(client, 'publish_draft', { media_id: mediaId });
  assert.equal(submitted.isError, false, submitted.text);
  assert.equal(submitted.json.ok, true);
  assert.equal(submitted.json.publish_id, 'pub-1');
  assert.ok(submitted.json.message.includes('公开'));
  assert.equal(mock.state.publishSubmits.length, 1);

  const okStatus = await call(client, 'get_freepublish_status', { publish_id: 'pub-1' });
  assert.equal(okStatus.isError, false, okStatus.text);
  assert.equal(okStatus.json.publish_status, 0);
  assert.equal(okStatus.json.success, true);
  assert.equal(okStatus.json.article_urls[0].article_url, 'https://mp.weixin.qq.com/s/final');

  const pending = await call(client, 'get_freepublish_status', { publish_id: 'pub-pending-1' });
  assert.equal(pending.json.pending, true);
  assert.equal(pending.json.status_label, '发布中');

  const failed = await call(client, 'get_freepublish_status', { publish_id: 'pub-fail-1' });
  assert.equal(failed.json.failed, true);
  assert.equal(failed.json.status_label, '平台审核不通过');
  assert.deepEqual(failed.json.fail_idx, [1]);

  const published = await call(client, 'list_published', { count: 5 });
  assert.equal(published.isError, false, published.text);
  assert.equal(published.json.total_count, 1);
  assert.equal(published.json.items[0].article_id, 'art-1');
  assert.equal(published.json.items[0].articles[0].title, '已发布文章');

  mock.state.errorOnce.set('/cgi-bin/freepublish/submit', {
    errcode: 48001,
    errmsg: 'api unauthorized',
  });
  const denied = await call(client, 'publish_draft', { media_id: mediaId });
  assert.equal(denied.isError, true);
  assert.ok(denied.text.includes('48001'));
  assert.ok(denied.text.includes('认证'));
});

test('多公众号实例隔离：各自 token / 备注 / 撮合，共用状态目录不串号', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const images = await tempImages(t);
  const clientA = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => clientA.close());
  const clientB = await connect(mock, {
    WECHAT_MP_STATE_DIR: stateDir,
    WECHAT_MP_NOTE: '测试公众号 B',
    WECHAT_MP_APP_ID: APP_B,
    WECHAT_MP_APP_SECRET: SECRET_B,
    WECHAT_MP_DEFAULT_AUTHOR: '作者B',
  });
  t.after(() => clientB.close());

  const ctxA = await call(clientA, 'get_account_context');
  const ctxB = await call(clientB, 'get_account_context');
  assert.equal(ctxA.json.status, 'ok');
  assert.equal(ctxB.json.status, 'ok');
  assert.equal(ctxA.json.account.note, '测试公众号 A');
  assert.equal(ctxB.json.account.note, '测试公众号 B');
  assert.equal(ctxA.json.account.appId, 'wx11****1111');
  assert.equal(ctxB.json.account.appId, 'wx22****2222');
  assert.notEqual(ctxA.json.account.appId, ctxB.json.account.appId);

  const draftB = await call(clientB, 'create_draft', {
    title: 'B 号文章',
    content_html: goodHtml(),
    cover_image: images.cover,
  });
  assert.equal(draftB.isError, false, draftB.text);
  const draftA = await call(clientA, 'create_draft', {
    title: 'A 号文章',
    content_html: goodHtml(),
    cover_image: images.cover,
  });
  assert.equal(draftA.isError, false, draftA.text);
  const drafts = [...mock.state.drafts.values()];
  assert.equal(drafts.find((item) => item.mediaId === draftA.json.media_id).by, APP_A);
  assert.equal(drafts.find((item) => item.mediaId === draftB.json.media_id).by, APP_B);
  assert.notEqual(ctxA.json.account.appId, ctxB.json.account.appId);

  // 两个 AppID 的缓存文件都存在且不同。
  const fileA = JSON.parse(await readFile(tokenFile(stateDir, APP_A), 'utf8'));
  const fileB = JSON.parse(await readFile(tokenFile(stateDir, APP_B), 'utf8'));
  assert.notEqual(fileA.accessToken, fileB.accessToken);
  assert.ok(fileA.accessToken.startsWith(APP_A));
  assert.ok(fileB.accessToken.startsWith(APP_B));

  // B 客户端工具描述只出现 B 的备注。
  const toolsB = await clientB.listTools();
  assert.ok(toolsB.tools[0].description.includes('测试公众号 B'));
  assert.ok(!toolsB.tools[0].description.includes('测试公众号 A'));
});

test('错误回显脱敏：上游 errmsg 带 AppSecret / token 时在结果里替换为 [REDACTED]', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const client = await connect(mock, { WECHAT_MP_STATE_DIR: stateDir });
  t.after(() => client.close());

  const warm = await call(client, 'get_account_context');
  assert.equal(warm.json.status, 'ok');
  const token = `${APP_A}-token-1`;
  mock.state.errorOnce.set('/cgi-bin/draft/count', {
    errcode: 99999,
    errmsg: `debug secret=${SECRET_A} token=${token}`,
  });
  const ctx = await call(client, 'get_account_context');
  assert.equal(ctx.json.status, 'error');
  assert.ok(ctx.text.includes('[REDACTED]'));
  assert.ok(!ctx.text.includes(SECRET_A));
  assert.ok(!ctx.text.includes(token));
});

test('缺配置与错误 AppID：给出可执行指引，不崩溃', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const client = await connect(mock, {
    WECHAT_MP_STATE_DIR: stateDir,
    WECHAT_MP_APP_ID: '',
    WECHAT_MP_APP_SECRET: '',
    WECHAT_MP_NOTE: '',
  });
  t.after(() => client.close());

  const ctx = await call(client, 'get_account_context');
  assert.equal(ctx.isError, false);
  assert.equal(ctx.json.status, 'not_configured');
  assert.ok(ctx.json.message.includes('管理'));

  const created = await call(client, 'create_draft', {
    title: '标题',
    content_html: goodHtml(),
  });
  assert.equal(created.isError, true);
  assert.ok(created.text.includes('AppID'));

  const badAppId = await connect(mock, {
    WECHAT_MP_STATE_DIR: stateDir,
    WECHAT_MP_APP_ID: 'not-a-wx-appid',
    WECHAT_MP_APP_SECRET: SECRET_A,
  });
  t.after(() => badAppId.close());
  const badCtx = await call(badAppId, 'get_account_context');
  assert.equal(badCtx.json.status, 'not_configured');
  assert.ok(badCtx.json.message.includes('wx'));

  const wrongSecret = await connect(mock, {
    WECHAT_MP_STATE_DIR: await tempStateDir(t),
    WECHAT_MP_APP_ID: APP_A,
    WECHAT_MP_APP_SECRET: 'wrong-secret-value',
  });
  t.after(() => wrongSecret.close());
  const wrongCtx = await call(wrongSecret, 'get_account_context');
  assert.equal(wrongCtx.json.status, 'error');
  assert.ok(wrongCtx.json.message.includes('40125') || wrongCtx.json.message.includes('AppSecret'));
  assert.ok(!wrongCtx.text.includes('wrong-secret-value'));
});
