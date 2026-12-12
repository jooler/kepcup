import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
const serverPath = path.join(tmpdir(), 'kepcup-poster-generator-build', 'server.mjs');

// 每次都按当前源码重建（无外部依赖，很快），避免命中上一次的旧 bundle。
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

const EMAIL = 'user@example.com';
const PASSWORD = 'secret-pass';
const TOKEN = 'mock.session.jwt';
const OTHER_TOKEN = 'mock.other.session.jwt';
const ACCOUNT_SCOPE = createHash('sha256').update(EMAIL).digest('hex').slice(0, 16);
const ACCOUNT_SCOPE_OTHER = createHash('sha256')
  .update('other@example.com')
  .digest('hex')
  .slice(0, 16);

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2nXQAAAAASUVORK5CYII=',
  'base64',
);

const DONE_HTML =
  '<!doctype html><html><body><div data-stage data-width="1080" data-height="1440"></div></body></html>';

async function startMock() {
  const state = {
    baseUrl: '',
    email: EMAIL,
    password: PASSWORD,
    token: TOKEN,
    /** 多账号：用于验证本地 job / 图片按邮箱隔离。 */
    accounts: new Map([
      [EMAIL, PASSWORD],
      ['other@example.com', 'other-pass'],
    ]),
    loginRequests: [],
    meRequests: 0,
    aiRequests: [],
    aiError: null,
    aiStageError: '',
    exportRequests: [],
    exportStatus: 'succeeded',
    exportError: 'render_failed',
    /** 覆盖导出成功时返回的图片地址（安全测试用）。 */
    exportUrl: null,
    referenceRequests: [],
    /** 参考图上传延迟，用于验证并发名额在 await 前已预占。 */
    referenceDelayMs: 0,
    /** 挂起 AI SSE：用于模拟「生成进行中再登录」的跨进程场景。 */
    aiHold: false,
    pendingGeneration: null,
    imageDropped: false,
    /** 导出图片首次下载失败次数（验证后台下载重试）。 */
    assetFailures: 0,
    nextTemplate: 1,
    nextExport: 1,
  };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const sendJson = (payload, status = 200, headers = {}) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify(payload));
      };
      const cookie = request.headers.cookie ?? '';
      const sessionToken = cookie
        .split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith('pg_session='))
        ?.slice('pg_session='.length);
      const authorized = sessionToken === TOKEN || sessionToken === OTHER_TOKEN;

      if (pathname === '/api/auth/login') {
        const parsed = JSON.parse(body.toString('utf8') || '{}');
        state.loginRequests.push(parsed);
        const expected = state.accounts.get(parsed.email);
        if (expected === undefined || parsed.password !== expected) {
          return sendJson({ error: 'invalid_credentials' }, 401);
        }
        const isPrimary = parsed.email === EMAIL;
        const token = isPrimary ? TOKEN : OTHER_TOKEN;
        return sendJson(
          {
            user: {
              id: isPrimary ? 'usr_test' : 'usr_other',
              email: parsed.email,
              nickname: isPrimary ? '海报用户' : '另一个海报用户',
              enabled: true,
            },
          },
          200,
          {
            'set-cookie': `pg_session=${token}; HttpOnly; Path=/; Max-Age=604800; SameSite=Lax`,
          },
        );
      }
      if (pathname === '/api/auth/me') {
        state.meRequests += 1;
        if (!authorized) return sendJson({ error: 'unauthorized' }, 401);
        const isPrimary = sessionToken === TOKEN;
        return sendJson({
          user: {
            id: isPrimary ? 'usr_test' : 'usr_other',
            email: isPrimary ? state.email : 'other@example.com',
            nickname: isPrimary ? '海报用户' : '另一个海报用户',
            enabled: true,
          },
        });
      }
      if (pathname === '/api/ai/reference-images') {
        if (!authorized) return sendJson({ error: 'unauthorized' }, 401);
        state.referenceRequests.push({
          contentType: request.headers['content-type'] ?? '',
          bytes: body.length,
        });
        const respond = () =>
          sendJson(
            {
              id: 'ref_test_1',
              url: '/assets/file/references/ref_test_1.png',
              mime: 'image/png',
              width: 1,
              height: 1,
              bytes: PNG_1X1.length,
            },
            201,
          );
        if (state.referenceDelayMs > 0) {
          setTimeout(respond, state.referenceDelayMs);
          return;
        }
        return respond();
      }
      if (pathname === '/api/ai/generate-template') {
        if (!authorized) return sendJson({ error: 'unauthorized' }, 401);
        if (state.aiError !== null) {
          return sendJson({ error: state.aiError.code }, state.aiError.status);
        }
        const parsed = JSON.parse(body.toString('utf8') || '{}');
        state.aiRequests.push(parsed);
        const templateId = `tpl_test_${state.nextTemplate}`;
        state.nextTemplate += 1;
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const send = (event) => response.write(`data: ${JSON.stringify(event)}\n\n`);
        send({ stage: 'queued' });
        send({ stage: 'generating' });
        if (state.aiStageError !== '') {
          send({ stage: 'failed', error: state.aiStageError });
          response.end();
          return;
        }
        if (state.aiHold) {
          state.pendingGeneration = { send, response, templateId };
          return;
        }
        send({ stage: 'validating' });
        send({
          stage: 'done',
          templateId,
          html: DONE_HTML,
          ...(state.imageDropped ? { imageDropped: true } : {}),
        });
        response.end();
        return;
      }
      if (pathname === '/api/export' && request.method === 'POST') {
        if (!authorized) return sendJson({ error: 'unauthorized' }, 401);
        const parsed = JSON.parse(body.toString('utf8') || '{}');
        state.exportRequests.push(parsed);
        const taskId = `exp_test_${state.nextExport}`;
        state.nextExport += 1;
        return sendJson({ taskId }, 202);
      }
      const exportTask = /^\/api\/export\/tasks\/([^/]+)$/.exec(pathname);
      if (exportTask !== null) {
        if (!authorized) return sendJson({ error: 'unauthorized' }, 401);
        if (state.exportStatus === 'succeeded') {
          return sendJson({
            status: 'succeeded',
            url: state.exportUrl ?? `/assets/file/exports/${encodeURIComponent(exportTask[1])}.png`,
          });
        }
        if (state.exportStatus === 'failed') {
          return sendJson({ status: 'failed', error: state.exportError });
        }
        return sendJson({ status: state.exportStatus });
      }
      if (pathname.startsWith('/assets/file/exports/')) {
        if (state.assetFailures > 0) {
          state.assetFailures -= 1;
          return sendJson({ error: 'temporary' }, 500);
        }
        response.writeHead(200, {
          'content-type': 'image/png',
          'content-length': String(PNG_1X1.length),
        });
        response.end(PNG_1X1);
        return;
      }
      sendJson({ error: 'not_found' }, 404);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('mock server has no port');
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    state,
    /** 放行被 aiHold 挂起的 SSE（模拟生成完成）。 */
    releaseGeneration: () => {
      const pending = state.pendingGeneration;
      if (pending === null) return false;
      pending.send({ stage: 'validating' });
      pending.send({
        stage: 'done',
        templateId: pending.templateId,
        html: DONE_HTML,
        ...(state.imageDropped ? { imageDropped: true } : {}),
      });
      pending.response.end();
      state.pendingGeneration = null;
      return true;
    },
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
    POSTER_GENERATOR_NOTE: '集成测试条目',
    POSTER_GENERATOR_EMAIL: EMAIL,
    POSTER_GENERATOR_PASSWORD: PASSWORD,
    POSTER_GENERATOR_BASE: mock.state.baseUrl,
    // 默认模拟「支持密码登录管理界面」的新宿主；旧宿主用例显式清空。
    KEPCUP_INSTANCE_LOGIN_UI: '1',
    KEPCUP_INSTANCE_PASSWORD_LOGIN_UI: '1',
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
  const client = new Client({ name: 'poster-generator-test', version: '0.0.1' });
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

