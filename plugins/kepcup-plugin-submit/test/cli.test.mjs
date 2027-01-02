import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { parseCliArgs, runCli } from '../src/cli.mjs';
import { CredentialStore, phoneHash, withFileLock } from '../src/session.mjs';
import { createMockFetch, emptyResponse, jsonResponse, makeTempDir, PHONE } from './helpers.mjs';

const BASE = 'https://connect.example.test';
const CODE = '246810';
const TOKEN_PAIR = {
  accessToken: 'access-token-secret-value',
  refreshToken: 'refresh-token-secret-value',
  tokenType: 'Bearer',
  expiresIn: 900,
  refreshExpiresIn: 2_592_000,
  sessionId: 'session-1',
  deviceId: 'device-1',
  isNewUser: false,
  user: { id: 'user-1', displayName: '测试用户' },
};

function cliIo(askAnswers, extra = {}) {
  const stdout = [];
  const stderr = [];
  let index = 0;
  return {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ask: async (question) => {
      const answer = askAnswers[index];
      index += 1;
      if (answer === undefined) throw new Error('no more answers for ' + question);
      return answer;
    },
    ...extra,
    out: () => stdout.join(''),
    err: () => stderr.join(''),
  };
}

function cliEnv(tmp) {
  return {
    KEPCUP_PLUGIN_SUBMIT_STATE_DIR: tmp.dir,
    KEPCUP_PLUGIN_SUBMIT_API_BASE: BASE,
  };
}

test('parseCliArgs handles commands, flags and errors', () => {
  assert.deepEqual(parseCliArgs([]), { command: 'help', flags: {} });
  assert.equal(parseCliArgs(['login']).command, 'login');
  assert.equal(parseCliArgs(['login', '--phone', PHONE]).flags.phone, PHONE);
  assert.equal(parseCliArgs(['status', `--phone=${PHONE}`]).flags.phone, PHONE);
  assert.equal(parseCliArgs(['--help']).command, 'help');
  assert.equal(parseCliArgs(['-v']).command, 'version');
  assert.equal(parseCliArgs(['bogus']).command, 'error');
  assert.equal(parseCliArgs(['login', 'extra']).command, 'error');
  assert.equal(parseCliArgs(['login', '--phone']).command, 'error');
  assert.equal(parseCliArgs(['login', '--unknown']).command, 'error');
});

test('help and version print usage without touching the network', async () => {
  const tmp = makeTempDir();
  try {
    const io = cliIo([], { env: cliEnv(tmp) });
    assert.equal(await runCli(['--help'], io), 0);
    assert.match(io.out(), /KepCup 插件投稿/);
    assert.match(io.out(), /login/);
    const io2 = cliIo([], { env: cliEnv(tmp) });
    assert.equal(await runCli(['--version'], io2), 0);
    assert.equal(io2.out().trim(), '0.1.0');
    const io3 = cliIo([], { env: cliEnv(tmp) });
    assert.equal(await runCli(['bogus'], io3), 2);
    assert.match(io3.err(), /未知命令/);
  } finally {
    tmp.cleanup();
  }
});

test('interactive login sends code, verifies, saves credentials without leaking secrets', async () => {
  const tmp = makeTempDir();
  try {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url === `${BASE}/api/v1/auth/sms/send`) {
        assert.deepEqual(call.json, { phone: PHONE, clientType: 'cli', purpose: 'login' });
        return jsonResponse({ requestId: 'req-1', expiresInSec: 300, resendAfterSec: 60 }, 202);
      }
      if (call.url === `${BASE}/api/v1/auth/sms/verify`) {
        assert.equal(call.json.phone, PHONE);
        assert.equal(call.json.code, CODE);
        assert.equal(call.json.requestId, 'req-1');
        assert.equal(
          call.json.device.platform === 'macos' ||
            call.json.device.platform === 'windows' ||
            call.json.device.platform === 'linux' ||
            call.json.device.platform === 'unknown',
          true,
        );
        assert.ok(call.json.device.deviceName);
        return jsonResponse(TOKEN_PAIR, 200);
      }
      throw new Error(`unexpected ${call.method} ${call.url}`);
    });
    const io = cliIo([PHONE, CODE], {
      env: cliEnv(tmp),
      fetchImpl,
      platform: 'darwin',
      hostname: 'Test Mac',
    });
    const code = await runCli(['login'], io);
    assert.equal(code, 0, io.err());
    const out = io.out();
    assert.match(out, /验证码已发送到 \+86\*\*\*\*0000/);
    assert.match(out, /登录成功（测试用户）/);
    assert.ok(!out.includes(PHONE));
    assert.ok(!out.includes(CODE));
    assert.ok(!out.includes(TOKEN_PAIR.accessToken));
    assert.ok(!out.includes(TOKEN_PAIR.refreshToken));
    assert.ok(!io.err().includes(TOKEN_PAIR.accessToken));
    assert.equal(calls.length, 2);

    const store = new CredentialStore({ dir: tmp.dir });
    const saved = await store.load(PHONE);
    assert.equal(saved.accessToken, TOKEN_PAIR.accessToken);
    assert.equal(saved.refreshToken, TOKEN_PAIR.refreshToken);
    assert.equal(saved.user.displayName, '测试用户');
    assert.equal(saved.sessionId, 'session-1');
    assert.equal(saved.deviceId, 'device-1');
    assert.ok(saved.refreshExpiresAt > Date.now());
    const rawFile = await readFile(path.join(tmp.dir, `session-${phoneHash(PHONE)}.json`), 'utf8');
    assert.ok(!rawFile.includes(PHONE));
    assert.ok(rawFile.includes(TOKEN_PAIR.accessToken));
    assert.equal((await store.listSummaries()).length, 1);
  } finally {
    tmp.cleanup();
  }
});

