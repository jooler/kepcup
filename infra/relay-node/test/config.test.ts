import { generateKeyPairSync } from 'node:crypto';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadApnsConfig,
  loadConfig,
  parsePort,
  parseStaticDir,
  parseTrustProxy,
  resolveApnsKeyP8,
} from '../src/config';

describe('relay-node 配置解析', () => {
  it('空环境使用安全默认值：127.0.0.1:8787，不信任代理', () => {
    expect(loadConfig({})).toEqual({
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      trustProxy: false,
      staticDir: path.resolve(process.cwd(), 'public'),
      apns: {
        enabled: false,
        reason: 'missing APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY_P8, APNS_BUNDLE_ID',
      },
    });
    expect(loadConfig({ HOST: '   ', PORT: '  ', TRUST_PROXY: ' ' })).toEqual({
      host: '127.0.0.1',
      port: 8787,
      trustProxy: false,
      staticDir: path.resolve(process.cwd(), 'public'),
      apns: {
        enabled: false,
        reason: 'missing APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY_P8, APNS_BUNDLE_ID',
      },
    });
  });

  it('读取自定义 host / port / trustProxy', () => {
    expect(loadConfig({ HOST: '0.0.0.0', PORT: '9000', TRUST_PROXY: '1' })).toEqual({
      host: '0.0.0.0',
      port: 9000,
      trustProxy: true,
      staticDir: path.resolve(process.cwd(), 'public'),
      apns: {
        enabled: false,
        reason: 'missing APNS_KEY_ID, APNS_TEAM_ID, APNS_KEY_P8, APNS_BUNDLE_ID',
      },
    });
  });

  it('TRUST_PROXY 只接受明确布尔值，未知值抛错（避免拼错静默关闭防护）', () => {
    for (const raw of ['1', 'true', 'YES', 'on']) expect(parseTrustProxy(raw)).toBe(true);
    for (const raw of [undefined, '', '0', 'false', 'no', 'off']) {
      expect(parseTrustProxy(raw)).toBe(false);
    }
    expect(() => parseTrustProxy('maybe')).toThrow(/TRUST_PROXY/);
  });

  it('STATIC_DIR 为空时默认运行目录下的 public/，相对路径按 cwd 解析', () => {
    expect(parseStaticDir(undefined, '/srv/relay')).toBe(path.resolve('/srv/relay/public'));
    expect(parseStaticDir('  ', '/srv/relay')).toBe(path.resolve('/srv/relay/public'));
    expect(parseStaticDir('static', '/srv/relay')).toBe(path.resolve('/srv/relay/static'));
    expect(parseStaticDir('/var/www/pwa', '/srv/relay')).toBe(path.resolve('/var/www/pwa'));
    expect(loadConfig({ STATIC_DIR: '/srv/public' }).staticDir).toBe(path.resolve('/srv/public'));
  });

  it('PORT 必须为 1–65535 的整数', () => {
    expect(parsePort(undefined)).toBe(8787);
    expect(parsePort('65535')).toBe(65535);
    for (const raw of ['0', '65536', '-1', '1.5', '80abc', 'abc']) {
      expect(() => parsePort(raw), raw).toThrow(/PORT/);
    }
  });
});

describe('relay-node APNs 配置解析', () => {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const base64 = Buffer.from(pem, 'utf8').toString('base64');
  const trimmedPem = pem.trim();
  const jwkEnv = {
    APNS_KEY_ID: 'KEYID12345',
    APNS_TEAM_ID: 'TEAMID1234',
    APNS_BUNDLE_ID: 'app.kepcup.desktop',
    APNS_KEY_P8: base64,
  };

  it('未配置 / 不完整时降级 disabled 并说明原因', () => {
    expect(loadApnsConfig({})).toMatchObject({ enabled: false, reason: /missing APNS_KEY_ID/ });
    expect(loadApnsConfig({ ...jwkEnv, APNS_KEY_P8: '' })).toMatchObject({
      enabled: false,
      reason: /APNS_KEY_P8/,
    });
  });

  it('APNS_ENABLED 显式关闭时 disabled，非法值也不抛错', () => {
    expect(loadApnsConfig({ ...jwkEnv, APNS_ENABLED: '0' })).toEqual({
      enabled: false,
      reason: 'APNS_ENABLED is off',
    });
    expect(loadApnsConfig({ ...jwkEnv, APNS_ENABLED: 'maybe' })).toMatchObject({
      enabled: false,
      reason: /invalid APNS_ENABLED/,
    });
    expect(loadApnsConfig({ ...jwkEnv, APNS_ENABLED: '1' })).toMatchObject({
      enabled: true,
      keyId: 'KEYID12345',
      teamId: 'TEAMID1234',
      bundleId: 'app.kepcup.desktop',
    });
  });

  it('APNS_KEY_P8 支持 base64 PEM、PEM 文本（含字面 \\n）与文件路径', () => {
    expect(loadApnsConfig(jwkEnv)).toMatchObject({ enabled: true, keyP8: trimmedPem });
    const escaped = pem.replace(/\n/g, '\\n');
    expect(loadApnsConfig({ ...jwkEnv, APNS_KEY_P8: escaped })).toMatchObject({
      enabled: true,
      keyP8: trimmedPem,
    });
    const keyPath = path.resolve('/etc/kepcup-relay/AuthKey.p8');
    const fromFile = loadApnsConfig(
      { ...jwkEnv, APNS_KEY_P8: keyPath },
      (filePath) => {
        expect(filePath).toBe(keyPath);
        return pem;
      },
    );
    expect(fromFile).toMatchObject({ enabled: true, keyP8: trimmedPem });
  });

  it('非法 base64 / 非 P-256 密钥 / 不可读路径降级 disabled（不阻塞中转启动）', () => {
    expect(loadApnsConfig({ ...jwkEnv, APNS_KEY_P8: 'not-a-key' })).toMatchObject({
      enabled: false,
      reason: /APNS_KEY_P8/,
    });
    const { privateKey: rsaKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsaKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    expect(resolveApnsKeyP8(rsaPem)).toMatchObject({ error: /P-256/ });
    expect(
      loadApnsConfig({ ...jwkEnv, APNS_KEY_P8: '/etc/kepcup-relay/missing.p8' }, () => {
        throw new Error('ENOENT');
      }),
    ).toEqual({ enabled: false, reason: 'APNS_KEY_P8 file cannot be read' });
    // 含 `/` 的非路径字符串（base64 字符集）按 base64 解析失败，不应被误判为文件路径
    let readCalled = false;
    const slashResult = resolveApnsKeyP8('AAAA/BBBBCCCCDDDD', () => {
      readCalled = true;
      throw new Error('should not read file');
    });
    expect(readCalled).toBe(false);
    expect(slashResult).toMatchObject({ error: /APNS_KEY_P8/ });
  });
});
