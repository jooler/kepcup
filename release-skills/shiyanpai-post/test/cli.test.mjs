import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const skillDir = path.resolve(here, '..');
const cliPath = path.join(skillDir, 'scripts', 'shiyanpai-post.mjs');
const pkg = JSON.parse(await readFile(path.join(skillDir, 'package.json'), 'utf8'));
const { main } = await import(pathToFileURL(cliPath).href);
const { mapSubmissionRow, normalizeSubmissionQuery } = await import(
  pathToFileURL(path.join(skillDir, 'src', 'lib.mjs')).href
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

function makeJwt(expSeconds) {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url');
  return `${header}.${payload}.sig`;
}

function collector() {
  return {
    text: '',
    write(chunk) {
      this.text += String(chunk);
      return true;
    },
  };
}

function parseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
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
    myPostQueries: [],
    myPosts: [
      {
        id: 9003,
        title: '被驳回的抗体帖',
        summary: '简介 C',
        postType: 1,
        publishSite: 2,
        statusText: '发布失败',
        auditResult: 3,
        rejectReason: '内容包含未授权联系方式',
        rePublishable: true,
        tagNames: ['科研转化'],
        coverImg: 'https://cdn.example/c.png',
        videoUrl: '',
        gmtCreated: '2026-12-28 10:00:00',
        publishTime: '',
        readCount: 0,
        likeCount: 0,
        commentCount: 0,
        collectCount: 0,
      },
      {
        id: 9002,
        title: '已发布的视频',
        summary: '简介 B',
        postType: 2,
        publishSite: 1,
        statusText: '已发布',
        auditResult: 2,
        rejectReason: '',
        rePublishable: false,
        tagNames: '多组学,转录调控',
        coverImg: 'https://cdn.example/v.png',
        videoUrl: 'https://cdn.example/v.mp4',
        gmtCreated: '2026-12-27 09:00:00',
        publishTime: '2026-12-27 10:30:00',
        readCount: 12,
        likeCount: 3,
        commentCount: 1,
        collectCount: 2,
      },
      {
        id: 9001,
        title: '审核中的图文',
        summary: '简介 A',
        postType: 1,
        publishSite: 1,
        statusText: '审核中',
        auditResult: 1,
        rejectReason: '',
        rePublishable: false,
        tagNames: ['多组学'],
        coverImg: 'https://cdn.example/a.png',
        videoUrl: '',
        gmtCreated: '2026-12-26 08:00:00',
        publishTime: '',
        readCount: 0,
        likeCount: 0,
        commentCount: 0,
        collectCount: 0,
      },
    ],
    ossUploads: [],
    requests: [],
    authHeaders: [],
    submitResult: 4321,
    submitHttpError: null,
    authReject: false,
    meNickName: '研究员',
    meMobile: MOBILE,
    postPermission: 1,
    categoryRequired: false,
    categoryMode: 'category',
    categories: [
      { id: 11, name: '科研方法', site: 1, sort: 3 },
      { id: 12, name: '实验技巧', site: 1, sort: 2 },
      { id: 31, name: '科研转化', site: 2, sort: 1 },
    ],
    categoryRequests: [],
  };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      state.requests.push({ method: request.method ?? '', pathname });
      if (typeof request.headers.authorization === 'string') {
        state.authHeaders.push(request.headers.authorization);
      }
      const sendJson = (payload, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      const authorized = () =>
        !state.authReject && (request.headers.authorization ?? '') === state.token;
      const requireAuth = () => {
        if (authorized()) return true;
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
            nickName: state.meNickName,
            mobile: state.meMobile,
            postPermission: state.postPermission,
            headImg: 'https://cdn.example/avatar.png',
          },
        });
      }
      if (pathname === '/wechat/post/content-config') {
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
        if (!requireAuth()) return;
        const query = {
          pageNum: url.searchParams.get('pageNum'),
          pageSize: url.searchParams.get('pageSize'),
          postType: url.searchParams.get('postType'),
          publishSite: url.searchParams.get('publishSite'),
          auditResult: url.searchParams.get('auditResult'),
        };
        state.myPostQueries.push(query);
        const pageNum = Number(query.pageNum ?? 1);
        const pageSize = Number(query.pageSize ?? 10);
        const rows = state.myPosts
          .filter((row) => {
            if (query.postType !== null && Number(row.postType) !== Number(query.postType)) {
              return false;
            }
            if (
              query.publishSite !== null &&
              Number(row.publishSite) !== Number(query.publishSite)
            ) {
              return false;
            }
            if (
              query.auditResult !== null &&
              Number(row.auditResult) !== Number(query.auditResult)
            ) {
              return false;
            }
            return true;
          })
          .toSorted((a, b) => b.id - a.id);
        const start = (pageNum - 1) * pageSize;
        return sendJson({
          code: 0,
          msg: 'OK',
          data: { total: rows.length, list: rows.slice(start, start + pageSize) },
        });
      }
      if (pathname === '/wechat/post/submit') {
        if (!requireAuth()) return;
        if (state.submitHttpError !== null) {
          response.writeHead(state.submitHttpError.status, { 'content-type': 'text/plain' });
          response.end(state.submitHttpError.body);
          return;
        }
        state.submitted.push(JSON.parse(body.toString('utf8')));
        return sendJson({ code: 0, msg: 'OK', data: state.submitResult });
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

async function setup(t) {
  const mock = await startMock();
  t.after(() => mock.close());
  const configDir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-cli-test-'));
  t.after(() => rm(configDir, { recursive: true, force: true }));
  const credentialsPath = path.join(configDir, 'credentials.json');
  const pendingPath = path.join(configDir, 'pending-login.json');

  /**
   * @param {string[]} argv
   * @param {{ stdinText?: string, configDir?: string }} [options]
   */
  async function run(argv, options = {}) {
    const stdout = collector();
    const stderr = collector();
    const stdin = Readable.from(
      options.stdinText === undefined || options.stdinText === '' ? [] : [options.stdinText],
    );
    const code = await main(argv, {
      configDir: options.configDir ?? configDir,
      baseUrl: `${mock.state.baseUrl}/wechat`,
      stdin,
      stdout,
      stderr,
    });
    return {
      code,
      stdout: stdout.text,
      stderr: stderr.text,
      json: parseJson(stdout.text),
    };
  }

  async function login() {
    const phone = await run(['login', '--phone', MOBILE]);
    assert.equal(phone.code, 0, phone.stderr);
    const verify = await run(['login', '--verify', CODE]);
    assert.equal(verify.code, 0, verify.stderr);
    return verify;
  }

  return { mock, configDir, credentialsPath, pendingPath, run, login };
}

/**
 * 假的应用渲染桥（长文页面图）：POST /render 校验 Bearer token，不真开浏览器，
 * 直接回 1×1 PNG；并把 SHIYANPAI_RENDER_BRIDGE_FILE 指向临时描述文件。
 */
async function startFakeRenderBridge(t) {
  const token = 'bridge-token-0123456789abcdef0123456789';
  const renders = [];
  const fail = { value: false };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      if (request.headers.authorization !== `Bearer ${token}`) {
        response.writeHead(401, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      renders.push(payload);
      response.writeHead(200, { 'content-type': 'application/json' });
      if (fail.value) {
        response.end(JSON.stringify({ ok: false, error: '模拟渲染失败' }));
        return;
      }
      response.end(JSON.stringify({ ok: true, data: PNG_1X1.toString('base64'), warnings: [] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('render bridge has no port');
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-bridge-'));
  const bridgeFile = path.join(dir, 'poster-render-bridge.json');
  await writeFile(
    bridgeFile,
    JSON.stringify({ version: 1, url: `http://127.0.0.1:${address.port}/render`, token }),
  );
  const previous = process.env.SHIYANPAI_RENDER_BRIDGE_FILE;
  process.env.SHIYANPAI_RENDER_BRIDGE_FILE = bridgeFile;
  t.after(async () => {
    if (previous === undefined) delete process.env.SHIYANPAI_RENDER_BRIDGE_FILE;
    else process.env.SHIYANPAI_RENDER_BRIDGE_FILE = previous;
    await new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
    await rm(dir, { recursive: true, force: true });
  });
  return { renders, fail, token, bridgeFile };
}

test('两段式登录：--phone 发码、--verify 保存 0600 凭据且绝不输出 token', async (t) => {
  const { mock, configDir, credentialsPath, pendingPath, run } = await setup(t);

  const phone = await run(['login', '--phone', MOBILE]);
  assert.equal(phone.code, 0, phone.stderr);
  assert.deepEqual(phone.json, {
    ok: true,
    mobile: '138****0000',
    message: phone.json.message,
  });
  assert.match(phone.json.message, /login --verify/);
  assert.equal(phone.stdout.includes(TOKEN), false);
  assert.equal(phone.stderr.includes(TOKEN), false);
  assert.deepEqual(mock.state.smsRequests.at(-1), { mobile: MOBILE, scene: 'MOBILE_LOGIN' });
  assert.equal(existsSync(pendingPath), true);
  if (process.platform !== 'win32') {
    assert.equal((await stat(pendingPath)).mode & 0o777, 0o600);
  }

  const verify = await run(['login', '--verify', CODE]);
  assert.equal(verify.code, 0, verify.stderr);
  assert.equal(verify.json.ok, true);
  assert.equal(verify.json.loggedIn, true);
  assert.equal(verify.json.mobile, '138****0000');
  assert.equal(verify.json.account.userId, 56);
  assert.equal(verify.json.account.nickName, '研究员');
  assert.equal(verify.stdout.includes(TOKEN), false);
  assert.equal(verify.stderr.includes(TOKEN), false);
  assert.deepEqual(mock.state.loginRequests.at(-1), {
    mobile: MOBILE,
    verificationCode: CODE,
    type: '1',
  });

  assert.equal(existsSync(credentialsPath), true);
  assert.equal(existsSync(pendingPath), false);
  const saved = JSON.parse(await readFile(credentialsPath, 'utf8'));
  assert.equal(saved.token, TOKEN);
  assert.equal(saved.mobileMasked, '138****0000');
  // 凭据文件不保存原始手机号，也不会有明文手机号字段。
  assert.equal(JSON.stringify(saved).includes(MOBILE), false);
  if (process.platform !== 'win32') {
    assert.equal((await stat(credentialsPath)).mode & 0o777, 0o600);
    assert.equal((await stat(configDir)).mode & 0o777, 0o700);
  }
  // Authorization 直接放 JWT 原文，不带 Bearer 前缀。
  assert.ok(mock.state.authHeaders.includes(TOKEN));
  assert.equal(
    mock.state.authHeaders.some((value) => value.startsWith('Bearer ')),
    false,
  );
});

test('交互式 login：从 stdin 管道读手机号与验证码并保存凭据', async (t) => {
  const { mock, credentialsPath, run } = await setup(t);
  const result = await run(['login'], { stdinText: `${MOBILE}\n${CODE}\n` });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.loggedIn, true);
  assert.equal(result.json.mobile, '138****0000');
  assert.match(result.stderr, /手机号/);
  assert.match(result.stderr, /验证码/);
  assert.equal(result.stdout.includes(TOKEN), false);
  assert.equal(result.stderr.includes(TOKEN), false);
  const saved = JSON.parse(await readFile(credentialsPath, 'utf8'));
  assert.equal(saved.token, TOKEN);
  assert.equal(mock.state.smsRequests.length, 1);
  assert.equal(mock.state.loginRequests.length, 1);
});

test('login 错误分支：无待验证请求 / 手机号非法 / 验证码错误保留 pending 可重试 / 限流', async (t) => {
  const { mock, credentialsPath, pendingPath, run } = await setup(t);

  const noPending = await run(['login', '--verify', CODE]);
  assert.equal(noPending.code, 1);
  assert.match(noPending.stderr, /PENDING_MISSING/);
  assert.match(noPending.stderr, /--phone/);
  assert.equal(mock.state.loginRequests.length, 0);

  const badPhone = await run(['login', '--phone', '123']);
  assert.equal(badPhone.code, 1);
  assert.match(badPhone.stderr, /MOBILE_INVALID/);
  assert.equal(mock.state.smsRequests.length, 0);

  const sent = await run(['login', '--phone', MOBILE]);
  assert.equal(sent.code, 0, sent.stderr);
  const wrong = await run(['login', '--verify', '111111']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.stderr, /LOGIN_FAILED/);
  assert.match(wrong.stderr, /验证码/);
  assert.equal(existsSync(credentialsPath), false);
  // 验证码错误不丢弃 pending：用户拿到正确验证码后可以继续 --verify。
  assert.equal(existsSync(pendingPath), true);
  const retry = await run(['login', '--verify', CODE]);
  assert.equal(retry.code, 0, retry.stderr);
  assert.equal(existsSync(credentialsPath), true);
  assert.equal(existsSync(pendingPath), false);

  mock.state.smsRateLimited = true;
  const limited = await run(['login', '--phone', MOBILE]);
  assert.equal(limited.code, 1);
  assert.match(limited.stderr, /SMS_RATE_LIMIT/);
  assert.match(limited.stderr, /等待 1 分钟/);

  // 两段式参数不能一次全传，避免把验证码当发码前置。
  const both = await run(['login', '--phone', MOBILE, '--verify', CODE]);
  assert.equal(both.code, 1);
  assert.match(both.stderr, /INVALID_ARGS/);

  // 超过 15 分钟的待验证状态：提示重新发码并清理 pending。
  await writeFile(
    pendingPath,
    JSON.stringify({ version: 1, mobile: MOBILE, sentAt: Date.now() - 16 * 60_000 }),
  );
  const expiredPending = await run(['login', '--verify', CODE]);
  assert.equal(expiredPending.code, 1);
  assert.match(expiredPending.stderr, /PENDING_EXPIRED/);
  assert.equal(existsSync(pendingPath), false);
});

test('status / whoami：只报告登录状态与脱敏手机号，包含过期与损坏分支', async (t) => {
  const { mock, credentialsPath, run, login } = await setup(t);

  const before = await run(['status']);
  assert.equal(before.code, 0, before.stderr);
  assert.equal(before.json.loggedIn, false);
  assert.equal(before.json.status, 'logged_out');
  assert.match(before.json.message, /login/);
  assert.equal(before.stdout.includes(TOKEN), false);

  await login();
  const after = await run(['status']);
  assert.equal(after.code, 0, after.stderr);
  assert.equal(after.json.loggedIn, true);
  assert.equal(after.json.status, 'ok');
  assert.equal(after.json.mobile, '138****0000');
  assert.equal(after.json.account.userId, 56);
  assert.equal(after.json.account.nickName, '研究员');
  assert.equal(after.json.account.postPermission, 1);
  assert.equal(after.stdout.includes(TOKEN), false);

  const whoami = await run(['whoami']);
  assert.equal(whoami.code, 0, whoami.stderr);
  assert.equal(whoami.json.loggedIn, true);
  assert.equal(whoami.json.mobile, '138****0000');
  assert.equal(whoami.stdout.includes(TOKEN), false);

  // 过期 token：本地看 exp 就能判定，无需再打接口。
  const expiredToken = makeJwt(Math.floor(Date.now() / 1000) - 3600);
  await writeFile(
    credentialsPath,
    JSON.stringify({
      version: 1,
      token: expiredToken,
      savedAt: 1,
      mobileMasked: '138****0000',
      account: null,
    }),
  );
  const requestsBefore = mock.state.requests.length;
  const expired = await run(['status']);
  assert.equal(expired.code, 0, expired.stderr);
  assert.equal(expired.json.loggedIn, false);
  assert.equal(expired.json.status, 'expired');
  assert.ok(expired.json.expiresAt);
  assert.equal(expired.stdout.includes(expiredToken), false);
  assert.equal(mock.state.requests.length, requestsBefore);

  // 凭据文件损坏：友好提示，不泄露内容。
  await writeFile(credentialsPath, '{not valid json');
  const corrupt = await run(['status']);
  assert.equal(corrupt.code, 0, corrupt.stderr);
  assert.equal(corrupt.json.loggedIn, false);
  assert.equal(corrupt.json.status, 'credentials_corrupt');
  assert.match(corrupt.json.message, /logout/);
  assert.equal(corrupt.stdout.includes('{not valid json'), false);

  const logout = await run(['logout']);
  assert.equal(logout.code, 0, logout.stderr);
  assert.equal(logout.json.ok, true);
  assert.equal(logout.json.removed, true);
  assert.equal(existsSync(credentialsPath), false);
  const logoutAgain = await run(['logout']);
  assert.equal(logoutAgain.code, 0, logoutAgain.stderr);
  assert.equal(logoutAgain.json.removed, false);
});

test('context：未登录返回引导与参数说明；登录后返回账号、平台配置与可用类别', async (t) => {
  const { run, login } = await setup(t);

  const before = await run(['context']);
  assert.equal(before.code, 0, before.stderr);
  assert.equal(before.json.login.loggedIn, false);
  assert.equal(before.json.login.status, 'logged_out');
  assert.deepEqual(before.json.contentConfig, {
    categoryMode: 'category',
    categoryRequired: false,
  });
  assert.deepEqual(
    before.json.categories.map((group) => [group.site, group.categories.map((item) => item.id)]),
    [
      ['首页', [11, 12]],
      ['市集', [31]],
    ],
  );
  assert.ok(before.json.parameters.length >= 10);
  assert.equal(
    before.json.parameters.some((entry) => 'prefill' in entry),
    false,
  );
  assert.ok(before.json.parameters.every((entry) => typeof entry.flag === 'string'));
  assert.equal(before.stdout.includes(TOKEN), false);

  await login();
  const after = await run(['context']);
  assert.equal(after.code, 0, after.stderr);
  assert.equal(after.json.login.loggedIn, true);
  assert.equal(after.json.login.status, 'ok');
  assert.equal(after.json.login.mobile, '138****0000');
  assert.equal(after.json.login.account.userId, 56);
  assert.deepEqual(after.json.contentConfig, { categoryMode: 'category', categoryRequired: false });
  assert.deepEqual(after.json.categories[0].categories[0], {
    id: 11,
    name: '科研方法',
    site: 1,
    sort: 3,
  });
  assert.equal(after.stdout.includes(TOKEN), false);
});

test('categories：游客可读、默认两站点、--site 单站点、未知站点被拒', async (t) => {
  const { mock, run } = await setup(t);

  const both = await run(['categories']);
  assert.equal(both.code, 0, both.stderr);
  assert.deepEqual(both.json.contentConfig, { categoryMode: 'category', categoryRequired: false });
  assert.deepEqual(
    both.json.groups.map((group) => [group.site, group.categories.length]),
    [
      ['首页', 2],
      ['市集', 1],
    ],
  );
  assert.equal(both.stdout.includes(TOKEN), false);
  // 类别与内容配置都是游客可读接口：未登录也能拉到。
  assert.equal(
    mock.state.requests.some((request) => request.pathname === '/wechat/post/category/list'),
    true,
  );
  assert.equal(mock.state.authHeaders.length, 0);

  const market = await run(['categories', '--site', '市集']);
  assert.equal(market.code, 0, market.stderr);
  assert.equal(market.json.site, '市集');
  assert.deepEqual(
    market.json.categories.map((item) => [item.id, item.name]),
    [[31, '科研转化']],
  );

  const unknownSite = await run(['categories', '--site', '论坛']);
  assert.equal(unknownSite.code, 1);
  assert.match(unknownSite.stderr, /INVALID_SITE/);

  const unknownFlag = await run(['categories', '--nope', 'x']);
  assert.equal(unknownFlag.code, 1);
  assert.match(unknownFlag.stderr, /INVALID_ARGS/);
});

test('submit 不带 --confirm：本地直接拒绝且零网络请求，也不要求先登录', async (t) => {
  const { mock, run } = await setup(t);
  const result = await run([
    'submit',
    '--title',
    '标题',
    '--content',
    '正文',
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /CONFIRM_REQUIRED/);
  assert.match(result.stderr, /--confirm/);
  assert.equal(mock.state.requests.length, 0);
  assert.equal(mock.state.submitted.length, 0);

  const notLoggedIn = await run([
    'submit',
    '--confirm',
    '--title',
    '标题',
    '--content',
    '正文',
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(notLoggedIn.code, 1);
  assert.match(notLoggedIn.stderr, /AUTH_MISSING/);
  assert.match(notLoggedIn.stderr, /login/);
  assert.equal(mock.state.requests.length, 0);
});

test('submit 组图首页：纯文本正文、本机图上传、首图作封面、类别校验', async (t) => {
  const { mock, run, login } = await setup(t);
  const workDir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-files-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const firstPath = path.join(workDir, 'first.png');
  await writeFile(firstPath, PNG_1X1);
  await login();

  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '实研派测试',
    '--summary',
    '一句话简介',
    '--site',
    '首页',
    '--content',
    '# 标题\n\n**加粗** 正文 #科研',
    '--images',
    firstPath,
    '--images',
    'https://example.com/remote.png',
    '--category-id',
    '11',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.postId, 4321);
  assert.equal(result.json.mode, '组图');
  assert.equal(result.json.postType, '图文');
  assert.equal(result.json.site, '首页');
  assert.deepEqual(result.json.category, { id: 11, name: '科研方法' });
  assert.equal(result.json.imageCount, 2);
  assert.equal(result.json.account.mobile, '138****0000');
  assert.match(result.json.coverUrl, /\/cdn\/wmshop_temp\//);
  assert.equal(result.stdout.includes(TOKEN), false);
  assert.equal(result.stderr.includes(TOKEN), false);

  assert.equal(mock.state.submitted.length, 1);
  const post = mock.state.submitted[0];
  assert.equal(post.postType, 1);
  assert.equal(post.publishSite, 1);
  assert.equal(post.title, '实研派测试');
  assert.equal(post.summary, '一句话简介');
  assert.equal(post.categoryId, 11);
  // 标签已废弃：payload 里不该再有 tagIds，也不应带 userId（发布者恒为登录用户）。
  assert.equal('tagIds' in post, false);
  assert.equal('userId' in post, false);
  // 组图帖的正文按纯文本原样提交，不经 Markdown → HTML。
  assert.equal(post.content, '# 标题\n\n**加粗** 正文 #科研');
  assert.equal(post.images.length, 2);
  assert.match(post.images[0], /\/cdn\/wmshop_temp\//);
  assert.equal(post.images[1], 'https://example.com/remote.png');
  // 未传 --cover：封面回退到 images[0]。
  assert.equal(post.coverImg, post.images[0]);
  assert.equal(post.allowCopy, true);
  assert.equal(post.declareOriginal, false);
  const publishExt = JSON.parse(post.publishExt);
  assert.equal(publishExt.source, 'desktop-gallery');
  assert.deepEqual(publishExt.images, post.images);
  assert.equal(publishExt.content, post.content);

  assert.equal(mock.state.ossUploads.length, 1);
  assert.equal(mock.state.ossUploads[0].filename, 'first.png');
  assert.equal(mock.state.ossUploads[0].contentType, 'image/png');
  // 远程图片不会被 CLI 下载（只出现 mock 服务端自身收到的请求路径）。
  assert.equal(
    mock.state.requests.some((request) => request.pathname.includes('remote.png')),
    false,
  );
});

test('submit 市集：正文来自 stdin、demands 映射、首页带 demands 被拒', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();

  const result = await run(
    [
      'submit',
      '--confirm',
      '--site',
      '市集',
      '--title',
      '求购抗体',
      '--summary',
      '科研转化',
      '--content-file',
      '-',
      '--images',
      'https://example.com/1.png',
      '--images',
      'https://example.com/2.png',
      '--category-id',
      '31',
      '--demands',
      '[{"name":"抗体","description":"求购抗体","amount":1200}]',
    ],
    { stdinText: '求购抗体，预算可谈 #科研转化\n' },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.site, '市集');
  assert.equal(result.json.postId, 4321);
  assert.equal(result.json.mode, '组图');
  assert.deepEqual(result.json.category, { id: 31, name: '科研转化' });
  assert.equal(result.stdout.includes(TOKEN), false);
  assert.equal(mock.state.ossUploads.length, 0);

  const post = mock.state.submitted.at(-1);
  assert.equal(post.publishSite, 2);
  assert.equal(post.categoryId, 31);
  assert.equal(post.content, '求购抗体，预算可谈 #科研转化');
  assert.deepEqual(post.images, ['https://example.com/1.png', 'https://example.com/2.png']);
  assert.equal('tagIds' in post, false);
  assert.equal(post.demands.length, 1);
  assert.equal(post.demands[0].name, '抗体');
  assert.equal(post.demands[0].description, '求购抗体');
  assert.equal(post.demands[0].amount, 1200);

  const submittedBefore = mock.state.submitted.length;
  const homeDemands = await run([
    'submit',
    '--confirm',
    '--site',
    '首页',
    '--title',
    'x',
    '--content',
    '正文',
    '--images',
    'https://example.com/a.png',
    '--demands',
    '[{"name":"抗体","amount":100}]',
  ]);
  assert.equal(homeDemands.code, 1);
  assert.match(homeDemands.stderr, /DEMANDS_NOT_ALLOWED/);
  assert.equal(mock.state.submitted.length, submittedBefore);
});

test('submit 视频：缺参数被拒；完整视频帖上传 MP4 并提交宽高', async (t) => {
  const { mock, run, login } = await setup(t);
  const workDir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-video-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const videoPath = path.join(workDir, 'demo.mp4');
  await writeFile(videoPath, MP4_HEADER);
  await login();

  const missing = await run([
    'submit',
    '--confirm',
    '--post-type',
    '视频',
    '--title',
    '实验记录',
    '--summary',
    '视频说明',
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /MISSING_VIDEO/);
  assert.equal(mock.state.submitted.length, 0);

  const ok = await run([
    'submit',
    '--confirm',
    '--post-type',
    '视频',
    '--title',
    '实验记录',
    '--summary',
    '视频说明',
    '--video',
    videoPath,
    '--video-width',
    '1920',
    '--video-height',
    '1080',
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.json.postType, '视频');
  assert.match(ok.json.videoUrl, /\/cdn\/wmshop_temp\//);
  assert.equal(ok.stdout.includes(TOKEN), false);
  const post = mock.state.submitted.at(-1);
  assert.equal(post.postType, 2);
  assert.equal(post.content, '');
  assert.equal(post.videoWidth, 1920);
  assert.equal(post.videoHeight, 1080);
  assert.match(post.videoUrl, /\/cdn\/wmshop_temp\//);
  assert.equal(mock.state.ossUploads.at(-1).filename, 'demo.mp4');
  assert.equal(mock.state.ossUploads.at(-1).contentType, 'video/mp4');
});

test('submit 类别校验：未知类别列出可用类别、必填未传被拒；正文与 HTML 冲突被拒', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();

  const unknown = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--images',
    'https://example.com/a.png',
    '--category-id',
    '99',
  ]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /CATEGORY_INVALID/);
  assert.match(unknown.stderr, /科研方法/);
  assert.match(unknown.stderr, /实验技巧/);
  assert.equal(mock.state.submitted.length, 0);

  mock.state.categoryRequired = true;
  const missing = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--images',
    'https://example.com/a.png',
  ]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /CATEGORY_REQUIRED/);
  assert.match(missing.stderr, /科研方法/);
  assert.equal(mock.state.submitted.length, 0);
  mock.state.categoryRequired = false;

  const conflict = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--content-html',
    '<p>正文</p>',
    '--images',
    'https://example.com/a.png',
  ]);
  assert.equal(conflict.code, 1);
  assert.match(conflict.stderr, /CONTENT_CONFLICT/);
  assert.equal(mock.state.submitted.length, 0);
});

test('错误映射与脱敏：HTTP 错误体含 token 被抹掉；AUTH 清除凭据；账号名中的 token 被脱敏', async (t) => {
  const { mock, credentialsPath, run, login } = await setup(t);
  await login();

  mock.state.submitHttpError = { status: 500, body: `upstream echo token=${TOKEN}` };
  const failed = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--images',
    'https://example.com/a.png',
  ]);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /HTTP 500/);
  assert.match(failed.stderr, /\[REDACTED\]/);
  assert.equal(failed.stderr.includes(TOKEN), false);
  assert.equal(failed.stdout.includes(TOKEN), false);
  assert.equal(mock.state.submitted.length, 0);
  mock.state.submitHttpError = null;

  mock.state.meNickName = TOKEN;
  const status = await run(['status']);
  assert.equal(status.code, 0, status.stderr);
  assert.equal(status.json.loggedIn, true);
  assert.equal(status.stdout.includes(TOKEN), false);
  assert.match(status.stdout, /\[REDACTED\]/);
  mock.state.meNickName = '研究员';

  mock.state.authReject = true;
  const rejected = await run(['submissions']);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /AUTH/);
  assert.match(rejected.stderr, /login/);
  assert.equal(rejected.stderr.includes(TOKEN), false);
  assert.equal(existsSync(credentialsPath), false);
});

test('损坏凭据：context/submit 给出友好 CLI 提示', async (t) => {
  const { configDir, credentialsPath, run } = await setup(t);
  await mkdir(configDir, { recursive: true });
  await writeFile(credentialsPath, '{"token":');

  const context = await run(['context']);
  assert.equal(context.code, 0, context.stderr);
  assert.equal(context.json.login.status, 'credentials_corrupt');
  assert.match(context.json.login.message, /logout/);
  assert.equal(context.stdout.includes('{"token":'), false);

  const submit = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(submit.code, 1);
  assert.match(submit.stderr, /CREDENTIALS_CORRUPT/);
  assert.match(submit.stderr, /logout/);
});

test('入口脚本：可执行、shebang、--help / --version，未带 --confirm 的 submit 不落盘', async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home };

  const firstLine = (await readFile(cliPath, 'utf8')).split('\n')[0];
  assert.equal(firstLine, '#!/usr/bin/env node');
  if (process.platform !== 'win32') {
    assert.notEqual((await stat(cliPath)).mode & 0o111, 0);
  }

  const help = spawnSync(process.execPath, [cliPath, '--help'], { env, encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /submit/);
  assert.match(help.stdout, /--confirm/);
  assert.match(help.stdout, /login --phone/);

  const version = spawnSync(process.execPath, [cliPath, '--version'], { env, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), `shiyanpai-post ${pkg.version}`);

  const rejected = spawnSync(
    process.execPath,
    [
      cliPath,
      'submit',
      '--title',
      'x',
      '--content',
      '正文',
      '--cover',
      'https://example.com/c.png',
    ],
    { env, encoding: 'utf8' },
  );
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /CONFIRM_REQUIRED/);
  assert.equal(existsSync(path.join(home, '.config', 'shiyanpai-post')), false);
});