test('login with --phone skips the phone prompt and rejects invalid phone before network', async () => {
  const tmp = makeTempDir();
  try {
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url.endsWith('/sms/send'))
        return jsonResponse({ requestId: 'r', expiresInSec: 300, resendAfterSec: 60 }, 202);
      if (call.url.endsWith('/sms/verify')) return jsonResponse(TOKEN_PAIR, 200);
      throw new Error('unexpected');
    });
    const asked = [];
    const io = cliIo([CODE], {
      env: cliEnv(tmp),
      fetchImpl,
      ask: async (question) => {
        asked.push(question);
        return CODE;
      },
    });
    assert.equal(await runCli(['login', '--phone', PHONE], io), 0, io.err());
    assert.equal(asked.length, 1);
    assert.match(asked[0], /验证码/);
    assert.equal(calls.length, 2);

    const bad = createMockFetch(() => {
      throw new Error('should not fetch');
    });
    const badIo = cliIo(['not-a-phone', CODE], { env: cliEnv(tmp), fetchImpl: bad.fetchImpl });
    assert.equal(await runCli(['login'], badIo), 1);
    assert.match(badIo.err(), /E\.164/);
    assert.equal(bad.calls.length, 0);
  } finally {
    tmp.cleanup();
  }
});

test('login surfaces SMS 429 and verify error codes with hints', async () => {
  const tmp = makeTempDir();
  try {
    const limited = createMockFetch(() =>
      jsonResponse(
        {
          error: {
            code: 'SMS_RESEND_TOO_SOON',
            message: 'please wait 42s',
            details: { retryAfterSec: 42 },
          },
        },
        429,
        { 'retry-after': '42' },
      ),
    );
    const asked = [];
    const io = cliIo([], {
      env: cliEnv(tmp),
      fetchImpl: limited.fetchImpl,
      ask: async (question) => {
        asked.push(question);
        return PHONE;
      },
    });
    assert.equal(await runCli(['login', '--phone', PHONE], io), 1);
    assert.match(io.err(), /发送验证码失败/);
    assert.match(io.err(), /42 秒后可重试/);
    assert.equal(limited.calls.length, 1);
    assert.equal(asked.length, 0);

    for (const [code, pattern] of [
      ['INVALID_CODE', /验证码/],
      ['CODE_EXPIRED', /重新发送/],
      ['TOO_MANY_ATTEMPTS', /尝试次数/],
      ['ACCOUNT_SUSPENDED', /冻结/],
    ]) {
      const mock = createMockFetch((call) => {
        if (call.url.endsWith('/sms/send'))
          return jsonResponse({ requestId: 'r', expiresInSec: 300, resendAfterSec: 60 }, 202);
        return jsonResponse({ error: { code, message: 'backend message' } }, 401);
      });
      const caseIo = cliIo([CODE], { env: cliEnv(tmp), fetchImpl: mock.fetchImpl });
      assert.equal(await runCli(['login', '--phone', PHONE], caseIo), 1);
      assert.match(caseIo.err(), pattern);
      assert.match(caseIo.err(), /登录失败/);
      assert.ok(!caseIo.out().includes(TOKEN_PAIR.accessToken));
      assert.equal(mock.calls.length, 2);
    }

    const badFormat = createMockFetch(() =>
      jsonResponse({ requestId: 'r', expiresInSec: 300, resendAfterSec: 60 }, 202),
    );
    const formatIo = cliIo([CODE], {
      env: cliEnv(tmp),
      fetchImpl: badFormat.fetchImpl,
      ask: async () => 'abc',
    });
    assert.equal(await runCli(['login', '--phone', PHONE], formatIo), 1);
    assert.match(formatIo.err(), /验证码格式/);
    assert.equal(badFormat.calls.length, 1);

    const badResponse = createMockFetch((call) => {
      if (call.url.endsWith('/sms/send'))
        return jsonResponse({ requestId: 'r', expiresInSec: 300, resendAfterSec: 60 }, 202);
      return jsonResponse({ tokenType: 'Bearer' }, 200);
    });
    const responseIo = cliIo([CODE], { env: cliEnv(tmp), fetchImpl: badResponse.fetchImpl });
    assert.equal(await runCli(['login', '--phone', PHONE], responseIo), 1);
    assert.match(responseIo.err(), /登录响应异常/);
  } finally {
    tmp.cleanup();
  }
});

