/**
 * Node 中转的环境变量配置（部署在阿里云 ECS / systemd 下通过 EnvironmentFile 注入）。
 * 全部有安全默认值：默认只监听本机回环（由 Nginx 反代），不信任任何转发头。
 */

export interface RelayNodeConfig {
  /** 监听地址；默认 127.0.0.1，仅本机 Nginx 可访问。 */
  host: string;
  /** 监听端口；默认 8787。 */
  port: number;
  /** 是否信任反代传来的 X-Real-IP / X-Forwarded-For 作为客户端 IP（限流键）。 */
  trustProxy: boolean;
}

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8787;

/** 解析布尔环境变量：空 = 默认 false；未知值抛错，避免拼写错误静默关防护。 */
export function parseTrustProxy(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (value === '' || value === '0' || value === 'false' || value === 'no' || value === 'off') {
    return false;
  }
  if (value === '1' || value === 'true' || value === 'yes' || value === 'on') return true;
  throw new Error(`TRUST_PROXY must be a boolean (1/0/true/false), got "${raw ?? ''}"`);
}

/** 解析端口：空 = 默认 8787；必须为 1–65535 的十进制整数。 */
export function parsePort(raw: string | undefined): number {
  const value = (raw ?? '').trim();
  if (value === '') return DEFAULT_PORT;
  if (!/^\d+$/.test(value)) {
    throw new Error(`PORT must be an integer between 1 and 65535, got "${raw ?? ''}"`);
  }
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, got "${raw ?? ''}"`);
  }
  return port;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayNodeConfig {
  const host = (env.HOST ?? '').trim() || DEFAULT_HOST;
  return {
    host,
    port: parsePort(env.PORT),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
  };
}
