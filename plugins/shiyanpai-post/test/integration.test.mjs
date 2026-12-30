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

const TAGS = {
  2: [
    { id: 20, tagName: '多组学', tagType: 2, sort: 1 },
    { id: 21, tagName: '转录调控', tagType: 2, sort: 2 },
  ],
  3: [
    { id: 30, tagName: '科研转化', tagType: 3, sort: 1 },
    { id: 31, tagName: '试剂与耗材', tagType: 3, sort: 2 },
  ],
};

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
    videoUrl: null,
    tagNames: '多组学,转录调控',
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
      if (pathname === '/wechat/tag/list') {
        if (!requireAuth()) return;
        const tagType = Number(url.searchParams.get('tagType'));
        const payload = { code: 0, msg: 'OK', data: TAGS[tagType] ?? [] };
        if (state.delayTagMs > 0) {
          setTimeout(() => {
            try {
              if (!response.destroyed) sendJson(payload);
            } catch {
              // 客户端已中止：mock 不需要写回。
            }
          }, state.delayTagMs);
          return;
        }
        return sendJson(payload);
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

  await t.test('tools/list：普通进程只有 4 个内容工具，登录工具只在登录临时进程里', async () => {
    const content = await client.listTools();
    assert.deepEqual(content.tools.map((tool) => tool.name).sort(), [
      'get_submission_context',
      'list_my_submissions',
      'list_tags',
      'submit_post',
    ]);
    const queries = content.tools.find((tool) => tool.name === 'list_my_submissions');
    assert.deepEqual(queries.annotations, { readOnlyHint: true, openWorldHint: true });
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
      'list_my_submissions',
      'list_tags',
      'login_with_code',
      'send_login_code',
      'submit_post',
    ]);
  });

  await t.test('未登录：上下文说明登录流程，投稿明确失败', async () => {
    const context = await client.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(context.isError, false);
    const data = JSON.parse(firstText(context));
    assert.equal(data.entry.note, '集成测试条目');
    assert.equal(data.entry.mobile, '138****0000');
    assert.equal(data.login.loggedIn, false);
    assert.equal(data.login.status, 'logged_out');
    assert.equal(data.tags, null);
    assert.ok(data.parameters.length >= 10);
    assert.equal(
      data.parameters.some((field) => 'prefill' in field),
      false,
    );

    const submit = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: 'x',
        content_markdown: '正文',
        cover: 'https://example.com/cover.png',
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
    // 放在权限断言之前：断言失败时后面的子用例也不会因为内容进程没重启而连锁失败。
    await client.close();
    client = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });

    // Windows 的 ACL 模型不体现 POSIX 权限位（stat 报 0666）；产品写入时请求 0600 / 0700，
    // 但 Windows 上无法强制，此断言只在 POSIX 上成立。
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
    assert.equal(data.tags.length, 2);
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

  await t.test('list_tags 返回首页 + 市集标签，也可只取一个站点', async () => {
    const both = await client.callTool({ name: 'list_tags', arguments: {} });
    assert.equal(both.isError, false);
    const groups = JSON.parse(firstText(both)).groups;
    assert.deepEqual(
      groups.map((group) => [group.site, group.tagType, group.tags.length]),
      [
        ['首页', 2, 2],
        ['市集', 3, 2],
      ],
    );
    assert.deepEqual(groups[0].tags[0], { id: 20, name: '多组学' });

    const market = await client.callTool({ name: 'list_tags', arguments: { site: '市集' } });
    const single = JSON.parse(firstText(market));
    assert.equal(single.site, '市集');
    assert.equal(single.tagType, 3);
    assert.deepEqual(
      single.tags.map((tag) => tag.name),
      ['科研转化', '试剂与耗材'],
    );
  });

  await t.test(
    'submit_post 图文：Markdown 转 HTML、上传封面与正文图片、按名/id 选标签',
    async () => {
      mock.state.submitted.length = 0;
      mock.state.ossUploads.length = 0;
      const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-files-'));
      t.after(() => rm(dir, { recursive: true, force: true }));
      const coverPath = path.join(dir, 'cover.png');
      const inlinePath = path.join(dir, 'inline.png');
      await writeFile(coverPath, PNG_1X1);
      await writeFile(inlinePath, PNG_1X1);

      const markdown = [
        '# 集成测试标题',
        '',
        '这是一段正文。',
        '',
        '| 列1 | 列2 |',
        '| --- | --- |',
        '| a | b |',
        '',
        `![配图](${inlinePath})`,
      ].join('\n');

      const result = await client.callTool({
        name: 'submit_post',
        arguments: {
          title: '集成测试投稿',
          summary: '这是一次集成测试',
          content_markdown: markdown,
          cover: coverPath,
          tags: ['多组学', '21'],
        },
      });
      assert.equal(result.isError, false, firstText(result));
      const data = JSON.parse(firstText(result));
      assert.equal(data.ok, true);
      assert.equal(data.postType, '图文');
      assert.equal(data.site, '首页');
      assert.match(data.message, /list_my_submissions/);
      assert.equal(data.message.includes('没有可靠的帖子 ID'), false);
      assert.deepEqual(data.tags, ['多组学', '转录调控']);
      assert.equal(firstText(result).includes(mock.state.token), false);

      assert.equal(mock.state.submitted.length, 1);
      const post = mock.state.submitted[0];
      assert.equal('userId' in post, false);
      assert.equal(post.postType, 1);
      assert.equal(post.publishSite, 1);
      assert.equal(post.title, '集成测试投稿');
      assert.equal(post.summary, '这是一次集成测试');
      assert.equal(post.tagIds, '20,21');
      assert.deepEqual(post.demands, []);
      assert.equal(post.content.includes('<h1>集成测试标题</h1>'), true);
      assert.equal(post.content.includes('<table>'), true);
      assert.equal(post.content.includes(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
      assert.equal(post.coverImg.startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
      assert.equal(mock.state.ossUploads.length, 2);
      for (const upload of mock.state.ossUploads) {
        assert.match(upload.key, /^wmshop_temp\/[0-9a-f-]+\.png$/);
        assert.equal(upload.filename.endsWith('.png'), true);
        assert.equal(upload.contentType, 'image/png');
      }
    },
  );

  await t.test('submit_post 市集：带需求卡片并上传需求图片', async () => {
    mock.state.submitted.length = 0;
    const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-demand-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const demandImage = path.join(dir, 'demand.png');
    await writeFile(demandImage, PNG_1X1);

    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        publish_site: '市集',
        title: '市集投稿',
        content_markdown: '市集正文',
        cover: 'https://example.com/cover.png',
        tags: ['科研转化'],
        demands: [
          { description: '求购抗体', amount: 1200, img: demandImage },
          { name: '求合作', amount: 0 },
        ],
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const post = mock.state.submitted[0];
    assert.equal(post.publishSite, 2);
    assert.equal(post.tagIds, '30');
    assert.equal(post.demands.length, 2);
    assert.equal(post.demands[0].amount, 1200);
    assert.equal(post.demands[0].name, '');
    assert.equal(post.demands[0].description, '求购抗体');
    assert.equal(post.demands[0].img.startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
    assert.equal(post.demands[1].amount, 0);
    assert.equal('img' in post.demands[1], true);
    assert.equal(post.demands[1].img, '');
  });

  await t.test('首页帖带需求被拒绝，不产生投稿', async () => {
    mock.state.submitted.length = 0;
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '首页需求',
        content_markdown: '正文',
        cover: 'https://example.com/cover.png',
        demands: [{ description: 'x', amount: 1 }],
      },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /只有市集帖/);
    assert.equal(mock.state.submitted.length, 0);
  });

  await t.test('submit_post 视频：校验 MP4 文件头并提交宽高', async () => {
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
        tags: ['转录调控'],
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const data = JSON.parse(firstText(result));
    assert.equal(data.videoUrl.startsWith(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
    const post = mock.state.submitted[0];
    assert.equal(post.postType, 2);
    assert.equal(post.content, '');
    assert.equal(post.videoUrl, data.videoUrl);
    assert.equal(post.videoWidth, 1920);
    assert.equal(post.videoHeight, 1080);
    assert.equal(mock.state.ossUploads.length, 1);
    assert.equal(mock.state.ossUploads[0].contentType, 'video/mp4');
    assert.equal(mock.state.ossUploads[0].key.endsWith('.mp4'), true);
  });

  await t.test('未知标签被明确拒绝，不产生投稿', async () => {
    mock.state.submitted.length = 0;
    const result = await client.callTool({
      name: 'submit_post',
      arguments: {
        title: '未知标签测试',
        content_markdown: '正文',
        cover: 'https://example.com/already-hosted.png',
        tags: ['不存在的标签'],
      },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /未知标签/);
    assert.equal(mock.state.submitted.length, 0);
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
      arguments: { title: '伪装图片测试', content_markdown: '正文', cover: fake },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /不是支持的图片格式/);
    assert.equal(mock.state.submitted.length, 0);
    assert.equal(mock.state.ossUploads.length, 0);
  });

  await t.test('content_html 按白名单清洗，正文 data 图片会被上传', async () => {
    mock.state.submitted.length = 0;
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
    const post = mock.state.submitted[0];
    assert.ok(post);
    assert.equal(post.content.includes('onerror'), false);
    assert.equal(post.content.includes('javascript:'), false);
    assert.equal(post.content.includes('<script'), false);
    assert.equal(post.content.includes('position:fixed'), false);
    assert.equal(post.content.includes('data:image'), false);
    assert.equal(post.content.includes('<p>ok</p>'), true);
    assert.equal(post.content.includes('<img src="https://example.com/a.png"'), true);
    assert.equal(post.content.includes(`${mock.state.baseUrl}/cdn/wmshop_temp/`), true);
    assert.equal(post.coverImg, 'https://example.com/cover.png');
    assert.equal(post.tagIds, '');
    assert.equal(mock.state.ossUploads.length, 1);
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
          cover: 'https://example.com/cover.png',
        },
      },
      undefined,
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 120);
    await assert.rejects(pending);
    // 等过 mock 的 tag/list 延迟：没有取消的话此时已经继续往下走到 post/submit。
    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.equal(
      mock.state.requests.filter((request) => request.pathname.endsWith('/post/submit')).length,
      submitsBefore,
    );
    assert.equal(mock.state.submitted.length, 0);
    mock.state.delayTagMs = 0;
  });

  await t.test('服务端判定凭据失效：上下文回到未登录；管理界面重新登录即恢复', async () => {
    // 新进程加载本机已保存的凭据：服务端不认时才走 AUTH 分支并清掉本地文件。
    const seeded = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
    t.after(() => seeded.close());
    mock.state.token = 'rotated.token';
    const context = await seeded.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(JSON.parse(firstText(context)).login.status, 'logged_out');
    await assert.rejects(readFile(sessionFile(stateDir, MOBILE), 'utf8'), /ENOENT/);
    mock.state.token = TOKEN;

    // 没有 logout 工具：失效后靠管理界面的登录动作重新换凭据。
    const relogged = await login(loginClient);
    assert.equal(relogged.isError, false, firstText(relogged));
    assert.equal((await stat(sessionFile(stateDir, MOBILE))).isFile(), true);
    const recovered = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
    t.after(() => recovered.close());
    const after = await recovered.callTool({ name: 'get_submission_context', arguments: {} });
    assert.equal(JSON.parse(firstText(after)).login.status, 'ok');
  });
});

