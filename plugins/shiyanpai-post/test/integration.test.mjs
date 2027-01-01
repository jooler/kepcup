import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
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

const MOBILE = '13800000000';
const CODE = '246810';
const TOKEN = 'mock.member.token.value';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);
const MP4_HEADER = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00, 0x00,
]);

const CATEGORIES = [
  { id: 11, name: '科研方法', site: 1, sort: 3 },
  { id: 12, name: '实验技巧', site: 1, sort: 2 },
  { id: 21, name: '科研转化', site: 2, sort: 1 },
];

function makeJwt(expSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.sig`;
}

/** 后台「我的发布」行（AppPostMineDto）的 mock 数据。 */
function makeMineRow(id, overrides = {}) {
  return {
    id,
    postType: 1,
    publishSite: 1,
    title: `帖子 ${id}`,
    summary: `简介 ${id}`,
    coverImg: 'https://cdn.example/cover.png',
    images: [],
    videoUrl: null,
    tagNames: '',
    categoryId: 11,
    categoryName: '科研方法',
    topics: [],
    original: false,
    originalFlag: 0,
    gmtCreated: '2026-12-29 10:00:00',
    publishTime: null,
    readCount: 0,
    likeCount: 0,
    commentCount: 0,
    collectCount: 0,
    auditResult: 1,
    statusText: '审核中',
    rePublishable: false,
    rejectReason: '',
    sensitiveStatus: 1,
    auditStatus: 1,
    ...overrides,
  };
}

async function startMock() {
  const state = {
    baseUrl: '',
    mobile: MOBILE,
    code: CODE,
    token: TOKEN,
    smsRateLimited: false,
    smsRequests: [],
    loginRequests: [],
    submitted: [],
    ossUploads: [],
    requests: [],
    submitResult: null,
    minePosts: [],
    mineRequests: [],
    mineHttpStatus: 0,
    categoryRequired: false,
    categoryMode: 'category',
    categories: CATEGORIES,
    categoryRequests: [],
    delayTagMs: 0,
    delaySubmitMs: 0,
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
      const authorized = (request.headers.authorization ?? '') === state.token;
      const requireAuth = () => {
        if (authorized) return true;
        sendJson({ code: 40003, msg: 'token 过期' });
        return false;
      };

      if (pathname === '/wechat/api/sms/sendCode') {
        state.smsRequests.push({
          mobile: url.searchParams.get('mobile'),
          scene: url.searchParams.get('scene'),
        });
        if (state.smsRateLimited) return sendJson({ code: 40000, msg: '发送过于频繁' });
        return sendJson({ code: 0, msg: 'OK', data: null });
      }
      if (pathname === '/wechat/auth/token') {
        state.loginRequests.push({
          mobile: url.searchParams.get('mobile'),
          verificationCode: url.searchParams.get('verificationCode'),
          type: url.searchParams.get('type'),
        });
        if (
          url.searchParams.get('mobile') !== state.mobile ||
          url.searchParams.get('verificationCode') !== state.code ||
          url.searchParams.get('type') !== '1'
        ) {
          return sendJson({ code: 50000, msg: '验证码输入有误' });
        }
        return sendJson({ code: 0, msg: 'OK', data: state.token });
      }
      if (pathname === '/wechat/web/member/mine') {
        if (!requireAuth()) return;
        return sendJson({
          code: 0,
          msg: 'OK',
          data: {
            userId: 56,
            nickName: '研究员',
            mobile: MOBILE,
            postPermission: 1,
            headImg: 'https://cdn.example/avatar.png',
          },
        });
      }
      if (pathname === '/wechat/post/content-config') {
        if (state.delayTagMs > 0) {
          const payload = {
            code: 0,
            msg: 'OK',
            data: { categoryMode: state.categoryMode, categoryRequired: state.categoryRequired },
          };
          setTimeout(() => {
            try {
              if (!response.destroyed) sendJson(payload);
            } catch {
              // 客户端已中止：mock 不需要写回。
            }
          }, state.delayTagMs);
          return;
        }
        return sendJson({
          code: 0,
          msg: 'OK',
          data: { categoryMode: state.categoryMode, categoryRequired: state.categoryRequired },
        });
      }
      if (pathname === '/wechat/post/category/list') {
        const site = Number(url.searchParams.get('site'));
        state.categoryRequests.push(site);
        return sendJson({
          code: 0,
          msg: 'OK',
          data: state.categories.filter((item) => item.site === site),
        });
      }
      if (pathname === '/wechat/api/oss/info') {
        if (!requireAuth()) return;
        return sendJson({
          code: 0,
          msg: 'OK',
          data: {
            accessid: 'test-access-id',
            policy: 'test-policy',
            signature: 'test-signature',
            dir: 'wmshop_temp/',
            host: `${state.baseUrl}/oss`,
            cdnDomain: `${state.baseUrl}/cdn`,
          },
        });
      }
      if (pathname === '/wechat/post/mine') {
        const params = url.searchParams;
        state.mineRequests.push(Object.fromEntries(params.entries()));
        if (state.mineHttpStatus > 0) {
          sendJson({ code: state.mineHttpStatus, msg: 'unauthorized' }, state.mineHttpStatus);
          return;
        }
        if (!requireAuth()) return;
        const pageNum = Number(params.get('pageNum') ?? 1);
        const pageSize = Number(params.get('pageSize') ?? 10);
        const auditResult = params.get('auditResult');
        const postType = params.get('postType');
        const publishSite = params.get('publishSite');
        let rows = state.minePosts.slice();
        if (auditResult !== null)
          rows = rows.filter((row) => String(row.auditResult) === auditResult);
        if (postType !== null) rows = rows.filter((row) => String(row.postType) === postType);
        if (publishSite !== null)
          rows = rows.filter((row) => String(row.publishSite) === publishSite);
        const start = (pageNum - 1) * pageSize;
        return sendJson({
          code: 0,
          msg: 'OK',
          data: { total: rows.length, list: rows.slice(start, start + pageSize) },
        });
      }
      if (pathname === '/wechat/post/submit') {
        if (!requireAuth()) return;
        const payload = JSON.parse(body.toString('utf8'));
        state.submitted.push(payload);
        const respond = () => sendJson({ code: 0, msg: 'OK', data: state.submitResult });
        if (state.delaySubmitMs > 0) {
          setTimeout(() => {
            try {
              if (!response.destroyed) respond();
            } catch {
              // 忽略已中止的连接。
            }
          }, state.delaySubmitMs);
          return;
        }
        return respond();
      }
      if (request.method === 'POST' && pathname === '/oss') {
        const raw = body.toString('latin1');
        state.ossUploads.push({
          key: /name="key"\r\n\r\n([^\r\n]+)/.exec(raw)?.[1] ?? '',
          filename: /name="file"; filename="([^"]*)"/.exec(raw)?.[1] ?? '',
          contentType:
            /name="file"; filename="[^"]*"\r\nContent-Type: ([^\r\n]+)/.exec(raw)?.[1] ?? '',
          size: body.length,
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

/**
 * 假的应用渲染桥（与桌面端同一个 JSON 契约）：POST /render → 抓页面 URL → 返回 PNG。
 * state.renders 记录每次取到的页面 HTML，用来断言长文版式。
 */
async function startFakeBridge() {
  const state = { token: 'b'.repeat(64), renders: [], fail: false, url: '' };
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/render') {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', async () => {
      if (request.headers.authorization !== `Bearer ${state.token}`) {
        response.writeHead(401).end();
        return;
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (state.fail) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: '模拟渲染失败' }));
        return;
      }
      try {
        const page = await fetch(body.url);
        const html = await page.text();
        state.renders.push({
          width: body.width,
          height: body.height,
          scale: body.scale,
          timeoutMs: body.timeoutMs,
          html,
        });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            ok: true,
            data: PNG_1X1.toString('base64'),
            width: body.width * body.scale,
            height: body.height * body.scale,
            warnings: [],
          }),
        );
      } catch {
        response.writeHead(500).end();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  state.url = `http://127.0.0.1:${address.port}/render`;
  return {
    state,
    close: () =>
      new Promise((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error === undefined ? resolve() : reject(error)));
      }),
    /** 写一份桌面端同款描述文件，返回路径。 */
    async descriptor(dir) {
      const file = path.join(dir, 'poster-render-bridge.json');
      await writeFile(
        file,
        JSON.stringify({ version: 1, url: state.url, token: state.token, pid: process.pid }),
      );
      return file;
    },
  };
}

