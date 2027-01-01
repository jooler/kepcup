// Qwen-Image 文生图插件端到端测试：拉起真实构建产物 dist/main.js（fork IPC），
// 按 D125 协议发送 init / invoke / cancel / shutdown 帧，并在 host-api 通道上 mock
// DashScope 异步任务响应（不发起真实网络请求）。
//
// 运行：node --test plugins/dashscope-t2i/test/dashscope-t2i.test.mjs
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
const ENTRY_35 = manifest.contributions.capabilityModels.find(
  (entry) => entry.id === 'qwen-image-3-5',
);
const ENTRY_30 = manifest.contributions.capabilityModels.find(
  (entry) => entry.id === 'qwen-image-3',
);
if (ENTRY_35 === undefined || ENTRY_30 === undefined) {
  throw new Error('plugin.json 缺少 qwen-image-3-5 或 qwen-image-3 条目');
}

const DEFAULT_KEY = 'sk-test-key-0001';
const INST_A = { instanceId: 'inst_a', fields: { apiKey: DEFAULT_KEY } };
const INST_B = { instanceId: 'inst_b', fields: { apiKey: 'sk-test-key-0002' } };
const SUBMIT_URL =
  'https://dashscope.aliyuncs.com/api/v1/services/aigc/image-generation/generation';
const TASK_PREFIX = 'https://dashscope.aliyuncs.com/api/v1/tasks/';

function jsonResponse(status, body) {
  return { status, body: JSON.stringify(body) };
}

function succeeded(imageUrl) {
  return jsonResponse(200, {
    output: {
      task_id: 't',
      task_status: 'SUCCEEDED',
      choices: [{ message: { content: [{ image: imageUrl }] } }],
    },
  });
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
            entryId: ctx.entryId ?? ENTRY_35.id,
            model: ctx.model ?? ENTRY_35.model,
            locale: 'zh-CN',
            credentials: ctx.credentials ?? {
              apiKey:
                instances.find((instance) => instance.instanceId === ctx.instanceId)?.fields
                  ?.apiKey ?? DEFAULT_KEY,
            },
            params: ctx.params ?? ENTRY_35.params,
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

test('Qwen-Image 3.5：默认条目参数提交异步任务（含参考图）并轮询取回图片', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        return jsonResponse(200, { output: { task_id: 'task-35', task_status: 'PENDING' } });
      }
      return succeeded('https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/35.png');
    },
  });
  try {
    const output = expectResult(
      await host.invoke(
        'generateImage',
        { prompt: '把背景改成暖色', images: ['https://a/ref.png'] },
        { instanceId: 'inst_a' },
      ),
    );
    assert.deepEqual(output, {
      images: [{ url: 'https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/35.png' }],
    });

    assert.equal(host.requests.length, 2);
    const submit = host.requests[0];
    assert.equal(submit.url, SUBMIT_URL);
    assert.equal(submit.method, 'POST');
    assert.equal(submit.headers['Authorization'], `Bearer ${DEFAULT_KEY}`);
    assert.equal(submit.headers['Content-Type'], 'application/json');
    assert.equal(submit.headers['X-DashScope-Async'], 'enable');
    assert.equal(submit.timeoutMs, 30_000);
    assert.deepEqual(submit.body, {
      model: 'qwen-image-3.5',
      input: {
        messages: [
          {
            role: 'user',
            content: [{ image: 'https://a/ref.png' }, { text: '把背景改成暖色' }],
          },
        ],
      },
      parameters: {
        size: '1024*1024',
        n: 1,
        prompt_extend: true,
        prompt_extend_mode: 'agent',
        enable_thinking: true,
        watermark: false,
      },
    });
    assert.equal(submit.body.parameters.negative_prompt, undefined);

    const poll = host.requests[1];
    assert.equal(poll.method, 'GET');
    assert.equal(poll.url, `${TASK_PREFIX}task-35`);

    const phases = host
      .events()
      .filter((e) => e.kind === 'progress')
      .map((e) => e.payload.phase);
    assert.equal(phases[0], 'submitting');
    assert.ok(phases.includes('queued'));
    assert.equal(phases.at(-1), 'downloading');
  } finally {
    await host.close();
  }
});