test('常驻实例进程无需重启即可用上登录临时进程新写的凭据', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);
  const expiredToken = makeJwt(Math.floor(Date.now() / 1000) - 60);
  mock.state.token = expiredToken;
  const loginClient = await connect(mock, {
    SHIYANPAI_STATE_DIR: stateDir,
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => loginClient.close());

  // 先写一份已过期的凭据，再启动常驻内容进程（加载进内存的就是旧 token）。
  const seeded = await login(loginClient);
  assert.equal(seeded.isError, false, firstText(seeded));
  const content = await connect(mock, { SHIYANPAI_STATE_DIR: stateDir });
  t.after(() => content.close());
  const before = JSON.parse(
    firstText(await content.callTool({ name: 'get_submission_context', arguments: {} })),
  );
  assert.equal(before.login.status, 'expired');

  // 管理界面登录临时进程换到新 token（另一个进程写盘）：内容进程不重启、不改 env。
  mock.state.token = TOKEN;
  const relogged = await login(loginClient);
  assert.equal(relogged.isError, false, firstText(relogged));
  const after = JSON.parse(
    firstText(await content.callTool({ name: 'get_submission_context', arguments: {} })),
  );
  assert.equal(after.login.status, 'ok');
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
    arguments: { title: 'x', content_markdown: '正文', cover: 'https://example.com/c.png' },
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

test('list_my_submissions：查询投稿审核状态', async (t) => {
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

  await t.test('默认分页、多状态映射、空 rejectReason 归一为 null', async () => {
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
      tagNames: ['多组学', '转录调控'],
      coverImg: 'https://cdn.example/cover.png',
      videoUrl: '',
      gmtCreated: '2026-12-29 10:00:00',
      publishTime: '2026-12-29 11:00:00',
      readCount: 12,
      likeCount: 3,
      commentCount: 1,
      collectCount: 2,
    });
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

  await t.test('post_id 跨页匹配、未找到、筛选生效与 1000 条上限', async () => {
    const big = [];
    for (let id = 300; id >= 241; id -= 1) big.push(makeMineRow(id));
    mock.state.minePosts = big;
    mock.state.mineRequests.length = 0;

    const found = await client.callTool({
      name: 'list_my_submissions',
      arguments: { post_id: 245 },
    });
    assert.equal(found.isError, false, firstText(found));
    const foundData = JSON.parse(firstText(found));
    assert.equal(foundData.submission.id, 245);
    assert.deepEqual(foundData.page, { pageNum: 1, pageSize: 10, total: 60 });
    assert.equal(foundData.submissions.length, 10);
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

    mock.state.mineRequests.length = 0;
    const inline = await client.callTool({
      name: 'list_my_submissions',
      arguments: { page: 1, page_size: 50, post_id: 251 },
    });
    const inlineData = JSON.parse(firstText(inline));
    assert.equal(inlineData.submission.id, 251);
    // 首页命中：pages=1（含首页）、scanned=首页实际比对的条数。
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

    // 传 post_id 时非法 page / page_size 忽略并回退默认值，不阻断按 id 查询。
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

test(
  'build.mjs 在仓库根与插件目录构建出相同字节的 MCPB',
  { skip: process.platform === 'win32' ? 'Windows CI 没有系统 zip 命令' : false },
  async () => {
    const mcpbPath = path.join(pluginDir, 'mcp', 'shiyanpai-post.mcpb');
    const sha256 = async () =>
      createHash('sha256')
        .update(await readFile(mcpbPath))
        .digest('hex');
    execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs')], {
      cwd: repoRoot,
      stdio: 'pipe',
    });
    const fromRepoRoot = await sha256();
    execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs')], {
      cwd: pluginDir,
      stdio: 'pipe',
    });
    const fromPluginDir = await sha256();
    assert.equal(fromRepoRoot, fromPluginDir);
  },
);
