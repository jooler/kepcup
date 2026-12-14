/**
 * HTML → PNG through the desktop app's render bridge.
 *
 * The plugin never launches Chrome and never asks for a browser path: the
 * KepCup main process hosts a loopback-only endpoint that renders the page in
 * a hidden Electron BrowserWindow and returns a PNG (see the app's
 * render-bridge.ts). The plugin only starts a local static server for the
 * document + bundled fonts, then posts the URL + metrics.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFile as readFileCb } from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';
import { buildRenderHtml } from './fonts.js';

export { buildRenderHtml };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Per-render wall clock budget (font wait + screenshot). Five minutes: a large
 * page with many bundled fonts can be slow on a cold cache, and the caller
 * (tools.js) prefers waiting over failing the poster mid-generation.
 *
 * It is deliberately both the default when the caller omits a timeout and the
 * cap for a larger request; `tools.js` imports this same value so the plugin
 * and its tool definition cannot drift.
 */
export const RENDER_TIMEOUT_MS = 300_000;
/**
 * A deadline below this can only cut a real render mid-flight; finite requests
 * are clamped up instead of failing. Values that are not finite numbers fall
 * back to {@link RENDER_TIMEOUT_MS}.
 */
const RENDER_TIMEOUT_MIN_MS = 10_000;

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

/**
 * Find the desktop render bridge. The app may still be starting when the MCP
 * server handles its first tool call, so wait briefly for the descriptor.
 */
export async function discoverRenderBridge(timeoutMs = 5_000) {
  const started = Date.now();
  let last;
  while (true) {
    let raw;
    try {
      raw = await readFile(config.renderBridgeFile, 'utf8');
    } catch (error) {
      last = error?.code === 'ENOENT' ? '渲染桥尚未就绪' : `读取渲染桥失败：${error.message}`;
      if (Date.now() - started >= timeoutMs) break;
      await sleep(250);
      continue;
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed.version !== 1) return { ok: false, error: '渲染桥版本不兼容，请升级/重启桌面端' };
      const url = typeof parsed.url === 'string' ? parsed.url : '';
      const token = typeof parsed.token === 'string' ? parsed.token : '';
      if (!isLoopbackBridgeUrl(url)) return { ok: false, error: '渲染桥地址不是本机回环地址' };
      if (token.length < 32) return { ok: false, error: '渲染桥凭据无效' };
      if (typeof parsed.pid === 'number') {
        try {
          process.kill(parsed.pid, 0);
        } catch (error) {
          if (error?.code === 'ESRCH') {
            last = '渲染桥进程已退出';
            if (Date.now() - started >= timeoutMs) break;
            await sleep(250);
            continue;
          }
          // EPERM on some platforms still means the process exists.
        }
      }
      return { ok: true, url, token, pid: parsed.pid ?? null };
    } catch {
      last = '渲染桥描述文件不是合法 JSON';
      if (Date.now() - started >= timeoutMs) break;
      await sleep(250);
    }
  }
  return {
    ok: false,
    error:
      `${last || '渲染桥不可用'}。请确认 KepCup 桌面端正在运行，且当前版本包含「应用内置浏览器渲染」能力（插件不再使用系统 Chrome）。`,
  };
}

const MIME = {
  '.woff2': 'font/woff2',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

function isInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/** Serve the document plus bundled font files from an unguessable 127.0.0.1 path. */
function startStaticServer(html, token) {
  return new Promise((resolve, reject) => {
    let port = 0;
    const prefix = `/${token}`;
    const server = createServer((req, res) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405).end();
        return;
      }
      if (req.headers.host !== `127.0.0.1:${port}`) {
        res.writeHead(403).end();
        return;
      }
      let pathname;
      try {
        pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
      } catch {
        res.writeHead(400).end();
        return;
      }
      if (pathname === `${prefix}/` || pathname === `${prefix}/index.html`) {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
        });
        if (req.method === 'HEAD') res.end();
        else res.end(html);
        return;
      }
      if (!pathname.startsWith(`${prefix}/fonts/file/fonts/`)) {
        res.writeHead(404).end();
        return;
      }
      const relative = pathname.slice(`${prefix}/fonts/file/fonts/`.length);
      const file = path.resolve(config.assetsDir, ...relative.split('/'));
      if (!isInside(config.assetsDir, file)) {
        res.writeHead(403).end();
        return;
      }
      readFileCb(file, (error, bytes) => {
        if (error !== null) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200, {
          'content-type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream',
          'cache-control': 'no-store',
          'content-length': bytes.length,
        });
        if (req.method === 'HEAD') res.end();
        else res.end(bytes);
      });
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
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

