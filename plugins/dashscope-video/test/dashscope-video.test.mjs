// HappyWan 视频生成插件端到端测试：拉起真实构建产物 dist/main.js（fork IPC），
// 按 D125 协议发送 init / invoke / cancel / shutdown 帧，并在 host-api 通道上 mock
// DashScope 响应（不发起真实网络请求）。
//
// 运行：node --test plugins/dashscope-video/test/dashscope-video.test.mjs
import { fork } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
const entryFile = path.join(pluginDir, 'dist', 'main.js');
const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
const ENTRY_PARAMS = manifest.contributions.capabilityModels[0].params;

const DEFAULT_KEY = 'sk-test-key-0001';
const INST_A = {
  instanceId: 'inst_a',
  fields: { apiKey: DEFAULT_KEY, workspaceId: 'ws-a', region: 'cn-beijing' },
};
const INST_B = {
  instanceId: 'inst_b',
  fields: { apiKey: 'sk-test-key-0002', workspaceId: 'ws-b', region: 'ap-southeast-1' },
};

function jsonResponse(status, body) {
  return { status, body: JSON.stringify(body) };
}

const SUBMIT_URL =
  'https://ws-a.cn-beijing.maas.aliyuncs.com/api/v1/services/aigc/video-generation/video-synthesis';
const TASK_URL = 'https://ws-a.cn-beijing.maas.aliyuncs.com/api/v1/tasks/';

before(() => {
  execFileSync(process.execPath, [path.join(pluginDir, 'build.mjs')], {
    cwd: repoRoot,
    stdio: 'pipe',
  });
});

function startHost({ instances = [INST_A], fetchHandler = () => jsonResponse(500, {}) } = {}) {
  return new Promise((resolve, reject) => {
    const child = fork(entryFile, [], {
      cwd: pluginDir,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env },
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });
    child.stdout?.resume?.();

    const outbound = [];
    const requests = [];
    const pending = new Map();
    let callSeq = 0;
    let readyResolve;
    const readyPromise = new Promise((res) => {
      readyResolve = res;
    });
    const readyTimer = setTimeout(() => {
      reject(new Error(`plugin ready timeout\n${stderr}`));
    }, 10_000);

    child.on('message', (msg) => {
      if (msg && typeof msg === 'object' && msg.type === 'host-api') {
        outbound.push(msg);
        if (msg.api === 'net.fetch') {
          let parsedBody;
          try {
            parsedBody = msg.init?.body !== undefined ? JSON.parse(msg.init.body) : undefined;
          } catch {
            parsedBody = undefined;
          }
          const record = {
            url: msg.url,
            parsedUrl: new URL(msg.url),
            method: msg.init?.method ?? 'GET',
            headers: msg.init?.headers ?? {},
            body: parsedBody,
            rawBody: msg.init?.body,
            timeoutMs: msg.init?.timeoutMs,
          };
          requests.push(record);
          Promise.resolve()
            .then(() => fetchHandler(record))
            .then((res) => {
              if (res instanceof Error) {
                child.send({
                  type: 'host-api-response',
                  requestId: msg.requestId,
                  ok: false,
                  code: res.code ?? 'PROVIDER_UNAVAILABLE',
                  message: res.message,
                });
                return;
              }
              const status = res.status ?? 200;
              child.send({
                type: 'host-api-response',
                requestId: msg.requestId,
                ok: true,
                value: {
                  status,
                  ok: status >= 200 && status < 300,
                  headers: res.headers ?? {},
                  bodyText:
                    typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? {}),
                },
              });
            });
        } else if (msg.api === 'ping') {
          child.send({
            type: 'host-api-response',
            requestId: msg.requestId,
            ok: true,
            value: { pong: true },
          });
        }
        return;
      }
      outbound.push(msg);
      if (msg?.type === 'ready') {
        clearTimeout(readyTimer);
        readyResolve(msg);
      }
      if ((msg?.type === 'result' || msg?.type === 'error') && msg.callId) {
        const waiter = pending.get(msg.callId);
        if (waiter) {
          pending.delete(msg.callId);
          waiter(msg);
        }
      }
    });
    child.on('error', (error) => {
      clearTimeout(readyTimer);
      reject(error);
    });
    child.on('exit', () => {
      for (const [callId, waiter] of pending) {
        pending.delete(callId);
        waiter({
          type: 'error',
          callId,
          code: 'PLUGIN_CRASHED',
          message: `plugin exited: ${stderr}`,
        });
      }
    });

    child.send({
      type: 'init',
      hostApiVersion: 1,
      manifestDigest: 'a'.repeat(64),
      instances,
    });

    readyPromise.then((ready) => {
      resolve({
        child,
        ready,
        requests,
        outbound,
        events: () => outbound.filter((m) => m?.type === 'event'),
        invoke(method, params, ctx = {}) {
          const callId = `call_${++callSeq}`;
          const context = {
            entryId: ctx.entryId ?? 'happywan',
            model: ctx.model ?? 'happywan',
            locale: 'zh-CN',
            credentials: ctx.credentials ?? {
              apiKey:
                instances.find((instance) => instance.instanceId === ctx.instanceId)?.fields
                  ?.apiKey ?? DEFAULT_KEY,
            },
            params: ctx.params ?? ENTRY_PARAMS,
            ...(ctx.instanceId !== undefined && ctx.instanceId !== ''
              ? { instanceId: ctx.instanceId }
              : {}),
          };
          const response = new Promise((resolveCall) => {
            pending.set(callId, resolveCall);
          });
          child.send({ type: 'invoke', callId, contract: 'media', method, params, context });
          return response;
        },
        sendCancel(callId) {
          child.send({ type: 'cancel', callId });
        },
        async close() {
          if (child.exitCode !== null) return;
          try {
            child.send({ type: 'shutdown' });
          } catch {
            // already gone
          }
          await new Promise((res) => {
            const timer = setTimeout(() => {
              child.kill('SIGKILL');
              res();
            }, 3000);
            child.once('exit', () => {
              clearTimeout(timer);
              res();
            });
          });
        },
      });
    });
  });
}