test('submit --draft-id：透传 draftId；非法 draft-id 被拒', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();

  const ok = await run([
    'submit',
    '--confirm',
    '--title',
    '草稿发布',
    '--content',
    '正文',
    '--images',
    'https://example.com/a.png',
    '--draft-id',
    '321',
  ]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(mock.state.submitted.at(-1).draftId, 321);

  const before = mock.state.submitted.length;
  const bad = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--images',
    'https://example.com/a.png',
    '--draft-id',
    '0',
  ]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /DRAFT_ID_INVALID/);
  assert.equal(mock.state.submitted.length, before);
});

test('submit 组图带 --content-html 在本地被拒（组图正文只支持纯文本）', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '富文本组图',
    '--content-html',
    '<p>富文本正文</p>',
    '--images',
    'https://example.com/a.png',
  ]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /CONTENT_HTML_NOT_ALLOWED/);
  assert.match(result.stderr, /只支持纯文本/);
  assert.match(result.stderr, /--content/);
  assert.equal(mock.state.submitted.length, 0);
  assert.equal(mock.state.ossUploads.length, 0);
});

test('submit 写长文 --content-html：按白名单清洗脚本与事件属性', async (t) => {
  const { mock, run, login } = await setup(t);
  await startFakeRenderBridge(t);
  await login();
  const dirty =
    '<p onclick="alert(1)">段落<script>alert(1)</script></p>' +
    '<a href="javascript:alert(1)">坏链接</a><div style="position:fixed">样式</div>';
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '长文 HTML 清洗',
    '--content-html',
    dirty,
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.mode, '写长文');
  const post = mock.state.submitted.at(-1);
  assert.equal(post.content.includes('<'), false);
  assert.equal(post.content.includes('段落'), true);
  assert.equal(post.content.includes('script'), false);
  assert.equal(post.content.includes('onclick'), false);
  const publishExt = JSON.parse(post.publishExt);
  assert.equal(publishExt.longform.rawText.includes('<script'), false);
  assert.equal(publishExt.longform.rawText.includes('onclick'), false);
  assert.equal(publishExt.longform.rawText.includes('javascript:'), false);
  assert.equal(publishExt.longform.rawText.includes('position:fixed'), false);
});

