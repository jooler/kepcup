import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
const serverPath = path.join(tmpdir(), 'kepcup-shiyanpai-post-build', 'server.mjs');

// 每次都按当前源码重建（依赖已缓存时很快），避免命中上一次的旧 bundle。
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

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);

function makeJwt(expSeconds = Math.floor(Date.now() / 1000) + 3600) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub: JSON.stringify({ uniqueId: '1.1.admin' }), exp: expSeconds }),
  ).toString('base64url');
  return `${header}.${payload}.sig`;
}

async function startMock() {
  const state = {
    savedPost: null,
    ossUploads: [],
    posts: 0,
    requests: [],
    delayMemberQueryMs: 0,
  };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      state.requests.push({ method: request.method ?? '', pathname });
      const sendJson = (payload, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };

      if (pathname === '/prod/admin/api/sysUser/current-authorities') {
        return sendJson({ code: 0, msg: 'OK', data: { userId: 1, username: 'admin' } });
      }
      if (pathname === '/prod/admin/api/member/query') {
        const payload = {
          code: 0,
          msg: 'OK',
          data: {
            total: 1,
            list: [{ id: 7, nickName: 'alice', mobile: '13800000000', headImg: '' }],
          },
        };
        if (state.delayMemberQueryMs > 0) {
          setTimeout(() => {
            try {
              if (!response.destroyed) sendJson(payload);
            } catch {
              // 客户端已中止：mock 不需要写回。
            }
          }, state.delayMemberQueryMs);
          return;
        }
        return sendJson(payload);
      }
      if (pathname === '/prod/admin/api/tag') {
        return sendJson({
          code: 0,
          msg: 'OK',
          data: {
            total: 2,
            list: [
              { id: 23, tagName: '基因编辑', tagType: url.searchParams.get('tagType') },
              { id: 21, tagName: '生物医工', tagType: url.searchParams.get('tagType') },
            ],
          },
        });
      }
      if (pathname === '/prod/admin/api/oss/info') {
        return sendJson({
          code: 0,
          msg: 'OK',
          data: {
            accessid: 'test-access-id',
            policy: 'test-policy',
            signature: 'test-signature',
            dir: 'wmshop_temp/',
            host: state.baseUrl,
            cdnDomain: state.baseUrl,
            expire: String(Math.floor(Date.now() / 1000) + 3600),
            type: 'Aliyun',
          },
        });
      }
      if (pathname === '/prod/admin/api/post/save') {
        state.savedPost = JSON.parse(body.toString('utf8'));
        state.posts += 1;
        return sendJson({ code: 0, msg: 'OK', data: 984 });
      }
      if (request.method === 'POST' && pathname === '/') {
        const raw = body.toString('latin1');
        const keyMatch = /name="key"\r\n\r\n([^\r\n]+)/.exec(raw);
        state.ossUploads.push({
          key: keyMatch?.[1] ?? '',
          size: body.length,
          hasFilePart: raw.includes('name="file"'),
        });
        response.writeHead(200, { 'content-type': 'text/plain' });
        response.end();
        return;
      }
      sendJson({ code: 404, msg: 'not found' }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock server has no port');
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    state,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
  };
}

/** @param {{ state: { baseUrl: string } }} mock */
function makeEnv(mock, overrides = {}) {
  const values = {
    SHIYANPAI_JWT: makeJwt(),
    SHIYANPAI_NOTE: '集成测试条目',
    SHIYANPAI_AUTHOR: 'alice',
    SHIYANPAI_SITE: '首页',
    SHIYANPAI_API_BASE: `${mock.state.baseUrl}/prod/admin/api`,
    ...overrides,
  };
  return Object.fromEntries(
    Object.entries({ ...process.env, ...values }).filter(([, value]) => typeof value === 'string'),
  );
}