function expectResult(frame) {
  assert.equal(frame.type, 'result', `expected result, got ${JSON.stringify(frame)}`);
  return frame.output;
}

function expectError(frame) {
  assert.equal(frame.type, 'error', `expected error, got ${JSON.stringify(frame)}`);
  return frame;
}

test('握手：ready 声明 media 契约并支持 instanceId；shutdown 后正常退出', async () => {
  const host = await startHost();
  try {
    assert.equal(host.ready.type, 'ready');
    assert.equal(host.ready.hostApiVersion, 1);
    assert.deepEqual(host.ready.contracts, ['media']);
    assert.ok(host.ready.features.includes('invoke.context.instanceId'));
  } finally {
    await host.close();
  }
});

test('submitVideo：按默认条目参数向业务空间专属域名提交文生视频任务', async () => {
  const host = await startHost({
    fetchHandler: () =>
      jsonResponse(200, { output: { task_id: 'task-1', task_status: 'PENDING' } }),
  });
  try {
    const frame = await host.invoke(
      'submitVideo',
      { prompt: '一只小猫在月光下的屋顶上奔跑' },
      { instanceId: 'inst_a' },
    );
    assert.deepEqual(expectResult(frame), { taskId: 'task-1' });

    assert.equal(host.requests.length, 1);
    const request = host.requests[0];
    assert.equal(request.url, SUBMIT_URL);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['Authorization'], `Bearer ${DEFAULT_KEY}`);
    assert.equal(request.headers['X-DashScope-Async'], 'enable');
    assert.equal(request.headers['Content-Type'], 'application/json');
    assert.ok(request.timeoutMs > 0 && request.timeoutMs <= 30_000);
    assert.deepEqual(request.body, {
      model: 'happywan',
      input: { prompt: '一只小猫在月光下的屋顶上奔跑' },
      parameters: {
        reference_task_type: 'auto',
        resolution: '720P',
        ratio: 'adaptive',
        duration: 5,
        audio: true,
        output_format: 'mp4',
        watermark: false,
        return_last_frame: false,
      },
    });

    const progress = host.events().filter((e) => e.kind === 'progress');
    assert.equal(progress.length, 1);
    assert.equal(progress[0].payload.phase, 'submitting');
  } finally {
    await host.close();
  }
});

test('多实例隔离：不同实例按各自 workspaceId / region / apiKey 访问，未填地域默认 cn-beijing', async () => {
  const instances = [
    INST_A,
    INST_B,
    { instanceId: 'inst_c', fields: { apiKey: 'sk-key-c', workspaceId: 'ws-c', region: '' } },
  ];
  const host = await startHost({
    instances,
    fetchHandler: () => jsonResponse(200, { output: { task_id: 't', task_status: 'PENDING' } }),
  });
  try {
    assert.equal(
      expectResult(await host.invoke('submitVideo', { prompt: 'a' }, { instanceId: 'inst_a' }))
        .taskId,
      't',
    );
    assert.equal(
      expectResult(await host.invoke('submitVideo', { prompt: 'b' }, { instanceId: 'inst_b' }))
        .taskId,
      't',
    );
    assert.equal(
      expectResult(await host.invoke('submitVideo', { prompt: 'c' }, { instanceId: 'inst_c' }))
        .taskId,
      't',
    );

    assert.deepEqual(
      host.requests.map((r) => r.parsedUrl.host),
      [
        'ws-a.cn-beijing.maas.aliyuncs.com',
        'ws-b.ap-southeast-1.maas.aliyuncs.com',
        'ws-c.cn-beijing.maas.aliyuncs.com',
      ],
    );
    assert.deepEqual(
      host.requests.map((r) => r.headers['Authorization']),
      [`Bearer ${DEFAULT_KEY}`, 'Bearer sk-test-key-0002', 'Bearer sk-key-c'],
    );
  } finally {
    await host.close();
  }
});

