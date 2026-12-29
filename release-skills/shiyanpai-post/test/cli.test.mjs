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
    tags: {
      2: [
        { id: 20, tagName: '多组学', tagType: 2, sort: 1 },
        { id: 21, tagName: '转录调控', tagType: 2, sort: 2 },
      ],
      3: [
        { id: 30, tagName: '科研转化', tagType: 3, sort: 1 },
        { id: 31, tagName: '试剂与耗材', tagType: 3, sort: 2 },
      ],
    },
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
      if (pathname === '/wechat/tag/list') {
        if (!requireAuth()) return;
        const tagType = Number(url.searchParams.get('tagType'));
        return sendJson({ code: 0, msg: 'OK', data: state.tags[tagType] ?? [] });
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

test('context：未登录返回引导与参数说明；登录后返回账号与两组标签', async (t) => {
  const { run, login } = await setup(t);

  const before = await run(['context']);
  assert.equal(before.code, 0, before.stderr);
  assert.equal(before.json.login.loggedIn, false);
  assert.equal(before.json.login.status, 'logged_out');
  assert.equal(before.json.tags, null);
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
  assert.deepEqual(
    after.json.tags.map((group) => [group.site, group.tagType, group.tags.length]),
    [
      ['首页', 2, 2],
      ['市集', 3, 2],
    ],
  );
  assert.deepEqual(after.json.tags[0].tags[0], { id: 20, name: '多组学' });
  assert.equal(after.stdout.includes(TOKEN), false);
});

test('tags：未登录报错、默认两组、--site 单站点、未知站点被拒', async (t) => {
  const { mock, run, login } = await setup(t);

  const before = await run(['tags']);
  assert.equal(before.code, 1);
  assert.match(before.stderr, /AUTH_MISSING/);
  assert.match(before.stderr, /login/);
  assert.equal(mock.state.requests.length, 0);

  await login();
  const both = await run(['tags']);
  assert.equal(both.code, 0, both.stderr);
  assert.deepEqual(
    both.json.groups.map((group) => [group.site, group.tagType, group.tags.length]),
    [
      ['首页', 2, 2],
      ['市集', 3, 2],
    ],
  );
  assert.equal(both.stdout.includes(TOKEN), false);

  const market = await run(['tags', '--site', '市集']);
  assert.equal(market.code, 0, market.stderr);
  assert.equal(market.json.site, '市集');
  assert.equal(market.json.tagType, 3);
  assert.deepEqual(
    market.json.tags.map((tag) => tag.name),
    ['科研转化', '试剂与耗材'],
  );

  const unknownSite = await run(['tags', '--site', '论坛']);
  assert.equal(unknownSite.code, 1);
  assert.match(unknownSite.stderr, /INVALID_SITE/);

  const unknownFlag = await run(['tags', '--nope', 'x']);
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

test('submit 图文首页：--confirm 后转 Markdown、上传本机封面、按名称/id 选标签', async (t) => {
  const { mock, run, login } = await setup(t);
  const workDir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-files-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const coverPath = path.join(workDir, 'cover.png');
  await writeFile(coverPath, PNG_1X1);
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
    '# 标题\n\n**加粗** 正文\n\n![远程图](https://example.com/remote.png)',
    '--cover',
    coverPath,
    '--tags',
    '多组学,21',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.ok, true);
  assert.equal(result.json.postId, 4321);
  assert.equal(result.json.postType, '图文');
  assert.equal(result.json.site, '首页');
  assert.deepEqual(result.json.tags, ['多组学', '转录调控']);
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
  assert.equal(post.tagIds, '20,21');
  assert.equal('userId' in post, false);
  assert.match(post.content, /<h1>标题<\/h1>/);
  assert.match(post.content, /<strong>加粗<\/strong>/);
  assert.match(post.content, /https:\/\/example\.com\/remote\.png/);
  assert.match(post.coverImg, /\/cdn\/wmshop_temp\//);

  assert.equal(mock.state.ossUploads.length, 1);
  assert.equal(mock.state.ossUploads[0].filename, 'cover.png');
  assert.equal(mock.state.ossUploads[0].contentType, 'image/png');
  // 远程图片不会被 CLI 下载（只出现 mock 服务端自身收到的请求路径）。
  assert.equal(
    mock.state.requests.some((request) => request.pathname.includes('remote.png')),
    false,
  );
});

test('submit 市集：正文来自 stdin、标签与 demands 映射、首页带 demands 被拒', async (t) => {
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
      '--cover',
      'https://example.com/cover.png',
      '--tags',
      '科研转化',
      '--demands',
      '[{"name":"抗体","description":"求购抗体","amount":1200}]',
    ],
    { stdinText: '## 需求说明\n\n- 规格 A\n- 规格 B\n' },
  );
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.json.site, '市集');
  assert.equal(result.json.postId, 4321);
  assert.equal(result.stdout.includes(TOKEN), false);
  assert.equal(mock.state.ossUploads.length, 0);

  const post = mock.state.submitted.at(-1);
  assert.equal(post.publishSite, 2);
  assert.equal(post.tagIds, '30');
  assert.match(post.content, /<h2>需求说明<\/h2>/);
  assert.match(post.content, /<li>规格 A<\/li>/);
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
    '--cover',
    'https://example.com/cover.png',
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

test('submit 未知标签：拒绝并列可用标签，不产生投稿；正文与 HTML 冲突被拒', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();

  const unknown = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--cover',
    'https://example.com/cover.png',
    '--tags',
    '不存在的标签',
  ]);
  assert.equal(unknown.code, 1);
  assert.match(unknown.stderr, /UNKNOWN_TAG/);
  assert.match(unknown.stderr, /多组学/);
  assert.equal(mock.state.submitted.length, 0);

  const conflict = await run([
    'submit',
    '--confirm',
    '--title',
    'x',
    '--content',
    '正文',
    '--content-html',
    '<p>正文</p>',
    '--cover',
    'https://example.com/cover.png',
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
    '--cover',
    'https://example.com/cover.png',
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
  const rejected = await run(['tags']);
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
    '--cover',
    'https://example.com/cover.png',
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
    '--cover',
    'https://example.com/cover.png',
    '--draft-id',
    '0',
  ]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /DRAFT_ID_INVALID/);
  assert.equal(mock.state.submitted.length, before);
});