async function postRender(bridge, payload, timeoutMs) {
  let res;
  try {
    res = await fetch(bridge.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridge.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs + 5_000),
    });
  } catch (error) {
    return {
      ok: false,
      error: `连接应用渲染桥失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let body;
  try {
    body = await res.json();
  } catch {
    return { ok: false, error: `渲染桥返回了非 JSON 响应（HTTP ${res.status}）` };
  }
  if (!res.ok || body?.ok !== true) {
    return { ok: false, error: `应用渲染桥失败：${body?.error ?? `HTTP ${res.status}`}` };
  }
  if (typeof body.data !== 'string' || body.data === '') {
    return { ok: false, error: '渲染桥返回空图片' };
  }
  const png = Buffer.from(body.data, 'base64');
  const size = pngSize(png);
  if (size === null) return { ok: false, error: '渲染桥返回的不是有效 PNG' };
  return {
    ok: true,
    png,
    width: size.width,
    height: size.height,
    warnings: Array.isArray(body.warnings) ? body.warnings : [],
  };
}

/**
 * @param {object} input
 * @param {string} input.html normalized document
 * @param {number} input.width
 * @param {number} input.height
 * @param {number} [input.scale]
 * @param {number} [input.timeoutMs] 渲染时限（毫秒），默认 300 秒（5 分钟）；有限数字夹取到 10–300 秒，非数字按默认
 */
export async function renderPoster(input) {
  const width = input.width;
  const height = input.height;
  const scale = Math.min(3, Math.max(1, Math.round(Number(input.scale) || 1)));
  const requestedTimeout = input.timeoutMs;
  const timeoutMs =
    typeof requestedTimeout === 'number' && Number.isFinite(requestedTimeout)
      ? Math.min(RENDER_TIMEOUT_MS, Math.max(RENDER_TIMEOUT_MIN_MS, Math.round(requestedTimeout)))
      : RENDER_TIMEOUT_MS;
  const warnings = [];

  const bridge = await discoverRenderBridge();
  if (!bridge.ok) return { ok: false, warnings, error: bridge.error };

  const token = randomBytes(16).toString('hex');
  let prepared;
  try {
    prepared = await buildRenderHtml(input.html, { urlPrefix: `/${token}/` });
  } catch (error) {
    return {
      ok: false,
      warnings,
      error: `字体资源不可用：${error instanceof Error ? error.message : String(error)}。请重新安装插件。`,
    };
  }

  let server = null;
  try {
    server = await startStaticServer(prepared.html, token);
    let result = await postRender(
      bridge,
      { url: server.url, width, height, scale, timeoutMs },
      timeoutMs,
    );
    if (!result.ok && result.error.includes('连接应用渲染桥失败')) {
      const retry = await discoverRenderBridge(1_500);
      if (retry.ok) {
        result = await postRender(
          retry,
          { url: server.url, width, height, scale, timeoutMs },
          timeoutMs,
        );
      }
    }
    if (!result.ok) return { ok: false, warnings, error: result.error };
    warnings.push(...result.warnings);
    if (result.width !== width * scale || result.height !== height * scale) {
      warnings.push(
        `截图尺寸 ${result.width}×${result.height} 与预期 ${width * scale}×${height * scale} 不一致（浏览器版本差异），图片仍可用。`,
      );
    }
    return {
      ok: true,
      png: result.png,
      width: result.width,
      height: result.height,
      warnings,
      renderer: 'electron',
      fontIds: prepared.fontIds,
      renderHtml: prepared.html,
    };
  } catch (error) {
    return {
      ok: false,
      warnings,
      error: `渲染失败：${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    if (server !== null) await server.close();
  }
}
