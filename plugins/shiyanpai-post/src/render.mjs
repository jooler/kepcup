/**
 * 长文页面图渲染：把一页 HTML 交给 KepCup 桌面端的应用内置渲染桥（Electron 离屏窗口
 * 截图）出 PNG。与海报生成插件（plugins/poster-generator/src/lib/render.mjs）同一套机制：
 *
 *   plugin 本地静态服务（127.0.0.1，随机路径）──POST /render──▶ 隐藏 BrowserWindow
 *                                                              │ captureScreenshot
 *                                                              ▼
 *                                                             PNG base64
 *
 * 插件自己不拉起 Chrome、也不要浏览器路径：渲染桥地址与 32 字节令牌由桌面端写在
 * `{KEPCUP_HOME:-~/.kepcup}/runtime/poster-render-bridge.json`（0600）。渲染桥的会话
 * 只允许访问本机回环页面，所以页面必须是自包含的（系统字体、无外链资源）。
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ToolError } from './lib.mjs';

/** 渲染桥描述文件（桌面端写入）；`SHIYANPAI_RENDER_BRIDGE_FILE` 可覆盖（测试 / 联调）。 */
export function defaultRenderBridgeFile(env = process.env) {
  const override = String(env.SHIYANPAI_RENDER_BRIDGE_FILE ?? '').trim();
  if (override !== '') return override;
  const home = String(env.KEPCUP_HOME ?? '').trim() || path.join(os.homedir(), '.kepcup');
  return path.join(home, 'runtime', 'poster-render-bridge.json');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 取消信号中止一律转成 ToolError：调用方取消是 CANCELLED，预算超时保留原 TIMEOUT。 */
function abortError(signal) {
  if (signal?.reason instanceof ToolError) return signal.reason;
  return new ToolError('CANCELLED', '操作已取消。');
}

/** @param {string} raw */
function isLoopbackBridgeUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:') return false;
    if (url.username !== '' || url.password !== '') return false;
    const host = url.hostname.toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

/** @param {Buffer} buffer */
function pngSize(buffer) {
  if (
    buffer.length < 24 ||
    buffer[0] !== 0x89 ||
    buffer.subarray(1, 4).toString('ascii') !== 'PNG' ||
    buffer.subarray(12, 16).toString('ascii') !== 'IHDR'
  ) {
    return null;
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * 找渲染桥描述文件（桌面端可能刚启动，稍等重试）。返回 `{ ok, url, token }` 或 `{ ok:false, error }`。
 * @param {{ bridgeFile?: string, timeoutMs?: number }} [options]
 */
export async function discoverRenderBridge(options = {}) {
  const bridgeFile = options.bridgeFile ?? defaultRenderBridgeFile();
  const timeoutMs = options.timeoutMs ?? 3_000;
  const started = Date.now();
  /** @type {string | undefined} */
  let last;
  for (;;) {
    let raw;
    try {
      raw = await readFile(bridgeFile, 'utf8');
    } catch (error) {
      last = error?.code === 'ENOENT' ? '渲染桥尚未就绪' : `读取渲染桥失败：${error.message}`;
      if (Date.now() - started >= timeoutMs) break;
      await sleep(200);
      continue;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed.version !== 1)
        return { ok: false, error: '渲染桥版本不兼容，请升级/重启 KepCup 桌面端' };
      const url = typeof parsed.url === 'string' ? parsed.url : '';
      const token = typeof parsed.token === 'string' ? parsed.token : '';
      if (!isLoopbackBridgeUrl(url)) return { ok: false, error: '渲染桥地址不是本机回环地址' };
      if (token.length < 32) return { ok: false, error: '渲染桥凭据无效' };
      return { ok: true, url, token };
    } catch {
      last = '渲染桥描述文件不是合法 JSON';
      if (Date.now() - started >= timeoutMs) break;
      await sleep(200);
    }
  }
  return {
    ok: false,
    error: `${last || '渲染桥不可用'}（${bridgeFile}）。请确认 KepCup 桌面端正在运行且版本包含「应用内置浏览器渲染」。`,
  };
}

/**
 * 在 127.0.0.1 起一个一次性静态服务，只提供这一页 HTML（随机路径 + Host 校验）。
 * @param {string} html
 * @param {string} token
 * @returns {Promise<{ url: string, close: () => Promise<void> }>}
 */
function startStaticServer(html, token) {
  return new Promise((resolve, reject) => {
    let port = 0;
    const prefix = `/${token}`;
    const server = createServer((request, response) => {
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405).end();
        return;
      }
      if (request.headers.host !== `127.0.0.1:${port}`) {
        response.writeHead(403).end();
        return;
      }
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://127.0.0.1').pathname);
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (pathname !== `${prefix}/` && pathname !== `${prefix}/index.html`) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
      });
      if (request.method === 'HEAD') response.end();
      else response.end(html);
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('无法分配本机端口'));
        return;
      }
      port = address.port;
      resolve({
        url: `http://127.0.0.1:${port}${prefix}/`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

/**
 * 渲染一页 HTML 为 PNG。
 *
 * 长文页面图目前**逐页串行**调用本函数：桌面端渲染桥是单个隐藏 BrowserWindow 的
 * 应用内置浏览器，并发渲染能力未经实测，保守串行避免互相抢占；若以后要做并发，
 * 必须是可开关且失败回退串行的实现。
 *
 * @param {{
 *   html: string,
 *   width: number,
 *   height: number,
 *   scale?: number,
 *   timeoutMs?: number,
 *   minTimeoutMs?: number,
 *   bridgeFile?: string,
 *   signal?: AbortSignal,
 * }} input
 * @returns {Promise<{ png: Buffer, width: number, height: number, warnings: string[] }>}
 */
export async function renderHtmlToPng(input) {
  if (input.signal?.aborted) throw abortError(input.signal);
  const scale = Math.min(3, Math.max(1, Math.round(Number(input.scale) || 1)));
  // minTimeoutMs 默认 10s（防误传过小值）；测试可注入更小下限来验证超时分支。
  const minTimeoutMs = Math.max(
    0,
    Math.min(10_000, Math.round(Number(input.minTimeoutMs ?? 10_000) || 0)),
  );
  const timeoutMs = Math.min(
    120_000,
    Math.max(minTimeoutMs, Math.round(Number(input.timeoutMs) || 30_000)),
  );
  // 桥侧渲染超时之外再留一点网络宽限（默认 15s；测试注入小超时时按比例缩小）。
  const graceMs = Math.min(15_000, timeoutMs);
  const bridge = await discoverRenderBridge({ bridgeFile: input.bridgeFile });
  if (!bridge.ok) {
    throw new ToolError(
      'RENDER_UNAVAILABLE',
      `长文页面图需要 KepCup 桌面端的应用渲染桥来渲染，但${bridge.error}。` +
        '请确认 KepCup 桌面端正在运行后重试；也可以改为直接传 images（已上传好的页面图 / 图片 URL）发组图帖。',
    );
  }
  const token = randomBytes(16).toString('hex');
  const server = await startStaticServer(input.html, token);
  try {
    let response;
    try {
      response = await fetch(bridge.url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${bridge.token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          url: server.url,
          width: input.width,
          height: input.height,
          scale,
          timeoutMs,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs + graceMs),
      });
    } catch (error) {
      if (input.signal?.aborted) throw abortError(input.signal);
      if (
        error instanceof Error &&
        (error.name === 'TimeoutError' || error.name === 'AbortError')
      ) {
        throw new ToolError(
          'RENDER_FAILED',
          `应用渲染桥在 ${timeoutMs} ms 内没有返回（渲染超时）。请确认桌面端正在运行且未被其它渲染任务占用。`,
        );
      }
      throw new ToolError(
        'RENDER_FAILED',
        `连接应用渲染桥失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let body;
    try {
      body = await response.json();
    } catch {
      throw new ToolError('RENDER_FAILED', `渲染桥返回了非 JSON 响应（HTTP ${response.status}）`);
    }
    if (!response.ok || body?.ok !== true) {
      throw new ToolError(
        'RENDER_FAILED',
        `应用渲染桥失败：${body?.error ?? `HTTP ${response.status}`}`,
      );
    }
    if (typeof body.data !== 'string' || body.data === '') {
      throw new ToolError('RENDER_FAILED', '渲染桥返回空图片');
    }
    const png = Buffer.from(body.data, 'base64');
    const size = pngSize(png);
    if (size === null) throw new ToolError('RENDER_FAILED', '渲染桥返回的不是有效 PNG');
    if (input.signal?.aborted) throw abortError(input.signal);
    const warnings = Array.isArray(body.warnings) ? body.warnings.map(String) : [];
    if (size.width !== input.width * scale || size.height !== input.height * scale) {
      warnings.push(
        `截图尺寸 ${size.width}×${size.height} 与预期 ${input.width * scale}×${input.height * scale} 不一致，图片仍可用。`,
      );
    }
    return { png, width: size.width, height: size.height, warnings };
  } finally {
    await server.close();
  }
}
