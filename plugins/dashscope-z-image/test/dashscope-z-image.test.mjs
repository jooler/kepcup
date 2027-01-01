// Z-Image Turbo 文生图插件端到端测试：拉起真实构建产物 dist/main.js（fork IPC），
// 按 D125 协议发送 init / invoke / cancel / shutdown 帧，并在 host-api 通道上 mock
// DashScope 响应（不发起真实网络请求）。
//
// 运行：node --test plugins/dashscope-z-image/test/dashscope-z-image.test.mjs
import { fork, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(pluginDir, '..', '..');
const entryFile = path.join(pluginDir, 'dist', 'main.js');
const manifest = JSON.parse(readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
const ENTRY = manifest.contributions.capabilityModels[0];
const ENTRY_PARAMS = ENTRY.params;

const DEFAULT_KEY = 'sk-test-key-0001';
const INST_A = { instanceId: 'inst_a', fields: { apiKey: DEFAULT_KEY } };
const INST_B = { instanceId: 'inst_b', fields: { apiKey: 'sk-test-key-0002' } };
const SYNC_URL =
  'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

function jsonResponse(status, body) {
  return { status, body: JSON.stringify(body) };
}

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
            entryId: ctx.entryId ?? ENTRY.id,
            model: ctx.model ?? ENTRY.model,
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

test('generateImage：默认条目参数走同步 multimodal-generation 端点并返回图片 URL', async () => {
  const host = await startHost({
    fetchHandler: () =>
      jsonResponse(200, {
        output: {
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: [
                  { image: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.png' },
                  { text: '一只橘猫' },
                ],
              },
            },
          ],
        },
        request_id: 'req-1',
      }),
  });
  try {
    const output = expectResult(
      await host.invoke(
        'generateImage',
        { prompt: '一只在窗台上的橘猫' },
        { instanceId: 'inst_a' },
      ),
    );
    assert.deepEqual(output, {
      images: [{ url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/a.png' }],
    });
    assert.equal(host.requests.length, 1);
    const request = host.requests[0];
    assert.equal(request.url, SYNC_URL);
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['Authorization'], `Bearer ${DEFAULT_KEY}`);
    assert.equal(request.headers['Content-Type'], 'application/json');
    assert.equal(request.headers['X-DashScope-Async'], undefined);
    assert.equal(request.timeoutMs, 240_000);
    assert.deepEqual(request.body, {
      model: 'z-image-turbo',
      input: {
        messages: [{ role: 'user', content: [{ text: '一只在窗台上的橘猫' }] }],
      },
      parameters: { size: '1024*1024', prompt_extend: false },
    });

    const phases = host
      .events()
      .filter((e) => e.kind === 'progress')
      .map((e) => e.payload.phase);
    assert.equal(phases[0], 'submitting');
  } finally {
    await host.close();
  }
});

test('generateImage：seed / prompt_extend / size（x 归一为 *）与 n=1；未知条目参数忽略', async () => {
  const host = await startHost({
    fetchHandler: () =>
      jsonResponse(200, {
        output: {
          choices: [
            {
              message: {
                content: [{ image: 'https://example.invalid/b.png' }],
              },
            },
          ],
        },
      }),
  });
  try {
    expectResult(
      await host.invoke(
        'generateImage',
        { prompt: '高级参数', seed: 42, n: 1 },
        {
          instanceId: 'inst_a',
          params: {
            ...ENTRY_PARAMS,
            size: '1280x720',
            prompt_extend: true,
            seed: 42,
            unknown_key: 'ignored',
            steps: 8,
          },
        },
      ),
    );
    assert.deepEqual(host.requests[0].body, {
      model: 'z-image-turbo',
      input: { messages: [{ role: 'user', content: [{ text: '高级参数' }] }] },
      parameters: { size: '1280*720', prompt_extend: true, seed: 42 },
    });

    // 条目 params.model 可覆盖模型（同格式校验）。
    expectResult(
      await host.invoke(
        'generateImage',
        { prompt: '覆盖模型' },
        { instanceId: 'inst_a', params: { ...ENTRY_PARAMS, model: 'z-image-turbo' } },
      ),
    );
    assert.equal(host.requests[1].body.model, 'z-image-turbo');
  } finally {
    await host.close();
  }
});

test('generateImage：choices 聚合返回全部图片并跳过 finish_reason 非 stop 的项', async () => {
  const host = await startHost({
    fetchHandler: () =>
      jsonResponse(200, {
        output: {
          choices: [
            {
              finish_reason: 'content_filter',
              message: { content: [{ image: 'https://example.invalid/filtered.png' }] },
            },
            {
              finish_reason: 'stop',
              message: {
                content: [
                  { image: 'https://example.invalid/1.png' },
                  { image: 'https://example.invalid/2.png' },
                ],
              },
            },
          ],
        },
      }),
  });
  try {
    const output = expectResult(
      await host.invoke('generateImage', { prompt: '组图' }, { instanceId: 'inst_a' }),
    );
    assert.deepEqual(output, {
      images: [{ url: 'https://example.invalid/1.png' }, { url: 'https://example.invalid/2.png' }],
    });
  } finally {
    await host.close();
  }
});

test('generateImage：非法参数本地拒绝且零网络请求', async () => {
  const host = await startHost();
  try {
    const cases = [
      [{ prompt: 'x', images: ['https://a/1.png'] }, null, /仅支持文生图/],
      [{ prompt: 'x', n: 2 }, null, /固定生成 1 张/],
      [{ prompt: 'x', negativePrompt: '模糊' }, null, /不支持负向提示词/],
      [{ prompt: 'x', size: '256*256' }, null, /超出范围/],
      [{ prompt: 'x', size: '4096*4096' }, null, /超出范围/],
      [{ prompt: 'x', size: 'big' }, null, /格式不合法/],
      [{ prompt: 'x', seed: -1 }, null, /seed/],
      [{ prompt: 'x', seed: 2147483648 }, null, /seed/],
      [{ prompt: 'x' }, { model: 'bad model' }, /model/],
      [{ prompt: 'x' }, { size: '1024*0' }, /正整数/],
    ];
    for (const [wireParams, entryOverrides, pattern] of cases) {
      const frame = await host.invoke('generateImage', wireParams, {
        instanceId: 'inst_a',
        params: { ...ENTRY_PARAMS, ...(entryOverrides ?? {}) },
      });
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

test('generateImage：缺 API Key 给出补配提示且零请求', async () => {
  const host = await startHost();
  try {
    const error = expectError(
      await host.invoke(
        'generateImage',
        { prompt: 'x' },
        { instanceId: 'inst_a', credentials: {} },
      ),
    );
    assert.equal(error.code, 'PROVIDER_AUTH_FAILED');
    assert.match(error.message, /API Key 未配置/);
    assert.match(error.message, /Z-Image Turbo 文生图/);
    assert.equal(host.requests.length, 0);
  } finally {
    await host.close();
  }
});

test('generateImage：HTTP / 网络错误映射（401/402/403/429/400/500/网络失败）', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      const prompt = request.body?.input?.messages?.[0]?.content?.[0]?.text ?? '';
      if (prompt === 'auth')
        return jsonResponse(401, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' });
      if (prompt === 'quota')
        return jsonResponse(402, { code: 'Arrearage', message: '账户已欠费' });
      if (prompt === 'rate')
        return jsonResponse(429, {
          code: 'Throttling.RateQuota',
          message: 'Requests rate limit exceeded',
        });
      if (prompt === 'param')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Invalid size: 9999*9999' });
      if (prompt === 'exceeds')
        return jsonResponse(400, {
          code: 'InvalidParameter',
          message: 'prompt exceeds 800 characters',
        });
      if (prompt === 'auth-400')
        return jsonResponse(400, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' });
      if (prompt === 'quota-403')
        return jsonResponse(403, { code: 'Arrearage', message: 'account arrears' });
      if (prompt === 'rate-quota')
        return jsonResponse(429, { code: 'QuotaExhausted', message: 'quota exceeded' });
      if (prompt === 'model')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Model not exist' });
      if (prompt === 'model-cannot')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'model cannot be used' });
      if (prompt === 'cross-boundary')
        return jsonResponse(400, {
          code: 'InvalidParameter',
          message: `${'x'.repeat(795)}${'sk-zimage-secret-key-123456'}tail`,
        });
      if (prompt === 'short-key')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Invalid size: key12*1024' });
      if (prompt === 'no-image')
        return jsonResponse(200, { output: { choices: [{ message: { content: [] } }] } });
      if (prompt === 'biz-200')
        return jsonResponse(200, {
          code: 'DataInspectionFailed',
          message: 'input data may contain inappropriate content',
        });
      if (prompt === 'net-denied')
        return Object.assign(new Error('host network denied'), { code: 'PLUGIN_NETWORK_DENIED' });
      if (prompt === 'net-down') return new Error('connect ECONNREFUSED');
      return jsonResponse(500, { code: 'InternalError', message: 'internal boom' });
    },
  });
  try {
    const call = (prompt, credentials) =>
      host.invoke('generateImage', { prompt }, { instanceId: 'inst_a', credentials });

    assert.equal(expectError(await call('auth')).code, 'PROVIDER_AUTH_FAILED');
    assert.equal(expectError(await call('quota')).code, 'PROVIDER_QUOTA');
    assert.equal(expectError(await call('rate')).code, 'PROVIDER_RATE_LIMITED');

    const param = expectError(await call('param'));
    assert.equal(param.code, 'PROVIDER_UNAVAILABLE');
    assert.match(param.message, /Invalid size: 9999\*9999/);

    // 400 参数提示含 exceeds 泛词不得被误判成账户额度不足。
    const exceeds = expectError(await call('exceeds'));
    assert.equal(exceeds.code, 'PROVIDER_UNAVAILABLE');
    assert.match(exceeds.message, /exceeds 800 characters/);
    assert.doesNotMatch(exceeds.message, /额度不足/);

    const auth400 = expectError(await call('auth-400'));
    assert.equal(auth400.code, 'PROVIDER_AUTH_FAILED');
    assert.match(auth400.message, /鉴权失败/);

    assert.equal(expectError(await call('quota-403')).code, 'PROVIDER_QUOTA');
    assert.equal(expectError(await call('rate-quota')).code, 'PROVIDER_QUOTA');

    const model = expectError(await call('model'));
    assert.equal(model.code, 'PROVIDER_UNAVAILABLE');
    assert.match(model.message, /z-image-turbo/);

    // 词边界：cannot 里的 not 不应触发「可用模型」后缀。
    const modelCannot = expectError(await call('model-cannot'));
    assert.equal(modelCannot.code, 'PROVIDER_UNAVAILABLE');
    assert.doesNotMatch(modelCannot.message, /可用模型/);

    // Key 跨第 800 字符边界：先脱敏再截断，不能残留 Key 前缀。
    const cross = expectError(
      await call('cross-boundary', { apiKey: 'sk-zimage-secret-key-123456' }),
    );
    assert.equal(cross.code, 'PROVIDER_UNAVAILABLE');
    assert.ok(!cross.message.includes('sk-zimage'));
    // 脱敏标记本身被第 800 字符截断（只剩 `[REDA`），但 Key 已不在文案里。
    assert.match(cross.message, /\[REDA/);

    // 少于 8 字符的 Key 不做替换，避免误伤正常文案。
    const shortKey = expectError(await call('short-key', { apiKey: 'key12' }));
    assert.equal(shortKey.code, 'PROVIDER_UNAVAILABLE');
    assert.match(shortKey.message, /Invalid size: key12\*1024/);
    assert.doesNotMatch(shortKey.message, /\[REDACTED\]/);

    const noImage = expectError(await call('no-image'));
    assert.equal(noImage.code, 'PROVIDER_UNAVAILABLE');
    assert.match(noImage.message, /未返回图片地址/);

    const biz200 = expectError(await call('biz-200'));
    assert.equal(biz200.code, 'PROVIDER_UNAVAILABLE');
    assert.match(biz200.message, /DataInspectionFailed|inappropriate/);

    const denied = expectError(await call('net-denied'));
    assert.equal(denied.code, 'PROVIDER_UNAVAILABLE');
    assert.match(denied.message, /白名单/);

    const down = expectError(await call('net-down'));
    assert.equal(down.code, 'PROVIDER_UNAVAILABLE');
    assert.match(down.message, /无法连接百炼服务/);

    const boom = expectError(await call('boom'));
    assert.equal(boom.code, 'PROVIDER_UNAVAILABLE');
    assert.match(boom.message, /internal boom/);
  } finally {
    await host.close();
  }
});

test('多实例隔离：不同实例按各自的 API Key 鉴权', async () => {
  const host = await startHost({
    instances: [INST_A, INST_B],
    fetchHandler: () =>
      jsonResponse(200, {
        output: {
          choices: [{ message: { content: [{ image: 'https://example.invalid/x.png' }] } }],
        },
      }),
  });
  try {
    expectResult(await host.invoke('generateImage', { prompt: 'a' }, { instanceId: 'inst_a' }));
    expectResult(await host.invoke('generateImage', { prompt: 'b' }, { instanceId: 'inst_b' }));
    assert.deepEqual(
      host.requests.map((r) => r.headers['Authorization']),
      ['Bearer sk-test-key-0001', 'Bearer sk-test-key-0002'],
    );
  } finally {
    await host.close();
  }
});

test('敏感信息：API Key 不出现在错误帧（含上游回显 Key 时）与任何插件上行帧里', async () => {
  const secret = 'sk-super-secret-key-xyz-987654';
  const host = await startHost({
    instances: [{ instanceId: 'inst_a', fields: { apiKey: secret } }],
    fetchHandler: () =>
      jsonResponse(401, {
        code: 'InvalidApiKey',
        message: `Invalid API-key provided: ${secret}`,
      }),
  });
  try {
    const error = expectError(
      await host.invoke('generateImage', { prompt: 'leak' }, { instanceId: 'inst_a' }),
    );
    assert.equal(error.code, 'PROVIDER_AUTH_FAILED');
    assert.ok(!error.message.includes(secret));
    assert.match(error.message, /\[REDACTED\]/);

    const pluginFrames = host.outbound.filter((m) => m?.type !== 'host-api');
    assert.ok(pluginFrames.length > 0);
    assert.ok(!JSON.stringify(pluginFrames).includes(secret), 'API key leaked in plugin frames');
  } finally {
    await host.close();
  }
});

test('generateImage：在途取消立即返回「调用已取消」', async () => {
  const host = await startHost({
    fetchHandler: () =>
      new Promise((resolve) => {
        setTimeout(
          () =>
            resolve(
              jsonResponse(200, {
                output: {
                  choices: [
                    { message: { content: [{ image: 'https://example.invalid/slow.png' }] } },
                  ],
                },
              }),
            ),
          1000,
        );
      }),
  });
  try {
    const started = Date.now();
    const call = host.invoke('generateImage', { prompt: '慢请求' }, { instanceId: 'inst_a' });
    host.child.send({ type: 'cancel', callId: 'call_1' });
    const frame = await call;
    const elapsed = Date.now() - started;
    const error = expectError(frame);
    assert.equal(error.code, 'PROVIDER_UNAVAILABLE');
    assert.match(error.message, /取消/);
    assert.ok(elapsed < 500, `取消应立即返回，实际耗时 ${elapsed}ms`);
    await new Promise((res) => setTimeout(res, 1100));
  } finally {
    await host.close();
  }
});
