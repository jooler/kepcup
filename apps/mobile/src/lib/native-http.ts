import type { ApiFetch, ApiRequest, ApiResponse } from './team-auth';

/**
 * Capacitor 原生 HTTP 适配（团队服务器登录）：动态 import 原生桥，纯浏览器 /
 * Node 测试环境走标准 fetch（跨域会被 CORS 拦，仅 dev 预览用；真机路径永远是
 * 原生插件）。原生层会把 Set-Cookie 写入系统 Cookie 存储并同步进 WKWebView /
 * Android WebView，所以登录后 WebView 导航即可复用会话。
 */
export const nativeFetch: ApiFetch = async (request: ApiRequest): Promise<ApiResponse> => {
  const { Capacitor, CapacitorHttp } = await import('@capacitor/core');
  if (Capacitor.isNativePlatform()) {
    const response = await CapacitorHttp.request({
      url: request.url,
      method: request.method,
      headers: request.headers,
      data: request.data,
      connectTimeout: request.timeoutMs ?? 8_000,
      readTimeout: request.timeoutMs ?? 8_000,
    });
    return {
      status: response.status,
      data: response.data,
      headers: response.headers,
    };
  }
  // 浏览器 dev 兜底：与原生同形，方便用本地 team-server + vite 预览调试。
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), request.timeoutMs ?? 8_000);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.data === undefined ? undefined : JSON.stringify(request.data),
      credentials: 'include',
      signal: controller.signal,
    });
    const text = await response.text();
    let data: unknown = text;
    try {
      data = JSON.parse(text) as unknown;
    } catch {
      // 非 JSON 响应原样返回文本。
    }
    return {
      status: response.status,
      data,
      headers: Object.fromEntries(response.headers.entries()),
    };
  } finally {
    clearTimeout(timer);
  }
};

/**
 * 清掉某服务源的原生 Cookie（退出团队服务器兜底）：服务端 logout 已下发过期
 * Cookie，但 CapacitorHttp 的 Cookie 存储与服务端状态可能出现短暂分歧，退出时
 * 双保险。浏览器 dev 无原生 Cookie 可清，静默跳过。
 */
export async function clearServerCookies(url: string): Promise<void> {
  const { Capacitor, CapacitorCookies } = await import('@capacitor/core');
  if (!Capacitor.isNativePlatform()) return;
  try {
    await CapacitorCookies.clearCookies({ url });
  } catch {
    // Cookie 存储不可用不阻塞退出（下次 whoami 401 会重新要求登录）。
  }
}