test('配置缺失 / 非法：缺 API Key、缺业务空间、非法业务空间、非法地域、未知实例都本地报错且零请求', async () => {
  const instances = [
    {
      instanceId: 'inst_no_ws',
      fields: { apiKey: DEFAULT_KEY, workspaceId: '', region: 'cn-beijing' },
    },
    {
      instanceId: 'inst_bad_ws',
      fields: { apiKey: DEFAULT_KEY, workspaceId: 'ws.evil.com', region: 'cn-beijing' },
    },
    {
      instanceId: 'inst_bad_region',
      fields: { apiKey: DEFAULT_KEY, workspaceId: 'ws-a', region: 'cn-shanghai' },
    },
  ];
  const host = await startHost({ instances });
  try {
    const noKey = expectError(
      await host.invoke('submitVideo', { prompt: 'x' }, { instanceId: 'inst_a', credentials: {} }),
    );
    assert.equal(noKey.code, 'PROVIDER_AUTH_FAILED');
    assert.match(noKey.message, /API Key/);

    const noWs = expectError(
      await host.invoke('submitVideo', { prompt: 'x' }, { instanceId: 'inst_no_ws' }),
    );
    assert.equal(noWs.code, 'PROVIDER_AUTH_FAILED');
    assert.match(noWs.message, /业务空间 ID/);

    const badWs = expectError(
      await host.invoke('submitVideo', { prompt: 'x' }, { instanceId: 'inst_bad_ws' }),
    );
    assert.equal(badWs.code, 'PROVIDER_AUTH_FAILED');
    assert.match(badWs.message, /业务空间 ID 格式不正确/);

    const badRegion = expectError(
      await host.invoke('submitVideo', { prompt: 'x' }, { instanceId: 'inst_bad_region' }),
    );
    assert.equal(badRegion.code, 'PROVIDER_AUTH_FAILED');
    assert.match(badRegion.message, /地域/);

    const noInstance = expectError(await host.invoke('submitVideo', { prompt: 'x' }));
    assert.equal(noInstance.code, 'PROVIDER_AUTH_FAILED');
    assert.match(noInstance.message, /账号实例/);

    const unknownInstance = expectError(
      await host.invoke('submitVideo', { prompt: 'x' }, { instanceId: 'inst_missing' }),
    );
    assert.equal(unknownInstance.code, 'PROVIDER_AUTH_FAILED');
    assert.match(unknownInstance.message, /业务空间/);

    assert.equal(host.requests.length, 0);
  } finally {
    await host.close();
  }
});

test('submitVideo：HTTP 失败映射 PROVIDER_AUTH_FAILED / QUOTA / RATE_LIMITED / UNAVAILABLE 与网络失败', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      const prompt = request.body?.input?.prompt ?? '';
      if (prompt === 'auth')
        return jsonResponse(401, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' });
      if (prompt === 'quota')
        return jsonResponse(402, {
          code: 'Arrearage',
          message: 'Access denied, please make sure your account is in good standing.',
        });
      if (prompt === 'rate')
        return jsonResponse(429, {
          code: 'Throttling.RateQuota',
          message: 'Requests rate limit exceeded',
        });
      if (prompt === 'param')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Invalid resolution: 2K' });
      if (prompt === 'exceeds')
        return jsonResponse(400, {
          code: 'InvalidParameter',
          message: 'duration exceeds 45 seconds',
        });
      if (prompt === 'rate-quota')
        return jsonResponse(429, { code: 'QuotaExhausted', message: 'quota exceeded' });
      if (prompt === 'quota-403')
        return jsonResponse(403, { code: 'Arrearage', message: 'Access denied: account arrears' });
      if (prompt === 'auth-400')
        return jsonResponse(400, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' });
      if (prompt === 'ws')
        return jsonResponse(403, { code: 'AccessDenied', message: 'Workspace not found' });
      if (prompt === 'model')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Model not exist' });
      if (prompt === 'net-denied')
        return Object.assign(new Error('host network denied'), { code: 'PLUGIN_NETWORK_DENIED' });
      if (prompt === 'net-down') return new Error('connect ECONNREFUSED');
      if (prompt === 'no-task') return jsonResponse(200, { output: { task_status: 'PENDING' } });
      return jsonResponse(500, { code: 'InternalError', message: 'internal boom' });
    },
  });
  try {
    const auth = expectError(
      await host.invoke('submitVideo', { prompt: 'auth' }, { instanceId: 'inst_a' }),
    );
    assert.equal(auth.code, 'PROVIDER_AUTH_FAILED');
    assert.match(auth.message, /鉴权失败/);

    const quota = expectError(
      await host.invoke('submitVideo', { prompt: 'quota' }, { instanceId: 'inst_a' }),
    );
    assert.equal(quota.code, 'PROVIDER_QUOTA');

    const rate = expectError(
      await host.invoke('submitVideo', { prompt: 'rate' }, { instanceId: 'inst_a' }),
    );
    assert.equal(rate.code, 'PROVIDER_RATE_LIMITED');

    const param = expectError(
      await host.invoke('submitVideo', { prompt: 'param' }, { instanceId: 'inst_a' }),
    );
    assert.equal(param.code, 'PROVIDER_UNAVAILABLE');
    assert.match(param.message, /Invalid resolution: 2K/);

    // E1：400 参数长度限制（含 exceeds 泛词）不得被误判成账户额度不足。
    const exceeds = expectError(
      await host.invoke('submitVideo', { prompt: 'exceeds' }, { instanceId: 'inst_a' }),
    );
    assert.equal(exceeds.code, 'PROVIDER_UNAVAILABLE');
    assert.match(exceeds.message, /exceeds 45 seconds/);
    assert.doesNotMatch(exceeds.message, /额度不足/);

    // 429 命中配额词（且无限流词）归配额；403 命中配额词归配额；400 明确 Key 无效归鉴权。
    const rateQuota = expectError(
      await host.invoke('submitVideo', { prompt: 'rate-quota' }, { instanceId: 'inst_a' }),
    );
    assert.equal(rateQuota.code, 'PROVIDER_QUOTA');

    const quota403 = expectError(
      await host.invoke('submitVideo', { prompt: 'quota-403' }, { instanceId: 'inst_a' }),
    );
    assert.equal(quota403.code, 'PROVIDER_QUOTA');

    const auth400 = expectError(
      await host.invoke('submitVideo', { prompt: 'auth-400' }, { instanceId: 'inst_a' }),
    );
    assert.equal(auth400.code, 'PROVIDER_AUTH_FAILED');
    assert.match(auth400.message, /鉴权失败/);

    const ws = expectError(
      await host.invoke('submitVideo', { prompt: 'ws' }, { instanceId: 'inst_a' }),
    );
    assert.equal(ws.code, 'PROVIDER_UNAVAILABLE');
    assert.match(ws.message, /业务空间 ID/);

    const model = expectError(
      await host.invoke('submitVideo', { prompt: 'model' }, { instanceId: 'inst_a' }),
    );
    assert.equal(model.code, 'PROVIDER_UNAVAILABLE');
    assert.match(model.message, /happywan-prime/);

    const denied = expectError(
      await host.invoke('submitVideo', { prompt: 'net-denied' }, { instanceId: 'inst_a' }),
    );
    assert.equal(denied.code, 'PROVIDER_UNAVAILABLE');
    assert.match(denied.message, /白名单/);

    const down = expectError(
      await host.invoke('submitVideo', { prompt: 'net-down' }, { instanceId: 'inst_a' }),
    );
    assert.equal(down.code, 'PROVIDER_UNAVAILABLE');
    assert.match(down.message, /无法连接百炼服务/);

    const boom = expectError(
      await host.invoke('submitVideo', { prompt: 'boom' }, { instanceId: 'inst_a' }),
    );
    assert.equal(boom.code, 'PROVIDER_UNAVAILABLE');
    assert.match(boom.message, /internal boom/);

    const noTask = expectError(
      await host.invoke('submitVideo', { prompt: 'no-task' }, { instanceId: 'inst_a' }),
    );
    assert.equal(noTask.code, 'PROVIDER_UNAVAILABLE');
    assert.match(noTask.message, /task_id/);
  } finally {
    await host.close();
  }
});

