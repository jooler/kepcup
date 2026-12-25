/**
 * Node 中转的环境变量配置（部署在阿里云 ECS / 宝塔 Node 项目下通过环境变量注入）。
 * 全部有安全默认值：默认只监听本机回环（由 Nginx 反代），不信任任何转发头。
 *
 * APNs（官方中转推送）为可选能力：未配置 / 配置不完整时降级为 disabled，
 * 不阻塞中转启动，也不影响普通 WebSocket 转发；原因由 main 启动日志输出。
 */

import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';

/** APNs 配置：未配置 / 不完整时 disabled（带原因，仅用于启动日志）。 */
export type ApnsConfig =
  | { enabled: false; reason: string }
  | {
      enabled: true;
      keyId: string;
      teamId: string;
      /** 解析后的 PKCS#8 PEM 私钥文本。 */
      keyP8: string;
      bundleId: string;
    };

export interface RelayNodeConfig {
  /** 监听地址；默认 127.0.0.1，仅本机 Nginx 可访问。 */
  host: string;
  /** 监听端口；默认 8787。 */
  port: number;
  /** 是否信任反代传来的 X-Real-IP / X-Forwarded-For 作为客户端 IP（限流键）。 */
  trustProxy: boolean;
  /** 静态 PWA 目录（绝对路径）；默认为运行目录下的 public/。 */
  staticDir: string;
  /** APNs 推送配置（可选；disabled 时 push.request 回 disabled）。 */
  apns: ApnsConfig;
}

export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 8787;
export const DEFAULT_STATIC_DIR = 'public';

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

/** 解析静态目录：空 = 运行目录下的 public/；相对路径按 cwd 解析为绝对路径。 */
export function parseStaticDir(raw: string | undefined, cwd: string = process.cwd()): string {
  const value = (raw ?? '').trim();
  return path.resolve(cwd, value === '' ? DEFAULT_STATIC_DIR : value);
}

type ReadTextFile = (filePath: string) => string;

const defaultReadTextFile: ReadTextFile = (filePath) => readFileSync(filePath, 'utf8');

/**
 * 解析 APNS_KEY_P8：支持 PEM 文本（可含字面 `\n`）、文件路径（含 `/` 或 `.p8` 后缀）
 * 或 base64 编码的 PEM。解析 / 校验失败返回 null（调用方降级 disabled）。
 */
export function resolveApnsKeyP8(
  raw: string,
  readTextFile: ReadTextFile = defaultReadTextFile,
): { pem: string } | { error: string } {
  const value = raw.trim();
  if (value === '') return { error: 'APNS_KEY_P8 is empty' };
  let pem: string;
  if (value.includes('-----BEGIN')) {
    pem = value.replace(/\\n/g, '\n');
  } else if (
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~/') ||
    value.endsWith('.p8') ||
    value.includes('\\')
  ) {
    try {
      pem = readTextFile(path.resolve(value));
    } catch {
      return { error: 'APNS_KEY_P8 file cannot be read' };
    }
  } else {
    const decoded = Buffer.from(value.replace(/\s+/g, ''), 'base64').toString('utf8').trim();
    if (!decoded.includes('-----BEGIN')) {
      return { error: 'APNS_KEY_P8 is neither a PEM, file path, nor base64 PEM' };
    }
    pem = decoded;
  }
  try {
    const key = createPrivateKey(pem);
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
      return { error: 'APNS_KEY_P8 must be a P-256 (prime256v1) EC private key' };
    }
  } catch {
    return { error: 'APNS_KEY_P8 is not a valid private key' };
  }
  return { pem: pem.trim() };
}

const APNS_FALSE_VALUES = new Set(['0', 'false', 'no', 'off']);
const APNS_TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

/**
 * 解析 APNs 环境变量：
 *  - APNS_ENABLED 显式关闭 → disabled；
 *  - 其余情况要求 APNS_KEY_ID / APNS_TEAM_ID / APNS_KEY_P8 / APNS_BUNDLE_ID 齐全且私钥合法，
 *    否则 disabled 并给出原因（绝不抛错阻塞中转启动）。
 */
export function loadApnsConfig(
  env: NodeJS.ProcessEnv = process.env,
  readTextFile: ReadTextFile = defaultReadTextFile,
): ApnsConfig {
  const enabledRaw = (env.APNS_ENABLED ?? '').trim().toLowerCase();
  if (APNS_FALSE_VALUES.has(enabledRaw)) {
    return { enabled: false, reason: 'APNS_ENABLED is off' };
  }
  if (enabledRaw !== '' && !APNS_TRUE_VALUES.has(enabledRaw)) {
    return { enabled: false, reason: `invalid APNS_ENABLED "${env.APNS_ENABLED ?? ''}"` };
  }
  const keyId = (env.APNS_KEY_ID ?? '').trim();
  const teamId = (env.APNS_TEAM_ID ?? '').trim();
  const bundleId = (env.APNS_BUNDLE_ID ?? '').trim();
  const rawKey = (env.APNS_KEY_P8 ?? '').trim();
  const missing: string[] = [];
  if (keyId === '') missing.push('APNS_KEY_ID');
  if (teamId === '') missing.push('APNS_TEAM_ID');
  if (rawKey === '') missing.push('APNS_KEY_P8');
  if (bundleId === '') missing.push('APNS_BUNDLE_ID');
  if (missing.length > 0) {
    return { enabled: false, reason: `missing ${missing.join(', ')}` };
  }
  const key = resolveApnsKeyP8(rawKey, readTextFile);
  if ('error' in key) return { enabled: false, reason: key.error };
  return { enabled: true, keyId, teamId, keyP8: key.pem, bundleId };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RelayNodeConfig {
  const host = (env.HOST ?? '').trim() || DEFAULT_HOST;
  return {
    host,
    port: parsePort(env.PORT),
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    staticDir: parseStaticDir(env.STATIC_DIR),
    apns: loadApnsConfig(env),
  };
}
