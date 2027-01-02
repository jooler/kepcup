import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CredentialStore } from '../src/session.mjs';
import { makeTempDir, makeValidPackage, PHONE } from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.resolve(here, '..');
const buildScript = path.join(pluginDir, 'build.mjs');
const CODE = '246810';
const TOKEN_PAIR = {
  accessToken: 'saved-access-token',
  refreshToken: 'saved-refresh-token',
  tokenType: 'Bearer',
  expiresIn: 900,
  refreshExpiresIn: 2_592_000,
  sessionId: 'session-1',
  deviceId: 'device-1',
  isNewUser: false,
  user: { id: 'user-1', displayName: '集成用户' },
};

function startMockConnect() {
  const requests = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      let body;
      try {
        body = raw === '' ? null : JSON.parse(raw);
      } catch {
        body = null;
      }
      const entry = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(entry);
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && req.url === '/api/v1/me') {
        if (req.headers.authorization !== 'Bearer saved-access-token') {
          return send(401, { error: { code: 'UNAUTHORIZED', message: 'unauthorized' } });
        }
        return send(200, {
          user: {
            id: 'user-1',
            displayName: '集成用户',
            status: 'active',
            locale: 'zh-CN',
            createdAt: 'x',
            updatedAt: 'y',
          },
          identities: [
            {
              id: 'i1',
              provider: 'phone',
              displayName: null,
              email: null,
              phoneMasked: '+86 138****0000',
              isPrimary: true,
              createdAt: 'x',
            },
          ],
        });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/sms/send') {
        return send(202, { requestId: 'req-1', expiresInSec: 300, resendAfterSec: 60 });
      }
      if (req.method === 'POST' && req.url === '/api/v1/auth/sms/verify') {
        return send(200, TOKEN_PAIR);
      }
      if (req.method === 'GET' && req.url === '/api/v1/me/plugins') {
        return send(200, { items: [] });
      }
      return send(404, { error: { code: 'NOT_FOUND', message: 'not found' } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, requests, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function startServer(serverPath, env) {
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buffer = '';
  const waiters = new Map();
  const notifications = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim() === '') continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && waiters.has(message.id)) {
        const resolve = waiters.get(message.id);
        waiters.delete(message.id);
        resolve(message);
      } else {
        notifications.push(message);
      }
    }
  });
  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  let nextId = 1;
  const request = (method, params) => {
    const id = nextId;
    nextId += 1;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 10_000);
      waiters.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
    const payload = { jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) };
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return promise;
  };
  const notify = (method, params) => {
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) })}\n`,
    );
  };
  return {
    child,
    request,
    notify,
    notifications,
    stderr: () => stderr,
    async stop() {
      child.stdin.end();
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

test('built MCP server works end-to-end over stdio with env injection and local HTTP mock', async () => {
  const tmp = makeTempDir();
  const buildDir = path.join(tmp.dir, 'build');
  const stateDir = path.join(tmp.dir, 'state');
  const mock = await startMockConnect();
  let client;
  try {
    execFileSync(process.execPath, [buildScript, '--no-zip', '--build-dir', buildDir], {
      stdio: 'pipe',
    });
    const serverPath = path.join(buildDir, 'server.mjs');
    const cliPath = path.join(buildDir, 'cli.mjs');
    client = startServer(serverPath, {
      KEPCUP_PLUGIN_SUBMIT_NOTE: '集成测试',
      KEPCUP_PLUGIN_SUBMIT_PHONE: PHONE,
      KEPCUP_PLUGIN_SUBMIT_STATE_DIR: stateDir,
      KEPCUP_PLUGIN_SUBMIT_API_BASE: mock.baseUrl,
    });

    const init = await client.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.result.protocolVersion, '2025-06-18');
    assert.equal(init.result.serverInfo.name, 'kepcup-plugin-submit');
    assert.equal(init.result.serverInfo.version, '0.1.0');
    assert.match(init.result.instructions, /get_login_command/);
    client.notify('notifications/initialized');

    const list = await client.request('tools/list');
    assert.equal(list.result.tools.length, 15);
    const byName = Object.fromEntries(list.result.tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.get_plugin_guide.annotations.readOnlyHint, true);
    assert.equal(byName.submit_plugin.annotations.destructiveHint, true);
    assert.ok(byName.get_connect_account.description.includes('当前条目：集成测试。'));

    const ping = await client.request('ping');
    assert.deepEqual(ping.result, {});

    const loginCmd = await client.request('tools/call', {
      name: 'get_login_command',
      arguments: {},
    });
    assert.equal(loginCmd.result.isError, false);
    const loginInfo = JSON.parse(loginCmd.result.content[0].text);
    assert.ok(loginInfo.command.includes(cliPath));
    assert.equal(loginInfo.cliExists, true);
    assert.ok(!loginInfo.command.includes(PHONE));

    const beforeLogin = await client.request('tools/call', {
      name: 'get_connect_account',
      arguments: {},
    });
    const before = JSON.parse(beforeLogin.result.content[0].text);
    assert.equal(before.status, 'logged_out');
    assert.equal(before.entry.phone, '+86****0000');

    // 模拟用户已完成 CLI 登录：写入凭据，插件进程无需重启即可读取
    const store = new CredentialStore({ dir: stateDir });
    await store.save(PHONE, {
      accessToken: 'saved-access-token',
      refreshToken: 'saved-refresh-token',
      accessExpiresAt: Date.now() + 600_000,
      refreshExpiresAt: Date.now() + 86_400_000,
      sessionId: 'session-1',
      deviceId: 'device-1',
      user: { id: 'user-1', displayName: '集成用户' },
    });
    const afterLogin = await client.request('tools/call', {
      name: 'get_connect_account',
      arguments: {},
    });
    const afterRaw = afterLogin.result.content[0].text;
    assert.ok(!afterRaw.includes('saved-access-token'));
    const after = JSON.parse(afterRaw);
    assert.equal(after.loggedIn, true);
    assert.equal(after.user.displayName, '集成用户');
    assert.ok(
      mock.requests.some(
        (request) =>
          request.url === '/api/v1/me' &&
          request.headers.authorization === 'Bearer saved-access-token',
      ),
    );

    const listTool = await client.request('tools/call', { name: 'list_my_plugins', arguments: {} });
    const listed = JSON.parse(listTool.result.content[0].text);
    assert.equal(listed.ok, true);
    assert.equal(listed.count, 0);

    const packagePath = makeValidPackage(path.join(tmp.dir));
    const check = await client.request('tools/call', {
      name: 'check_plugin_package',
      arguments: { package_path: packagePath },
    });
    const checkInfo = JSON.parse(check.result.content[0].text);
    assert.equal(checkInfo.ok, true, JSON.stringify(checkInfo.errors));
    assert.equal(checkInfo.pluginId, 'io.github.alice/demo-plugin');

    const unknownTool = await client.request('tools/call', { name: 'nope', arguments: {} });
    assert.equal(unknownTool.result.isError, true);
    assert.match(unknownTool.result.content[0].text, /未知工具/);

    const badArgs = await client.request('tools/call', { name: 'validate_plugin', arguments: {} });
    assert.equal(badArgs.result.isError, true);
    assert.match(badArgs.result.content[0].text, /绝对路径/);

    const unknownMethod = await client.request('foo/bar');
    assert.equal(unknownMethod.error.code, -32601);

    // CLI bundle 端到端：真实子进程在交互提示出现后输入验证码
    const cliStateDir = path.join(tmp.dir, 'cli-state');
    const cliRun = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cliPath, 'login', '--phone', PHONE], {
        env: {
          ...process.env,
          KEPCUP_PLUGIN_SUBMIT_STATE_DIR: cliStateDir,
          KEPCUP_PLUGIN_SUBMIT_API_BASE: mock.baseUrl,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      let sent = false;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`cli timeout: ${stdout} ${stderr}`));
      }, 10_000);
      const maybeSend = () => {
        if (!sent && stdout.includes('短信验证码')) {
          sent = true;
          child.stdin.write(`${CODE}\n`);
          child.stdin.end();
        }
      };
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        maybeSend();
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      child.on('exit', (status) => {
        clearTimeout(timer);
        resolve({ status, stdout, stderr });
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
    assert.equal(cliRun.status, 0, `cli failed: ${cliRun.stderr} ${cliRun.stdout}`);
    assert.match(cliRun.stdout, /登录成功（集成用户）/);
    assert.ok(!cliRun.stdout.includes('saved-access-token'));
    const cliStore = new CredentialStore({ dir: cliStateDir });
    const cliCreds = await cliStore.load(PHONE);
    assert.equal(cliCreds.accessToken, 'saved-access-token');
    assert.ok(
      mock.requests.some(
        (request) => request.url === '/api/v1/auth/sms/verify' && request.body.code === CODE,
      ),
    );
  } finally {
    if (client) await client.stop();
    await new Promise((resolve) => mock.server.close(resolve));
    tmp.cleanup();
  }
});
