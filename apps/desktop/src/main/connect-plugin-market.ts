import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  ConnectApiError,
  ConnectClient,
  ConnectNetworkError,
  PLUGIN_PACKAGE_MAX_BYTES,
  type ConnectSchema,
} from '@kepcup/shared';
import { connectRpcError, type IpcRegistrar } from './connect-account';
import {
  uploadReadmeMedia,
  type ReadmeMediaUploadInput,
  type ReadmeMediaUploadResult,
} from './readme-media-upload';

/**
 * 扩展中心「我的」tab 的 Connect 用户端点客户端（设计 72 §3.2 / §7 第 2、5 条）。
 *
 * - 复用现有 Connect 账号机制：Bearer token 只在主进程持有（`ConnectAccount.mainProcessAccessToken`），
 *   401 时刷新一次重试；返回 renderer 的只有契约 JSON（`MyPlugin` 等），不收任何 token。
 * - 投稿直传：先流式计算本地 `.kepcup` 的 sha256 / 大小（≤200MiB），申请预签名 PUT
 *   票据后把文件流直传 OSS，再用 `uploadId` 提交投稿 / 新版本（不经 Connect 中转）。
 * - 错误统一转成 `connectRpcError`（`{code,message,details?}` JSON message），与
 *   ConnectAccount 的渲染层错误解析同口径。
 */

export interface ConnectPluginMarketDeps {
  fetch: typeof fetch;
  apiBaseUrl(): string;
  accessToken(): Promise<string | null>;
  refreshAccessToken(): Promise<boolean>;
  log?(message: string, error?: unknown): void;
}

export type MyPluginView = ConnectSchema<'MyPlugin'>;

export interface SubmitPluginInput {
  filePath: string;
  fileName?: string;
  pluginId: string;
  version: string;
  sha256: string;
  sizeBytes: number;
  encrypted: boolean;
  password?: string;
  readmeMarkdown?: string;
}

export interface SubmitPluginVersionInput {
  pluginId: string;
  version: string;
  filePath: string;
  fileName?: string;
  sha256: string;
  sizeBytes: number;
  encrypted: boolean;
  password?: string;
  releaseNotes?: string;
}

export interface UpdateMyPluginInput {
  pluginId: string;
  name?: string;
  description?: string;
  readmeMarkdown?: string;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;
const PASSWORD_MIN_BYTES = 8;
const PASSWORD_MAX_BYTES = 128;
const README_MAX_BYTES = 65536;
const API_PREFIX = '/api/v1';

function requireString(value: unknown, field: string, max = 4096): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw connectRpcError('INVALID_REQUEST', `${field} 不合法`);
  }
  return value;
}

function optionalString(value: unknown, field: string, max = 4096): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max) {
    throw connectRpcError('INVALID_REQUEST', `${field} 不合法`);
  }
  return value;
}

function validatePassword(password: string | undefined, encrypted: boolean): string | undefined {
  if (!encrypted) return undefined;
  const value = password ?? '';
  const bytes = Buffer.byteLength(value, 'utf8');
  if (bytes < PASSWORD_MIN_BYTES || bytes > PASSWORD_MAX_BYTES) {
    throw connectRpcError('INVALID_REQUEST', '加密插件密码长度必须为 8–128 字节');
  }
  return value;
}