/**
 * @param {{ state: { baseUrl: string } }} mock
 * @returns {Record<string, string>}
 */
function makeEnv(mock, overrides = {}) {
  const values = {
    SHIYANPAI_NOTE: '集成测试条目',
    SHIYANPAI_MOBILE: MOBILE,
    SHIYANPAI_API_BASE: `${mock.state.baseUrl}/wechat`,
    // 默认模拟「支持管理界面登录」的新宿主；旧宿主用例显式清空。
    KEPCUP_INSTANCE_LOGIN_UI: '1',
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

/** @param {{ state: { baseUrl: string } }} mock */
async function tempStateDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sessionFile(dir, mobile) {
  const hash = createHash('sha256').update(mobile).digest('hex').slice(0, 24);
  return path.join(dir, `session-${hash}.json`);
}

/** @param {import('@modelcontextprotocol/sdk/client/index.js').Client} client */
async function login(client, code = CODE) {
  const sent = await client.callTool({ name: 'send_login_code', arguments: {} });
  assert.equal(sent.isError, false, firstText(sent));
  const result = await client.callTool({
    name: 'login_with_code',
    arguments: { verification_code: code },
  });
  return result;
}

test('实研派投稿 MCP server 端到端（手机号验证码登录）', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  let client = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
  t.after(() => client.close());
  /** 管理界面登录动作的临时进程（宿主注入 KEPCUP_INSTANCE_LOGIN=1）。 */
  const loginClient = await connect(mock, {
    SHIYANPAI_STATE_DIR: stateDir,
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => loginClient.close());

  await t.test(
    'tools/list：普通进程只有 4 个内容工具；标签工具已删除；登录工具只在登录临时进程里',
    async () => {
      const content = await client.listTools();
      assert.deepEqual(content.tools.map((tool) => tool.name).sort(), [
        'get_submission_context',
        'list_categories',
        'list_my_submissions',
        'submit_post',
      ]);
      const queries = content.tools.find((tool) => tool.name === 'list_my_submissions');
      assert.deepEqual(queries.annotations, { readOnlyHint: true, openWorldHint: true });
      const categoriesTool = content.tools.find((tool) => tool.name === 'list_categories');
      assert.deepEqual(categoriesTool.annotations, { readOnlyHint: true, openWorldHint: true });

      const submit = content.tools.find((tool) => tool.name === 'submit_post');
      const props = submit.inputSchema.properties;
      assert.equal('tags' in props, false);
      for (const key of [
        'post_type',
        'publish_site',
        'title',
        'summary',
        'content_markdown',
        'content_html',
        'images',
        'category_id',
        'cover',
        'allow_copy',
        'declare_original',
        'video_url',
        'video_width',
        'video_height',
        'demands',
        'draft_id',
      ]) {
        assert.ok(key in props, `submit_post 缺少参数 ${key}`);
      }
      assert.deepEqual(props.images.type, 'array');
      assert.equal(props.category_id.type, 'integer');
      assert.equal(props.allow_copy.type, 'boolean');

      const loginTools = await loginClient.listTools();
      assert.deepEqual(loginTools.tools.map((tool) => tool.name).sort(), [
        'login_with_code',
        'send_login_code',
      ]);
      // 普通进程里即使猜到名字也调不到登录工具。
      const guessed = await client.callTool({ name: 'send_login_code', arguments: {} });
      assert.equal(guessed.isError, true);

      // 旧宿主（不带 LOGIN_UI 标记）：登录工具仍对 Bot 暴露，否则那些版本永远登录不了。
      const legacy = await connect(mock, {
        SHIYANPAI_STATE_DIR: stateDir,
        KEPCUP_INSTANCE_LOGIN_UI: '',
      });
      t.after(() => legacy.close());
      const legacyTools = await legacy.listTools();
      assert.deepEqual(legacyTools.tools.map((tool) => tool.name).sort(), [
        'get_submission_context',
        'list_categories',
        'list_my_submissions',
        'login_with_code',
        'send_login_code',
        'submit_post',
      ]);
    },
  );

  await t.test('未登录：上下文说明登录流程与配置，投稿明确失败', async () => {
    const context = await client.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(context.isError, false);
    const data = JSON.parse(firstText(context));
    assert.equal(data.entry.note, '集成测试条目');
    assert.equal(data.entry.mobile, '138****0000');
    assert.equal(data.login.loggedIn, false);
    assert.equal(data.login.status, 'logged_out');
    assert.deepEqual(data.contentConfig, { categoryMode: 'category', categoryRequired: false });
    assert.deepEqual(
      data.categories.map((group) => [group.site, group.categories.length]),
      [
        ['首页', 2],
        ['市集', 1],
      ],
    );
    assert.equal('tags' in data, false);
    assert.ok(data.parameters.length >= 14);
    assert.equal(
      data.parameters.some((field) => 'prefill' in field),
      false,
    );
    assert.equal(
      data.parameters.some((field) => field.key === 'tags'),
      false,
    );

    // 游客也能读 content-config / 类别（两个接口都不需要登录）。
    const categories = await client.callTool({ name: 'list_categories', arguments: {} });
    assert.equal(categories.isError, false, firstText(categories));
    const categoriesData = JSON.parse(firstText(categories));
    assert.deepEqual(categoriesData.contentConfig, {
      categoryMode: 'category',
      categoryRequired: false,
    });
    assert.deepEqual(
      categoriesData.groups[0].categories.map((item) => [item.id, item.name]),
      [
        [11, '科研方法'],
        [12, '实验技巧'],
      ],
    );

    const submit = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: 'x',
        content_markdown: '正文',
      },
    });
    assert.equal(submit.isError, true);
    assert.match(firstText(submit), /扩展中心/);
    assert.equal(mock.state.submitted.length, 0);
  });

  await t.test('登录：发送验证码 → 验证码错误被拒绝 → 正确验证码写入本地凭据', async () => {
    const sent = await loginClient.callTool({ name: 'send_login_code', arguments: {} });
    assert.equal(sent.isError, false, firstText(sent));
    const sentData = JSON.parse(firstText(sent));
    assert.equal(sentData.mobile, '138****0000');
    assert.deepEqual(mock.state.smsRequests.at(-1), {
      mobile: MOBILE,
      scene: 'MOBILE_LOGIN',
    });

    const wrong = await loginClient.callTool({
      name: 'login_with_code',
      arguments: { verification_code: '111111' },
    });
    assert.equal(wrong.isError, true);
    assert.match(firstText(wrong), /验证码/);

    const ok = await login(loginClient);
    assert.equal(ok.isError, false, firstText(ok));
    const loggedIn = JSON.parse(firstText(ok));
    assert.equal(loggedIn.ok, true);
    assert.equal(loggedIn.account.userId, 56);
    assert.equal(loggedIn.account.nickName, '研究员');
    assert.equal(firstText(ok).includes(mock.state.token), false);

    const file = sessionFile(stateDir, MOBILE);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.token, mock.state.token);
    assert.equal(JSON.stringify(saved).includes(MOBILE), false);
    // 凭据按手机号存在本机、跨进程共享：内容进程重新拉起才能加载到它。
    await client.close();
    client = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });

    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    }
  });

  await t.test('凭据跨进程复用：新进程只凭本地保存的 token 就是已登录', async () => {
    const second = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
    t.after(() => second.close());
    const context = await second.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(context.isError, false);
    const data = JSON.parse(firstText(context));
    assert.equal(data.login.status, 'ok');
    assert.equal(data.login.loggedIn, true);
    assert.equal(data.login.account.userId, 56);
    assert.equal(data.categories.length, 2);
    assert.equal(firstText(context).includes(mock.state.token), false);
  });

  await t.test('不同手机号不复用凭据', async () => {
    const other = await connect(mock, {
      SHIYANPAI_STATE_DIR: stateDir,
      SHIYANPAI_MOBILE: '13900000000',
    });
    t.after(() => other.close());
    const context = await other.callTool({ name: 'get_submission_context', arguments: {} });
    const data = JSON.parse(firstText(context));
    assert.equal(data.login.status, 'logged_out');
  });

  await t.test('list_categories 返回两站点类别，也可只取一个站点', async () => {
    const both = await client.callTool({ name: 'list_categories', arguments: {} });
    assert.equal(both.isError, false);
    const groups = JSON.parse(firstText(both)).groups;
    assert.deepEqual(
      groups.map((group) => [group.site, group.categories.length]),
      [
        ['首页', 2],
        ['市集', 1],
      ],
    );
    assert.deepEqual(groups[0].categories[0], {
      id: 11,
      name: '科研方法',
      site: 1,
      sort: 3,
    });

    const market = await client.callTool({ name: 'list_categories', arguments: { site: '市集' } });
    const single = JSON.parse(firstText(market));
    assert.equal(single.site, '市集');
    assert.deepEqual(
      single.categories.map((item) => item.name),
      ['科研转化'],
    );
    assert.equal(mock.state.categoryRequests.at(-1), 2);
  });

  await t.test(
    'submit_post 组图：images 有序上传、正文按纯文本提交、封面默认第一张、publishExt=desktop-gallery',
    async () => {
      mock.state.submitted.length = 0;
      mock.state.ossUploads.length = 0;
      const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-files-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const firstPath = path.join(dir, 'first.png');
      const secondPath = path.join(dir, 'second.png');
      const demandPath = path.join(dir, 'demand.png');
      await writeFile(firstPath, PNG_1X1);
      await writeFile(secondPath, PNG_1X1);
      await writeFile(demandPath, PNG_1X1);
      const dataUri = `data:image/png;base64,${PNG_1X1.toString('base64')}`;

      const result = await client.callTool({
        name: 'submit_post',
        arguments: {
          publish_site: '市集',
          title: '组图投稿',
          summary: '组图简介',
          content_markdown: '纯文本描述 #多组学 **不转 HTML**',
          images: [firstPath, 'https://cdn.example/remote.png', dataUri, secondPath],
          category_id: 21,
          declare_original: true,
          allow_copy: false,
          demands: [
            { description: '求购抗体', amount: 1200, img: demandPath },
            { name: '求合作', amount: 0 },
          ],
        },
      });
      assert.equal(result.isError, false, firstText(result));
      const data = JSON.parse(firstText(result));
      assert.equal(data.ok, true);
      assert.equal(data.mode, '组图');
      assert.equal(data.postType, '图文');
      assert.equal(data.site, '市集');
      assert.equal(data.imageCount, 4);
      assert.deepEqual(data.category, { id: 21, name: '科研转化' });
      assert.equal(data.allowCopy, false);
      assert.equal(data.declareOriginal, true);
      assert.match(data.message, /list_my_submissions/);
      assert.equal(firstText(result).includes(mock.state.token), false);

      assert.equal(mock.state.submitted.length, 1);
      const post = mock.state.submitted[0];
      assert.equal('userId' in post, false);
      assert.equal('tagIds' in post, false);
      assert.equal(post.postType, 1);
      assert.equal(post.publishSite, 2);
      assert.equal(post.title, '组图投稿');
      assert.equal(post.summary, '组图简介');
      // 组图正文按纯文本直接提交，不做 Markdown → HTML。
      assert.equal(post.content, '纯文本描述 #多组学 **不转 HTML**');
      assert.equal(post.content.includes('<p>'), false);
      assert.equal(post.categoryId, 21);
      assert.equal(post.declareOriginal, true);
      assert.equal(post.allowCopy, false);
      assert.equal(post.images.length, 4);
      assert.equal(post.images[1], 'https://cdn.example/remote.png');
      assert.equal(post.images[0].startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
      assert.equal(post.images[2].startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
      assert.equal(post.images[3].startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
      // 未传 cover → 封面回退 images[0]。
      assert.equal(post.coverImg, post.images[0]);
      assert.equal(post.demands.length, 2);
      assert.equal(post.demands[0].amount, 1200);
      assert.equal(post.demands[0].img.startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
      assert.equal(post.demands[1].amount, 0);
      assert.equal(post.demands[1].img, '');
      const publishExt = JSON.parse(post.publishExt);
      assert.equal(publishExt.v, 1);
      assert.equal(publishExt.source, 'desktop-gallery');
      assert.equal(publishExt.activeIndex, 0);
      assert.equal(publishExt.categoryId, 21);
      assert.equal(publishExt.declareOriginal, true);
      assert.equal(publishExt.allowCopy, false);
      assert.equal(publishExt.content, '纯文本描述 #多组学 **不转 HTML**');
      assert.equal(publishExt.summary, '组图简介');
      assert.equal(publishExt.images.length, 4);
      // 上传：3 张本机/data 图 + 1 张需求图（远程 URL 直接记录，不下载）。
      assert.equal(mock.state.ossUploads.length, 4);
      for (const upload of mock.state.ossUploads) {
        assert.match(upload.key, /^wmshop_temp\/[0-9a-f-]+\.png$/);
        assert.equal(upload.filename.endsWith('.png'), true);
        assert.equal(upload.contentType, 'image/png');
      }
    },
  );

  await t.test(
    '组图支持显式 cover（优先于 images[0]），且组图 + content_html 在本地被拒',
    async () => {
      mock.state.submitted.length = 0;
      mock.state.ossUploads.length = 0;
      const rejected = await client.callTool({
        name: 'submit_post',
        arguments: {
          title: '富文本组图',
          content_html: '<p><img src="https://example.com/a.png">富文本正文</p>',
          images: ['https://example.com/1.png'],
          cover: 'https://example.com/cover.png',
        },
      });
      assert.equal(rejected.isError, true);
      assert.match(firstText(rejected), /只支持纯文本/);
      assert.match(firstText(rejected), /content_markdown/);
      assert.equal(mock.state.submitted.length, 0);
      assert.equal(mock.state.ossUploads.length, 0);

      const result = await client.callTool({
        name: 'submit_post',
        arguments: {
          title: '显式封面组图',
          content_markdown: '纯文本描述 #话题',
          images: ['https://example.com/1.png'],
          cover: 'https://example.com/cover.png',
        },
      });
      assert.equal(result.isError, false, firstText(result));
      const post = mock.state.submitted[0];
      assert.equal(post.content, '纯文本描述 #话题');
      assert.equal(post.content.includes('<'), false);
      assert.equal(post.coverImg, 'https://example.com/cover.png');
      assert.deepEqual(post.images, ['https://example.com/1.png']);
      assert.equal(post.categoryId === undefined, true);
      assert.equal(mock.state.ossUploads.length, 0);
    },
  );

  await t.test('组图正文超过 1000 字、图片超过 54 张都在本地拒绝', async () => {
    mock.state.submitted.length = 0;
    const tooLong = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '超长描述',
        content_markdown: '字'.repeat(1001),
        images: ['https://example.com/1.png'],
      },
    });
    assert.equal(tooLong.isError, true);
    assert.match(firstText(tooLong), /最多 1000 字/);

    const tooMany = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '太多图',
        content_markdown: 'x',
        images: Array.from({ length: 55 }, (_, index) => `https://example.com/${index}.png`),
      },
    });
    assert.equal(tooMany.isError, true);
    assert.match(firstText(tooMany), /最多 54 张/);
    assert.equal(mock.state.submitted.length, 0);
  });

  await t.test(
    '类别：平台要求必填时缺失本地报错并列出可用类别；非法类别被拒；合法类别通过',
    async () => {
      mock.state.submitted.length = 0;
      mock.state.categoryRequired = true;
      try {
        const missing = await client.callTool({
          name: 'submit_post',
          arguments: {
            title: '缺类别',
            content_markdown: '描述',
            images: ['https://example.com/1.png'],
          },
        });
        assert.equal(missing.isError, true);
        assert.match(firstText(missing), /类别/);
        assert.match(firstText(missing), /科研方法（id=11）/);
        assert.match(firstText(missing), /实验技巧（id=12）/);
        assert.equal(mock.state.submitted.length, 0);

        const wrongSite = await client.callTool({
          name: 'submit_post',
          arguments: {
            title: '类别不属于站点',
            publish_site: '市集',
            content_markdown: '描述',
            images: ['https://example.com/1.png'],
            category_id: 11,
          },
        });
        assert.equal(wrongSite.isError, true);
        assert.match(firstText(wrongSite), /不是市集的可用类别/);
        assert.match(firstText(wrongSite), /科研转化（id=21）/);

        const ok = await client.callTool({
          name: 'submit_post',
          arguments: {
            title: '带类别',
            content_markdown: '描述',
            images: ['https://example.com/1.png'],
            category_id: '11',
          },
        });
        assert.equal(ok.isError, false, firstText(ok));
        assert.equal(mock.state.submitted[0].categoryId, 11);
        assert.deepEqual(JSON.parse(firstText(ok)).category, { id: 11, name: '科研方法' });
      } finally {
        mock.state.categoryRequired = false;
      }
    },
  );

  await t.test('首页帖带需求被拒绝，不产生投稿', async () => {
    mock.state.submitted.length = 0;
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '首页需求',
        content_markdown: '正文',
        images: ['https://example.com/1.png'],
        demands: [{ description: 'x', amount: 1 }],
      },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /只有市集帖/);
    assert.equal(mock.state.submitted.length, 0);
  });

  await t.test('submit_post 视频：校验 MP4 文件头、提交宽高与声明字段', async () => {
    mock.state.submitted.length = 0;
    mock.state.ossUploads.length = 0;
    const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-video-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const videoPath = path.join(dir, 'clip.mp4');
    await writeFile(videoPath, MP4_HEADER);

    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        post_type: '视频',
        title: '视频投稿',
        summary: '视频说明',
        cover: 'https://example.com/cover.png',
        video_url: videoPath,
        video_width: 1920,
        video_height: 1080,
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const data = JSON.parse(firstText(result));
    assert.equal(data.mode, '视频');
    assert.equal(data.videoUrl.startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
    const post = mock.state.submitted[0];
    assert.equal(post.postType, 2);
    assert.equal(post.content, '');
    assert.equal(post.videoUrl, data.videoUrl);
    assert.equal(post.videoWidth, 1920);
    assert.equal(post.videoHeight, 1080);
    assert.equal(post.declareOriginal, false);
    assert.equal(post.allowCopy, true);
    assert.equal('images' in post, false);
    assert.equal('tagIds' in post, false);
    assert.equal(mock.state.ossUploads.length, 1);
    assert.equal(mock.state.ossUploads[0].contentType, 'video/mp4');
    assert.equal(mock.state.ossUploads[0].key.endsWith('.mp4'), true);

    const withImages = await client.callTool({
      name: 'submit_post',
      arguments: {
        post_type: '视频',
        title: '视频带图',
        summary: '说明',
        cover: 'https://example.com/cover.png',
        video_url: 'https://example.com/a.mp4',
        video_width: 1920,
        video_height: 1080,
        images: ['https://example.com/1.png'],
      },
    });
    assert.equal(withImages.isError, true);
    assert.match(firstText(withImages), /不要传 images/);
  });

  await t.test('伪装成图片的文本文件被拒绝，不产生上传/投稿', async () => {
    mock.state.submitted.length = 0;
    mock.state.ossUploads.length = 0;
    const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-fake-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const fake = path.join(dir, 'secret.png');
    await writeFile(fake, 'not an image');
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '伪装图片测试',
        content_markdown: '正文',
        images: [fake],
      },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /不是支持的图片格式/);
    assert.equal(mock.state.submitted.length, 0);
    assert.equal(mock.state.ossUploads.length, 0);
  });

  await t.test('取消在途投稿后不会继续调用 post/submit', async () => {
    mock.state.submitted.length = 0;
    mock.state.delayTagMs = 800;
    const submitsBefore = mock.state.requests.filter((request) =>
      request.pathname.endsWith('/post/submit'),
    ).length;
    const controller = new AbortController();
    const pending = client.callTool(
      {
        name: 'submit_post',
        arguments: {
          title: '取消测试',
          content_markdown: '正文',
          images: ['https://example.com/1.png'],
        },
      },
      undefined,
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 120);
    await assert.rejects(pending);
    // 等过 mock 的 content-config 延迟：没有取消的话此时已经继续往下走到 post/submit。
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(
      mock.state.requests.filter((request) => request.pathname.endsWith('/post/submit')).length,
      submitsBefore,
    );
    assert.equal(mock.state.submitted.length, 0);
    mock.state.delayTagMs = 0;
  });

  await t.test('服务端判定凭据失效：上下文回到未登录；管理界面重新登录即恢复', async () => {
    const seeded = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
    t.after(() => seeded.close());
    mock.state.token = 'rotated.token';
    const context = await seeded.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(JSON.parse(firstText(context)).login.status, 'logged_out');
    await assert.rejects(readFile(sessionFile(stateDir, MOBILE), 'utf8'), /ENOENT/);
    mock.state.token = TOKEN;

    const relogged = await login(loginClient);
    assert.equal(relogged.isError, false, firstText(relogged));
    assert.equal((await stat(sessionFile(stateDir, MOBILE))).isFile(), true);
    const recovered = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
    t.after(() => recovered.close());
    const after = await recovered.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(JSON.parse(firstText(after)).login.status, 'ok');
  });
});