test('submit 写长文带图被拒：--images 是组图，纯文字长文不支持正文插图', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '长文插图',
    '--content',
    '# 标题\n\n![本机图](https://example.com/body.png)',
  ]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /LONG_FORM_IMAGE/);
  assert.equal(mock.state.submitted.length, 0);
});

test('submit 组图 data URI：图片 / 封面解码后上传，payload 不保留 data:', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();
  const dataUri = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    'data 图',
    '--content',
    '纯文本描述 #话题',
    '--images',
    dataUri,
    '--cover',
    dataUri,
  ]);
  assert.equal(result.code, 0, result.stderr);
  const post = mock.state.submitted.at(-1);
  assert.equal(post.content, '纯文本描述 #话题');
  assert.match(post.coverImg, /\/cdn\/wmshop_temp\//);
  assert.equal(post.images.length, 1);
  assert.match(post.images[0], /\/cdn\/wmshop_temp\//);
  assert.equal(JSON.stringify(post).includes('data:'), false);
  assert.equal(mock.state.ossUploads.length, 2);
  assert.ok(mock.state.ossUploads.every((upload) => upload.contentType === 'image/png'));
});

test('submit --demands-file：从文件读取需求数组并映射（含本机图片上传）', async (t) => {
  const { mock, run, login } = await setup(t);
  const workDir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-demands-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const demandsPath = path.join(workDir, 'demands.json');
  const imagePath = path.join(workDir, 'demand.png');
  await writeFile(imagePath, PNG_1X1);
  await writeFile(
    demandsPath,
    JSON.stringify([{ name: '抗体', description: '求购抗体', amount: 800, img: imagePath }]),
  );
  await login();

  const result = await run([
    'submit',
    '--confirm',
    '--site',
    '市集',
    '--title',
    '需求帖',
    '--content',
    '需求说明',
    '--images',
    'https://example.com/cover.png',
    '--category-id',
    '31',
    '--demands-file',
    demandsPath,
  ]);
  assert.equal(result.code, 0, result.stderr);
  const post = mock.state.submitted.at(-1);
  assert.equal(post.demands.length, 1);
  assert.equal(post.demands[0].name, '抗体');
  assert.equal(post.demands[0].amount, 800);
  assert.match(post.demands[0].img, /\/cdn\/wmshop_temp\//);
  assert.equal(mock.state.ossUploads.length, 1);
});

test('logout：同时清除凭据与待验证的 pending 状态', async (t) => {
  const { run, credentialsPath, pendingPath } = await setup(t);
  const phone = await run(['login', '--phone', MOBILE]);
  assert.equal(phone.code, 0, phone.stderr);
  assert.equal(existsSync(pendingPath), true);

  const logout = await run(['logout']);
  assert.equal(logout.code, 0, logout.stderr);
  assert.equal(logout.json.ok, true);
  assert.equal(logout.json.removed, true);
  assert.equal(existsSync(pendingPath), false);
  assert.equal(existsSync(credentialsPath), false);

  // 只有 pending、没有凭据时，logout 也清 pending 并报告 removed=true。
  await run(['login', '--phone', MOBILE]);
  assert.equal(existsSync(pendingPath), true);
  const second = await run(['logout']);
  assert.equal(second.code, 0, second.stderr);
  assert.equal(second.json.removed, true);
  assert.equal(existsSync(pendingPath), false);
});

test('AUTH_EXPIRED：本地过期凭据被清除，不再发请求也不读正文文件', async (t) => {
  const { mock, credentialsPath, run } = await setup(t);
  const expiredToken = makeJwt(Math.floor(Date.now() / 1000) - 60);
  const expiredCredentials = JSON.stringify({
    version: 1,
    token: expiredToken,
    savedAt: 1,
    mobileMasked: '138****0000',
    account: null,
  });
  await writeFile(credentialsPath, expiredCredentials);

  const expired = await run(['submissions']);
  assert.equal(expired.code, 1);
  assert.match(expired.stderr, /AUTH_EXPIRED/);
  assert.match(expired.stderr, /已清除/);
  assert.match(expired.stderr, /login/);
  assert.equal(expired.stderr.includes(expiredToken), false);
  assert.equal(existsSync(credentialsPath), false);
  assert.equal(mock.state.requests.length, 0);

  await writeFile(credentialsPath, expiredCredentials);
  const submit = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content-file',
    path.join(tmpdir(), 'shiyanpai-post-no-such-file.md'),
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(submit.code, 1);
  assert.match(submit.stderr, /AUTH_EXPIRED/);
  assert.equal(existsSync(credentialsPath), false);
  assert.equal(mock.state.requests.length, 0);
});

test('submit 未登录：先报 AUTH_MISSING，不读取正文文件', async (t) => {
  const { mock, run } = await setup(t);
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content-file',
    path.join(tmpdir(), 'shiyanpai-post-not-exist.md'),
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /AUTH_MISSING/);
  assert.doesNotMatch(result.stderr, /FILE_READ/);
  assert.equal(mock.state.requests.length, 0);
});

