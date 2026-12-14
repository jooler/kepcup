import { randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import path from 'node:path';
import { BrowserWindow, session } from 'electron';
import {
  RENDER_BRIDGE_PATH,
  RENDER_BRIDGE_VERSION,
  isExpectedRequestHost,
  isLoopbackHttpUrl,
  renderBridgeDescriptorPath,
} from './render-bridge-policy';

/**
 * Desktop render bridge for local plugins (poster generator).
 *
 * A plugin cannot drive Electron directly: MCPB servers are ordinary Node
 * processes. This bridge gives them the app's own Chromium without exposing
 * Chrome's debugging port or asking the user to install a browser:
 *
 *   plugin static server (127.0.0.1) ──POST /render──▶ hidden BrowserWindow
 *                                                        │ CDP captureScreenshot
 *                                                        ▼
 *                                                     PNG base64
 *
 * Security envelope: loopback bind only, a per-process 32-byte token written
 * to a 0600 descriptor under the data home, exact Host check, JSON body cap,
 * loopback-only page URLs, a dedicated in-memory session that denies
 * non-loopback requests, and a hard render deadline.
 */

const MAX_BODY_BYTES = 64 * 1024;
/**
 * Hard render deadline, and the fallback when a request omits a usable
 * timeout. The poster plugin asks for 5 minutes so a slow page with many
 * bundled fonts is not cut off mid-render; the deadline still bounds how long
 * a hung hidden window may live.
 */
const MAX_TIMEOUT_MS = 300_000;
const MAX_SIDE = 8192;
const MAX_OUTPUT_SIDE = 8_192;
const MAX_OUTPUT_PIXELS = 32_000_000;
const FONT_WAIT_MS = 20_000;

/**
 * Only this origin may be fetched while a render is active. The bridge
 * serializes renders, so one module-level slot is enough; set immediately
 * before navigation and cleared in the window's finally block.
 */
let allowedRenderOrigin = '';
/** The one in-flight hidden window (queue serializes renders). */
let activeRenderWindow: BrowserWindow | null = null;
/** Set by close(); prevents queued work from creating a window during quit. */
let renderBridgeClosed = false;

/** Is this URL the active render origin? Only that origin may fetch or navigate. */
function isAllowedRenderUrl(raw: string): boolean {
  try {
    return (
      isLoopbackHttpUrl(raw) &&
      allowedRenderOrigin !== '' &&
      new URL(raw).origin === allowedRenderOrigin
    );
  } catch {
    return false;
  }
}

interface RenderRequest {
  url: string;
  width: number;
  height: number;
  scale: number;
  timeoutMs: number;
}

interface RenderResponse {
  ok: true;
  data: string;
  width: number;
  height: number;
  warnings: string[];
}

export interface RenderBridgeLogger {
  warn(message: string, detail?: unknown): void;
}

function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) return false;
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function tokenMatches(expected: string, actual: string | undefined): boolean {
  if (actual === undefined) return false;
  const got = Buffer.from(actual);
  const want = Buffer.from(`Bearer ${expected}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

function pngSize(buffer: Buffer): { width: number; height: number } | null {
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

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let size = 0;
    const chunks: Buffer[] = [];
    const finish = (error: Error | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      if (error !== null) reject(error);
      else resolve(value);
    };
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        finish(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        finish(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', (error) => finish(error));
    req.on('aborted', () => finish(new Error('请求已中断')));
    req.on('close', () => {
      if (!req.complete) finish(new Error('请求已中断'));
    });
  });
}

function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function parseRenderRequest(raw: unknown): RenderRequest {
  if (raw === null || typeof raw !== 'object') throw new Error('请求体必须是对象');
  const body = raw as Record<string, unknown>;
  const url = typeof body['url'] === 'string' ? body['url'] : '';
  if (!isLoopbackHttpUrl(url)) {
    throw new Error('url 必须是本机回环 http 地址（插件静态服务器）');
  }
  const width = body['width'];
  const height = body['height'];
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    (width as number) < 120 ||
    (height as number) < 120 ||
    (width as number) > MAX_SIDE ||
    (height as number) > MAX_SIDE
  ) {
    throw new Error(`width / height 必须是 120–${MAX_SIDE} 的整数`);
  }
  const rawScale = body['scale'];
  const scale = Number.isInteger(rawScale) ? Math.min(3, Math.max(1, rawScale as number)) : 1;
  const rawTimeout = body['timeoutMs'];
  const timeoutMs = Number.isFinite(rawTimeout)
    ? Math.min(MAX_TIMEOUT_MS, Math.max(5_000, Math.round(rawTimeout as number)))
    : MAX_TIMEOUT_MS;
  if (
    (width as number) * scale > MAX_OUTPUT_SIDE ||
    (height as number) * scale > MAX_OUTPUT_SIDE ||
    (width as number) * (height as number) * scale * scale > MAX_OUTPUT_PIXELS
  ) {
    throw new Error(
      `输出像素超过 ${MAX_OUTPUT_SIDE}px 边长 / ${MAX_OUTPUT_PIXELS / 1_000_000}MP 上限（宽高 × 倍率）`,
    );
  }
  return { url, width: width as number, height: height as number, scale, timeoutMs };
}

/**
 * Render one loopback page in a hidden BrowserWindow. Each call owns its
 * window and debugger session; the bridge serializes calls.
 */
async function renderPage(input: RenderRequest): Promise<RenderResponse> {
  if (renderBridgeClosed) throw new Error('渲染桥已关闭');
  const warnings: string[] = [];
  const win = new BrowserWindow({
    show: false,
    paintWhenInitiallyHidden: true,
    width: input.width,
    height: input.height,
    useContentSize: true,
    webPreferences: {
      session: session.fromPartition('poster-render', { cache: false }),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
      disableDialogs: true,
    },
  });
  activeRenderWindow = win;
  if (renderBridgeClosed) {
    win.destroy();
    throw new Error('渲染桥已关闭');
  }
  const wc = win.webContents;
  let attached = false;
  let timer: NodeJS.Timeout | null = null;

  try {
    allowedRenderOrigin = new URL(input.url).origin;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(`渲染超时（${Math.round(input.timeoutMs / 1000)} 秒）`));
      }, input.timeoutMs);
      timer.unref?.();
    });
    const work = (async (): Promise<RenderResponse> => {
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));
      wc.on('will-navigate', (event, target) => {
        if (target !== 'about:blank' && !isAllowedRenderUrl(target)) event.preventDefault();
      });
      wc.on('will-prevent-unload', (event) => event.preventDefault());
      try {
        wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      } catch {
        // Older Electron builds may not expose the WebRTC policy API.
      }
      await wc.loadURL('about:blank');
      wc.debugger.attach('1.3');
      attached = true;
      await wc.debugger.sendCommand('Page.enable');
      await wc.debugger.sendCommand('Runtime.enable');
      await wc.debugger.sendCommand('Emulation.setDeviceMetricsOverride', {
        width: input.width,
        height: input.height,
        deviceScaleFactor: input.scale,
        mobile: false,
      });
      await wc.loadURL(input.url);
      let fontTimer: NodeJS.Timeout | null = null;
      const fontsReady = await Promise.race([
        wc.executeJavaScript('document.fonts.ready.then(() => true)', true),
        new Promise<boolean>((resolve) => {
          fontTimer = setTimeout(() => resolve(false), FONT_WAIT_MS);
          fontTimer.unref?.();
        }),
      ]);
      if (fontTimer !== null) clearTimeout(fontTimer);
      if (fontsReady !== true) warnings.push('网页字体未在 20 秒内全部加载，已按当前状态截图。');
      const shot = await wc.debugger.sendCommand('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: false,
        fromSurface: true,
      });
      const data = typeof shot?.['data'] === 'string' ? (shot['data'] as string) : '';
      if (data === '') throw new Error('截图返回空数据');
      const bytes = Buffer.from(data, 'base64');
      if (bytes.length > 64 * 1024 * 1024) throw new Error('截图超过 64MB 上限');
      const size = pngSize(bytes);
      if (size === null) throw new Error('截图不是有效 PNG');
      return {
        ok: true,
        data,
        width: size.width,
        height: size.height,
        warnings,
      };
    })();
    return await Promise.race([work, deadline]);
  } finally {
    if (activeRenderWindow === win) activeRenderWindow = null;
    allowedRenderOrigin = '';
    if (timer !== null) clearTimeout(timer);
    if (attached) {
      try {
        wc.debugger.detach();
      } catch {
        // Window is already gone; nothing to detach.
      }
    }
    if (!win.isDestroyed()) win.destroy();
  }
}

export class RenderBridge {
  readonly #env: NodeJS.ProcessEnv;
  readonly #logger: RenderBridgeLogger;
  #server: Server | null = null;
  #token = '';
  #url = '';
  #port = 0;
  #queue: Promise<unknown> = Promise.resolve();
  #pending = 0;

  constructor(options: { env?: NodeJS.ProcessEnv; logger?: RenderBridgeLogger } = {}) {
    this.#env = options.env ?? process.env;
    this.#logger = options.logger ?? {
      warn: (message, detail) => console.warn(`[render-bridge] ${message}`, detail ?? ''),
    };
  }

  get url(): string {
    return this.#url;
  }

  async start(): Promise<void> {
    if (this.#server !== null) return;
    this.#token = randomBytes(32).toString('hex');
    renderBridgeClosed = false;
    const renderSession = session.fromPartition('poster-render', { cache: false });
    renderSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    renderSession.setPermissionCheckHandler(() => false);
    renderSession.setDevicePermissionHandler(() => false);
    renderSession.on('will-download', (event) => event.preventDefault());
    renderSession.webRequest.onBeforeRequest((details, callback) => {
      const url = details.url;
      if (
        url.startsWith('data:') ||
        url.startsWith('blob:') ||
        url.startsWith('about:')
      ) {
        callback({});
        return;
      }
      callback({ cancel: !isAllowedRenderUrl(url) });
    });

    const server = createServer((req, res) => {
      void this.#handle(req, res).catch((error) => {
        this.#logger.warn('render bridge request failed', error);
        if (!res.headersSent) {
          reply(res, 500, { ok: false, error: 'internal error' });
        } else {
          res.end();
        }
      });
    });
    server.on('error', (error) => this.#logger.warn('render bridge server error', error));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      this.#server = server;
      const address = server.address();
      if (address === null || typeof address === 'string') {
        throw new Error('渲染桥监听端口不可用');
      }
      if (renderBridgeClosed) throw new Error('渲染桥已关闭');
      this.#port = address.port;
      this.#url = `http://127.0.0.1:${this.#port}${RENDER_BRIDGE_PATH}`;
      if (renderBridgeClosed) throw new Error('渲染桥已关闭');
      await this.#writeDescriptor();
    } catch (error) {
      this.#server = null;
      this.#url = '';
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    const server = this.#server;
    this.#server = null;
    this.#url = '';
    this.#port = 0;
    this.#token = '';
    allowedRenderOrigin = '';
    renderBridgeClosed = true;
    if (activeRenderWindow !== null && !activeRenderWindow.isDestroyed()) {
      activeRenderWindow.destroy();
    }
    activeRenderWindow = null;
    const descriptor = renderBridgeDescriptorPath(this.#env);
    try {
      const raw = JSON.parse(await readFile(descriptor, 'utf8')) as { pid?: unknown };
      if (raw.pid === process.pid) await rm(descriptor, { force: true });
    } catch {
      // Missing/invalid descriptor: nothing to clean.
    }
    if (server !== null) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  async #writeDescriptor(): Promise<void> {
    const descriptor = renderBridgeDescriptorPath(this.#env);
    const dir = path.dirname(descriptor);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const dirInfo = await lstat(dir).catch(() => null);
    if (dirInfo === null || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
      throw new Error('渲染桥运行目录不安全');
    }
    await chmod(dir, 0o700).catch(() => {});
    const payload = `${JSON.stringify(
      {
        version: RENDER_BRIDGE_VERSION,
        url: this.#url,
        token: this.#token,
        pid: process.pid,
        startedAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`;
    const tmp = `${descriptor}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, payload, { mode: 0o600, flag: 'wx' });
      await chmod(tmp, 0o600).catch(() => {});
      // Replace any stale descriptor; rm also removes a planted symlink
      // instead of following it.
      await rm(descriptor, { force: true });
      await rename(tmp, descriptor);
      await chmod(descriptor, 0o600).catch(() => {});
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST' || req.url !== RENDER_BRIDGE_PATH) {
      reply(res, 404, { ok: false, error: 'not found' });
      return;
    }
    if (!isExpectedRequestHost(req.headers.host, this.#port)) {
      reply(res, 403, { ok: false, error: 'forbidden host' });
      return;
    }
    if (!isLoopbackAddress(req.socket.remoteAddress)) {
      reply(res, 403, { ok: false, error: 'forbidden address' });
      return;
    }
    if (!tokenMatches(this.#token, req.headers.authorization)) {
      reply(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }
    if (renderBridgeClosed) {
      reply(res, 503, { ok: false, error: 'rendering bridge closed' });
      return;
    }
    let input: RenderRequest;
    try {
      input = parseRenderRequest(await readJson(req));
    } catch (error) {
      reply(res, 400, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    try {
      const result = await this.#enqueue(() => renderPage(input));
      reply(res, 200, result);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#logger.warn('render failed', message);
      reply(res, 500, { ok: false, error: message });
    }
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    if (renderBridgeClosed) return Promise.reject(new Error('渲染桥已关闭'));
    if (this.#pending >= 8) return Promise.reject(new Error('渲染队列已满，请稍后重试'));
    this.#pending++;
    const run = this.#queue.then(fn, fn);
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.#pending--;
    });
  }
}
