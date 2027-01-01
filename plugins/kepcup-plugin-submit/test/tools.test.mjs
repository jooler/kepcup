import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ConnectApi } from '../src/connect.mjs';
import { CredentialStore, PendingUploadStore } from '../src/session.mjs';
import { createToolHandler } from '../src/tools.mjs';
import {
  createMockFetch,
  emptyResponse,
  jsonResponse,
  makeTempDir,
  makeValidPackage,
  PHONE,
  PNG_1X1,
  validManifest,
  validPackageEntries,
  writePackage,
} from './helpers.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const BASE = 'https://connect.example.test';
const PLUGIN_ID = 'io.github.alice/demo-plugin';
const CLI_PATH = path.join(here, '..', 'src', 'cli.mjs');

function setup(handler, options = {}) {
  const tmp = makeTempDir();
  const store = new CredentialStore({ dir: tmp.dir });
  const pending = new PendingUploadStore({ dir: tmp.dir });
  const mock = createMockFetch(handler ?? (() => jsonResponse({}, 200)));
  const api = new ConnectApi({
    baseUrl: BASE,
    fetchImpl: mock.fetchImpl,
    store,
    timeoutMs: 3000,
    uploadTimeoutMs: 3000,
  });
  const handlerObj = createToolHandler({
    config: { note: options.note ?? '测试账号', phone: options.phone ?? PHONE },
    api,
    store,
    pending,
    cliPath: CLI_PATH,
    ...(options.now ? { now: options.now } : {}),
  });
  return {
    tmp,
    store,
    pending,
    mock,
    api,
    handler: handlerObj,
    call: (name, args) => handlerObj.callTool(name, args),
  };
}

async function seed(store, overrides = {}) {
  await store.save(PHONE, {
    accessToken: 'access-old',
    refreshToken: 'refresh-old',
    accessExpiresAt: Date.now() + 900_000,
    refreshExpiresAt: Date.now() + 30 * 86_400_000,
    sessionId: 'session-old',
    deviceId: 'device-old',
    user: { id: 'user-1', displayName: '测试用户' },
    ...overrides,
  });
}

function parse(text) {
  return JSON.parse(text);
}

function ticketResponse(overrides = {}) {
  return {
    uploadId: 'upload-1',
    pluginId: PLUGIN_ID,
    version: '1.0.0',
    uploadUrl: 'https://oss.example.test/put?signature=1',
    uploadMethod: 'PUT',
    uploadHeaders: { 'Content-Type': 'application/zip' },
    expiresAt: new Date(Date.now() + 900_000).toISOString(),
    encrypted: false,
    ...overrides,
  };
}