test('submissions：未登录、非法参数与 401', async (t) => {
  const { mock, credentialsPath, run, login } = await setup(t);

  const before = await run(['submissions']);
  assert.equal(before.code, 1);
  assert.match(before.stderr, /AUTH_MISSING/);
  assert.equal(mock.state.requests.length, 0);

  await login();
  for (const argv of [
    ['submissions', '--status', 'bogus'],
    ['submissions', '--type', '音频'],
    ['submissions', '--site', '论坛'],
    ['submissions', '--page', '0'],
    ['submissions', '--page', '9007199254740993'],
    ['submissions', '--page-size', '51'],
    ['submissions', '--post-id', 'abc'],
    ['submissions', '--post-id', '9007199254740993'],
    ['submissions', '--nope', 'x'],
  ]) {
    const result = await run(argv);
    assert.equal(result.code, 1, argv.join(' '));
    assert.match(result.stderr, /INVALID_ARGS/, argv.join(' '));
  }
  assert.equal(mock.state.myPostQueries.length, 0);

  mock.state.authReject = true;
  const rejected = await run(['submissions']);
  assert.equal(rejected.code, 1);
  assert.match(rejected.stderr, /AUTH/);
  assert.equal(existsSync(credentialsPath), false);
});

test('submissions：默认文本输出、状态 / 类型 / 站点筛选与分页参数', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();

  const text = await run(['submissions']);
  assert.equal(text.code, 0, text.stderr);
  assert.equal(parseJson(text.stdout), null);
  assert.match(text.stdout, /我的投稿：第 1 页/);
  assert.match(text.stdout, /\[审核中\] #9001 审核中的图文/);
  assert.match(text.stdout, /\[已发布\] #9002 已发布的视频/);
  assert.match(text.stdout, /\[发布失败\] #9003 被驳回的抗体帖/);
  assert.match(text.stdout, /驳回原因：内容包含未授权联系方式/);
  assert.match(text.stdout, /可修改后重新提交：是/);
  assert.match(text.stdout, /提交 2026-12-28 10:00:00/);
  assert.match(text.stdout, /图片：0 张/);
  assert.deepEqual(mock.state.myPostQueries.at(-1), {
    pageNum: '1',
    pageSize: '10',
    postType: null,
    publishSite: null,
    auditResult: null,
  });

  const failed = await run(['submissions', '--status', 'failed', '--json']);
  assert.equal(failed.code, 0, failed.stderr);
  assert.equal(failed.json.ok, true);
  assert.equal(failed.json.total, 1);
  assert.equal(failed.json.items.length, 1);
  assert.deepEqual(failed.json.items[0], {
    id: 9003,
    title: '被驳回的抗体帖',
    summary: '简介 C',
    postType: '图文',
    site: '市集',
    status: 'failed',
    statusText: '发布失败',
    auditResult: 3,
    rejectReason: '内容包含未授权联系方式',
    rePublishable: true,
    tagNames: ['科研转化'],
    coverImg: 'https://cdn.example/c.png',
    original: false,
    originalFlag: null,
    categoryId: null,
    categoryName: '',
    topics: [],
    videoUrl: '',
    gmtCreated: '2026-12-28 10:00:00',
    publishTime: null,
    readCount: 0,
    likeCount: 0,
    commentCount: 0,
    collectCount: 0,
    imageCount: 0,
  });
  assert.equal('images' in failed.json.items[0], false);
  assert.equal(mock.state.myPostQueries.at(-1).auditResult, '3');

  const video = await run(['submissions', '--type', '视频', '--site', '首页', '--json']);
  assert.equal(video.code, 0, video.stderr);
  assert.equal(video.json.items.length, 1);
  assert.equal(video.json.items[0].id, 9002);
  assert.deepEqual(video.json.items[0].tagNames, ['多组学', '转录调控']);
  assert.equal(video.json.items[0].rejectReason, null);
  assert.equal(video.json.items[0].status, 'published');
  assert.equal(mock.state.myPostQueries.at(-1).postType, '2');
  assert.equal(mock.state.myPostQueries.at(-1).publishSite, '1');

  const all = await run(['submissions', '--status', 'all', '--json']);
  assert.equal(all.code, 0, all.stderr);
  assert.equal(all.json.total, 3);
  assert.equal(mock.state.myPostQueries.at(-1).auditResult, null);

  const page2 = await run(['submissions', '--page', '2', '--page-size', '1', '--json']);
  assert.equal(page2.code, 0, page2.stderr);
  assert.equal(page2.json.page, 2);
  assert.equal(page2.json.pageSize, 1);
  assert.equal(page2.json.total, 3);
  assert.equal(page2.json.hasMore, true);
  assert.equal(page2.json.items[0].id, 9002);

  const last = await run(['submissions', '--page', '3', '--page-size', '1', '--json']);
  assert.equal(last.json.hasMore, false);
  assert.equal(last.json.items[0].id, 9001);

  const empty = await run(['submissions', '--page', '9', '--page-size', '1']);
  assert.equal(empty.code, 0, empty.stderr);
  assert.match(empty.stdout, /没有符合条件的投稿/);
});

test('submissions：statusText 缺失时回退 auditResult，空 rejectReason 归一 null', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();
  mock.state.myPosts = [
    {
      id: 101,
      title: 'A',
      postType: 1,
      publishSite: 1,
      statusText: '',
      auditResult: 3,
      rejectReason: '',
      rePublishable: 1,
      tagNames: [],
    },
    {
      id: 102,
      title: 'B',
      postType: 2,
      publishSite: 2,
      statusText: '',
      auditResult: 2,
      rejectReason: null,
      rePublishable: false,
      tagNames: null,
    },
    {
      id: 103,
      title: 'C',
      postType: 1,
      publishSite: 1,
      statusText: '',
      auditResult: 1,
      rejectReason: '  ',
      rePublishable: true,
      tagNames: [],
    },
    {
      id: 104,
      title: 'D',
      postType: 1,
      publishSite: 1,
      statusText: '未知态',
      auditResult: 9,
      rejectReason: '',
      rePublishable: false,
      tagNames: [],
    },
    {
      id: 105,
      title: 'E',
      postType: 1,
      publishSite: 1,
      statusText: '审核通过',
      auditResult: 1,
      rejectReason: '',
      rePublishable: false,
      tagNames: [],
    },
    {
      id: 106,
      title: 'F',
      postType: 1,
      publishSite: 1,
      statusText: '审核拒绝',
      auditResult: 1,
      rejectReason: '未通过',
      rePublishable: true,
      tagNames: [],
    },
  ];
  const result = await run(['submissions', '--json']);
  assert.equal(result.code, 0, result.stderr);
  const byId = new Map(result.json.items.map((item) => [item.id, item]));
  assert.equal(byId.get(105).status, 'published');
  assert.equal(byId.get(106).status, 'failed');
  assert.equal(byId.get(101).status, 'failed');
  assert.equal(byId.get(101).rejectReason, null);
  assert.equal(byId.get(101).rePublishable, true);
  assert.equal(byId.get(102).status, 'published');
  assert.equal(byId.get(102).postType, '视频');
  assert.equal(byId.get(102).site, '市集');
  assert.deepEqual(byId.get(102).tagNames, []);
  assert.equal(byId.get(103).status, 'reviewing');
  assert.equal(byId.get(103).rejectReason, null);
  assert.equal(byId.get(104).status, 'unknown');
  assert.equal(byId.get(104).auditResult, null);
});

test('submissions --post-id：本地跨页匹配、命中返回该条、未找到明确说明', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();
  mock.state.myPosts = Array.from({ length: 120 }, (_, index) => {
    const id = 2000 - index;
    return {
      id,
      title: `投稿 ${id}`,
      summary: '',
      postType: id % 2 === 0 ? 2 : 1,
      publishSite: id % 3 === 0 ? 2 : 1,
      statusText: '审核中',
      auditResult: 1,
      rejectReason: '',
      rePublishable: false,
      tagNames: [],
      gmtCreated: `2026-12-${String((index % 28) + 1).padStart(2, '0')} 00:00:00`,
      publishTime: '',
    };
  });
  mock.state.myPosts.at(-1).statusText = '发布失败';
  mock.state.myPosts.at(-1).auditResult = 3;
  mock.state.myPosts.at(-1).rejectReason = '截图不清晰';

  const target = 2000 - 70;
  const found = await run(['submissions', '--post-id', String(target), '--status', 'reviewing']);
  assert.equal(found.code, 0, found.stderr);
  assert.match(found.stdout, new RegExp(`已找到投稿.*\\n- \\[审核中\\] #${target} 投稿 ${target}`));
  assert.equal(mock.state.myPostQueries.length, 2);
  assert.deepEqual(
    mock.state.myPostQueries.map((query) => [query.pageNum, query.pageSize, query.auditResult]),
    [
      ['1', '50', '1'],
      ['2', '50', '1'],
    ],
  );

  const hitJson = await run(['submissions', '--post-id', String(target), '--json']);
  assert.equal(hitJson.code, 0, hitJson.stderr);
  assert.equal(hitJson.json.found, true);
  assert.equal(hitJson.json.scanned, 100);
  assert.equal(hitJson.json.truncated, false);
  assert.equal(hitJson.json.item.id, target);

  const before = mock.state.myPostQueries.length;
  const missing = await run(['submissions', '--post-id', '999999']);
  assert.equal(missing.code, 0, missing.stderr);
  assert.match(missing.stdout, /未找到 ID 为 999999 的投稿/);
  assert.match(missing.stdout, /已检查最近 120 条/);
  assert.equal(mock.state.myPostQueries.length - before, 3);

  const missingJson = await run(['submissions', '--post-id', '999999', '--json']);
  assert.equal(missingJson.code, 0, missingJson.stderr);
  assert.equal(missingJson.json.found, false);
  assert.equal(missingJson.json.scanned, 120);
  assert.equal(missingJson.json.truncated, false);
  assert.match(missingJson.json.message, /未找到/);

  // 传 --post-id 时非法 --page / --page-size 被忽略（回退默认值），不阻断按 id 查找。
  const badPage = await run(['submissions', '--post-id', String(target), '--page', '0', '--json']);
  assert.equal(badPage.code, 0, badPage.stderr);
  assert.equal(badPage.json.item.id, target);

  // 超过 20 页（1000 条）仍未命中：截断并明确提示。
  mock.state.myPosts = Array.from({ length: 1100 }, (_, index) => ({
    id: 5000 - index,
    title: `帖子 ${5000 - index}`,
    postType: 1,
    publishSite: 1,
    statusText: '审核中',
    auditResult: 1,
    rejectReason: '',
    rePublishable: false,
    tagNames: [],
  }));
  const truncated = await run(['submissions', '--post-id', '999999', '--json']);
  assert.equal(truncated.code, 0, truncated.stderr);
  assert.equal(truncated.json.found, false);
  assert.equal(truncated.json.scanned, 1000);
  assert.equal(truncated.json.truncated, true);
  assert.match(truncated.json.message, /已截断，仅扫描最近 1000 条/);
});