test('写长文：渲染桥出页面图、content 存原文纯文本、publishExt=desktop-longform、临时文件清理', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const bridge = await startFakeBridge();
  t.after(() => bridge.close());
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-longform-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridgeFile = await bridge.descriptor(dir);
  const stateDir = await tempStateDir(t);
  const env = { SHIYANPAI_STATE_DIR: stateDir, SHIYANPAI_RENDER_BRIDGE_FILE: bridgeFile };
  const loginClient = await connect(mock, { ...env, KEPCUP_INSTANCE_LOGIN: '1' });
  t.after(() => loginClient.close());
  const client = await connect(mock, env);
  t.after(() => client.close());
  assert.equal((await login(loginClient)).isError, false);

  const before = new Set(await readdir(tmpdir()));
  mock.state.submitted.length = 0;
  mock.state.ossUploads.length = 0;
  bridge.state.renders.length = 0;

  const markdown = [
    '# 第一章 引言',
    '',
    '这是一段用来验证长文排版的中文正文，开启「允许复制全文」时读者能复制完整原文。',
    '',
    '- 第一项',
    '- 第二项',
    '',
    '| 列一 | 列二 |',
    '| --- | --- |',
    '| a | b |',
  ].join('\n');

  const result = await client.callTool({
    name: 'submit_post',
    arguments: {
      title: '长文投稿',
      content_markdown: markdown,
      category_id: 12,
    },
  });
  assert.equal(result.isError, false, firstText(result));
  const data = JSON.parse(firstText(result));
  assert.equal(data.mode, '写长文');
  assert.equal(data.postType, '图文');
  assert.equal(data.site, '首页');
  assert.equal(data.allowCopy, true);
  assert.equal(data.declareOriginal, false);
  assert.ok(data.imageCount >= 2, `imageCount=${data.imageCount}`);
  assert.equal(data.pages.total, data.imageCount);
  assert.equal(data.pages.cover, 1);
  assert.equal(data.coverUrl, data.images ?? data.coverUrl);
  // summary 留空 → 自动取正文前 120 字。
  assert.ok(data.summary.length > 0 && data.summary.length <= 121);
  assert.equal(data.summary.startsWith('第一章 引言'), true);

  assert.equal(mock.state.submitted.length, 1);
  const post = mock.state.submitted[0];
  assert.equal(post.postType, 1);
  assert.equal(post.publishSite, 1);
  assert.equal(post.title, '长文投稿');
  assert.equal(post.content.includes('<'), false, 'content 必须是原文纯文本，不能是 HTML');
  assert.equal(post.content.startsWith('第一章 引言\n'), true);
  assert.equal(post.content.includes('- 第一项'), true);
  assert.equal(post.content.includes('a\tb'), true);
  assert.equal(post.summary, data.summary);
  assert.equal(post.categoryId, 12);
  assert.equal(post.declareOriginal, false);
  assert.equal(post.allowCopy, true);
  assert.equal(post.images.length, data.imageCount);
  assert.equal(post.coverImg, post.images[0]);
  assert.equal(post.images.length, bridge.state.renders.length);
  assert.equal(mock.state.ossUploads.length, post.images.length);
  for (const upload of mock.state.ossUploads) {
    assert.equal(upload.filename.endsWith('.png'), true);
    assert.equal(upload.contentType, 'image/png');
  }
  const publishExt = JSON.parse(post.publishExt);
  assert.equal(publishExt.v, 1);
  assert.equal(publishExt.source, 'desktop-longform');
  assert.equal(publishExt.categoryId, 12);
  assert.equal(publishExt.declareOriginal, false);
  assert.equal(publishExt.allowCopy, true);
  assert.equal(publishExt.summary, data.summary);
  assert.equal(publishExt.longform.templateId, 'clear');
  assert.equal(publishExt.longform.paletteId, 'white');
  assert.equal(publishExt.longform.fontId, 'sans');
  assert.equal(publishExt.longform.coverMode, 'template');
  assert.equal(publishExt.longform.rawText.includes('<h1>第一章 引言</h1>'), true);

  // 渲染桥收到的每一页：375×500 逻辑画布 × scale 3；第 1 页是封面，其余带页码。
  assert.equal(bridge.state.renders[0].width, 375);
  assert.equal(bridge.state.renders[0].height, 500);
  assert.equal(bridge.state.renders[0].scale, 3);
  const coverHtml = bridge.state.renders[0].html;
  assert.equal(coverHtml.includes('LONGFORM · 长文'), true);
  assert.equal(coverHtml.includes('长文投稿'), true);
  assert.equal(coverHtml.includes('研究员'), true);
  const total = post.images.length;
  for (let index = 1; index < bridge.state.renders.length; index += 1) {
    const html = bridge.state.renders[index].html;
    assert.equal(html.includes(`>${index + 1}/${total}<`), true);
    assert.equal(html.includes('研究员 · 长文投稿'), true);
    assert.equal(html.includes('pageInner prose'), true);
  }
  // 提交后系统临时目录里不留下页面图。
  const after = await readdir(tmpdir());
  const leaked = after.filter(
    (name) => name.startsWith('shiyanpai-longform-') && !before.has(name),
  );
  assert.deepEqual(leaked, []);
});