test('submitVideo：参数组合校验（非法值本地拒绝，零网络请求）', async () => {
  const host = await startHost();
  try {
    const cases = [
      [{ resolution: '2K' }, null, /resolution/],
      [{ duration: 1 }, null, /duration/],
      [{ duration: 46 }, null, /duration/],
      [{ duration: 2.5 }, null, /duration/],
      [{ ratio: '5:4' }, null, /ratio/],
      [{ resolution: '4K' }, null, /4K 仅支持 happywan-prime/],
      [{}, { dynamic_range: 'hdr' }, /dynamic_range=hdr/],
      [{}, { ratio: 'UHD' }, /ratio=UHD/],
      [{ resolution: '1280x720' }, null, /resolution/],
      [
        { images: ['https://a/1.png', 'https://a/2.png', 'https://a/3.png'] },
        null,
        /images 只支持/,
      ],
      [{}, { reference_task_type: 'bogus' }, /reference_task_type/],
      [{}, { model: 'bad model' }, /model/],
      [{}, { media: 'not-array' }, /media 必须是/],
      [{}, { media: [{ type: 'bogus', url: 'https://a/1.png' }] }, /media\[0\]\.type/],
      [{}, { media: [{ type: 'first_frame', url: 'https://a/1.png', extra: 1 }] }, /不支持的字段/],
      [{}, { media: [{ type: 'first_frame', url: '' }] }, /url 不能为空/],
      [
        {},
        {
          media: [
            { type: 'first_frame', url: 'https://a/1.png' },
            { type: 'reference_image', url: 'https://a/2.png' },
          ],
        },
        /混用/,
      ],
      [
        {},
        {
          reference_task_type: 'edit',
          media: [{ type: 'reference_image', url: 'https://a/1.png' }],
        },
        /至少需要 1 段 reference_video/,
      ],
      [
        {},
        {
          reference_task_type: 'extend',
          media: [
            { type: 'reference_video', url: 'https://a/1.mp4' },
            { type: 'reference_image', url: 'https://a/2.png' },
          ],
        },
        /仅支持 reference_video/,
      ],
      [{}, { reference_task_type: 'reference' }, /至少需要 1 个 reference_\*/],
      [
        {},
        {
          media: Array.from({ length: 11 }, (_, i) => ({
            type: 'reference_video',
            url: `https://a/${i}.mp4`,
          })),
        },
        /reference_video 最多 10 个/,
      ],
      [
        {},
        {
          media: [
            { type: 'first_frame', url: 'https://a/1.png' },
            { type: 'last_frame', url: 'https://a/2.png' },
            { type: 'last_frame', url: 'https://a/3.png' },
          ],
        },
        /last_frame 最多 1 个/,
      ],
    ];
    for (const [wireParams, entryOverrides, pattern] of cases) {
      const entryParams = { ...ENTRY_PARAMS, ...(entryOverrides ?? {}) };
      const frame = await host.invoke(
        'submitVideo',
        { prompt: '测试', ...wireParams },
        { instanceId: 'inst_a', params: entryParams },
      );
      const error = expectError(frame);
      assert.match(
        error.message,
        pattern,
        `case ${JSON.stringify({ wireParams, entryOverrides })} -> ${JSON.stringify(frame)}`,
      );
    }
    assert.equal(host.requests.length, 0, '非法参数不应发出网络请求');
  } finally {
    await host.close();
  }
});