test('Qwen-Image 3.0 旧条目：保留负向提示词，不发送 3.5 专属参数', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        return jsonResponse(200, { output: { task_id: 'task-30' } });
      }
      return succeeded('https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/30.png');
    },
  });
  try {
    const output = expectResult(
      await host.invoke(
        'generateImage',
        { prompt: '一只猫', negativePrompt: '模糊' },
        {
          instanceId: 'inst_a',
          entryId: ENTRY_30.id,
          model: ENTRY_30.model,
          params: ENTRY_30.params,
        },
      ),
    );
    assert.deepEqual(output, {
      images: [{ url: 'https://dashscope-result-sz.oss-cn-shenzhen.aliyuncs.com/30.png' }],
    });
    const submit = host.requests[0];
    assert.equal(submit.body.model, 'qwen-image-3.0');
    assert.deepEqual(submit.body.parameters, {
      size: '1024*1024',
      n: 1,
      prompt_extend: true,
      watermark: false,
      negative_prompt: '模糊',
    });
    assert.equal(submit.body.parameters.prompt_extend_mode, undefined);
    assert.equal(submit.body.parameters.enable_thinking, undefined);
    assert.equal(submit.body.parameters.force_rgba, undefined);
    assert.equal(submit.body.parameters.consistent_edit, undefined);
  } finally {
    await host.close();
  }
});

test('Qwen-Image 3.5：强制 RGBA、direct 改写生效；negative_prompt 被忽略并记 warn', async () => {
  const host = await startHost({
    fetchHandler: () => jsonResponse(400, { code: 'InvalidParameter', message: 'fake stop' }),
  });
  try {
    const frame = await host.invoke(
      'generateImage',
      { prompt: '透明底图标', images: ['https://a/logo.png'], negativePrompt: '模糊' },
      {
        instanceId: 'inst_a',
        params: {
          ...ENTRY_35.params,
          prompt_extend_mode: 'direct',
          force_rgba: true,
          size: '1024x1024',
        },
      },
    );
    expectError(frame);
    const submit = host.requests[0];
    assert.deepEqual(submit.body.parameters, {
      size: '1024*1024',
      n: 1,
      prompt_extend: true,
      prompt_extend_mode: 'direct',
      enable_thinking: true,
      watermark: false,
      force_rgba: true,
    });
    assert.equal(submit.body.parameters.negative_prompt, undefined);
    const warns = host
      .events()
      .filter((e) => e.kind === 'log' && e.payload.level === 'warn')
      .map((e) => e.payload.message);
    assert.ok(warns.some((message) => /negative_prompt/.test(message)));
  } finally {
    await host.close();
  }
});

test('generateImage：n>1 聚合全部 choices，跳过 finish_reason 非 stop 的项', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        return jsonResponse(200, { output: { task_id: 'task-multi' } });
      }
      return jsonResponse(200, {
        output: {
          task_status: 'SUCCEEDED',
          choices: [
            {
              finish_reason: 'stop',
              message: { content: [{ image: 'https://a/1.png' }, { image: 'https://a/2.png' }] },
            },
            {
              finish_reason: 'content_filter',
              message: { content: [{ image: 'https://a/filtered.png' }] },
            },
            { message: { content: [{ image: 'https://a/3.png' }] } },
          ],
        },
      });
    },
  });
  try {
    const output = expectResult(
      await host.invoke('generateImage', { prompt: '组图', n: 2 }, { instanceId: 'inst_a' }),
    );
    assert.deepEqual(output, {
      images: [{ url: 'https://a/1.png' }, { url: 'https://a/2.png' }, { url: 'https://a/3.png' }],
    });
  } finally {
    await host.close();
  }
});

test('generateImage：negative_prompt 仅 3.0 系列下发，2.1 等其它模型忽略并记 warn', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        return jsonResponse(200, { output: { task_id: 'task-21' } });
      }
      return succeeded('https://a/21.png');
    },
  });
  try {
    expectResult(
      await host.invoke(
        'generateImage',
        { prompt: '一只猫', negativePrompt: '模糊' },
        { instanceId: 'inst_a', model: 'qwen-image-2.1-pro' },
      ),
    );
    const submit = host.requests[0];
    assert.equal(submit.body.model, 'qwen-image-2.1-pro');
    assert.equal(submit.body.parameters.negative_prompt, undefined);
    const warns = host
      .events()
      .filter((e) => e.kind === 'log' && e.payload.level === 'warn')
      .map((e) => e.payload.message);
    assert.ok(warns.some((message) => /negative_prompt/.test(message)));
  } finally {
    await host.close();
  }
});

test('generateImage：3.5 条目传 consistent_edit / force_rgba 为 false 时不下发', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        return jsonResponse(200, { output: { task_id: 'task-false' } });
      }
      return succeeded('https://a/false.png');
    },
  });
  try {
    expectResult(
      await host.invoke(
        'generateImage',
        { prompt: 'x' },
        {
          instanceId: 'inst_a',
          params: { ...ENTRY_35.params, consistent_edit: false, force_rgba: false },
        },
      ),
    );
    const submit = host.requests[0];
    assert.equal(submit.body.parameters.consistent_edit, undefined);
    assert.equal(submit.body.parameters.force_rgba, undefined);
  } finally {
    await host.close();
  }
});