async function saveCreds(tmp) {
  const store = new CredentialStore({ dir: tmp.dir });
  await store.save(PHONE, {
    accessToken: TOKEN_PAIR.accessToken,
    refreshToken: TOKEN_PAIR.refreshToken,
    accessExpiresAt: Date.now() + 600_000,
    refreshExpiresAt: Date.now() + 86_400_000,
    sessionId: 'session-1',
    deviceId: 'device-1',
    user: { id: 'user-1', displayName: '测试用户' },
  });
  return store;
}

test('status shows masked account info and never tokens', async () => {
  const tmp = makeTempDir();
  try {
    const ioEmpty = cliIo([], { env: cliEnv(tmp) });
    assert.equal(await runCli(['status'], ioEmpty), 0);
    assert.match(ioEmpty.out(), /没有已保存的登录凭据/);

    const store = await saveCreds(tmp);
    const io = cliIo([], { env: cliEnv(tmp) });
    assert.equal(await runCli(['status', '--phone', PHONE], io), 0);
    const out = io.out();
    assert.match(out, /账号：测试用户/);
    assert.match(out, /\+86\*\*\*\*0000/);
    assert.match(out, /已登录/);
    assert.ok(!out.includes(TOKEN_PAIR.accessToken));
    assert.ok(!out.includes(PHONE));

    const ioList = cliIo([], { env: cliEnv(tmp) });
    assert.equal(await runCli(['status'], ioList), 0);
    assert.match(ioList.out(), /本机共有 1 份登录凭据/);
    assert.ok(!ioList.out().includes(PHONE));
    assert.ok(!ioList.out().includes(TOKEN_PAIR.accessToken));

    const ioLoggedOut = cliIo([], {
      env: { ...cliEnv(tmp), KEPCUP_PLUGIN_SUBMIT_STATE_DIR: path.join(tmp.dir, 'empty') },
    });
    assert.equal(await runCli(['status', '--phone', PHONE], ioLoggedOut), 0);
    assert.match(ioLoggedOut.out(), /尚未登录/);
    await store.clear(PHONE);
  } finally {
    tmp.cleanup();
  }
});

test('logout acquires the credential lock before clearing', async () => {
  const tmp = makeTempDir();
  try {
    const store = await saveCreds(tmp);
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url === `${BASE}/api/v1/auth/logout`) return emptyResponse(204);
      throw new Error('unexpected');
    });
    let releaseLock;
    const gate = new Promise((resolve) => {
      releaseLock = resolve;
    });
    let markLockHeld;
    const lockHeld = new Promise((resolve) => {
      markLockHeld = resolve;
    });
    const holding = withFileLock(store.lockFileFor(PHONE), async () => {
      markLockHeld();
      await gate;
    });
    await lockHeld;
    const io = cliIo([], { env: cliEnv(tmp), fetchImpl });
    let finished = false;
    const logoutPromise = runCli(['logout', '--phone', PHONE], io).then((code) => {
      finished = true;
      return code;
    });
    // 锁被占用期间：不调服务端、不清本地凭据
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(finished, false);
    assert.equal(calls.length, 0);
    assert.notEqual(await store.load(PHONE), null);
    releaseLock();
    await holding;
    assert.equal(await logoutPromise, 0, io.err());
    assert.equal(calls.length, 1);
    assert.equal(await store.load(PHONE), null);
  } finally {
    tmp.cleanup();
  }
});

test('logout revokes server session, deletes local credentials and tolerates failures', async () => {
  const tmp = makeTempDir();
  try {
    const store = await saveCreds(tmp);
    const { fetchImpl, calls } = createMockFetch((call) => {
      if (call.url === `${BASE}/api/v1/auth/logout`) {
        assert.deepEqual(call.json, { refreshToken: TOKEN_PAIR.refreshToken });
        return emptyResponse(204);
      }
      throw new Error('unexpected');
    });
    const io = cliIo([], { env: cliEnv(tmp), fetchImpl });
    assert.equal(await runCli(['logout', '--phone', PHONE], io), 0, io.err());
    assert.equal(calls.length, 1);
    assert.match(io.out(), /已退出登录/);
    assert.equal(await store.load(PHONE), null);

    // 没有凭据时也成功
    const ioAgain = cliIo([], { env: cliEnv(tmp), fetchImpl });
    assert.equal(await runCli(['logout', '--phone', PHONE], ioAgain), 0);
    assert.match(ioAgain.out(), /无需退出/);

    // 缺 --phone → 2
    const ioMissing = cliIo([], { env: cliEnv(tmp), fetchImpl });
    assert.equal(await runCli(['logout'], ioMissing), 2);
    assert.match(ioMissing.err(), /logout --phone/);

    // 网络失败仍然清理本机凭据
    await saveCreds(tmp);
    const failing = createMockFetch(() => {
      throw new Error('network down');
    });
    const ioFail = cliIo([], { env: cliEnv(tmp), fetchImpl: failing.fetchImpl });
    assert.equal(await runCli(['logout', '--phone', PHONE], ioFail), 0);
    assert.match(ioFail.err(), /通知服务端登出失败/);
    assert.equal(await store.load(PHONE), null);
  } finally {
    tmp.cleanup();
  }
});