test('submitVideo：合法高级参数（4K / HDR / UHD / 1080p 归一化、images 首尾帧、条目 media）', async () => {
  const host = await startHost({
    fetchHandler: () =>
      jsonResponse(200, { output: { task_id: 'task-adv', task_status: 'PENDING' } }),
  });
  try {
    const primeParams = {
      ...ENTRY_PARAMS,
      resolution: '4k',
      ratio: 'uhd',
      dynamic_range: 'hdr',
      duration: 10,
      audio: false,
      watermark: true,
      output_format: 'mov',
      return_last_frame: true,
    };
    const out = expectResult(
      await host.invoke(
        'submitVideo',
        { prompt: '高级参数' },
        { instanceId: 'inst_a', model: 'happywan-prime', params: primeParams },
      ),
    );
    assert.equal(out.taskId, 'task-adv');
    const first = host.requests[0];
    assert.deepEqual(first.body, {
      model: 'happywan-prime',
      input: { prompt: '高级参数' },
      parameters: {
        reference_task_type: 'auto',
        resolution: '4K',
        ratio: 'UHD',
        duration: 10,
        audio: false,
        output_format: 'mov',
        watermark: true,
        return_last_frame: true,
        dynamic_range: 'hdr',
      },
    });

    // 显式传参优先于条目 params；images 1 张 → first_frame，2 张 → first_frame + last_frame。
    expectResult(
      await host.invoke(
        'submitVideo',
        {
          prompt: '一图',
          resolution: '1080p',
          ratio: '16:9',
          duration: 8,
          images: ['https://a/first.png'],
        },
        { instanceId: 'inst_a' },
      ),
    );
    assert.deepEqual(host.requests[1].body.parameters, {
      reference_task_type: 'auto',
      resolution: '1080P',
      ratio: '16:9',
      duration: 8,
      audio: true,
      output_format: 'mp4',
      watermark: false,
      return_last_frame: false,
    });
    assert.deepEqual(host.requests[1].body.input.media, [
      { type: 'first_frame', url: 'https://a/first.png' },
    ]);

    expectResult(
      await host.invoke(
        'submitVideo',
        { prompt: '首尾帧', images: ['https://a/first.png', 'https://a/last.png'] },
        { instanceId: 'inst_a' },
      ),
    );
    assert.deepEqual(host.requests[2].body.input.media, [
      { type: 'first_frame', url: 'https://a/first.png' },
      { type: 'last_frame', url: 'https://a/last.png' },
    ]);

    // 条目 params.media 驱动参考生视频。
    expectResult(
      await host.invoke(
        'submitVideo',
        { prompt: '参考生视频' },
        {
          instanceId: 'inst_a',
          params: {
            ...ENTRY_PARAMS,
            reference_task_type: 'reference',
            media: [
              { type: 'reference_image', url: 'https://a/ref.png' },
              { type: 'reference_audio', url: 'https://a/ref.mp3' },
            ],
          },
        },
      ),
    );
    assert.deepEqual(host.requests[3].body.input.media, [
      { type: 'reference_image', url: 'https://a/ref.png' },
      { type: 'reference_audio', url: 'https://a/ref.mp3' },
    ]);
    assert.equal(host.requests[3].body.parameters.reference_task_type, 'reference');

    // 条目 params.model 可覆盖模型（如美国地域用 happywan-prime-us）。
    expectResult(
      await host.invoke(
        'submitVideo',
        { prompt: '覆盖模型' },
        { instanceId: 'inst_a', params: { ...ENTRY_PARAMS, model: 'happywan-prime-us' } },
      ),
    );
    assert.equal(host.requests[4].body.model, 'happywan-prime-us');

    // 未知条目参数键忽略。
    expectResult(
      await host.invoke(
        'submitVideo',
        { prompt: '未知键' },
        { instanceId: 'inst_a', params: { ...ENTRY_PARAMS, foo_bar: 'ignored', size: '1280x720' } },
      ),
    );
    assert.equal(host.requests[5].body.parameters.foo_bar, undefined);
  } finally {
    await host.close();
  }
});