test('submit 成功 message 指向 submissions --post-id；normalizeSubmissionQuery 状态映射', async (t) => {
  const { run, login } = await setup(t);
  await login();
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '审核查询入口',
    '--content',
    '正文',
    '--images',
    'https://example.com/a.png',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.json.message, /submissions --post-id 4321/);

  assert.equal(normalizeSubmissionQuery({ status: 'published' }).auditResult, 2);
  assert.equal(normalizeSubmissionQuery({ status: 'failed' }).auditResult, 3);
  assert.equal(normalizeSubmissionQuery({ status: 'reviewing' }).auditResult, 1);
  assert.equal(normalizeSubmissionQuery({ status: 'all' }).auditResult, undefined);
  assert.deepEqual(
    normalizeSubmissionQuery({
      status: 'failed',
      post_type: '视频',
      site: '市集',
      page: 2,
      page_size: 20,
    }),
    {
      status: 'failed',
      postType: 2,
      publishSite: 2,
      auditResult: 3,
      postId: null,
      pageNum: 2,
      pageSize: 20,
    },
  );
  assert.throws(
    () => normalizeSubmissionQuery({ status: 'bogus' }),
    (error) => error.code === 'INVALID_ARGS',
  );
  assert.throws(
    () => normalizeSubmissionQuery({ post_type: '音频' }),
    (error) => error.code === 'INVALID_ARGS',
  );
  assert.equal(
    mapSubmissionRow({ id: 5, statusText: '已发布', auditResult: 2 }).status,
    'published',
  );
});