function myPluginResponse(overrides = {}) {
  return {
    id: PLUGIN_ID,
    ownerUserId: 'user-1',
    tier: 'community',
    status: 'pending_review',
    name: '演示插件',
    description: '一个用于测试的演示插件。',
    author: 'Alice',
    iconDataUri: 'data:image/svg+xml;base64,AAA',
    categories: ['skill'],
    latestVersion: '0.9.0',
    pendingVersion: '1.0.0',
    rejectReason: null,
    encrypted: false,
    readmeMarkdown: '# long readme hidden from tool output',
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function submissionRoutes(overrides = {}) {
  return (call) => {
    if (call.url === `${BASE}/api/v1/me/plugins/uploads`) {
      return jsonResponse(ticketResponse({ encrypted: call.json?.encrypted === true }), 201);
    }
    if (call.url.startsWith('https://oss.example.test/')) {
      return emptyResponse(200);
    }
    if (call.url === `${BASE}/api/v1/me/plugins` && call.method === 'POST') {
      return jsonResponse(myPluginResponse(), 201);
    }
    if (call.url.includes('/versions') && call.method === 'POST') {
      return jsonResponse(myPluginResponse(), 201);
    }
    if (call.method === 'PATCH') return jsonResponse(myPluginResponse({ status: 'published' }));
    if (call.url.includes('/withdraw'))
      return jsonResponse(myPluginResponse({ status: 'rejected' }));
    if (call.url.includes('/unpublish'))
      return jsonResponse(myPluginResponse({ status: 'unpublished' }));
    if (call.url === `${BASE}/api/v1/me/plugins/media`) {
      return jsonResponse(
        {
          mediaKey: 'mediaKey123',
          mime: 'image/png',
          sizeBytes: PNG_1X1.length,
          sha256: 'b'.repeat(64),
        },
        201,
      );
    }
    if (overrides.handler) return overrides.handler(call);
    throw new Error(`unexpected ${call.method} ${call.url}`);
  };
}

test('tool list exposes 15 tools and risk classification matches shared policy rules', async () => {
  const { handler, tmp } = setup();
  try {
    const names = handler.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      'check_plugin_package',
      'create_plugin_upload',
      'get_connect_account',
      'get_login_command',
      'get_plugin_guide',
      'init_plugin',
      'list_my_plugins',
      'put_plugin_package',
      'submit_plugin',
      'submit_plugin_version',
      'unpublish_my_plugin',
      'update_my_plugin',
      'upload_readme_image',
      'validate_plugin',
      'withdraw_plugin_submission',
    ]);
    const riskModulePath = path.join(repoRoot, 'packages', 'shared', 'dist', 'policy', 'risk.js');
    const { classifyRiskDetailed } = await import(pathToFileURL(riskModulePath).href);
    const expected = {
      read: [
        'get_connect_account',
        'get_login_command',
        'list_my_plugins',
        'check_plugin_package',
        'get_plugin_guide',
        'validate_plugin',
      ],
      write: [
        'create_plugin_upload',
        'put_plugin_package',
        'update_my_plugin',
        'upload_readme_image',
        'init_plugin',
      ],
      destructive: [
        'submit_plugin',
        'submit_plugin_version',
        'withdraw_plugin_submission',
        'unpublish_my_plugin',
      ],
    };
    for (const tool of handler.tools) {
      const { risk } = classifyRiskDetailed(tool);
      const bucket = Object.entries(expected).find(([, list]) => list.includes(tool.name))?.[0];
      assert.equal(risk, bucket, `tool ${tool.name} classified as ${risk}, expected ${bucket}`);
    }
    for (const tool of handler.tools) {
      assert.equal(tool.inputSchema.type, 'object');
    }
    // 写操作用描述提醒用户确认
    for (const name of [...expected.write, ...expected.destructive]) {
      const tool = handler.tools.find((item) => item.name === name);
      if (
        name === 'submit_plugin' ||
        name === 'submit_plugin_version' ||
        name === 'withdraw_plugin_submission' ||
        name === 'unpublish_my_plugin'
      ) {
        assert.match(tool.description, /确认/);
      }
    }
  } finally {
    tmp.cleanup();
  }
});

test('get_login_command returns a real node + cli.mjs command without exposing the phone', async () => {
  const { call, tmp } = setup();
  try {
    const output = parse(await call('get_login_command', {}));
    assert.equal(output.ok, true);
    assert.ok(output.command.includes(process.execPath));
    assert.ok(output.command.includes(CLI_PATH));
    assert.match(output.command, /login$/);
    assert.equal(output.cliExists, true);
    assert.ok(!output.command.includes(PHONE));
    assert.equal(output.entry.phone, '+86****0000');
    assert.ok(output.steps.length >= 3);
    assert.ok(output.notes.some((line) => line.includes('验证码')));
  } finally {
    tmp.cleanup();
  }
});