test('写长文：allow_copy / declare_original / 自定义封面 / 各种本地拒绝', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const bridge = await startFakeBridge();
  t.after(() => bridge.close());
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-longform2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridgeFile = await bridge.descriptor(dir);
  const stateDir = await tempStateDir(t);
  const env = { SHIYANPAI_STATE_DIR: stateDir, SHIYANPAI_RENDER_BRIDGE_FILE: bridgeFile };
  const loginClient = await connect(mock, { ...env, KEPCUP_INSTANCE_LOGIN: '1' });
  t.after(() => loginClient.close());
  const client = await connect(mock, env);
  t.after(() => client.close());
  assert.equal((await login(loginClient)).isError, false);

  await t.test(
    'allow_copy=false / declare_original=true 显式写入 payload 与 publishExt',
    async () => {
      mock.state.submitted.length = 0;
      const result = await client.callTool({
        name: 'submit_post',
        arguments: {
          title: '声明原创的长文',
          summary: '自定义摘要',
          content_markdown: '正文一段。',
          allow_copy: false,
          declare_original: true,
        },
      });
      assert.equal(result.isError, false, firstText(result));
      const post = mock.state.submitted[0];
      assert.equal(post.allowCopy, false);
      assert.equal(post.declareOriginal, true);
      assert.equal(post.summary, '自定义摘要');
      const publishExt = JSON.parse(post.publishExt);
      assert.equal(publishExt.allowCopy, false);
      assert.equal(publishExt.declareOriginal, true);
      assert.equal(publishExt.summary, '自定义摘要');
    },
  );

  await t.test('自定义封面：上传封面原图并用 data URI 渲染 3:4 封面页', async () => {
    mock.state.submitted.length = 0;
    mock.state.ossUploads.length = 0;
    bridge.state.renders.length = 0;
    const coverPath = path.join(dir, 'cover.png');
    await writeFile(coverPath, PNG_1X1);
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '自定义封面长文',
        content_markdown: '正文一段。',
        cover: coverPath,
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const post = mock.state.submitted[0];
    const publishExt = JSON.parse(post.publishExt);
    assert.equal(publishExt.longform.coverMode, 'custom');
    assert.equal(
      publishExt.longform.customCover.url.startsWith(`${mock.state.baseUrl}/cdn/`),
      true,
    );
    assert.deepEqual(publishExt.longform.customCover.crop, {
      ratio: '3:4',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    });
    // 第 1 页是自定义封面页（data URI 内联图），不是 clear 模板。
    const coverHtml = bridge.state.renders[0].html;
    assert.equal(coverHtml.includes('customCoverImage'), true);
    assert.equal(coverHtml.includes('data:image/png;base64,'), true);
    assert.equal(coverHtml.includes('LONGFORM · 长文'), false);
    // 上传：封面原图 + 每页页面图。
    assert.equal(mock.state.ossUploads.length, post.images.length + 1);
  });

  await t.test('单个块超过一整页容量（超长代码块）→ LONG_FORM_BLOCK_TOO_LARGE', async () => {
    mock.state.submitted.length = 0;
    mock.state.ossUploads.length = 0;
    bridge.state.renders.length = 0;
    const code = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n');
    const result = await client.callTool({
      name: 'submit_post',
      arguments: { title: '超长代码块', content_markdown: `\`\`\`js\n${code}\n\`\`\`` },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /超过一整页容量/);
    assert.equal(bridge.state.renders.length, 0);
    assert.equal(mock.state.ossUploads.length, 0);
    assert.equal(mock.state.submitted.length, 0);
  });

  await t.test('自定义封面不允许回环 / 内网地址（远程下载前拒绝，不发请求）', async () => {
    mock.state.submitted.length = 0;
    mock.state.ossUploads.length = 0;
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '内网封面',
        content_markdown: '正文一段。',
        cover: 'http://127.0.0.1:9/cover.png',
      },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /不能是本机或内网地址/);
    assert.equal(mock.state.submitted.length, 0);
  });

  await t.test('长文正文含图片 / 发到市集 / 内容为空都在本地拒绝', async () => {
    mock.state.submitted.length = 0;
    const withImage = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '长文带图',
        content_markdown: '正文 ![图](https://example.com/a.png)',
      },
    });
    assert.equal(withImage.isError, true);
    assert.match(firstText(withImage), /不支持插图/);

    const market = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '市集长文',
        publish_site: '市集',
        content_markdown: '正文一段。',
      },
    });
    assert.equal(market.isError, true);
    assert.match(firstText(market), /只支持发布到首页/);
    assert.equal(mock.state.submitted.length, 0);
  });

  await t.test('正文过长超过 54 页在本地拒绝（不渲染、不上传）', async () => {
    mock.state.submitted.length = 0;
    mock.state.ossUploads.length = 0;
    bridge.state.renders.length = 0;
    const chunk = `${'很长的一段正文。'.repeat(40)}\n\n`;
    const result = await client.callTool({
      name: 'submit_post',
      arguments: { title: '超长文', content_markdown: chunk.repeat(80) },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /最多|超过|LIMIT|页/);
    assert.equal(bridge.state.renders.length, 0);
    assert.equal(mock.state.ossUploads.length, 0);
  });
});