/** @param {{ state: { baseUrl: string } }} mock */
async function connect(mock, overrides = {}) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [serverPath],
    env: makeEnv(mock, overrides),
  });
  const client = new Client({ name: 'shiyanpai-post-test', version: '0.0.1' });
  await client.connect(transport);
  return client;
}

/** @param {{ content?: Array<{ type: string, text?: string }>, isError?: boolean }} result */
function firstText(result) {
  const item = Array.isArray(result.content)
    ? result.content.find((entry) => entry.type === 'text')
    : undefined;
  return typeof item?.text === 'string' ? item.text : '';
}

test('实研派投稿 MCP server 端到端', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock);
  t.after(() => client.close());

  await t.test('tools/list 暴露三个工具', async () => {
    const result = await client.listTools();
    assert.deepEqual(result.tools.map((tool) => tool.name).sort(), [
      'get_submission_context',
      'list_tags',
      'submit_post',
    ]);
  });

  await t.test('get_submission_context 返回字段说明、预填与标签', async () => {
    const result = await client.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(result.isError, false);
    const data = JSON.parse(firstText(result));
    assert.equal(data.entry.note, '集成测试条目');
    assert.equal(data.entry.site, '首页');
    assert.equal(data.entry.author, 'alice');
    assert.equal(data.auth.status, 'ok');
    assert.deepEqual(
      data.tags.map((tag) => tag.name),
      ['基因编辑', '生物医工'],
    );
    assert.equal(data.missing.includes('title'), true);
    assert.equal(data.missing.includes('content_markdown'), true);
    assert.equal(data.fields.find((field) => field.key === 'author').prefill, 'alice');
  });

  await t.test('list_tags 按站点取标签', async () => {
    const result = await client.callTool({ name: 'list_tags', arguments: { site: '市集' } });
    assert.equal(result.isError, false);
    const data = JSON.parse(firstText(result));
    assert.equal(data.site, '市集');
    assert.equal(data.tags.length, 2);
  });

  await t.test('submit_post 转 Markdown、上传本机图片并提交', async () => {
    mock.state.savedPost = null;
    mock.state.ossUploads.length = 0;
    const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-test-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const imagePath = path.join(dir, 'cover.png');
    await writeFile(imagePath, PNG_1X1);

    const markdown = [
      '# 集成测试标题',
      '',
      '这是一段正文。',
      '',
      '| 列1 | 列2 |',
      '| --- | --- |',
      '| a | b |',
      '',
      `![配图](${imagePath})`,
    ].join('\n');

    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '集成测试投稿',
        summary: '这是一次集成测试',
        content_markdown: markdown,
        cover: imagePath,
        tags: ['基因编辑', '21'],
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const data = JSON.parse(firstText(result));
    assert.equal(data.ok, true);
    assert.equal(data.postId, 984);

    assert.ok(mock.state.savedPost);
    const post = mock.state.savedPost;
    assert.equal(post.userId, 7);
    assert.equal(post.postType, 1);
    assert.equal(post.publishSite, 1);
    assert.equal(post.title, '集成测试投稿');
    assert.equal(post.summary, '这是一次集成测试');
    assert.equal(post.tagIds, '23,21');
    assert.deepEqual(post.demands, []);
    assert.equal(post.content.includes('<h1>集成测试标题</h1>'), true);
    assert.equal(post.content.includes('<table>'), true);
    assert.equal(post.content.includes(`${mock.state.baseUrl}/wmshop_temp/`), true);
    assert.equal(post.coverImg.startsWith(`${mock.state.baseUrl}/wmshop_temp/`), true);
    assert.equal(mock.state.ossUploads.length, 2);
    for (const upload of mock.state.ossUploads) {
      assert.match(upload.key, /^wmshop_temp\/[0-9a-f-]+\.png$/);
      assert.equal(upload.hasFilePart, true);
    }
  });

  await t.test('未知标签被明确拒绝，不产生投稿', async () => {
    mock.state.savedPost = null;
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '未知标签测试',
        content_markdown: '正文',
        cover: `${mock.state.baseUrl}/already-hosted.png`,
        tags: ['不存在的标签'],
      },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /未知标签/);
    assert.equal(mock.state.savedPost, null);
  });

  await t.test('伪装成图片的文本文件被拒绝，不产生上传/投稿', async () => {
    mock.state.savedPost = null;
    mock.state.ossUploads.length = 0;
    const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-fake-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fake = path.join(dir, 'secret.png');
    await writeFile(fake, 'not an image');
    const result = await client.callTool({
      name: 'submit_post',
      arguments: { title: '伪装图片测试', content_markdown: '正文', cover: fake },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /不是支持的图片格式/);
    assert.equal(mock.state.savedPost, null);
    assert.equal(mock.state.ossUploads.length, 0);
  });

  await t.test('content_html 按白名单清洗，正文 data 图片会被上传', async () => {
    mock.state.savedPost = null;
    mock.state.ossUploads.length = 0;
    const dataUri = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
    const malicious =
      '<p><img src="https://example.com/a.png"onerror="alert(1)"></p>' +
      '<p><a href=javascript:alert(1)>x</a></p>' +
      '<script>alert(1)</script>' +
      '<p style="position:fixed;top:0">ok</p>' +
      `<p><img src="${dataUri}" alt="data"></p>`;
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '清洗测试',
        content_html: malicious,
        cover: 'https://example.com/cover.png',
        tags: [],
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const post = mock.state.savedPost;
    assert.ok(post);
    assert.equal(post.content.includes('onerror'), false);
    assert.equal(post.content.includes('javascript:'), false);
    assert.equal(post.content.includes('<script'), false);
    assert.equal(post.content.includes('position:fixed'), false);
    assert.equal(post.content.includes('data:image'), false);
    assert.equal(post.content.includes('<p>ok</p>'), true);
    assert.equal(post.content.includes('<img src="https://example.com/a.png"'), true);
    assert.equal(post.content.includes(`${mock.state.baseUrl}/wmshop_temp/`), true);
    assert.equal(post.coverImg, 'https://example.com/cover.png');
    assert.equal(post.tagIds, '');
    assert.equal(mock.state.ossUploads.length, 1);
  });

  await t.test('取消在途投稿后不会继续调用 post/save', async () => {
    mock.state.savedPost = null;
    mock.state.ossUploads.length = 0;
    mock.state.delayMemberQueryMs = 800;
    const savesBefore = mock.state.requests.filter((request) =>
      request.pathname.endsWith('/post/save'),
    ).length;
    const controller = new AbortController();
    const pending = client.callTool(
      {
        name: 'submit_post',
        arguments: {
          title: '取消测试',
          content_markdown: '正文',
          cover: 'https://example.com/cover.png',
          author: 'slow-query',
        },
      },
      undefined,
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 120);
    await assert.rejects(pending);
    // 等过 mock 的 member/query 延迟：没有取消的话此时已经继续往下走到 post/save。
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(
      mock.state.requests.filter((request) => request.pathname.endsWith('/post/save')).length,
      savesBefore,
    );
    assert.equal(mock.state.savedPost, null);
    mock.state.delayMemberQueryMs = 0;
  });
});

test('缺少 API token 时上下文仍可读、投稿明确失败', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const client = await connect(mock, { SHIYANPAI_JWT: '' });
  t.after(() => client.close());

  const context = await client.callTool({ name: 'get_submission_context', arguments: {} });
  assert.equal(context.isError, false);
  const data = JSON.parse(firstText(context));
  assert.equal(data.auth.status, 'missing');

  const submit = await client.callTool({
    name: 'submit_post',
    arguments: { title: 'x', content_markdown: '正文', cover: 'https://example.com/cover.png' },
  });
  assert.equal(submit.isError, true);
  assert.match(firstText(submit), /API token/);
});