test('submit 写长文：无 --images 时按官方版式排版成页面图（假渲染桥），正文原文随帖保存', async (t) => {
  const { mock, run, login } = await setup(t);
  const bridge = await startFakeRenderBridge(t);
  await login();

  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '长文标题',
    '--summary',
    '长文简介',
    '--content',
    '# 小标题\n\n正文段落，**加粗**。',
    '--category-id',
    '11',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.mode, '写长文');
  assert.equal(result.json.postType, '图文');
  assert.equal(result.json.site, '首页');
  assert.equal(result.json.pages.cover, 1);
  assert.ok(result.json.pages.total >= 2);
  assert.equal(result.json.imageCount, result.json.pages.total);
  assert.equal(bridge.renders.length, result.json.pages.total);
  for (const render of bridge.renders) {
    assert.equal(render.width, 375);
    assert.equal(render.height, 500);
  }
  assert.equal(result.stdout.includes(TOKEN), false);

  const post = mock.state.submitted.at(-1);
  assert.equal(post.postType, 1);
  assert.equal(post.publishSite, 1);
  assert.equal(post.title, '长文标题');
  assert.equal(post.summary, '长文简介');
  assert.equal(post.categoryId, 11);
  assert.equal('tagIds' in post, false);
  // 长文正文以原文纯文本随帖保存。
  assert.equal(post.content, '小标题\n正文段落，加粗。');
  assert.equal(post.images.length, result.json.pages.total);
  assert.equal(post.coverImg, post.images[0]);
  const publishExt = JSON.parse(post.publishExt);
  assert.equal(publishExt.source, 'desktop-longform');
  assert.equal(publishExt.longform.coverMode, 'template');
  assert.match(publishExt.longform.rawText, /<h1>小标题<\/h1>[\s\S]*<strong>加粗<\/strong>/);
  assert.equal(publishExt.allowCopy, true);
  assert.equal(mock.state.ossUploads.length, result.json.pages.total);
  assert.equal(
    mock.state.ossUploads.every(
      (upload) => upload.contentType === 'image/png' && /^page-\d+\.png$/.test(upload.filename),
    ),
    true,
  );
});