test('写长文：渲染桥不可用 / 渲染失败时给出明确错误与替代指引', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-nobridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const missingBridgeFile = path.join(dir, 'no-bridge.json');
  const env = { SHIYANPAI_STATE_DIR: stateDir, SHIYANPAI_RENDER_BRIDGE_FILE: missingBridgeFile };
  const loginClient = await connect(mock, { ...env, KEPCUP_INSTANCE_LOGIN: '1' });
  t.after(() => loginClient.close());
  const client = await connect(mock, env);
  t.after(() => client.close());
  assert.equal((await login(loginClient)).isError, false);

  await t.test('没有渲染桥描述文件 → RENDER_UNAVAILABLE，提示改用 images', async () => {
    const result = await client.callTool({
      name: 'submit_post',
      arguments: { title: '无渲染桥', content_markdown: '正文一段。' },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /渲染桥/);
    assert.match(firstText(result), /images/);
    assert.equal(mock.state.submitted.length, 0);
    assert.equal(mock.state.ossUploads.length, 0);
  });

  await t.test('渲染桥返回失败 → 明确报错，不提交', async () => {
    const bridge = await startFakeBridge();
    t.after(() => bridge.close());
    bridge.state.fail = true;
    const bridgeFile = await bridge.descriptor(dir);
    const failing = await connect(mock, {
      SHIYANPAI_STATE_DIR: stateDir,
      SHIYANPAI_RENDER_BRIDGE_FILE: bridgeFile,
    });
    t.after(() => failing.close());
    const result = await failing.callTool({
      name: 'submit_post',
      arguments: { title: '渲染失败', content_markdown: '正文一段。' },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /渲染桥失败/);
    assert.match(firstText(result), /模拟渲染失败/);
    assert.equal(mock.state.submitted.length, 0);
    assert.equal(mock.state.ossUploads.length, 0);
  });
});

test('常驻实例进程无需重启即可用上登录临时进程新写的凭据', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  // 先启动内容进程（此时还没登录）：启动时读不到凭据。
  const client = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
  t.after(() => client.close());
  const before = JSON.parse(
    firstText(await client.callTool({ name: 'get_submission_context', arguments: {} })),
  );
  assert.equal(before.login.loggedIn, false);

  // 另一个进程（管理界面登录临时进程）完成登录并写盘。
  const loginClient = await connect(mock, {
    SHIYANPAI_STATE_DIR: stateDir,
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => loginClient.close());
  const loggedIn = await login(loginClient);
  assert.equal(loggedIn.isError, false, firstText(loggedIn));

  // 同一个常驻进程的下一次调用就能用上新凭据（按文件指纹重读）。
  const after = JSON.parse(
    firstText(await client.callTool({ name: 'get_submission_context', arguments: {} })),
  );
  assert.equal(after.login.loggedIn, true);
  assert.equal(after.login.account.userId, 56);
});

test('条目缺少手机号时给出可操作的错误', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const client = await connect(mock, {
    SHIYANPAI_STATE_DIR: stateDir,
    SHIYANPAI_MOBILE: '',
  });
  t.after(() => client.close());
  const loginClient = await connect(mock, {
    SHIYANPAI_STATE_DIR: stateDir,
    SHIYANPAI_MOBILE: '',
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => loginClient.close());

  const context = await client.callTool({ name: 'get_submission_context', arguments: {} });
  assert.equal(context.isError, false);
  assert.equal(JSON.parse(firstText(context)).login.status, 'no_mobile');

  const sent = await loginClient.callTool({ name: 'send_login_code', arguments: {} });
  assert.equal(sent.isError, true);
  assert.match(firstText(sent), /登录手机号/);

  const submit = await client.callTool({
    name: 'submit_post',
    arguments: { title: 'x', content_markdown: '正文' },
  });
  assert.equal(submit.isError, true);
  assert.match(firstText(submit), /登录手机号/);
  assert.equal(mock.state.submitted.length, 0);
});

test('凭据无法保存到本机时登录报错（不谎报成功）', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  // 把状态目录指向一个普通文件：mkdir / 写文件必然失败。
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-broken-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const notADirectory = path.join(dir, 'state');
  await writeFile(notADirectory, 'not a directory');
  const client = await connect(mock, {
    SHIYANPAI_STATE_DIR: notADirectory,
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => client.close());

  const result = await login(client);
  assert.equal(result.isError, true);
  assert.match(firstText(result), /凭据保存到本机失败/);
});

test('验证码频率限制与过期 token 的处理', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const loginClient = await connect(mock, {
    SHIYANPAI_STATE_DIR: stateDir,
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => loginClient.close());

  mock.state.smsRateLimited = true;
  const limited = await loginClient.callTool({ name: 'send_login_code', arguments: {} });
  assert.equal(limited.isError, true);
  assert.match(firstText(limited), /发送过于频繁/);
  mock.state.smsRateLimited = false;

  // 本机已保存的 token 已过期（JWT exp 在过去）：直接判定未登录，不请求 me。
  const expiredToken = makeJwt(Math.floor(Date.now() / 1000) - 60);
  await login(loginClient);
  const file = sessionFile(stateDir, MOBILE);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  saved.token = expiredToken;
  await writeFile(file, JSON.stringify(saved));

  const restarted = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
  t.after(() => restarted.close());
  mock.state.token = expiredToken;
  const context = await restarted.callTool({ name: 'get_submission_context', arguments: {} });
  const data = JSON.parse(firstText(context));
  assert.equal(data.login.status, 'expired');
  assert.equal(data.login.loggedIn, false);
  assert.ok(data.login.expiresAt);
});

test('list_my_submissions：查询投稿审核状态（含 images / 原创 / 类别 / 话题等新字段）', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const loginClient = await connect(mock, {
    SHIYANPAI_STATE_DIR: stateDir,
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => loginClient.close());
  const client = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
  t.after(() => client.close());

  const posts = [
    makeMineRow(105, {
      auditResult: 2,
      statusText: '已发布',
      publishTime: '2026-12-29 11:00:00',
      readCount: 12,
      likeCount: 3,
      commentCount: 1,
      collectCount: 2,
      images: ['https://cdn.example/1.png', 'https://cdn.example/2.png'],
      original: true,
      originalFlag: 1,
      topics: [{ id: 3, name: '多组学' }],
    }),
    makeMineRow(104, { auditResult: 1, statusText: '审核中' }),
    makeMineRow(103, {
      auditResult: 3,
      statusText: '发布失败',
      rePublishable: true,
      rejectReason: '内容包含违规词，请修改后重新提交',
    }),
    makeMineRow(102, {
      postType: 2,
      publishSite: 2,
      auditResult: 2,
      statusText: '已发布',
      videoUrl: 'https://cdn.example/v.mp4',
      tagNames: '科研转化',
      categoryId: 21,
      categoryName: '科研转化',
    }),
    makeMineRow(101, { auditResult: 3, statusText: '发布失败', rejectReason: '' }),
  ];
  mock.state.minePosts = posts;

  await t.test('未登录：明确失败并提示到管理界面登录', async () => {
    const result = await client.callTool({ name: 'list_my_submissions', arguments: {} });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /还没有登录实研派/);
    assert.equal(mock.state.mineRequests.length, 0);
  });

  const loggedIn = await login(loginClient);
  assert.equal(loggedIn.isError, false, firstText(loggedIn));

  await t.test('默认分页、多状态映射、列表行折叠 images 为 imageCount', async () => {
    mock.state.mineRequests.length = 0;
    const result = await client.callTool({ name: 'list_my_submissions', arguments: {} });
    assert.equal(result.isError, false, firstText(result));
    const data = JSON.parse(firstText(result));
    assert.equal(data.ok, true);
    assert.deepEqual(data.page, { pageNum: 1, pageSize: 10, total: 5 });
    assert.deepEqual(mock.state.mineRequests, [{ pageNum: '1', pageSize: '10' }]);
    const byId = new Map(data.submissions.map((row) => [row.id, row]));
    assert.deepEqual(byId.get(105), {
      id: 105,
      title: '帖子 105',
      summary: '简介 105',
      postType: '图文',
      site: '首页',
      status: 'published',
      statusText: '已发布',
      auditResult: 2,
      rejectReason: null,
      rePublishable: false,
      tagNames: [],
      coverImg: 'https://cdn.example/cover.png',
      original: true,
      originalFlag: 1,
      categoryId: 11,
      categoryName: '科研方法',
      topics: [{ id: 3, name: '多组学' }],
      videoUrl: '',
      gmtCreated: '2026-12-29 10:00:00',
      publishTime: '2026-12-29 11:00:00',
      readCount: 12,
      likeCount: 3,
      commentCount: 1,
      collectCount: 2,
      imageCount: 2,
    });
    assert.equal('images' in byId.get(105), false);
    assert.equal(byId.get(104).status, 'reviewing');
    assert.equal(byId.get(103).status, 'failed');
    assert.equal(byId.get(103).rePublishable, true);
    assert.equal(byId.get(103).rejectReason, '内容包含违规词，请修改后重新提交');
    assert.equal(byId.get(101).rejectReason, null);
    assert.equal(byId.get(102).postType, '视频');
    assert.equal(byId.get(102).site, '市集');
    assert.equal(byId.get(102).status, 'published');
    assert.equal(byId.get(102).videoUrl, 'https://cdn.example/v.mp4');
    assert.deepEqual(byId.get(102).tagNames, ['科研转化']);
    assert.equal(byId.get(102).categoryName, '科研转化');
    assert.equal('submission' in data, false);
    assert.equal(firstText(result).includes(mock.state.token), false);
  });

  await t.test(
    '筛选参数映射：status→auditResult、post_type→postType、site→publishSite',
    async () => {
      mock.state.mineRequests.length = 0;
      const failed = await client.callTool({
        name: 'list_my_submissions',
        arguments: { status: 'failed' },
      });
      assert.deepEqual(
        JSON.parse(firstText(failed)).submissions.map((row) => row.id),
        [103, 101],
      );
      assert.deepEqual(mock.state.mineRequests.at(-1), {
        pageNum: '1',
        pageSize: '10',
        auditResult: '3',
      });

      const reviewing = await client.callTool({
        name: 'list_my_submissions',
        arguments: { status: 'reviewing' },
      });
      assert.deepEqual(
        JSON.parse(firstText(reviewing)).submissions.map((row) => row.id),
        [104],
      );
      assert.equal(mock.state.mineRequests.at(-1).auditResult, '1');

      const published = await client.callTool({
        name: 'list_my_submissions',
        arguments: { status: 'published' },
      });
      assert.deepEqual(
        JSON.parse(firstText(published)).submissions.map((row) => row.id),
        [105, 102],
      );
      assert.equal(mock.state.mineRequests.at(-1).auditResult, '2');

      const videoMarket = await client.callTool({
        name: 'list_my_submissions',
        arguments: { post_type: '视频', site: '市集' },
      });
      assert.deepEqual(
        JSON.parse(firstText(videoMarket)).submissions.map((row) => row.id),
        [102],
      );
      assert.deepEqual(mock.state.mineRequests.at(-1), {
        pageNum: '1',
        pageSize: '10',
        postType: '2',
        publishSite: '2',
      });

      const all = await client.callTool({
        name: 'list_my_submissions',
        arguments: { status: 'all' },
      });
      assert.equal(JSON.parse(firstText(all)).submissions.length, 5);
      assert.equal('auditResult' in mock.state.mineRequests.at(-1), false);
    },
  );

  await t.test('分页与 page_size 上限', async () => {
    mock.state.mineRequests.length = 0;
    const second = await client.callTool({
      name: 'list_my_submissions',
      arguments: { page: 2, page_size: 2 },
    });
    const secondData = JSON.parse(firstText(second));
    assert.deepEqual(secondData.page, { pageNum: 2, pageSize: 2, total: 5 });
    assert.deepEqual(
      secondData.submissions.map((row) => row.id),
      [103, 102],
    );
    assert.deepEqual(mock.state.mineRequests.at(-1), { pageNum: '2', pageSize: '2' });

    const last = await client.callTool({
      name: 'list_my_submissions',
      arguments: { page: 3, page_size: 2 },
    });
    assert.deepEqual(
      JSON.parse(firstText(last)).submissions.map((row) => row.id),
      [101],
    );

    const requestsBefore = mock.state.mineRequests.length;
    const over = await client.callTool({
      name: 'list_my_submissions',
      arguments: { page_size: 51 },
    });
    assert.equal(over.isError, true);
    assert.match(firstText(over), /page_size 最大 50/);
    assert.equal(mock.state.mineRequests.length, requestsBefore);
  });

  await t.test('非法入参在本地拒绝，不发请求', async () => {
    const cases = [
      [{ status: 'done' }, /status 只能是/],
      [{ post_type: '直播' }, /post_type 只能是/],
      [{ site: '论坛' }, /site 只能是/],
      [{ post_id: 0 }, /post_id 必须是正整数/],
      [{ post_id: 'abc' }, /post_id 必须是正整数/],
      [{ page: 0 }, /page 必须是正整数/],
      [{ page_size: -1 }, /page_size 必须是正整数/],
    ];
    const requestsBefore = mock.state.mineRequests.length;
    for (const [args, pattern] of cases) {
      const result = await client.callTool({ name: 'list_my_submissions', arguments: args });
      assert.equal(result.isError, true, JSON.stringify(args));
      assert.match(firstText(result), pattern, JSON.stringify(args));
    }
    assert.equal(mock.state.mineRequests.length, requestsBefore);
  });

  await t.test('post_id 跨页匹配、未找到、筛选生效与 1000 条上限（命中行含 images）', async () => {
    const big = [];
    for (let id = 300; id >= 241; id -= 1) {
      big.push(
        makeMineRow(id, {
          images: id === 245 ? ['https://cdn.example/a.png', 'https://cdn.example/b.png'] : [],
        }),
      );
    }
    mock.state.minePosts = big;
    mock.state.mineRequests.length = 0;

    const found = await client.callTool({
      name: 'list_my_submissions',
      arguments: { post_id: 245 },
    });
    assert.equal(found.isError, false, firstText(found));
    const foundData = JSON.parse(firstText(found));
    assert.equal(foundData.submission.id, 245);
    assert.deepEqual(foundData.submission.images, [
      'https://cdn.example/a.png',
      'https://cdn.example/b.png',
    ]);
    assert.deepEqual(foundData.page, { pageNum: 1, pageSize: 10, total: 60 });
    assert.equal(foundData.submissions.length, 10);
    // 列表行不展开 images。
    assert.equal('images' in foundData.submissions[0], false);
    // 首页（10 条）+ 重查第 1 页（50 条）+ 第 2 页未命中前已比对的行。
    assert.deepEqual(foundData.search, { pages: 3, scanned: 70, truncated: false });
    assert.deepEqual(
      mock.state.mineRequests.map((query) => [query.pageNum, query.pageSize]),
      [
        ['1', '10'],
        ['1', '50'],
        ['2', '50'],
      ],
    );

    // 命中行所在分页：列表行仍折叠 images 为 imageCount，命中行 submission 带完整 images。
    mock.state.mineRequests.length = 0;
    const paged = await client.callTool({
      name: 'list_my_submissions',
      arguments: { post_id: 245, page: 6 },
    });
    const pagedData = JSON.parse(firstText(paged));
    assert.deepEqual(pagedData.page, { pageNum: 6, pageSize: 10, total: 60 });
    const hitRow = pagedData.submissions.find((row) => row.id === 245);
    assert.equal('images' in hitRow, false);
    assert.equal(hitRow.imageCount, 2);
    assert.deepEqual(pagedData.submission.images, [
      'https://cdn.example/a.png',
      'https://cdn.example/b.png',
    ]);
    assert.deepEqual(pagedData.search, { pages: 1, scanned: 10, truncated: false });
    assert.deepEqual(
      mock.state.mineRequests.map((query) => [query.pageNum, query.pageSize]),
      [['6', '10']],
    );

    mock.state.mineRequests.length = 0;
    const inline = await client.callTool({
      name: 'list_my_submissions',
      arguments: { page: 1, page_size: 50, post_id: 251 },
    });
    const inlineData = JSON.parse(firstText(inline));
    assert.equal(inlineData.submission.id, 251);
    assert.deepEqual(inlineData.search, { pages: 1, scanned: 50, truncated: false });
    assert.equal(mock.state.mineRequests.length, 1);

    mock.state.mineRequests.length = 0;
    const missing = await client.callTool({
      name: 'list_my_submissions',
      arguments: { post_id: 999999 },
    });
    const missingData = JSON.parse(firstText(missing));
    assert.equal(missingData.submission, null);
    assert.deepEqual(missingData.search, { pages: 3, scanned: 70, truncated: false });

    mock.state.mineRequests.length = 0;
    const filtered = await client.callTool({
      name: 'list_my_submissions',
      arguments: { post_id: 245, status: 'published' },
    });
    const filteredData = JSON.parse(firstText(filtered));
    assert.equal(filteredData.submission, null);
    assert.equal(filteredData.submissions.length, 0);
    assert.deepEqual(filteredData.search, { pages: 2, scanned: 0, truncated: false });
    assert.equal(mock.state.mineRequests.at(-1).auditResult, '2');
    assert.equal(mock.state.mineRequests.at(-1).pageSize, '50');

    const badPage = await client.callTool({
      name: 'list_my_submissions',
      arguments: { post_id: 245, page: 0, page_size: 51 },
    });
    assert.equal(badPage.isError, false, firstText(badPage));
    assert.equal(JSON.parse(firstText(badPage)).submission.id, 245);

    const huge = [];
    for (let id = 1300; id >= 201; id -= 1) huge.push(makeMineRow(id));
    mock.state.minePosts = huge;
    const truncated = await client.callTool({
      name: 'list_my_submissions',
      arguments: { post_id: 42 },
    });
    const truncatedData = JSON.parse(firstText(truncated));
    assert.equal(truncatedData.submission, null);
    assert.deepEqual(truncatedData.search, { pages: 21, scanned: 1010, truncated: true });
    mock.state.minePosts = posts;
  });

  await t.test('401：清掉本地凭据并提示重新登录，重新登录后恢复', async () => {
    mock.state.mineHttpStatus = 401;
    const denied = await client.callTool({ name: 'list_my_submissions', arguments: {} });
    assert.equal(denied.isError, true);
    assert.match(firstText(denied), /登录已失效/);
    assert.equal(firstText(denied).includes(mock.state.token), false);
    await assert.rejects(readFile(sessionFile(stateDir, MOBILE), 'utf8'), /ENOENT/);

    mock.state.mineHttpStatus = 0;
    const afterClear = await client.callTool({ name: 'list_my_submissions', arguments: {} });
    assert.equal(afterClear.isError, true);
    assert.match(firstText(afterClear), /还没有登录实研派/);

    const relogged = await login(loginClient);
    assert.equal(relogged.isError, false, firstText(relogged));
    const ok = await client.callTool({ name: 'list_my_submissions', arguments: {} });
    assert.equal(ok.isError, false, firstText(ok));
    assert.equal(JSON.parse(firstText(ok)).submissions.length, 5);
  });
});

