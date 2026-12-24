import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_HOST,
  DEFAULT_PORT,
  loadConfig,
  parsePort,
  parseStaticDir,
  parseTrustProxy,
} from '../src/config';

describe('relay-node 配置解析', () => {
  it('空环境使用安全默认值：127.0.0.1:8787，不信任代理', () => {
    expect(loadConfig({})).toEqual({
      host: DEFAULT_HOST,
      port: DEFAULT_PORT,
      trustProxy: false,
      staticDir: path.resolve(process.cwd(), 'public'),
    });
    expect(loadConfig({ HOST: '   ', PORT: '  ', TRUST_PROXY: ' ' })).toEqual({
      host: '127.0.0.1',
      port: 8787,
      trustProxy: false,
      staticDir: path.resolve(process.cwd(), 'public'),
    });
  });

  it('读取自定义 host / port / trustProxy', () => {
    expect(loadConfig({ HOST: '0.0.0.0', PORT: '9000', TRUST_PROXY: '1' })).toEqual({
      host: '0.0.0.0',
      port: 9000,
      trustProxy: true,
      staticDir: path.resolve(process.cwd(), 'public'),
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