test('get_connect_account reports no_phone / logged_out / ok and never returns tokens', async () => {
  const noPhone = setup(submissionRoutes(), { phone: '' });
  try {
    const output = parse(await noPhone.call('get_connect_account', {}));
    assert.equal(output.status, 'no_phone');
    assert.equal(output.loggedIn, false);
  } finally {
    noPhone.tmp.cleanup();
  }

  const loggedOut = setup(submissionRoutes());
  try {
    const output = parse(await loggedOut.call('get_connect_account', {}));
    assert.equal(output.status, 'logged_out');
    assert.match(output.message, /get_login_command/);
    assert.equal(loggedOut.mock.calls.length, 0);
  } finally {
    loggedOut.tmp.cleanup();
  }

  const ok = setup((call) => {
    if (call.url === `${BASE}/api/v1/me`) {
      assert.equal(call.headers.authorization, 'Bearer access-old');
      return jsonResponse({
        user: {
          id: 'user-1',
          displayName: '测试用户',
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
    throw new Error('unexpected');
  });
  try {
    await seed(ok.store);
    const raw = await ok.call('get_connect_account', {});
    assert.ok(!raw.includes('access-old'));
    assert.ok(!raw.includes('refresh-old'));
    assert.ok(!raw.includes(PHONE));
    const output = parse(raw);
    assert.equal(output.status, 'ok');
    assert.equal(output.loggedIn, true);
    assert.equal(output.user.displayName, '测试用户');
    assert.equal(output.identities[0].phoneMasked, '+86 138****0000');
    assert.ok(output.entry.phone === '+86****0000');
  } finally {
    ok.tmp.cleanup();
  }
});

test('list_my_plugins trims heavy fields and surfaces status notes', async () => {
  const { call, store, tmp, mock } = setup((c) => {
    if (c.url === `${BASE}/api/v1/me/plugins`) {
      return jsonResponse({
        items: [myPluginResponse({ status: 'rejected', rejectReason: '图标不清晰' })],
      });
    }
    throw new Error('unexpected');
  });
  try {
    await seed(store);
    const raw = await call('list_my_plugins', {});
    assert.ok(!raw.includes('iconDataUri'));
    assert.ok(!raw.includes('long readme hidden'));
    const output = parse(raw);
    assert.equal(output.count, 1);
    assert.equal(output.items[0].status, 'rejected');
    assert.equal(output.items[0].rejectReason, '图标不清晰');
    assert.equal(output.items[0].pendingVersion, '1.0.0');
    assert.ok(output.notes.some((line) => line.includes('轮询')));
    assert.equal(mock.calls[0].headers.authorization, 'Bearer access-old');
  } finally {
    tmp.cleanup();
  }
});

test('developer guide tools work without login or phone', async () => {
  const tmp = makeTempDir();
  try {
    const { call } = (() => {
      const store = new CredentialStore({ dir: tmp.dir });
      const pending = new PendingUploadStore({ dir: tmp.dir });
      const mock = createMockFetch(() => jsonResponse({}, 200));
      const api = new ConnectApi({ baseUrl: BASE, fetchImpl: mock.fetchImpl, store });
      const handler = createToolHandler({
        config: { note: '', phone: '' },
        api,
        store,
        pending,
        cliPath: CLI_PATH,
      });
      return { call: (name, args) => handler.callTool(name, args) };
    })();

    const guide = await call('get_plugin_guide', { topic: 'manifest' });
    assert.match(guide, /plugin\.json 参考/);
    assert.match(guide, /format_version/);
    await assert.rejects(
      () => call('get_plugin_guide', { topic: 'nope' }),
      (error) => error.code === 'INVALID_INPUT',
    );

    const dir = path.join(tmp.dir, 'fresh-plugin');
    const init = parse(await call('init_plugin', { directory: dir, name: '新插件' }));
    assert.equal(init.ok, true);
    assert.ok(init.files.includes('NOTICE.md'));
    const report = parse(await call('validate_plugin', { directory: dir }));
    assert.equal(
      report.ok,
      true,
      JSON.stringify(report.checks.filter((c) => c.severity === 'error')),
    );

    const pkgPath = makeValidPackage(tmp.dir);
    const pkg = parse(await call('check_plugin_package', { package_path: pkgPath }));
    assert.equal(pkg.ok, true, JSON.stringify(pkg.errors));
    assert.equal(pkg.pluginId, PLUGIN_ID);

    const badPkg = path.join(tmp.dir, 'bad.kepcup');
    await writeFile(badPkg, 'not a zip');
    const bad = parse(await call('check_plugin_package', { package_path: badPkg }));
    assert.equal(bad.ok, false);
    assert.ok(bad.errors.length > 0);

    await assert.rejects(
      () => call('check_plugin_package', { package_path: path.join(tmp.dir, 'missing.kepcup') }),
      (error) => error.code === 'NOT_FOUND',
    );
    await assert.rejects(
      () => call('validate_plugin', { directory: 'relative' }),
      (error) => error.code === 'INVALID_INPUT',
    );
  } finally {
    tmp.cleanup();
  }
});

test('three-step upload flow: create_plugin_upload -> put_plugin_package -> submit_plugin', async () => {
  const { call, store, pending, mock, tmp } = setup(submissionRoutes());
  try {
    await seed(store);
    const packagePath = makeValidPackage(tmp.dir);

    const created = parse(
      await call('create_plugin_upload', {
        package_path: packagePath,
        plugin_id: PLUGIN_ID,
        version: '1.0.0',
      }),
    );
    assert.equal(created.ok, true);
    assert.equal(created.uploadId, 'upload-1');
    assert.equal(created.pluginId, PLUGIN_ID);
    assert.equal(created.version, '1.0.0');
    assert.ok(!('uploadUrl' in created));
    assert.ok(!('uploadHeaders' in created));
    assert.ok(!JSON.stringify(created).includes('signature=1'));
    assert.equal(mock.calls[0].url, `${BASE}/api/v1/me/plugins/uploads`);
    assert.deepEqual(mock.calls[0].json, {
      pluginId: PLUGIN_ID,
      version: '1.0.0',
      fileName: 'demo-plugin-1.0.0.kepcup',
      sizeBytes: created.sizeBytes,
      sha256: created.sha256,
      encrypted: false,
    });

    // 未上传就提交 → 明确报错
    await assert.rejects(
      () => call('submit_plugin', { upload_id: 'upload-1' }),
      (error) => error.code === 'UPLOAD_NOT_COMPLETED',
    );

    const put = parse(
      await call('put_plugin_package', { upload_id: 'upload-1', package_path: packagePath }),
    );
    assert.equal(put.ok, true);
    assert.equal(put.uploadId, 'upload-1');
    const putCall = mock.calls.find((c) => c.method === 'PUT');
    assert.ok(putCall);
    assert.equal(putCall.headers.authorization, undefined);
    assert.equal(putCall.headers['content-type'], 'application/zip');
    assert.equal(putCall.rawInit.redirect, 'manual');
    const original = await readFile(packagePath);
    assert.deepEqual(putCall.bodyBuffer, original);
    assert.ok((await pending.get('upload-1')).uploadedAt > 0);

    const submitted = parse(
      await call('submit_plugin', { upload_id: 'upload-1', readme_markdown: '# 演示 README' }),
    );
    assert.equal(submitted.ok, true);
    assert.equal(submitted.action, 'submit_plugin');
    assert.equal(submitted.plugin.status, 'pending_review');
    assert.ok(!('readmeMarkdown' in submitted.plugin));
    const submitCall = mock.calls.find(
      (c) => c.url === `${BASE}/api/v1/me/plugins` && c.method === 'POST',
    );
    assert.deepEqual(submitCall.json, {
      uploadId: 'upload-1',
      encrypted: false,
      readmeMarkdown: '# 演示 README',
    });
    assert.equal(await pending.get('upload-1'), null);
  } finally {
    tmp.cleanup();
  }
});

test('single-step submit_plugin reads readme_path and rejects mismatched / invalid inputs before network', async () => {
  const { call, store, mock, tmp } = setup(submissionRoutes());
  try {
    await seed(store);
    const packagePath = makeValidPackage(tmp.dir);
    const readmePath = path.join(tmp.dir, 'README.md');
    await writeFile(readmePath, '# 我的插件\n\n来自文件。\n');

    const output = parse(
      await call('submit_plugin', { package_path: packagePath, readme_path: readmePath }),
    );
    assert.equal(output.ok, true);
    const submitCall = mock.calls.find(
      (c) => c.url === `${BASE}/api/v1/me/plugins` && c.method === 'POST',
    );
    assert.equal(submitCall.json.readmeMarkdown, '# 我的插件\n\n来自文件。\n');
    assert.equal(submitCall.json.uploadId, 'upload-1');
    assert.equal(mock.calls.filter((c) => c.method === 'PUT').length, 1);

    const before = mock.calls.length;
    await assert.rejects(
      () => call('submit_plugin', { upload_id: 'upload-x', package_path: packagePath }),
      (error) => error.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => call('submit_plugin', {}),
      (error) => error.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () =>
        call('submit_plugin', { package_path: packagePath, encrypted: true, password: 'short' }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () =>
        call('submit_plugin', {
          package_path: packagePath,
          encrypted: false,
          password: 'longenough',
        }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    await assert.rejects(
      () =>
        call('submit_plugin', {
          package_path: packagePath,
          readme_markdown: 'x',
          readme_path: readmePath,
        }),
      (error) => error.code === 'INVALID_INPUT',
    );
    assert.equal(mock.calls.length, before);

    await assert.rejects(
      () =>
        call('create_plugin_upload', { package_path: packagePath, plugin_id: 'io.a/different' }),
      (error) => error.code === 'INVALID_REQUEST',
    );
  } finally {
    tmp.cleanup();
  }
});

test('submit_plugin_version single step + mismatch & expired & changed-package guards', async () => {
  const { call, store, pending, mock, tmp } = setup(submissionRoutes());
  try {
    await seed(store);
    const packagePath = makeValidPackage(tmp.dir);

    const submitted = parse(
      await call('submit_plugin_version', {
        plugin_id: PLUGIN_ID,
        package_path: packagePath,
        release_notes: '首个版本修复',
      }),
    );
    assert.equal(submitted.ok, true);
    assert.equal(submitted.action, 'submit_plugin_version');
    const versionCall = mock.calls.find((c) => c.url.includes('/versions'));
    assert.equal(
      versionCall.url,
      `${BASE}/api/v1/me/plugins/io.github.alice%2Fdemo-plugin/versions`,
    );
    assert.deepEqual(versionCall.json, {
      uploadId: 'upload-1',
      encrypted: false,
      releaseNotes: '首个版本修复',
    });

    // plugin_id 与包内 id 不一致 → 本地拦截，不发请求
    const before = mock.calls.length;
    await assert.rejects(
      () =>
        call('submit_plugin_version', {
          plugin_id: 'io.github.alice/other',
          package_path: packagePath,
        }),
      (error) => error.code === 'INVALID_REQUEST' && /不一致/.test(error.message),
    );
    await assert.rejects(
      () =>
        call('submit_plugin_version', {
          plugin_id: PLUGIN_ID,
          package_path: packagePath,
          release_notes: 'x'.repeat(4001),
        }),
      (error) => error.code === 'INVALID_INPUT',
    );
    await assert.rejects(
      () => call('submit_plugin_version', { plugin_id: 'bad' }),
      (error) => error.code === 'INVALID_REQUEST',
    );
    assert.equal(mock.calls.length, before);

    // 加密参数不一致：先创建未加密票据，再以 encrypted=true 提交
    const created = parse(await call('create_plugin_upload', { package_path: packagePath }));
    await call('put_plugin_package', { upload_id: created.uploadId, package_path: packagePath });
    await assert.rejects(
      () =>
        call('submit_plugin', {
          upload_id: created.uploadId,
          encrypted: true,
          password: 'longpassword',
        }),
      (error) => error.code === 'INVALID_REQUEST' && /未加密/.test(error.message),
    );

    // 预签名过期
    await pending.put(
      {
        uploadId: 'expired-1',
        pluginId: PLUGIN_ID,
        version: '1.0.0',
        fileName: 'demo.kepcup',
        sizeBytes: 1,
        sha256: 'a'.repeat(64),
        uploadUrl: 'https://oss.example.test/put',
        uploadMethod: 'PUT',
        uploadHeaders: {},
        expiresAt: new Date(Date.now() - 1000).toISOString(),
        encrypted: false,
      },
      { ticketExpiresAt: new Date(Date.now() + 60_000).toISOString() },
    );
    await assert.rejects(
      () => call('put_plugin_package', { upload_id: 'expired-1', package_path: packagePath }),
      (error) => error.code === 'PRESIGN_EXPIRED',
    );

    // 申请票据后包被改动 → PACKAGE_CHANGED
    const created2 = parse(await call('create_plugin_upload', { package_path: packagePath }));
    const modifiedEntries = validPackageEntries({
      extra: [{ name: 'extra.txt', data: Buffer.from('changed') }],
    });
    writePackage(tmp.dir, 'demo-plugin-1.0.0.kepcup', modifiedEntries);
    await assert.rejects(
      () => call('put_plugin_package', { upload_id: created2.uploadId, package_path: packagePath }),
      (error) => error.code === 'PACKAGE_CHANGED',
    );
  } finally {
    tmp.cleanup();
  }
});

test('encrypted upload passes password to submit without echoing it', async () => {
  const { call, store, mock, tmp } = setup(submissionRoutes());
  try {
    await seed(store);
    const packagePath = makeValidPackage(tmp.dir);
    const output = await call('submit_plugin', {
      package_path: packagePath,
      encrypted: true,
      password: 'super-secret-password',
    });
    assert.ok(!output.includes('super-secret-password'));
    const submitCall = mock.calls.find(
      (c) => c.url === `${BASE}/api/v1/me/plugins` && c.method === 'POST',
    );
    assert.equal(submitCall.json.encrypted, true);
    assert.equal(submitCall.json.password, 'super-secret-password');
    const uploadCall = mock.calls.find((c) => c.url === `${BASE}/api/v1/me/plugins/uploads`);
    assert.equal(uploadCall.json.encrypted, true);
  } finally {
    tmp.cleanup();
  }
});

test('update / withdraw / unpublish / readme image tools', async () => {
  const { call, store, mock, tmp } = setup(submissionRoutes());
  try {
    await seed(store);
    const readmePath = path.join(tmp.dir, 'README.md');
    await writeFile(readmePath, '# 更新后');

    const updated = parse(
      await call('update_my_plugin', {
        plugin_id: PLUGIN_ID,
        name: '新名字',
        readme_path: readmePath,
      }),
    );
    assert.equal(updated.ok, true);
    const patchCall = mock.calls.find((c) => c.method === 'PATCH');
    assert.equal(patchCall.url, `${BASE}/api/v1/me/plugins/io.github.alice%2Fdemo-plugin`);
    assert.deepEqual(patchCall.json, { name: '新名字', readmeMarkdown: '# 更新后' });

    await assert.rejects(
      () => call('update_my_plugin', { plugin_id: PLUGIN_ID }),
      (error) => error.code === 'INVALID_INPUT',
    );

    const withdrawn = parse(await call('withdraw_plugin_submission', { plugin_id: PLUGIN_ID }));
    assert.equal(withdrawn.ok, true);
    assert.ok(mock.calls.some((c) => c.url.endsWith('/io.github.alice%2Fdemo-plugin/withdraw')));
    const unpublished = parse(await call('unpublish_my_plugin', { plugin_id: PLUGIN_ID }));
    assert.equal(unpublished.ok, true);
    assert.ok(mock.calls.some((c) => c.url.endsWith('/io.github.alice%2Fdemo-plugin/unpublish')));

    const pngPath = path.join(tmp.dir, 'pic.png');
    await writeFile(pngPath, PNG_1X1);
    const media = parse(await call('upload_readme_image', { image_path: pngPath }));
    assert.equal(media.ok, true);
    assert.equal(media.mediaKey, 'mediaKey123');
    assert.equal(media.reference, 'kepcup-media://mediaKey123');
    assert.match(media.markdownSnippet, /kepcup-media:\/\/mediaKey123/);

    const svgPath = path.join(tmp.dir, 'pic.svg');
    await writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"/>');
    await assert.rejects(
      () => call('upload_readme_image', { image_path: svgPath }),
      (error) => error.code === 'PLUGIN_MEDIA_TYPE_NOT_ALLOWED',
    );
  } finally {
    tmp.cleanup();
  }
});

test('write tools require login / phone and sanitize error messages', async () => {
  const { call, tmp } = setup(submissionRoutes(), { phone: '' });
  try {
    await assert.rejects(
      () => call('list_my_plugins', {}),
      (error) => error.code === 'PHONE_MISSING' && /管理/.test(error.message),
    );
  } finally {
    tmp.cleanup();
  }

  const loggedOut = setup(submissionRoutes());
  try {
    await assert.rejects(
      () => loggedOut.call('list_my_plugins', {}),
      (error) => error.code === 'NOT_LOGGED_IN' && /get_login_command/.test(error.message),
    );
    const packagePath = makeValidPackage(loggedOut.tmp.dir);
    await assert.rejects(
      () => loggedOut.call('submit_plugin', { package_path: packagePath }),
      (error) => error.code === 'NOT_LOGGED_IN',
    );
  } finally {
    loggedOut.tmp.cleanup();
  }

  // 错误文案脱敏：服务端消息回显手机号时替换成掩码
  const leaky = setup((c) => {
    if (c.url === `${BASE}/api/v1/me/plugins`) {
      return jsonResponse(
        { error: { code: 'INVALID_REQUEST', message: `phone ${PHONE} invalid` } },
        400,
      );
    }
    throw new Error('unexpected');
  });
  try {
    await seed(leaky.store);
    await assert.rejects(
      () => leaky.call('list_my_plugins', {}),
      (error) => !error.message.includes(PHONE) && error.message.includes('+86****0000'),
    );
  } finally {
    leaky.tmp.cleanup();
  }
});

test('create_plugin_upload rejects invalid package before calling the network', async () => {
  const { call, store, mock, tmp } = setup(submissionRoutes());
  try {
    await seed(store);
    const badPath = writePackage(tmp.dir, 'bad.kepcup', [
      { name: 'plugin.json', data: Buffer.from(JSON.stringify(validManifest({ usage: '' }))) },
      { name: 'icon.svg', data: Buffer.from('<svg/>') },
      { name: 'skills/hello/SKILL.md', data: Buffer.from('---\nname: h\ndescription: d\n---') },
    ]);
    await assert.rejects(
      () => call('create_plugin_upload', { package_path: badPath }),
      (error) => error.code === 'PACKAGE_INVALID' && /usage/.test(error.message),
    );
    assert.equal(mock.calls.length, 0);
  } finally {
    tmp.cleanup();
  }
});

test('callTool forwards the cancellation signal to the in-flight request', async () => {
  const tmp = makeTempDir();
  try {
    const store = new CredentialStore({ dir: tmp.dir });
    const pending = new PendingUploadStore({ dir: tmp.dir });
    let callSignal = null;
    let markCalled;
    const called = new Promise((resolve) => {
      markCalled = resolve;
    });
    const hangingFetch = (url, init) => {
      callSignal = init.signal;
      markCalled();
      return new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      });
    };
    const api = new ConnectApi({
      baseUrl: BASE,
      fetchImpl: hangingFetch,
      store,
      timeoutMs: 5000,
    });
    const handler = createToolHandler({
      config: { note: '测试账号', phone: PHONE },
      api,
      store,
      pending,
      cliPath: CLI_PATH,
    });
    await seed(store);
    const controller = new AbortController();
    const promise = handler.callTool('list_my_plugins', {}, controller.signal);
    await called;
    controller.abort();
    await assert.rejects(
      () => promise,
      (error) => error.code === 'CANCELLED' && /取消/.test(error.message),
    );
    assert.equal(callSignal.aborted, true);
  } finally {
    tmp.cleanup();
  }
});