/**
 * 逐字节比较两个 Buffer。
 * 不用 assert.deepEqual：两个大 Buffer 不一致时 Node 会为失败信息生成巨大的差异文本，内存与 CPU 失控
 *（实测 160KB 级 MCPB 不一致时可涨到数百 GB 占用）。
 */
function assertSameBytes(actual, expected, label) {
  if (actual.equals(expected)) return;
  const digest = (buffer) => createHash('sha256').update(buffer).digest('hex').slice(0, 16);
  assert.fail(
    `${label}：字节不一致（实际 ${actual.length} 字节 / sha256 ${digest(actual)}；` +
      `期望 ${expected.length} 字节 / sha256 ${digest(expected)}）`,
  );
}

test('build.mjs --out 不写仓库，且不同 cwd / 不同仓库路径下重建的 MCPB 字节一致', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-mcpb-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outRepo = path.join(dir, 'repo.mcpb');
  const outPlugin = path.join(dir, 'plugin.mcpb');
  execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs'), '--out', outRepo], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
  execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs'), '--out', outPlugin], {
    cwd: pluginDir,
    stdio: 'pipe',
  });
  const fromRepo = await readFile(outRepo);
  assertSameBytes(
    await readFile(outPlugin),
    fromRepo,
    '以插件目录为 cwd 构建的 MCPB 与以仓库根为 cwd 构建的 MCPB',
  );

  // 镜像副本（另一条仓库路径）再构建一次：内嵌的 tmpdir 与源码路径已归一化，字节必须一致。
  const mirror = path.join(dir, 'mirror');
  const mirrorPlugin = path.join(mirror, 'plugins', 'shiyanpai-post');
  await mkdir(path.join(mirror, 'apps', 'desktop'), { recursive: true });
  await writeFile(
    path.join(mirror, 'apps', 'desktop', 'package.json'),
    JSON.stringify({ name: 'kepcup-desktop-mirror', private: true }),
  );
  await symlink(path.join(repoRoot, 'node_modules'), path.join(mirror, 'node_modules'), 'dir');
  // esbuild 从 apps/desktop/package.json 解析：镜像里补上 desktop 的 node_modules 链接。
  await symlink(
    path.join(repoRoot, 'apps', 'desktop', 'node_modules'),
    path.join(mirror, 'apps', 'desktop', 'node_modules'),
    'dir',
  );
  await mkdir(path.join(mirrorPlugin, 'mcp'), { recursive: true });
  await cp(path.join(pluginDir, 'src'), path.join(mirrorPlugin, 'src'), { recursive: true });
  for (const name of ['build.mjs', 'plugin.json', 'package.json']) {
    await cp(path.join(pluginDir, name), path.join(mirrorPlugin, name));
  }
  await cp(
    path.join(pluginDir, 'mcp', 'manifest.json'),
    path.join(mirrorPlugin, 'mcp', 'manifest.json'),
  );
  const outMirror = path.join(dir, 'mirror.mcpb');
  execFileSync(process.execPath, [path.join(mirrorPlugin, 'build.mjs'), '--out', outMirror], {
    cwd: mirror,
    stdio: 'pipe',
  });
  assertSameBytes(await readFile(outMirror), fromRepo, '镜像副本构建的 MCPB 与仓库根构建的 MCPB');

  // 入库产物与当前源码重建结果一致（跑测试不重写仓库文件）。
  assertSameBytes(
    await readFile(path.join(pluginDir, 'mcp', 'shiyanpai-post.mcpb')),
    fromRepo,
    '入库 mcp/shiyanpai-post.mcpb 与按当前源码重建的产物不一致（改过 src / manifest 后需运行 node plugins/shiyanpai-post/build.mjs 重新打包）',
  );
});

test('renderHtmlToPng 渲染桥超时 → RENDER_FAILED（可注入更小超时下限）', async (t) => {
  const { renderHtmlToPng } = await import(
    pathToFileURL(path.join(pluginDir, 'src', 'render.mjs')).href
  );
  const server = createServer(() => {
    // 故意不响应：让 fetch 在 timeoutMs + graceMs 后超时。
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const address = server.address();
  assert.notEqual(typeof address, 'string');
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-render-timeout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bridgeFile = path.join(dir, 'bridge.json');
  await writeFile(
    bridgeFile,
    JSON.stringify({
      version: 1,
      url: `http://127.0.0.1:${address.port}/render`,
      token: 't'.repeat(64),
    }),
  );
  await assert.rejects(
    renderHtmlToPng({
      html: '<p>x</p>',
      width: 375,
      height: 500,
      timeoutMs: 100,
      minTimeoutMs: 50,
      bridgeFile,
    }),
    (error) => error.code === 'RENDER_FAILED' && /没有返回|渲染超时/.test(error.message),
  );
});