test('submit 写长文限制：只支持首页；纯文字长文带 --images 会按组图提交', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();

  const market = await run([
    'submit',
    '--confirm',
    '--site',
    '市集',
    '--title',
    '市集长文',
    '--content',
    '只有文字，没有图片',
  ]);
  assert.equal(market.code, 1);
  assert.match(market.stderr, /LONG_FORM_SITE/);
  assert.equal(mock.state.submitted.length, 0);

  const tooMany = await run([
    'submit',
    '--confirm',
    '--title',
    '图太多',
    '--content',
    '描述',
    ...Array.from({ length: 55 }, (_, index) => [
      '--images',
      `https://example.com/${index + 1}.png`,
    ]).flat(),
  ]);
  assert.equal(tooMany.code, 1);
  assert.match(tooMany.stderr, /IMAGES_TOO_MANY/);
  assert.match(tooMany.stderr, /54/);
  assert.equal(mock.state.submitted.length, 0);
});

test('submit 写长文失败路径：缺桥文件 / 桥返回失败 / 正文含图 / 发市集 / 超页 / 块过大', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();

  // 1) 缺渲染桥描述文件 → RENDER_UNAVAILABLE
  const previous = process.env.SHIYANPAI_RENDER_BRIDGE_FILE;
  const dir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-nobridge-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  process.env.SHIYANPAI_RENDER_BRIDGE_FILE = path.join(dir, 'missing-bridge.json');
  try {
    const missing = await run([
      'submit',
      '--confirm',
      '--title',
      '无桥',
      '--content',
      '正文一段。',
    ]);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /RENDER_UNAVAILABLE/);
    assert.equal(mock.state.submitted.length, 0);
  } finally {
    if (previous === undefined) delete process.env.SHIYANPAI_RENDER_BRIDGE_FILE;
    else process.env.SHIYANPAI_RENDER_BRIDGE_FILE = previous;
  }

  // 2) 桥返回失败 → RENDER_FAILED
  const bridge = await startFakeRenderBridge(t);
  bridge.fail.value = true;
  const failed = await run([
    'submit',
    '--confirm',
    '--title',
    '渲染失败',
    '--content',
    '正文一段。',
  ]);
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /RENDER_FAILED/);
  assert.match(failed.stderr, /模拟渲染失败/);
  bridge.fail.value = false;
  assert.equal(mock.state.submitted.length, 0);

  // 3) 正文含图 → LONG_FORM_IMAGE
  const withImage = await run([
    'submit',
    '--confirm',
    '--title',
    '长文带图',
    '--content',
    '正文 ![图](https://example.com/a.png)',
  ]);
  assert.equal(withImage.code, 1);
  assert.match(withImage.stderr, /LONG_FORM_IMAGE/);

  // 4) 发到市集 → LONG_FORM_SITE
  const market = await run([
    'submit',
    '--confirm',
    '--site',
    '市集',
    '--title',
    '市集长文',
    '--content',
    '只有文字',
  ]);
  assert.equal(market.code, 1);
  assert.match(market.stderr, /LONG_FORM_SITE/);

  // 5) 超 54 页 → LONG_FORM_TOO_LONG（不渲染、不提交）
  bridge.renders.length = 0;
  const chunk = `${'很长的一段正文。'.repeat(40)}\n\n`;
  const tooLong = await run([
    'submit',
    '--confirm',
    '--title',
    '超长文',
    '--content',
    chunk.repeat(80),
  ]);
  assert.equal(tooLong.code, 1);
  assert.match(tooLong.stderr, /LONG_FORM_TOO_LONG|超过|页/);
  assert.equal(bridge.renders.length, 0);

  // 6) 单个块超过一整页容量 → LONG_FORM_BLOCK_TOO_LARGE
  const code = Array.from({ length: 60 }, (_, index) => `line ${index + 1}`).join('\n');
  const block = await run([
    'submit',
    '--confirm',
    '--title',
    '超长代码块',
    '--content',
    '```js\n' + code + '\n```',
  ]);
  assert.equal(block.code, 1);
  assert.match(block.stderr, /LONG_FORM_BLOCK_TOO_LARGE/);
  assert.equal(bridge.renders.length, 0);
  assert.equal(mock.state.submitted.length, 0);
});

test('renderHtmlToPng 渲染桥超时 → RENDER_FAILED（可注入更小超时下限）', async (t) => {
  const { renderHtmlToPng } = await import(
    pathToFileURL(path.join(skillDir, 'src', 'render.mjs')).href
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