test('generateImage：非法参数本地拒绝且零网络请求', async () => {
  const host = await startHost();
  try {
    const cases35 = [
      [{ prompt: 'x', n: 7 }, null, /n 只能是 1–6/],
      [{ prompt: 'x', size: '256*256' }, null, /超出范围/],
      [{ prompt: 'x', size: '4096*4096' }, null, /超出范围/],
      [{ prompt: 'x', size: '3000*300' }, null, /宽高比/],
      [{ prompt: 'x', size: 'big' }, null, /格式不合法/],
      [{ prompt: 'x', seed: -1 }, null, /seed/],
      [{ prompt: 'x', seed: 2147483648 }, null, /seed/],
      [{ prompt: 'x' }, { consistent_edit: true }, /需要至少 1 张参考图/],
      [
        { prompt: 'x', images: ['https://a/1.png'] },
        { consistent_edit: true, force_rgba: true },
        /互斥/,
      ],
      [
        { prompt: 'x', images: Array.from({ length: 11 }, (_, i) => `https://a/${i}.png`) },
        null,
        /参考图最多 10 张/,
      ],
      [{ prompt: 'x' }, { prompt_extend_mode: 'bogus' }, /prompt_extend_mode/],
    ];
    for (const [wireParams, entryOverrides, pattern] of cases35) {
      const frame = await host.invoke('generateImage', wireParams, {
        instanceId: 'inst_a',
        params: { ...ENTRY_35.params, ...(entryOverrides ?? {}) },
      });
      const error = expectError(frame);
      assert.match(
        error.message,
        pattern,
        `3.5 case ${JSON.stringify({ wireParams, entryOverrides })} -> ${JSON.stringify(frame)}`,
      );
    }

    const cases30 = [
      [
        { prompt: 'x', images: ['https://a/1.png'] },
        { force_rgba: true },
        /force_rgba（透明背景输出）仅 Qwen-Image 3.5 支持/,
      ],
      [{ prompt: 'x' }, { force_rgba: true }, /force_rgba（透明背景输出）仅 Qwen-Image 3.5 支持/],
      [{ prompt: 'x' }, { force_rgba: false }, /force_rgba（透明背景输出）仅 Qwen-Image 3.5 支持/],
      [
        { prompt: 'x' },
        { consistent_edit: false },
        /consistent_edit（持续编辑）仅 Qwen-Image 3.5 支持/,
      ],
      [
        { prompt: 'x', images: Array.from({ length: 4 }, (_, i) => `https://a/${i}.png`) },
        null,
        /参考图最多 3 张/,
      ],
      [
        { prompt: 'x', images: ['https://a/1.png'] },
        { prompt_extend_mode: 'agent' },
        /prompt_extend_mode=agent/,
      ],
    ];
    for (const [wireParams, entryOverrides, pattern] of cases30) {
      const frame = await host.invoke('generateImage', wireParams, {
        instanceId: 'inst_a',
        entryId: ENTRY_30.id,
        model: ENTRY_30.model,
        params: { ...ENTRY_30.params, ...(entryOverrides ?? {}) },
      });
      const error = expectError(frame);
      assert.match(
        error.message,
        pattern,
        `3.0 case ${JSON.stringify({ wireParams, entryOverrides })} -> ${JSON.stringify(frame)}`,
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
    assert.equal(host.requests.length, 0);
  } finally {
    await host.close();
  }
});

test('generateImage：提交阶段 HTTP / 网络错误映射与 API Key 脱敏', async () => {
  const secret = 'sk-super-secret-key-xyz-987654';
  const host = await startHost({
    instances: [{ instanceId: 'inst_a', fields: { apiKey: secret } }],
    fetchHandler: (request) => {
      const prompt = request.body?.input?.messages?.[0]?.content?.at(-1)?.text ?? '';
      if (prompt === 'auth')
        return jsonResponse(401, {
          code: 'InvalidApiKey',
          message: `Invalid API-key provided: ${secret}`,
        });
      if (prompt === 'quota')
        return jsonResponse(402, { code: 'Arrearage', message: '账户已欠费' });
      if (prompt === 'rate')
        return jsonResponse(429, {
          code: 'Throttling.RateQuota',
          message: 'Requests rate limit exceeded',
        });
      if (prompt === 'param')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Invalid size' });
      if (prompt === 'exceeds')
        return jsonResponse(400, {
          code: 'InvalidParameter',
          message: 'prompt exceeds 4500 tokens',
        });
      if (prompt === 'auth-400')
        return jsonResponse(400, { code: 'InvalidApiKey', message: 'Invalid API-key provided.' });
      if (prompt === 'quota-403')
        return jsonResponse(403, { code: 'Arrearage', message: 'account arrears' });
      if (prompt === 'rate-quota')
        return jsonResponse(429, { code: 'QuotaExhausted', message: 'quota exceeded' });
      if (prompt === 'url')
        return jsonResponse(400, {
          code: 'InvalidParameter',
          message: 'url error, please check url!',
        });
      if (prompt === 'model-not')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Model not exist' });
      if (prompt === 'model-cannot')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'model cannot be used' });
      if (prompt === 'cross-boundary') {
        // Key 跨第 800 字符边界：先脱敏再截断，不能残留 Key 前缀。
        return jsonResponse(400, {
          code: 'InvalidParameter',
          message: `${'x'.repeat(795)}${secret}tail`,
        });
      }
      if (prompt === 'short-key')
        return jsonResponse(400, { code: 'InvalidParameter', message: 'Invalid size: key12*1024' });
      if (prompt === 'no-task') return jsonResponse(200, { output: { task_status: 'PENDING' } });
      if (prompt === 'net-denied')
        return Object.assign(new Error('host network denied'), { code: 'PLUGIN_NETWORK_DENIED' });
      if (prompt === 'net-down') return new Error('connect ECONNREFUSED');
      return jsonResponse(500, { code: 'InternalError', message: 'internal boom' });
    },
  });
  try {
    const call = (prompt) => host.invoke('generateImage', { prompt }, { instanceId: 'inst_a' });

    const auth = expectError(await call('auth'));
    assert.equal(auth.code, 'PROVIDER_AUTH_FAILED');
    assert.ok(!auth.message.includes(secret));
    assert.match(auth.message, /\[REDACTED\]/);
    const pluginFrames = host.outbound.filter((m) => m?.type !== 'host-api');
    assert.ok(!JSON.stringify(pluginFrames).includes(secret), 'API key leaked in plugin frames');

    assert.equal(expectError(await call('quota')).code, 'PROVIDER_QUOTA');
    assert.equal(expectError(await call('rate')).code, 'PROVIDER_RATE_LIMITED');

    const param = expectError(await call('param'));
    assert.equal(param.code, 'PROVIDER_UNAVAILABLE');
    assert.match(param.message, /Invalid size/);

    const exceeds = expectError(await call('exceeds'));
    assert.equal(exceeds.code, 'PROVIDER_UNAVAILABLE');
    assert.match(exceeds.message, /exceeds 4500 tokens/);
    assert.doesNotMatch(exceeds.message, /额度不足/);

    assert.equal(expectError(await call('auth-400')).code, 'PROVIDER_AUTH_FAILED');
    assert.equal(expectError(await call('quota-403')).code, 'PROVIDER_QUOTA');
    assert.equal(expectError(await call('rate-quota')).code, 'PROVIDER_QUOTA');

    const url = expectError(await call('url'));
    assert.equal(url.code, 'PROVIDER_UNAVAILABLE');
    assert.match(url.message, /qwen-image-3\.5/);

    const modelNot = expectError(await call('model-not'));
    assert.equal(modelNot.code, 'PROVIDER_UNAVAILABLE');
    assert.match(modelNot.message, /可用模型：qwen-image-3\.5/);
    // 词边界：cannot 里的 not 不应触发「可用模型」后缀。
    const modelCannot = expectError(await call('model-cannot'));
    assert.equal(modelCannot.code, 'PROVIDER_UNAVAILABLE');
    assert.doesNotMatch(modelCannot.message, /可用模型/);

    const cross = expectError(await call('cross-boundary'));
    assert.equal(cross.code, 'PROVIDER_UNAVAILABLE');
    assert.ok(!cross.message.includes(secret.slice(0, 8)), 'Key 前缀不得残留在错误文案里');
    assert.ok(!cross.message.includes(secret));
    // 脱敏标记本身被第 800 字符截断（只剩 `[REDA`），但 Key 已不在文案里。
    assert.match(cross.message, /\[REDA/);

    const shortKey = expectError(
      await host.invoke(
        'generateImage',
        { prompt: 'short-key' },
        { instanceId: 'inst_a', credentials: { apiKey: 'key12' } },
      ),
    );
    assert.equal(shortKey.code, 'PROVIDER_UNAVAILABLE');
    assert.match(shortKey.message, /Invalid size: key12\*1024/);
    assert.doesNotMatch(shortKey.message, /\[REDACTED\]/);

    const noTask = expectError(await call('no-task'));
    assert.equal(noTask.code, 'PROVIDER_UNAVAILABLE');
    assert.match(noTask.message, /task_id/);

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

test('generateImage：轮询 FAILED 映射为错误；任务缺图片地址报错', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        const prompt = request.body?.input?.messages?.[0]?.content?.at(-1)?.text ?? '';
        return jsonResponse(200, { output: { task_id: prompt === 'failed' ? 'tf' : 'tempty' } });
      }
      if (request.parsedUrl.pathname.endsWith('/tf')) {
        return jsonResponse(200, {
          output: {
            task_status: 'FAILED',
            code: 'InvalidParameter',
            message: 'bad prompt',
          },
        });
      }
      return jsonResponse(200, {
        output: { task_status: 'SUCCEEDED', choices: [{ message: { content: [] } }] },
      });
    },
  });
  try {
    const failed = expectError(
      await host.invoke('generateImage', { prompt: 'failed' }, { instanceId: 'inst_a' }),
    );
    assert.equal(failed.code, 'PROVIDER_UNAVAILABLE');
    assert.match(failed.message, /bad prompt/);

    const empty = expectError(
      await host.invoke('generateImage', { prompt: 'empty' }, { instanceId: 'inst_a' }),
    );
    assert.equal(empty.code, 'PROVIDER_UNAVAILABLE');
    assert.match(empty.message, /未返回图片地址/);
  } finally {
    await host.close();
  }
});