test('submit --content-html：按白名单清洗脚本、事件属性与 javascript: 链接', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();
  const dirty =
    '<p onclick="alert(1)">段落<script>alert(1)</script></p>' +
    '<a href="javascript:alert(1)">坏链接</a>' +
    '<img src="https://example.com/pic.png" onerror="alert(1)">' +
    '<div style="position:fixed;color:#123456">样式</div>';
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    'HTML 清洗',
    '--content-html',
    dirty,
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(result.code, 0, result.stderr);
  const content = mock.state.submitted.at(-1).content;
  assert.match(content, /<p>段落<\/p>/);
  assert.equal(content.includes('<script'), false);
  assert.equal(content.includes('onclick'), false);
  assert.equal(content.includes('onerror'), false);
  assert.equal(content.includes('javascript:'), false);
  assert.equal(content.includes('position:fixed'), false);
  assert.match(content, /color:\s*#123456/);
  assert.match(content, /<img[^>]+src="https:\/\/example\.com\/pic\.png"/);
});

test('submit 正文本地图片：读取并上传到 OSS 后替换为平台 URL', async (t) => {
  const { mock, run, login } = await setup(t);
  const workDir = await mkdtemp(path.join(tmpdir(), 'shiyanpai-post-img-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));
  const imagePath = path.join(workDir, 'body.png');
  await writeFile(imagePath, PNG_1X1);
  await login();

  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '本地图',
    '--content',
    `# 标题\n\n![本机图](${imagePath})`,
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(result.code, 0, result.stderr);
  const post = mock.state.submitted.at(-1);
  assert.match(post.content, /\/cdn\/wmshop_temp\//);
  assert.equal(post.content.includes(imagePath), false);
  assert.equal(mock.state.ossUploads.length, 1);
  assert.equal(mock.state.ossUploads[0].filename, 'body.png');
  assert.equal(mock.state.ossUploads[0].contentType, 'image/png');
});

test('submit data URI 封面与正文图片：解码后上传，正文与封面不保留 data:', async (t) => {
  const { mock, run, login } = await setup(t);
  await login();
  const dataUri = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    'data 图',
    '--content-html',
    `正文<img src="${dataUri}">`,
    '--cover',
    dataUri,
  ]);
  assert.equal(result.code, 0, result.stderr);
  const post = mock.state.submitted.at(-1);
  assert.equal(post.content.includes('data:'), false);
  assert.match(post.content, /\/cdn\/wmshop_temp\//);
  assert.match(post.coverImg, /\/cdn\/wmshop_temp\//);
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
    '--cover',
    'https://example.com/cover.png',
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

  const tags = await run(['tags']);
  assert.equal(tags.code, 1);
  assert.match(tags.stderr, /AUTH_EXPIRED/);
  assert.match(tags.stderr, /已清除/);
  assert.match(tags.stderr, /login/);
  assert.equal(tags.stderr.includes(expiredToken), false);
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
    videoUrl: '',
    gmtCreated: '2026-12-28 10:00:00',
    publishTime: '',
    readCount: 0,
    likeCount: 0,
    commentCount: 0,
    collectCount: 0,
  });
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

test('submit 成功 message 指向 submissions --post-id；lib 接受 audit_result 直接传', async (t) => {
  const { run, login } = await setup(t);
  await login();
  const result = await run([
    'submit',
    '--confirm',
    '--title',
    '审核查询入口',
    '--content',
    '正文',
    '--cover',
    'https://example.com/cover.png',
  ]);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.json.message, /submissions --post-id 4321/);

  assert.equal(normalizeSubmissionQuery({ audit_result: '2' }).auditResult, 2);
  assert.equal(normalizeSubmissionQuery({ audit_result: 3 }).auditResult, 3);
  assert.equal(normalizeSubmissionQuery({ status: 'all' }).auditResult, undefined);
  assert.throws(
    () => normalizeSubmissionQuery({ audit_result: '4' }),
    (error) => error.code === 'INVALID_ARGS',
  );
  assert.throws(
    () => normalizeSubmissionQuery({ status: 'published', audit_result: 3 }),
    (error) => error.code === 'INVALID_ARGS' && /冲突/.test(error.message),
  );
  assert.equal(
    mapSubmissionRow({ id: 5, statusText: '已发布', auditResult: 2 }).status,
    'published',
  );
});