test('submitVideo：edit / extend 自动满足官方约束（ratio=adaptive、duration=-1）并记录 warn 日志', async () => {
  const host = await startHost({
    fetchHandler: () =>
      jsonResponse(200, { output: { task_id: 'task-task', task_status: 'PENDING' } }),
  });
  try {
    expectResult(
      await host.invoke(
        'submitVideo',
        { prompt: '把画面改成黏土风格' },
        {
          instanceId: 'inst_a',
          params: {
            ...ENTRY_PARAMS,
            reference_task_type: 'edit',
            ratio: '16:9',
            duration: 5,
            media: [{ type: 'reference_video', url: 'https://a/in.mp4' }],
          },
        },
      ),
    );
    assert.equal(host.requests[0].body.parameters.ratio, 'adaptive');
    assert.equal(host.requests[0].body.parameters.duration, -1);
    assert.equal(host.requests[0].body.parameters.reference_task_type, 'edit');
    const logs = host.events().filter((e) => e.kind === 'log' && e.payload.level === 'warn');
    assert.ok(logs.some((e) => /duration/.test(e.payload.message)));
    assert.ok(logs.some((e) => /ratio/.test(e.payload.message)));

    expectResult(
      await host.invoke(
        'submitVideo',
        { prompt: '向后延长' },
        {
          instanceId: 'inst_a',
          params: {
            ...ENTRY_PARAMS,
            reference_task_type: 'extend',
            ratio: '9:16',
            duration: 5,
            media: [{ type: 'reference_video', url: 'https://a/in.mp4' }],
          },
        },
      ),
    );
    assert.equal(host.requests[1].body.parameters.ratio, 'adaptive');
    assert.equal(host.requests[1].body.parameters.duration, 5);
    assert.equal(host.requests[1].body.parameters.reference_task_type, 'extend');
  } finally {
    await host.close();
  }
});

test('videoStatus：PENDING / RUNNING / SUCCEEDED 映射与任务 URL、鉴权头', async () => {
  let call = 0;
  const host = await startHost({
    fetchHandler: (request) => {
      assert.equal(request.method, 'GET');
      assert.equal(request.headers['Authorization'], `Bearer ${DEFAULT_KEY}`);
      call += 1;
      if (call === 1)
        return jsonResponse(200, { output: { task_id: 'task-9', task_status: 'PENDING' } });
      if (call === 2)
        return jsonResponse(200, { output: { task_id: 'task-9', task_status: 'RUNNING' } });
      return jsonResponse(200, {
        output: {
          task_id: 'task-9',
          task_status: 'SUCCEEDED',
          video_url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/v.mp4',
        },
      });
    },
  });
  try {
    assert.deepEqual(
      expectResult(
        await host.invoke('videoStatus', { taskId: 'task-9' }, { instanceId: 'inst_a' }),
      ),
      { status: 'queued' },
    );
    assert.deepEqual(
      expectResult(
        await host.invoke('videoStatus', { taskId: 'task-9' }, { instanceId: 'inst_a' }),
      ),
      { status: 'running' },
    );
    assert.deepEqual(
      expectResult(
        await host.invoke('videoStatus', { taskId: 'task-9' }, { instanceId: 'inst_a' }),
      ),
      {
        status: 'succeeded',
        videoUrl: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/v.mp4',
      },
    );
    assert.equal(host.requests[0].url, `${TASK_URL}task-9`);
    assert.equal(host.requests[0].parsedUrl.search, '');
  } finally {
    await host.close();
  }
});

test('videoStatus：FAILED / CANCELED / UNKNOWN / 缺 video_url / 转义 taskId / HTTP 错误', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      const taskId = decodeURIComponent(request.parsedUrl.pathname.split('/').pop());
      if (taskId === 'failed') {
        return jsonResponse(200, {
          output: {
            task_id: 'failed',
            task_status: 'FAILED',
            code: 'InvalidParameter',
            message: 'bad ratio',
          },
        });
      }
      if (taskId === 'canceled') return jsonResponse(200, { output: { task_status: 'CANCELED' } });
      if (taskId === 'unknown') return jsonResponse(200, { output: { task_status: 'UNKNOWN' } });
      if (taskId === 'no-url') return jsonResponse(200, { output: { task_status: 'SUCCEEDED' } });
      if (taskId === 'weird')
        return jsonResponse(200, { output: { task_status: 'SOMETHING_NEW' } });
      if (taskId === 'empty') return jsonResponse(200, {});
      if (taskId === 'empty-output') return jsonResponse(200, { output: {} });
      if (taskId === 'empty-err')
        return jsonResponse(200, { code: 'InvalidParameter', message: 'task gone bad' });
      if (taskId === 't a/b?') return jsonResponse(200, { output: { task_status: 'PENDING' } });
      return jsonResponse(503, { code: 'ServiceUnavailable', message: 'try later' });
    },
  });
  try {
    const failed = expectResult(
      await host.invoke('videoStatus', { taskId: 'failed' }, { instanceId: 'inst_a' }),
    );
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /InvalidParameter.*bad ratio|bad ratio/);

    assert.equal(
      expectResult(
        await host.invoke('videoStatus', { taskId: 'canceled' }, { instanceId: 'inst_a' }),
      ).status,
      'failed',
    );
    assert.match(
      expectResult(
        await host.invoke('videoStatus', { taskId: 'unknown' }, { instanceId: 'inst_a' }),
      ).error,
      /24 小时/,
    );
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 'no-url' }, { instanceId: 'inst_a' }))
        .status,
      'failed',
    );
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 'weird' }, { instanceId: 'inst_a' }))
        .status,
      'failed',
    );

    // 200 空响应不直接判终态：视为瞬时异常返回 running 供下一次轮询重试。
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 'empty' }, { instanceId: 'inst_a' }))
        .status,
      'running',
    );
    assert.equal(
      expectResult(
        await host.invoke('videoStatus', { taskId: 'empty-output' }, { instanceId: 'inst_a' }),
      ).status,
      'running',
    );
    // 带错误信息的 200 空状态明确失败并给出原因。
    const emptyErr = expectResult(
      await host.invoke('videoStatus', { taskId: 'empty-err' }, { instanceId: 'inst_a' }),
    );
    assert.equal(emptyErr.status, 'failed');
    assert.match(emptyErr.error, /task gone bad/);

    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 't a/b?' }, { instanceId: 'inst_a' }))
        .status,
      'queued',
    );
    assert.ok(host.requests.at(-1).url.endsWith('/api/v1/tasks/t%20a%2Fb%3F'));

    const unavailable = expectError(
      await host.invoke('videoStatus', { taskId: 'boom' }, { instanceId: 'inst_a' }),
    );
    assert.equal(unavailable.code, 'PROVIDER_UNAVAILABLE');
    assert.match(unavailable.message, /try later/);
  } finally {
    await host.close();
  }
});