test('多实例隔离：不同实例按各自的 API Key 鉴权', async () => {
  const host = await startHost({
    instances: [INST_A, INST_B],
    fetchHandler: (request) => {
      const prompt = request.body?.input?.messages?.[0]?.content?.at(-1)?.text ?? '';
      return prompt === 'a'
        ? jsonResponse(401, { code: 'InvalidApiKey', message: 'no' })
        : jsonResponse(402, { code: 'Arrearage', message: 'no' });
    },
  });
  try {
    expectError(await host.invoke('generateImage', { prompt: 'a' }, { instanceId: 'inst_a' }));
    expectError(await host.invoke('generateImage', { prompt: 'b' }, { instanceId: 'inst_b' }));
    assert.deepEqual(
      host.requests.map((r) => r.headers['Authorization']),
      ['Bearer sk-test-key-0001', 'Bearer sk-test-key-0002'],
    );
  } finally {
    await host.close();
  }
});

test('generateImage：在途提交请求可立即取消（raceAbort）', async () => {
  const host = await startHost({
    // 永不应答：验证取消与在途 host.net.fetch 竞速，而不是等响应。
    fetchHandler: () => new Promise(() => {}),
  });
  try {
    const call = host.invoke('generateImage', { prompt: '慢提交' }, { instanceId: 'inst_a' });
    const deadline = Date.now() + 3000;
    while (host.requests.length === 0 && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 10));
    }
    assert.equal(host.requests.length, 1, '提交请求应已发出');
    const started = Date.now();
    host.child.send({ type: 'cancel', callId: 'call_1' });
    const error = expectError(await call);
    const elapsed = Date.now() - started;
    assert.equal(error.code, 'PROVIDER_UNAVAILABLE');
    assert.match(error.message, /取消/);
    assert.ok(elapsed < 500, `取消应立即返回，实际耗时 ${elapsed}ms`);
  } finally {
    await host.close();
  }
});

test('generateImage：取消后尽快返回「调用已取消」', async () => {
  const host = await startHost({
    fetchHandler: (request) => {
      if (request.method === 'POST') {
        return jsonResponse(200, { output: { task_id: 'tc' } });
      }
      return jsonResponse(200, { output: { task_status: 'PENDING' } });
    },
  });
  try {
    const started = Date.now();
    const call = host.invoke('generateImage', { prompt: '取消' }, { instanceId: 'inst_a' });
    await new Promise((res) => setTimeout(res, 150));
    host.child.send({ type: 'cancel', callId: 'call_1' });
    const frame = await call;
    const elapsed = Date.now() - started;
    const error = expectError(frame);
    assert.equal(error.code, 'PROVIDER_UNAVAILABLE');
    assert.match(error.message, /取消/);
    assert.ok(elapsed < 2000, `取消应立即返回，实际耗时 ${elapsed}ms`);
  } finally {
    await host.close();
  }
});