function toRpcError(error: unknown): Error {
  if (error instanceof Error && error.name === 'ConnectAccountError') return error;
  if (error instanceof ConnectApiError) {
    return connectRpcError(error.code, error.message, {
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
  }
  if (error instanceof ConnectNetworkError) {
    return connectRpcError('NETWORK_ERROR', error.message);
  }
  return connectRpcError(
    'UNKNOWN',
    error instanceof Error ? error.message : String(error ?? 'unknown error'),
  );
}

export class ConnectPluginMarket {
  readonly #deps: ConnectPluginMarketDeps;

  constructor(deps: ConnectPluginMarketDeps) {
    this.#deps = deps;
  }

  registerIpc(register: IpcRegistrar): void {
    register('platform:connectPlugins:listMyPlugins', () => this.listMyPlugins());
    register('platform:connectPlugins:updateMyPlugin', (_event, input) =>
      this.updateMyPlugin(input as UpdateMyPluginInput),
    );
    register('platform:connectPlugins:withdrawPlugin', (_event, input) =>
      this.withdrawPlugin(input as { pluginId: string }),
    );
    register('platform:connectPlugins:unpublishPlugin', (_event, input) =>
      this.unpublishPlugin(input as { pluginId: string }),
    );
    register('platform:connectPlugins:submitPlugin', (_event, input) =>
      this.submitPlugin(input as SubmitPluginInput),
    );
    register('platform:connectPlugins:submitPluginVersion', (_event, input) =>
      this.submitPluginVersion(input as SubmitPluginVersionInput),
    );
  }

  /** GET /api/v1/me/plugins */
  async listMyPlugins(): Promise<ConnectSchema<'MyPluginListResponse'>> {
    try {
      return await this.#authorized((client) =>
        client.request<ConnectSchema<'MyPluginListResponse'>>('GET', `${API_PREFIX}/me/plugins`, {
          auth: 'bearer',
        }),
      );
    } catch (error) {
      throw toRpcError(error);
    }
  }

  /** PATCH /api/v1/me/plugins/{pluginId} */
  async updateMyPlugin(input: UpdateMyPluginInput): Promise<MyPluginView> {
    try {
      const pluginId = requireString(input?.pluginId, 'pluginId', 200);
      const name = optionalString(input?.name, 'name', 100);
      const description = optionalString(input?.description, 'description', 500);
      const readmeMarkdown = optionalReadme(input?.readmeMarkdown);
      const body: Record<string, unknown> = {};
      if (name !== undefined) body['name'] = name;
      if (description !== undefined) body['description'] = description;
      if (readmeMarkdown !== undefined) body['readmeMarkdown'] = readmeMarkdown;
      if (Object.keys(body).length === 0) {
        throw connectRpcError('INVALID_REQUEST', '请至少填写一项要修改的内容');
      }
      return await this.#authorized((client) =>
        client.request<MyPluginView>(
          'PATCH',
          `${API_PREFIX}/me/plugins/${encodeURIComponent(pluginId)}`,
          { auth: 'bearer', body },
        ),
      );
    } catch (error) {
      throw toRpcError(error);
    }
  }

  /**
   * 上传 README 转存图片：POST /api/v1/me/plugins/media（Bearer，multipart 字段 file）。
   * 端点与返回解析在 readme-media-upload.ts（唯一待替换点），401 刷新重试复用 #authorized。
   */
  async uploadReadmeMedia(input: ReadmeMediaUploadInput): Promise<ReadmeMediaUploadResult> {
    try {
      return await uploadReadmeMedia(input, (method, path, options) =>
        this.#authorized((client) =>
          client.request<unknown>(method, path, { auth: 'bearer', formData: options.formData }),
        ),
      );
    } catch (error) {
      throw toRpcError(error);
    }
  }

  /** POST /api/v1/me/plugins/{pluginId}/withdraw */
  async withdrawPlugin(input: { pluginId: string }): Promise<MyPluginView> {
    try {
      const pluginId = requireString(input?.pluginId, 'pluginId', 200);
      return await this.#authorized((client) =>
        client.request<MyPluginView>(
          'POST',
          `${API_PREFIX}/me/plugins/${encodeURIComponent(pluginId)}/withdraw`,
          { auth: 'bearer' },
        ),
      );
    } catch (error) {
      throw toRpcError(error);
    }
  }

  /** POST /api/v1/me/plugins/{pluginId}/unpublish */
  async unpublishPlugin(input: { pluginId: string }): Promise<MyPluginView> {
    try {
      const pluginId = requireString(input?.pluginId, 'pluginId', 200);
      return await this.#authorized((client) =>
        client.request<MyPluginView>(
          'POST',
          `${API_PREFIX}/me/plugins/${encodeURIComponent(pluginId)}/unpublish`,
          { auth: 'bearer' },
        ),
      );
    } catch (error) {
      throw toRpcError(error);
    }
  }

  /**
   * 投稿新插件（§7 第 5 条）：校验本地文件 sha256 / 大小 → 申请预签名 PUT →
   * 直传 OSS（≤200MiB）→ 用 uploadId 提交（POST /api/v1/me/plugins）。
   */
  async submitPlugin(input: SubmitPluginInput): Promise<MyPluginView> {
    try {
      const filePath = requireAbsolutePath(input?.filePath);
      const pluginId = requireString(input?.pluginId, 'pluginId', 200);
      const version = requireString(input?.version, 'version', 64);
      const sha256 = requireSha256(input?.sha256);
      const sizeBytes = requireDeclaredSize(input?.sizeBytes);
      const encrypted = input?.encrypted === true;
      const password = validatePassword(input?.password, encrypted);
      const readmeMarkdown = optionalReadme(input?.readmeMarkdown);
      const verified = await this.#verifyLocalFile(filePath, sha256, sizeBytes);
      const ticket = await this.#createUploadTicket({
        pluginId,
        version,
        fileName: uploadFileName(input?.fileName, filePath),
        sizeBytes: verified.sizeBytes,
        sha256: verified.sha256,
        encrypted,
      });
      await this.#putFile(ticket, filePath);
      return await this.#authorized((client) =>
        client.request<MyPluginView>('POST', `${API_PREFIX}/me/plugins`, {
          auth: 'bearer',
          body: {
            uploadId: ticket.uploadId,
            encrypted,
            ...(password !== undefined ? { password } : {}),
            ...(readmeMarkdown !== undefined ? { readmeMarkdown } : {}),
          },
        }),
      );
    } catch (error) {
      throw toRpcError(error);
    }
  }

  /** 投稿新版本：同样走预签名 PUT 直传，再 POST /api/v1/me/plugins/{pluginId}/versions。 */
  async submitPluginVersion(input: SubmitPluginVersionInput): Promise<MyPluginView> {
    try {
      const pluginId = requireString(input?.pluginId, 'pluginId', 200);
      const version = requireString(input?.version, 'version', 64);
      const filePath = requireAbsolutePath(input?.filePath);
      const sha256 = requireSha256(input?.sha256);
      const sizeBytes = requireDeclaredSize(input?.sizeBytes);
      const encrypted = input?.encrypted === true;
      const password = validatePassword(input?.password, encrypted);
      const releaseNotes = optionalString(input?.releaseNotes, 'releaseNotes', 4096);
      const verified = await this.#verifyLocalFile(filePath, sha256, sizeBytes);
      const ticket = await this.#createUploadTicket({
        pluginId,
        version,
        fileName: uploadFileName(input?.fileName, filePath),
        sizeBytes: verified.sizeBytes,
        sha256: verified.sha256,
        encrypted,
      });
      await this.#putFile(ticket, filePath);
      return await this.#authorized((client) =>
        client.request<MyPluginView>(
          'POST',
          `${API_PREFIX}/me/plugins/${encodeURIComponent(pluginId)}/versions`,
          {
            auth: 'bearer',
            body: {
              uploadId: ticket.uploadId,
              encrypted,
              ...(password !== undefined ? { password } : {}),
              ...(releaseNotes !== undefined ? { releaseNotes } : {}),
            },
          },
        ),
      );
    } catch (error) {
      throw toRpcError(error);
    }
  }

  async #createUploadTicket(input: {
    pluginId: string;
    version: string;
    fileName: string;
    sizeBytes: number;
    sha256: string;
    encrypted: boolean;
  }): Promise<ConnectSchema<'PluginUploadTicket'>> {
    const ticket = await this.#authorized((client) =>
      client.request<ConnectSchema<'PluginUploadTicket'>>(
        'POST',
        `${API_PREFIX}/me/plugins/uploads`,
        { auth: 'bearer', body: input },
      ),
    );
    if (
      typeof ticket?.uploadId !== 'string' ||
      typeof ticket?.uploadUrl !== 'string' ||
      ticket.uploadMethod !== 'PUT'
    ) {
      throw connectRpcError('INVALID_RESPONSE', '上传票据响应格式错误');
    }
    return ticket;
  }

  /** 计算本地文件 sha256 / 大小并核对预审结果（防止预审后文件被替换）。 */
  async #verifyLocalFile(
    filePath: string,
    expectedSha256?: string,
    expectedSize?: number,
  ): Promise<{ sizeBytes: number; sha256: string }> {
    let info;
    try {
      info = await stat(filePath);
    } catch {
      throw connectRpcError('NOT_FOUND', `找不到文件：${filePath}`);
    }
    if (!info.isFile()) throw connectRpcError('INVALID_REQUEST', '所选路径不是文件');
    if (info.size <= 0) throw connectRpcError('INVALID_REQUEST', '插件包为空');
    if (info.size > PLUGIN_PACKAGE_MAX_BYTES) {
      throw connectRpcError('PLUGIN_PACKAGE_TOO_LARGE', '插件包超过 200MiB 上限');
    }
    const hash = createHash('sha256');
    let sizeBytes = 0;
    for await (const chunk of createReadStream(filePath)) {
      sizeBytes += (chunk as Buffer).length;
      if (sizeBytes > PLUGIN_PACKAGE_MAX_BYTES) {
        throw connectRpcError('PLUGIN_PACKAGE_TOO_LARGE', '插件包超过 200MiB 上限');
      }
      hash.update(chunk as Buffer);
    }
    const sha256 = hash.digest('hex');
    if (expectedSha256 !== undefined && sha256 !== expectedSha256) {
      throw connectRpcError('INVALID_REQUEST', '文件在预审后已发生变化，请重新选择插件包');
    }
    if (expectedSize !== undefined && sizeBytes !== expectedSize) {
      throw connectRpcError('INVALID_REQUEST', '文件在预审后已发生变化，请重新选择插件包');
    }
    return { sizeBytes, sha256 };
  }

  /** 预签名 PUT 直传 OSS（流式，不经 Connect 中转）；uploadHeaders 原样带入。 */
  async #putFile(ticket: ConnectSchema<'PluginUploadTicket'>, filePath: string): Promise<void> {
    let url: URL;
    try {
      url = new URL(ticket.uploadUrl);
    } catch {
      throw connectRpcError('INVALID_RESPONSE', '上传地址不合法');
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw connectRpcError('INVALID_RESPONSE', '上传地址不合法');
    }
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(ticket.uploadHeaders ?? {})) {
      if (typeof value === 'string') headers[key] = value;
    }
    const body = Readable.toWeb(createReadStream(filePath)) as unknown as BodyInit;
    let response: Response;
    try {
      response = await this.#deps.fetch(ticket.uploadUrl, {
        method: 'PUT',
        headers,
        body,
        // Node fetch 流式请求体必须显式声明 duplex。
        duplex: 'half',
      } as RequestInit);
    } catch (error) {
      throw connectRpcError(
        'NETWORK_ERROR',
        `上传失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw connectRpcError('UPLOAD_FAILED', `上传失败：HTTP ${response.status}`);
    }
    void response.body?.cancel().catch(() => undefined);
  }

  /** 带 Bearer 调用；401 时刷新 token 一次后重试；未登录给明确提示。 */
  async #authorized<T>(call: (client: ConnectClient) => Promise<T>): Promise<T> {
    const token = await this.#deps.accessToken();
    if (token === null || token === '') {
      throw connectRpcError(
        'UNAUTHORIZED',
        '请先在设置 → KepCup Connect → 账户中登录 KepCup Connect',
      );
    }
    const client = new ConnectClient({
      baseUrl: this.#deps.apiBaseUrl(),
      fetch: this.#deps.fetch,
      getAccessToken: async () => (await this.#deps.accessToken()) ?? token,
    });
    try {
      return await call(client);
    } catch (error) {
      if (error instanceof ConnectApiError && error.status === 401) {
        const refreshed = await this.#deps.refreshAccessToken().catch(() => false);
        if (refreshed) return await call(client);
      }
      throw error;
    }
  }
}

function optionalReadme(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw connectRpcError('INVALID_REQUEST', 'README 内容不合法');
  if (Buffer.byteLength(value, 'utf8') > README_MAX_BYTES) {
    throw connectRpcError('INVALID_REQUEST', 'README 不能超过 64KiB');
  }
  return value;
}

/** 上传票据里的文件名：优先用预审返回的可读 fileName（如 `io.a__demo-1.0.0.kepcup`），
 * 缺省回退本地路径 basename；只接受纯文件名（无路径分隔符 / 控制字符，≤255 字符）。 */
function uploadFileName(value: unknown, filePath: string): string {
  if (value === undefined || value === null || value === '') {
    return path.basename(filePath).slice(0, 255);
  }
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 255 ||
    value === '.' ||
    value === '..' ||
    value !== path.basename(value) ||
    /[\\/]/.test(value) ||
    [...value].some((ch) => {
      const code = ch.charCodeAt(0);
      return code <= 0x1f || code === 0x7f;
    })
  ) {
    throw connectRpcError('INVALID_REQUEST', 'fileName 不合法');
  }
  return value;
}

function requireAbsolutePath(value: unknown): string {
  const filePath = requireString(value, 'filePath', 4096);
  if (!path.isAbsolute(filePath))
    throw connectRpcError('INVALID_REQUEST', '请提供插件包的绝对路径');
  return filePath;
}

function requireSha256(value: unknown): string {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) {
    throw connectRpcError('INVALID_REQUEST', 'sha256 格式不合法');
  }
  return value;
}

function requireDeclaredSize(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw connectRpcError('INVALID_REQUEST', 'sizeBytes 不合法');
  }
  if (value > PLUGIN_PACKAGE_MAX_BYTES) {
    throw connectRpcError('PLUGIN_PACKAGE_TOO_LARGE', '插件包超过 200MiB 上限');
  }
  return value;
}