test('videoStatus：进度上报 queued → generating → downloading（按阶段去重）', async () => {
  const statuses = ['PENDING', 'RUNNING', 'SUCCEEDED'];
  let statusIndex = 0;
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        return jsonResponse(200, { output: { task_id: 'p1', task_status: 'PENDING' } });
      }
      const status = statuses[statusIndex++] ?? 'SUCCEEDED';
      return jsonResponse(200, {
        output: {
          task_status: status,
          ...(status === 'SUCCEEDED' ? { video_url: 'https://example.invalid/v.mp4' } : {}),
        },
      });
    },
  });
  try {
    expectResult(await host.invoke('submitVideo', { prompt: '进度' }, { instanceId: 'inst_a' }));
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    await sleep(1100);
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 'p1' }, { instanceId: 'inst_a' }))
        .status,
      'queued',
    );
    await sleep(1100);
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 'p1' }, { instanceId: 'inst_a' }))
        .status,
      'running',
    );
    await sleep(1100);
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 'p1' }, { instanceId: 'inst_a' }))
        .status,
      'succeeded',
    );

    const phases = host
      .events()
      .filter((e) => e.kind === 'progress')
      .map((e) => e.payload.phase);
    assert.deepEqual(phases, ['submitting', 'queued', 'generating', 'downloading']);

    // 重复轮询同一已成功任务：downloading 阶段走同一套去重，不重复上报。
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 'p1' }, { instanceId: 'inst_a' }))
        .status,
      'succeeded',
    );
    const phasesAgain = host
      .events()
      .filter((e) => e.kind === 'progress')
      .map((e) => e.payload.phase);
    assert.deepEqual(phasesAgain, ['submitting', 'queued', 'generating', 'downloading']);
  } finally {
    await host.close();
  }
});

test('多实例隔离：videoStatus / cancelVideo 按各自实例的 workspaceId / region / apiKey 访问', async () => {
  const host = await startHost({
    instances: [INST_A, INST_B],
    fetchHandler: (request) => {
      if (request.parsedUrl.pathname.endsWith('/cancel')) {
        return jsonResponse(200, { output: { task_id: 't' } });
      }
      return jsonResponse(200, { output: { task_id: 't', task_status: 'PENDING' } });
    },
  });
  try {
    assert.equal(
      expectResult(await host.invoke('videoStatus', { taskId: 't' }, { instanceId: 'inst_b' }))
        .status,
      'queued',
    );
    const cancel = await host.invoke('cancelVideo', { taskId: 't' }, { instanceId: 'inst_b' });
    assert.equal(cancel.type, 'result');

    assert.deepEqual(
      host.requests.map((r) => r.parsedUrl.host),
      ['ws-b.ap-southeast-1.maas.aliyuncs.com', 'ws-b.ap-southeast-1.maas.aliyuncs.com'],
    );
    assert.deepEqual(
      host.requests.map((r) => r.headers['Authorization']),
      ['Bearer sk-test-key-0002', 'Bearer sk-test-key-0002'],
    );
    assert.equal(host.requests[1].method, 'POST');
    assert.equal(host.requests[1].parsedUrl.pathname, '/api/v1/tasks/t/cancel');
  } finally {
    await host.close();
  }
});