/** @param {{ content?: Array<{ type: string, data?: string, mimeType?: string }> }} result */
function firstImage(result) {
  return Array.isArray(result.content)
    ? result.content.find((entry) => entry.type === 'image')
    : undefined;
}

/** @param {{ state: { baseUrl: string } }} mock */
async function tempStateDir(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'poster-generator-state-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sessionFile(dir, email) {
  const hash = createHash('sha256').update(email).digest('hex').slice(0, 24);
  return path.join(dir, `session-${hash}.json`);
}

test('海报生成 MCP server 端到端（poster_generator 邮箱密码登录 + 生成 + 本地保存）', async (t) => {
  const mock = await startMock();
  t.after(() => mock.close());
  const stateDir = await tempStateDir(t);

  /** 管理界面密码登录动作的临时进程（宿主注入 KEPCUP_INSTANCE_LOGIN=1）。 */
  const loginClient = await connect(mock, {
    POSTER_GENERATOR_STATE_DIR: stateDir,
    KEPCUP_INSTANCE_LOGIN: '1',
  });
  t.after(() => loginClient.close());

  let client = await connect(mock, { POSTER_GENERATOR_STATE_DIR: stateDir });
  t.after(() => client.close());

  await t.test('tools/list：普通进程只有内容工具，登录工具只在登录临时进程里', async () => {
    const content = await client.listTools();
    assert.deepEqual(content.tools.map((tool) => tool.name).sort(), [
      'cancel_poster',
      'generate_poster',
      'get_poster_context',
      'get_poster_status',
      'get_saved_poster',
      'list_saved_posters',
    ]);
    const loginTools = await loginClient.listTools();
    assert.deepEqual(loginTools.tools.map((tool) => tool.name).sort(), ['login_with_password']);
    const guessed = await client.callTool({ name: 'login_with_password', arguments: {} });
    assert.equal(guessed.isError, true);

    // 旧宿主（只有 LOGIN_UI、没有密码登录标记）：登录工具仍对 Bot 暴露。
    const legacy = await connect(mock, {
      POSTER_GENERATOR_STATE_DIR: stateDir,
      KEPCUP_INSTANCE_LOGIN_UI: '',
      KEPCUP_INSTANCE_PASSWORD_LOGIN_UI: '',
    });
    t.after(() => legacy.close());
    const legacyTools = await legacy.listTools();
    assert.deepEqual(legacyTools.tools.map((tool) => tool.name).sort(), [
      'cancel_poster',
      'generate_poster',
      'get_poster_context',
      'get_poster_status',
      'get_saved_poster',
      'list_saved_posters',
      'login_with_password',
    ]);
  });

  await t.test('未登录：上下文说明登录流程，生成明确失败', async () => {
    const context = await client.callTool({ name: 'get_poster_context', arguments: {} });
    assert.equal(context.isError, false);
    const data = JSON.parse(firstText(context));
    assert.equal(data.entry.note, '集成测试条目');
    assert.equal(data.entry.email, 'us***@example.com');
    assert.equal(data.login.loggedIn, false);
    assert.equal(data.login.status, 'logged_out');
    assert.deepEqual(
      data.parameters.map((field) => field.key),
      ['title', 'content', 'requirement', 'style', 'size_preset', 'purpose', 'reference_image'],
    );
    assert.equal(data.service.limits.aiPerDay, 20);
    assert.equal(data.service.limits.exportPerDay, 20);
    assert.deepEqual(
      data.service.sizePresets.map((item) => item.key),
      ['xhs-vertical', 'xhs-note', 'square-1080', 'video-cover', 'classic-4-3', 'wechat-cover'],
    );
    assert.equal(JSON.stringify(data).includes(TOKEN), false);

    const generate = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '标题', requirement: '清新校园风' },
    });
    assert.equal(generate.isError, true);
    assert.match(firstText(generate), /海报生成 → 管理/);
    assert.equal(mock.state.aiRequests.length, 0);
  });

  await t.test('登录：错误密码被拒绝 → 正确密码写入本地会话', async () => {
    const wrongClient = await connect(mock, {
      POSTER_GENERATOR_STATE_DIR: stateDir,
      POSTER_GENERATOR_PASSWORD: 'wrong-pass',
      KEPCUP_INSTANCE_LOGIN: '1',
    });
    t.after(() => wrongClient.close());
    const wrong = await wrongClient.callTool({
      name: 'login_with_password',
      arguments: {},
    });
    assert.equal(wrong.isError, true);
    assert.match(firstText(wrong), /邮箱或密码/);
    assert.equal(JSON.stringify(wrong).includes(PASSWORD), false);

    const before = mock.state.loginRequests.length;
    const ok = await loginClient.callTool({ name: 'login_with_password', arguments: {} });
    assert.equal(ok.isError, false, firstText(ok));
    assert.equal(mock.state.loginRequests.length, before + 1);
    const loggedIn = JSON.parse(firstText(ok));
    assert.equal(loggedIn.ok, true);
    assert.equal(loggedIn.account.id, 'usr_test');
    assert.equal(loggedIn.account.nickname, '海报用户');
    assert.equal(loggedIn.account.email, 'us***@example.com');
    assert.equal(firstText(ok).includes(TOKEN), false);

    const file = sessionFile(stateDir, EMAIL);
    const saved = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(saved.token, TOKEN);
    assert.equal(JSON.stringify(saved).includes(EMAIL), false);
    assert.equal(JSON.stringify(saved).includes(PASSWORD), false);
    if (process.platform !== 'win32') {
      assert.equal((await stat(file)).mode & 0o777, 0o600);
      assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
    }

    // 宿主保存条目后会重新拉起实例进程；这里模拟“登录后重启”。
    await client.close();
    client = await connect(mock, { POSTER_GENERATOR_STATE_DIR: stateDir });
  });

  await t.test('凭据跨进程复用：新进程只凭本地 session 就是已登录', async () => {
    const context = await client.callTool({ name: 'get_poster_context', arguments: {} });
    const data = JSON.parse(firstText(context));
    assert.equal(data.login.status, 'ok');
    assert.equal(data.login.loggedIn, true);
    assert.equal(data.login.account.id, 'usr_test');
    assert.equal(data.login.account.nickname, '海报用户');
    assert.equal(firstText(context).includes(TOKEN), false);
  });

  await t.test('生成：完整参数提交，SSE 完成后导出、下载保存并返回图片', async () => {
    const result = await client.callTool({
      name: 'generate_poster',
      arguments: {
        title: '开学季读书计划',
        content: '新学期读三本书，记录每周进度与心得。',
        requirement: '清新校园风，突出标题，加入书本和阳光装饰',
        style: '清新自然',
        size_preset: 'video-cover',
        purpose: '视频封面',
        wait_seconds: 5,
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const data = JSON.parse(firstText(result));
    assert.equal(data.status, 'succeeded');
    assert.match(data.jobId, /^pjob_/);
    assert.equal(data.saved.sizePreset, 'video-cover');
    assert.equal(data.saved.width, 1920);
    assert.equal(data.saved.height, 1080);
    assert.match(data.saved.path, /posters[\\/]pjob_.*\.png$/);
    assert.deepEqual(mock.state.aiRequests[0], {
      theme: '开学季读书计划',
      copy: '新学期读三本书，记录每周进度与心得。',
      style: '清新自然',
      sizePreset: 'video-cover',
      purpose: '视频封面',
      instruction: '清新校园风，突出标题，加入书本和阳光装饰',
    });
    assert.equal(mock.state.exportRequests[0].scale, 1);
    assert.equal(mock.state.exportRequests[0].format, 'png');
    assert.equal(mock.state.exportRequests[0].html, DONE_HTML);

    const savedBytes = await readFile(data.saved.path);
    assert.deepEqual(savedBytes, PNG_1X1);
    const sidecar = JSON.parse(await readFile(`${data.saved.path}.json`, 'utf8'));
    assert.equal(sidecar.jobId, data.jobId);
    assert.equal(sidecar.title, '开学季读书计划');
    assert.equal(sidecar.sizePreset, 'video-cover');
    assert.equal(sidecar.style, '清新自然');
    assert.equal(sidecar.templateId, 'tpl_test_1');
    assert.equal(JSON.stringify(sidecar).includes(TOKEN), false);
    assert.equal(JSON.stringify(sidecar).includes(PASSWORD), false);
    if (process.platform !== 'win32') {
      assert.equal((await stat(data.saved.path)).mode & 0o777, 0o600);
      assert.equal((await stat(`${data.saved.path}.json`)).mode & 0o777, 0o600);
      assert.equal((await stat(path.dirname(data.saved.path))).mode & 0o777, 0o700);
      const jobFile = path.join(stateDir, 'accounts', ACCOUNT_SCOPE, 'jobs', `${data.jobId}.json`);
      assert.equal((await stat(jobFile)).mode & 0o777, 0o600);
      assert.equal((await stat(path.dirname(jobFile))).mode & 0o777, 0o700);
    }

    const image = firstImage(result);
    assert.equal(image?.mimeType, 'image/png');
    assert.equal(image?.data, PNG_1X1.toString('base64'));
  });

  await t.test('get_poster_status：已保存的 job 直接返回本地结果，不再请求服务端', async () => {
    const meBefore = mock.state.meRequests;
    const aiBefore = mock.state.aiRequests.length;
    const result = await client.callTool({
      name: 'get_poster_status',
      arguments: {
        job_id: JSON.parse(
          firstText(
            await client.callTool({
              name: 'list_saved_posters',
              arguments: {},
            }),
          ),
        ).posters[0].jobId,
      },
    });
    assert.equal(result.isError, false, firstText(result));
    const data = JSON.parse(firstText(result));
    assert.equal(data.status, 'succeeded');
    assert.equal(mock.state.meRequests, meBefore);
    assert.equal(mock.state.aiRequests.length, aiBefore);
    assert.equal(firstImage(result)?.data, PNG_1X1.toString('base64'));
  });

  await t.test('list_saved_posters / get_saved_poster：备后用', async () => {
    const list = await client.callTool({ name: 'list_saved_posters', arguments: {} });
    assert.equal(list.isError, false);
    const data = JSON.parse(firstText(list));
    assert.equal(data.count, 1);
    assert.match(data.posters[0].jobId, /^pjob_/);
    assert.equal(data.posters[0].sizePreset, 'video-cover');
    assert.equal(data.posters[0].width, 1920);

    const found = await client.callTool({
      name: 'get_saved_poster',
      arguments: { job_id: data.posters[0].jobId },
    });
    assert.equal(found.isError, false, firstText(found));
    assert.equal(firstImage(found)?.data, PNG_1X1.toString('base64'));

    const byName = await client.callTool({
      name: 'get_saved_poster',
      arguments: { file_name: data.posters[0].fileName },
    });
    assert.equal(byName.isError, false, firstText(byName));
    assert.equal(firstImage(byName)?.data, PNG_1X1.toString('base64'));
  });

  await t.test('参考图：本机图片先上传，再把 referenceId 传给 AI', async () => {
    const referencePath = path.join(stateDir, 'reference.png');
    await writeFile(referencePath, PNG_1X1);
    const result = await client.callTool({
      name: 'generate_poster',
      arguments: {
        title: '带参考图的海报',
        requirement: '参考图的配色与构图',
        reference_image: referencePath,
        size_preset: 'square-1080',
        wait_seconds: 5,
      },
    });
    assert.equal(result.isError, false, firstText(result));
    assert.equal(mock.state.referenceRequests.length, 1);
    assert.match(mock.state.referenceRequests[0].contentType, /multipart\/form-data/);
    assert.ok(mock.state.referenceRequests[0].bytes > PNG_1X1.length);
    const aiRequest = mock.state.aiRequests.at(-1);
    assert.equal(aiRequest.referenceId, 'ref_test_1');
    const data = JSON.parse(firstText(result));
    assert.equal(data.saved.width, 1080);
    assert.equal(data.saved.height, 1080);
    const sidecar = JSON.parse(await readFile(`${data.saved.path}.json`, 'utf8'));
    assert.equal(sidecar.hasReference, true);
  });

  await t.test('并发名额：参考图上传期间第 4 个请求被拒绝', async () => {
    const referencePath = path.join(stateDir, 'reference-concurrent.png');
    await writeFile(referencePath, PNG_1X1);
    mock.state.referenceDelayMs = 400;
    mock.state.exportStatus = 'running';
    const requests = Array.from({ length: 4 }, (_, index) =>
      client.callTool({
        name: 'generate_poster',
        arguments: {
          title: `并发 ${index}`,
          requirement: '要求',
          reference_image: referencePath,
          wait_seconds: 0,
        },
      }),
    );
    const results = await Promise.all(requests);
    mock.state.referenceDelayMs = 0;
    const busy = results.filter((result) => result.isError && /上限 3/.test(firstText(result)));
    assert.equal(busy.length, 1);

    const jobIds = results
      .filter((result) => !result.isError)
      .map((result) => JSON.parse(firstText(result)).jobId);
    assert.equal(jobIds.length, 3);
    for (const jobId of jobIds) {
      await client.callTool({ name: 'cancel_poster', arguments: { job_id: jobId } });
    }
    mock.state.exportStatus = 'succeeded';
  });

  await t.test('参考图被模型丢弃：结果标记 referenceDropped 并给出警告', async () => {
    const referencePath = path.join(stateDir, 'reference-dropped.png');
    await writeFile(referencePath, PNG_1X1);
    mock.state.imageDropped = true;
    const result = await client.callTool({
      name: 'generate_poster',
      arguments: {
        title: '参考图丢弃',
        requirement: '要求',
        reference_image: referencePath,
        wait_seconds: 5,
      },
    });
    mock.state.imageDropped = false;
    assert.equal(result.isError, false, firstText(result));
    const data = JSON.parse(firstText(result));
    assert.equal(data.status, 'succeeded');
    assert.equal(data.poster.referenceDropped, true);
    assert.match((data.warnings ?? []).join('\n'), /参考图没有被模型接受/);
    const sidecar = JSON.parse(await readFile(`${data.saved.path}.json`, 'utf8'));
    assert.equal(sidecar.referenceDropped, true);
  });

  await t.test('get_saved_poster：同时传 job_id 与 file_name 时以 job_id 为准', async () => {
    const list = await client.callTool({
      name: 'list_saved_posters',
      arguments: { limit: 10 },
    });
    const posters = JSON.parse(firstText(list)).posters;
    assert.ok(posters.length >= 2);
    const [newest, other] = posters;
    const found = await client.callTool({
      name: 'get_saved_poster',
      arguments: { job_id: newest.jobId, file_name: other.fileName },
    });
    assert.equal(found.isError, false, firstText(found));
    assert.equal(JSON.parse(firstText(found)).saved.jobId, newest.jobId);
  });

  await t.test('异步：导出未完成时返回 pending，随后用 status 领取', async () => {
    mock.state.exportStatus = 'running';
    const submitted = await client.callTool({
      name: 'generate_poster',
      arguments: {
        title: '异步海报',
        requirement: '极简单色，突出标题',
        wait_seconds: 0,
      },
    });
    assert.equal(submitted.isError, false, firstText(submitted));
    const pending = JSON.parse(firstText(submitted));
    assert.equal(pending.status, 'pending');
    assert.match(pending.jobId, /^pjob_/);

    const still = await client.callTool({
      name: 'get_poster_status',
      arguments: { job_id: pending.jobId, wait_seconds: 1 },
    });
    assert.equal(still.isError, false, firstText(still));
    assert.equal(JSON.parse(firstText(still)).status, 'pending');

    mock.state.exportStatus = 'succeeded';
    const done = await client.callTool({
      name: 'get_poster_status',
      arguments: { job_id: pending.jobId, wait_seconds: 5 },
    });
    assert.equal(done.isError, false, firstText(done));
    assert.equal(JSON.parse(firstText(done)).status, 'succeeded');
    assert.equal(firstImage(done)?.data, PNG_1X1.toString('base64'));
  });

  await t.test('登录临时进程不会误杀正在生成的 job（跨进程恢复隔离）', async () => {
    mock.state.aiHold = true;
    const submitted = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '跨进程恢复', requirement: '要求', wait_seconds: 0 },
    });
    assert.equal(submitted.isError, false, firstText(submitted));
    const pending = JSON.parse(firstText(submitted));
    assert.equal(pending.status, 'pending');

    // 登录临时进程与正常实例共享 stateDir：它启动时不能把 generating job 判失败。
    const tempLogin = await connect(mock, {
      POSTER_GENERATOR_STATE_DIR: stateDir,
      KEPCUP_INSTANCE_LOGIN: '1',
    });
    t.after(() => tempLogin.close());
    await tempLogin.listTools();
    await new Promise((resolve) => setTimeout(resolve, 150));

    mock.state.aiHold = false;
    assert.equal(mock.releaseGeneration(), true);
    const done = await client.callTool({
      name: 'get_poster_status',
      arguments: { job_id: pending.jobId, wait_seconds: 5 },
    });
    assert.equal(done.isError, false, firstText(done));
    assert.equal(JSON.parse(firstText(done)).status, 'succeeded');
  });

  await t.test('参数校验：主题与补充要求缺失时在本地拒绝', async () => {
    const noTitle = await client.callTool({
      name: 'generate_poster',
      arguments: { requirement: '清新校园风' },
    });
    assert.equal(noTitle.isError, true);
    assert.match(firstText(noTitle), /缺少海报主题/);

    const noRequirement = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '标题' },
    });
    assert.equal(noRequirement.isError, true);
    assert.match(firstText(noRequirement), /缺少补充要求/);
  });

  await t.test('服务端错误：AI 配额 / 导出失败映射为可操作提示', async () => {
    mock.state.aiError = { status: 429, code: 'quota_exceeded' };
    const quota = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '标题', requirement: '要求' },
    });
    const quotaText = firstText(quota);
    mock.state.aiError = null;
    assert.equal(quota.isError, true);
    assert.match(quotaText, /20 次/);

    mock.state.exportStatus = 'failed';
    const failed = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '标题', requirement: '要求' },
    });
    mock.state.exportStatus = 'succeeded';
    assert.equal(failed.isError, true);
    assert.match(firstText(failed), /渲染失败/);
  });

  await t.test('导出图片首次 5xx：后台重试后仍保存成功', async () => {
    mock.state.assetFailures = 1;
    const result = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '下载重试', requirement: '要求', wait_seconds: 5 },
    });
    mock.state.assetFailures = 0;
    assert.equal(result.isError, false, firstText(result));
    assert.equal(JSON.parse(firstText(result)).status, 'succeeded');
  });

  await t.test('下载持续失败：job 保持 exporting，status 可继续领取', async () => {
    // 3 次下载重试都失败 → 不能把已渲染的导出判死；保留 exporting 等 status 续跑。
    mock.state.assetFailures = 10;
    const submitted = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '下载恢复', requirement: '要求', wait_seconds: 5 },
    });
    assert.equal(submitted.isError, false, firstText(submitted));
    const pending = JSON.parse(firstText(submitted));
    assert.equal(pending.status, 'pending');
    assert.equal(mock.state.assetFailures, 7);

    mock.state.assetFailures = 0;
    const done = await client.callTool({
      name: 'get_poster_status',
      arguments: { job_id: pending.jobId, wait_seconds: 5 },
    });
    assert.equal(done.isError, false, firstText(done));
    assert.equal(JSON.parse(firstText(done)).status, 'succeeded');
  });

  await t.test('安全：拒绝跨域导出地址、相对参考图路径与目录穿越读取', async () => {
    mock.state.exportUrl = 'https://evil.example/cover.png';
    const crossOrigin = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '跨域', requirement: '要求' },
    });
    mock.state.exportUrl = null;
    assert.equal(crossOrigin.isError, true);
    assert.match(firstText(crossOrigin), /不在海报服务自身来源内/);

    const aiBefore = mock.state.aiRequests.length;
    const relativeReference = await client.callTool({
      name: 'generate_poster',
      arguments: {
        title: '参考图',
        requirement: '要求',
        reference_image: 'relative.png',
      },
    });
    assert.equal(relativeReference.isError, true);
    assert.match(firstText(relativeReference), /绝对路径/);
    assert.equal(mock.state.aiRequests.length, aiBefore);

    // 在 posters 目录外放一个「合法」sidecar + 海报目录内放一张图：如果实现按 ../ 读了
    // 外层 sidecar，就会返回这张图；正确实现只按 basename 在 posters 目录内找，找不到。
    const postersDir = path.join(stateDir, 'accounts', ACCOUNT_SCOPE, 'posters');
    await mkdir(postersDir, { recursive: true });
    await writeFile(path.join(postersDir, 'session-secret.png'), PNG_1X1);
    await writeFile(
      path.join(stateDir, 'session-secret.json.json'),
      JSON.stringify({
        version: 1,
        jobId: 'pjob_outside',
        fileName: 'session-secret.png',
        savedAt: Date.now(),
        mime: 'image/png',
      }),
    );
    const traversal = await client.callTool({
      name: 'get_saved_poster',
      arguments: { file_name: '../session-secret.json' },
    });
    assert.equal(traversal.isError, true);

    const missing = await client.callTool({
      name: 'get_poster_status',
      arguments: { job_id: 'pjob_missing' },
    });
    assert.equal(missing.isError, true);
    assert.match(firstText(missing), /没有找到生成任务/);
  });

  await t.test('cancel_poster：取消在途 job，不保存结果', async () => {
    mock.state.exportStatus = 'running';
    const submitted = await client.callTool({
      name: 'generate_poster',
      arguments: { title: '待取消', requirement: '清新校园风', wait_seconds: 0 },
    });
    const pending = JSON.parse(firstText(submitted));
    // 等后台进入导出轮询（AI SSE 很快）。
    await client.callTool({
      name: 'get_poster_status',
      arguments: { job_id: pending.jobId, wait_seconds: 1 },
    });
    const cancel = await client.callTool({
      name: 'cancel_poster',
      arguments: { job_id: pending.jobId },
    });
    assert.equal(cancel.isError, false, firstText(cancel));
    assert.equal(JSON.parse(firstText(cancel)).cancelled, true);
    const saved = await client.callTool({
      name: 'get_saved_poster',
      arguments: { job_id: pending.jobId },
    });
    assert.equal(saved.isError, true);
    // 服务端导出即使随后完成，已取消的本地 runner 也不能再下载保存。
    mock.state.exportStatus = 'succeeded';
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const savedAfter = await client.callTool({
      name: 'get_saved_poster',
      arguments: { job_id: pending.jobId },
    });
    assert.equal(savedAfter.isError, true);
  });

  await t.test('账号隔离：同一插件目录下另一个邮箱看不到这些 job / 海报', async () => {
    // 先走登录临时进程拿到另一个账号的 session，再起普通实例进程。
    const otherLogin = await connect(mock, {
      POSTER_GENERATOR_STATE_DIR: stateDir,
      POSTER_GENERATOR_EMAIL: 'other@example.com',
      POSTER_GENERATOR_PASSWORD: 'other-pass',
      KEPCUP_INSTANCE_LOGIN: '1',
    });
    t.after(() => otherLogin.close());
    const login = await otherLogin.callTool({ name: 'login_with_password', arguments: {} });
    assert.equal(login.isError, false, firstText(login));
    assert.equal(JSON.parse(firstText(login)).account.id, 'usr_other');

    const other = await connect(mock, {
      POSTER_GENERATOR_STATE_DIR: stateDir,
      POSTER_GENERATOR_EMAIL: 'other@example.com',
      POSTER_GENERATOR_PASSWORD: 'other-pass',
    });
    t.after(() => other.close());

    const list = await other.callTool({ name: 'list_saved_posters', arguments: {} });
    assert.equal(JSON.parse(firstText(list)).count, 0);
    const context = await other.callTool({ name: 'get_poster_context', arguments: {} });
    const contextData = JSON.parse(firstText(context));
    assert.equal(contextData.login.account.id, 'usr_other');
    assert.match(contextData.saving.directory, new RegExp(ACCOUNT_SCOPE_OTHER));
    assert.equal(contextData.saving.directory.includes(ACCOUNT_SCOPE), false);

    const saved = await client.callTool({ name: 'list_saved_posters', arguments: {} });
    const jobId = JSON.parse(firstText(saved)).posters[0].jobId;
    const otherGet = await other.callTool({
      name: 'get_saved_poster',
      arguments: { job_id: jobId },
    });
    assert.equal(otherGet.isError, true);
    const otherStatus = await other.callTool({
      name: 'get_poster_status',
      arguments: { job_id: jobId },
    });
    assert.equal(otherStatus.isError, true);
    assert.match(firstText(otherStatus), /没有找到生成任务/);
    const otherCancel = await other.callTool({
      name: 'cancel_poster',
      arguments: { job_id: jobId },
    });
    assert.equal(otherCancel.isError, true);
    assert.match(firstText(otherCancel), /没有找到生成任务/);
  });

  await t.test('旧宿主：普通进程可调用 login_with_password 在对话里登录', async () => {
    const legacyDir = await tempStateDir(t);
    const legacy = await connect(mock, {
      POSTER_GENERATOR_STATE_DIR: legacyDir,
      KEPCUP_INSTANCE_LOGIN_UI: '',
      KEPCUP_INSTANCE_PASSWORD_LOGIN_UI: '',
    });
    t.after(() => legacy.close());
    const before = await legacy.callTool({ name: 'get_poster_context', arguments: {} });
    const beforeData = JSON.parse(firstText(before));
    assert.equal(beforeData.login.status, 'logged_out');
    assert.equal(beforeData.login.canLoginViaTool, true);
    assert.match(beforeData.login.message, /login_with_password/);

    const result = await legacy.callTool({ name: 'login_with_password', arguments: {} });
    assert.equal(result.isError, false, firstText(result));
    assert.equal(JSON.parse(firstText(result)).ok, true);
    const context = await legacy.callTool({ name: 'get_poster_context', arguments: {} });
    const contextData = JSON.parse(firstText(context));
    assert.equal(contextData.login.status, 'ok');
    assert.equal(contextData.login.canLoginViaTool, true);
  });

  await t.test('本地 JWT 过期：上下文标记 expired，生成直接拒绝', async () => {
    const expiredDir = await tempStateDir(t);
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: 'usr_test', exp: Math.floor(Date.now() / 1000) - 60 }),
    ).toString('base64url');
    const expiredToken = `${header}.${payload}.sig`;
    await writeFile(
      sessionFile(expiredDir, EMAIL),
      JSON.stringify({ version: 1, token: expiredToken, savedAt: Date.now(), account: null }),
    );
    const expiredClient = await connect(mock, { POSTER_GENERATOR_STATE_DIR: expiredDir });
    t.after(() => expiredClient.close());
    const context = await expiredClient.callTool({ name: 'get_poster_context', arguments: {} });
    const contextData = JSON.parse(firstText(context));
    assert.equal(contextData.login.status, 'expired');
    assert.equal(contextData.login.loggedIn, false);
    const generate = await expiredClient.callTool({
      name: 'generate_poster',
      arguments: { title: '标题', requirement: '要求' },
    });
    assert.equal(generate.isError, true);
    assert.match(firstText(generate), /登录已过期/);
  });
});