test('cancelVideo：POST /tasks/{id}/cancel；仅 PENDING 可取消的 400 给出明确提示', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.parsedUrl.pathname.endsWith('/cancel-ok/cancel'))
        return jsonResponse(200, { output: { task_id: 'cancel-ok' } });
      if (request.parsedUrl.pathname.endsWith('/cancel-bad/cancel')) {
        return jsonResponse(400, {
          code: 'UnsupportedOperation',
          message: 'Failed to cancel the task, please confirm if the task is in PENDING status.',
        });
      }
      return jsonResponse(500, { code: 'InternalError', message: 'cancel boom' });
    },
  });
  try {
    const ok = await host.invoke('cancelVideo', { taskId: 'cancel-ok' }, { instanceId: 'inst_a' });
    assert.equal(ok.type, 'result');
    assert.equal(ok.output, null);
    assert.equal(host.requests[0].method, 'POST');
    assert.equal(host.requests[0].url, `${TASK_URL}cancel-ok/cancel`);
    assert.equal(host.requests[0].headers['Authorization'], `Bearer ${DEFAULT_KEY}`);

    const bad = expectError(
      await host.invoke('cancelVideo', { taskId: 'cancel-bad' }, { instanceId: 'inst_a' }),
    );
    assert.equal(bad.code, 'PROVIDER_UNAVAILABLE');
    assert.match(bad.message, /只能取消排队中/);

    const boom = expectError(
      await host.invoke('cancelVideo', { taskId: 'cancel-boom' }, { instanceId: 'inst_a' }),
    );
    assert.equal(boom.code, 'PROVIDER_UNAVAILABLE');
    assert.match(boom.message, /cancel boom/);

    const logs = host.events().filter((e) => e.kind === 'log');
    assert.ok(logs.some((e) => e.payload.message.includes('已取消')));
  } finally {
    await host.close();
  }
});

test('敏感信息：API Key 不出现在错误帧、日志事件与任何插件上行帧里', async () => {
  const secret = 'sk-super-secret-key-xyz-987654';
  const host = await startHost({
    instances: [
      {
        instanceId: 'inst_a',
        fields: { apiKey: secret, workspaceId: 'ws-a', region: 'cn-beijing' },
      },
    ],
    fetchHandler: (request) => {
      if (request.parsedUrl.pathname.includes('/cancel')) {
        return jsonResponse(400, {
          code: 'UnsupportedOperation',
          message: 'Failed to cancel the task, please confirm if the task is in PENDING status.',
        });
      }
      return jsonResponse(401, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' });
    },
  });
  try {
    expectError(
      await host.invoke(
        'submitVideo',
        { prompt: 'leak' },
        { instanceId: 'inst_a', credentials: { apiKey: secret } },
      ),
    );
    expectError(
      await host.invoke(
        'videoStatus',
        { taskId: 'x' },
        { instanceId: 'inst_a', credentials: { apiKey: secret } },
      ),
    );
    expectError(
      await host.invoke(
        'cancelVideo',
        { taskId: 'x' },
        { instanceId: 'inst_a', credentials: { apiKey: secret } },
      ),
    );
    const pluginFrames = host.outbound.filter((m) => m?.type !== 'host-api');
    assert.ok(pluginFrames.length > 0);
    const serialized = JSON.stringify(pluginFrames);
    assert.ok(!serialized.includes(secret), 'API key leaked in plugin event/error frames');
  } finally {
    await host.close();
  }
});

test('submitVideo：调用被取消（信号已中止 / 取消帧）不产生成功结果，并尽力取消已提交的远端任务', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.parsedUrl.pathname.endsWith('/cancel')) {
        return jsonResponse(200, { output: { task_id: 'task-cancel' } });
      }
      return new Promise((resolve) => {
        setTimeout(
          () =>
            resolve(
              jsonResponse(200, { output: { task_id: 'task-cancel', task_status: 'PENDING' } }),
            ),
          50,
        );
      });
    },
  });
  try {
    const call = host.invoke('submitVideo', { prompt: '会被取消' }, { instanceId: 'inst_a' });
    host.child.send({ type: 'cancel', callId: 'call_1' });
    const frame = await call;
    const error = expectError(frame);
    assert.equal(error.code, 'PROVIDER_UNAVAILABLE');
    assert.match(error.message, /取消/);
    // 提交已拿到 taskId 且调用被取消：应当向远端发一次 cancel 请求。
    const cancelRequests = host.requests.filter((r) => r.parsedUrl.pathname.endsWith('/cancel'));
    assert.equal(cancelRequests.length, 1);
    assert.equal(cancelRequests[0].method, 'POST');
    assert.equal(cancelRequests[0].url, `${TASK_URL}task-cancel/cancel`);
  } finally {
    await host.close();
  }
});

test('videoStatus：在途取消立即返回「调用已取消」，不返回旧状态', async () => {
  const host = await startHost({
    fetchHandler: () =>
      new Promise((resolve) => {
        setTimeout(
          () => resolve(jsonResponse(200, { output: { task_id: 'slow', task_status: 'RUNNING' } })),
          1000,
        );
      }),
  });
  try {
    const started = Date.now();
    const call = host.invoke('videoStatus', { taskId: 'slow' }, { instanceId: 'inst_a' });
    host.child.send({ type: 'cancel', callId: 'call_1' });
    const frame = await call;
    const elapsed = Date.now() - started;
    const error = expectError(frame);
    assert.equal(error.code, 'PROVIDER_UNAVAILABLE');
    assert.match(error.message, /取消/);
    assert.ok(elapsed < 500, `取消应立即返回，实际耗时 ${elapsed}ms`);
    // 等延迟响应落地后再关闭，避免宿主向已关闭的 IPC 通道发回帧。
    await new Promise((res) => setTimeout(res, 1100));
  } finally {
    await host.close();
  }
});
